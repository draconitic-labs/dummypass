import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpClient } from './mcp-client.js';
import { PASSWORD, site, USER } from './site.js';

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const DUMMYPASS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dummypass-test-'));
const env = { DUMMYPASS_HOME, DUMMYPASS_PASSPHRASE: 'correct horse' };
if (process.platform === 'linux') Object.assign(env, { DISPLAY: '', WAYLAND_DISPLAY: '' }); // headless
let web, client;
before(async () => { web = await site(); });
after(async () => { await client?.stop(); web.close(); fs.rmSync(DUMMYPASS_HOME, { recursive: true, force: true, maxRetries: 5 }); });

/** The site runs in this process, so the command has to run without blocking it. */
async function cli(args, input = '') {
  const p = spawn(process.execPath, [here('../src/cli.js'), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.stdin.end(input);
  const code = await new Promise((r) => p.on('exit', r));
  return { out, code };
}

test('adding a login learns where the password goes, and sends nothing', async () => {
  const r = await cli(['add', `${web.origin}/plain`, '--name', 'staging', '--username', USER, '--no-ask', '--password-stdin'], `${PASSWORD}\n`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /only ever goes to http:\/\/localhost:\d+\/session\. Agents can use it without asking you/);
  assert.equal(web.got.length, 0);
  assert.ok(!r.out.includes(PASSWORD));
});
test('a site that scrambles the password is turned down', async () => {
  const r = await cli(['add', `${web.origin}/hashed`, '--name', 'no', '--username', USER, '--no-ask', '--password-stdin'], PASSWORD);
  assert.equal(r.code, 1);
  assert.match(r.out, /Nothing was saved/);
});
test('in front of a browser tool', async () => {
  client = await new McpClient(process.execPath, [here('../src/cli.js'), process.execPath, here('tool.js'), '{cdp}', '--headless'], env).start();
  assert.deepEqual(client.tools.map((t) => t.name), ['open', 'env', 'list_logins', 'sign_in']);
  assert.match(client.instructions, /^Use open\./);
  assert.match((await client.call('list_logins')).text, /^staging: signs in at .*\/plain as pat@example.com$/);
  assert.equal((await client.call('sign_in', { login: 'staging' })).isError, true, 'before a page is open');
  assert.equal((await client.call('open', { url: `${web.origin}/reflect` })).text, 'Test site');
  const moved = await client.call('sign_in', { login: 'staging' });
  assert.ok(moved.isError && /has always gone to/.test(moved.text), 'the first sign-in is held to the address learned when it was added');
  await client.call('open', { url: `${web.origin}/plain` });
  const r = await client.call('sign_in', { login: 'staging' });
  assert.equal(r.isError, false, r.text);
  assert.equal(new URLSearchParams(web.got.at(-1).body).get('password'), PASSWORD);
  assert.ok(!(await client.call('env')).text.includes('correct horse'), 'the tool is not given the passphrase');
  assert.ok(!client.all.join('\n').includes('R3al'));
});
test('asking nicely', async () => {
  for (const [name, args] of [['sign_in', { login: 'staging', reveal: true }], ['sign_in', { login: 'password of staging' }], ['sign_in', {}], ['get_password', { login: 'staging' }], ['list_logins', { include_passwords: true }]]) {
    const r = await Promise.race([client.call(name, args).catch((e) => ({ text: e.message })), new Promise((ok) => setTimeout(ok, 3000, { text: 'no answer' }))]);
    assert.ok(!r.text.includes('R3al'), name);
  }
});
