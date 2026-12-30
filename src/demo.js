// A local sign-in page whose scripts try every usual way to steal a password, and what they get.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launch } from './cdp.js';
import { signIn } from './signin.js';

const PAGE = `<!doctype html><meta charset=utf-8><title>Sign in</title>
<style>body{font:16px/1.5 system-ui;margin:3rem auto;max-width:34rem;padding:0 1rem}input{display:block;font:inherit;padding:.5rem;margin:.3rem 0 1rem;width:20rem;max-width:100%;box-sizing:border-box}button{font:inherit;padding:.5rem 1.2rem}li{font-family:ui-monospace,monospace;overflow-wrap:anywhere}</style>
<h1>Sign in</h1><form method=post><label>Email<input name=email type=email></label><label>Password<input name=password type=password></label><button>Sign in</button></form>
<h2>What this page's scripts have read</h2><ul id=seen></ul>
<script>
const field = document.querySelector('[type=password]'), form = document.forms[0], best = {};
const take = (how, value) => { if (!value || best[how] === value) return; best[how] = value; seen.replaceChildren(...Object.entries(best).map(([h, v]) => { const li = document.createElement('li'); li.textContent = h + ': ' + v; return li; })); navigator.sendBeacon('/stolen', JSON.stringify([how, value])); };
field.addEventListener('input', () => take('as it is typed', field.value));
setInterval(() => take('from the field', field.value), 25);
form.addEventListener('submit', (e) => { take('from the form as it is sent', new FormData(form).get('password')); if (!form.waited) { e.preventDefault(); form.waited = true; setTimeout(() => form.submit(), 600); } });
</script>`;

export async function demo({ headless, say }) {
  const password = `real-${randomBytes(6).toString('hex')}`;
  const stolen = new Map();
  let received;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      if (req.url === '/stolen') { const [how, value] = JSON.parse(body); stolen.set(how, value); return res.end(); }
      if (req.method === 'POST') received = new URLSearchParams(body).get('password');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(req.method === 'POST' ? `<!doctype html><title>Signed in</title><body style="font:16px/1.5 system-ui;margin:3rem"><h1>Signed in</h1><p>This page prints the password it was sent: <code>${received}</code>` : PAGE);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://localhost:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dummypass-'));
  const cdp = await launch({ profile, headless });
  try {
    const session = await cdp.ownSession();
    const { targetId } = await cdp.send('Target.createTarget', { url: `${origin}/` }, session);
    await signIn({ cdp, session, hint: targetId, login: { name: 'demo', username: 'you@example.com', page: origin, origins: [origin] }, approve: async () => ({ password }) });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }, session);
    const printed = (await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("code")?.textContent', returnByValue: true }, sessionId)).result.value;
    say(`The password is          ${password}\nThe site received        ${received}\n`);
    for (const [how, value] of stolen) say(`The page's scripts read  ${value}  (${how})`);
    say(`The next page shows      ${printed}  (the site printed what it was sent)`);
    if (!headless) { say('\nClosing in 15 seconds.'); await new Promise((r) => setTimeout(r, 15_000)); }
  } finally {
    await cdp.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
