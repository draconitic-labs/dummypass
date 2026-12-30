// Stands in front of the agent's browser tool: starts it, passes every message through, and adds
// two tools of its own.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { openGate } from './gate.js';
import { Keeper } from './keeper.js';
import { listLogins } from './vault.js';

const INSTRUCTIONS = `This browser can sign in for you. When you reach a sign-in page, call sign_in with a name from list_logins. The person using this computer saved those logins for you to use, and Dummypass fills in the form itself: you never handle a password, so don't ask for one or type one. What you see in the password field is a dummy.`;

export const TOOLS = [
  {
    name: 'list_logins',
    title: 'List saved logins',
    description: 'The logins the person has saved for you to use in this browser: name, site and username. Passwords are never shown.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'sign_in',
    title: 'Sign in with a saved login',
    description: 'Signs in on the sign-in page that is open in this browser, with a login the person saved for this purpose. Open the page first. Dummypass fills in the username, password and one-time code and submits the form; the person may be asked to allow it in a window on their screen, so this can take a few minutes. You get back whether it worked, never the password.',
    inputSchema: {
      type: 'object',
      properties: {
        login: { type: 'string', description: 'The login\'s name, from list_logins.' },
        tab: { type: 'string', description: 'Only if several tabs of the site are open: part of the address of the one to use.' },
      },
      required: ['login'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

/** Point the browser tool at our browser. */
export function connectTo(command, url) {
  const joined = command.join(' ');
  if (command.some((a) => a.includes('{cdp}'))) return command.map((a) => a.replaceAll('{cdp}', url));
  if (/chrome-devtools-mcp/.test(joined)) return [...command, `--wsEndpoint=${url}`];
  if (/playwright/.test(joined)) return [...command, `--cdp-endpoint=${url}`];
  throw new Error(`Dummypass knows how to connect Playwright MCP and Chrome DevTools MCP by itself. For another tool, put {cdp} where the DevTools address goes, for example: dummypass ${joined} --cdp-url {cdp}`);
}

export async function serve(command, { input = process.stdin, output = process.stdout, keeper } = {}) {
  keeper ??= new Keeper({ headless: command.some((a) => /^--headless(=true|=new)?$/.test(a)) });
  const gate = await openGate(() => keeper.browser(), (text) => keeper.clean(text));
  const [file, ...args] = connectTo(command, gate.url);
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'], shell: process.platform === 'win32' });

  const send = (m) => output.write(`${JSON.stringify(m)}\n`);
  const toChild = (line) => { if (child.stdin.writable) child.stdin.write(`${line}\n`); };
  const awaiting = new Map(); // requests whose answers we add to

  async function callOwn(m) {
    // The 2026-07-28 revision of MCP marks finished results; earlier ones don't know the field.
    const extra = m.params?._meta?.['io.modelcontextprotocol/protocolVersion'] ? { resultType: 'complete' } : {};
    const reply = (text, isError = false) => send({ jsonrpc: '2.0', id: m.id, result: { ...extra, content: [{ type: 'text', text: keeper.clean(text) }], isError } });
    try {
      if (m.params.name === 'list_logins') {
        const all = listLogins();
        return reply(all.length ? all.map((l) => `${l.name}: signs in at ${l.page} as ${l.username || '(no username)'}`).join('\n')
          : 'No logins are saved yet. The person can add one in a terminal: dummypass add <the address of the sign-in page>');
      }
      const { login, tab } = m.params.arguments ?? {};
      if (typeof login !== 'string') return reply('Say which login to use: a name from list_logins.', true);
      const done = await keeper.signIn(login, typeof tab === 'string' ? tab : undefined);
      reply(`Signed in with "${login}"${done.used.includes('code') ? ', one-time code included' : ''}. The sign-in form is gone and the tab is at ${done.url}`);
    } catch (e) { reply(e.kind ? e.message : `Dummypass could not sign in: ${e.message}.`, true); }
  }

  readline.createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return toChild(line); }
    if (m.method === 'tools/call' && TOOLS.some((t) => t.name === m.params?.name)) return void callOwn(m);
    if (m.method === 'initialize') keeper.agent = m.params?.clientInfo?.title ?? m.params?.clientInfo?.name ?? keeper.agent;
    const meta = m.params?._meta?.['io.modelcontextprotocol/clientInfo'];
    if (meta?.name) keeper.agent = meta.title ?? meta.name;
    if (['initialize', 'server/discover', 'tools/list'].includes(m.method)) awaiting.set(m.id, m.method);
    toChild(line);
  }).on('close', () => stop(0));

  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!awaiting.size) return output.write(`${line}\n`);
    let m;
    try { m = JSON.parse(line); } catch { return output.write(`${line}\n`); }
    const asked = m.method === undefined && awaiting.get(m.id);
    if (asked) awaiting.delete(m.id);
    if (!asked || !m.result) return output.write(`${line}\n`);
    if (asked === 'tools/list') { if (!m.result.nextCursor) m.result.tools = [...m.result.tools, ...TOOLS]; }
    else m.result.instructions = [m.result.instructions, INSTRUCTIONS].filter(Boolean).join('\n\n');
    send(m);
  });

  let stopping;
  const stop = (codeOut) => (stopping ??= (async () => {
    child.kill();
    gate.close();
    await keeper.close();
    if (input === process.stdin) process.exit(codeOut);
  })());
  child.on('error', (e) => { process.stderr.write(`Dummypass could not start "${command.join(' ')}": ${e.message}\n`); stop(1); });
  child.on('exit', (c) => stop(c ?? 1));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stop(0));
  return { stop };
}
