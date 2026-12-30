import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { code } from '../src/totp.js';
process.env.DUMMYPASS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dummypass-test-'));
const { listLogins, originOf, Vault, vaultPath } = await import('../src/vault.js');
after(() => fs.rmSync(process.env.DUMMYPASS_HOME, { recursive: true, force: true }));

test('one-time codes match RFC 6238', () => {
  const key = (secret, hash) => `otpauth://totp/x?secret=${secret}&digits=8&algorithm=${hash}`;
  assert.equal(code(key('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 'SHA1'), 59_000), '94287082');
  assert.equal(code(key('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA', 'SHA256'), 59_000), '46119246');
  assert.equal(code('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', 1111111109_000), '081804');
  assert.throws(() => code('not a key!'));
});
test('addresses', () => {
  assert.equal(originOf('https://Example.com:443/login?x'), 'https://example.com');
  assert.equal(originOf('example.com/login'), 'https://example.com');
  assert.equal(originOf('http://localhost:3000/a'), 'http://localhost:3000');
  assert.equal(originOf('https://user@evil.com/'), 'https://evil.com');
  assert.equal(originOf('https://gооgle.com'), 'https://xn--ggle-55da.com', 'look-alike letters show');
  for (const bad of ['http://example.com', 'file:///etc', 'javascript://x', 'http://127.example.com']) assert.throws(() => originOf(bad), bad);
});
test('the logins file', async () => {
  const v = await Vault.create('correct horse');
  v.update((l, s) => { l.push({ name: 'a', username: 'u', origins: ['https://a.example'], ask: true }); s.a = { password: 'hunter2hunter2' }; });
  const text = fs.readFileSync(vaultPath(), 'utf8');
  assert.ok(!text.includes('hunter2'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(vaultPath()).mode & 0o777, 0o600);
  assert.equal(listLogins()[0].username, 'u');
  assert.equal((await Vault.unlock('correct horse')).secret('a').password, 'hunter2hunter2');
  await assert.rejects(Vault.unlock('wrong'), /does not open/);
  // An agent that edits the readable part to add its own site, or to stop the questions, breaks the file.
  for (const edit of [(f) => f.logins[0].origins.push('https://evil.example'), (f) => { f.logins[0].ask = false; }]) {
    const f = JSON.parse(text); edit(f); fs.writeFileSync(vaultPath(), JSON.stringify(f));
    await assert.rejects(Vault.unlock('correct horse'));
    assert.throws(() => v.secret('a'));
  }
  fs.writeFileSync(vaultPath(), text);
});
