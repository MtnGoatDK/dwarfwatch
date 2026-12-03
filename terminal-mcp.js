'use strict';
// Claude's terminal tools, for the sessions Dwarfwatch runs: an MCP server on stdio that the Claude CLI starts
// for each of them (server.js passes it with --mcp-config, with the session's id in DWARFWATCH_SESSION). It
// offers terminal_read and terminal_run, and answers them by asking the overlay app on its named pipe (whose
// name and secret are in terminal-tools.json in Dwarfwatch's data folder, while the app runs), which asks the
// page, where the Terminal panels are. No dependencies: the protocol is JSON-RPC, one message per line.

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SESSION = process.env.DWARFWATCH_SESSION || '';
const VERSION = '1';
const toolsFile = () => process.env.DWARFWATCH_TOOLS_FILE
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'Dwarfwatch', 'terminal-tools.json');

const TOOLS = [
  {
    name: 'terminal_read',
    description: "Read the user's terminal for this session in Dwarfwatch: the Terminal panel they see next to this chat "
      + '(PowerShell). Gives what it shows now, or its last `lines` lines. Use it when the user mentions their terminal, '
      + 'or asks you to look at something they ran or see there.',
    inputSchema: { type: 'object', properties: { lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'The last this many lines, instead of what is on screen' } } },
  },
  {
    name: 'terminal_run',
    description: "Run a command in the user's terminal for this session in Dwarfwatch (PowerShell, in a panel they see; "
      + "one is opened in this session's folder if there is none) and get back what it printed: everything after the "
      + 'command until its output has been quiet for a moment, or the timeout. It runs in the terminal as it is now '
      + '(its folder, its variables, a program waiting for input). Use it when the user asks you to run something in '
      + 'their terminal; for your own work, use your usual shell tool.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'What to type in; Enter is pressed after it (after each line of several)' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 600, description: 'How long to wait at most (default 60)' },
      },
      required: ['command'],
    },
  },
];

// One request to the app: a line of JSON there, a line back.
function askApp(request) {
  return new Promise((resolve) => {
    let info;
    try { info = JSON.parse(fs.readFileSync(toolsFile(), 'utf8')); } catch {
      resolve({ ok: false, text: "Dwarfwatch's overlay app isn't running, so there are no terminals to reach." });
      return;
    }
    const sock = net.connect(info.pipe);
    let data = '';
    const done = (r) => { sock.destroy(); resolve(r); };
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ ...request, secret: info.secret, session: SESSION, cwd: process.cwd() }) + '\n'));
    sock.on('data', (chunk) => {
      data += chunk;
      const i = data.indexOf('\n');
      if (i < 0) return;
      try { done(JSON.parse(data.slice(0, i))); } catch { done({ ok: false, text: 'An answer that could not be read.' }); }
    });
    sock.on('error', () => done({ ok: false, text: "Couldn't reach Dwarfwatch's overlay app. Is it running?" }));
    sock.on('end', () => { if (!data.includes('\n')) done({ ok: false, text: 'Dwarfwatch closed the connection without answering.' }); });
  });
}

async function callTool(name, args = {}) {
  if (!SESSION) return { ok: false, text: 'These tools only work in sessions Dwarfwatch runs.' };
  if (name === 'terminal_read') return askApp({ tool: 'read', lines: Number(args.lines) || 0 });
  if (name === 'terminal_run') {
    if (typeof args.command !== 'string' || !args.command.trim()) return { ok: false, text: 'No command given.' };
    return askApp({ tool: 'run', command: args.command, timeout: Number(args.timeout_seconds) || 60 });
  }
  return { ok: false, text: 'Unknown tool: ' + name };
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // a notification (initialized, cancelled): nothing to answer
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dwarfwatch', version: VERSION } } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const r = await callTool(params && params.name, (params && params.arguments) || {});
    return send({ id, result: { content: [{ type: 'text', text: r.text }], isError: !r.ok } });
  }
  send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    handle(msg).catch((err) => send({ id: msg.id, error: { code: -32603, message: String(err && err.message || err) } }));
  }
});
process.stdin.on('end', () => process.exit(0));

