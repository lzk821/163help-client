/**
 * Playwright 浏览器适配（docker 端）
 * - 无头 Chromium（静音、no-sandbox）
 * - 页面 = 网易云首页（注入 MUSIC_U cookie，支持配置热更新）
 * - 页内播放器 helper：__mhPlayer（fetch player/url → audio 播放 → 进度读取）
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const PAGE_HELPER = `
  window.__mhPlayer = {
    audio: null,
    async play(musicId) {
      const id = String(musicId).replace(/^song:/, '');
      const r = await fetch('/api/song/enhance/player/url?ids=' + encodeURIComponent(JSON.stringify([Number(id)])) + '&br=128000');
      const d = (await r.json()).data?.[0];
      if (!d || !d.url) return { ok: false };
      if (!this.audio) { this.audio = document.createElement('audio'); document.body.appendChild(this.audio); }
      this.audio.src = d.url;
      this.audio.playbackRate = 1;
      try { await this.audio.play(); } catch (e) { return { ok: false, err: String(e) }; }
      return { ok: true, durationMs: Math.round((Number(d.duration || 0) * 1000) || 0) };
    },
    progress() {
      const a = this.audio;
      if (!a) return { playedMs: 0, durationMs: 0 };
      return { playedMs: Math.round(a.currentTime * 1000), durationMs: Math.round((a.duration || 0) * 1000) };
    },
    setRate(r) { if (this.audio) this.audio.playbackRate = r; },
    stop() { if (this.audio) { this.audio.pause(); this.audio.src = ''; } },
  };
`;

export class DockBrowser {
  private browser: any = null;
  private page: any = null;
  private cookieHeader: string;

  constructor(
    private dataDir: string,
    cookieHeader: string, // 用户网易云 Cookie（MUSIC_U 等）
  ) { this.cookieHeader = String(cookieHeader || '').trim(); }

  ready(): boolean { return Boolean(this.page && this.browser); }

  async launch() {
    const executable = process.env.PW_EXECUTABLE || undefined;
    this.browser = await chromium.launch({
      executablePath: executable || undefined,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
    });
    this.page = await this.browser.newPage({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' });
    await this.page.goto('https://music.163.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await this.applyCookies();
  }

  /** 配置保存后热更新：清空旧 Cookie → 注入新串 → 重载页面 → 重挂播放器 helper */
  async setCookie(cookieHeader: string): Promise<void> {
    this.cookieHeader = String(cookieHeader || '').trim();
    if (!this.ready()) return;
    await this.applyCookies();
  }

  private async applyCookies(): Promise<void> {
    if (!this.page) return;
    const ctx = this.page.context();
    await ctx.clearCookies();
    if (this.cookieHeader) {
      const cookies: Array<{ name: string; value: string; domain: string; path: string }> = [];
      for (const pair of this.cookieHeader.split(';')) {
        const [k, ...v] = pair.trim().split('=');
        if (k && v.length) cookies.push({ name: k.trim(), value: v.join('=').trim(), domain: '.music.163.com', path: '/' });
      }
      if (cookies.length) await ctx.addCookies(cookies);
    }
    await this.page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await this.stop().catch(() => {});
    await this.page.evaluate(PAGE_HELPER);
  }

  async play(musicId: string, _durationMs: number): Promise<boolean> {
    if (!this.ready()) return false;
    try {
      const r = await this.page.evaluate((id: string) => (window as any).__mhPlayer.play(id), musicId);
      return Boolean(r?.ok);
    } catch { return false; }
  }

  async progress(): Promise<{ playedMs: number; durationMs: number }> {
    if (!this.ready()) return { playedMs: 0, durationMs: 0 };
    return await this.page.evaluate(() => (window as any).__mhPlayer.progress());
  }

  async stop(): Promise<void> {
    if (!this.ready()) return;
    await this.page.evaluate(() => (window as any).__mhPlayer.stop()).catch(() => {});
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.page = null; this.browser = null;
  }
}