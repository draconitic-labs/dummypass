// The line the agent's browser tool gets: ordinary DevTools over a WebSocket, minus the few commands
// that could reach the real password. Chrome starts when the tool first connects.
import crypto from 'node:crypto';
import http from 'node:http';

const KEPT = 'keeping replies as they were on the network';
const REFUSED = {
  'Target.attachToBrowserTarget': 'a second browser-wide connection',
  'Target.exposeDevToolsProtocol': 'handing the DevTools line to a web page',
  'Target.sendMessageToTarget': 'the old way of addressing tabs',
  'Security.handleCertificateError': 'accepting a bad certificate',
  'Network.configureDurableMessages': KEPT,
};

/**
 * Why a command is not passed on, or null. `kind` and `url` are those of what the session it is sent
 * to is attached to.
 */
export function refusal(method, params, kind, url = '') {
  // Chrome's own pages can record the network or open other ways in, and so can extensions.
  if (method.startsWith('Extensions.') || /^(?!chrome:\/\/(newtab|new-tab-page)\b)(chrome|chrome-extension|chrome-untrusted|devtools):/.test(url)) return 'work inside Chrome\'s own pages and extensions';
  if (REFUSED[method]) return REFUSED[method];
  // At the browser level an interceptor sits closest to the network, after the real password is in.
  if (method.startsWith('Fetch.') && !['page', 'iframe', 'worker', 'service_worker', 'shared_worker'].includes(kind)) return 'browser-wide request interception';
  // Chrome keeps these copies from before an echoed password is taken out.
  if (method === 'Network.enable' && params?.enableDurableMessages) return KEPT;
  // Without certificate checks, whoever is on the network path could be the one receiving the password.
  if (method === 'Security.setIgnoreCertificateErrors' && params?.ignore) return 'switching off certificate checks';
  if (method === 'Security.setOverrideCertificateErrors' && params?.override) return 'switching off certificate checks';
  if (['Target.attachToTarget', 'Target.setAutoAttach', 'Target.autoAttachRelated'].includes(method) && params?.flatten !== true
    && !(method === 'Target.setAutoAttach' && params?.autoAttach === false)) return 'the old way of addressing tabs';
  return null;
}

/** Just enough of RFC 6455 for one local client: text messages, fragments, ping and close. */
class Socket {
  #left = Buffer.alloc(0);
  #parts = [];
  constructor(raw, onText, onClose) {
    this.raw = raw;
    this.onText = onText;
    raw.on('data', (d) => this.#read(d));
    raw.on('close', onClose);
    raw.on('error', () => raw.destroy());
  }

  send(text) { this.#frame(1, Buffer.from(text)); }

  #frame(op, data) {
    if (this.raw.destroyed) return;
    const n = data.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.alloc(n < 65536 ? 4 : 10);
    if (n >= 126) {
      head[0] = 0x80 | op;
      head[1] = n < 65536 ? 126 : 127;
      if (n < 65536) head.writeUInt16BE(n, 2); else head.writeBigUInt64BE(BigInt(n), 2);
    }
    this.raw.write(head);
    this.raw.write(data);
  }

  #read(d) {
    let b = this.#left.length ? Buffer.concat([this.#left, d]) : d;
    for (;;) {
      if (b.length < 2) break;
      const [last, op] = [b[0] & 128, b[0] & 15];
      let [at, n] = [2, b[1] & 127];
      if (n === 126) { if (b.length < 4) break; n = b.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (b.length < 10) break; n = Number(b.readBigUInt64BE(2)); at = 10; }
      if (!(b[1] & 128) || n > 512 * 1024 * 1024) return this.raw.destroy();
      if (b.length < at + 4 + n) break;
      const mask = b.subarray(at, at + 4);
      const data = Buffer.from(b.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
      b = b.subarray(at + 4 + n);
      if (op === 8) { this.#frame(8, data); this.raw.end(); return; }
      if (op === 9) this.#frame(10, data);
      if (op > 2) continue;
      this.#parts.push(data);
      if (last) { const text = Buffer.concat(this.#parts).toString(); this.#parts = []; this.onText(text); }
    }
    this.#left = Buffer.from(b);
  }
}

/**
 * `browser()` returns the running Cdp, starting Chrome if it isn't. `clean` takes used passwords out
 * of everything the tool is told, wherever a site may have printed them. Resolves to {url, close}.
 */
export function openGate(browser, clean) {
  const path = `/${crypto.randomBytes(24).toString('hex')}`;
  const server = http.createServer((_, res) => { res.writeHead(404); res.end(); });

  server.on('upgrade', (req, raw) => {
    // Web pages always send an Origin and can't guess the path; the agent's tool sends no Origin.
    if (req.url !== path || req.headers.origin || !req.headers['sec-websocket-key']) return raw.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    raw.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    raw.setNoDelay(true);
    serve(raw);
  });

  async function serve(raw) {
    const early = [];
    let take = (text) => early.push(text);
    let gone = () => { gone = null; };
    const socket = new Socket(raw, (t) => take(t), () => gone?.());
    let cdp, root;
    try { cdp = await browser(); root = await cdp.ownSession(); } catch { return raw.destroy(); }

    const tell = (m) => {
      const text = JSON.stringify(m);
      socket.send(clean(text) === text ? text : JSON.stringify(m, (_, v) => (typeof v === 'string' ? clean(v) : v)));
    };
    const kinds = new Map([[root, { type: 'browser' }]]); // session -> what it is attached to
    const off = cdp.on((m) => {
      if (m.method === 'closed') return raw.destroy();
      if (!kinds.has(m.sessionId)) return;
      if (m.method === 'Target.attachedToTarget') kinds.set(m.params.sessionId, m.params.targetInfo);
      if (m.method === 'Target.detachedFromTarget') kinds.delete(m.params.sessionId);
      const { sessionId, ...rest } = m;
      tell(sessionId === root ? rest : m);
    });
    const end = () => { off(); cdp.send('Target.detachFromTarget', { sessionId: root }).catch(() => {}); };
    if (gone === null) return end();
    gone = end;

    take = async (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return raw.destroy(); }
      const session = m.sessionId ?? root;
      const answer = (body) => tell({ id: m.id, ...body, ...(m.sessionId && { sessionId: m.sessionId }) });
      if (!kinds.has(session)) return answer({ error: { code: -32001, message: 'Session with given id not found.' } });
      const at = kinds.get(session);
      const no = refusal(m.method, m.params, at.type, cdp.urls.get(at.targetId));
      if (no) return answer({ error: { code: -32000, message: `Dummypass does not allow ${no}, because it could expose a password.` } });
      try {
        const r = await cdp.send(m.method, m.params, session, { raw: true });
        answer(r.error ? { error: r.error } : { result: r.result });
      } catch { raw.destroy(); }
    };
    early.splice(0).forEach(take);
  }

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `ws://127.0.0.1:${server.address().port}${path}`,
    close: () => { server.close(); server.closeAllConnections(); },
  })));
}
