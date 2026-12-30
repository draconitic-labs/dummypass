import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Agent } from './agent.js';
import { KEY, PASSWORD, site, USER } from './site.js';

process.env.DUMMYPASS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dummypass-test-'));
const { openGate } = await import('../src/gate.js');
const { Keeper } = await import('../src/keeper.js');
const { Vault } = await import('../src/vault.js');
const { hide } = await import('../src/swap.js');

let web, keeper, gate, agent, vault, page;
const asked = [];
let answer = true;
/** Every trace of the real password in some text. The middle of it is searched for on its own, in case a spelling is missed. */
const leaks = (text) => [...(hide(text, PASSWORD, '\0').includes('\0') ? ['the password'] : []), ...['R3al', 'ord+1', 'ord%2B1'].filter((s) => text.includes(s))];

before(async () => {
  web = await site();
  vault = await Vault.create('correct horse');
  vault.update((logins, secrets) => {
    logins.push({ name: 'site', username: USER, page: web.origin + '/plain', origins: [web.origin], ask: false, hasCode: true });
    secrets.site = { password: PASSWORD, code: KEY };
    logins.push({ name: 'careful', username: USER, page: web.origin + '/plain', origins: [web.origin], ask: true, hasCode: false });
    secrets.careful = { password: PASSWORD };
    logins.push({ name: 'both', username: USER, page: web.origin + '/plain', origins: [web.origin, web.other], ask: false, hasCode: false });
    secrets.both = { password: PASSWORD };
    logins.push({ name: 'wrong', username: USER, page: web.origin + '/plain', origins: [web.origin], ask: false, hasCode: false });
    secrets.wrong = { password: 'n0t-the-password' };
    logins.push({ name: 'command', username: USER, page: web.origin + '/plain', origins: [web.origin], ask: false, hasCode: false });
    secrets.command = { passwordFrom: `node -e "process.stdout.write(Buffer.from('${Buffer.from(PASSWORD).toString('base64')}','base64'))"` };
  });
  keeper = new Keeper({
    headless: true, args: ['--site-per-process', '--no-sandbox'],
    ask: { askPassphrase: async (m) => { asked.push(m); return 'correct horse'; }, askYes: async (m) => { asked.push(m); return answer; } },
  });
  gate = await openGate(() => keeper.browser(), (t) => keeper.clean(t));
  agent = await new Agent(gate.url).open();
});
after(async () => { agent.ws.close(); gate.close(); await keeper.close(); web.close(); fs.rmSync(process.env.DUMMYPASS_HOME, { recursive: true, force: true }); });
beforeEach(async () => {
  web.got.length = 0; asked.length = 0; answer = true;
  if (page) await agent.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  vault.update((_, s) => { for (const x of Object.values(s)) delete x.sentTo; });
});
const open = async (p, base = web.origin) => (page = await agent.tab(base + p));
const received = () => web.got.filter((g) => g.path !== '/collect');

test('signs in on an ordinary form', async () => {
  await open('/plain');
  const r = await keeper.signIn('site');
  assert.equal(new URL(r.url).pathname, '/welcome');
  const [g] = received();
  assert.equal(new URLSearchParams(g.body).get('password'), PASSWORD);
  assert.equal(new URLSearchParams(g.body).get('email'), USER);
  assert.match(asked[0], /wants to sign in to http:\/\/localhost:\d+ as pat@example.com/);
  assert.equal(vault.secret('site').sentTo.to, `POST ${web.origin}/session`);
});

for (const [p, read] of [
  ['/json', (g) => JSON.parse(g.body).password],
  ['/multipart', (g) => /name="password"\r\n\r\n([^]*?)\r\n--/.exec(g.body)[1]],
  ['/nested', (g) => JSON.parse(JSON.parse(new URLSearchParams(g.body).get('f.req'))[1]).password],
  ['/graphql', (g) => JSON.parse(g.body).variables.i.password],
  ['/action', (g) => JSON.parse(g.body)[1]],
  ['/xhr', (g) => new URLSearchParams(g.body).get('password')],
  ['/spa-steps', (g) => new URLSearchParams(g.body).get('password')],
  ['/shadow', (g) => new URLSearchParams(g.body).get('password')],
  ['/controlled', (g) => new URLSearchParams(g.body).get('password')],
]) {
  test(`${p}: the site gets the real password, the page's copy of the reply doesn't`, async () => {
    await open(p);
    await keeper.signIn('site');
    assert.equal(read(received().at(-1)), PASSWORD);
    if (p === '/json') assert.match(received().at(-1).body, /12345678901234567/, 'long numbers are left alone');
    assert.deepEqual(leaks(await page.eval('document.documentElement.outerHTML')), []);
  });
}

test('username on one page, password on the next', async () => {
  await open('/steps');
  await keeper.signIn('site');
  assert.deepEqual(received().map((g) => g.path), ['/steps2', '/session']);
});
for (const p of ['/code', '/six']) {
  test(`${p}: one-time code`, async () => {
    await open(p);
    const r = await keeper.signIn('site');
    assert.deepEqual(r.used, ['password', 'code']);
    assert.equal(new URL(r.url).pathname, '/welcome');
  });
}
test('a login without a saved code says so', async () => {
  await open('/code');
  await assert.rejects(keeper.signIn('command'), { kind: 'needs_code' });
  assert.equal(new URLSearchParams(received()[0].body).get('password'), PASSWORD, 'the password came from the command');
});
test('a form in a cross-site frame works when both sites belong to the login', async () => {
  await open('/framed');
  await keeper.signIn('both');
  assert.equal(new URLSearchParams(received()[0].body).get('password'), PASSWORD);
});
test('private windows are covered too', async () => {
  const { browserContextId } = await agent.send('Target.createBrowserContext');
  page = await agent.tab(`${web.origin}/plain`, browserContextId);
  await keeper.signIn('site', page.targetId);
  assert.equal(new URLSearchParams(received()[0].body).get('password'), PASSWORD);
});

test('a page that steals what is typed gets the dummy', async () => {
  await open('/thief');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '' });
  let loot = [];
  const poll = setInterval(async () => { try { loot = await page.eval('window.loot || []') ?? loot; } catch { /* between pages */ } }, 30);
  await keeper.signIn('site');
  clearInterval(poll);
  const stolen = web.got.filter((g) => g.path === '/collect').map((g) => g.body).join('\n');
  assert.match(stolen, /Dummy-/, 'the thief did get something');
  assert.deepEqual(leaks(stolen + JSON.stringify(loot)), []);
  assert.equal(new URLSearchParams(received()[0].body).get('password'), PASSWORD);
});

test('an agent with full DevTools access sees only the dummy', async () => {
  await open('/reflect'); // the server prints the password back, in the page and in a header
  const saw = [];
  agent.onEvent = async (m) => {
    saw.push(JSON.stringify(m));
    if (m.method === 'Fetch.requestPaused') agent.send('Fetch.continueRequest', { requestId: m.params.requestId }, m.sessionId).catch(() => {});
    if (m.method === 'Network.loadingFinished') agent.send('Network.getResponseBody', { requestId: m.params.requestId }, m.sessionId).then((r) => saw.push(r.base64Encoded ? Buffer.from(r.body, 'base64').toString() : r.body), () => {});
    if (m.method === 'Network.requestWillBeSent' && m.params.request.hasPostData) agent.send('Network.getRequestPostData', { requestId: m.params.requestId }, m.sessionId).then((r) => saw.push(r.postData), () => {});
  };
  await page.send('Network.enable', { maxPostDataSize: 1e6 });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `addEventListener('input', (e) => console.log('typed', e.target.value), true)` });
  await page.send('Runtime.enable');
  await keeper.signIn('site');
  await page.eval(`document.body.append('Your password is ' + decodeURIComponent('${encodeURIComponent(PASSWORD).replaceAll("'", '%27')}'))`); // a site that shows a stored password later on
  saw.push(await page.eval('document.documentElement.outerHTML'), JSON.stringify(await page.send('Accessibility.getFullAXTree')), JSON.stringify(await page.send('DOMSnapshot.captureSnapshot', { computedStyles: [] })));
  await new Promise((r) => setTimeout(r, 300));
  agent.onEvent = null;
  assert.equal(new URLSearchParams(received()[0].body).get('password'), PASSWORD);
  assert.match(saw.join('\n'), /You searched for/);
  assert.match(saw.join('\n'), /Dummy-/);
  for (const s of saw) if (leaks(s).length && process.env.SHOW) console.log('LEAK', s.slice(Math.max(0, s.indexOf('R3al') - 300), s.indexOf('R3al') + 60));
  assert.deepEqual(leaks(saw.join('\n')), []);
});

test('what the line refuses', async () => {
  await open('/plain');
  for (const [m, p, s] of [
    ['Fetch.enable', { patterns: [{ urlPattern: '*' }] }],
    ['Target.attachToBrowserTarget', {}],
    ['Target.exposeDevToolsProtocol', { targetId: page.targetId }],
    ['Target.attachToTarget', { targetId: page.targetId }],
    ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false }],
    ['Security.setIgnoreCertificateErrors', { ignore: true }],
    ['Security.setIgnoreCertificateErrors', { ignore: true }, page.sessionId],
    ['Security.setOverrideCertificateErrors', { override: true }, page.sessionId],
    ['Network.enable', { enableDurableMessages: true }, page.sessionId],
    ['Network.configureDurableMessages', {}, page.sessionId],
  ]) await assert.rejects(agent.send(m, p, s), /Dummypass does not allow/, m);
  await assert.rejects(agent.send('Extensions.loadUnpacked', { path: '/nowhere' }), /Dummypass does not allow/);
  for (const url of ['chrome://net-export', 'chrome://inspect', 'chrome://extensions']) {
    const inside = await agent.tab();
    await inside.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(inside.send('Runtime.evaluate', { expression: '1' }), /Dummypass does not allow/, url);
    await agent.send('Target.closeTarget', { targetId: inside.targetId });
  }
  await assert.rejects(new Agent(gate.url.slice(0, -4) + '0000').open(), /refused/);
  const { targetInfos } = await agent.send('Target.getTargets', { filter: [{}] });
  let checked = 0;
  for (const t of targetInfos.filter((x) => x.type === 'browser' || x.type === 'tab')) {
    // A tab closed a moment ago can still be on the list.
    const at = await agent.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch((e) => { if (!/No target with given id/.test(e.message)) throw e; });
    if (!at) continue;
    await assert.rejects(agent.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, at.sessionId), /Dummypass does not allow/, t.type);
    checked++;
  }
  assert.ok(checked > 0);
});

test('a page on another site gets nothing, even if it looks the same', async () => {
  await open('/plain', web.other);
  await assert.rejects(keeper.signIn('site'), { kind: 'wrong_page' });
  assert.equal(asked.length, 0);
  assert.equal(web.got.length, 0);
});
test('a page that lies about its address', async () => {
  await open('/plain', web.other);
  await page.eval(`history.replaceState({}, '', '/plain?${encodeURIComponent(web.origin)}'); document.title = '${web.origin}'; Object.defineProperty(document, 'domain', {get: () => 'localhost'}); document.head.insertAdjacentHTML('beforeend', '<base href="${web.origin}/">')`);
  await assert.rejects(keeper.signIn('site'), { kind: 'wrong_page' });
  await assert.rejects(keeper.signIn('site', web.origin), { kind: 'wrong_page' });
  assert.equal(web.got.length, 0);
});
test('a real sign-in form framed by another site is left alone', async () => {
  page = await agent.tab(`${web.other}/welcome`);
  await page.eval(`document.body.innerHTML = '<iframe src="${web.origin}/plain"></iframe>'`);
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(keeper.signIn('site'), { kind: 'wrong_page' });
  await open('/framed');
  await assert.rejects(keeper.signIn('site'), { kind: 'wrong_site' });
  assert.equal(web.got.length, 0);
});
test('a form pointed at another site sends it the dummy', async () => {
  await open('/plain');
  await page.eval(`document.forms[0].action = '${web.other}/collect'`);
  await assert.rejects(keeper.signIn('site'));
  assert.match(web.got[0].body, /Dummy-/);
  assert.deepEqual(leaks(JSON.stringify(web.got)), []);
});
test('a redirect that carries the request to another site is stopped', async () => {
  await open('/hop');
  await assert.rejects(keeper.signIn('site'), { kind: 'elsewhere' });
  assert.deepEqual(web.got.map((g) => g.path), ['/hop307']);
});
test('after the first sign-in the password goes to the same place or nowhere', async () => {
  await open('/plain');
  await keeper.signIn('site');
  await open('/plain');
  await page.eval(`document.forms[0].action = '/search'`); // same site, but it prints what it is sent
  await assert.rejects(keeper.signIn('site'), { kind: 'elsewhere' });
  assert.deepEqual(leaks(web.got.at(-1).body), []);
});
test('a renamed field on the first sign-in does not get it', async () => {
  await open('/plain');
  await page.eval(`document.forms[0].addEventListener('submit', () => { const p = document.querySelector('[type=password]'); p.name = 'comment'; })`);
  await assert.rejects(keeper.signIn('site'), { kind: 'elsewhere' });
  assert.deepEqual(leaks(JSON.stringify(web.got)), []);
});
for (const p of ['/hashed', '/tangled']) {
  test(`${p}: a page that scrambles the password is reported, and the real one stays home`, async () => {
    await open(p);
    await assert.rejects(keeper.signIn('site'), { kind: 'changed_in_page' });
    assert.deepEqual(leaks(JSON.stringify(web.got)), []);
  });
}
test('a sign-up form is not filled in', async () => {
  await open('/signup');
  await assert.rejects(keeper.signIn('site'), { kind: 'sign_up' });
});
test('the person can say no', async () => {
  await open('/plain');
  answer = false;
  await assert.rejects(keeper.signIn('careful'), { kind: 'denied' });
  assert.equal(asked.length, 1);
  assert.equal(web.got.length, 0);
});
test('a wrong password is reported, and the third time is the last', async () => {
  for (let i = 0; i < 3; i++) { await open('/plain'); await assert.rejects(keeper.signIn('wrong'), { kind: 'refused' }); }
  await assert.rejects(keeper.signIn('wrong'), { kind: 'paused' });
  assert.equal(received().length, 3);
});
test('the log has no password in it', () => {
  const log = fs.readFileSync(path.join(process.env.DUMMYPASS_HOME, 'log.jsonl'), 'utf8');
  assert.match(log, /signed in/);
  assert.deepEqual(leaks(log), []);
});
