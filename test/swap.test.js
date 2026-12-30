import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distinctive, hide, looksLikePassword, makeDummy, swapBody } from '../src/swap.js';

const D = 'Dummy-abcDEF234ghiJKL567';
const swap = (text, type, real) => { const r = swapBody(Buffer.from(text), type, D, real); return r && { text: r.body.toString(), names: r.names }; };
const NASTY = ['a&b=c d+e%f', '"quoted\\slash"', "it's <b>&amp;", 'pässwörd€🔑', '$& $1 $$', '\u2028line', 'null', '{"a":1}'];

test('every way a page sends it, for passwords that need escaping', () => {
  for (const real of NASTY) {
    assert.equal(new URLSearchParams(swap(`a=1&password=${D}&b=2`, 'application/x-www-form-urlencoded', real).text).get('password'), real);
    assert.equal(JSON.parse(swap(`{ "u": "x", "password" : "${D}" }`, 'application/json', real).text).password, real);
    assert.equal(JSON.parse(JSON.parse(swap(JSON.stringify([JSON.stringify({ password: D })]), 'text/plain', real).text)[0]).password, real);
    const deep = swap(JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ password: D }) }) }), '', real);
    assert.equal(JSON.parse(JSON.parse(JSON.parse(deep.text).a).b).password, real);
    const form = swap(new URLSearchParams({ q: JSON.stringify({ password: D }) }).toString(), 'application/x-www-form-urlencoded', real);
    assert.equal(JSON.parse(new URLSearchParams(form.text).get('q')).password, real);
    const multi = swap(`--X\r\nContent-Disposition: form-data; name="password"\r\n\r\n${D}\r\n--X--\r\n`, 'multipart/form-data; boundary=X', real);
    assert.equal(multi.text, `--X\r\nContent-Disposition: form-data; name="password"\r\n\r\n${real}\r\n--X--\r\n`);
  }
});
test('nothing else in the body changes', () => {
  assert.equal(swap(`{"id": 12345678901234567890, "p": "${D}",\n "f": 1.0}`, 'application/json', 'x').text, '{"id": 12345678901234567890, "p": "x",\n "f": 1.0}');
  const bytes = Buffer.concat([Buffer.from('--X\r\nContent-Disposition: form-data; name="f"\r\n\r\n'), Buffer.from([0, 255, 128, 13, 10]), Buffer.from(`\r\n--X\r\nContent-Disposition: form-data; name="p"\r\n\r\n${D}\r\n--X--`)]);
  assert.ok(swapBody(bytes, 'multipart/form-data; boundary=X', D, 'é').body.includes(Buffer.from([0, 255, 128, 13, 10])));
});
test('only as a value of its own', () => {
  for (const [body, type] of [[`password=v1:${D}`, ''], [`${D}=1`, ''], [`{"password":"x${D}"}`, 'application/json'], [`{"${D}":1}`, 'application/json'],
    [`{"password":"${D}","log":"pw is ${D}"}`, 'application/json'], [D, 'text/plain'], [`password=${D}&note=my+${D}`, '']]) assert.equal(swap(body, type, 'real'), null, body);
});
test('names are reported', () => {
  assert.deepEqual(swap(`user[password]=${D}`, '', 'r').names, ['user[password]']);
  assert.deepEqual(swap(`{"variables":{"input":{"pwd":"${D}"}}}`, '', 'r').names, ['pwd']);
  assert.deepEqual(swap(`["a","${D}"]`, '', 'r').names, ['']);
  for (const n of ['password', 'user[password]', 'Passwd', 'j_password', 'contraseña', 'pw', 'login_pw', 'senha', 'PWD_BROWSER']) assert.ok(looksLikePassword(n), n);
  for (const n of ['comment', 'q', 'email', 'bio', 'power', 'name']) assert.ok(!looksLikePassword(n), n);
});
test('a dummy survives every encoding and says what it is', () => {
  for (let i = 0; i < 200; i++) { const d = makeDummy(); assert.match(d, /^Dummy-[A-Za-z0-9]{18}$/); assert.equal(encodeURIComponent(d), d); }
  assert.equal(makeDummy(8).length, 8);
});
test('hides any spelling', () => {
  for (const real of ['R3al p@ss&w"ord+1%é\'<b>', 'päss/wörd€+9', 'simple1234', 'a\\b"c/d 12']) {
    const e = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    const j = (s) => JSON.stringify(s).slice(1, -1);
    for (const s of [real, j(real), j(j(real)), e(real), j(e(real)), encodeURIComponent(real), encodeURIComponent(encodeURIComponent(real)), encodeURIComponent(j(j(real))),
      new URLSearchParams([['', real]]).toString().slice(1), [...real].map((c) => `&#${c.codePointAt(0)};`).join(''), [...real].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
      Buffer.from(real).toString('hex'), Buffer.from(real).toString('latin1')]) assert.equal(hide(`<${s}>`, real, 'X'), '<X>', s);
    for (const before of ['', 'u', 'me', 'pat:', 'pat@example.com:']) {
      for (const enc of ['base64', 'base64url']) {
        const out = hide(Buffer.from(before + real + ':x').toString(enc), real, '*');
        assert.ok(out.includes('*'), `${before} ${enc}`);
      }
    }
  }
});
test('ordinary words are left alone', () => {
  assert.equal(hide('admin dashboard password', 'admin', 'X'), 'admin dashboard password');
  assert.ok(!distinctive('password') && !distinctive('admin1') && distinctive('Test1234'));
});
