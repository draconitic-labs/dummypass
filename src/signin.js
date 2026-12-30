// One sign-in, start to finish: find the form, ask the person, type the username and the dummy,
// submit, and follow the pages that come after (password on a second page, then a code).
import { CLICK, FOCUS, LENGTH, LOOK, SET, WORLD } from './page.js';
import { makeDummy } from './swap.js';
import { Wire } from './wire.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/** A problem to tell the agent about, in words it can act on. */
export class Trouble extends Error { constructor(kind, message) { super(message); this.kind = kind; } }

/** A tab with its frames, including the cross-site ones that live in other processes. */
class Tab {
  frames = new Set();
  constructor(cdp, target) { Object.assign(this, { cdp, target }); }

  async attach(ours) {
    this.session = (await this.cdp.send('Target.attachToTarget', { targetId: this.target.targetId, flatten: true }, ours)).sessionId;
    this.off = this.cdp.on((m) => {
      const inside = m.sessionId === this.session || this.frames.has(m.sessionId);
      if (inside && m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'iframe') {
        this.frames.add(m.params.sessionId);
        this.#watch(m.params.sessionId).catch(() => {});
      }
      if (inside && m.method === 'Target.detachedFromTarget') this.frames.delete(m.params.sessionId);
    });
    await this.#watch(this.session);
    return this;
  }

  #watch(session) {
    return this.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] }, session);
  }

  /**
   * Chrome applies a browser-wide interceptor only to pages loaded after it. Switching on an
   * interceptor of the tab's own, one that matches nothing, makes the open page pick up both.
   */
  async refresh() {
    for (const session of [this.session, ...this.frames]) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'about:none' }] }, session).catch(() => {});
    }
  }

  async detach(ours) {
    this.off?.();
    await this.cdp.send('Target.detachFromTarget', { sessionId: this.session }, ours).catch(() => {});
  }

  /** What each frame shows, first the ones with fields. A frame that is mid-navigation is skipped. */
  async look() {
    const seen = [];
    for (const session of [this.session, ...this.frames]) {
      try {
        const { frameTree } = await this.cdp.send('Page.getFrameTree', {}, session);
        if (session === this.session) this.url = frameTree.frame.url;
        const walk = async (node) => {
          try {
            const { executionContextId } = await this.cdp.send('Page.createIsolatedWorld', { frameId: node.frame.id, worldName: WORLD }, session);
            const r = await this.cdp.send('Runtime.evaluate', { expression: LOOK, contextId: executionContextId, returnByValue: true }, session);
            if (r.result?.value) seen.push({ session, context: executionContextId, origin: originOf(node.frame.url) ?? node.frame.securityOrigin, ...r.result.value });
          } catch { /* gone, or cross-site and seen through its own session */ }
          for (const c of node.childFrames ?? []) await walk(c);
        };
        await walk(frameTree);
      } catch { /* the frame closed */ }
    }
    return seen;
  }

  async call(form, fn, ...args) {
    const r = await this.cdp.send('Runtime.callFunctionOn', {
      functionDeclaration: fn, executionContextId: form.context, arguments: args.map((value) => ({ value })), returnByValue: true,
    }, form.session);
    if (r.exceptionDetails) throw new Error('the page changed while it was being filled in');
    return r.result.value;
  }

  async type(form, which, text, i = 0) {
    for (let n = 0; !(await this.call(form, FOCUS, which, i)); n++) {
      if (n === 5) throw new Error('the field could not be selected');
      await sleep(300);
    }
    await this.cdp.send('Input.insertText', { text }, form.session);
    if (await this.call(form, LENGTH, which, i) === text.length) return;
    if (await this.call(form, SET, which, i, text) !== text.length) throw new Error('the page did not accept what was typed');
  }

  async enter(form) {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', unmodifiedText: '\r', ...key }, form.session);
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, form.session);
  }
}

const has = (f) => f.password || f.codes > 0 || f.user;

/** The tab to use: on one of the login's own addresses, with a form, in front if there's a choice. */
async function findTab(cdp, ours, login, hint) {
  const { targetInfos } = await cdp.send('Target.getTargets', {}, ours);
  const pages = targetInfos.filter((t) => t.type === 'page' && (!hint || t.url.includes(hint) || t.targetId === hint));
  const mine = pages.filter((t) => login.origins.includes(originOf(t.url)));
  if (!mine.length) {
    const open = [...new Set(pages.map((t) => originOf(t.url)).filter((o) => o && o !== 'null'))];
    throw new Trouble('wrong_page', `"${login.name}" is a login for ${login.origins.join(' and ')}, and no open tab is there`
      + `${open.length ? ` (open now: ${open.join(', ')})` : ''}. Open ${login.page} in this browser, then call sign_in again.`);
  }
  let best = null;
  for (const target of mine) {
    const tab = await new Tab(cdp, target).attach(ours);
    const seen = await tab.look();
    const score = seen.some((f) => has(f) && f.visible) ? 2 : seen.some(has) ? 1 : 0;
    if (!best || score > best.score) { await best?.tab.detach(ours); best = { tab, score }; } else await tab.detach(ours);
    if (score === 2) break;
  }
  return best.tab;
}

/**
 * login: {name, username, page, origins}. approve(form): asks the person and returns {password, code(), sentTo}.
 * Returns {url, sentTo, used}; throws Trouble with a sentence for the agent otherwise.
 */
export async function signIn({ cdp, session: ours, login, hint, approve, dry = false, patience = 15000 }) {
  const tab = await findTab(cdp, ours, login, hint);
  let wire = null;
  const used = [];
  try {
    /** The form in the first allowed frame that has one; a form in any other frame is never touched. */
    const form = async (wanted = has) => {
      const seen = (await tab.look()).filter(wanted);
      const ok = login.origins.includes(originOf(tab.url)) ? seen.filter((f) => login.origins.includes(f.origin)) : [];
      if (!ok.length && seen.length) {
        const where = login.origins.includes(originOf(tab.url)) ? seen[0].origin : originOf(tab.url);
        throw new Trouble('wrong_site', `The form is on ${where}, and "${login.name}" may only be used on ${login.origins.join(' and ')}. Nothing was filled in. `
          + `If ${where} really belongs to this site, the person can allow it with: dummypass allow ${login.name} ${where}`);
      }
      return ok.find((f) => f.password) ?? ok.find((f) => f.codes) ?? ok[0] ?? null;
    };
    const until = async (test, ms) => {
      for (const end = Date.now() + ms; ;) {
        const v = await test();
        if (v || Date.now() > end) return v;
        await sleep(150);
      }
    };

    let now = await until(form, 5000);
    if (now?.signUp || (!now && (await tab.look()).some((f) => f.signUp))) {
      throw new Trouble('sign_up', 'This is a form for a new account or a new password, not a sign-in form.');
    }
    if (!now) {
      throw new Trouble('no_form', `There is no sign-in form at ${tab.url}. If the page has a "Sign in" button, click it first; if you are signed in already, carry on.`);
    }
    const secret = await approve({ origin: now.origin, url: tab.url });
    now = await form() ?? now;

    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, tab.session).catch(() => {});
    if (!now.visible) await cdp.send('Page.bringToFront', {}, tab.session).catch(() => {});

    const dummy = makeDummy(now.room >= 8 && now.room < 24 ? now.room : 24);
    wire = new Wire(cdp, ours, { origins: login.origins, username: login.username, dummy, real: secret.password, sentTo: secret.sentTo, dry });
    await wire.start();
    await tab.refresh();

    const submit = async (f) => {
      wire.requests = 0;
      const page = tab.url;
      await tab.enter(f);
      const moved = await until(async () => {
        if (wire.requests) return true;
        const v = await tab.look();
        return tab.url !== page || !v.some((x) => x.context === f.context && has(x));
      }, 1200);
      if (!moved) await tab.call(f, CLICK).catch(() => {});
    };

    let usernameSent = false;
    for (let step = 0; step < 6; step++) {
      if (now.password) {
        if (now.user && login.username) await tab.type(now, 'user', login.username);
        wire.fieldName = now.fieldName;
        await tab.type(now, 'password', dummy);
        await submit(now);
        await until(() => wire.sent?.status || (dry && (wire.sent || wire.withoutPassword)) || wire.elsewhere || wire.tangled, patience);
        if (wire.elsewhere) {
          throw new Trouble('elsewhere', `The page tried to send the password to ${wire.elsewhere.to}${secret.sentTo ? `, but it has always gone to ${secret.sentTo.to}` : ' under a name that is not a password\'s'}. It was given the dummy instead. `
            + `If the site has changed its sign-in, the person can accept the new address with: dummypass forget-address ${login.name}`);
        }
        if (!wire.sent) {
          if (wire.tangled || (wire.withoutPassword && !dry)) {
            throw new Trouble('changed_in_page', 'This site scrambles the password inside the page before sending it, so there was nothing to swap and the real password was not used. Dummypass can\'t sign in here; the person has to.');
          }
          throw new Trouble('not_sent', wire.withoutPassword
            ? 'The page sends the username without the password as it was typed. It either checks the username first, which is fine, or scrambles the password, which Dummypass can\'t work with.'
            : 'The form was filled in, but the page didn\'t send the password. Look at the page: it may want a checkbox, a CAPTCHA or another button first.');
        }
        if (dry) return { url: tab.url, sentTo: { to: wire.sent.to, names: wire.sent.names }, used };
        used.push('password');
        const left = await until(async () => !(await tab.look()).some((f) => f.password), 4000);
        if (!left) {
          throw new Trouble('refused', `The site answered ${wire.sent.status} and is still showing the sign-in form. The username or password may be out of date, or the page wants something else; look at the page. Don't keep retrying: some sites lock an account after a few wrong passwords.`);
        }
      } else if (now.codes) {
        const code = await secret.code?.();
        if (!code) throw new Trouble('needs_code', 'The site is asking for a one-time code and none is saved for this login. Ask the person for the code, or to finish this step.');
        try {
          if (now.codes > 1) for (let i = 0; i < Math.min(now.codes, code.length); i++) await tab.type(now, 'codes', code[i], i);
          else await tab.type(now, 'codes', code);
        } catch { /* many pages move on by themselves at the last digit */ }
        if (await until(async () => !(await tab.look()).some((f) => f.codes), 800) !== true) await submit(now);
        used.push('code');
        if (!(await until(async () => !(await tab.look()).some((f) => f.codes), 8000))) throw new Trouble('refused', 'The site did not accept the one-time code. Look at the page.');
      } else if (now.user && !usernameSent) {
        if (dry) throw new Trouble('username_first', 'This page asks for the username first, so the password step can\'t be seen without a real one.');
        await tab.type(now, 'user', login.username);
        await submit(now);
        usernameSent = true;
        if (!(await until(() => form((f) => f.password || f.codes), 8000))) {
          throw new Trouble('no_form', 'The username was entered, but no password field followed. Look at the page: it may offer a passkey, a link by email or another sign-in service.');
        }
      } else break;

      // The next page may ask for a code. Give it a moment to appear, and no longer.
      now = await until(() => form((f) => f.password || f.codes).catch((e) => { if (used.length) return null; throw e; }), used.length ? 1500 : 0);
      if (!now) break;
    }
    if (!used.length) throw new Trouble('no_form', 'Nothing was filled in. Look at the page.');
    await tab.look();
    return { url: tab.url, sentTo: wire.sent && { to: wire.sent.to, names: wire.sent.names }, used };
  } finally {
    await wire?.stop();
    await tab.detach(ours);
  }
}
