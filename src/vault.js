// The logins file. Names, addresses and usernames are readable, so a locked vault can still say
// what it holds; passwords and code keys are encrypted. The readable part is authenticated along
// with the secrets, so editing it (say, to add another site to a login) makes the file refuse to open.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const home = () => process.env.DUMMYPASS_HOME || path.join(os.homedir(), '.dummypass');
export const vaultPath = () => path.join(home(), 'logins.json');
const KDF = { N: 2 ** 17, r: 8, p: 1 };

const derive = (passphrase, salt, { N, r, p }) => new Promise((resolve, reject) =>
  crypto.scrypt(passphrase.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r }, (e, k) => (e ? reject(e) : resolve(k))));

export class WrongPassphrase extends Error { constructor() { super('That passphrase does not open the logins file.'); } }

/** An http origin is only acceptable on this computer: anywhere else the network could read the password. */
export const originOf = (address) => pageOf(address).origin;

export function pageOf(address) {
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`); } catch { throw new Error(`"${address}" is not a web address.`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`"${address}" is not a web address.`);
  const here = u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || u.hostname === '[::1]' || /^127(\.\d+){3}$/.test(u.hostname);
  if (u.protocol === 'http:' && !here) throw new Error(`${u.origin} is not encrypted, so anyone on the network could read the password. Use the https address.`);
  return u;
}

function read() {
  let text;
  try { text = fs.readFileSync(vaultPath(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const file = JSON.parse(text);
  if (file.format !== 'dummypass-1') throw new Error(`${vaultPath()} was made by a different version.`);
  return file;
}

export const exists = () => read() !== null;

/** What anyone may see: [{name, username, page, origins, ask, hasCode}]. */
export const listLogins = () => read()?.logins ?? [];

function open(file, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.nonce, 'base64'));
  d.setAAD(Buffer.from(JSON.stringify([file.kdf, file.logins])));
  const sealed = Buffer.from(file.secrets, 'base64');
  d.setAuthTag(sealed.subarray(-16));
  try { return JSON.parse(Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()])); } catch { throw new WrongPassphrase(); }
}

/** An unlocked vault holds the key only. Secrets are decrypted for the moment they're used. */
export class Vault {
  #key;
  constructor(key, kdf) { this.#key = key; this.kdf = kdf; }

  static async create(passphrase) {
    if (exists()) throw new Error('A logins file already exists.');
    const kdf = { ...KDF, salt: crypto.randomBytes(16).toString('base64') };
    const v = new Vault(await derive(passphrase, Buffer.from(kdf.salt, 'base64'), kdf), kdf);
    v.#write([], {});
    return v;
  }

  static async unlock(passphrase) {
    const file = read();
    if (!file) throw new Error('No logins yet. Add one with: dummypass add https://example.com/login');
    const v = new Vault(await derive(passphrase, Buffer.from(file.kdf.salt, 'base64'), file.kdf), file.kdf);
    open(file, v.#key);
    return v;
  }

  #write(logins, secrets) {
    const nonce = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.#key, nonce);
    c.setAAD(Buffer.from(JSON.stringify([this.kdf, logins])));
    const sealed = Buffer.concat([c.update(JSON.stringify(secrets)), c.final(), c.getAuthTag()]);
    const file = { format: 'dummypass-1', kdf: this.kdf, logins, nonce: nonce.toString('base64'), secrets: sealed.toString('base64') };
    fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
    const tmp = `${vaultPath()}.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, vaultPath());
  }

  /** Read, change, write back. `change(logins, secrets)` edits both in place. */
  update(change) {
    const file = read();
    const secrets = open(file, this.#key);
    const result = change(file.logins, secrets);
    this.#write(file.logins, secrets);
    return result;
  }

  /** {password | passwordFrom, code | codeFrom, sentTo} for one login. */
  secret(name) {
    const file = read();
    const s = open(file, this.#key);
    if (!Object.hasOwn(s, name)) throw new Error(`There is no login called "${name}".`);
    return s[name];
  }
}

export function record(entry) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(home(), 'log.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
}
