/**
 * docker 管理端（容器内 :3000；宿主映射 13000）
 * - GET /            仪表页（登录态渲染，含配置状态）
 * - POST /api/login  登录（内存 session + HttpOnly Cookie + 同 IP 限速）
 * - POST /api/logout 退出登录（销毁 session）
 * - GET /api/state   状态快照（含 configured / 账号 / 限额 / 日志）
 * - POST /api/config 保存 Cookie/mh_ck_（等待 onConfig 真实结果，失败不再返回 ok:true）
 * - GET /api/diag    容器内诊断（由 main 注入 onDiag）
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { buildPage } from './page.ts';

const SESSION_TTL_MS = 2 * 3600_000;
const LOGIN_RATE_LIMIT = 5;
const LOGIN_RATE_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 1024 * 1024;

function cookieVal(header: string | string[] | undefined, name: string): string {
  const raw = Array.isArray(header) ? header.join('; ') : (header || '');
  const m = raw.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1]!.trim() : '';
}

export function createStatusServer({ port, state, version = '5.1' }: { port: number; state: { [k: string]: any }; version?: string }) {
  const sessions = new Map<string, number>(); // token -> exp
  const loginAttempts = new Map<string, { count: number; windowStart: number }>();
  const PASSWORD = process.env.UI_PASSWORD || '';
  if (!PASSWORD) { console.error('[server] UI_PASSWORD 未设置，拒绝启动'); process.exit(1); }

  // 只用真实 socket 地址：X-Forwarded-For 可被伪造，不能作为限速键
  const clientIp = (req: http.IncomingMessage): string => req.socket?.remoteAddress || 'unknown';

  const tokenOK = (t: string): boolean => {
    const exp = sessions.get(t) || 0;
    if (t && exp && exp > Date.now()) { sessions.set(t, Date.now() + SESSION_TTL_MS); return true; }
    if (t && exp) sessions.delete(t);
    return false;
  };

  const rateLimited = (ip: string): boolean => {
    const rec = loginAttempts.get(ip);
    if (!rec) return false;
    if (Date.now() - rec.windowStart >= LOGIN_RATE_WINDOW_MS) { loginAttempts.delete(ip); return false; }
    return rec.count >= LOGIN_RATE_LIMIT;
  };
  const recordFailedLogin = (ip: string): void => {
    const rec = loginAttempts.get(ip);
    if (!rec || Date.now() - rec.windowStart >= LOGIN_RATE_WINDOW_MS) loginAttempts.set(ip, { count: 1, windowStart: Date.now() });
    else rec.count += 1;
  };

  const safeEqual = (a: string, b: string): boolean => {
    const ba = Buffer.from(String(a), 'utf8'); const bb = Buffer.from(String(b), 'utf8');
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  };

  const send = (res: http.ServerResponse, status: number, obj: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };

  const readBody = (req: http.IncomingMessage): Promise<string | null> => new Promise((resolve) => {
    let d = ''; let size = 0; let overflow = false;
    req.on('data', (c: Buffer) => {
      if (overflow) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { overflow = true; d = ''; return; }
      d += c.toString('utf8');
    });
    req.on('end', () => resolve(overflow ? null : d));
    req.on('error', () => resolve(null));
  });

  const parseBody = (raw: string | null): Record<string, any> | null => {
    if (raw === null) return null;
    if (!raw.trim()) return {};
    try { const o = JSON.parse(raw); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; }
  };

  const server = http.createServer(async (req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { send(res, 400, { error: 'bad_request' }); return; }
    const method = req.method || 'GET';

    try {
      if (method === 'POST' && pathname === '/api/login') {
        const ip = clientIp(req);
        if (rateLimited(ip)) { send(res, 429, { ok: false, error: '尝试过于频繁，请一分钟后再试' }); return; }
        const parsed = parseBody(await readBody(req));
        if (!parsed) { send(res, 400, { ok: false, error: '请求体 JSON 解析失败或过大' }); return; }
        if (!safeEqual(String(parsed.password || ''), PASSWORD)) {
          recordFailedLogin(ip);
          send(res, 401, { ok: false, error: '密码错误' }); return;
        }
        loginAttempts.delete(ip);
        const t = crypto.randomBytes(24).toString('hex');
        sessions.set(t, Date.now() + SESSION_TTL_MS);
        send(res, 200, { ok: true }, {
          'Set-Cookie': `mh_ui=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/logout') {
        sessions.delete(cookieVal(req.headers.cookie, 'mh_ui'));
        sessions.delete(String(req.headers['x-ui-token'] || ''));
        send(res, 200, { ok: true }, { 'Set-Cookie': 'mh_ui=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
        return;
      }

      if (method === 'GET' && pathname === '/') {
        const authed = tokenOK(cookieVal(req.headers.cookie, 'mh_ui'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        });
        res.end(buildPage({ authed, configured: Boolean(state.configured), version }));
        return;
      }

      if (pathname.startsWith('/api/')) {
        const okAuth = tokenOK(cookieVal(req.headers.cookie, 'mh_ui')) || tokenOK(String(req.headers['x-ui-token'] || ''));
        if (!okAuth) { send(res, 401, { error: 'unauthorized' }); return; }

        if (method === 'GET' && pathname === '/api/state') {
          send(res, 200, {
            uptime: Math.floor((Date.now() - state.startedAt) / 1000),
            version,
            configured: Boolean(state.configured),
            acctName: state.acctName || '',
            credentialPreview: state.credentialPreview || '',
            cookiePresent: Boolean(state.cookiePresent),
            jobsDone: state.jobsDone || 0,
            lastEvent: state.lastEvent || '',
            job: state.job, hbIntervals: state.hbIntervals,
            helpUsed: state.helpUsed, helpLimit: state.helpLimit,
            recv: state.recv, recvLimit: state.recvLimit,
            logs: state.logs.slice(-50),
          }); return;
        }

        if (method === 'GET' && pathname === '/api/diag') {
          const d = typeof state.onDiag === 'function' ? await state.onDiag() : { error: '诊断处理器未初始化' };
          send(res, 200, d); return;
        }

        if (method === 'POST' && pathname === '/api/config') {
          const parsed = parseBody(await readBody(req));
          if (!parsed) { send(res, 400, { ok: false, error: '请求体 JSON 解析失败或过大' }); return; }
          if (typeof state.onConfig !== 'function') {
            console.error('[server] onConfig 未绑定，拒绝伪造成功响应');
            send(res, 500, { ok: false, error: '配置处理器未初始化' }); return;
          }
          const out = await state.onConfig(parsed);
          if (out && out.ok === false) { send(res, out.status || 400, { ok: false, error: out.error || '配置未保存' }); return; }
          send(res, 200, { ok: true, ...(out || {}) }); return;
        }

        send(res, 404, { error: 'not_found' }); return;
      }
      send(res, 404, { error: 'not_found' });
    } catch (e) {
      console.error('[server] request failed:', e);
      if (!res.writableEnded) send(res, 500, { ok: false, error: 'internal_error' });
    }
  });
  server.listen(port, '0.0.0.0');
  return server;
}