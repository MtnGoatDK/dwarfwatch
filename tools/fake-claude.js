'use strict';
// A stand-in for `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool
// stdio`, for the tests: it speaks the same protocol (as seen from the real CLI) without calling any model.
// Each message asks to use the Write tool (one starting with "ask" asks two questions with
// AskUserQuestion instead, one starting with "elicit" passes on an MCP server's form question (elicitation),
// one starting with "plan" presents a plan with ExitPlanMode, one starting with
// "edit" asks to Edit a.txt, one starting with "logout" fails
// like a logged-out CLI, one starting with "stream", given --include-partial-messages, writes "Hello, world"
// as stream events, a subagent's piece among them, and adds it to the transcript a moment after it is done, one
// starting with "retry" reports two failed API requests before it answers); rewind_files puts a.txt back; one starting with "background" runs tasks in the background; get_workspace_diff gives a made-up diff; MCP servers can be listed, turned off and on and reconnected; one starting with "slow" takes a while, and messages sent meanwhile wait in a queue (Send now stops it and runs them); one starting with "long" waits on a shell command, which background_tasks moves to the background; side_question, mcp_authenticate, list_permission_rules, set_max_thinking_tokens and get_context_usage answer as the real CLI does;
// an answer ends the turn (with a suggested next message, given --prompt-suggestions); an interrupt stops it; /effort is
// answered at once; model and permission mode can be changed, also by an answer's setMode (reported like
// the real CLI reports it). Everything it gets is appended to
// FAKE_CLAUDE_LOG, with its arguments first.
const fs = require('fs');

// `claude --version` and `claude auth status`, as Dwarfwatch checks the CLI before starting a session;
// FAKE_CLAUDE_LOGGED_OUT=1 plays a CLI that isn't logged in, FAKE_CLAUDE_VERSION another version.
if (process.argv[2] === '--version') { process.stdout.write((process.env.FAKE_CLAUDE_VERSION || '2.1.0') + ' (Claude Code)\n'); return; }
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  const out = !process.env.FAKE_CLAUDE_LOGGED_OUT;
  process.stdout.write(JSON.stringify({ loggedIn: out, authMethod: out ? 'claude.ai' : 'none', email: out ? 'someone@example.com' : undefined }, null, 2) + '\n');
  process.exitCode = out ? 0 : 1;
  return;
}

// A one-off `claude -p` call with plain text in and out (how Dwarfwatch asks for a session's title):
// replies "Title for <the message's first words>". Not logged, so the log stays the session's own.
if (!process.argv.includes('--input-format')) {
  let all = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { all += c; });
  process.stdin.on('end', () => {
    const m = /<message>\n([^\n]*)/.exec(all);
    process.stdout.write('"Title for ' + (m ? m[1].split(' ').slice(0, 3).join(' ') : '?') + '."\n');
  });
  return;
}

const log = (o) => { if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(o) + '\n'); };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
log({ args: process.argv.slice(2) });

const argAfter = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : ''; };
const LATEST = { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
let model = LATEST[argAfter('--model')] || argAfter('--model') || LATEST.opus;
const mode = argAfter('--permission-mode');
// --worktree <name>: like the real CLI, it runs in <folder>/.claude/worktrees/<name> and reports that folder
// (without git: the server checks for a repository first)
let cwd = process.cwd();
if (argAfter('--worktree')) {
  cwd = require('path').join(cwd, '.claude', 'worktrees', argAfter('--worktree'));
  fs.mkdirSync(cwd, { recursive: true });
}
let next = 0, started = false, buf = '', streaming = null;
// MCP servers, as mcp_status reports them (config included, which Dwarfwatch must not pass on); "broken" never
// connects, and mcp_toggle turns one off or on
const mcpServers = [
  { name: 'files', status: 'connected', scope: 'user', serverInfo: { name: 'files', version: '1.2.0' },
    config: { type: 'http', url: 'https://files.example/mcp', headers: { Authorization: 'Bearer sekrit' } }, tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] },
  { name: 'broken', status: 'failed', error: 'Connection closed', scope: 'local', config: { type: 'stdio', command: 'nope' }, tools: [] },
  { name: 'claude.ai Gmail', status: 'needs-auth', scope: 'claudeai', config: { type: 'claudeai-proxy', url: 'https://x', id: 'y' }, tools: [] },
  { name: 'tickets', status: 'needs-auth', scope: 'project', config: { type: 'http', url: 'https://tickets.example/mcp' }, tools: [] },
  { name: 'dwarfwatch', status: 'connected', scope: 'dynamic', serverInfo: { name: 'dwarfwatch', version: '1.0.0' }, config: { type: 'stdio', command: 'node' }, tools: [{ name: 't1' }, { name: 't2' }] },
];

// "stream": the reply in pieces, as the real CLI sends them with --include-partial-messages; the rest a second
// later (an interrupt before then stops it), the finished block as an assistant message, and the transcript
// line with the same uuid 600 ms after that, then the turn's result.
function streamReply() {
  const ev = (event, parent) => out({ type: 'stream_event', event, parent_tool_use_id: parent || null, uuid: 'e-' + ++next, session_id: 'fake' });
  const delta = (text, parent) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parent);
  ev({ type: 'message_start', message: { id: 'msg_' + next } });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  delta('Hello');
  delta('SUBAGENT', 'toolu_sub'); // a subagent writing at the same time
  delta(', wor');
  streaming = setTimeout(() => {
    delta('ld');
    const uuid = require('crypto').randomUUID();
    const message = { id: 'msg_' + next, role: 'assistant', model, content: [{ type: 'text', text: 'Hello, world' }] };
    out({ type: 'assistant', uuid, parent_tool_use_id: null, session_id: 'fake', message });
    ev({ type: 'content_block_stop', index: 0 });
    ev({ type: 'message_stop' });
    streaming = setTimeout(() => {
      streaming = null;
      const id = argAfter('--session-id') || argAfter('--resume');
      const dir = require('path').join(process.env.CLAUDE_CONFIG_DIR || '', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(require('path').join(dir, id + '.jsonl'), JSON.stringify({ type: 'assistant', uuid, sessionId: id, cwd, timestamp: new Date().toISOString(), message }) + '\n');
      out({ type: 'result', subtype: 'success', is_error: false, result: 'Hello, world' });
    }, 600);
  }, Number(process.env.FAKE_CLAUDE_STREAM_MS) || 1000); // longer, to look at it in the page
}

// "retry": two failed API requests, as the real CLI reports them (the first got no answer, the second a 529),
// then the reply after the second one's delay (FAKE_CLAUDE_RETRY_MS, longer to look at it in the page).
function retryReply() {
  const delay = Number(process.env.FAKE_CLAUDE_RETRY_MS) || 800;
  const failed = (attempt, status, error, ms) => out({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10,
    retry_delay_ms: ms, error_status: status, error, session_id: 'fake', uuid: 'e-' + ++next });
  failed(1, null, 'unknown', 100);
  streaming = setTimeout(() => {
    failed(2, 529, 'overloaded', delay);
    streaming = setTimeout(() => {
      streaming = null;
      out({ type: 'assistant', uuid: require('crypto').randomUUID(), parent_tool_use_id: null, session_id: 'fake',
        message: { id: 'msg_' + next, role: 'assistant', model, content: [{ type: 'text', text: 'Back again' }] } });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'Back again' });
    }, delay);
  }, 100);
}

// "background": a shell command (bg-shell) and a subagent (bg-agent) in the background, as the real CLI reports
// them, plus a housekeeping task (ambient) and a foreground one, which are not shown. The shell writes a
// "tick n" line every 200 ms; after FAKE_CLAUDE_TASK_MS (3 s) both finish, and the CLI starts a turn by itself
// to tell Claude. stop_task stops one at once. get_task_output reads the shell's output.
const tasks = new Map(); // task id -> { type, description, timer, ticks }
const sys = (o) => out({ type: 'system', session_id: 'fake', uuid: 'e-' + ++next, ...o });
const backgroundSet = () => sys({ subtype: 'background_tasks_changed', tasks: [...tasks].map(([id, t]) => ({ task_id: id, task_type: t.type,
  description: t.description, ...(t.agent ? { subagent_type: t.agent } : {}), ...(t.ambient ? { ambient: true } : {}) })) });
function endTask(id, status, summary) {
  const t = tasks.get(id);
  if (!t) return;
  clearTimeout(t.timer); clearInterval(t.ticker);
  tasks.delete(id);
  sys({ subtype: 'task_updated', task_id: id, patch: { status: status === 'stopped' ? 'killed' : status, end_time: Date.now() } });
  sys({ subtype: 'task_notification', task_id: id, tool_use_id: 'toolu_' + id, status, output_file: '', summary });
  backgroundSet();
}
function backgroundReply() {
  const add = (id, t) => { tasks.set(id, t); return t; };
  const shell = add('bg-shell', { type: 'local_bash', description: 'Count to ten', ticks: 0 });
  add('bg-agent', { type: 'local_agent', agent: 'Explore', description: 'Look through the docs' });
  add('bg-ambient', { type: 'local_bash', description: 'Housekeeping', ambient: true });
  backgroundSet();
  sys({ subtype: 'task_started', task_id: 'bg-shell', tool_use_id: 'toolu_bg-shell', description: 'Count to ten', is_backgrounded: true, task_type: 'local_bash' });
  sys({ subtype: 'task_started', task_id: 'bg-agent', tool_use_id: 'toolu_bg-agent', description: 'Look through the docs', subagent_type: 'Explore', is_backgrounded: true, task_type: 'local_agent' });
  sys({ subtype: 'task_started', task_id: 'fg-agent', tool_use_id: 'toolu_fg', description: 'Waited for', subagent_type: 'Explore', is_backgrounded: false, task_type: 'local_agent' });
  sys({ subtype: 'task_progress', task_id: 'bg-agent', description: 'Look through the docs', usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 400 }, last_tool_name: 'Grep' });
  sys({ subtype: 'task_notification', task_id: 'fg-agent', status: 'completed', output_file: '', summary: 'Waited for' });
  shell.ticker = setInterval(() => { shell.ticks++; }, 200);
  const ms = Number(process.env.FAKE_CLAUDE_TASK_MS) || 3000;
  for (const id of ['bg-shell', 'bg-agent']) {
    tasks.get(id).timer = setTimeout(() => {
      endTask(id, 'completed', id === 'bg-shell' ? 'Background command "Count to ten" completed (exit code 0)' : 'Found three docs');
      if (![...tasks.values()].some((t) => !t.ambient)) { // the CLI tells Claude, in a turn of its own
        out({ type: 'assistant', uuid: require('crypto').randomUUID(), parent_tool_use_id: null, session_id: 'fake',
          message: { id: 'msg_' + ++next, role: 'assistant', model, content: [{ type: 'text', text: 'The background work finished.' }] } });
        setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: 'The background work finished.' }), 300);
      }
    }, ms + (id === 'bg-agent' ? 100 : 0));
  }
  out({ type: 'assistant', uuid: require('crypto').randomUUID(), parent_tool_use_id: null, session_id: 'fake',
    message: { id: 'msg_' + ++next, role: 'assistant', model, content: [{ type: 'text', text: 'Started them in the background.' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Started them in the background.' });
}

// "long": a shell command Claude waits on (fg-shell), reported as a foreground task, for FAKE_CLAUDE_SLOW_MS
// (1.5 s). background_tasks sends it to the background: the turn ends at once and the command finishes after
// FAKE_CLAUDE_TASK_MS (3 s), as a background task.
let long = null, longs = 0;
function longReply() {
  const t = { id: ++longs === 1 ? 'fg-shell' : 'fg-shell-' + longs, type: 'local_bash', description: 'Build it all', ticks: 0 };
  t.ticker = setInterval(() => { t.ticks++; }, 200);
  sys({ subtype: 'task_started', task_id: t.id, tool_use_id: 'toolu_' + t.id, description: t.description, is_backgrounded: false, task_type: 'local_bash' });
  t.timer = setTimeout(() => {
    long = null;
    clearInterval(t.ticker);
    sys({ subtype: 'task_notification', task_id: t.id, tool_use_id: 'toolu_' + t.id, status: 'completed', output_file: '', summary: t.description });
    say('It is built.');
  }, Number(process.env.FAKE_CLAUDE_SLOW_MS) || 1500);
  long = t;
}
function say(text) {
  out({ type: 'assistant', uuid: require('crypto').randomUUID(), parent_tool_use_id: null, session_id: 'fake',
    message: { id: 'msg_' + ++next, role: 'assistant', model, content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text });
}

// The queue: a message sent with a uuid is reported queued, then started (command_lifecycle). While a "slow"
// message runs (FAKE_CLAUDE_SLOW_MS, 1.5 s), the next ones wait; cancel_async_message takes one out, and the
// rest run once it is done (or stopped).
let slow = null;
const waiting = [];
const lifecycle = (uuid, state) => out({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: 'e-' + ++next, session_id: 'fake' });
function runWaiting() {
  for (const q of waiting.splice(0)) process.stdin.emit('data', JSON.stringify({ ...q, dequeued: true }) + '\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log(m);
    if (m.type === 'user') {
      if (m.uuid && !m.dequeued) {
        lifecycle(m.uuid, 'queued');
        if (slow) { waiting.push(m); continue; }
      }
      if (m.uuid) lifecycle(m.uuid, 'started');
      if (/^slow\b/.test(m.message.content)) {
        slow = setTimeout(() => {
          slow = null;
          out({ type: 'assistant', uuid: require('crypto').randomUUID(), parent_tool_use_id: null, session_id: 'fake',
            message: { id: 'msg_' + ++next, role: 'assistant', model, content: [{ type: 'text', text: 'Done, slowly.' }] } });
          out({ type: 'result', subtype: 'success', is_error: false, result: 'Done, slowly.' });
          if (m.uuid) lifecycle(m.uuid, 'completed');
          runWaiting();
        }, Number(process.env.FAKE_CLAUDE_SLOW_MS) || 1500);
        continue;
      }
      // the real CLI reports manual as "default"
      if (!started) { started = true; out({ type: 'system', subtype: 'init', session_id: 'fake', cwd, model, permissionMode: !mode || mode === 'manual' ? 'default' : mode, mcp_servers: mcpServers.map((x) => ({ name: x.name, status: x.status })) }); }
      if (/^\/effort /.test(m.message.content)) { // a command: answered at once, no tools
        out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Set effort level to ' + m.message.content.slice(8) }] } });
        out({ type: 'result', subtype: 'success', is_error: false, result: 'Set effort level' });
        continue;
      }
      if (/^stream\b/.test(m.message.content) && process.argv.includes('--include-partial-messages')) { streamReply(); continue; }
      if (/^retry\b/.test(m.message.content)) { retryReply(); continue; }
      if (/^background\b/.test(m.message.content)) { backgroundReply(); continue; }
      if (/^long\b/.test(m.message.content)) { longReply(); continue; }
      if (/^ask\b/.test(m.message.content)) { // Claude's AskUserQuestion, as the CLI hands it over for an answer
        out({ type: 'control_request', request_id: 'r-' + ++next, request: {
          subtype: 'can_use_tool', tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion',
          input: { questions: [
            { question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] },
            { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S', description: '' }, { label: 'L', description: '' }] },
          ] },
          tool_use_id: 'toolu_' + next, requires_user_interaction: true,
        } });
        continue;
      }
      if (/^elicit\b/.test(m.message.content)) { // an MCP server's question (elicitation), as the real CLI hands it over
        out({ type: 'control_request', request_id: 'r-' + ++next, request: {
          subtype: 'elicitation', mcp_server_name: 'probe', message: 'What is your **favourite** colour?', mode: 'form',
          requested_schema: { type: 'object', properties: {
            colour: { type: 'string', title: 'Colour', enum: ['red', 'blue'] },
            count: { type: 'integer', title: 'How many', minimum: 1, maximum: 9 },
            sure: { type: 'boolean', title: 'Sure', default: false },
            why: { type: 'string', title: 'Why' },
          }, required: ['colour', 'count'] },
          property_order: ['colour', 'count', 'sure', 'why'],
        } });
        continue;
      }
      if (/^plan\b/.test(m.message.content)) { // the end of planning, as the real CLI hands it over
        out({ type: 'control_request', request_id: 'r-' + ++next, request: {
          subtype: 'can_use_tool', tool_name: 'ExitPlanMode', display_name: 'ExitPlanMode',
          input: { plan: '## Plan\n1. Write **hello.txt**\n2. Read it back\n', planFilePath: '/home/x/.claude/plans/a-plan.md' },
          tool_use_id: 'toolu_' + next, requires_user_interaction: true,
        } });
        continue;
      }
      if (/^logout\b/.test(m.message.content)) { // the turn a logged-out CLI ends with
        out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
        out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
        continue;
      }
      if (/^edit\b/.test(m.message.content)) { // an Edit of a.txt: "two" becomes "TWO, and more"
        out({ type: 'control_request', request_id: 'r-' + ++next, request: {
          subtype: 'can_use_tool', tool_name: 'Edit', display_name: 'Edit', description: 'a.txt',
          input: { file_path: 'a.txt', old_string: 'two\nthree', new_string: 'TWO, and more\nthree' },
          tool_use_id: 'toolu_' + next,
        } });
        continue;
      }
      out({ type: 'control_request', request_id: 'r-' + ++next, request: {
        subtype: 'can_use_tool', tool_name: 'Write', display_name: 'Write', description: 'a.txt',
        input: { file_path: 'a.txt', content: 'hi' },
        permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
        tool_use_id: 'toolu_' + next,
      } });
    } else if (m.type === 'control_response') {
      const r = m.response && m.response.response;
      for (const u of (r && r.updatedPermissions) || []) {
        if (u.type === 'setMode') out({ type: 'system', subtype: 'status', status: null, permissionMode: u.mode });
      }
      out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
      // --prompt-suggestions: a guess at your next message, a moment after the turn, as the real CLI sends it
      if (argAfter('--prompt-suggestions') === 'true') {
        setTimeout(() => out({ type: 'prompt_suggestion', suggestion: 'now read  it\nback', uuid: 'u-' + next, session_id: 'fake' }), 20);
      }
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'set_model') {
      model = LATEST[m.request.model] || m.request.model;
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { model } } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'set_permission_mode') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { mode: m.request.mode } } });
      out({ type: 'system', subtype: 'status', status: null, permissionMode: m.request.mode });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'interrupt' && m.request.send_now === true) {
      // Send now: like the real CLI, it stops the slow turn and runs what waits; with nothing waiting it does nothing
      const waitingFor = waiting.some((q) => q.uuid === m.request.message_uuid);
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
        response: { still_queued: waiting.map((q) => q.uuid), send_now: slow && waitingFor ? 'stopped' : 'nothing_waiting' } } });
      if (slow && waitingFor) {
        clearTimeout(slow);
        slow = null;
        out({ type: 'result', subtype: 'error_during_execution', is_error: true });
        setTimeout(runWaiting, 10);
      }
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'interrupt') {
      clearTimeout(streaming); // a reply being written stops where it is
      streaming = null;
      if (slow) { clearTimeout(slow); slow = null; setTimeout(runWaiting, 10); }
      if (long) { clearTimeout(long.timer); clearInterval(long.ticker); long = null; }
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      out({ type: 'result', subtype: 'error_during_execution', is_error: true });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'cancel_async_message') {
      const i = waiting.findIndex((q) => q.uuid === m.request.message_uuid);
      if (i >= 0) { waiting.splice(i, 1); lifecycle(m.request.message_uuid, 'cancelled'); }
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { cancelled: i >= 0 } } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'rewind_files') {
      // files back to how they were before a message: here always a.txt in the folder, back to "one". Like
      // the real CLI, only with CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true; a message id starting with
      // ffffffff has nothing changed since
      const respond = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
      const file = require('path').join(process.cwd(), 'a.txt');
      if (process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING !== 'true') {
        if (m.request.dry_run) respond({ canRewind: false, error: 'File rewinding is not enabled.' });
        else out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'File rewinding is not enabled.' } });
      } else if (String(m.request.user_message_id).startsWith('ffffffff')) {
        respond({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 });
      } else if (m.request.dry_run) {
        respond({ canRewind: true, filesChanged: [file], insertions: 1, deletions: 1 });
      } else {
        fs.writeFileSync(file, 'one\n');
        respond({ canRewind: true, skippedLinks: 0 });
      }
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'background_tasks') {
      const id = m.request.tool_use_id;
      const found = !!long && (id === undefined || id === 'toolu_' + long.id);
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: id === undefined ? {} : { backgrounded: found } } });
      if (found) {
        const t = long;
        long = null;
        clearTimeout(t.timer);
        tasks.set(t.id, t);
        backgroundSet();
        sys({ subtype: 'task_updated', task_id: t.id, patch: { is_backgrounded: true } });
        t.timer = setTimeout(() => endTask(t.id, 'completed', 'Background command "Build it all" completed (exit code 0)'), Number(process.env.FAKE_CLAUDE_TASK_MS) || 3000);
        say('It goes on in the background; I carry on.');
      }
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'stop_task') {
      const ok = tasks.has(m.request.task_id);
      out({ type: 'control_response', response: ok ? { subtype: 'success', request_id: m.request_id, response: {} }
        : { subtype: 'error', request_id: m.request_id, error: 'No task found with ID: ' + m.request.task_id } });
      if (ok) endTask(m.request.task_id, 'stopped', tasks.get(m.request.task_id).description);
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'get_task_output') {
      // like the real CLI's: plain text plus the terminal's colours, for the server to take out
      const t = tasks.get(m.request.task_id), ticks = t ? t.ticks : 10;
      const output = Array.from({ length: ticks }, (_, i) => '\x1b[32mtick ' + (i + 1) + '\x1b[0m\n').join('');
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { output, total_bytes: output.length, truncated: false } } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'mcp_authenticate') {
      // like the real CLI: the sign-in page at once; "tickets" connects a moment later (the browser came back),
      // a claude.ai connector's page is on claude.ai and nothing comes back
      const server = mcpServers.find((x) => x.name === m.request.serverName);
      if (!server) out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Server not found: ' + m.request.serverName } });
      else if (server.status !== 'needs-auth') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { requiresUserAction: false, callbackExpected: false } } });
      else if (server.scope === 'claudeai') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { authUrl: 'https://claude.ai/settings/connectors?server=gmail', requiresUserAction: true, callbackExpected: false } } });
      else {
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { authUrl: 'https://tickets.example/authorize?state=s1', requiresUserAction: true, callbackExpected: true, redirectScheme: 'localhost', state: 's1', callbackPort: 54321 } } });
        setTimeout(() => { server.status = 'connected'; server.tools = [{ name: 'find' }]; }, Number(process.env.FAKE_CLAUDE_AUTH_MS) || 1500);
      }
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'side_question') {
      // answered from the conversation, as the real CLI does, without adding to it ("hang": never answered)
      if (m.request.question === 'hang') continue;
      const h = Array.isArray(m.request.history) ? m.request.history.length : 0;
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
        response: { response: 'On the side: ' + m.request.question + (h ? ` (after ${h} before)` : ''), synthetic: false } } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'set_max_thinking_tokens') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'list_permission_rules') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { state: {
        rules: [
          { behavior: 'allow', source: 'userSettings', rule: 'Bash(npm run test:*)', description: { prefix: 'Any Bash command starting with ', emphasis: 'npm run test', suffix: '' }, editability: 'editable' },
          { behavior: 'allow', source: 'session', rule: 'Edit', description: { prefix: 'Any use of the ', emphasis: 'Edit', suffix: ' tool' }, editability: 'session' },
          { behavior: 'ask', source: 'projectSettings', rule: 'WebFetch' },
          { behavior: 'deny', source: 'policySettings', rule: 'Read(./.env\u200b)', description: { prefix: 'Reading ', emphasis: './.env\u200b', suffix: '' }, editability: 'readonly' },
          { behavior: 'maybe', source: 'userSettings', rule: 'nonsense' },
        ],
        workspaceDirectories: ['D:\\shared'], originalCwd: cwd, managedOnly: false } } } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'get_context_usage') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
        categories: [
          { id: 'system_prompt', name: 'System prompt', tokens: 3614, color: 'promptBorder', kind: 'used' },
          { id: 'system_tools', name: 'System tools', tokens: 10617, color: 'inactive', kind: 'used' },
          { id: 'mcp_tools', name: 'MCP tools', tokens: 596, color: 'cyan_FOR_SUBAGENTS_ONLY', kind: 'used' },
          { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 51522, color: 'inactive', isDeferred: true, kind: 'deferred' },
          { id: 'memory_files', name: 'Memory files', tokens: 1200, color: 'claude', kind: 'used' },
          { id: 'skills', name: 'Skills', tokens: 6596, color: 'warning', kind: 'used' },
          { id: 'messages', name: 'Messages', tokens: 11408, color: 'purple_FOR_SUBAGENTS_ONLY', kind: 'used' },
          { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33000, color: 'inactive', kind: 'buffer' },
          { id: 'free_space', name: 'Free space', tokens: 154765, color: 'promptBorder', kind: 'free' },
        ],
        totalTokens: 34031, maxTokens: 200000, rawMaxTokens: 200000, percentage: 17, model,
        gridRows: [[{ color: 'promptBorder', isFilled: true }]],
        memoryFiles: [{ path: require('path').join(cwd, 'CLAUDE.md'), type: 'Project', tokens: 1200, content: 'secret notes' }],
        mcpTools: [{ name: 'mcp__files__a', serverName: 'files', tokens: 300, isLoaded: true }, { name: 'mcp__files__b', serverName: 'files', tokens: 296, isLoaded: true },
          { name: 'mcp__big__x', serverName: 'big', tokens: 51522, isLoaded: false }],
        agents: [{ agentType: 'Explore', source: 'built-in', tokens: 220 }],
        skills: { totalSkills: 2, includedSkills: 2, tokens: 6596, skillFrontmatter: [{ name: 'deploy', source: 'userSettings', path: 'C:\\x', tokens: 6000 }, { name: 'lint', tokens: 596 }] },
        autoCompactThreshold: 167000, isAutoCompactEnabled: true,
        messageBreakdown: { toolCallTokens: 1000, toolResultTokens: 8000, attachmentTokens: 2000, assistantMessageTokens: 300, userMessageTokens: 108, toolCallsByType: [] },
        apiUsage: { input_tokens: 2 } } } });
    } else if (m.type === 'control_request' && m.request && /^mcp_(status|toggle|reconnect)$/.test(m.request.subtype)) {
      const ok = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, ...(response ? { response } : {}) } });
      const no = (error) => out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error } });
      const server = mcpServers.find((x) => x.name === m.request.serverName);
      if (m.request.subtype === 'mcp_status') ok({ mcpServers });
      else if (!server) no('Server not found: ' + m.request.serverName);
      else if (m.request.subtype === 'mcp_toggle') { server.status = m.request.enabled ? (server.name === 'broken' ? 'failed' : 'connected') : 'disabled'; ok(); }
      else if (server.name === 'broken') no('Failed to reconnect to broken.');
      else ok();
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'get_workspace_diff') {
      // the folder's git diff, as the real CLI answers it: null without a .git folder; else one changed file,
      // a rename, a binary, a new file git doesn't know yet and one too big to show, on a branch off main
      const answer = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
      if (!fs.existsSync(require('path').join(cwd, '.git'))) { answer({ diff: null }); continue; }
      answer({ diff: {
        stats: { filesCount: 5, linesAdded: 4, linesRemoved: 2 },
        perFileStats: [
          { path: 'a.txt', added: 2, removed: 1, isBinary: false, isUntracked: false, status: 'modified' },
          { path: 'docs/{old.md => new.md}', newPath: 'docs/new.md', previousPath: 'docs/old.md', added: 1, removed: 1, isBinary: false, isUntracked: false, status: 'renamed' },
          { path: 'logo.png', added: 0, removed: 0, isBinary: true, isUntracked: false, status: 'modified' },
          { path: 'notes.txt', added: 1, removed: 0, isBinary: false, isUntracked: true, status: 'added' },
          { path: 'big.log', added: 0, removed: 0, isBinary: false, isUntracked: false },
        ],
        hunks: [
          { path: 'a.txt', hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' one', '-two', '+TWO', '+two and a half', ' three'] }] },
          { path: 'docs/{old.md => new.md}', hunks: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1, lines: ['-old line', '+new line'] }] },
        ],
        skippedLarge: ['big.log'], restricted: [],
        source: { kind: 'branch', baseBranch: 'main', baseRef: '0123456789abcdef0123456789abcdef01234567' },
      } });
    } else if (m.type === 'control_request' && m.request && m.request.subtype === 'initialize') {
      // the commands that can be typed with a /, as the real CLI lists them (a bad name is left out)
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { commands: [
        { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', builtin: true },
        { name: 'code-review', description: 'Review the current diff', argumentHint: '[low|high]', aliases: ['review'], builtin: true },
        { name: 'not a name', description: 'x' },
      ], models: Object.entries(LATEST).map(([value, resolvedModel]) => ({ value, resolvedModel, supportsThinkingOff: false })), account: {} } } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
