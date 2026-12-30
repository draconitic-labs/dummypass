// Watches the login's own site while a sign-in runs. The dummy becomes the real password in the
// one request that carries it, and any echo in the reply becomes the dummy again.
import { distinctive, hide, looksLikePassword, swapBody } from './swap.js';

const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/** "POST https://example.com/login/*": numbers and ids in the address change between visits, the rest doesn't. */
export function addressOf(method, url) {
  const u = new URL(url);
  const path = u.pathname.split('/').map((s) => (/^\d+$|^[0-9a-f-]{16,}$|^(?=.*\d)[\w-]{20,}$/i.test(s) ? '*' : s)).join('/');
  return `${method} ${u.origin}${path}`;
}

export class Wire {
  sent = null; // {to, names, status} once the real password went out
  tangled = false; // the password was there, but not as a value of its own
  withoutPassword = false; // the username went out and the dummy didn't
  elsewhere = null; // the page tried to send it to an address it wasn't sent to before
  requests = 0; // anything the page asked its site for since the last reset
  posts = 0;

  constructor(cdp, session, { origins, username, dummy, real, sentTo, dry = false }) {
    Object.assign(this, { cdp, session, origins, username, dummy, real, sentTo, dry, fieldName: '' });
  }

  async start() {
    this.stopListening = this.cdp.on((m) => {
      if (m.method === 'Fetch.requestPaused' && m.sessionId === this.session) {
        // A request left unanswered would hang the page, and one that failed to parse must not go out changed.
        this.#handle(m.params).catch(() => this.#go('Fetch.failRequest', m.params, { errorReason: 'BlockedByClient' }));
      }
    });
    await this.cdp.send('Fetch.enable', {
      patterns: this.origins.flatMap((o) => ['Document', 'XHR', 'Fetch'].map((resourceType) => ({ urlPattern: `${o}/*`, resourceType }))),
    }, this.session);
  }

  async stop() {
    await this.cdp.send('Fetch.disable', {}, this.session).catch(() => {});
    this.stopListening?.();
    this.real = '';
  }

  #go(method, p, params = {}) { return this.cdp.send(method, { requestId: p.requestId, ...params }, this.session).catch(() => {}); }

  async #handle(p) {
    if (p.responseStatusCode !== undefined || p.responseErrorReason) return this.#reply(p);
    const { method, url, headers, postDataEntries, postData } = p.request;
    this.requests++;
    if (!['POST', 'PUT', 'PATCH'].includes(method)) return this.#go('Fetch.continueRequest', p);
    this.posts++;
    const body = postDataEntries?.every((e) => e.bytes !== undefined)
      ? Buffer.concat(postDataEntries.map((e) => Buffer.from(e.bytes, 'base64'))) : Buffer.from(postData ?? '', 'utf8');
    // A 307 reply repeats the request we already changed. #reply has checked that it stays on the login's site.
    if (p.redirectedRequestId && this.sent) return this.#go('Fetch.continueRequest', p, { interceptResponse: true });

    const type = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const swapped = body.includes(this.dummy) ? swapBody(body, type, this.dummy, this.real) : null;
    if (!swapped) {
      const named = !!this.username && [this.username, encodeURIComponent(this.username)].some((u) => body.includes(u));
      // A password field that holds something else is the password after the page has scrambled it.
      if (body.includes(this.dummy) || (named && /(?:pass|pwd)[\w\].-]*"?\s*[=:]\s*"?[^&",}\s]{6}/i.test(body))) this.tangled = true;
      else if (named) this.withoutPassword = true;
      return this.dry && (this.tangled || named) ? this.#go('Fetch.failRequest', p, { errorReason: 'Aborted' }) : this.#go('Fetch.continueRequest', p);
    }
    const to = addressOf(method, url);
    const names = [...new Set(swapped.names)];
    const known = this.sentTo ? this.sentTo.to === to && names.every((n) => this.sentTo.names.includes(n))
      : names.every((n) => n === '' || n === this.fieldName || looksLikePassword(n));
    if (!this.origins.includes(originOf(url)) || !known) {
      this.elsewhere = { to, names };
      return this.#go('Fetch.continueRequest', p);
    }
    this.sent = { to, names, status: null };
    if (this.dry) return this.#go('Fetch.failRequest', p, { errorReason: 'Aborted' });
    return this.#go('Fetch.continueRequest', p, { postData: swapped.body.toString('base64'), interceptResponse: true });
  }

  async #reply(p) {
    if (p.responseStatusCode === undefined) return this.#go('Fetch.continueRequest', p);
    const status = p.responseStatusCode;
    const location = p.responseHeaders?.find((h) => h.name.toLowerCase() === 'location')?.value;
    if (location && (status === 307 || status === 308)) {
      let next;
      try { next = new URL(location, p.request.url).origin; } catch { next = null; }
      if (!this.origins.includes(next)) {
        this.elsewhere = { to: next, names: [] };
        return this.#go('Fetch.failRequest', p, { errorReason: 'BlockedByClient' });
      }
      return this.#go('Fetch.continueRequest', p);
    }
    this.sent.status = status;
    const plain = !distinctive(this.real);
    const headers = (p.responseHeaders ?? []).map((h) => ({ name: h.name, value: plain ? h.value : hide(h.value, this.real, this.dummy) }));
    const headersChanged = headers.some((h, i) => h.value !== p.responseHeaders[i].value);
    const redirect = status >= 300 && status < 400 && location;
    const type = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
    if (!redirect && !plain && /text\/(?!event-stream)|json|xml|javascript|^$/i.test(type)) {
      const got = await this.cdp.send('Fetch.getResponseBody', { requestId: p.requestId }, this.session);
      const bytes = Buffer.from(got.body, got.base64Encoded ? 'base64' : 'utf8');
      const text = bytes.toString('latin1');
      const clean = hide(text, this.real, this.dummy);
      if (clean !== text || headersChanged) {
        return this.#go('Fetch.fulfillRequest', p, {
          responseCode: status,
          responseHeaders: headers.filter((h) => !/^content-(length|encoding)$/i.test(h.name)),
          body: Buffer.from(clean, 'latin1').toString('base64'),
        });
      }
    }
    if (headersChanged) return this.#go('Fetch.continueResponse', p, { responseCode: status, responseHeaders: headers });
    return this.#go('Fetch.continueRequest', p);
  }
}
