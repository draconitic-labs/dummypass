// A tiny browser tool for the tests: an MCP server that opens pages over the line it is given.
import readline from 'node:readline';
import { Agent } from './agent.js';
let agent;
const say = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'tool', version: '1' }, instructions: 'Use open.' });
  if (method === 'tools/list') say(id, { tools: [{ name: 'open', inputSchema: { type: 'object' } }, { name: 'env', inputSchema: { type: 'object' } }] });
  if (method !== 'tools/call') return;
  if (params.name === 'env') return say(id, { content: [{ type: 'text', text: JSON.stringify(process.env) }] });
  agent ??= await new Agent(process.argv[2]).open();
  const tab = await agent.tab(params.arguments.url);
  say(id, { content: [{ type: 'text', text: await tab.eval('document.title') }] });
}).on('close', () => process.exit());
