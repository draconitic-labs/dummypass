// Tries a sign-in page with a made-up login and stops the request before it leaves the computer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './cdp.js';
import { signIn } from './signin.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** {ok, url, sentTo, kind, detail} for one address. Nothing typed here reaches the site. */
export async function probe(cdp, address, { patience = 8000 } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: address }, cdp.ours);
  try {
    // Sign-in pages often redirect, and draw their form late.
    await sleep(2500);
    for (let i = 0; ; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets', {}, cdp.ours);
      const url = targetInfos.find((t) => t.targetId === targetId)?.url ?? address;
      const origin = new URL(url).origin;
      try {
        const r = await signIn({
          cdp, session: cdp.ours, hint: targetId, dry: true, patience,
          login: { name: 'check', username: 'someone@example.com', page: url, origins: [origin] },
          approve: async () => ({ password: 'n0t-a-real-password' }),
        });
        return { ok: true, url, sentTo: r.sentTo, detail: `The password is sent as "${r.sentTo.names.join('", "') || '(no name)'}" to ${r.sentTo.to.slice(5)}` };
      } catch (e) {
        if (['no_form', 'wrong_site'].includes(e.kind) && i < 2) { await sleep(2000); continue; }
        return { ok: false, url, kind: e.kind ?? 'failed', detail: e.message };
      }
    }
  } finally { await cdp.send('Target.closeTarget', { targetId }, cdp.ours).catch(() => {}); }
}

/** The same, in a browser of its own that is gone afterwards. */
export async function look(address) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dummypass-'));
  const cdp = await launch({ profile, headless: true });
  try {
    cdp.ours = await cdp.ownSession();
    return await probe(cdp, address);
  } finally {
    await cdp.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function check(address, say) {
  const r = await look(address);
  if (r.ok) say(`Works. ${r.detail}\nThe request was stopped here; nothing was sent.`);
  else if (r.kind === 'username_first') say('This page asks for the username first and shows the password field on a second step, so it can\'t be checked without a real username. Most pages like this work.');
  else say(`${r.kind === 'changed_in_page' ? 'Doesn\'t work' : 'Can\'t tell'}. ${r.detail}`);
}
