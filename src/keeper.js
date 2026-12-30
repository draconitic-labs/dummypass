// Holds the browser, the unlocked logins file and the answers people give, for one agent session.
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { askPassphrase, askYes, NoWindow } from './ask.js';
import { launch } from './cdp.js';
import { signIn, Trouble } from './signin.js';
import { hide } from './swap.js';
import { code } from './totp.js';
import { home, listLogins, record, Vault, WrongPassphrase } from './vault.js';

const plain = (s) => String(s).replace(/[^\p{L}\p{N} .,:@/_+-]/gu, '').slice(0, 80);

function fromCommand(command) {
  return new Promise((resolve, reject) => exec(command, { timeout: 120_000, windowsHide: true }, (e, out) => {
    const value = out?.replace(/\r?\n$/, '');
    // The command's own error text could quote the secret, so only the fact is passed on.
    if (e || !value) reject(new Trouble('no_password', 'The command that fetches this password did not return one. The person can run it in a terminal to see why.'));
    else resolve(value);
  }));
}

/** A browser profile of our own per running session: two sessions can't share one Chrome profile. */
function claimProfile() {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const lock = path.join(home(), `browser-${n}.lock`);
    try {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      try { process.kill(pid, 0); continue; } catch (e) { if (e.code === 'EPERM') continue; fs.rmSync(lock, { force: true }); }
    } catch { /* free */ }
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch { continue; }
    return { profile: path.join(home(), `browser-${n}`), release: () => fs.rmSync(lock, { force: true }) };
  }
}

export class Keeper {
  agent = 'An agent';
  #vault = null;
  #passphrase;
  #browser = null;
  #slot = null;
  #queue = Promise.resolve();
  #used = new Set();
  #wrong = new Map();

  constructor({ headless = false, args = [], ask = { askPassphrase, askYes } } = {}) {
    Object.assign(this, { headless, args, ask });
    this.#passphrase = process.env.DUMMYPASS_PASSPHRASE;
    delete process.env.DUMMYPASS_PASSPHRASE; // so that nothing started from here inherits it
  }

  browser() {
    if (this.#browser) return this.#browser;
    this.#slot ??= claimProfile();
    const starting = launch({ profile: this.#slot.profile, headless: this.headless, args: this.args }).then(async (cdp) => {
      cdp.urls = new Map(); // what every tab, worker and extension is showing now
      cdp.on((m) => {
        if (m.method === 'closed') this.#browser = null;
        if (m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') cdp.urls.set(m.params.targetInfo.targetId, m.params.targetInfo.url);
        if (m.method === 'Target.targetDestroyed') cdp.urls.delete(m.params.targetId);
      });
      cdp.ours = await cdp.ownSession();
      await cdp.send('Target.setDiscoverTargets', { discover: true, filter: [{}] }, cdp.ours);
      return cdp;
    });
    starting.catch(() => { this.#browser = null; });
    return (this.#browser = starting);
  }

  async close() {
    const cdp = await this.#browser?.catch(() => null);
    await cdp?.close();
    this.#slot?.release();
    this.#slot = null;
  }

  /** Remove any password used in this session from text on its way to the agent. */
  clean(text) {
    for (const s of this.#used) text = hide(text, s, '[hidden by Dummypass]');
    return text;
  }

  async #allowed(login, where) {
    const what = `${plain(this.agent)} wants to sign in to ${where.origin} as ${plain(login.username) || login.name}.`;
    const alone = () => new Trouble('needs_person', `"${login.name}" may only be used after the person says yes, and there is no screen here to ask on. For unattended runs it has to be added with --no-ask.`);
    const denied = () => new Trouble('denied', 'The person said no. Don\'t ask again unless they tell you to.');
    if (!this.#vault && this.#passphrase !== undefined) this.#vault = await Vault.unlock(this.#passphrase);
    if (!this.#vault) {
      for (let note = ''; ;) {
        const answer = await this.ask.askPassphrase(`${note}${what}\n\nType your Dummypass passphrase to allow it.`).catch((e) => { throw e instanceof NoWindow ? alone() : e; });
        if (answer === null) throw denied();
        try { this.#vault = await Vault.unlock(answer); return; } catch (e) { if (!(e instanceof WrongPassphrase)) throw e; }
        note = 'That passphrase was not right.\n\n';
      }
    }
    if (login.ask && !(await this.ask.askYes(what).catch((e) => { throw e instanceof NoWindow ? alone() : e; }))) throw denied();
  }

  signIn(name, tab) {
    const turn = this.#queue.then(() => this.#signIn(name, tab));
    this.#queue = turn.catch(() => {});
    return turn;
  }

  async #signIn(name, hint) {
    const login = listLogins().find((l) => l.name === name);
    if (!login) throw new Trouble('unknown', `There is no login called "${name}". list_logins shows the names.`);
    const recent = (this.#wrong.get(name) ?? []).filter((t) => Date.now() - t < 10 * 60_000);
    if (recent.length >= 3) throw new Trouble('paused', 'The site has refused this login three times in ten minutes. Ask the person to check it before trying again; more attempts could lock the account.');
    const cdp = await this.#browser;
    if (!cdp) throw new Trouble('wrong_page', `The browser is not open yet. Open ${login.page} with your browser tool, then call sign_in again.`);
    let site = login.origins[0];
    try {
      const done = await signIn({
        cdp, session: cdp.ours, login, hint,
        approve: async (where) => {
          site = where.origin;
          await this.#allowed(login, where);
          const s = this.#vault.secret(name);
          const password = s.password ?? await fromCommand(s.passwordFrom);
          this.#used.add(password);
          return { password, sentTo: s.sentTo, code: () => (s.code ? code(s.code) : s.codeFrom ? fromCommand(s.codeFrom) : null) };
        },
      });
      if (done.sentTo) this.#vault.update((_, secrets) => { secrets[name].sentTo ??= done.sentTo; });
      record({ agent: this.agent, login: name, site, result: 'signed in', to: done.sentTo?.to });
      return done;
    } catch (e) {
      if (e.kind === 'refused') this.#wrong.set(name, [...recent, Date.now()]);
      record({ agent: this.agent, login: name, site, result: e.kind ?? 'failed' });
      throw e;
    }
  }
}
