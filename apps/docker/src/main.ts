/**
 * docker 主进程：Node 侧运行 core runtime；浏览器仅作播放器（Playwright）
 * 凭证：Portal 客户端密钥（mh_ck_）作为存储 token（服务端 key 认证 + HMAC 签名）
 * 管理端：server.ts（:3000 容器内，宿主映射 13000）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ClientRuntime } from '../../../packages/core/src/index.ts';
import { buildSignHeaders } from '../../../packages/core/src/sign.ts';
import { DockBrowser } from './browser.ts';
import { createStatusServer } from './server.ts';

const DATA_DIR = process.env.DATA_DIR || '/data';
const BASE = process.env.API_BASE || 'https://163music.linyu.qzz.io';
const PORT = Number(process.env.PORT || 3000);
const VERSION = '5.1'; // 服务端按 v5.1 制式校验，勿改成 5.1.0

const SESSION_FILE = path.join(DATA_DIR, 'session.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

/** 配置持久化：原子写 + 0600（内含网易云 Cookie 与 mh_ck_ 密钥，等同账号凭证） */
const cfg = {
  load(): Record<string, any> {
    try { const o = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
  },
  save(c: object) {
    const tmp = `${SESSION_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, SESSION_FILE);
  },
};
try { if (fs.existsSync(SESSION_FILE)) fs.chmodSync(SESSION_FILE, 0o600); } catch { /* 只读卷时忽略 */ }

const initialCfg = cfg.load();
const preview = (s: string) => String(s || '').slice(0, 8);
const redact = (s: string) => String(s || '').replace(/mh_ck_[A-Za-z0-9_-]+/g, '***').replace(/MUSIC_U=[^;&\s]+/g, 'MUSIC_U=***');

const state = {
  startedAt: Date.now(),
  configured: Boolean(initialCfg.clientKey && initialCfg.neteaseCookie),
  acctName: '',
  credentialPreview: preview(String(initialCfg.clientKey || '')),
  cookiePresent: Boolean(initialCfg.neteaseCookie),
  jobsDone: 0,
  helpUsed: 0, helpLimit: 9000,
  recv: 0, recvLimit: 26,
  job: null as { musicName: string; playedMs: number; targetMs: number } | null,
  hbIntervals: [] as number[],
  lastEvent: '',
  logs: [] as Array<{ level: string; ts: number; msg: string }>,
  apiStatus: 0,
  apiError: '',
  onConfig: null as null | ((c: Record<string, any>) => Promise<{ ok: boolean; status?: number; error?: string; saved?: string[] }>),
  onDiag: null as null | (() => Promise<Record<string, string>>),
};

function pushLog(level: 'info' | 'warn' | 'error', msg: string) {
  const text = redact(msg);
  state.logs.push({ level, ts: Date.now(), msg: text });
  if (state.logs.length > 200) state.logs.shift();
  state.lastEvent = text;
  console.log(`[main] ${level} ${text}`);
}

const storage = {
  getToken: () => String(cfg.load().clientKey || ''),
  setToken: (t: string) => { const c = cfg.load(); c.clientKey = t; cfg.save(c); },
  clearToken: () => { const c = cfg.load(); delete c.clientKey; cfg.save(c); },
  getExpires: () => 0, // mh_ck_ 长期凭证不过期，不触发 refresh
  setExpires: () => {},
};

/** Node 侧 HMAC/nonce（与 core/sign.ts 的 subtleHmac/browserNonce 结果完全一致） */
const nodeHmac = async (secret: string, data: string): Promise<string> =>
  crypto.createHmac('sha256', secret).update(data, 'utf8').digest('hex');
const nodeNonce = (): string => crypto.randomBytes(16).toString('hex');

/** 与 userscript 端完全一致的签名请求（X-MH-Nonce / X-MH-Ts / X-MH-Sig） */
async function api<T>(method: string, pathName: string, body?: unknown, token = storage.getToken()): Promise<{ status: number; payload: T | null; error?: string }> {
  const fullUrl = BASE + pathName;
  const rawBody = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Client-Type': 'docker',
    'X-Music-Helper-Version': VERSION,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const sign = token ? await buildSignHeaders(method, fullUrl, rawBody, token, nodeHmac, nodeNonce) : null;
  if (sign) { headers['X-MH-Nonce'] = sign.a; headers['X-MH-Ts'] = sign.t; headers['X-MH-Sig'] = sign.s; }

  let res: Response;
  try {
    res = await fetch(fullUrl, { method, headers, body: body === undefined ? undefined : rawBody });
  } catch (e) {
    state.apiStatus = 0; state.apiError = `网络不可达：${String(e)}`;
    return { status: 0, payload: null, error: state.apiError };
  }
  const text = await res.text().catch(() => '');
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  const errText = redact(String((data && (data.error || data.message)) || (res.status >= 400 ? text.slice(0, 200) : '') || ''));
  state.apiStatus = res.status;
  state.apiError = errText;
  // 403 通常是签名/权限，不要误报成「版本过低」（issue #6）
  if (res.status === 403) pushLog('error', `API 403 ${pathName}：${errText || '签名或凭证被拒绝，请检查客户端密钥与签名头'}（非版本问题）`);
  else if (res.status >= 500) pushLog('warn', `API ${res.status} ${pathName}：${errText || '服务端错误'}`);
  return {
    status: res.status,
    payload: res.status === 200 ? (data as T | null) : null,
    error: errText || undefined,
  };
}

async function main() {
  const browser = new DockBrowser(DATA_DIR, String(initialCfg.neteaseCookie || ''));
  // 浏览器失败不应导致管理端一起挂掉：仍可登录排障 / 改配置
  try { await browser.launch(); pushLog('info', '浏览器已就绪'); }
  catch (e) { pushLog('error', `浏览器启动失败：${String(e)}（管理端仍可用）`); }

  const transport = {
    next: async (token: string) => api('POST', '/api/next', {}, token),
    finish: async (token: string, input: unknown) => api('POST', '/api/play/finish', input, token),
    abandon: async (token: string, reason: string, detail: string) => { await api('POST', '/api/play/abandon', { reason, detail }, token); },
    heartbeat: async (token: string, input: unknown) => (await api('POST', '/api/play/heartbeat', input, token)).status === 200,
    refresh: async () => null, // key 凭证不走 session refresh
    me: () => api('GET', '/api/me'),
    sendLog: async (p: unknown) => { await api('POST', '/api/client/log', p); },
  };

  const player = {
    play: (musicId: string, durationMs: number) => browser.play(musicId, durationMs),
    stop: () => browser.stop(),
    onProgress: (cb: (playedMs: number, positionMs: number, durationMs: number) => void) => {
      setInterval(async () => {
        try { const p = await browser.progress(); if (p.playedMs > 0) cb(p.playedMs, p.playedMs, p.durationMs); } catch { /* 页面繁忙 */ }
      }, 1000);
    },
  };

  const adapter = {
    clientType: 'docker' as const, version: VERSION, storage: {
      getToken: storage.getToken, setToken: storage.setToken, clearToken: storage.clearToken,
      getExpires: () => 0, setExpires: () => {},
    },
    probeNetwork: async () => true, hasPage: false,
  };
  const runtime = new ClientRuntime({ adapter, transport, player });

  runtime.bus.on('job:current', (j) => {
    if (!j && state.job) state.jobsDone += 1;
    state.job = j ? { musicName: j.musicName, playedMs: 0, targetMs: j.targetMs } : null;
  });
  runtime.bus.on('job:progress', (p) => { if (state.job) state.job.playedMs = p.playedMs; });
  // core 发 intervalMs（毫秒），页面按秒展示
  runtime.bus.on('heartbeat:tick', (t) => {
    state.hbIntervals.push(Number((t.intervalMs / 1000).toFixed(1)));
    if (state.hbIntervals.length > 30) state.hbIntervals.shift();
  });
  runtime.bus.on('auth:user', (u) => { if (u && u.displayName) state.acctName = u.displayName; });
  runtime.bus.on('limits:updated', (l) => {
    state.helpUsed = l.helpedToday; state.helpLimit = l.helpedLimit;
    state.recv = l.receivedToday; state.recvLimit = l.receivedLimit;
  });
  runtime.bus.on('log:append', (e) => {
    state.logs.push({ level: e.level, ts: e.ts, msg: e.msg });
    if (state.logs.length > 200) state.logs.shift();
    state.lastEvent = e.msg;
  });

  const syncState = () => {
    const c = cfg.load();
    state.configured = Boolean(c.clientKey && c.neteaseCookie);
    state.credentialPreview = preview(String(c.clientKey || ''));
    state.cookiePresent = Boolean(c.neteaseCookie);
  };

  /** 管理端 /api/config 的真实处理器（写入 → 热应用 → 返回结果；绝不静默丢弃） */
  state.onConfig = async (input: Record<string, any>) => {
    const c = cfg.load();
    if (input.clear === true) {
      delete c.clientKey; delete c.neteaseCookie;
      try { cfg.save(c); } catch (e) { return { ok: false, status: 500, error: `清除配置失败：${String(e)}` }; }
      syncState();
      try { await runtime.job.abandon('config_cleared', '管理端清除配置'); } catch { /* 无进行中任务 */ }
      runtime.auth.clearSession();
      await browser.setCookie('').catch((e) => pushLog('warn', `Cookie 热重载失败：${String(e)}`));
      pushLog('warn', '配置已清除，运行循环已停止');
      return { ok: true, saved: ['clear'] };
    }

    // 兼容页面字段名（cookie/key）与历史字段名（neteaseCookie/clientKey）
    const cookieRaw = input.cookie ?? input.neteaseCookie ?? input.cookies;
    const keyRaw = input.key ?? input.clientKey ?? input.credential;
    const saved: string[] = [];

    if (cookieRaw !== undefined) {
      const cookie = String(cookieRaw || '').trim();
      if (cookie && !/(?:^|;)\s*MUSIC_U=/.test(cookie)) {
        return { ok: false, status: 400, error: '网易云 Cookie 需为完整串并包含 MUSIC_U=…' };
      }
      if (cookie) c.neteaseCookie = cookie; else delete c.neteaseCookie;
      saved.push('cookie');
    }
    if (keyRaw !== undefined) {
      const key = String(keyRaw || '').trim();
      if (key && !key.startsWith('mh_ck_')) {
        return { ok: false, status: 400, error: '客户端密钥必须以 mh_ck_ 开头（Portal 个人中心获取）' };
      }
      if (key) c.clientKey = key; else delete c.clientKey;
      saved.push('key');
    }
    if (saved.length === 0) return { ok: false, status: 400, error: '没有可保存的字段' };

    try { cfg.save(c); } catch (e) { return { ok: false, status: 500, error: `配置写入失败：${String(e)}` }; }
    const wasConfigured = state.configured;
    const keyChanged = saved.includes('key');
    syncState();

    if (saved.includes('cookie')) {
      await browser.setCookie(String(c.neteaseCookie || '')).catch((e) => pushLog('warn', `Cookie 热重载失败：${String(e)}`));
    }
    if (keyChanged && c.clientKey) {
      // 复用 core 的公开入口：更新 token → refreshUser() → limits:updated；首次配置时顺带拉起运行循环
      if (!wasConfigured || keyChanged) {
        runtime.acceptSession({
          token: String(c.clientKey),
          access_expires_at: new Date(0).toISOString(),
          refresh_expires_at: new Date(0).toISOString(),
        });
      }
    } else if (keyChanged && !c.clientKey) {
      runtime.auth.clearSession();
    }
    pushLog('info', `配置已保存并热应用（${saved.join(', ')}）`);
    return { ok: true, saved };
  };

  state.onDiag = async () => ({
    container: `正常 · v${VERSION} · ${Math.floor((Date.now() - state.startedAt) / 1000)}s` ,
    browser: browser.ready() ? '正常（Playwright 已就绪）' : '异常（未就绪，检查容器日志）',
    api: state.apiStatus ? `${state.apiStatus}${state.apiError ? ' · ' + state.apiError.slice(0, 60) : ''}` : '尚未请求',
    heartbeat: state.hbIntervals.length ? `正常（均值 ${(state.hbIntervals.reduce((a, b) => a + b, 0) / state.hbIntervals.length).toFixed(1)}s）` : '暂无心跳',
    dataDir: fs.existsSync(DATA_DIR) ? `${DATA_DIR} 已挂载 · 配置 ${state.configured ? '已保存' : '未配置'}` : `${DATA_DIR} 不可写（异常）`,
  });

  createStatusServer({ port: PORT, state, version: VERSION });
  console.log(`[main] 管理端 http://0.0.0.0:${PORT}`);

  // 启动顺序：先装 onConfig/onDiag 再启动 runtime，避免管理端短暂出现「处理器未初始化」
  void runtime.start(true);
  if (state.configured) pushLog('info', '已从 /data/session.json 恢复配置');
  else pushLog('warn', '尚未配置账号——打开「设置」粘贴网易云 Cookie 与客户端密钥');
}

main().catch((e) => { console.error('[main] fatal', e); process.exit(1); });