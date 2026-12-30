// Puts the real password where the dummy is, in the body of one outgoing request, and the dummy
// back where the real one is in the reply. Works on text only: no browser, no network, no files.
import { randomInt } from 'node:crypto';

const LOWER = 'abcdefghijkmnopqrstuvwxyz', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ', DIGIT = '23456789';
const PASSWORDISH = /pass|pwd|pswd|\bpw\b|_pw|pw_|secret|credential|contrase|clave|senha|kennwort|parol|wachtwoord|haslo|motdepasse|mdp/i;

/** Letters, digits and one hyphen: no encoding a web page uses changes how it is written. */
export function makeDummy(length = 24) {
  const all = LOWER + UPPER + DIGIT;
  const pick = (set) => set[randomInt(set.length)];
  const head = length >= 20 ? 'Dummy-' : '';
  let s;
  do s = head + Array.from({ length: length - head.length }, () => pick(all)).join('');
  while (!/[a-z]/.test(s.slice(head.length)) || !/[A-Z]/.test(s.slice(head.length)) || !/\d/.test(s));
  return s;
}

const formEncode = (s) => new URLSearchParams([['', s]]).toString().slice(1);
const formDecode = (s) => { try { return decodeURIComponent(s.replaceAll('+', ' ')); } catch { return s; } };
const jsonEscape = (s) => JSON.stringify(s).slice(1, -1);

/** Where in a parsed JSON value the dummy stands alone, by the nearest name above it. */
function jsonPlaces(value, dummy, name, out) {
  if (typeof value === 'string') {
    if (value === dummy) out.push(name);
    else if (value.includes(dummy)) {
      let inner;
      try { inner = JSON.parse(value); } catch { out.push(null); return; }
      if (typeof inner === 'object') jsonPlaces(inner, dummy, name, out); else out.push(null);
    }
  } else if (Array.isArray(value)) value.forEach((v) => jsonPlaces(v, dummy, name, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes(dummy)) out.push(null);
      jsonPlaces(v, dummy, k, out);
    }
  }
}

/** Replace inside the original text, so spacing and long numbers stay exactly as the page wrote them. */
function swapJson(text, dummy, real) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (typeof value !== 'object') return null;
  const places = [];
  jsonPlaces(value, dummy, '', places);
  if (!places.length || places.includes(null)) return null;
  const parts = text.split(dummy);
  if (parts.length !== places.length + 1) return null;
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    // JSON held in a JSON string has its quotes escaped once more per level: " then \" then \\\".
    const slashes = /(\\*)"$/.exec(out);
    if (!slashes) return null;
    let v = real;
    for (let depth = Math.log2(slashes[1].length + 1) + 1; depth > 0; depth--) v = jsonEscape(v);
    out += v + parts[i];
  }
  return { text: out, names: places };
}

function swapForm(text, dummy, real) {
  const names = [];
  const out = text.split('&').map((pair) => {
    if (!pair.includes(dummy)) return pair;
    const eq = pair.indexOf('=');
    const value = formDecode(pair.slice(eq + 1));
    const name = formDecode(pair.slice(0, eq));
    if (eq >= 0 && value === dummy) { names.push(name); return `${pair.slice(0, eq)}=${formEncode(real)}`; }
    const inner = eq >= 0 && swapJson(value, dummy, real);
    if (!inner) { names.push(null); return pair; }
    names.push(...inner.names.map((n) => n || name));
    return `${pair.slice(0, eq)}=${formEncode(inner.text)}`;
  });
  return names.length && !names.includes(null) ? { text: out.join('&'), names } : null;
}

function swapMultipart(text, dummy, real, type) {
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (!boundary) return null;
  const names = [];
  const out = text.split(`--${boundary}`).map((part) => {
    if (!part.includes(dummy)) return part;
    const cut = part.indexOf('\r\n\r\n');
    const name = /\bname="([^"]*)"/i.exec(part.slice(0, cut))?.[1];
    if (cut < 0 || name === undefined) { names.push(null); return part; }
    const value = part.slice(cut + 4).replace(/\r\n$/, '');
    if (value === dummy) { names.push(name); return `${part.slice(0, cut + 4)}${real}\r\n`; }
    const inner = swapJson(value, dummy, real);
    if (!inner) { names.push(null); return part; }
    names.push(...inner.names.map((n) => n || name));
    return `${part.slice(0, cut + 4)}${inner.text}\r\n`;
  });
  return names.length && !names.includes(null) ? { text: out.join(`--${boundary}`), names } : null;
}

/**
 * The body with the real password in it, or null when the dummy isn't there as a whole value.
 * `names` are the field names it was found under.
 */
export function swapBody(body, contentType, dummy, real) {
  // latin1 keeps every byte of an upload as it was; the password itself goes in as UTF-8.
  const text = body.toString('latin1');
  if (!text.includes(dummy)) return null;
  const secret = Buffer.from(real, 'utf8').toString('latin1');
  const type = contentType ?? '';
  const r = /multipart\/form-data/i.test(type) ? swapMultipart(text, dummy, secret, type)
    : /^\s*[[{]/.test(text) ? swapJson(text, dummy, secret)
      : swapForm(text, dummy, real);
  return r && { body: Buffer.from(r.text, 'latin1'), names: r.names };
}

/** A name a site would give a password. Names outside this are accepted only where the form itself used them. */
export const looksLikePassword = (name) => PASSWORDISH.test(name);

/**
 * Whether a password can be told apart from ordinary words on a page. Hiding "admin" would tear
 * holes in every page that says admin.
 */
export function distinctive(secret) {
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(secret)).length;
  return secret.length >= 8 && kinds >= 2;
}

const NAMED = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };
const literal = (s) => s.replace(/[\\^$.*+?()[\]{}|\/-]/g, '\\$&');

/**
 * Matches the secret however a page or a tool has written it. Escaping happens character by character,
 * and servers mix styles, so each character may be plain, percent-encoded, an HTML entity or a JSON
 * escape, any number of layers deep, independent of its neighbours.
 */
function spelled(secret) {
  const slash = '(?:\\\\|%(?:25)*5[cC])';
  const hex = (n, width = 2) => n.toString(16).padStart(width, '0').replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`);
  const one = (c) => {
    const n = c.codePointAt(0);
    const bytes = [...Buffer.from(c, 'utf8')];
    const ways = [literal(c), bytes.map((b) => `%(?:25)*${hex(b)}`).join(''), `&(?:amp;)*#0*${n};`, `&(?:amp;)*#[xX]0*${hex(n, 1)};`,
      [...Array(c.length).keys()].map((i) => `${slash}+u${hex(c.charCodeAt(i), 4)}`).join('')];
    if (NAMED[c]) ways.push(`&(?:amp;)*${NAMED[c]};`);
    if (c === ' ') ways.push('\\+', '%(?:25)*2[bB]', '&nbsp;');
    if (n > 127) ways.push(literal(Buffer.from(c, 'utf8').toString('latin1'))); // a page we hold as bytes
    return `${slash}*(?:${ways.join('|')})`;
  };
  const ways = [[...secret].map(one).join('')];
  // Base64 depends on where in the text the secret starts, so there are three versions of its middle.
  const raw = Buffer.from(secret, 'utf8');
  for (let lead = 0; lead < 3; lead++) {
    const b64 = Buffer.concat([Buffer.alloc(lead), raw]).toString('base64').replace(/=+$/, '');
    const middle = b64.slice(lead ? lead + 1 : 0, Math.floor(((lead + raw.length) * 8) / 6));
    ways.push([...middle].map((c) => (c === '+' ? '(?:[+-]|%2[bB])' : c === '/' ? '(?:[/_]|\\\\/|%2[fF])' : c)).join(''));
  }
  ways.push([...raw].map((b) => hex(b)).join(''));
  return new RegExp(ways.join('|'), 'g');
}

const patterns = new Map();

/** Text with every spelling of the secret replaced. */
export function hide(text, secret, replacement) {
  if (!distinctive(secret)) return text;
  if (!patterns.has(secret)) patterns.set(secret, spelled(secret));
  return text.replace(patterns.get(secret), () => replacement);
}
