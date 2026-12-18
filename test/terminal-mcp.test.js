'use strict';
// terminal-mcp.js, Claude's terminal tools: started as the Claude CLI starts it (a process speaking MCP on stdio),
// against a stand-in for the overlay app on a pipe (a Unix socket outside Windows), so nothing of yours is used.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'terminal-mcp.js');
const SESSION = '11111111-2222-4333-8444-555555555555';

// the script as a process: send a message, get the answer with that id
function start(env) {
  const proc = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'], cwd: os.tmpdir() });
  let buf = '';
  const waiting = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  let next = 0;
  return {
    ask(method, params) {
      const id = ++next;
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    tell(method) { proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); },
    end() { proc.stdin.end(); },
  };
}

test('terminal tools: the handshake, the two tools, and a call that reaches the app with the session and its secret', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwarfwatch-mcp-'));
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\dwarfwatch-test-${process.pid}` : path.join(tmp, 'app.sock');
  const asked = [];
  const app = net.createServer((sock) => {
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      data += d;
      if (!data.includes('\n')) return;
      const r = JSON.parse(data.slice(0, data.indexOf('\n')));
      asked.push(r);
      const ok = r.secret === 'sesame';
      sock.end(JSON.stringify({ ok, text: ok ? `${r.tool}:${r.command || r.lines}` : 'Not allowed.' }) + '\n');
    });
  });
  await new Promise((r) => app.listen(pipe, r));
  const toolsFile = path.join(tmp, 'terminal-tools.json');
  fs.writeFileSync(toolsFile, JSON.stringify({ pipe, secret: 'sesame' }));
  const mcp = start({ DWARFWATCH_SESSION: SESSION, DWARFWATCH_TOOLS_FILE: toolsFile });
  try {
    const init = await mcp.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.ok(init.result.capabilities.tools);
    mcp.tell('notifications/initialized');
    const list = await mcp.ask('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name), ['terminal_read', 'terminal_run', 'browser_navigate', 'browser_read',
      'browser_screenshot', 'browser_click', 'browser_type', 'browser_upload', 'browser_key', 'browser_scroll', 'browser_wait']);
    assert.deepEqual(list.result.tools[1].inputSchema.required, ['command']);

    const run = await mcp.ask('tools/call', { name: 'terminal_run', arguments: { command: 'git status', timeout_seconds: 5 } });
    assert.deepEqual(run.result, { content: [{ type: 'text', text: 'run:git status' }], isError: false });
    assert.equal(asked[0].session, SESSION);
    assert.equal(asked[0].timeout, 5);
    assert.equal(fs.realpathSync(asked[0].cwd), fs.realpathSync(os.tmpdir()), 'the folder it runs in: the session\'s');

    const read = await mcp.ask('tools/call', { name: 'terminal_read', arguments: { lines: 40 } });
    assert.equal(read.result.content[0].text, 'read:40');

    const empty = await mcp.ask('tools/call', { name: 'terminal_run', arguments: { command: '  ' } });
    assert.equal(empty.result.isError, true, 'no command: refused here, not sent');
    assert.equal(asked.length, 2);

    fs.writeFileSync(toolsFile, JSON.stringify({ pipe, secret: 'wrong' }));
    const refused = await mcp.ask('tools/call', { name: 'terminal_read', arguments: {} });
    assert.deepEqual([refused.result.isError, refused.result.content[0].text], [true, 'Not allowed.']);

    fs.rmSync(toolsFile);
    const off = await mcp.ask('tools/call', { name: 'terminal_read', arguments: {} });
    assert.equal(off.result.isError, true);
    assert.match(off.result.content[0].text, /isn't open/);

    const unknown = await mcp.ask('nope/nothing', {});
    assert.equal(unknown.error.code, -32601);
  } finally {
    mcp.end();
    await new Promise((r) => app.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('browser tools: their arguments reach the app as it reads them, and a screenshot comes back as an image', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwarfwatch-mcp-'));
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\dwarfwatch-test-web-${process.pid}` : path.join(tmp, 'app.sock');
  const asked = [];
  const app = net.createServer((sock) => {
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      data += d;
      if (!data.includes('\n')) return;
      const r = JSON.parse(data.slice(0, data.indexOf('\n')));
      asked.push(r);
      const shot = r.tool === 'browser_screenshot';
      sock.end(JSON.stringify({ ok: true, text: 'Now at: a page', image: shot ? 'AAAA' : null }) + '\n');
    });
  });
  await new Promise((r) => app.listen(pipe, r));
  const toolsFile = path.join(tmp, 'terminal-tools.json');
  fs.writeFileSync(toolsFile, JSON.stringify({ pipe, secret: 'sesame' }));
  const mcp = start({ DWARFWATCH_SESSION: SESSION, DWARFWATCH_TOOLS_FILE: toolsFile });
  try {
    await mcp.ask('initialize', {});
    const go = await mcp.ask('tools/call', { name: 'browser_navigate', arguments: { url: 'localhost:3000' } });
    assert.deepEqual(go.result, { content: [{ type: 'text', text: 'Now at: a page' }], isError: false });
    assert.deepEqual([asked[0].tool, asked[0].url, asked[0].session, asked[0].secret], ['browser_navigate', 'localhost:3000', SESSION, 'sesame']);

    await mcp.ask('tools/call', { name: 'browser_type', arguments: { ref: 'e3', text: 'hello', clear: true, submit: false } });
    assert.deepEqual([asked[1].ref, asked[1].text, asked[1].clear, asked[1].submit], ['e3', 'hello', 'true', undefined], 'booleans as the app reads them');
    await mcp.ask('tools/call', { name: 'browser_click', arguments: { x: 120.5, y: '40' } });
    assert.deepEqual([asked[2].x, asked[2].y, asked[2].ref], [120.5, 40, undefined]);

    const shot = await mcp.ask('tools/call', { name: 'browser_screenshot', arguments: {} });
    assert.deepEqual(shot.result.content, [{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }, { type: 'text', text: 'Now at: a page' }]);

    // a file for a file field: the field and the path, and the session's folder for a relative one
    await mcp.ask('tools/call', { name: 'browser_upload', arguments: { ref: 'e7', path: 'shots/one.png' } });
    assert.deepEqual([asked[4].tool, asked[4].ref, asked[4].path], ['browser_upload', 'e7', 'shots/one.png']);
    assert.equal(fs.realpathSync(asked[4].cwd), fs.realpathSync(os.tmpdir()));

    // what is missing is refused here, without asking the app
    for (const [name, args] of [['browser_navigate', {}], ['browser_type', { ref: 'e1' }], ['browser_key', { key: '' }],
      ['browser_upload', { ref: 'e7' }], ['browser_upload', { path: 'one.png' }], ['browser_upload', { ref: 'e7', path: '  ' }]]) {
      const r = await mcp.ask('tools/call', { name, arguments: args });
      assert.equal(r.result.isError, true, name);
    }
    assert.equal(asked.length, 5);
  } finally {
    mcp.end();
    await new Promise((r) => app.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('terminal tools: outside a session Dwarfwatch runs, they say so', async () => {
  const mcp = start({ DWARFWATCH_SESSION: '', DWARFWATCH_TOOLS_FILE: path.join(os.tmpdir(), 'no-such-file.json') });
  try {
    await mcp.ask('initialize', {});
    const r = await mcp.ask('tools/call', { name: 'terminal_read', arguments: {} });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /sessions Dwarfwatch runs/);
  } finally { mcp.end(); }
});
