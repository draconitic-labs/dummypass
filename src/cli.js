#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { askLine } from './ask.js';
import { readKey } from './totp.js';
import { exists, home, listLogins, originOf, pageOf, Vault, WrongPassphrase } from './vault.js';

const HELP = `Dummypass lets your AI agent sign in to websites without seeing your password.

  Put it in front of the browser tool your agent uses:
    claude mcp add browser -- dummypass npx -y @playwright/mcp@latest
    claude mcp add browser -- dummypass npx -y chrome-devtools-mcp@latest

  dummypass add <address>      Save a login for agents to use
      --name <name>            What to call it (default: the site's address)
      --username <name>
      --no-ask                 Don't ask you before each use (for test accounts)
      --password-from <cmd>    Get the password from a command each time, for example
                               "op read op://Private/GitHub/password"
      --code-from <cmd>        The same for the one-time code
      --password-stdin         Read the password from standard input
  dummypass list               Show saved logins
  dummypass remove <name>
  dummypass allow <name> <address>    Let a login be used on another address too
  dummypass forget-address <name>     Accept a new place for the password to be sent
  dummypass log                Show what was used, when, and by which agent
  dummypass check <address>    See whether a sign-in page works with Dummypass (sends nothing)
  dummypass demo               Watch it work on a page that tries to steal the password

  Logins are kept in ${home()}, encrypted with your passphrase.
`;

const [, , command, ...rest] = process.argv;
const flags = {};
const words = [];
for (let i = 0; i < rest.length; i++) {
  const m = /^--(name|username|password-from|code-from)$/.exec(rest[i]);
  if (m) flags[m[1]] = rest[++i];
  else if (/^--(no-ask|password-stdin|headless)$/.test(rest[i])) flags[rest[i].slice(2)] = true;
  else words.push(rest[i]);
}
const say = (s) => process.stdout.write(`${s}\n`);
const need = (v, what) => { if (!v) throw new Error(`Say ${what}. See: dummypass help`); return v; };

async function unlock() {
  const given = process.env.DUMMYPASS_PASSPHRASE;
  if (given !== undefined) return exists() ? Vault.unlock(given) : Vault.create(given);
  if (!exists()) {
    say('First, choose a passphrase. It encrypts your logins, and it is what you type to let an agent use them.');
    const first = await askLine('Passphrase: ', { hidden: true });
    if (first.length < 8) throw new Error('Use at least 8 characters. A few random words are easiest to remember.');
    if (await askLine('Again: ', { hidden: true }) !== first) throw new Error('Those were not the same.');
    return Vault.create(first);
  }
  for (let i = 0; ; i++) {
    try { return await Vault.unlock(await askLine('Passphrase: ', { hidden: true })); } catch (e) { if (!(e instanceof WrongPassphrase) || i === 2) throw e; say(e.message); }
  }
}

const find = (name) => { if (!listLogins().some((l) => l.name === name)) throw new Error(`There is no login called "${name}".`); return name; };

const commands = {
  async add() {
    const page = pageOf(need(words[0], 'which sign-in page the login is for'));
    say('Looking at the page. Nothing is sent to it.');
    // Learning now where the password goes, with no agent around, means an agent can't influence it later.
    const seen = await (await import('./check.js')).look(page.href).catch((e) => ({ kind: 'failed', detail: e.message }));
    const origin = seen.ok || seen.kind === 'username_first' ? originOf(seen.url) : page.origin;
    if (origin !== page.origin) say(`That page signs you in at ${origin}, so the login is for that address.`);
    if (seen.kind === 'changed_in_page') throw new Error('This site scrambles the password inside the page, so Dummypass can\'t sign in here. Nothing was saved.');
    if (!seen.ok) say(`Where it sends the password will be learned at the first sign-in${seen.kind === 'username_first' ? ', because it asks for the username first' : `. (${seen.detail})`}`);
    const taken = new Set(listLogins().map((l) => l.name));
    const vault = await unlock();
    const username = flags.username ?? await askLine('Username or email: ');
    const host = new URL(origin).host;
    const name = flags.name ?? (taken.has(host) ? `${host}/${username}` : host);
    if (taken.has(name)) throw new Error(`There is already a login called "${name}". Remove it first, or pick another with --name.`);
    const secret = seen.sentTo ? { sentTo: seen.sentTo } : {};
    if (flags['password-from']) secret.passwordFrom = flags['password-from'];
    else secret.password = flags['password-stdin'] ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '') : await askLine('Password: ', { hidden: true });
    if (!secret.password && !secret.passwordFrom) throw new Error('No password was given.');
    if (flags['code-from']) secret.codeFrom = flags['code-from'];
    else if (process.stdin.isTTY && !flags['password-stdin'] && !flags['password-from']) {
      const key = await askLine('Setup key for one-time codes, if the site uses them (Enter to skip): ', { hidden: true });
      if (key) { readKey(key); secret.code = key; }
    }
    const ask = flags['no-ask'] ? false : !process.stdin.isTTY || !/^n/i.test(await askLine('Ask you each time an agent wants to use it? [Y/n] '));
    vault.update((logins, secrets) => {
      logins.push({ name, username, page: page.origin + page.pathname, origins: [origin], ask, hasCode: !!(secret.code || secret.codeFrom) });
      secrets[name] = secret;
    });
    say(`Saved "${name}" for ${origin}.${seen.sentTo ? ` Its password only ever goes to ${seen.sentTo.to.slice(5)}.` : ''} ${ask ? 'You will be asked each time an agent wants to use it.' : 'Agents can use it without asking you.'}`);
    if (secret.password && !/(?=.*[^a-z]).{8}/i.test(secret.password)) say('This password is short or an ordinary word, so if the site ever prints it on a page, Dummypass can\'t tell it from other text.');
  },
  list() {
    const all = listLogins();
    if (!all.length) say('No logins yet. Add one with: dummypass add <address of the sign-in page>');
    for (const l of all) say(`${l.name}\n  ${l.origins.join(', ')} as ${l.username}${l.hasCode ? ', with one-time codes' : ''}, ${l.ask ? 'asks each time' : 'without asking'}`);
  },
  async remove() {
    const name = find(need(words[0], 'which login to remove'));
    (await unlock()).update((logins, secrets) => { logins.splice(logins.findIndex((l) => l.name === name), 1); delete secrets[name]; });
    say(`Removed "${name}".`);
  },
  async allow() {
    const name = find(need(words[0], 'which login'));
    const origin = originOf(need(words[1], 'which address to allow'));
    (await unlock()).update((logins) => { const l = logins.find((x) => x.name === name); if (!l.origins.includes(origin)) l.origins.push(origin); });
    say(`"${name}" can now also be used on ${origin}.`);
  },
  async 'forget-address'() {
    const name = find(need(words[0], 'which login'));
    (await unlock()).update((_, secrets) => { delete secrets[name].sentTo; });
    say(`The next time "${name}" is used, the address its password goes to will be learned again.`);
  },
  log() {
    let text = '';
    try { text = fs.readFileSync(path.join(home(), 'log.jsonl'), 'utf8'); } catch { return say('Nothing has been used yet.'); }
    for (const line of text.trim().split('\n')) {
      const e = JSON.parse(line);
      say(`${new Date(e.time).toLocaleString()}  ${e.login}  ${e.result}  by ${e.agent}  on ${e.site}`);
    }
  },
  async check() { await (await import('./check.js')).check(pageOf(need(words[0], 'which sign-in page')).href, say); },
  async demo() { await (await import('./demo.js')).demo({ headless: !!flags.headless, say }); },
};

try {
  if (!command || ['help', '--help', '-h'].includes(command)) say(HELP);
  else if (['--version', '-v'].includes(command)) say(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);
  else if (Object.hasOwn(commands, command)) await commands[command]();
  else await (await import('./mcp.js')).serve(command === '--' ? rest : [command, ...rest]);
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exitCode = 1;
}
