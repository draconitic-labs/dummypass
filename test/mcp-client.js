// Talks to an MCP server over stdio, as an agent does.
import { spawn } from 'node:child_process';
import readline from 'node:readline';

export class McpClient {
  #id = 0; #wait = new Map(); all = [];
  constructor(file, args, env = {}) {
    this.proc = spawn(file, args, { stdio: ['pipe', 'pipe', process.env.SHOW ? 'inherit' : 'ignore'], env: { ...process.env, ...env } });
    readline.createInterface({ input: this.proc.stdout }).on('line', (l) => { this.all.push(l); const m = JSON.parse(l); if (m.id !== undefined && !m.method) { this.#wait.get(m.id)?.(m); this.#wait.delete(m.id); } else if (m.method === 'roots/list') this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [] } })}\n`); });
  }
  request(method, params = {}) { const id = ++this.#id; return new Promise((ok) => { this.#wait.set(id, ok); this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); }); }
  async start() {
    const r = await this.request('initialize', { protocolVersion: '2025-11-25', capabilities: { roots: {} }, clientInfo: { name: 'test-agent', version: '1' } });
    this.proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    this.instructions = r.result.instructions;
    this.tools = (await this.request('tools/list')).result.tools;
    return this;
  }
  async call(name, args = {}) { const r = await this.request('tools/call', { name, arguments: args }); if (r.error) throw new Error(r.error.message); return { text: r.result.content.map((c) => c.text ?? `[${c.type}]`).join('\n'), isError: !!r.result.isError }; }
  stop() { this.proc.stdin.end(); return new Promise((r) => this.proc.on('exit', r)); }
}
