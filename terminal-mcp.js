'use strict';
// Claude's terminal and browser tools, for the sessions Dwarfwatch runs: an MCP server on stdio that the Claude CLI starts
// for each of them (server.js passes it with --mcp-config, with the session's id in DWARFWATCH_SESSION). It
// offers terminal_read and terminal_run, and the browser_ tools for the session's Browser panel, and answers them
// by asking the overlay app on its named pipe (whose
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
  // the Browser panel (BrowserPanels.cs, BrowserTools.cs in the app): answered by the app itself
  {
    name: 'browser_navigate',
    description: "Open a web page in this session's Browser panel in Dwarfwatch, which the user sees live (opened the first "
      + 'time). The first time you open a site, the user is asked in the panel to allow it, and the call waits for their '
      + 'answer. Also takes "back", "forward" or "reload". Only http and https; downloads are blocked. Use it when the user '
      + 'asks you to look at, test or use a web page, such as their own app on localhost.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The address (https:// is added when missing; http:// for localhost), or back, forward, reload' } }, required: ['url'] },
  },
  {
    name: 'browser_read',
    description: "Read the page in this session's Browser panel: its address, title and text, and what can be clicked or typed "
      + 'in, each with a ref (e1, e2...) for browser_click and browser_type. Refs change when the page does: read again after it changes.',
    inputSchema: { type: 'object', properties: { max_chars: { type: 'integer', minimum: 500, maximum: 100000, description: 'At most this much of the text (default 20000)' } } },
  },
  {
    name: 'browser_screenshot',
    description: "A picture of what this session's Browser panel shows now. Use it to see layout, images or anything the text "
      + "doesn't say; browser_click takes x and y in this picture's pixels.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_click',
    description: "Click in this session's Browser panel: an element by its ref from browser_read (scrolled into view first), or a "
      + 'point x, y of a browser_screenshot. Waits for what it starts (a page loading) and says where the browser is then.',
    inputSchema: { type: 'object', properties: {
      ref: { type: 'string', description: 'A ref from browser_read, such as e12' },
      x: { type: 'number', description: "With y: a point in the screenshot's pixels, instead of a ref" },
      y: { type: 'number' },
    } },
  },
  {
    name: 'browser_type',
    description: "Type text in this session's Browser panel: into the field with this ref (clicked first), or wherever the "
      + 'focus is. clear empties the field first; submit presses Enter after.',
    inputSchema: { type: 'object', properties: {
      text: { type: 'string', description: 'What to type' },
      ref: { type: 'string', description: 'The field, as a ref from browser_read' },
      clear: { type: 'boolean', description: 'Empty the field first' },
      submit: { type: 'boolean', description: 'Press Enter after' },
    }, required: ['text'] },
  },
  {
    name: 'browser_upload',
    description: "Put a file from this computer into a file field (a page's \"choose file\" input) in this session's Browser "
      + 'panel, by the field\'s ref from browser_read. The user is asked in the panel every time, seeing the file and the '
      + 'site, and the call waits for their answer. It only fills the field: sending the form is a separate step. Use it '
      + 'when the user asks you to upload or attach a file on a web page.',
    inputSchema: { type: 'object', properties: {
      ref: { type: 'string', description: 'The file field, as a ref from browser_read' },
      path: { type: 'string', description: "The file: its full path, or one relative to this session's folder" },
    }, required: ['ref', 'path'] },
  },
  {
    name: 'browser_key',
    description: "Press a key in this session's Browser panel: Enter, Tab, Escape, Backspace, Delete, ArrowUp/Down/Left/Right, "
      + 'Home, End, PageUp, PageDown, Space or a single character, with ctrl+, alt+, shift+ before it if needed (ctrl+a).',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: 'browser_scroll',
    description: "Scroll the page in this session's Browser panel, by screens.",
    inputSchema: { type: 'object', properties: {
      direction: { type: 'string', enum: ['down', 'up'] },
      amount: { type: 'number', minimum: 0.1, maximum: 20, description: 'How many screens (default 1)' },
    } },
  },
  {
    name: 'browser_wait',
    description: "Wait in this session's Browser panel: until some text appears on the page, or simply for a while.",
    inputSchema: { type: 'object', properties: {
      text: { type: 'string', description: 'Wait until this text is on the page' },
      seconds: { type: 'number', minimum: 0.5, maximum: 60, description: 'At most this long (default 5)' },
    } },
  },
];

// One request to the app: a line of JSON there, a line back.
function askApp(request) {
  return new Promise((resolve) => {
    let info;
    try { info = JSON.parse(fs.readFileSync(toolsFile(), 'utf8')); } catch {
      resolve({ ok: false, text: "The Dwarfwatch window isn't open, so there are no terminals or browser to reach." });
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
    sock.on('error', () => done({ ok: false, text: "Couldn't reach the Dwarfwatch window. Is it open?" }));
    sock.on('end', () => { if (!data.includes('\n')) done({ ok: false, text: 'Dwarfwatch closed the connection without answering.' }); });
  });
}

const BROWSER_TOOLS = new Set(TOOLS.map((t) => t.name).filter((n) => n.startsWith('browser_')));

async function callTool(name, args = {}) {
  if (!SESSION) return { ok: false, text: 'These tools only work in sessions Dwarfwatch runs.' };
  if (name === 'terminal_read') return askApp({ tool: 'read', lines: Number(args.lines) || 0 });
  if (name === 'terminal_run') {
    if (typeof args.command !== 'string' || !args.command.trim()) return { ok: false, text: 'No command given.' };
    return askApp({ tool: 'run', command: args.command, timeout: Number(args.timeout_seconds) || 60 });
  }
  if (BROWSER_TOOLS.has(name)) {
    // as strings and numbers the app reads as they are (booleans as 'true')
    const pick = {};
    for (const k of ['url', 'ref', 'text', 'key', 'direction', 'path']) if (typeof args[k] === 'string') pick[k] = args[k];
    for (const k of ['x', 'y', 'amount', 'seconds', 'max_chars']) if (Number.isFinite(Number(args[k])) && args[k] !== '' && args[k] !== null && args[k] !== undefined) pick[k] = Number(args[k]);
    for (const k of ['clear', 'submit']) if (args[k] === true || args[k] === 'true') pick[k] = 'true';
    if (name === 'browser_navigate' && !pick.url) return { ok: false, text: 'No address given.' };
    if (name === 'browser_type' && pick.text === undefined) return { ok: false, text: 'No text given.' };
    if (name === 'browser_key' && !pick.key) return { ok: false, text: 'No key given.' };
    if (name === 'browser_upload' && (!pick.ref || !pick.path || !pick.path.trim())) return { ok: false, text: "Give the file field's ref and the file's path." };
    return askApp({ tool: name, ...pick });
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
    const content = [{ type: 'text', text: r.text }];
    if (r.ok && typeof r.image === 'string' && r.image) content.unshift({ type: 'image', data: r.image, mimeType: 'image/jpeg' });
    return send({ id, result: { content, isError: !r.ok } });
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

