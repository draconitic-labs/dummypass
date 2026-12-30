// Starts Chrome and talks to it over a private pipe. No debugging port is opened, so no other
// program can attach to this browser; the agent's tool gets a filtered line instead (gate.js).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PLACES = {
  darwin: ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`),
  win32: [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
    .flatMap((d) => ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'].map((p) => path.join(d, p))),
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']
    .flatMap((n) => (process.env.PATH ?? '').split(':').map((d) => path.join(d, n))),
};

export function findBrowser() {
  if (process.env.DUMMYPASS_BROWSER) return process.env.DUMMYPASS_BROWSER;
  const found = (PLACES[process.platform] ?? PLACES.linux).find((p) => fs.existsSync(p));
  if (!found) throw new Error('Chrome was not found. Install Chrome or Chromium, or set DUMMYPASS_BROWSER to its path.');
  return found;
}

/** One DevTools connection. Many sessions share it; messages carry their sessionId. */
export class Cdp {
  #id = 0;
  #waiting = new Map();
  #listeners = new Set();
  #chunks = [];
  closed = false;

  constructor(proc) {
    this.proc = proc;
    this.out = proc.stdio[3];
    proc.stdio[4].on('data', (d) => this.#read(d));
    const end = () => {
      if (this.closed) return;
      this.closed = true;
      for (const w of this.#waiting.values()) w.reject(new Error('the browser was closed'));
      this.#waiting.clear();
      this.emit({ method: 'closed' });
    };
    proc.on('exit', end);
    proc.on('error', end);
    this.out.on('error', end);
    proc.stdio[4].on('error', end);
  }

  // Messages end with a NUL byte and can be many megabytes (screenshots), so join only at the end.
  #read(data) {
    let from = 0;
    for (let at; (at = data.indexOf(0, from)) >= 0; from = at + 1) {
      const text = Buffer.concat([...this.#chunks, data.subarray(from, at)]).toString();
      this.#chunks = [];
      this.#message(JSON.parse(text));
    }
    if (from < data.length) this.#chunks.push(data.subarray(from));
  }

  #message(m) {
    if (m.id === undefined) return this.emit(m);
    const w = this.#waiting.get(m.id);
    this.#waiting.delete(m.id);
    if (!w) return;
    if (w.raw) w.resolve(m);
    else if (m.error) w.reject(new Error(`${w.method}: ${m.error.message}`));
    else w.resolve(m.result);
  }

  emit(m) { for (const f of this.#listeners) f(m); }
  on(f) { this.#listeners.add(f); return () => this.#listeners.delete(f); }

  send(method, params = {}, sessionId, { raw = false } = {}) {
    if (this.closed) return Promise.reject(new Error('the browser was closed'));
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      this.#waiting.set(id, { resolve, reject, method, raw });
      this.out.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  /** Tab events reach us only through a session of our own, so the agent's tool cannot disturb it. */
  async ownSession() { return (await this.send('Target.attachToBrowserTarget')).sessionId; }

  async close() {
    if (this.closed) return;
    const gone = new Promise((r) => this.proc.once('exit', r));
    this.send('Browser.close').catch(() => {});
    const slow = setTimeout(() => this.proc.kill(), 3000);
    await gone;
    clearTimeout(slow);
  }
}

export async function launch({ profile, headless = false, args = [] }) {
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const proc = spawn(findBrowser(), [
    '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-features=PasswordLeakDetection', '--password-store=basic', '--use-mock-keychain',
    ...(headless || noDisplay ? ['--headless=new'] : []), ...args, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const cdp = new Cdp(proc);
  cdp.version = await cdp.send('Browser.getVersion');
  return cdp;
}
