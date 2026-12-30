// A stand-in for the agent's browser tool: a plain DevTools client on the line Dummypass hands out,
// with none of the good manners of a real one.
export class Agent {
  #id = 0; #wait = new Map(); events = [];
  constructor(url) { this.url = url; }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, no) => { this.ws.onopen = ok; this.ws.onerror = () => no(new Error('refused')); });
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (!m.id) { this.events.push(m); this.onEvent?.(m); return; }
      const [ok, no] = this.#wait.get(m.id); this.#wait.delete(m.id);
      m.error ? no(new Error(m.error.message)) : ok(m.result);
    };
    return this;
  }
  send(method, params = {}, sessionId) { return new Promise((ok, no) => { const id = ++this.#id; this.#wait.set(id, [ok, no]); this.ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); }); }
  async tab(url, context) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', ...(context && { browserContextId: context }) });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = { targetId, sessionId, send: (m, p) => this.send(m, p, sessionId) };
    page.eval = async (expression) => { const r = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); return r.result.value; };
    page.goto = async (u) => {
      await page.send('Page.enable'); await page.send('Page.navigate', { url: u });
      for (let i = 0; i < 100 && !(await page.eval('document.readyState === "complete" && location.href !== "about:blank"').catch(() => false)); i++) await new Promise((r) => setTimeout(r, 50));
    };
    if (url) await page.goto(url);
    return page;
  }
}
