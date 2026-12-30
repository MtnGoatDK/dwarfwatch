'use strict';
// Dwarfwatch: local visualiser for running Claude Code sessions and their subagents.
// Data comes from ~/.claude/sessions (live status) and ~/.claude/projects (transcripts). Read-only, except
// for the sessions you start or continue from its chat panel, which it runs through the Claude CLI.
// Zero dependencies: node server.js

const http = require('http');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PORT = Number(process.env.PORT) || 4777;
// The transcripts do not record a session's context window, so the meters go by its model (see
// contextWindowOf); CONTEXT_WINDOW, when set, is used for every session instead.
const CONTEXT_WINDOW_SET = Number(process.env.CONTEXT_WINDOW) || 0;
const CONTEXT_WINDOW = CONTEXT_WINDOW_SET || 1000000;
const CHUNK_BYTES = 4 * 1024 * 1024;
const FEED_KEEP = 8;                    // tool calls remembered per transcript
const FEED_SEND = 6;                    // tool calls sent to the page
const FINISHED_LINGER_MS = 90 * 1000;   // keep finished subagents visible this long
const ORPHAN_QUIET_MS = 30 * 60 * 1000; // subagent with no output this long is not shown at all
const WRITING_DONE_MS = 2 * 60 * 1000;  // a subagent whose last entry is text, quiet this long, is done
const CACHE_IDLE_MS = 30 * 60 * 1000;   // forget transcripts nobody has asked about for this long

// Anthropic API list prices, USD per 1M tokens [input, output], from the claude-api reference (cached 2026-11-03)
// and, for the 5.6 models and Haiku 5.5's long prompts, from Claude Code 2.1.358.
// Only used to rank models into pickaxe tiers; what you are actually billed depends on your plan.
const PRICES = {
  'fable-5-2': [8, 40], 'mythos-5-2': [8, 40], 'fable-5-1': [10, 50], 'mythos-5-1': [10, 50], 'fable-5': [10, 50],
  'opus-5-6': [4, 20], 'opus-5-5': [4, 20], 'opus-5': [5, 25], 'opus-4-8': [5, 25], 'opus-4-7': [5, 25], 'opus-4-6': [5, 25],
  'sonnet-5-6': [2, 10], 'sonnet-5-5': [2, 10], 'sonnet-5': [2, 10], 'sonnet-4-6': [3, 15],
  'haiku-5-5': [0.1, 0.5], 'haiku-4-5': [1, 5],
};
const FAST_PRICES = { 'opus-5-6': [8, 40], 'opus-5-5': [8, 40], 'fable-5-2': [16, 80], 'mythos-5-2': [16, 80], 'opus-5': [10, 50], 'opus-4-8': [10, 50] };
// Models that charge more for a long prompt: over this many tokens (cached ones included), these prices.
const LONG_PRICES = { 'haiku-5-5': { over: 100000, price: [0.5, 2.5] } };
const MODEL_ALIASES = { opus: 'opus-5-6', sonnet: 'sonnet-5-6', haiku: 'haiku-5-5', fable: 'fable-5-2' };
// The context window Claude Code gives a model by default, where that is not 1M (get_context_usage's maxTokens
// in 2.1.358). A setting such as /autocompact can change it for a session; the transcript doesn't say.
const CONTEXT_WINDOWS = {
  'opus-4-6': 200000, 'sonnet-4-6': 200000, 'haiku-4-5': 200000,
};

// "claude-opus-5-6[1m]", "claude-haiku-4-5-20251001" -> "opus-5-6", "haiku-4-5"
const bareModel = (model) => String(model || '').toLowerCase().replace(/^claude-/, '').replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');

// A model's key in these tables. One newer than them counts as the current model of its family (opus-6 like opus).
function modelKey(model) {
  const bare = bareModel(model);
  const family = (bare.match(/^[a-z]+/) || [''])[0];
  return MODEL_ALIASES[bare] || (PRICES[bare] ? bare : MODEL_ALIASES[family] || bare);
}

// The window a session's context is measured against. More context than the model's default window means the
// session runs with a larger one: 1M then.
function contextWindowOf(model, context = 0) {
  if (CONTEXT_WINDOW_SET) return CONTEXT_WINDOW_SET;
  const w = CONTEXT_WINDOWS[modelKey(model)] || CONTEXT_WINDOW;
  return context > w ? Math.max(w, CONTEXT_WINDOW) : w;
}

function pricing(model, speed) {
  const key = modelKey(model);
  const fast = speed === 'fast' ? FAST_PRICES[key] : null;
  const price = fast || PRICES[key];
  if (!price) return { tier: 'wood', input: null, output: null, fast: false };
  const [input, output] = price;
  const tier = input >= 8 ? 'diamond' : input >= 4 ? 'gold' : input >= 1 ? 'iron' : 'copper';
  return { tier, input, output, fast: !!fast };
}

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

// Whole file or nothing, even if the server is stopped mid-write: write a temporary file, then rename it.
function writeJson(file, data, indent = 1) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, indent));
  fs.renameSync(tmp, file);
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

// Windows hands out process ids again soon after a process ends, so a session file left behind by a
// crashed Claude Code can point at some unrelated program. The registry's procStart is the process's
// creation time (a FILETIME); compare it with the live process's, checked in the background (it takes a
// PowerShell call) on first sight and every few minutes. Until a check has answered, assume it matches.
const PROC_RECHECK_MS = 5 * 60 * 1000;
const procChecks = new Map(); // pid -> { procStart, ok, at, busy }
function sameProcess(entry) {
  if (process.platform !== 'win32' || !/^\d+$/.test(String(entry.procStart || ''))) return true;
  const pid = entry.pid, want = String(entry.procStart);
  let c = procChecks.get(pid);
  if (!c || c.procStart !== want) { c = { procStart: want, ok: true, at: 0, busy: false }; procChecks.set(pid, c); }
  if (!c.busy && Date.now() - c.at > PROC_RECHECK_MS) {
    c.busy = true;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], // pid is an integer
    { windowsHide: true, timeout: 10000 }, (err, stdout) => {
      c.busy = false; c.at = Date.now();
      c.ok = err ? !/Cannot find a process/i.test(String(err.message)) && alive(pid) : String(stdout).trim() === want;
    });
  }
  return c.ok;
}
const running = (entry) => Number.isInteger(entry.pid) && alive(entry.pid) && sameProcess(entry);

const clip = (text, max) => String(text).replace(/\s+/g, ' ').trim().slice(0, max);

// --- transcripts -----------------------------------------------------------

const transcriptPaths = new Map(); // sessionId -> { file, at } (file null = not found yet)
const MISS_RETRY_MS = 30 * 1000;

function transcriptPath(id, cwd) {
  const projects = path.join(CLAUDE_DIR, 'projects');
  // The folder for the session's current cwd wins: a session moved to another folder keeps an old copy behind.
  const guess = path.join(projects, String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  if (fs.existsSync(guess)) { transcriptPaths.set(id, { file: guess, at: Date.now() }); return guess; }
  const cached = transcriptPaths.get(id);
  if (cached && cached.file && fs.existsSync(cached.file)) return cached.file;
  if (cached && !cached.file && Date.now() - cached.at < MISS_RETRY_MS) return null; // don't rescan every poll
  let found = null;
  try {
    for (const dir of fs.readdirSync(projects)) {
      const candidate = path.join(projects, dir, id + '.jsonl');
      if (fs.existsSync(candidate)) { found = candidate; break; }
    }
  } catch { /* no projects dir yet */ }
  transcriptPaths.set(id, { file: found, at: Date.now() });
  return found;
}

function describe(input) {
  if (!input || typeof input !== 'object') return '';
  const pick = input.description
    || (input.file_path && path.basename(String(input.file_path)))
    || input.pattern || input.query || input.url || input.command || input.skill || input.prompt || input.title || '';
  return clip(pick, 120);
}

// Each transcript is read once from the start, then only the bytes appended since.
const transcripts = new Map(); // file -> running stats

function freshStats() {
  return {
    offset: 0, rest: null, at: 0,
    model: '', speed: '', toolCalls: 0, context: 0,
    output: 0, outById: new Map(), // a reply's usage is repeated on every entry it writes, so count each reply id once
    prompt: '', step: {}, tools: [], toolIds: new Set(),
    // the latest turn: when it last moved, and whether it ended by asking you something
    lastTurnAt: 0, turnAsk: false, turnText: '', pendingAsk: new Set(), interrupted: false,
    jobs: new Map(), // background jobs still running: task id -> { tool, detail, at } (see jobOf)
    used: 0, ino: 0,
  };
}

// Background jobs: a shell command, a Monitor or a workflow Claude left running while the turn went on (or
// ended). Its tool result names its task id: toolUseResult.backgroundTaskId for a shell command (also one
// moved to the background), { taskId, timeoutMs } for a Monitor, { status: 'async_launched', taskType:
// 'local_workflow', taskId } for a workflow. A background subagent is not one: it has its own transcript
// and shows as a gnome (see listAgents). A job ends with a task notification that has a final status, which
// the transcript holds twice: queued (written at once, even mid-turn) and as the turn it starts; or when
// Claude stops it (TaskStop, KillShell). A Monitor that runs out of time has no status, only a last event
// that says so, and one notification can end several jobs.
const JOBS_KEEP = 30;
const JOB_NOTE = /<task-notification>[\s\S]*?<\/task-notification>/g;
const JOB_ENDED = /<status>(?:completed|failed|killed|stopped)<\/status>|<event>\[Monitor (?:expired|timed out)/;
function jobOf(r) {
  if (!r || typeof r !== 'object') return '';
  if (typeof r.backgroundTaskId === 'string') return r.backgroundTaskId;
  if (typeof r.taskId !== 'string') return '';
  return Number.isFinite(r.timeoutMs) || (r.status === 'async_launched' && r.taskType === 'local_workflow') ? r.taskId : '';
}
function endJobs(s, text) {
  if (!s.jobs.size || typeof text !== 'string') return;
  for (const [note] of text.matchAll(JOB_NOTE)) {
    if (JOB_ENDED.test(note)) for (const [, id] of note.matchAll(/<task-id>([^<]+)<\/task-id>/g)) s.jobs.delete(id.trim());
  }
}
// Those still running in this run of the CLI: one started before it (a session resumed later) died with the
// CLI that ran it, and its end was never written.
const jobsOf = (t, startedAt) => (t ? [...t.jobs].filter(([, j]) => !startedAt || j.at >= startedAt)
  .map(([id, j]) => ({ id, tool: j.tool, detail: j.detail, at: j.at })) : []);

// Did the turn end by asking the user something? Signs: you interrupted it, the desktop app's
// wrap-up step carried a question, an AskUserQuestion prompt has no answer yet, or the final
// paragraph of the reply contains a question mark (links and inline code ignored).
function askedYou(s) {
  if (s.interrupted || s.turnAsk || s.pendingAsk.size) return true;
  const last = s.turnText.trim().split(/\n\s*\n/).pop() || '';
  return last.replace(/https?:\/\/\S+/g, '').replace(/`[^`]*`/g, '').includes('?');
}

// User entries that were not typed as a prompt: slash commands and their output, shell-mode input,
// and the marker written when you stop a turn.
const NOT_A_PROMPT = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/;
const INTERRUPTED = /^\s*\[Request interrupted/;
// System entries Claude Code writes when it switches model for a turn or the session, or the model refused:
// model_fallback, model_refusal_fallback, model_refusal_no_fallback, model_consent_fallback.
const MODEL_SWITCH = /^model_(?:refusal_|consent_)?(?:no_)?fallback$/;
// What Claude Code tells the model when it refused a tool call without asking you, as written in the
// transcript: "Permission for this action was denied by the Claude Code auto mode classifier. Reason:
// [Production Deploy]. …" or "Permission for this command was denied by a built-in Claude Code safety check,
// not by the user. …". Only the wording tells; another wording just shows as a failed call.
const REFUSED = /^(?:Error: )?Permission for this \w+ was denied by (?:the |a )?(.+?)(?:, not by the user)?\.(?:\s+Reason: (.+?)\.(?=\s|$))?/;
function refusalOf(text) {
  const m = REFUSED.exec(String(text || '').trim());
  if (!m) return '';
  const by = m[1].replace(/\bClaude Code /, '');
  const reason = m[2] ? m[2].replace(/^\[(.*)\]$/, '$1') : '';
  return clip(`Refused by ${/^(auto mode|built-in)/.test(by) ? 'the ' + by : by}${reason ? ': ' + reason : ''}`, 200);
}
// A tool result's text: its content as a string, or its text blocks.
const resultText = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n') : '');

function ingest(s, line) {
  if (!line || line.startsWith('{"type":"api-request')) return; // large request dumps, nothing we show
  let d;
  try { d = JSON.parse(line); } catch { return; }
  if (!d || typeof d !== 'object') return;
  const m = d.message && typeof d.message === 'object' ? d.message : null;
  const blocks = m && Array.isArray(m.content) ? m.content.filter((b) => b && typeof b === 'object') : [];

  if (d.type === 'assistant' && m) {
    s.lastTurnAt = Date.parse(d.timestamp) || s.lastTurnAt;
    s.interrupted = false;
    if (m.model && m.model !== '<synthetic>') s.model = m.model;
    const u = m.usage;
    if (u) {
      if (u.speed) s.speed = u.speed;
      const context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (context) s.context = context;
      const out = u.output_tokens || 0;
      if (!m.id) s.output += out;
      else if (out > (s.outById.get(m.id) || 0)) { s.output += out - (s.outById.get(m.id) || 0); s.outById.set(m.id, out); }
    }
    for (const b of blocks) {
      if (b.type === 'tool_use') {
        if (s.toolIds.has(b.id)) continue; // the same reply can be written to the transcript again later
        s.toolIds.add(b.id);
        const call = {
          id: b.id,
          tool: String(b.name || '').replace(/^mcp__(.+?)__/, '$1: '),
          detail: describe(b.input),
          at: Date.parse(d.timestamp) || 0,
          state: 'running',
        };
        s.toolCalls++;
        s.tools.push(call);
        if (s.tools.length > FEED_KEEP) s.tools.shift();
        s.step = { kind: 'tool', tool: call.tool, detail: call.detail };
        if (/wrap_up$/.test(b.name) && b.input && b.input.ask) s.turnAsk = true;
        if (b.name === 'AskUserQuestion') s.pendingAsk.add(b.id);
        if ((b.name === 'TaskStop' || b.name === 'KillShell') && b.input) s.jobs.delete(String(b.input.task_id || b.input.shell_id || ''));
      } else if (b.type === 'thinking') {
        s.step = { kind: 'thinking' };
      } else if (b.type === 'text') {
        s.step = { kind: 'writing', ended: m.stop_reason === 'end_turn' };
        if (typeof b.text === 'string' && b.text.trim()) s.turnText = b.text;
      }
    }
    return;
  }

  if (d.type === 'queue-operation') { endJobs(s, d.content); return; }

  if (d.type === 'user' && m) {
    if (d.origin && d.origin.kind === 'task-notification') endJobs(s, typeof m.content === 'string' ? m.content : resultText(m.content));
    if (d.isMeta || d.isCompactSummary) return;
    const human = !d.origin || d.origin.kind === 'human';
    let prompt = typeof m.content === 'string' ? m.content : '';
    let results = 0;
    if (blocks.length) {
      const texts = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          results++;
          s.pendingAsk.delete(b.tool_use_id);
          const call = s.tools.find((t) => t.id === b.tool_use_id);
          if (call) call.state = b.is_error ? 'error' : 'ok';
          const job = !b.is_error && jobOf(d.toolUseResult);
          if (job) {
            s.jobs.set(job, { tool: call ? call.tool : '', detail: call ? call.detail : '', at: Date.parse(d.timestamp) || 0 });
            if (s.jobs.size > JOBS_KEEP) s.jobs.delete(s.jobs.keys().next().value);
          }
        } else if (b.type === 'text' && typeof b.text === 'string') {
          texts.push(b.text);
        }
      }
      prompt = texts.join(' ');
    }
    if (INTERRUPTED.test(prompt)) {
      s.interrupted = true; // you stopped it, so it is waiting on you
      s.lastTurnAt = Date.parse(d.timestamp) || s.lastTurnAt;
      for (const t of s.tools) if (t.state === 'running') t.state = 'stopped';
      return;
    }
    if (results) {
      if (!s.tools.some((t) => t.state === 'running')) s.step = { kind: 'thinking' }; // model is reading the results
    } else if (human && prompt.trim() && !NOT_A_PROMPT.test(prompt)) {
      s.prompt = clip(prompt, 300);
      s.step = { kind: 'thinking' };
      s.lastTurnAt = Date.parse(d.timestamp) || s.lastTurnAt;
      s.turnAsk = false; s.turnText = ''; s.pendingAsk.clear(); s.interrupted = false;
      for (const t of s.tools) if (t.state === 'running') t.state = 'stopped'; // never got a result
    } else if (!human && prompt.trim() && !NOT_A_PROMPT.test(prompt)) {
      // a turn started by something other than you (a subagent's report, a task notification): the
      // model is working again, so the last reply's "finished" state no longer holds
      s.step = { kind: 'thinking' };
      s.lastTurnAt = Date.parse(d.timestamp) || s.lastTurnAt;
      s.turnAsk = false; s.turnText = ''; s.interrupted = false;
    }
    return;
  }

  if (d.type === 'last-prompt' && d.lastPrompt) s.prompt = clip(d.lastPrompt, 300);
}

function readTranscript(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  let s = transcripts.get(file);
  // new, truncated, or replaced by another file (Windows reports a file index as ino)
  if (!s || st.size < s.offset || (s.ino && st.ino && st.ino !== s.ino)) {
    s = freshStats();
    transcripts.set(file, s);
  }
  s.ino = st.ino;
  s.used = Date.now();
  readAppended(s, file, st.size, (line) => ingest(s, line));
  s.at = Math.round(st.mtimeMs);
  return s;
}

// Reads what was appended to a file since the last call, in whole lines: r.offset is how far it got and
// r.rest an unfinished last line, kept for next time. Each line goes to onLine.
function readAppended(r, file, size, onLine) {
  if (size <= r.offset) return;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    while (r.offset < size) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - r.offset));
      const n = fs.readSync(fd, chunk, 0, chunk.length, r.offset);
      if (!n) break;
      r.offset += n;
      const buf = r.rest ? Buffer.concat([r.rest, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const end = buf.lastIndexOf(10); // split on whole lines only; keep an unfinished one for next time
      if (end < 0) { r.rest = buf; continue; }
      r.rest = end + 1 < buf.length ? buf.subarray(end + 1) : null;
      for (const line of buf.toString('utf8', 0, end).split('\n')) {
        try { onLine(line); } catch (err) { console.warn('skipped a transcript entry:', err.message); }
      }
    }
  } catch { /* locked or vanished; retry on the next poll */ } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The same, without holding up the server: reads a chunk at a time and lets other requests through between
// chunks. Errors (a locked or vanished file) are passed on; what was read before them stays read.
async function readAppendedAsync(r, file, size, onLine) {
  if (size <= r.offset) return;
  const fh = await fs.promises.open(file, 'r');
  try {
    while (r.offset < size) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - r.offset));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, r.offset);
      if (!bytesRead) break;
      r.offset += bytesRead;
      const buf = r.rest ? Buffer.concat([r.rest, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const end = buf.lastIndexOf(10);
      // copies, so a kept unfinished line does not hold on to the whole chunk
      if (end < 0) { r.rest = Buffer.from(buf); continue; }
      r.rest = end + 1 < buf.length ? Buffer.from(buf.subarray(end + 1)) : null;
      for (const line of buf.toString('utf8', 0, end).split('\n')) {
        try { onLine(line); } catch (err) { console.warn('skipped a transcript entry:', err.message); }
      }
      await new Promise((done) => setImmediate(done));
    }
  } finally {
    await fh.close();
  }
}

// --- the chat panel --------------------------------------------------------------
// A session's conversation, for the chat panel: your prompts, Claude's replies, and a line per tool call
// with how it went. Read only when the panel asks for it, then kept up to date like the stats above. Only
// the latest CHAT_KEEP messages are kept, and a very long message is cut.
const CHAT_KEEP = 400;
const CHAT_TEXT_MAX = 20000;
const chats = new Map(); // transcript file -> chat

// Each message gets a number (n) that stays with it, so the page can keep what it has already drawn. A chat
// read again from the start (its transcript shrank or was replaced) numbers from 0 again, so it gets a new
// generation (gen): the page then draws everything anew instead of keeping messages by number.
let chatGens = 0;
// images: message number -> that message's images ({ type, data }, data base64 or '' when the transcript has
// none), served one by one by /api/chat/image so the chat itself stays small: your prompt's pictures, and
// those a tool call returned (a screenshot, a Grafana panel).
// patches and outputs: message number -> a finished tool call's diff or what it returned, served by
// /api/chat/patch and /api/chat/output when you open the call, likewise.
// widgets: message number -> what a show_widget call drew in the Claude app ({ code, title }), served as a
// sandboxed page by /api/chat/widget.
const freshChat = () => ({ offset: 0, rest: null, ino: 0, used: 0, version: 0, gen: ++chatGens, changed: false, messages: [], tools: new Map(), seen: new Set(), next: 0, images: new Map(), patches: new Map(), outputs: new Map(), widgets: new Map(), toolImages: [], tasks: [], taskCalls: new Map() });
// The Claude app's tool for drawing a chart, diagram or small app inline in the chat (HTML or SVG it writes).
const WIDGET_TOOL = 'mcp__visualize__show_widget';
const WIDGET_MAX = 512 * 1024;
// Images a tool call returned are kept for the latest TOOL_IMAGES_KEEP calls that returned any (a session
// driving a browser returns a screenshot nearly every call); older ones are let go, and the page shows a
// placeholder for them.
const TOOL_IMAGES_KEEP = 60;
// The base64 images in a tool result's content, as [{ type, data }].
const imagesOf = (content) => (Array.isArray(content) ? content : [])
  .filter((b) => b && b.type === 'image' && b.source && b.source.type === 'base64' && typeof b.source.data === 'string')
  .map((b) => ({ type: String(b.source.media_type || ''), data: b.source.data }));

// Claude's task list, as the chat shows it: [{ text, status: 'pending' | 'in_progress' | 'completed', active?,
// id? }], kept up to date from the calls that change it (taskCalls: tool call id -> { name, input } until its
// result comes). Three kinds are read:
// - the CLI's TaskCreate ({ subject, activeForm }; the id comes back as toolUseResult.task.id, or in the
//   result's "Task #3 created") and TaskUpdate ({ taskId, status, subject?, activeForm? }; "deleted" removes
//   it). A list whose tasks are all done starts again with the next TaskCreate, as a new piece of work;
// - the older TodoWrite ({ todos: [{ content, status, activeForm }] }), the whole list each time;
// - the Claude desktop app's task list (update_plan: { items: [{ content, status }] } replaces it,
//   { advance: true } completes the step in progress and starts the next pending one, { done: [n] } and
//   { start: n } go by 1-based number; wrap_up, which the app says "checks off the task list", completes
//   every step).
// Returns whether the list changed. Text is clipped and the list kept to TASKS_MAX.
const TASK_TOOLS = /^(TaskCreate|TaskUpdate|TodoWrite|mcp__ccd_turn__update_plan|mcp__ccd_turn__wrap_up)$/;
const TASK_STATES = ['pending', 'in_progress', 'completed'];
const TASKS_MAX = 50;
function taskStep(tasks, name, input, result, content) {
  const before = JSON.stringify(tasks);
  const inp = input && typeof input === 'object' ? input : {};
  const item = (text, status, active) => {
    const t = { text: clip(text, 200), status: TASK_STATES.includes(status) ? status : 'pending' };
    if (typeof active === 'string' && active.trim()) t.active = clip(active, 200);
    return t;
  };
  const replace = (list) => tasks.splice(0, tasks.length, ...list.slice(0, TASKS_MAX));
  const inProgress = () => tasks.findIndex((t) => t.status === 'in_progress');
  if (name === 'TaskCreate' && typeof inp.subject === 'string' && inp.subject.trim()) {
    const said = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (b && b.text) || '').join(' ') : '';
    const id = result && result.task && result.task.id != null ? String(result.task.id) : ((/Task #(\w+)/.exec(said) || [])[1] || '');
    if (tasks.length && tasks.every((t) => t.status === 'completed')) replace([]);
    if (tasks.length < TASKS_MAX) tasks.push({ ...item(inp.subject, 'pending', inp.activeForm), ...(id ? { id } : {}) });
  } else if (name === 'TaskUpdate' && inp.taskId != null) {
    const k = tasks.findIndex((t) => t.id === String(inp.taskId));
    if (k >= 0 && inp.status === 'deleted') tasks.splice(k, 1);
    else if (k >= 0) {
      if (TASK_STATES.includes(inp.status)) tasks[k].status = inp.status;
      if (typeof inp.subject === 'string' && inp.subject.trim()) tasks[k].text = clip(inp.subject, 200);
      if (typeof inp.activeForm === 'string' && inp.activeForm.trim()) tasks[k].active = clip(inp.activeForm, 200);
    }
  } else if (name === 'TodoWrite' && Array.isArray(inp.todos)) {
    replace(inp.todos.filter((t) => t && typeof t.content === 'string').map((t) => item(t.content, t.status, t.activeForm)));
  } else if (name === 'mcp__ccd_turn__update_plan') {
    if (Array.isArray(inp.items)) replace(inp.items.filter((t) => t && typeof t.content === 'string').map((t) => item(t.content, t.status)));
    for (const n of Array.isArray(inp.done) ? inp.done : []) if (tasks[n - 1]) tasks[n - 1].status = 'completed';
    if (Number.isInteger(inp.start) && tasks[inp.start - 1]) tasks[inp.start - 1].status = 'in_progress';
    if (inp.advance === true) {
      const k = inProgress();
      if (k >= 0) tasks[k].status = 'completed';
      const next = tasks.findIndex((t, i) => i > k && t.status === 'pending');
      if (next >= 0) tasks[next].status = 'in_progress';
    }
  } else if (name === 'mcp__ccd_turn__wrap_up') {
    for (const t of tasks) t.status = 'completed';
  }
  return JSON.stringify(tasks) !== before;
}
const cut = (t) => (t.length > CHAT_TEXT_MAX ? t.slice(0, CHAT_TEXT_MAX) + '\n…' : t);
// A slash command you typed: the entry starts with its tags (the command's message may come before or after
// its name; Dwarfwatch's own /model and /effort changes write it after). Only at the start, so a prompt that
// just quotes such a tag stays your prompt.
const COMMAND = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*([^<]*?)\s*<\/command-name>\s*(?:<command-message>[^<]*<\/command-message>\s*)?(?:<command-args>([^<]*)<\/command-args>)?/;
// What a command printed, such as "Set model to sonnet": shown as a note.
const COMMAND_OUT = /^\s*<local-command-stdout>([\s\S]*?)<\/local-command-stdout>\s*$/;
// What your prompt needs for a Rewind: rewind, the reply before it (a copy of the session is resumed up to
// that), and prompt, its own uuid, which the CLI files its copies of the files from before it under.
function rewindOf(c, d) {
  if (!c.lastReply) return {};
  return { rewind: c.lastReply, ...(typeof d.uuid === 'string' && UUID.test(d.uuid) && !d.isSidechain ? { prompt: d.uuid } : {}) };
}

function chatIngest(c, line) {
  if (!line || line.startsWith('{"type":"api-request')) return;
  let d;
  try { d = JSON.parse(line); } catch { return; }
  if (!d || typeof d !== 'object') return;
  // an entry written again later (it keeps its uuid) is shown once
  if (typeof d.uuid === 'string') {
    if (c.seen.has(d.uuid)) return;
    c.seen.add(d.uuid);
    if (c.seen.size > 20000) c.seen = new Set([...c.seen].slice(-10000));
  }
  const m = d.message && typeof d.message === 'object' ? d.message : null;
  const blocks = m && Array.isArray(m.content) ? m.content.filter((b) => b && typeof b === 'object') : [];
  const at = Date.parse(d.timestamp) || 0;
  const push = (msg) => {
    msg.n = c.next++;
    c.messages.push(msg);
    c.changed = true;
    if (c.messages.length > CHAT_KEEP) {
      for (const old of c.messages.splice(0, c.messages.length - CHAT_KEEP)) {
        if (old.kind === 'tool') c.tools.delete(old.id);
        c.images.delete(old.n);
        c.patches.delete(old.n);
        c.outputs.delete(old.n);
        c.widgets.delete(old.n);
      }
    }
  };

  // the model was switched, or refused: Claude Code's own notice (a refusal without a fallback writes none)
  if (d.type === 'system' && MODEL_SWITCH.test(String(d.subtype))) {
    const own = typeof d.content === 'string' ? d.content.trim() : '';
    const why = typeof d.apiRefusalCategory === 'string' && d.apiRefusalCategory ? ` (${clip(d.apiRefusalCategory, 40)})` : '';
    const text = own || (d.subtype === 'model_refusal_no_fallback' ? `The model refused this${why}, and no other model was set up to try it.` : '');
    if (text) push({ kind: 'notice', text: cut(text), at });
    return;
  }

  if (d.type === 'assistant' && m) {
    // the latest reply: a prompt after it can be rewound to it (resumed up to this entry in a copy)
    if (typeof d.uuid === 'string' && UUID.test(d.uuid) && !d.isSidechain) c.lastReply = d.uuid;
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        push({ kind: 'assistant', text: cut(b.text.trim()), at });
      } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        push({ kind: 'thinking', text: cut(b.thinking.trim()), at }); // most are written empty: those are left out
      } else if (b.type === 'tool_use' && !c.tools.has(b.id)) {
        const call = { kind: 'tool', id: String(b.id), tool: String(b.name || '').replace(/^mcp__(.+?)__/, '$1: '), detail: describe(b.input), state: 'running', at };
        c.tools.set(b.id, call);
        // a chart or diagram drawn in the Claude app: its code, for the chat to draw it too
        const code = b.name === WIDGET_TOOL && b.input && typeof b.input.widget_code === 'string' ? b.input.widget_code : '';
        if (code.trim() && code.length <= WIDGET_MAX) call.widget = true;
        push(call);
        if (call.widget && c.messages.includes(call)) c.widgets.set(call.n, { code, title: clip(b.input.title || '', 120) });
        if (TASK_TOOLS.test(String(b.name))) c.taskCalls.set(String(b.id), { name: String(b.name), input: b.input });
      }
    }
    return;
  }

  if (d.type === 'user' && m) {
    if (d.isCompactSummary) { push({ kind: 'note', text: 'Conversation compacted', at }); return; }
    if (d.isMeta) return;
    const human = !d.origin || d.origin.kind === 'human';
    const texts = typeof m.content === 'string' ? [m.content] : [];
    const images = [];
    let results = false;
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        results = true;
        const call = c.tools.get(b.tool_use_id);
        // refused without asking you (auto mode, a safety check): shown as refused, with by whom and why
        const refused = call && b.is_error ? refusalOf(resultText(b.content)) : '';
        if (call) { call.state = refused ? 'denied' : b.is_error ? 'error' : 'ok'; c.changed = true; }
        if (refused) call.denied = refused;
        // an Edit or Write that went through: its patch, fetched when you open it (/api/chat/patch)
        const patch = call && !b.is_error && patchOf(d.toolUseResult);
        if (patch && c.messages.includes(call)) { call.change = patch.stats; c.patches.set(call.n, patch); }
        // anything else: what it returned (a command's output, an error), likewise fetched when you open it
        const out = call && !patch && outputOf(b.content);
        if (out && c.messages.includes(call)) { call.out = out.lines; c.outputs.set(call.n, out); }
        // the pictures it returned (a screenshot, a Grafana panel), shown under its line
        const pics = call && !b.is_error ? imagesOf(b.content) : [];
        if (pics.length && c.messages.includes(call)) {
          call.images = pics.length;
          c.images.set(call.n, pics);
          c.toolImages.push(call.n);
          if (c.toolImages.length > TOOL_IMAGES_KEEP) for (const n of c.toolImages.splice(0, c.toolImages.length - TOOL_IMAGES_KEEP)) c.images.delete(n);
        }
        // a change to Claude's task list, once it went through
        const task = c.taskCalls.get(String(b.tool_use_id));
        if (task) {
          c.taskCalls.delete(String(b.tool_use_id));
          if (!b.is_error && taskStep(c.tasks, task.name, task.input, d.toolUseResult, b.content)) c.changed = true;
        }
      } else if (b.type === 'text' && typeof b.text === 'string') {
        texts.push(b.text);
      } else if (b.type === 'image') {
        const src = b.source && typeof b.source === 'object' ? b.source : {};
        images.push({ type: String(src.media_type || ''), data: src.type === 'base64' && typeof src.data === 'string' ? src.data : '' });
      }
    }
    const text = texts.join('\n\n').trim();
    if (images.length && human && !results) { // your prompt with pictures (pasted, dropped, or from the Claude app)
      for (const call of c.tools.values()) if (call.state === 'running') call.state = 'stopped';
      const msg = { kind: 'user', text: cut(text), images: images.length, at, ...rewindOf(c, d) };
      push(msg);
      if (c.messages.includes(msg)) c.images.set(msg.n, images);
      return;
    }
    if (!text) return;
    if (INTERRUPTED.test(text)) {
      for (const call of c.tools.values()) if (call.state === 'running') call.state = 'stopped';
      push({ kind: 'note', text: 'Interrupted', at });
      return;
    }
    const command = COMMAND.exec(text);
    if (command) { push({ kind: 'user', text: (command[1] + ' ' + (command[2] || '')).trim(), at, ...rewindOf(c, d) }); return; }
    const printed = COMMAND_OUT.exec(text);
    if (printed) { const note = clip(printed[1].replace(/`/g, ''), 200); if (note) push({ kind: 'note', text: note, at }); return; }
    if (NOT_A_PROMPT.test(text)) return; // other command output, shell mode
    if (human) for (const call of c.tools.values()) if (call.state === 'running') call.state = 'stopped'; // never got a result
    // event: a turn started by something else (a task notification)
    push({ kind: human ? 'user' : 'event', text: cut(text), at, ...(human ? rewindOf(c, d) : {}) });
  }
}

// Reads are queued per file: two at once would both read from the same offset.
const chatQueue = new Map(); // file -> the latest read's promise
function readChat(file) {
  const run = (chatQueue.get(file) || Promise.resolve()).then(() => readChatNow(file));
  const tail = run.catch(() => null);
  chatQueue.set(file, tail);
  tail.then(() => { if (chatQueue.get(file) === tail) chatQueue.delete(file); });
  return run;
}

async function readChatNow(file) {
  let st;
  try { st = await fs.promises.stat(file); } catch { return null; }
  let c = chats.get(file);
  if (!c || st.size < c.offset || (c.ino && st.ino && st.ino !== c.ino)) {
    const version = c ? c.version + 1 : 0; // a fresh read must not look unchanged to a page that has the old one
    c = freshChat();
    c.version = version;
    chats.set(file, c);
  }
  c.ino = st.ino;
  c.used = Date.now();
  try {
    await readAppendedAsync(c, file, st.size, (line) => chatIngest(c, line));
  } catch { /* locked or vanished: what was read is kept, the rest comes next time */ }
  if (c.changed) { c.version++; c.changed = false; }
  return c;
}

// The chat of a session: { version, gen, control, messages }, or { version, gen, control, same: true } when
// the page already has that version. control says whether you can type into it (see controlOf). null when
// there is no such session; a session Dwarfwatch has just started has no transcript yet and gets an empty
// chat.
// The transcript the chat panel may read: of a running session, one Dwarfwatch runs, or one that has
// finished (read-only; found by its id among Claude Code's transcripts, so only a session id is taken).
// undefined when there is no such session; null while one just started has none yet.
function chatFileOf(sessionId) {
  const d = drivers.get(sessionId), e = asleep(sessionId);
  if (e) return transcriptPath(sessionId, e.cwd) || null; // asleep (see sleepIdle): as a session that runs
  if (!liveSessions.has(sessionId) && !d) return (UUID.test(sessionId) && transcriptPath(sessionId, '')) || undefined;
  const known = transcriptPaths.get(sessionId);
  return (d ? transcriptPath(sessionId, d.cwd) : (known && known.file) || transcriptPath(sessionId, '')) || null;
}

async function chatOf(sessionId, haveVersion) {
  const file = chatFileOf(sessionId);
  if (file === undefined) return null;
  const c = file && await readChat(file);
  const control = controlOf(sessionId);
  const d = drivers.get(sessionId);
  if (d) d.watchedAt = Date.now(); // a chat shows it: it stays awake (see sleepIdle)
  const live = liveOf(d, c), and = live ? { live } : {};
  if (!c) return { version: -1, gen: 0, control, ...and, messages: [] };
  return haveVersion === c.version ? { version: c.version, gen: c.gen, control, ...and, same: true }
    : { version: c.version, gen: c.gen, control, ...and, messages: c.messages, tasks: c.tasks };
}

// The reply a session Dwarfwatch runs is writing, for the chat to show under the conversation: { id, text },
// or null (then the chat's answer has no live). A finished block stays until the transcript (just read into c) has it, so it is never shown twice
// nor missing for a moment.
function liveOf(d, c) {
  const l = d && d.live;
  if (!l) return null;
  if (l.uuid && ((c && c.seen.has(l.uuid)) || Date.now() - l.doneAt > LIVE_KEEP_MS)) { d.live = null; return null; }
  return l.text.trim() ? { id: l.seq, text: cut(l.text.trim()) } : null;
}

// One image of a message in the chat, as { type, body }, or null. gen must be the chat's current one, since
// message numbers start again when a chat is read anew.
async function chatImage(sessionId, gen, n, i) {
  const file = chatFileOf(sessionId);
  const c = file && (chats.get(file) || await readChat(file));
  const img = c && c.gen === gen && (c.images.get(n) || [])[i];
  if (!img || !img.data || !DRIVE_IMAGE_TYPES.includes(img.type)) return null;
  return { type: img.type, body: Buffer.from(img.data, 'base64') };
}

// The change a finished Edit or Write made, from what Claude Code writes with its result: the hunks of
// toolUseResult.structuredPatch ({ oldStart, newStart, lines: ' x' | '-x' | '+x' }), or for a new file its
// content as added lines. With the lines added and removed, and at most PATCH_LINES_MAX lines kept. null
// for any other result.
const PATCH_LINES_MAX = 2000;
function patchOf(r) {
  if (!r || typeof r !== 'object') return null;
  let hunks = null;
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length) {
    hunks = r.structuredPatch.filter((h) => h && Array.isArray(h.lines)).map((h) => ({
      oldStart: Number.isFinite(h.oldStart) ? h.oldStart : null,
      newStart: Number.isFinite(h.newStart) ? h.newStart : null,
      lines: h.lines.filter((l) => typeof l === 'string' && /^[ +-]/.test(l)), // not "\ No newline at end of file"
    }));
  } else if (r.type === 'create' && typeof r.content === 'string') {
    const lines = r.content.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    hunks = [{ oldStart: 0, newStart: 1, lines: lines.map((l) => '+' + l) }];
  }
  if (!hunks || !hunks.some((h) => h.lines.length)) return null;
  let added = 0, removed = 0, left = PATCH_LINES_MAX, cut = false;
  for (const h of hunks) for (const l of h.lines) { if (l[0] === '+') added++; else if (l[0] === '-') removed++; }
  for (const h of hunks) {
    if (h.lines.length > left) { h.lines = h.lines.slice(0, Math.max(0, left)); cut = true; }
    left -= h.lines.length;
  }
  return { file: typeof r.filePath === 'string' ? r.filePath : '', created: r.type === 'create', hunks: hunks.filter((h) => h.lines.length), cut, stats: { added, removed } };
}

// What a tool call returned, from its tool_result's content (a string, or text and image blocks), as
// { text, lines, cut }, or null when it returned no text (its images are kept apart, see imagesOf). Colour codes are taken out. A long one keeps its
// start and its end (where a command's errors and summary usually are), OUTPUT_MAX characters in all.
const OUTPUT_MAX = 16 * 1024, OUTPUT_HEAD = 4 * 1024;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
function outputOf(content) {
  const parts = typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.map((b) => (!b || typeof b !== 'object' ? ''
      : b.type === 'text' && typeof b.text === 'string' ? b.text : '')) : []; // images are shown as images
  let text = parts.filter(Boolean).join('\n').replace(ANSI, '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (!text.trim()) return null;
  const lines = text.split('\n').length;
  let cut = 0;
  if (text.length > OUTPUT_MAX) {
    cut = text.length - OUTPUT_MAX;
    text = text.slice(0, OUTPUT_HEAD) + `\n\n… ${cut} characters left out …\n\n` + text.slice(text.length - (OUTPUT_MAX - OUTPUT_HEAD));
  }
  return { text, lines, cut };
}

// One tool call's output, as { text, cut }, or null; gen must be the chat's current one.
async function chatOutput(sessionId, gen, n) {
  const file = chatFileOf(sessionId);
  const c = file && (chats.get(file) || await readChat(file));
  const o = c && c.gen === gen && c.outputs.get(n);
  return o ? { text: o.text, cut: o.cut } : null;
}

// One tool call's patch, as { file, created, hunks, cut }, or null; gen must be the chat's current one.
async function chatPatch(sessionId, gen, n) {
  const file = chatFileOf(sessionId);
  const c = file && (chats.get(file) || await readChat(file));
  const p = c && c.gen === gen && c.patches.get(n);
  return p ? { file: p.file, created: p.created, hunks: p.hunks, cut: p.cut } : null;
}

// A chart or diagram Claude drew with show_widget, as a page of its own for the chat's <iframe>, or null;
// gen must be the chat's current one.
async function chatWidget(sessionId, gen, n) {
  const file = chatFileOf(sessionId);
  const c = file && (chats.get(file) || await readChat(file));
  const w = c && c.gen === gen && c.widgets.get(n);
  return w ? widgetPage(w.code, w.title) : null;
}

// The page a widget runs in. Its code was written by Claude in a session, so it runs walled off: the
// response's CSP makes it a sandbox with no origin (it can't reach Dwarfwatch's API or the page around it),
// and lets it load scripts, styles and fonts only from the CDNs the Claude app allows widgets, with no
// other network access. The Claude app gives widgets its design tokens (CSS variables such as --text-primary,
// --surface-1, --border), the c-<ramp> and t/ts/th classes for SVG, Tabler icons and sendPrompt(); here
// they get the same names in the chat's dark colours, so a widget drawn for the app looks right in the chat.
// It tells the chat its height (and any sendPrompt text) by postMessage.
const WIDGET_CDNS = 'https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com';
const WIDGET_CSP = [
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox',
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' ${WIDGET_CDNS}`,
  `style-src 'unsafe-inline' ${WIDGET_CDNS} https://fonts.googleapis.com`,
  `font-src data: ${WIDGET_CDNS} https://fonts.gstatic.com`,
  `img-src data: blob: ${WIDGET_CDNS}`,
  `connect-src ${WIDGET_CDNS}`,
  "form-action 'none'", "base-uri 'none'",
].join('; ');
// [name, fill, stroke, title text, other text]: the Claude app's colour ramps, as they look in dark mode
const WIDGET_RAMPS = [
  ['purple', '#3C3489', '#AFA9EC', '#CECBF6', '#AFA9EC'], ['teal', '#085041', '#5DCAA5', '#9FE1CB', '#5DCAA5'],
  ['coral', '#712B13', '#F0997B', '#F5C4B3', '#F0997B'], ['pink', '#72243E', '#ED93B1', '#F4C0D1', '#ED93B1'],
  ['gray', '#444441', '#B4B2A9', '#D3D1C7', '#B4B2A9'], ['blue', '#0C447C', '#85B7EB', '#B5D4F4', '#85B7EB'],
  ['green', '#27500A', '#97C459', '#C0DD97', '#97C459'], ['amber', '#633806', '#EF9F27', '#FAC775', '#EF9F27'],
  ['red', '#791F1F', '#F09595', '#F7C1C1', '#F09595'],
];
const WIDGET_STYLE = `
:root {
  --surface-0: #120e0b; --surface-1: #1b1511; --surface-2: #241b14; --surface-3: #2c231d; --surface-popover: #2c231d; --surface-panel: #241b14;
  --page-bg: transparent; --bg-neutral: rgba(255, 240, 220, .06);
  --text-primary: #e8dccb; --text-secondary: #b3a594; --text-muted: #8a7d6e; --text-disabled: #5d5246;
  --text-accent: #6ea8fe; --text-danger: #f97066; --text-success: #3ddc97; --text-warning: #f5b83d; --text-pro: #9887ef;
  --bg-accent: rgba(110, 168, 254, .14); --bg-danger: rgba(249, 112, 102, .14); --bg-success: rgba(61, 220, 151, .14);
  --bg-warning: rgba(245, 184, 61, .14); --bg-pro: rgba(152, 135, 239, .14); --bg-accent-muted: rgba(110, 168, 254, .10);
  --border: rgba(255, 240, 220, .10); --border-strong: rgba(255, 240, 220, .18); --border-stronger: rgba(255, 240, 220, .30);
  --border-accent: rgba(110, 168, 254, .35); --border-danger: rgba(249, 112, 102, .35); --border-success: rgba(61, 220, 151, .35);
  --border-warning: rgba(245, 184, 61, .35); --border-pro: rgba(152, 135, 239, .35);
  --fill-accent: #338ced; --fill-danger: #e5484d; --fill-success: #0aac23; --fill-warning: #d28e05; --fill-pro: #9887ef;
  --fill-primary: #e8dccb; --on-primary: #1b1511; --fill-secondary: rgba(255, 240, 220, .10);
  --fill-ghost-hover: rgba(255, 240, 220, .075); --fill-ghost-selected: rgba(255, 240, 220, .15); --fill-field: rgba(255, 240, 220, .05);
  --font-sans: system-ui, "Segoe UI", sans-serif; --font-voice: Georgia, "Times New Roman", serif;
  --font-mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
  --radius: 8px; --pad-sm: 4px; --pad-md: 8px; --pad-lg: 12px; --pad-xl: 16px;
  --gap-xs: 2px; --gap-sm: 4px; --gap-md: 8px; --gap-lg: 12px; --gap-xl: 16px;
  --p: var(--text-primary); --s: var(--text-secondary); --t: var(--text-muted); --bg2: var(--surface-2); --b: var(--border);
  color-scheme: dark;
}
html, body { margin: 0; padding: 0; background: transparent; }
body { display: flow-root; color: var(--text-primary); font: 14px/1.6 var(--font-sans); overflow: hidden; }
h1 { font-size: 22px; } h2 { font-size: 18px; } h3 { font-size: 16px; }
h1, h2, h3 { font-weight: 500; color: var(--text-primary); }
a { color: var(--text-accent); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
button, input, select, textarea { font: inherit; color: var(--text-primary); }
button { background: transparent; border: .5px solid var(--border-strong); border-radius: var(--radius); padding: 4px 12px; cursor: pointer; }
button:hover { background: var(--fill-ghost-hover); }
input[type="text"], input[type="number"], select, textarea { background: var(--fill-field); border: .5px solid var(--border-strong); border-radius: var(--radius); padding: 4px 8px; }
input[type="range"] { accent-color: var(--fill-accent); }
svg .t, svg .th { font: 14px var(--font-sans); fill: var(--text-primary); }
svg .th { font-weight: 500; }
svg .ts { font: 12px var(--font-sans); fill: var(--text-secondary); }
svg .box { fill: var(--surface-1); stroke: var(--border-strong); }
svg .node { cursor: pointer; } svg .node:hover { opacity: .85; }
svg .arr { stroke: var(--text-muted); stroke-width: 1.5; fill: none; }
svg .leader { stroke: var(--text-muted); stroke-width: .5; stroke-dasharray: 3 3; fill: none; }
${WIDGET_RAMPS.map(([r, fill, stroke, title, sub]) =>
  `.c-${r} > rect, .c-${r} > circle, .c-${r} > ellipse, rect.c-${r}, circle.c-${r}, ellipse.c-${r} { fill: ${fill}; stroke: ${stroke}; }\n` +
  `.c-${r} > .t, .c-${r} > .th { fill: ${title}; } .c-${r} > .ts { fill: ${sub}; }`).join('\n')}
`;
// Runs before the widget's own code: sendPrompt and openLink as the Claude app has them, links opening in
// a new window, and the page's height sent up whenever it changes.
const WIDGET_SCRIPT = `
(() => {
  const up = (msg) => parent.postMessage(Object.assign({ dwWidget: true }, msg), '*');
  window.sendPrompt = (text) => up({ prompt: String(text) });
  window.openLink = (url) => { if (/^https?:/i.test(String(url))) window.open(String(url), '_blank', 'noopener'); };
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (a && /^https?:/i.test(a.href)) { e.preventDefault(); openLink(a.href); }
  });
  let last = 0;
  const size = () => {
    const h = Math.ceil(document.body ? document.body.getBoundingClientRect().height : 0);
    if (h !== last) { last = h; up({ height: h }); }
  };
  addEventListener('DOMContentLoaded', () => { size(); new ResizeObserver(size).observe(document.body); });
  addEventListener('load', size);
})();
`;
const TABLER = 'https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3/dist/tabler-icons.min.css';
function widgetPage(code, title) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  return '<!DOCTYPE html><html lang="en" data-mode="dark"><head><meta charset="utf-8">' +
    `<title>${esc(title || 'Widget')}</title><link rel="stylesheet" href="${TABLER}">` +
    `<style>${WIDGET_STYLE}</style><script>${WIDGET_SCRIPT}</script></head><body>\n${code}\n</body></html>`;
}

// What an Edit, MultiEdit or Write asks to change, for the diff on its permission card: the file and each
// edit's text before and after, with the line it starts on in the file as it is now (null when it isn't
// found there, or the file can't be read). A Write's "before" is the file's current content ('' for a new
// file). null for other tools, and when a text is too big to send with every poll.
const CHANGE_TEXT_MAX = 100 * 1024, CHANGE_FILE_MAX = 2 * 1024 * 1024;
function changeOf(tool, input, cwd) {
  if (!input || typeof input !== 'object' || typeof input.file_path !== 'string' || !input.file_path) return null;
  const file = path.resolve(cwd || '.', input.file_path);
  let exists = false, current = null;
  try {
    const st = fs.statSync(file);
    exists = st.isFile();
    if (exists && st.size <= CHANGE_FILE_MAX) current = fs.readFileSync(file, 'utf8');
  } catch { /* a new file, or one we can't read */ }
  const lineOf = (text) => {
    const at = current != null && text ? current.indexOf(text) : -1;
    return at < 0 ? null : current.slice(0, at).split('\n').length;
  };
  const strings = (e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string';
  let edits;
  if (tool === 'Write' && typeof input.content === 'string') {
    if (exists && current == null) return null; // there, but too big to compare
    edits = [{ before: current || '', after: input.content, line: 1, all: false }];
  } else if (tool === 'Edit' && strings(input)) {
    edits = [{ before: input.old_string, after: input.new_string, line: lineOf(input.old_string), all: input.replace_all === true }];
  } else if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    edits = input.edits.filter(strings).map((e) => ({ before: e.old_string, after: e.new_string, line: lineOf(e.old_string), all: e.replace_all === true }));
  } else return null;
  if (!edits.length || edits.some((e) => e.before.length > CHANGE_TEXT_MAX || e.after.length > CHANGE_TEXT_MAX)) return null;
  return { file: input.file_path, created: tool === 'Write' && !exists, edits };
}

// --- running sessions from the chat panel --------------------------------------------
// Dwarfwatch can start a session, or continue one that is not running anywhere else, by running the Claude
// Code CLI in its stream-json mode: `claude -p --input-format stream-json --output-format stream-json`.
// Your messages go to its stdin; it writes its transcript and session file like any session (so it shows
// up as a dwarf, and the chat panel reads it as usual). With --permission-prompt-tool stdio it asks
// Dwarfwatch, over the same pipes, before it uses a tool you have not allowed:
//   CLI -> { type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input,
//            description, permission_suggestions, tool_use_id } }
//   Dwarfwatch -> { type: 'control_response', response: { subtype: 'success', request_id,
//            response: { behavior: 'allow', updatedInput, updatedPermissions? } | { behavior: 'deny', message } } }
// and a Stop is { type: 'control_request', request_id, request: { subtype: 'interrupt' } }. That protocol is
// what the Agent SDK speaks to the CLI; it is not documented as such, so a CLI update could change it.
// A session open in the desktop app or a terminal belongs to that process: it stays read-only here.
// It uses your own CLI login (claude auth login); Dwarfwatch never sees credentials.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_MODELS = ['opus', 'sonnet', 'haiku', 'fable']; // aliases the CLI takes; none: your default model
const DRIVE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // --effort; none: your default
// The thinking budget (set_max_thinking_tokens): default puts back the session's own, off is 0 (no
// thinking), a number is the most tokens Claude may think with (the CLI takes 1024 at the least). Newer models
// decide for themselves how much to think, by the effort, and ignore all of it: see thinkingPicks.
const DRIVE_THINKING = ['default', 'off', '4000', '16000', '32000'];
const thinkingTokens = (t) => (t === 'default' ? null : t === 'off' ? 0 : Number(t));
// Does the thinking budget do anything for the session's model? From the models in the CLI's answer to
// initialize: supportsThinkingOff is false for those that ignore it (all current ones; the CLI still answers
// "success"). A CLI too old to say gets the picker as before; until it has answered, no picker.
function thinkingPicks(models, model) {
  if (!Array.isArray(models)) return false;
  const known = models.filter((m) => m && typeof m.supportsThinkingOff === 'boolean');
  if (!known.length) return true;
  const want = bareModel(model || 'default');
  const hit = known.find((m) => bareModel(m.resolvedModel) === want || bareModel(m.value) === want);
  return !!hit && hit.supportsThinkingOff;
}

// The model a session gets when none is picked: Claude Code takes ANTHROPIC_MODEL, else model in your
// settings (~/.claude/settings.json), else its own default for your account. That last one can't be read
// up front, so it is the model the last session started without one reported (kept next to the roster).
// A project's own .claude/settings.json can set another; that is not looked at here.
// { model, from: 'env' | 'settings' | 'seen' } or null.
const DEFAULT_MODEL_FILE = () => path.join(path.dirname(ROSTER_FILE), 'default-model.json');
function defaultModel() {
  if (process.env.ANTHROPIC_MODEL) return { model: process.env.ANTHROPIC_MODEL, from: 'env' };
  const set = readJson(path.join(CLAUDE_DIR, 'settings.json'));
  if (set && typeof set.model === 'string' && set.model) return { model: set.model, from: 'settings' };
  const seen = readJson(DEFAULT_MODEL_FILE());
  return seen && typeof seen.model === 'string' && seen.model ? { model: seen.model, from: 'seen' } : null;
}
function sawDefaultModel(model) {
  const seen = readJson(DEFAULT_MODEL_FILE());
  if (seen && seen.model === model) return;
  try { writeJson(DEFAULT_MODEL_FILE(), { model, at: Date.now() }); } catch (err) { console.warn('could not save the default model:', err.message); }
}
// --permission-mode, without bypassPermissions (it skips every check, so not from a web page); none: your
// default. The CLI reports manual as "default".
const DRIVE_MODES = ['manual', 'acceptEdits', 'auto', 'plan', 'dontAsk'];
const modeName = (m) => (m === 'default' ? 'manual' : String(m || ''));
const PLAN_NEXT_MODES = ['acceptEdits', 'manual', 'auto']; // what an approved plan carries on in
const DRIVE_MAX = 8;               // sessions Dwarfwatch runs at once (awake: one asleep has no CLI)
const DRIVE_SLEEP_MS = 60 * 60 * 1000; // an idle session no chat shows sleeps after this long (see sleepIdle)
const DRIVE_WATCH_MS = 60 * 1000;      // a chat that asked about a session this recently shows it
// Claude scheduling a later turn in the session itself: the CLI must keep running for it (see canSleep)
const SCHEDULING_TOOLS = new Set(['CronCreate', 'ScheduleWakeup']);
const DRIVE_TEXT_MAX = 100000;     // characters in one message
const DRIVE_ANSWER_MAX = 5000;     // characters in one answer to one of Claude's questions
// Images you paste or drop into a message: the types and size the Claude API takes, and a total that keeps
// a message well under its request limit. The page shrinks bigger ones before it sends them.
const DRIVE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const DRIVE_IMAGES_MAX = 20;
const DRIVE_IMAGE_BYTES = 5 * 1024 * 1024;
const DRIVE_IMAGES_BYTES = 20 * 1024 * 1024;
const DRIVE_BODY_MAX = 4 * DRIVE_TEXT_MAX + Math.ceil(DRIVE_IMAGES_BYTES / 3) * 4 + 20000; // a request's JSON
const DRIVE_GONE_MS = 2 * 60 * 1000; // a session that ended stays listed this long, so its error can be read
const DRIVE_CRASH_MS = 5000;         // a CLI that stopped by itself is forgotten for resuming after this long
// The CLI, as a command line (quote a path with spaces). Run through the shell, which finds claude.cmd on
// Windows; everything appended to it is a fixed flag, a UUID, or a value from DRIVE_MODELS, DRIVE_EFFORTS
// or DRIVE_MODES.
const CLAUDE_CMD = process.env.DWARFWATCH_CLAUDE || 'claude';
const drivers = new Map(); // session id -> driver

// A server started from inside a Claude Code session (a terminal in the desktop app) inherits that
// session's settings, such as the app's own API address without its login. Those are not for the CLI
// sessions Dwarfwatch starts, which use your CLI login.
// File checkpointing is on, as in the Claude app: the CLI keeps a copy of each file before Claude changes
// it, so a rewind can put the files back. In print mode it does that only when asked to.
// Artifacts are on, as in an interactive CLI: the CLI's Artifact tools (Artifact, ArtifactComments,
// ArtifactData) are off by default in print/SDK mode unless CLAUDE_CODE_ARTIFACT is set (seen in 2.1.314; not
// in the docs, which only say print mode is off by default). An explicit CLAUDE_CODE_ARTIFACT=0 is kept, and
// the enableArtifact setting, CLAUDE_CODE_DISABLE_ARTIFACT and a deny rule still turn them off.
// Task tools are on: the CLI leaves TaskCreate and the like out for newer models unless
// CLAUDE_CODE_ENABLE_TODO_TOOLS is set, and the chat's task list comes from them. An explicit value is kept.
function driverEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!process.env.CLAUDECODE || k === 'CLAUDE_CONFIG_DIR' || !/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v;
  env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = 'true';
  if (env.CLAUDE_CODE_ARTIFACT === undefined) env.CLAUDE_CODE_ARTIFACT = '1';
  if (env.CLAUDE_CODE_ENABLE_TODO_TOOLS === undefined) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
  return env;
}

// --- is the Claude CLI there, and logged in? --------------------------------------------
// Asked before a session is started here, so a missing or logged-out CLI is said plainly, not as a
// shell's "not recognized" or the CLI's "Please run /login" (which can't be done from here). Runs
// `<cli> --version` and `<cli> auth status` (both local, no API call) and keeps the answer for a minute.
// Only whether it was found, its version and whether it is logged in are kept: auth status also prints
// the account, which is never stored or sent on. loggedIn is null when the CLI can't say.
const CLI_CHECK_MS = 60 * 1000, CLI_CALL_MS = 20 * 1000;
const CLI_MISSING = "Starting sessions here needs Claude Code's `claude` command. Install Claude Code, then check that `claude` runs in a terminal.";
const CLI_LOGGED_OUT = "The Claude CLI isn't logged in. Run `claude auth login` in a terminal (the same account as the Claude app), then try again.";
const SHELL_NOT_FOUND = /is not recognized as an internal or external command|command not found|No such file or directory/i;
const NOT_LOGGED_IN = /not logged in|please run \/login/i;
let cliCheck = null; // { at, promise }
let cliVersion = '';  // from the last check, for flags only newer CLIs take
// --prompt-suggestions: after a turn the CLI sends { type: 'prompt_suggestion', suggestion } with a guess at
// your next message, which the chat shows in the empty box. Seen working in 2.1.314; an older CLI may not
// know the flag and would refuse to start, so it is passed from that version on.
const SUGGEST_FROM = '2.1.314';
// --include-partial-messages: the reply as it is written, as stream_event lines (the API's own stream events:
// content_block_start, content_block_delta with a text_delta, content_block_stop), for the chat to show live.
// Each finished block then comes as an assistant message with the uuid the transcript files it under. Tried
// with 2.1.314, so passed from that version on, like --prompt-suggestions.
const STREAM_FROM = '2.1.314';
const LIVE_TEXT_MAX = 200000; // characters of a reply being written that are kept
const LIVE_KEEP_MS = 15000;   // a finished block the transcript has not shown by then is dropped anyway
const atLeast = (v, min) => {
  const a = String(v).split('.').map(Number), b = min.split('.').map(Number);
  if (a.length !== 3 || a.some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

function runCli(args) {
  return new Promise((resolve) => {
    let out = '', done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out }); } };
    let proc;
    try {
      proc = spawn(CLAUDE_CMD + ' ' + args, { env: driverEnv(), shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32' }); // its own group, so killTree ends the shell and the CLI
    } catch { finish(-1); return; }
    const timer = setTimeout(() => { killTree(proc.pid); finish(-1); }, CLI_CALL_MS);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (c) => { if (out.length < 64 * 1024) out += c; });
    proc.stderr.resume();
    proc.on('error', () => finish(-1));
    proc.on('close', (code) => finish(code));
  });
}

function checkCli(fresh) {
  if (!fresh && cliCheck && Date.now() - cliCheck.at < CLI_CHECK_MS) return cliCheck.promise;
  const promise = (async () => {
    const v = await runCli('--version');
    const version = v.code === 0 ? (/\d+\.\d+\.\d+/.exec(v.out) || [''])[0] : '';
    cliVersion = version;
    if (!version) return { found: false, version: '', loggedIn: false };
    const a = await runCli('auth status');
    let loggedIn = null;
    try { const j = JSON.parse(a.out); if (typeof j.loggedIn === 'boolean') loggedIn = j.loggedIn; } catch { /* a CLI without it */ }
    return { found: true, version, loggedIn };
  })();
  cliCheck = { at: Date.now(), promise };
  return promise;
}

// What stops a session from starting here, in words for the page; '' when nothing does.
async function cliProblem() {
  const cli = await checkCli();
  return !cli.found ? CLI_MISSING : cli.loggedIn === false ? CLI_LOGGED_OUT : '';
}

// What the chat panel needs to know: can you type into it, is it working, what is it asking.
function controlOf(sessionId) {
  const d = drivers.get(sessionId);
  const e = !d || d.ended || d.sleeping ? asleep(sessionId) : null;
  // asleep (see sleepIdle): no CLI, but you can write to it as to one that is done, and that wakes it
  if (e) return { driven: true, canSend: true, asleep: true, busy: false, cwd: e.cwd, pending: [], error: '', ended: false, interrupted: false,
    model: e.model || '', effort: e.effort || '', thinking: e.thinking || '', mode: e.mode || '', suggestion: '', retry: null,
    tasks: [], foreground: [], mcpFailed: 0, queued: [], restore: null };
  // closed: running nowhere, so it can be continued here
  if (!d) return liveSessions.has(sessionId) ? { driven: false, canSend: false } : { driven: false, canSend: false, closed: true };
  return {
    driven: true,
    canSend: !d.ended,
    busy: d.busy,
    cwd: d.cwd,
    pending: [...d.pending.values()].map((p) => (p.kind === 'question' ? { id: p.id, kind: 'question', questions: p.questions, at: p.at }
      : p.kind === 'plan' ? { id: p.id, kind: 'plan', plan: p.plan, at: p.at }
      : p.kind === 'elicit' ? { id: p.id, kind: 'elicit', server: p.server, message: p.message, fields: p.fields, at: p.at }
      : { id: p.id, tool: p.tool, detail: p.detail, input: p.preview, change: p.change, suggestions: p.suggestions, at: p.at })),
    error: d.error || '',
    ended: !!d.ended,
    interrupted: d.interrupted && !d.busy && !d.ended,
    // the model's full name as the CLI reports it (after the first message), or until then the one picked
    // (an alias, also for a session resumed after a restart); '' for your default
    model: d.model || d.asked || '',
    effort: d.effort, // what was asked for, '' for your default
    thinking: d.thinking, // the thinking budget asked for (DRIVE_THINKING), '' for the session's own
    thinkingPicks: thinkingPicks(d.models, d.model || d.asked), // whether it does anything for this model
    mode: d.mode,
    // the CLI's guess at your next message, while nothing is going on
    suggestion: d.busy || d.ended || d.pending.size ? '' : d.suggestion,
    // the API failed and the CLI tries again: { attempt, max, status, cause, inMs } (inMs: till the next try)
    retry: d.retry && d.busy ? { attempt: d.retry.attempt, max: d.retry.max, status: d.retry.status, cause: d.retry.cause,
      inMs: Math.max(0, d.retry.until - Date.now()) } : null,
    // background tasks (see taskMessage and tasksOf)
    tasks: tasksOf(d),
    foreground: foregroundOf(d), // what Claude waits on, which Move to background can send there
    mcpFailed: d.mcpFailed, // MCP servers that failed to connect, for a mark on the MCP button
    // your messages waiting their turn (see queueMessage): { id, text, images, at }
    queued: [...d.queued].map(([id, q]) => ({ id, text: clip(q.text, 500), images: q.images, at: q.at })),

    // a rewind's files: { state, files, count, insertions, deletions, error } (see filesCheck)
    restore: d.restore && !d.ended ? { state: d.restore.state, files: d.restore.files, count: d.restore.count,
      insertions: d.restore.insertions, deletions: d.restore.deletions, error: d.restore.error } : null,
  };
}

// Claude's AskUserQuestion, as the CLI sends it for an answer: { questions: [{ question, header,
// multiSelect, options: [{ label, description }] }] }. Only what the chat shows, and only text; null when
// it is not that shape (then it is shown as an ordinary permission prompt).
function questionsOf(input) {
  const list = input && Array.isArray(input.questions) ? input.questions : null;
  if (!list || !list.length || list.length > 10) return null;
  const out = [];
  for (const q of list) {
    if (!q || typeof q.question !== 'string' || !q.question.trim() || !Array.isArray(q.options)) return null;
    out.push({
      question: clip(q.question, 1000),
      header: typeof q.header === 'string' ? clip(q.header, 40) : '',
      multiSelect: q.multiSelect === true,
      options: q.options.slice(0, 20).filter((o) => o && typeof o.label === 'string' && o.label)
        .map((o) => ({ label: clip(o.label, 200), description: typeof o.description === 'string' ? clip(o.description, 500) : '' })),
    });
  }
  return out;
}

// The part of a tool's input worth showing before you allow it: a command, a path, an edit.
function inputPreview(input) {
  if (!input || typeof input !== 'object') return '';
  const pick = input.command || (input.old_string !== undefined
    ? `${input.file_path || ''}\n--- old\n${input.old_string}\n--- new\n${input.new_string}`
    : input.content !== undefined ? `${input.file_path || ''}\n${input.content}` : JSON.stringify(input, null, 1));
  return String(pick).slice(0, 4000);
}

// Claude's terminal tools (terminal_read, terminal_run: terminal-mcp.js) for a session Dwarfwatch runs: an MCP
// server for it alone, with its id, in a config file of its own (passed with --mcp-config; the command line goes
// through a shell, where JSON would need quoting). The terminals are the overlay app's, so on Windows only, unless
// DWARFWATCH_TERMINAL_TOOLS says otherwise (1 or 0). The file's path, or '' for none.
const toolsDir = () => path.join(path.dirname(ROSTER_FILE), 'mcp'); // next to the roster (defined further down)
// At startup, before sessions are resumed: configs left by CLIs that did not exit through us (a crash, a kill).
function clearToolsConfigs() {
  let names = [];
  try { names = fs.readdirSync(toolsDir()); } catch { return; }
  for (const name of names) if (/^[0-9a-f-]{36}\.json$/i.test(name)) fs.rmSync(path.join(toolsDir(), name), { force: true });
}
function terminalToolsConfig(id) {
  const MCP_DIR = toolsDir();
  const want = process.env.DWARFWATCH_TERMINAL_TOOLS;
  if (want === '0' || (process.platform !== 'win32' && want !== '1')) return '';
  const file = path.join(MCP_DIR, id + '.json');
  try {
    fs.mkdirSync(MCP_DIR, { recursive: true });
    writeJson(file, { mcpServers: { dwarfwatch: { type: 'stdio', command: process.execPath, args: [path.join(__dirname, 'terminal-mcp.js')], env: { DWARFWATCH_SESSION: id } } } });
    return file;
  } catch (err) {
    console.warn('could not give the session its terminal tools:', err.message);
    return '';
  }
}

function startDriver({ id, cwd, model, effort, mode, thinking, resume, text, images, worktree, from, at, restore }) {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', // permission prompts and AskUserQuestion come to us as can_use_tool
    // a fork: session `from` copied under the new id, up to the reply `at` when rewound
    ...(from ? ['--resume', from, '--fork-session', '--session-id', id, ...(at ? ['--resume-session-at', at] : [])]
      : [resume ? '--resume' : '--session-id', id])];
  // its own git worktree: the CLI makes <repo>/.claude/worktrees/<name> on a new branch worktree-<name>
  if (worktree && !resume) args.push('--worktree', worktreeName(id));
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (mode) args.push('--permission-mode', mode);
  if (atLeast(cliVersion, SUGGEST_FROM)) args.push('--prompt-suggestions', 'true');
  if (atLeast(cliVersion, STREAM_FROM)) args.push('--include-partial-messages');
  const tools = terminalToolsConfig(id);
  if (tools) args.push('--mcp-config', `"${tools}"`);
  const toolsFile = tools;
  // its own process group outside Windows, so killTree can end the shell and the CLI together
  const proc = spawn(CLAUDE_CMD + ' ' + args.join(' '), { cwd, env: driverEnv(), shell: true, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  const d = { id, cwd, proc, buf: '', busy: false, pending: new Map(), error: '', stderr: '', ended: null, startedAt: Date.now(), next: 0,
    model: '', effort: effort || '', mode: mode || '', thinking: thinking || '', calls: new Map(), // calls: our control requests awaiting an answer
    asked: model || '', // the model as picked (an alias), for resuming it; model is what the CLI reports
    interrupted: false, // a restart of Dwarfwatch cut its last turn off; cleared by the next message
    suggestion: '', // the CLI's guess at your next message; cleared by the next message
    // the text block Claude is writing: { seq, text, uuid, doneAt }; uuid once it is finished, until the
    // transcript has it (see liveOf)
    live: null, liveSeq: 0,
    retry: null, // the API failed and the CLI will try again: { attempt, max, status, cause, until } (see retryOf)
    restore: null, // a rewind's files: what changed since your message, to put back or keep (see filesCheck)
    tasks: new Map(), // its background tasks, by the CLI's task id (see taskMessage)
    mcpFailed: 0, // how many of its MCP servers failed to connect, as its init message or the last mcp_status said
    sent: new Map(), // the messages you sent, by the uuid they went with, till the CLI is done with them (see queueMessage)
    queued: new Map(), // those of them waiting their turn
    userEnded: false,
    activeAt: Date.now(), // the last message to or from the CLI
    watchedAt: 0, // the last time a chat asked about it
    sleeping: false, // its CLI is ending to sleep (see sleepDriver)
    scheduled: false, // Claude scheduled a turn of its own (CronCreate, ScheduleWakeup): never sleeps
    toolsFile }; // its terminal-tools config (see terminalToolsConfig), removed when the CLI exits
  drivers.set(id, d);
  keepDriven(d);
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    d.buf += chunk;
    let i;
    while ((i = d.buf.indexOf('\n')) >= 0) {
      const line = d.buf.slice(0, i);
      d.buf = d.buf.slice(i + 1);
      if (line.trim()) driverLine(d, line);
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { d.stderr = (d.stderr + chunk).slice(-2000); });
  proc.stdin.on('error', () => { /* it exited; the exit handler reports it */ });
  proc.on('error', (err) => { d.error = 'Could not start the Claude CLI: ' + err.message; });
  proc.on('exit', (code) => {
    d.ended = { code, at: Date.now() };
    d.busy = false;
    d.pending.clear();
    d.live = null;
    d.retry = null;
    d.queued.clear();
    d.sent.clear();
    // what was asked of it and not answered (a side question, Context, a sign-in): failed now, not at its timeout
    const open = [...d.calls.values()];
    d.calls.clear();
    for (const call of open) if (call.fail) { try { call.fail('The session ended.'); } catch (err) { console.warn('a request failed badly:', err.message); } }
    if (d.toolsFile) fs.rm(d.toolsFile, { force: true }, () => {}); // written again if it is resumed
    for (const t of d.tasks.values()) if (t.status === 'running' || t.status === 'pending' || t.status === 'paused') { t.status = 'ended'; t.endedAt = Date.now(); }
    if (code && !d.error) d.error = (d.stderr.trim().split('\n').pop() || `The Claude CLI stopped (exit code ${code}).`).slice(0, 300);
    if (code && SHELL_NOT_FOUND.test(d.stderr)) { d.error = CLI_MISSING; cliCheck = null; }
    if (d.sleeping) { if (drivers.get(id) === d) drivers.delete(id); return; } // drivers.json has it, asleep
    setTimeout(() => { if (drivers.get(id) === d) drivers.delete(id); }, DRIVE_GONE_MS).unref();
    // It stopped by itself (a crash, a logout): not resumed next time. Not at once, though: when Dwarfwatch
    // itself is being killed, the CLIs can die a moment before the server does, and those should come back.
    if (!d.userEnded) setTimeout(() => { const now = drivers.get(id); if (!now || now === d) forgetDriven(id); }, DRIVE_CRASH_MS).unref();
  });
  // what can be typed with a /, for the chat's suggestions; asked first, as the Agent SDK does
  controlCall(d, { subtype: 'initialize' }, (r) => { d.commands = commandsOf(r.commands); d.models = Array.isArray(r.models) ? r.models : []; }, true);
  if (d.thinking) controlCall(d, { subtype: 'set_max_thinking_tokens', max_thinking_tokens: thinkingTokens(d.thinking) }, () => {});
  if (restore) filesCheck(d, restore);
  if (text || (images && images.length)) sendToDriver(d, text, images);
  return d;
}

// A rewind can also put the files back as they were before your message, from the copies the CLI keeps
// (file checkpointing, see driverEnv). As soon as the copy starts, the CLI is asked what that would change
// (rewind_files with dry_run); the chat shows it, and the files are only restored when you say so
// (driveFiles). d.restore: { message, state, files, count, insertions, deletions, error }, state being
// checking, ask, restoring, done, cannot (the CLI can't: no copies from then) or failed. Nothing changed
// since: no restore at all.
const RESTORE_FILES_MAX = 30;
function filesCheck(d, message) {
  const r = d.restore = { message, state: 'checking', files: [], count: 0, insertions: 0, deletions: 0, error: '' };
  controlCall(d, { subtype: 'rewind_files', user_message_id: message, dry_run: true }, (out) => {
    if (d.restore !== r) return;
    if (out.canRewind === false) { r.state = 'cannot'; r.error = clip(String(out.error || 'There are no copies of the files from then.'), 300); return; }
    const files = Array.isArray(out.filesChanged) ? out.filesChanged.filter((f) => typeof f === 'string' && f) : [];
    if (!files.length) { d.restore = null; return; }
    Object.assign(r, { state: 'ask', files: files.slice(0, RESTORE_FILES_MAX).map((f) => shownPath(d.cwd, f)), count: files.length,
      insertions: whole(out.insertions), deletions: whole(out.deletions) });
  }, true, (error) => { if (d.restore === r) { r.state = 'cannot'; r.error = clip(error || 'The CLI could not say which files changed.', 300); } });
}

// A file's path as the chat shows it: from the session's folder when it is in it.
function shownPath(cwd, file) {
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : file;
}

// Put the files back (restore: true), or leave them as they are.
function driveFiles(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return 'This session is not running here.';
  const r = d.restore;
  if (body.restore !== true) { if (r && r.state !== 'restoring') d.restore = null; return ''; }
  if (!r || r.state !== 'ask') return 'There are no files to restore.';
  if (d.busy) return 'Claude is working. Restore the files once it is done.';
  r.state = 'restoring';
  controlCall(d, { subtype: 'rewind_files', user_message_id: r.message }, () => { if (d.restore === r) r.state = 'done'; },
    true, (error) => { if (d.restore === r) { r.state = 'failed'; r.error = clip(error || 'The CLI could not restore the files.', 300); } });
  return '';
}

function sendToDriver(d, text, images) {
  if (text) nameSession(d.id, text); // the first message names it; one sent with images only waits for the next
  writeMessage(d, text, images);
}

function driverLine(d, line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m !== 'object') return;
  d.activeAt = Date.now();
  if (m.type === 'control_request' && m.request && m.request.subtype === 'can_use_tool') {
    const r = m.request;
    const questions = r.tool_name === 'AskUserQuestion' ? questionsOf(r.input) : null;
    if (questions) {
      d.pending.set(String(m.request_id), { id: String(m.request_id), kind: 'question', tool: 'AskUserQuestion', questions, input: r.input, at: Date.now() });
      return;
    }
    // the end of planning: the plan (Markdown) to approve, with the mode to carry on in, or to send back
    if (r.tool_name === 'ExitPlanMode' && r.input && typeof r.input.plan === 'string' && r.input.plan.trim()) {
      d.pending.set(String(m.request_id), { id: String(m.request_id), kind: 'plan', tool: 'ExitPlanMode', plan: cut(r.input.plan.trim()), input: r.input, at: Date.now() });
      return;
    }
    d.pending.set(String(m.request_id), {
      id: String(m.request_id),
      tool: String(r.display_name || r.tool_name || 'a tool').replace(/^mcp__(.+?)__/, '$1: '),
      detail: clip(r.description || describe(r.input), 200),
      input: r.input,
      preview: inputPreview(r.input),
      change: changeOf(String(r.tool_name || ''), r.input, d.cwd),
      suggestions: Array.isArray(r.permission_suggestions) ? r.permission_suggestions : [],
      at: Date.now(),
    });
  } else if (m.type === 'control_request' && m.request && m.request.subtype === 'elicitation' && elicitFields(m.request)) {
    // an MCP server asking you for something (elicitation): a form, answered with what you fill in
    const r = m.request;
    d.pending.set(String(m.request_id), { id: String(m.request_id), kind: 'elicit', server: clip(r.mcp_server_name || 'An MCP server', 80),
      message: cut(String(r.message || '')), fields: elicitFields(r), at: Date.now() });
  } else if (m.type === 'control_request') {
    // something this host does not do (the CLI only sends these when asked to, so far)
    writeDriver(d, { type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Not supported by Dwarfwatch' } });
  } else if (m.type === 'control_response' && m.response) {
    // the answer to one of ours: a model or mode change says what it is now
    const r = m.response, call = d.calls.get(r.request_id);
    d.calls.delete(r.request_id);
    if (r.subtype === 'error') {
      if (call && call.fail) call.fail(typeof r.error === 'string' ? r.error : '');
      else if (!(call && call.quiet)) d.error = clip(r.error || 'The CLI refused that.', 300);
    }
    else if (call && call.done) call.done(r.response || {});
  } else if (m.type === 'system' && (m.subtype === 'init' || m.subtype === 'status')) {
    if (m.subtype === 'init' && typeof m.model === 'string') { d.model = m.model; if (!d.asked) sawDefaultModel(m.model); }
    if (m.subtype === 'init' && Array.isArray(m.mcp_servers)) d.mcpFailed = m.mcp_servers.filter((x) => x && x.status === 'failed').length;
    // where it really runs: a session started in its own worktree reports the worktree's folder, which its
    // transcript is filed under and a resume must start in
    if (m.subtype === 'init' && typeof m.cwd === 'string' && m.cwd !== d.cwd && path.isAbsolute(m.cwd) && isDir(m.cwd)) { d.cwd = m.cwd; keepDriven(d); }
    if (typeof m.permissionMode === 'string') d.mode = modeName(m.permissionMode);
  } else if (m.type === 'system' && m.subtype === 'api_retry') {
    d.retry = retryOf(m);
  } else if (m.type === 'command_lifecycle' && typeof m.command_uuid === 'string') {
    queueMessage(d, m);
  } else if (m.type === 'system' && TASK_MESSAGES.has(m.subtype)) {
    taskMessage(d, m);
  } else if (m.type === 'stream_event' && m.event && !m.parent_tool_use_id) { // a subagent's are not shown
    const e = m.event;
    if (e.type === 'message_start') d.retry = null; // the API answers again
    if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'text') {
      d.live = { seq: ++d.liveSeq, text: '', uuid: '', doneAt: 0 };
    } else if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && typeof e.delta.text === 'string'
      && d.live && !d.live.uuid && d.live.text.length < LIVE_TEXT_MAX) {
      d.live.text += e.delta.text;
    }
  } else if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) {
    d.retry = null; // a reply came, so the API answers again (also without --include-partial-messages)
    if (m.message.content.some((b) => b && b.type === 'tool_use' && SCHEDULING_TOOLS.has(b.name)
      && !(b.name === 'ScheduleWakeup' && b.input && b.input.stop === true))) d.scheduled = true;
    if (m.parent_tool_use_id) return;
    // a turn the CLI started by itself (a background task finished and Claude is told): working, till its result
    if (!d.busy && !d.ended) d.busy = true;
    // the block just written, finished: shown live until the transcript, which files it under this uuid, has it
    if (d.live && !d.live.uuid && typeof m.uuid === 'string' && m.message.content.some((b) => b && b.type === 'text')) {
      d.live.uuid = m.uuid;
      d.live.doneAt = Date.now();
    }
  } else if (m.type === 'rate_limit_event') {
    takeLiveReading(m.rate_limit_info);
  } else if (m.type === 'result') {
    d.busy = false;
    d.pending.clear();
    d.retry = null; // done: a turn that gave up says why in its result (d.error below)
    if (d.live && !d.live.uuid) d.live = null; // stopped halfway: that text is not kept anywhere
    keepDriven(d);
    // a failed turn (not logged in, an API error) says why in its result; a stopped one needs no message
    d.error = m.is_error && m.subtype !== 'error_during_execution' && typeof m.result === 'string' ? clip(m.result, 300) : '';
    if (NOT_LOGGED_IN.test(d.error)) { d.error = CLI_LOGGED_OUT; cliCheck = null; }
  } else if (m.type === 'prompt_suggestion' && typeof m.suggestion === 'string' && !d.busy) {
    // a second or so after the turn's result; one that comes after you have sent something is too late
    d.suggestion = clip(m.suggestion, 500);
  }
}

// Background tasks: a shell command or a subagent Claude runs in the background, a Monitor. The CLI reports
// them as system messages: background_tasks_changed, the whole set of live background tasks whenever it
// changes (the one to trust for what is running), and per task task_started, task_progress (a subagent's
// tokens, tool calls and latest tool), task_updated (a patch: status, end_time, error, is_backgrounded) and
// task_notification (it ended: completed, failed or stopped, with a summary). When one ends, the CLI starts
// a turn by itself to tell Claude. Housekeeping tasks (ambient) are left out, and so are tasks that never
// ran in the background (a subagent Claude waits for). Kept per session: those running, and the latest
// TASKS_KEEP that ended, until the CLI exits.
const TASK_MESSAGES = new Set(['background_tasks_changed', 'task_started', 'task_progress', 'task_updated', 'task_notification']);
const TASKS_KEEP = 10;
const TASK_STATUS = { pending: 'pending', running: 'running', paused: 'paused', completed: 'completed', failed: 'failed', killed: 'stopped', stopped: 'stopped' };
function taskMessage(d, m) {
  const now = Date.now();
  const str = (v, max) => (typeof v === 'string' ? clip(v, max) : '');
  const entry = (id) => {
    let t = d.tasks.get(id);
    if (!t) {
      t = { id, type: '', description: '', agent: '', toolUse: '', status: 'running', background: false, startedAt: now, endedAt: 0,
        summary: '', lastTool: '', toolUses: 0, tokens: 0, error: '' };
      d.tasks.set(id, t);
    }
    return t;
  };
  const id = str(m.task_id, 80);
  if (m.subtype === 'background_tasks_changed') {
    if (!Array.isArray(m.tasks)) return;
    const live = new Set();
    for (const x of m.tasks) {
      if (!x || typeof x.task_id !== 'string' || !x.task_id || x.ambient) continue;
      const t = entry(clip(x.task_id, 80));
      live.add(t.id);
      t.background = true;
      if (t.status !== 'paused' && t.status !== 'pending') t.status = 'running';
      if (x.task_type) t.type = str(x.task_type, 40);
      if (x.description) t.description = str(x.description, 300);
      if (x.subagent_type) t.agent = str(x.subagent_type, 80);
    }
    // gone from the set: it ended (its task_notification says how, if that comes after)
    for (const t of d.tasks.values()) {
      if (t.background && !live.has(t.id) && (t.status === 'running' || t.status === 'pending' || t.status === 'paused')) { t.status = 'ended'; t.endedAt = t.endedAt || now; }
    }
  } else if (!id) {
    return;
  } else if (m.subtype === 'task_started') {
    if (m.ambient) return;
    const t = entry(id);
    if (m.task_type) t.type = str(m.task_type, 40);
    if (m.description) t.description = str(m.description, 300);
    if (m.subagent_type) t.agent = str(m.subagent_type, 80);
    if (m.is_backgrounded === true) t.background = true;
    if (m.tool_use_id) t.toolUse = str(m.tool_use_id, 120);
  } else {
    const t = d.tasks.get(id);
    if (!t) return;
    if (m.subtype === 'task_progress') {
      const u = m.usage && typeof m.usage === 'object' ? m.usage : {};
      t.tokens = whole(u.total_tokens) || t.tokens;
      t.toolUses = whole(u.tool_uses) || t.toolUses;
      if (m.last_tool_name) t.lastTool = str(m.last_tool_name, 80);
      if (m.summary) t.summary = str(m.summary, 500);
      if (m.description) t.description = str(m.description, 300);
    } else if (m.subtype === 'task_updated') {
      const patch = m.patch && typeof m.patch === 'object' ? m.patch : {};
      if (TASK_STATUS[patch.status]) t.status = TASK_STATUS[patch.status];
      if (patch.is_backgrounded === true) t.background = true;
      if (patch.description) t.description = str(patch.description, 300);
      if (patch.error) t.error = str(patch.error, 300);
      if (Number.isFinite(patch.end_time) && patch.end_time > 0) t.endedAt = patch.end_time;
    } else if (m.subtype === 'task_notification') {
      t.status = TASK_STATUS[m.status] || 'ended';
      t.endedAt = t.endedAt || now;
      if (m.summary) t.summary = str(m.summary, 500);
    }
  }
  // what is not shown goes: tasks that ended without ever running in the background, and the oldest ended ones
  const ended = [];
  for (const t of d.tasks.values()) {
    if (!['running', 'pending', 'paused'].includes(t.status)) { if (t.background) ended.push(t); else d.tasks.delete(t.id); }
  }
  ended.sort((a, b) => b.endedAt - a.endedAt).slice(TASKS_KEEP).forEach((t) => d.tasks.delete(t.id));
}

// The tasks the chat shows: running first, then the latest to end. output: whether its output can be read
// (a shell command or a Monitor; get_task_output reads no other kind).
const taskHasOutput = (type) => type === 'local_bash' || /^monitor/.test(type);
function tasksOf(d) {
  const running = (t) => ['running', 'pending', 'paused'].includes(t.status);
  return [...d.tasks.values()].filter((t) => t.background)
    .sort((a, b) => (running(b) - running(a)) || (running(a) ? a.startedAt - b.startedAt : b.endedAt - a.endedAt))
    .map((t) => ({ id: t.id, type: t.type, description: t.description, agent: t.agent, status: t.status, startedAt: t.startedAt,
      endedAt: t.endedAt, summary: t.summary, lastTool: t.lastTool, toolUses: t.toolUses, tokens: t.tokens, error: t.error,
      output: taskHasOutput(t.type) }));
}

// What runs in the foreground while Claude waits for it: a shell command or subagent the CLI reports (after a
// few seconds) as a task not in the background. Move to background sends it there.
function foregroundOf(d) {
  if (!d.busy || d.ended) return [];
  return [...d.tasks.values()].filter((t) => !t.background && ['running', 'pending', 'paused'].includes(t.status))
    .map((t) => ({ id: t.id, type: t.type, description: t.description, agent: t.agent }));
}

// Move to background: { type: 'background_tasks' }, the terminal's Ctrl+B, sends what Claude waits on to the
// background (all of it; with tool_use_id only that one, which answers backgrounded: false if it was not
// found). Each such tool call returns at once and the turn goes on; the task goes on running in the background
// and its end is reported as for any background task.
async function driveBackground(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return { error: 'This session is not running here.' };
  const request = { subtype: 'background_tasks' };
  if (body.task) {
    const t = d.tasks.get(String(body.task));
    if (!t || t.background || !['running', 'pending', 'paused'].includes(t.status) || !t.toolUse) return { error: 'That is no longer running in the foreground.' };
    request.tool_use_id = t.toolUse;
  } else if (!foregroundOf(d).length) return { error: 'Nothing is running in the foreground.' };
  const out = await cliAsk(d, request, MCP_MS);
  if (out.error) return { error: out.error };
  if (out.response && out.response.backgrounded === false) return { error: 'That is no longer running in the foreground.' };
  return {};
}

// Stop one (stop_task); the CLI then reports it stopped.
function driveTask(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return 'This session is not running here.';
  const t = d.tasks.get(String(body.task || ''));
  if (!t || !t.background) return 'There is no such task.';
  if (!['running', 'pending', 'paused'].includes(t.status)) return 'That task has already ended.';
  controlCall(d, { subtype: 'stop_task', task_id: t.id }, () => {}, false);
  return '';
}

// The end of a shell or Monitor task's output (get_task_output: at most its last 8 KB), as plain text: the
// terminal's escape sequences go, and a line written over with \r keeps what was written last.
const TASK_OUTPUT_MS = 5000;
function taskOutput(d, taskId) {
  return new Promise((resolve) => {
    const t = d.tasks.get(taskId);
    if (!t || !t.background || !taskHasOutput(t.type)) { resolve(null); return; }
    const timer = setTimeout(() => { d.calls.delete(rid); resolve({ error: 'The CLI did not answer.' }); }, TASK_OUTPUT_MS);
    const rid = controlCall(d, { subtype: 'get_task_output', task_id: t.id }, (r) => {
      clearTimeout(timer);
      resolve({ output: plainOutput(typeof r.output === 'string' ? r.output : ''), total: whole(r.total_bytes), truncated: r.truncated === true });
    }, true, (error) => { clearTimeout(timer); resolve({ error: clip(error || 'The CLI could not read it.', 300) }); });
  });
}
function plainOutput(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '')
    .split('\n').map((line) => { const parts = line.replace(/\r$/, '').split('\r'); return parts[parts.length - 1]; }).join('\n');
}

// The whole session's changes: the CLI's get_workspace_diff, the git diff the Claude app's diff view shows.
// The CLI picks what to compare with: on a branch with commits beyond the default branch (or the base branch
// the session names), the point where it left it, so committed and uncommitted changes show together;
// otherwise the last commit. It answers { diff: null } outside a git repository or during a merge or rebase,
// else { diff: { stats, perFileStats: [{ path, added, removed, isBinary, isUntracked, status?, previousPath?,
// newPath? }], hunks: [{ path, hunks: [{ oldStart, oldLines, newStart, newLines, lines }] }], skippedLarge,
// restricted, source: { kind: 'working-tree' } or { kind: 'branch', baseBranch, baseRef } } }, with at most
// 50 files and 1 MB a file. Kept here: what the chat draws, at most DIFF_LINES_MAX lines a file.
const DIFF_MS = 20000, DIFF_LINES_MAX = 3000, DIFF_FILE_STATUS = ['added', 'modified', 'removed', 'renamed', 'copied'];
function sessionDiff(d) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { d.calls.delete(rid); resolve({ error: 'The CLI did not answer in time.' }); }, DIFF_MS);
    const rid = controlCall(d, { subtype: 'get_workspace_diff' }, (r) => { clearTimeout(timer); resolve(diffOf(r)); },
      true, (error) => { clearTimeout(timer); resolve({ error: clip(error || 'The CLI could not make the diff.', 300) }); });
  });
}
function diffOf(r) {
  const d = r && r.diff && typeof r.diff === 'object' ? r.diff : null;
  if (!d) return { diff: null };
  const list = (v) => (Array.isArray(v) ? v : []);
  const names = (v) => new Set(list(v).filter((x) => typeof x === 'string'));
  const text = (v, max) => (typeof v === 'string' ? clip(v, max) : '');
  const hunks = new Map();
  for (const f of list(d.hunks)) {
    if (!f || typeof f.path !== 'string' || !Array.isArray(f.hunks)) continue;
    let left = DIFF_LINES_MAX, cut = false;
    const out = [];
    for (const h of f.hunks) {
      if (!h || !Array.isArray(h.lines) || left <= 0) { cut = cut || left <= 0; continue; }
      const lines = h.lines.filter((l) => typeof l === 'string').slice(0, left).map((l) => l.slice(0, 2000)); // (not clip, which would trim the space a context line starts with)
      if (lines.length < h.lines.length) cut = true;
      left -= lines.length;
      const num = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
      out.push({ oldStart: num(h.oldStart), oldLines: num(h.oldLines), newStart: num(h.newStart), newLines: num(h.newLines), lines });
    }
    hunks.set(f.path, { hunks: out, cut });
  }
  const large = names(d.skippedLarge), restricted = names(d.restricted);
  const files = list(d.perFileStats).filter((f) => f && typeof f.path === 'string' && f.path).map((f) => {
    const h = hunks.get(f.path);
    return {
      path: text(f.newPath, 500) || text(f.path, 500), // newPath: the plain name, where git's differs
      previous: text(f.previousPath, 500),
      status: DIFF_FILE_STATUS.includes(f.status) ? f.status : 'modified',
      added: whole(f.added), removed: whole(f.removed), binary: f.isBinary === true, untracked: f.isUntracked === true,
      why: large.has(f.path) ? 'large' : restricted.has(f.path) ? 'restricted' : '',
      ...(h ? { hunks: h.hunks, cut: h.cut } : {}),
    };
  });
  const st = d.stats && typeof d.stats === 'object' ? d.stats : {};
  const src = d.source && typeof d.source === 'object' ? d.source : {};
  return { diff: {
    files, count: Math.max(whole(st.filesCount), files.length), added: whole(st.linesAdded), removed: whole(st.linesRemoved),
    base: src.kind === 'branch' ? { branch: text(src.baseBranch, 200), ref: text(src.baseRef, 64) } : null,
  } };
}

// Messages sent while Claude works wait in the CLI's queue. Each goes with a uuid, and the CLI reports what
// becomes of it: { type: 'command_lifecycle', command_uuid, state }, state being queued, started, completed,
// cancelled, discarded or refused. A message shows as waiting from queued till it leaves the queue; one sent
// while nothing runs is queued and started at once. cancel_async_message { message_uuid } takes one out of
// the queue ({ cancelled: true }), but not once it has started ({ cancelled: false }). A CLI that doesn't
// report these shows nothing waiting.
const QUEUE_KEEP = 50;
function queueMessage(d, m) {
  const id = m.command_uuid, sent = d.sent.get(id);
  if (m.state === 'queued') { if (sent) d.queued.set(id, sent); return; }
  d.queued.delete(id);
  // working on it: also after Send now, whose stopped turn has already sent its result
  if (m.state === 'started') { if (sent && !d.ended) d.busy = true; return; }
  d.sent.delete(id);
  if ((m.state === 'discarded' || m.state === 'refused') && sent) {
    d.error = `Claude Code dropped a message you sent: "${clip(sent.text || 'images', 80)}"`;
  }
}
// Take a waiting message back: { id, message }; answers with its text, to put back in the box if you like.
async function driveUnqueue(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return { error: 'This session is not running here.' };
  const id = String(body.message || ''), q = d.queued.get(id);
  if (!q) return { error: 'That message is no longer waiting: Claude has started on it.' };
  const out = await cliAsk(d, { subtype: 'cancel_async_message', message_uuid: id }, MCP_MS);
  if (out.error) return { error: out.error };
  if (!out.response || out.response.cancelled !== true) return { error: 'Claude has already started on it.' };
  d.queued.delete(id);
  d.sent.delete(id);
  return { text: q.text, images: q.images };
}

// A side question (/btw): { type: 'side_question', question, history: [{ question, response }] } asks Claude
// about the conversation without adding to it, also while it works; the CLI answers { response }. history:
// the side questions asked before it, for one that follows on.
const SIDE_MS = 3 * 60 * 1000, SIDE_KEEP = 20, SIDE_MAX = 20000;
async function driveSide(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return { error: 'This session is not running here.' };
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) return { error: 'Ask something.' };
  if (question.length > SIDE_MAX) return { error: 'That question is too long.' };
  const history = (Array.isArray(body.history) ? body.history : []).slice(-SIDE_KEEP)
    .filter((h) => h && typeof h.question === 'string' && typeof h.response === 'string')
    .map((h) => ({ question: h.question.slice(0, SIDE_MAX), response: h.response.slice(0, 5 * SIDE_MAX) }));
  const out = await cliAsk(d, { subtype: 'side_question', question, ...(history.length ? { history } : {}) }, SIDE_MS);
  if (out.error) return { error: out.error };
  const answer = out.response && typeof out.response.response === 'string' ? out.response.response : '';
  return answer ? { answer: answer.slice(0, 5 * SIDE_MAX) } : { error: 'Claude gave no answer.' };
}

// Sign in to an MCP server that needs it: { type: 'mcp_authenticate', serverName } answers as soon as it has
// the sign-in page: { authUrl, requiresUserAction, callbackExpected, callbackPort } (or requiresUserAction
// false: nothing to do). The CLI waits on localhost:callbackPort for the browser to come back, then connects
// the server by itself; for a claude.ai connector authUrl is its page on claude.ai (callbackExpected false).
// Only an http(s) address goes to the page, which opens it.
async function driveMcpAuth(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return { error: 'This session is not running here.' };
  const name = typeof body.server === 'string' ? body.server : '';
  if (!name || name.length > 200) return { error: 'Which server?' };
  const out = await cliAsk(d, { subtype: 'mcp_authenticate', serverName: name }, MCP_MS);
  if (out.error) return { error: out.error };
  const r = out.response || {};
  if (r.requiresUserAction === false) return { url: '' };
  let url = '';
  try { const u = new URL(String(r.authUrl || '')); if (u.protocol === 'https:' || u.protocol === 'http:') url = u.href; } catch {}
  return url ? { url, back: r.callbackExpected !== false } : { error: 'Claude Code gave no sign-in page.' };
}

// The session's permission rules and extra folders, as /permissions lists them: { type: 'list_permission_rules' }
// answers { state: { rules: [{ behavior, source, rule, description: { prefix, emphasis, suffix } }],
// workspaceDirectories, originalCwd, managedOnly } }. The rule is kept as written; the page shows it as text.
const RULES_MAX = 500;
const RULE_SOURCES = ['userSettings', 'projectSettings', 'localSettings', 'flagSettings', 'policySettings', 'cliArg', 'command', 'session',
  'mcpMount', 'toolsNarrowing', 'mcpServerPolicy', 'hostCredential'];
function rulesOf(state) {
  const s = state && typeof state === 'object' ? state : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const rules = (Array.isArray(s.rules) ? s.rules : []).filter((r) => r && ['allow', 'deny', 'ask'].includes(r.behavior) && typeof r.rule === 'string')
    .slice(0, RULES_MAX).map((r) => {
      const dsc = r.description && typeof r.description === 'object' ? r.description : null;
      return { behavior: r.behavior, source: RULE_SOURCES.includes(r.source) ? r.source : 'other', rule: str(r.rule, 1000),
        description: dsc && typeof dsc.prefix === 'string' ? { prefix: str(dsc.prefix, 300), emphasis: str(dsc.emphasis, 1000), suffix: str(dsc.suffix, 300) } : null };
    });
  const dirs = (Array.isArray(s.workspaceDirectories) ? s.workspaceDirectories : []).slice(0, 100)
    .map((x) => (typeof x === 'string' ? x : x && typeof x.path === 'string' ? x.path : '')).filter(Boolean).map((x) => x.slice(0, 1000));
  return { rules, folders: dirs, cwd: str(s.originalCwd, 1000), managedOnly: s.managedOnly === true };
}
async function permissionRules(d) {
  const out = await cliAsk(d, { subtype: 'list_permission_rules' }, MCP_MS);
  return out.error ? { error: out.error } : rulesOf(out.response && out.response.state);
}

// What fills the context window, as /context shows it: { type: 'get_context_usage' } answers { categories:
// [{ id, name, tokens, kind: used|deferred|buffer|free }], totalTokens, maxTokens, percentage,
// autoCompactThreshold, isAutoCompactEnabled, model, memoryFiles, mcpTools: [{ name, serverName, tokens,
// isLoaded }], agents, skills: { skillFrontmatter: [{ name, tokens }] }, messageBreakdown }. Passed on cut down:
// numbers, names and paths, no contents.
const CTX_KINDS = ['used', 'deferred', 'buffer', 'free'];
function contextOf(r) {
  const s = r && typeof r === 'object' ? r : {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const top = (items, n) => items.sort((a, b) => b.tokens - a.tokens).slice(0, n);
  const servers = new Map();
  for (const t of list(s.mcpTools)) {
    const name = str(t.serverName, 200) || 'other';
    const e = servers.get(name) || { name, tools: 0, loaded: 0, tokens: 0, loadedTokens: 0 };
    e.tools++;
    e.tokens += whole(t.tokens);
    if (t.isLoaded !== false) { e.loaded++; e.loadedTokens += whole(t.tokens); }
    servers.set(name, e);
  }
  const mb = s.messageBreakdown && typeof s.messageBreakdown === 'object' ? s.messageBreakdown : {};
  const skills = s.skills && typeof s.skills === 'object' ? s.skills : {};
  return {
    model: str(s.model, 200),
    total: whole(s.totalTokens), max: whole(s.maxTokens), percent: whole(s.percentage),
    autoCompact: s.isAutoCompactEnabled === true ? whole(s.autoCompactThreshold) : 0,
    categories: list(s.categories).slice(0, 40).map((c) => ({ name: str(c.name, 100), tokens: whole(c.tokens), kind: CTX_KINDS.includes(c.kind) ? c.kind : 'used' })),
    memory: top(list(s.memoryFiles).map((f) => ({ path: str(f.path, 1000), tokens: whole(f.tokens) })).filter((f) => f.path), 30),
    mcp: top([...servers.values()], 50),
    agents: top(list(s.agents).map((a) => ({ name: str(a.agentType || a.name, 200), tokens: whole(a.tokens) })).filter((a) => a.name), 30),
    skills: top(list(skills.skillFrontmatter).map((k) => ({ name: str(k.name, 200), tokens: whole(k.tokens) })).filter((k) => k.name), 30),
    skillCount: whole(skills.includedSkills),
    messages: { toolCalls: whole(mb.toolCallTokens), toolResults: whole(mb.toolResultTokens), attachments: whole(mb.attachmentTokens),
      assistant: whole(mb.assistantMessageTokens), user: whole(mb.userMessageTokens) },
  };
}
const CONTEXT_MS = 60000;
async function contextUsage(d) {
  const out = await cliAsk(d, { subtype: 'get_context_usage' }, CONTEXT_MS);
  return out.error ? { error: out.error } : contextOf(out.response);
}

// Send now: a waiting message goes to Claude at once instead of after the turn, as the terminal's send-now
// key does: { type: 'interrupt', send_now: true, message_uuid }. The CLI answers send_now: 'stopped' (it
// stopped the turn, and the message runs next), 'delivering' (it moved what the turn waits on to the
// background, and the turn takes the message in) or 'nothing_waiting' (Claude has already taken it). Nothing
// queued is cancelled. A CLI without it (no interrupt_send_now_v1 in its init capabilities) stops the turn as
// a plain interrupt does, and the message, still queued, runs next all the same.
async function driveSendNow(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return { error: 'This session is not running here.' };
  const id = String(body.message || '');
  if (!d.queued.has(id)) return { error: 'That message is no longer waiting: Claude has started on it.' };
  const out = await cliAsk(d, { subtype: 'interrupt', send_now: true, message_uuid: id }, MCP_MS);
  if (out.error) return { error: out.error };
  const how = out.response && typeof out.response.send_now === 'string' ? out.response.send_now : 'stopped';
  if (how === 'nothing_waiting') return { error: 'Claude has already taken it in.' };
  return { how: how === 'delivering' ? 'delivering' : 'stopped' };
}

// One of our control requests, as a promise: { response } or { error } (a refusal, or no answer in ms).
function cliAsk(d, request, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { d.calls.delete(rid); resolve({ error: 'The CLI did not answer in time.' }); }, ms);
    const rid = controlCall(d, request, (response) => { clearTimeout(timer); resolve({ response }); },
      true, (error) => { clearTimeout(timer); resolve({ error: clip(error || 'The CLI refused that.', 300) }); });
  });
}

// MCP servers of a session Dwarfwatch runs: the CLI's mcp_status lists them as { mcpServers: [{ name,
// status: connected | failed | needs-auth | pending | disabled, error?, scope, serverInfo: { name, version },
// config, tools, ... }] }. Only what the chat shows is passed on, never config, which can hold a server's URL,
// headers and tokens. mcp_toggle turns one off or on, which the CLI saves for the folder (disabledMcpServers
// in ~/.claude.json, as /mcp does), and mcp_reconnect connects it again. Dwarfwatch's own server (the
// terminal tools, see terminalToolsConfig) is marked own.
const MCP_MS = 15000, MCP_STATUS = ['connected', 'failed', 'needs-auth', 'pending', 'disabled'];
function mcpServersOf(r) {
  const text = (v, max) => (typeof v === 'string' ? clip(v, max) : '');
  return (r && Array.isArray(r.mcpServers) ? r.mcpServers : []).filter((x) => x && typeof x.name === 'string' && x.name).map((x) => {
    const info = x.serverInfo && typeof x.serverInfo === 'object' ? x.serverInfo : {};
    return {
      name: clip(x.name, 200), status: MCP_STATUS.includes(x.status) ? x.status : 'failed', error: text(x.error, 300),
      scope: text(x.scope, 40), type: x.config && typeof x.config === 'object' ? text(x.config.type, 40) : '',
      tools: Array.isArray(x.tools) ? x.tools.length : 0, version: text(info.version, 40),
      own: x.name === 'dwarfwatch' && x.scope === 'dynamic',
    };
  });
}
async function mcpStatus(d) {
  const out = await cliAsk(d, { subtype: 'mcp_status' }, MCP_MS);
  if (out.error) return { error: out.error };
  const servers = mcpServersOf(out.response);
  d.mcpFailed = servers.filter((x) => x.status === 'failed').length;
  return { servers };
}
// { id, server, op: enable | disable | reconnect }; answered once the CLI has done it (or refused)
async function driveMcp(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return 'This session is not running here.';
  const name = typeof body.server === 'string' ? body.server : '';
  if (!name || name.length > 200) return 'Which server?';
  const request = body.op === 'reconnect' ? { subtype: 'mcp_reconnect', serverName: name }
    : body.op === 'enable' || body.op === 'disable' ? { subtype: 'mcp_toggle', serverName: name, enabled: body.op === 'enable' } : null;
  if (!request) return 'Unknown change.';
  return (await cliAsk(d, request, MCP_MS)).error || '';
}

// The CLI's api_retry, sent when an API request failed and will be tried again: { attempt, max_retries,
// retry_delay_ms, error_status (null without an HTTP answer, such as no connection), error: one of
// API_ERRORS }. Kept as { attempt, max, status, cause, until } for the chat's status line; the turn's result
// says why if it gives up.
const API_ERRORS = ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'billing_error',
  'rate_limit', 'overloaded', 'invalid_request', 'model_not_found', 'server_error', 'unknown', 'max_output_tokens', 'cloud_credential_error'];
const whole = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
function retryOf(m) {
  return {
    attempt: whole(m.attempt),
    max: whole(m.max_retries),
    status: Number.isInteger(m.error_status) ? m.error_status : null,
    cause: API_ERRORS.includes(m.error) ? m.error : 'unknown',
    until: Date.now() + Math.min(whole(m.retry_delay_ms), 60 * 60 * 1000),
  };
}

// An MCP server's question (elicitation), as the CLI hands it over: { mcp_server_name, message, mode: 'form',
// requested_schema: { properties: { <key>: { type, title?, description?, enum?, enumNames?, oneOf?, default?,
// minimum?, maximum? } }, required }, property_order }. Its fields, in order, as the page shows them:
// [{ key, type: 'string' | 'number' | 'integer' | 'boolean', title, description, options?: [{ value, label }],
// required, default? }], or null for anything else (another mode, no form): that is refused as before.
const ELICIT_FIELDS_MAX = 30;
function elicitFields(r) {
  if (r.mode && r.mode !== 'form') return null;
  const schema = r.requested_schema;
  if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') return null;
  const props = schema.properties, required = Array.isArray(schema.required) ? schema.required : [];
  const order = Array.isArray(r.property_order) ? r.property_order.filter((k) => Object.hasOwn(props, k)) : [];
  const keys = [...order, ...Object.keys(props).filter((k) => !order.includes(k))].slice(0, ELICIT_FIELDS_MAX);
  const fields = [];
  for (const key of keys) {
    const p = props[key];
    if (!p || typeof p !== 'object' || !['string', 'number', 'integer', 'boolean'].includes(p.type)) return null;
    const f = { key, type: p.type, title: clip(p.title || key, 120), description: clip(p.description || '', 300), required: required.includes(key) };
    if (Array.isArray(p.enum)) f.options = p.enum.map((v, i) => ({ value: v, label: clip(String((Array.isArray(p.enumNames) && p.enumNames[i]) || v), 120) }));
    else if (Array.isArray(p.oneOf)) f.options = p.oneOf.filter((o) => o && Object.hasOwn(o, 'const')).map((o) => ({ value: o.const, label: clip(String(o.title || o.const), 120) }));
    if (p.default !== undefined) f.default = p.default;
    if (Number.isFinite(p.minimum)) f.min = p.minimum;
    if (Number.isFinite(p.maximum)) f.max = p.maximum;
    fields.push(f);
  }
  return fields;
}

// What you filled in, checked against the fields: { content } or { error }. Empty optional fields are left out.
function elicitContent(fields, given) {
  const content = {};
  const values = given && typeof given === 'object' ? given : {};
  for (const f of fields) {
    let v = values[f.key];
    if (v === undefined || v === null || v === '') {
      if (f.required) return { error: `Fill in ${f.title}.` };
      continue;
    }
    if (f.type === 'boolean') v = v === true || v === 'true';
    else if (f.type === 'number' || f.type === 'integer') {
      v = Number(v);
      if (!Number.isFinite(v) || (f.type === 'integer' && !Number.isInteger(v))) return { error: `${f.title} must be a${f.type === 'integer' ? ' whole' : ''} number.` };
      if ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) return { error: `${f.title} is out of range.` };
    } else {
      v = String(v);
      if (v.length > DRIVE_ANSWER_MAX) return { error: `${f.title} is too long.` };
    }
    if (f.options && !f.options.some((o) => o.value === v)) return { error: `Pick one of the options for ${f.title}.` };
    content[f.key] = v;
  }
  return { content };
}

const writeDriver = (d, obj) => { if (!d.ended) d.proc.stdin.write(JSON.stringify(obj) + '\n'); };

// With images, the content is blocks as the Claude app writes them: the images, then the text.
function writeMessage(d, text, images) {
  const content = images && images.length
    ? [...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.type, data: im.data } })), ...(text ? [{ type: 'text', text }] : [])]
    : text;
  // with a uuid, so the CLI reports where it is in its queue (command_lifecycle) and it can be taken back
  const uuid = require('crypto').randomUUID();
  d.sent.set(uuid, { text: text || '', images: images ? images.length : 0, at: Date.now() });
  if (d.sent.size > QUEUE_KEEP) d.sent.delete(d.sent.keys().next().value);
  writeDriver(d, { type: 'user', uuid, message: { role: 'user', content } });
  d.busy = true;
  d.error = '';
  d.interrupted = false;
  d.suggestion = '';
  if (d.restore && d.restore.state !== 'restoring') d.restore = null; // sent without restoring: kept as they are
  d.retry = null;
  d.activeAt = Date.now();
  keepDriven(d);
}

// The images of a message, from the page as [{ type, data }] (data base64); null when one is not right.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
function cleanImages(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > DRIVE_IMAGES_MAX) return null;
  let total = 0;
  const out = [];
  for (const im of list) {
    if (!im || !DRIVE_IMAGE_TYPES.includes(im.type) || typeof im.data !== 'string' || !im.data || !BASE64.test(im.data)) return null;
    const bytes = Math.floor(im.data.length * 3 / 4);
    if (bytes > DRIVE_IMAGE_BYTES) return null;
    total += bytes;
    out.push({ type: im.type, data: im.data });
  }
  return total > DRIVE_IMAGES_BYTES ? null : out;
}
const BAD_IMAGES = `Images must be PNG, JPEG, GIF or WebP: at most ${DRIVE_IMAGES_MAX}, 5 MB each and 20 MB together.`;

// What the panel can ask for. Each returns an error message, or '' when done.
function driveSend(body) {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const images = cleanImages(body.images);
  if (!images) return BAD_IMAGES;
  if ((!text && !images.length) || text.length > DRIVE_TEXT_MAX) return 'Type a message.';
  const d = drivers.get(body.id);
  if (d && d.sleeping && !d.ended) return 'This session is going to sleep. Send it again in a moment.';
  if (d && !d.ended) { sendToDriver(d, text, images); return ''; }
  if (asleep(body.id)) return wake(body.id, { text, images });
  if (liveSessions.has(body.id)) return 'This session is open in the Claude app or a terminal. Reply there.';
  return 'This session is not running. Continue it from New session.';
}

// A choice from a list, or '' when none was given; null when the value is not on the list.
const pickFrom = (list, v) => (v === undefined || v === null || v === '' ? '' : typeof v === 'string' && list.includes(v) ? v : null);

// Model, effort and permission mode of a running session, like the bar under the Claude app's message box.
// Model and mode change through the CLI's own requests; effort has none, so it goes in as the /effort
// command, which the CLI runs as a turn of its own (it shows in the chat).
// One of our control requests to the CLI; done(response) gets its answer. A refusal shows as the session's
// error, unless quiet (something nice to have, such as the command list).
// fail(error), when given, takes a refusal instead.
// Returns the request's id; when the CLI exits, those still open get fail('The session ended.').
function controlCall(d, request, done, quiet = false, fail = null) {
  const rid = 'dw-' + ++d.next;
  d.calls.set(rid, { done, quiet, fail });
  writeDriver(d, { type: 'control_request', request_id: rid, request });
  return rid;
}

// The commands you can type with a / (skills too), from the CLI's answer to initialize: [{ name,
// description, hint, aliases? }], descriptions clipped. Its terminal-only commands are not in it.
const COMMANDS_MAX = 300;
function commandsOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((c) => c && typeof c.name === 'string' && /^[\w:.-]{1,80}$/.test(c.name)).slice(0, COMMANDS_MAX).map((c) => ({
    name: c.name,
    description: typeof c.description === 'string' ? clip(c.description, 240) : '',
    hint: typeof c.argumentHint === 'string' ? clip(c.argumentHint, 120) : '',
    ...(Array.isArray(c.aliases) && c.aliases.length ? { aliases: c.aliases.filter((a) => typeof a === 'string').slice(0, 5) } : {}),
  }));
}

// The files of a session's folder, for the chat's @ suggestions: relative paths with forward slashes. In a
// git repository git's own list (tracked and untracked, without what .gitignore leaves out); elsewhere a
// walk that skips dependency and build folders. At most FILES_MAX, kept FILES_TTL_MS per folder.
const FILES_MAX = 20000, FILES_TTL_MS = 15 * 1000;
const FILES_SKIP = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'build', '.vs', '.idea', '__pycache__', '.venv', 'venv', 'target']);
const fileLists = new Map(); // folder -> { at, files }
function filesOf(cwd) {
  const hit = fileLists.get(cwd);
  if (hit && Date.now() - hit.at < FILES_TTL_MS) return hit.files;
  let files = null;
  try {
    const out = require('child_process').execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
    files = [...new Set(out.split('\0').filter(Boolean))].slice(0, FILES_MAX);
  } catch { /* not a repository (or no git): walk it */ }
  if (!files) {
    files = [];
    const walk = (dir, rel, depth) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (files.length >= FILES_MAX) return;
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!FILES_SKIP.has(e.name) && depth < 12) walk(path.join(dir, e.name), r, depth + 1); }
        else if (e.isFile()) files.push(r);
      }
    };
    walk(cwd, '', 0);
  }
  fileLists.set(cwd, { at: Date.now(), files });
  if (fileLists.size > 20) fileLists.delete(fileLists.keys().next().value);
  return files;
}

// The files to suggest for what was typed after an @: those whose name starts with it first, then those
// whose name contains it, then those whose path does; shorter paths first within each. Without case; an
// empty query gives the shortest paths.
function rankFiles(files, query, max = 30) {
  const q = String(query || '').toLowerCase().replace(/\\/g, '/');
  const scored = [];
  for (const f of files) {
    const p = f.toLowerCase(), base = p.slice(p.lastIndexOf('/') + 1);
    const rank = !q ? 2 : base.startsWith(q) || p.startsWith(q) ? 0 : base.includes(q) ? 1 : p.includes(q) ? 2 : -1;
    if (rank >= 0) scored.push([rank, f.length, f]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : 1));
  return scored.slice(0, max).map((s) => s[2]);
}

function driveSettings(body) {
  const d = drivers.get(body.id);
  const e = asleep(body.id);
  if ((!d || d.ended || d.sleeping) && !e) return 'This session is not running here.';
  const model = pickFrom(DRIVE_MODELS, body.model), effort = pickFrom(DRIVE_EFFORTS, body.effort), mode = pickFrom(DRIVE_MODES, body.mode);
  const thinking = pickFrom(DRIVE_THINKING, body.thinking);
  if (model === null) return 'Unknown model.';
  if (effort === null) return 'Unknown effort level.';
  if (mode === null) return 'Unknown permission mode.';
  if (thinking === null) return 'Unknown thinking budget.';
  if (!model && !effort && !mode && !thinking) return 'Nothing to change.';
  if (e) { // asleep: kept for when it wakes, which passes them as flags
    driven.set(e.id, { ...e, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}),
      ...(thinking ? { thinking: thinking === 'default' ? '' : thinking } : {}) });
    saveDriven();
    return '';
  }
  const call = (request, done) => controlCall(d, request, done);
  if (model) call({ subtype: 'set_model', model }, (r) => { if (typeof r.model === 'string') d.model = r.model; d.asked = model; keepDriven(d); });
  if (mode) call({ subtype: 'set_permission_mode', mode }, (r) => { d.mode = modeName(r.mode || mode); keepDriven(d); });
  if (thinking) call({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: thinkingTokens(thinking) }, () => { d.thinking = thinking === 'default' ? '' : thinking; keepDriven(d); });
  if (effort) {
    d.effort = effort;
    sendToDriver(d, '/effort ' + effort); // a short turn of its own; queued behind one that is running
  }
  return '';
}

function driveStart(body) {
  const model = pickFrom(DRIVE_MODELS, body.model), effort = pickFrom(DRIVE_EFFORTS, body.effort), mode = pickFrom(DRIVE_MODES, body.mode);
  if (model === null) return { error: 'Unknown model.' };
  if (effort === null) return { error: 'Unknown effort level.' };
  if (mode === null) return { error: 'Unknown permission mode.' };
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (text.length > DRIVE_TEXT_MAX) return { error: 'That message is too long.' };
  const images = cleanImages(body.images);
  if (!images) return { error: BAD_IMAGES };
  if (body.resume !== undefined) {
    const id = String(body.resume);
    if (!UUID.test(id)) return { error: 'Not a session id.' };
    if (body.fork === true) {
      // a copy under a new id (the session itself is left as it is, so it may even be running): all of it,
      // or rewound, up to the reply at (an entry's uuid in its transcript)
      const at = body.at === undefined ? '' : String(body.at);
      if (at && !UUID.test(at)) return { error: 'Not a message id.' };
      // restore: the uuid of your message, to put the files back as they were before it (see filesCheck)
      const restore = body.restore === undefined ? '' : String(body.restore);
      if (restore && (!at || !UUID.test(restore))) return { error: 'Not a message id.' };
      const file = transcriptPath(id, (drivers.get(id) || {}).cwd || '');
      const cwd = file && cwdOf(file);
      if (!cwd || !isDir(cwd)) return { error: "That session's folder no longer exists." };
      const full = makeRoom();
      if (full) return { error: full };
      const copy = require('crypto').randomUUID();
      const was = nameOf(id) || transcriptTitle(file) || 'session';
      setSessionName(copy, shortName((at ? 'Rewound: ' : 'Fork of ') + was), 'fork');
      startDriver({ id: copy, cwd, model, effort, mode, resume: true, from: id, at, text, images, restore });
      return { id: copy, cwd, name: nameOf(copy) };
    }
    if (asleep(id)) {
      const error = wake(id, { text, images, model, effort, mode });
      return error ? { error } : { id, cwd: drivers.get(id).cwd, name: nameOf(id) };
    }
    if (liveSessions.has(id) || (drivers.get(id) && !drivers.get(id).ended)) return { error: 'That session is already running.' };
    const file = transcriptPath(id, '');
    const cwd = file && cwdOf(file);
    if (!cwd || !isDir(cwd)) return { error: "That session's folder no longer exists." };
    if (!nameOf(id)) { const title = transcriptTitle(file); if (title) setSessionName(id, title, 'app'); }
    const full = makeRoom();
    if (full) return { error: full };
    startDriver({ id, cwd, model, effort, mode, resume: true, text, images });
    return { id, cwd, name: nameOf(id) };
  }
  const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
  if (!cwd || !path.isAbsolute(cwd) || !isDir(cwd)) return { error: 'Pick an existing folder (a full path).' };
  if (!text && !images.length) return { error: 'Type the first message.' };
  const worktree = body.worktree === true;
  if (worktree && !inGitRepo(cwd)) return { error: 'A worktree needs a folder in a git repository. Pick one, or start without a worktree.' };
  const full = makeRoom();
  if (full) return { error: full };
  const id = require('crypto').randomUUID();
  startDriver({ id, cwd: path.resolve(cwd), model, effort, mode, resume: false, text, images, worktree });
  return { id, cwd: path.resolve(cwd), name: nameOf(id), ...(worktree ? { worktree: worktreeName(id) } : {}) };
}

// A session's own worktree is named after its id, so two never meet; the CLI puts "worktree-" before it for
// the branch.
const worktreeName = (id) => 'dw-' + String(id).slice(0, 8);

// Whether a folder is in a git work tree, as the CLI needs for --worktree (it refuses any other folder).
function inGitRepo(cwd) {
  try {
    return require('child_process').execFileSync('git', ['rev-parse', '--is-inside-work-tree'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 }).trim() === 'true';
  } catch { return false; }
}

function driveAnswer(body) {
  const d = drivers.get(body.id);
  const p = d && d.pending.get(String(body.request));
  if (!p) return 'That question has already been answered.';
  if (p.kind === 'question') {
    // The page sends one answer per question, in order: the picked labels joined with ", ", or what you
    // typed. The CLI takes them as { <question text>: <answer> } (as the Agent SDK answers it). Skipping
    // tells Claude you did not answer.
    let response;
    if (body.decision === 'deny') {
      response = { behavior: 'deny', message: 'The user skipped these questions in Dwarfwatch. Carry on without the answers, or ask in your reply.' };
    } else {
      const given = Array.isArray(body.answers) ? body.answers : [];
      const answers = {};
      for (const [i, q] of p.input.questions.entries()) {
        const a = typeof given[i] === 'string' ? given[i].trim() : '';
        if (!a || a.length > DRIVE_ANSWER_MAX) return 'Answer each question.';
        answers[q.question] = a;
      }
      response = { behavior: 'allow', updatedInput: { ...p.input, answers } };
    }
    d.pending.delete(p.id);
    writeDriver(d, { type: 'control_response', response: { subtype: 'success', request_id: p.id, response } });
    return '';
  }
  if (p.kind === 'elicit') {
    // the MCP server gets { action: 'accept', content } or { action: 'decline' } (Stop cancels it)
    let response;
    if (body.decision === 'deny') response = { action: 'decline' };
    else {
      const out = elicitContent(p.fields, body.values);
      if (out.error) return out.error;
      response = { action: 'accept', content: out.content };
    }
    d.pending.delete(p.id);
    writeDriver(d, { type: 'control_response', response: { subtype: 'success', request_id: p.id, response } });
    return '';
  }
  if (p.kind === 'plan') {
    // Approving says which mode to carry on in (the CLI switches to it, as Claude Code's own "Yes, and
    // auto-accept edits" does); sending it back keeps the session planning, with what you want changed.
    let response;
    if (body.decision === 'deny') {
      const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : '';
      if (feedback.length > DRIVE_ANSWER_MAX) return 'That is too long; shorten what should change.';
      response = { behavior: 'deny', message: feedback
        ? 'The user did not approve the plan yet and wants changes: ' + feedback + '\nRevise the plan and present it again.'
        : 'The user did not approve the plan. Stay in plan mode and ask what they want changed.' };
    } else {
      const mode = PLAN_NEXT_MODES.includes(body.mode) ? body.mode : 'acceptEdits';
      response = { behavior: 'allow', updatedInput: p.input, updatedPermissions: [{ type: 'setMode', mode: mode === 'manual' ? 'default' : mode, destination: 'session' }] };
    }
    d.pending.delete(p.id);
    writeDriver(d, { type: 'control_response', response: { subtype: 'success', request_id: p.id, response } });
    return '';
  }
  d.pending.delete(p.id);
  const response = body.decision === 'deny'
    ? { behavior: 'deny', message: 'The user denied this in Dwarfwatch.' }
    : { behavior: 'allow', updatedInput: p.input, ...(body.decision === 'always' && p.suggestions.length ? { updatedPermissions: p.suggestions } : {}) };
  writeDriver(d, { type: 'control_response', response: { subtype: 'success', request_id: p.id, response } });
  return '';
}

function driveStop(body) {
  const d = drivers.get(body.id);
  if (!d || d.ended) return 'This session is not running here.';
  writeDriver(d, { type: 'control_request', request_id: 'dw-' + ++d.next, request: { subtype: 'interrupt' } });
  d.pending.clear();
  return '';
}

function driveEnd(body) {
  const d = drivers.get(body.id);
  if ((!d || d.ended || d.sleeping) && asleep(body.id)) { forgetDriven(body.id); return ''; } // it stays closed
  if (!d || d.ended) return 'This session is not running here.';
  d.userEnded = true;
  forgetDriven(d.id); // ended on purpose: not resumed after a restart
  d.proc.stdin.end(); // the CLI exits when its input ends
  setTimeout(() => { if (!d.ended) killTree(d.proc.pid); }, 5000).unref();
  return '';
}

// The shell started the CLI as its child, so ending the shell alone would leave the CLI running.
function killTree(pid) {
  try {
    if (process.platform === 'win32') require('child_process').execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGTERM');
  } catch { /* already gone */ }
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The project a folder belongs to: its git repository (a worktree counts as the repository it was made
// from, a subfolder as the repository it is in), else the folder itself. Its key is that folder's path
// (in lower case on Windows, where paths are), its name the folder's name unless you gave it another
// (projectNames, under "project names and colours" below), and its colour if you gave it one.
const projectCache = new Map(); // cwd -> { key, root, auto }
function projectRoot(cwd) {
  for (let dir = path.resolve(cwd); ;) {
    const git = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(git); } catch { /* not here */ }
    if (st && st.isDirectory()) return dir;
    if (st && st.isFile()) {
      // a worktree's .git file: "gitdir: <repository>/.git/worktrees/<name>"
      let text = '';
      try { text = fs.readFileSync(git, 'utf8'); } catch { /* unreadable: take the folder */ }
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      const parts = m ? path.resolve(dir, m[1]).split(/[\\/]/) : [];
      const k = parts.lastIndexOf('worktrees');
      return k >= 2 && parts[k - 1] === '.git' ? parts.slice(0, k - 1).join(path.sep) : dir;
    }
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(cwd);
    dir = up;
  }
}
function projectOf(cwd) {
  if (!cwd) return { key: '', name: '', auto: '' };
  let p = projectCache.get(cwd);
  if (!p) {
    const root = projectRoot(cwd);
    p = { key: process.platform === 'win32' ? root.toLowerCase() : root, root, auto: path.basename(root) || root };
    projectCache.set(cwd, p);
  }
  const own = projectNames[p.key] || {};
  const color = PROJECT_COLORS.includes(own.color) ? own.color : '';
  return { key: p.key, root: p.root, name: typeof own.name === 'string' && own.name ? own.name : p.auto, auto: p.auto, color };
}
const projectName = (cwd) => projectOf(cwd).name;

// Every project Dwarfwatch has seen a session in (running, closed or archived) whose folder is still
// there, by name: for picking one when you start a new session. root is the repository's folder as
// it is spelled on disk. sessions: how many sessions it has had (closed and archived ones; running ones
// count once they close), for putting the ones you use most first.
async function knownProjects() {
  const sessions = new Map(); // key -> count
  for (const s of [...await recentSessions(Infinity), ...await recentSessions(Infinity, { archived: true })]) {
    sessions.set(s.projectKey, (sessions.get(s.projectKey) || 0) + 1);
  }
  const byKey = new Map();
  for (const cwd of projectCache.keys()) {
    const p = projectOf(cwd);
    if (p.key && !byKey.has(p.key) && isDir(p.root)) byKey.set(p.key, { key: p.key, root: p.root, name: p.name, color: p.color, sessions: sessions.get(p.key) || 0 });
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

// --- the Folder panel ----------------------------------------------------------------
// A folder's files, what git says changed in it, and one file as it is now and as it was at HEAD. Read only,
// and only for a folder Dwarfwatch knows: a project's root, or the folder a session ran in. The folder shown
// is the git checkout that holds it (a worktree's own, not the repository it was made from), else itself.
const FOLDER_FILE_MAX = 1024 * 1024; // larger files are not sent
const sameDir = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
function knownFolder(at) {
  if (typeof at !== 'string' || !at || at.includes('\0')) return null;
  const want = path.resolve(at);
  for (const [cwd, p] of projectCache) {
    if (sameDir(path.resolve(cwd), want) || (p.root && sameDir(p.root, want))) return want;
  }
  return null;
}
const gitOut = (cwd, args, maxBuffer = 32 * 1024 * 1024) => new Promise((resolve) => {
  execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer }, (err, out) => resolve(err ? null : out));
});
const folderTops = new Map(); // folder -> { top, git }, its checkout's root
async function folderTop(dir) {
  let t = folderTops.get(dir);
  if (!t) {
    const out = await gitOut(dir, ['rev-parse', '--show-toplevel']);
    t = out && out.trim() ? { top: path.resolve(out.trim()), git: true } : { top: dir, git: false };
    folderTops.set(dir, t);
    if (folderTops.size > 100) folderTops.delete(folderTops.keys().next().value);
  }
  return t;
}
// a path relative to root, as the page sends it, to a full path inside root (links included), else null
function insideFolder(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) return null;
  const full = path.resolve(root, rel);
  const under = (a, b) => sameDir(a, b) || (process.platform === 'win32' ? a.toLowerCase() : a).startsWith((process.platform === 'win32' ? b.toLowerCase() : b) + path.sep);
  if (!under(full, root)) return null;
  try { if (!under(fs.realpathSync.native(full), fs.realpathSync.native(root))) return null; } catch { /* not there (deleted): its path is checked */ }
  return full;
}
// git status, as [{ path, status, from? }] with status added, modified, deleted, renamed or conflict; null outside git
async function gitChanges(root) {
  const out = await gitOut(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (out == null) return null;
  const parts = out.split('\0'), changes = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1], file = e.slice(3);
    const from = x === 'R' || x === 'C' ? parts[++i] || '' : '';
    const status = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D') ? 'conflict'
      : x === '?' || x === 'A' || x === 'C' ? 'added' : x === 'D' || y === 'D' ? 'deleted' : x === 'R' ? 'renamed' : 'modified';
    changes.push(from ? { path: file, status, from } : { path: file, status });
  }
  return changes;
}
// { root, git, files, changes } for a known folder, or null
async function folderOf(at) {
  const dir = knownFolder(at);
  if (!dir || !isDir(dir)) return null;
  const { top, git } = await folderTop(dir);
  const changes = git ? await gitChanges(top) : null;
  return { root: top, name: path.basename(top) || top, git, files: filesOf(top), changes: changes || [] };
}
// One file: { path, size, text, head, binary, tooBig }: text as it is now (null when it is gone), head as it
// was at HEAD (null when git doesn't have it there; from, for a renamed file, is where it was).
async function folderFile(at, rel, from) {
  const dir = knownFolder(at);
  if (!dir) return null;
  const { top, git } = await folderTop(dir);
  const full = insideFolder(top, rel);
  if (!full || (from && !insideFolder(top, from))) return null;
  const out = { path: rel.replace(/\\/g, '/'), size: 0, text: null, head: null, binary: false, tooBig: false };
  const isBinary = (t) => t.slice(0, 8000).includes('\0');
  try {
    const st = fs.statSync(full);
    if (st.isFile()) {
      out.size = st.size;
      if (st.size > FOLDER_FILE_MAX) out.tooBig = true;
      else { const t = fs.readFileSync(full, 'utf8'); if (isBinary(t)) out.binary = true; else out.text = t; }
    }
  } catch { /* gone */ }
  if (git && !out.tooBig && !out.binary) {
    const h = await gitOut(top, ['show', 'HEAD:' + (from || rel).replace(/\\/g, '/')], FOLDER_FILE_MAX * 2);
    if (h != null) { if (isBinary(h)) out.binary = true; else out.head = h; }
  }
  if (out.binary) { out.text = null; out.head = null; }
  return out;
}

// The folder a transcript's session ran in: its entries carry cwd; the latest one wins.
function cwdOf(file) {
  const lines = tailLines(file, 256 * 1024);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const d = JSON.parse(lines[i]); if (d && typeof d.cwd === 'string' && d.cwd) return d.cwd; } catch { /* partial line */ }
  }
  return null;
}

// The last whole lines of a file, from its last `bytes` bytes.
function tailLines(file, bytes) {
  let fd;
  try {
    const size = fs.statSync(file).size, start = Math.max(0, size - bytes);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // cut mid-line
    return lines.filter(Boolean);
  } catch { return []; } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Recent sessions that are not running, for "continue a session": newest first, with their folder and
// the last thing you asked, and its name if it has one. limit Infinity lists them all.
const recentCache = new Map(); // transcript -> { at, cwd, prompt, title }, read again only when it changed
// archived: true lists only the sessions you archived (they are left out otherwise).
async function recentSessions(limit = 30, { archived = false } = {}) {
  const projects = path.join(CLAUDE_DIR, 'projects');
  const files = [];
  let dirs = [];
  try { dirs = await fs.promises.readdir(projects); } catch { return []; }
  for (const dir of dirs) {
    let names = [];
    try { names = await fs.promises.readdir(path.join(projects, dir)); } catch { continue; }
    for (const name of names) {
      const id = name.slice(0, -'.jsonl'.length);
      if (!name.endsWith('.jsonl') || !UUID.test(id) || liveSessions.has(id) || drivers.has(id)) continue;
      if (archivedIds.has(id) !== archived) continue;
      try { files.push({ id, file: path.join(projects, dir, name), at: (await fs.promises.stat(path.join(projects, dir, name))).mtimeMs }); } catch { /* gone */ }
    }
  }
  files.sort((a, b) => b.at - a.at);
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const cached = recentCache.get(f.file);
    let cwd = null, prompt = '', title = '';
    if (cached && cached.at === f.at) ({ cwd, prompt, title } = cached);
    const lines = cached && cached.at === f.at ? [] : tailLines(f.file, 256 * 1024);
    for (let i = lines.length - 1; i >= 0 && (!cwd || !prompt || !title); i--) {
      let d;
      try { d = JSON.parse(lines[i]); } catch { continue; }
      if (!d) continue;
      if (!cwd && typeof d.cwd === 'string') cwd = d.cwd;
      if (!title && d.type === 'custom-title' && typeof d.customTitle === 'string') title = shortName(d.customTitle);
      if (!prompt && d.type === 'last-prompt' && d.lastPrompt) prompt = clip(d.lastPrompt, 160);
      const m = d.type === 'user' && !d.isMeta && (!d.origin || d.origin.kind === 'human') && d.message;
      const text = m && (typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) && !m.content.some((b) => b && b.type === 'tool_result') ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : '');
      if (!prompt && text && !NOT_A_PROMPT.test(text) && !INTERRUPTED.test(text)) prompt = clip(text, 160);
    }
    recentCache.set(f.file, { at: f.at, cwd, prompt, title });
    if (!cwd || !prompt) continue; // nothing said in it, or not a normal session
    const p = projectOf(cwd);
    out.push({ id: f.id, cwd, project: p.name, projectKey: p.key, projectRoot: p.root, projectColor: p.color, name: nameOf(f.id) || title, prompt, at: Math.round(f.at), missing: !isDir(cwd) });
  }
  return out;
}

// Sessions Dwarfwatch runs: whether they are working comes from the pipes, not the session file (which
// says busy all along in this mode); one waiting for your answer needs you.
function addDriven(sessions) {
  for (const s of sessions) {
    const d = drivers.get(s.id);
    if (!d || d.ended) continue;
    s.driven = true;
    if (d.pending.size) {
      s.status = 'idle';
      s.turn = { at: Math.max(...[...d.pending.values()].map((p) => p.at)), asked: true };
    } else {
      s.status = d.busy ? 'busy' : 'idle';
    }
  }
}

function endAllDrivers() {
  for (const d of drivers.values()) if (!d.ended) killTree(d.proc.pid);
}

// --- idle sessions sleep ------------------------------------------------------------
// Each session Dwarfwatch runs is a CLI process of a few hundred MB, which the CLI never ends by itself. Like
// Claude Code's agent view, one that has been idle for DRIVE_SLEEP_MS with no chat showing it sleeps: its
// CLI ends, drivers.json keeps it (asleep: true) with its model, effort, mode and thinking budget, and your
// next message wakes it with --resume. Never one that works, waits for you, or has something the CLI's end
// would lose (background tasks, a turn Claude scheduled, files to restore). At DRIVE_MAX awake, starting
// one more puts the idle one used longest ago to sleep first (makeRoom).
const awakeCount = () => [...drivers.values()].filter((d) => !d.ended && !d.sleeping).length;
const watched = (d, now) => now - d.watchedAt < DRIVE_WATCH_MS;

function canSleep(d) {
  return !d.ended && !d.sleeping && !d.busy && !d.pending.size && !d.queued.size && !d.calls.size && !d.interrupted && !d.restore
    && !d.scheduled && ![...d.tasks.values()].some((t) => t.status === 'running' || t.status === 'pending' || t.status === 'paused');
}

// What drivers.json keeps of a session that sleeps, or null when it is not asleep.
function asleep(id) {
  const e = driven.get(id), d = drivers.get(id);
  return e && e.asleep && (!d || d.ended) ? e : null; // not while its CLI is still on its way out
}

function sleepDriver(d) {
  d.sleeping = true;
  d.userEnded = true; // on purpose: not forgotten as a crash would be
  keepDriven(d, true);
  d.proc.stdin.end(); // the CLI exits when its input ends
  setTimeout(() => { if (!d.ended) killTree(d.proc.pid); }, 5000).unref();
}

function sleepIdle(now = Date.now()) {
  for (const d of [...drivers.values()]) if (canSleep(d) && !watched(d, now) && now - d.activeAt >= DRIVE_SLEEP_MS) sleepDriver(d);
}

// Room for one more session: '' when there is (after putting one to sleep if need be), else why not.
function makeRoom() {
  if (awakeCount() < DRIVE_MAX) return '';
  const now = Date.now();
  const idle = [...drivers.values()].filter((d) => canSleep(d) && !watched(d, now)).sort((a, b) => a.activeAt - b.activeAt)[0];
  if (!idle) return `Dwarfwatch runs at most ${DRIVE_MAX} sessions at once, and all of them are working, waiting for you or open in a chat. End one first.`;
  sleepDriver(idle);
  return '';
}

// Wakes a session that sleeps, with your message; model, effort and mode override what it had. '' or an error.
function wake(id, { text = '', images = [], model = '', effort = '', mode = '' } = {}) {
  const e = asleep(id);
  if (!e) return 'This session is not asleep.';
  state('', 0); // which sessions are open elsewhere now
  if (liveSessions.has(id)) return 'This session is open in the Claude app or a terminal. Reply there.';
  const file = transcriptPath(id, '');
  const cwd = file && cwdOf(file);
  if (!cwd || !isDir(cwd)) { forgetDriven(id); return "This session's folder no longer exists."; }
  const full = makeRoom();
  if (full) return full;
  startDriver({ id, cwd, model: model || pickFrom(DRIVE_MODELS, e.model) || '', effort: effort || pickFrom(DRIVE_EFFORTS, e.effort) || '',
    mode: mode || pickFrom(DRIVE_MODES, e.mode) || '', thinking: pickFrom(DRIVE_THINKING, e.thinking) || '', resume: true, text, images });
  return '';
}

// --- sessions kept across restarts ---------------------------------------------
// The sessions Dwarfwatch runs end with it: the overlay app kills the server and everything it started
// (a job object), so nothing can be saved on the way out. Instead drivers.json, next to the roster, is
// written whenever one starts, ends, changes its settings or starts or finishes a turn, and on the next
// start each one in it is resumed (`--resume`) with the model, effort and mode it had. One that was in
// the middle of a turn says so in the chat, with a Continue button; it is not continued by itself, as the
// turn may have been cut off halfway through a command.
const drivenFile = () => path.join(path.dirname(ROSTER_FILE), 'drivers.json');
const driven = new Map(); // id -> what drivers.json holds for it

function saveDriven() {
  try { writeJson(drivenFile(), [...driven.values()]); } catch (err) { console.warn('could not save the running sessions:', err.message); }
}

function keepDriven(d, sleeps = false) {
  if (d.ended || (d.sleeping && !sleeps)) return;
  driven.set(d.id, { id: d.id, cwd: d.cwd, model: d.asked, effort: d.effort, mode: d.mode, thinking: d.thinking, busy: d.busy || d.interrupted, startedAt: d.startedAt,
    ...(sleeps ? { asleep: true } : {}) });
  saveDriven();
}

function forgetDriven(id) {
  if (driven.delete(id)) saveDriven();
}

// Called once the port is ours: when it is not, another Dwarfwatch runs these sessions. The CLI is checked
// first, for the flags its version takes. One that looks open elsewhere (in the Claude app, a terminal) is
// waited for rather than dropped: after a quick restart the CLIs this server ran a moment ago can still be
// on their way out, and their session files make them look open in a terminal. It stays in drivers.json
// while it is waited for, and is dropped only if it is still open elsewhere after the last try.
const RESUME_TRIES = 6, RESUME_WAIT_MS = 3000;

async function resumeDriven({ tries = RESUME_TRIES, wait = RESUME_WAIT_MS } = {}) {
  await checkCli();
  const saved = readJson(drivenFile());
  resumeSaved(Array.isArray(saved) ? saved : [], tries, wait);
}

function resumeSaved(list, tries, wait) {
  state('', 0); // which sessions are open elsewhere now
  const later = [];
  for (const e of list) {
    const id = e && typeof e.id === 'string' ? e.id : '';
    if (!UUID.test(id) || (drivers.get(id) && !drivers.get(id).ended)) continue;
    driven.delete(id); // back below if it is resumed, waited for or asleep
    const file = transcriptPath(id, '');
    const cwd = file && cwdOf(file);
    if (!cwd || !isDir(cwd)) continue; // its transcript or its folder is gone
    const saved = { id, cwd: typeof e.cwd === 'string' ? e.cwd : cwd, model: e.model, effort: e.effort, mode: e.mode, thinking: e.thinking,
      busy: e.busy === true, startedAt: e.startedAt };
    // one that was idle sleeps till your next message (see sleepIdle); so does one past the limit
    if (!saved.busy || awakeCount() >= DRIVE_MAX) { driven.set(id, { ...saved, asleep: true }); continue; }
    if (liveSessions.has(id)) {
      if (tries > 1) { later.push(e); driven.set(id, saved); }
      continue;
    }
    const d = startDriver({ id, cwd, model: pickFrom(DRIVE_MODELS, e.model) || '', effort: pickFrom(DRIVE_EFFORTS, e.effort) || '',
      mode: pickFrom(DRIVE_MODES, e.mode) || '', thinking: pickFrom(DRIVE_THINKING, e.thinking) || '', resume: true });
    if (e.busy) { d.interrupted = true; keepDriven(d); }
  }
  saveDriven(); // without the ones skipped
  if (later.length) setTimeout(() => resumeSaved(later, tries - 1, wait), wait).unref();
}

const activityOf = (s) => (s ? { at: s.at, ...s.step } : null);
const tokensOf = (s) => (s ? { context: s.context, output: s.output } : null);

// --- subagents ---------------------------------------------------------------

function listAgents(transcript, now) {
  const dir = path.join(transcript.slice(0, -'.jsonl'.length), 'subagents');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue;
    const id = name.slice(0, -'.meta.json'.length);
    const file = path.join(dir, id + '.jsonl');
    let at;
    try { at = fs.statSync(file).mtimeMs; } catch {
      try { at = fs.statSync(path.join(dir, name)).mtimeMs; } catch { continue; } // spawned, nothing written yet
    }
    const quiet = now - at;
    if (quiet > ORPHAN_QUIET_MS) continue; // old or abandoned: skip without reading it
    const meta = readJson(path.join(dir, name));
    if (!meta) continue;
    const s = readTranscript(file);
    // meta.finished is only written for some agents; the rest end on a plain text reply.
    // A text block followed by a long pause can still be mid-turn, so the fallback waits WRITING_DONE_MS.
    const finished = !!meta.finished || !!(s && (s.step.ended || (s.step.kind === 'writing' && quiet > WRITING_DONE_MS)));
    if (finished && quiet > FINISHED_LINGER_MS) continue;
    const model = (s && s.model) || meta.model || '';
    out.push({
      id,
      type: meta.agentType || 'agent',
      description: meta.description || '',
      model,
      pricing: pricing(model, s && s.speed),
      finished,
      toolCalls: s ? s.toolCalls : 0,
      activity: activityOf(s),
      tokens: tokensOf(s),
    });
  }
  return out;
}

// --- state -------------------------------------------------------------------

// --- the dwarf roster ----------------------------------------------------------
// The dwarves are remembered between runs, so the crew grows and gains experience over time. Each
// session gets a dwarf from the roster: the one it had before if it is free (a resumed session), else a
// free dwarf who has worked in the same project folder, else the one who has rested longest; a new dwarf
// is hired only when everyone is busy. A dwarf earns 1 XP per tool call made in its sessions, and its
// level follows from its XP. The roster lives with the overlay's other data, outside the project.
const DATA_ROOT = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
const ROSTER_FILE = process.env.DWARFWATCH_ROSTER || process.env.AGENT_WATCH_ROSTER || path.join(DATA_ROOT, 'Dwarfwatch', 'roster.json');
// The project used to be called Agent Watch: on first start, bring the roster and settings over from its
// folder (the old folder stays as it was, as a backup). Returns whether anything was copied.
function bringOverOldData() {
  if (process.env.DWARFWATCH_ROSTER || process.env.AGENT_WATCH_ROSTER) return false;
  const oldDir = path.join(DATA_ROOT, 'AgentWatch'), newDir = path.dirname(ROSTER_FILE);
  let copied = false;
  for (const name of ['roster.json', 'settings.json']) {
    const from = path.join(oldDir, name), to = path.join(newDir, name);
    try {
      if (!fs.existsSync(to) && fs.existsSync(from)) { fs.mkdirSync(newDir, { recursive: true }); fs.copyFileSync(from, to); copied = true; }
    } catch (err) { console.warn('could not bring over ' + name + ':', err.message); }
  }
  return copied;
}
const XP_STEP = 20; // XP for level 2; each level after needs XP_STEP more than the one before

// Level from XP: level n starts at XP_STEP * n * (n - 1) / 2 (0, 20, 60, 120, 200, 300, …).
const levelOf = (xp) => Math.floor((1 + Math.sqrt(1 + (8 * xp) / XP_STEP)) / 2);
const xpFor = (level) => (XP_STEP * level * (level - 1)) / 2;

// Names are kept as a first name and a surname you chose; an empty part means the generated one.
// Names saved before that, as one string, are split at the first space.
function splitOldName(d) {
  if (typeof d.name === 'string' && d.name && d.firstName === undefined && d.lastName === undefined) {
    const [first, ...rest] = d.name.trim().split(/\s+/);
    d.firstName = first;
    if (rest.length) d.lastName = rest.join(' ');
  }
  delete d.name;
  return d;
}

function loadRoster() {
  const r = readJson(ROSTER_FILE);
  return {
    dwarves: Array.isArray(r && r.dwarves) ? r.dwarves.filter((d) => d && typeof d.id === 'string').map(splitOldName) : [],
    counted: (r && typeof r.counted === 'object' && r.counted) || {}, // session -> tool calls already credited
    countedOut: (r && typeof r.countedOut === 'object' && r.countedOut) || {}, // session -> output tokens credited
    history: (r && typeof r.history === 'object' && r.history) || {}, // session -> its last dwarf
    ore: (r && typeof r.ore === 'object' && r.ore) || {}, // the surface ore store: tier -> lumps hauled up
    carts: (r && typeof r.carts === 'object' && r.carts) || {}, // session -> { tier: lumps } mined, not yet hauled
  };
}
const roster = loadRoster();
let rosterDirty = false, rosterSavedAt = 0;

function saveRoster(force) {
  if (!rosterDirty || (!force && Date.now() - rosterSavedAt < 5000)) return;
  // keep the bookkeeping small: forget sessions that ended long ago (their XP stays with the dwarf)
  const keep = Object.entries(roster.history).sort((a, b) => b[1].at - a[1].at).slice(0, 300);
  roster.history = Object.fromEntries(keep);
  for (const id of Object.keys(roster.counted)) if (!roster.history[id]) delete roster.counted[id];
  for (const id of Object.keys(roster.countedOut)) if (!roster.history[id]) delete roster.countedOut[id];
  try {
    writeJson(ROSTER_FILE, roster);
    rosterDirty = false; rosterSavedAt = Date.now();
  } catch (err) {
    console.warn('could not save the dwarf roster:', err.message);
  }
}

// --- session names -------------------------------------------------------------
// The sessions Dwarfwatch runs are headless (`claude -p`), and the CLI names a session nobody named after
// its folder ("dwarfwatch-3"). So Dwarfwatch names them itself: at once from the first message, then with a
// short title Haiku writes in a one-off call (no tools, nothing saved by the CLI). A continued session that
// the Claude app already titled keeps that title. Kept next to the roster, so they survive restarts.
const NAMES_FILE = path.join(path.dirname(ROSTER_FILE), 'session-names.json');
const NAMES_KEEP = 500;
const NAME_MAX = 60;
const TITLE_TIMEOUT_MS = 60 * 1000;
const sessionNames = (() => { const n = readJson(NAMES_FILE); return n && typeof n === 'object' && !Array.isArray(n) ? n : {}; })(); // id -> { name, by, at }
const titleCalls = new Set(); // ids of the title calls: their CLI shows up in ~/.claude/sessions while it runs

const nameOf = (id) => { const n = sessionNames[id]; return n && typeof n.name === 'string' ? n.name : ''; };

function setSessionName(id, name, by) {
  sessionNames[id] = { name, by, at: Date.now() };
  const all = Object.entries(sessionNames);
  if (all.length > NAMES_KEEP) for (const [old] of all.sort((a, b) => a[1].at - b[1].at).slice(0, all.length - NAMES_KEEP)) delete sessionNames[old];
  try { writeJson(NAMES_FILE, sessionNames); } catch (err) { console.warn('could not save the session names:', err.message); }
}

// Renaming a session (any, by its id): the name you give wins over every other. An empty one takes yours
// away again, so the others show.
function renameSession(body) {
  const id = String(body.id || '');
  if (!UUID.test(id)) return 'Not a session id.';
  const name = shortName(typeof body.name === 'string' ? body.name : '');
  if (name) { setSessionName(id, name, 'user'); return ''; }
  if (sessionNames[id] && sessionNames[id].by === 'user') {
    delete sessionNames[id];
    try { writeJson(NAMES_FILE, sessionNames); } catch (err) { console.warn('could not save the session names:', err.message); }
  }
  return '';
}

// --- project names and colours ---------------------------------------------------
// What you set for a project in the mini list, by the project's key (its repository's path, from
// projectOf): a name, and a colour that marks it and its sessions. Kept next to the roster, so they
// survive restarts. An empty name, or the folder's own, gives the folder's name back; an empty colour none.
const PROJECTS_FILE = path.join(path.dirname(ROSTER_FILE), 'projects.json');
const PROJECT_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']; // the page's palette
const projectNames = (() => {
  // project-names.json held the names before there were colours
  const n = readJson(PROJECTS_FILE) || readJson(path.join(path.dirname(ROSTER_FILE), 'project-names.json'));
  return n && typeof n === 'object' && !Array.isArray(n) ? n : {};
})(); // key -> { name?, color?, at }

// body: { id: its key, name?, color? }; only what is given changes.
function updateProject(body) {
  const key = String(body.id || '');
  const known = [...projectCache.values()].find((p) => p.key === key);
  if (!known) return 'Dwarfwatch does not know that project.';
  const next = { ...projectNames[key] };
  delete next.at;
  if (typeof body.name === 'string') {
    const name = shortName(body.name);
    if (name && name !== known.auto) next.name = name; else delete next.name;
  }
  if (typeof body.color === 'string') {
    if (body.color && !PROJECT_COLORS.includes(body.color)) return 'Not one of the colours.';
    if (body.color) next.color = body.color; else delete next.color;
  }
  if (next.name || next.color) projectNames[key] = { ...next, at: Date.now() };
  else if (Object.hasOwn(projectNames, key)) delete projectNames[key];
  else return '';
  try { writeJson(PROJECTS_FILE, projectNames); } catch (err) {
    console.warn('could not save the projects:', err.message);
    return 'Could not save it.';
  }
  return '';
}

// Archived sessions: left out of the list of sessions to continue (shown under Archived instead). Only ids
// are kept, in their own file next to the names, the latest ARCHIVED_KEEP.
const ARCHIVED_FILE = path.join(path.dirname(ROSTER_FILE), 'archived-sessions.json');
const ARCHIVED_KEEP = 5000;
const archivedIds = new Set((() => { const a = readJson(ARCHIVED_FILE); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; })());
function archiveSession(body) {
  const id = String(body.id || '');
  if (!UUID.test(id)) return 'Not a session id.';
  archivedIds.delete(id);
  if (body.archived !== false) archivedIds.add(id);
  while (archivedIds.size > ARCHIVED_KEEP) archivedIds.delete(archivedIds.values().next().value);
  try { writeJson(ARCHIVED_FILE, [...archivedIds]); } catch (err) { return 'Could not save that: ' + err.message; }
  return '';
}

// One line of at most NAME_MAX characters, cut between words where it can be.
function shortName(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  if (line.length <= NAME_MAX) return line;
  const cut = line.slice(0, NAME_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return (space > NAME_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, '') + '…';
}

// The title in what the model replied: its first line, without quotes, markdown or a full stop.
function cleanTitle(out) {
  const line = String(out || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const t = line.replace(/^[#*_\s]*title:[*_\s]*/i, '').replace(/^[#*_"'`“‘\s]+|[*_"'`”’\s.]+$/g, '');
  return t.length <= 2 * NAME_MAX ? shortName(t) : '';
}

// Names a session Dwarfwatch runs from a message it is sent, unless it has a name already.
function nameSession(id, text) {
  if (nameOf(id) || !text || text.startsWith('/') || NOT_A_PROMPT.test(text)) return;
  setSessionName(id, shortName(text), 'prompt');
  askForTitle(id, text);
}

// The message goes in on stdin, never on the command line, which a shell would read.
function askForTitle(id, text) {
  const callId = require('crypto').randomUUID();
  const args = ['-p', '--model', 'haiku', '--no-session-persistence', '--tools', '""', '--session-id', callId,
    '--system-prompt', '"You name coding sessions. Reply with the title only."'];
  const ask = 'Write a title of 3 to 6 words for a coding session that starts with the message below. ' +
    'Sentence case, no quotes, no full stop.\n\n<message>\n' + text.slice(0, 2000) + '\n</message>\n';
  let proc;
  try {
    proc = spawn(CLAUDE_CMD + ' ' + args.join(' '), { cwd: os.tmpdir(), env: driverEnv(), shell: true, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
  } catch { return; } // the name from the message stays
  titleCalls.add(callId);
  let out = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => { out = (out + chunk).slice(0, 2000); });
  proc.stdin.on('error', () => { /* it exited */ });
  proc.on('error', () => { /* the name from the message stays */ });
  const timer = setTimeout(() => killTree(proc.pid), TITLE_TIMEOUT_MS);
  timer.unref();
  proc.on('close', (code) => {
    clearTimeout(timer);
    setTimeout(() => titleCalls.delete(callId), 10000).unref(); // its session file may outlive it briefly
    const title = code === 0 ? cleanTitle(out) : '';
    const n = sessionNames[id];
    if (title && n && n.by === 'prompt') setSessionName(id, title, 'haiku');
  });
  proc.stdin.end(ask);
}

// The title the Claude app gave a session, from its transcript ('' when it has none).
function transcriptTitle(file) {
  const lines = tailLines(file, 256 * 1024);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const d = JSON.parse(lines[i]); if (d && d.type === 'custom-title' && typeof d.customTitle === 'string' && d.customTitle.trim()) return shortName(d.customTitle); } catch { /* partial line */ }
  }
  return '';
}

// The name to show: one you gave it here, else one you or the Claude app gave it there, else Dwarfwatch's,
// else the CLI's own ("folder-3"), else the folder.
function sessionName(s, cwd) {
  const mine = sessionNames[s.sessionId];
  if (mine && mine.by === 'user' && mine.name) return mine.name;
  const own = typeof s.name === 'string' && s.name;
  if (own && s.nameSource !== 'derived') return own;
  return nameOf(s.sessionId) || own || path.basename(cwd) || 'Session';
}

function hireDwarf(now) {
  const d = { id: require('crypto').randomBytes(6).toString('hex'), xp: 0, hiredAt: now, lastWorked: now, sessions: 0, projects: {} };
  roster.dwarves.push(d);
  return d;
}

// Gives every live session a dwarf and credits new tool calls as XP. Returns session id -> dwarf.
function assignDwarves(sessions, now) {
  const byId = new Map(roster.dwarves.map((d) => [d.id, d]));
  const taken = new Map(); // dwarf id -> session id
  const out = new Map();
  // sessions keep the dwarf they already have, oldest session first if two claim the same one
  const ordered = [...sessions].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  for (const s of ordered) {
    const h = roster.history[s.id], d = h && byId.get(h.dwarf);
    if (d && !taken.has(d.id)) { taken.set(d.id, s.id); out.set(s.id, d); }
  }
  for (const s of ordered) {
    if (out.has(s.id)) continue;
    const free = roster.dwarves.filter((d) => !taken.has(d.id));
    const project = s.cwd.toLowerCase();
    free.sort((a, b) => ((b.projects && b.projects[project]) || 0) - ((a.projects && a.projects[project]) || 0)
      || (a.lastWorked || 0) - (b.lastWorked || 0)); // same project first, then the longest rested
    const d = free[0] || hireDwarf(now);
    taken.set(d.id, s.id);
    out.set(s.id, d);
    d.sessions = (d.sessions || 0) + 1;
    d.projects = d.projects || {};
    d.projects[project] = (d.projects[project] || 0) + 1;
    roster.history[s.id] = { dwarf: d.id, at: now };
    rosterDirty = true;
  }
  for (const s of sessions) {
    const d = out.get(s.id);
    // XP: tool calls since last counted (a session seen for the first time brings all its calls)
    const before = roster.counted[s.id] || 0, calls = s.toolCalls || 0;
    if (calls > before) { d.xp = (d.xp || 0) + (calls - before); roster.counted[s.id] = calls; d.lastWorked = now; rosterDirty = true; }
    else if (calls < before) roster.counted[s.id] = calls; // transcript replaced: count from here
    const written = (s.tokens && s.tokens.output) || 0, outBefore = roster.countedOut[s.id] || 0;
    if (written > outBefore) { d.tokens = (d.tokens || 0) + (written - outBefore); roster.countedOut[s.id] = written; rosterDirty = true; }
    else if (written < outBefore) roster.countedOut[s.id] = written;
    if (s.status === 'busy') d.lastWorked = now;
    roster.history[s.id].at = now;
  }
  saveRoster(false);
  return out;
}

const dwarfInfo = (d) => {
  const level = levelOf(d.xp || 0);
  return { id: d.id, firstName: d.firstName || '', lastName: d.lastName || '', nameSeed: d.nameSeed || '', look: d.look || null, xp: d.xp || 0, level, levelAt: xpFor(level), nextAt: xpFor(level + 1), sessions: d.sessions || 0, hiredAt: d.hiredAt || 0 };
};

// Ore, kept here so none is lost: every lump mined goes into its session's cart (saved), a haul moves
// a load from the cart to the surface store only once it is tipped there, and when a session ends
// whatever is left in its cart goes to the store at once. So closing the overlay mid-haul, or a shaft
// disappearing, loses nothing: the cart still holds it, or the store already does.
// One view reports mining and hauls (the overlay app if it is open, else the first page polling), so
// two open views don't count the same digging twice; the others just show what the server has.
const ORE_TIERS = ['wood', 'copper', 'iron', 'gold', 'diamond'];
let liveSessions = new Set(); // from the latest state(): only these can mine
const cartTotal = (c) => Object.values(c || {}).reduce((a, n) => a + (n || 0), 0);
function mineOre(body) {
  if (!body || typeof body.session !== 'string' || !liveSessions.has(body.session)) return false;
  if (!ORE_TIERS.includes(body.tier) || !Number.isInteger(body.n) || body.n < 1 || body.n > 20) return false;
  const cart = roster.carts[body.session] || (roster.carts[body.session] = {});
  cart[body.tier] = (cart[body.tier] || 0) + body.n;
  rosterDirty = true; saveRoster(false);
  return true;
}
// Moves up to n lumps from a session's cart to the store (the biggest tier first). Returns how many.
function moveToStore(session, n) {
  const cart = roster.carts[session];
  if (!cart) return 0;
  let moved = 0;
  for (const tier of Object.keys(cart).sort((a, b) => cart[b] - cart[a])) {
    const take = Math.min(cart[tier], n - moved);
    if (take <= 0) continue;
    cart[tier] -= take; moved += take;
    roster.ore[tier] = (roster.ore[tier] || 0) + take;
    if (!cart[tier]) delete cart[tier];
  }
  if (!cartTotal(cart)) delete roster.carts[session];
  if (moved) rosterDirty = true;
  return moved;
}
function haulOre(body) {
  if (!body || typeof body.session !== 'string' || !Number.isInteger(body.n) || body.n < 1 || body.n > 100) return false;
  moveToStore(body.session, body.n);
  saveRoster(false);
  return true; // a cart already emptied (the session ended meanwhile) moves nothing, which is fine
}
// Sessions that are gone: their carts go to the store.
function flushEndedCarts() {
  for (const session of Object.keys(roster.carts)) if (!liveSessions.has(session)) moveToStore(session, Infinity);
}

// Which view reports: views say who they are when they poll; the overlay app wins, then the oldest.
const views = new Map(); // id -> { app, first, seen }
function isReporter(viewId, app, now) {
  if (viewId) {
    const v = views.get(viewId) || { first: now };
    v.app = app; v.seen = now;
    views.set(viewId, v);
  }
  for (const [id, v] of views) if (now - v.seen > 6000) views.delete(id);
  const best = [...views.entries()].sort((a, b) => (b[1].app - a[1].app) || (a[1].first - b[1].first))[0];
  return !!viewId && !!best && best[0] === viewId;
}

// The whole crew for the tavern panel: stats, the folders they have worked in, and what each is doing.
let lastCrew = new Map(); // dwarf id -> { id, name, status } of its live session, from the latest state()
function rosterList() {
  return roster.dwarves.map((d) => ({
    ...dwarfInfo(d),
    tokens: d.tokens || 0,
    lastWorked: d.lastWorked || 0,
    projects: Object.entries(d.projects || {}).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([dir, n]) => ({ name: path.basename(dir) || dir, sessions: n })),
    working: lastCrew.get(d.id) || null,
  })).sort((a, b) => b.xp - a.xp);
}

// Your own name and looks for a dwarf. Only known fields with sane values are kept; an empty name or a
// null look goes back to the generated one.
const HEX = /^#[0-9a-f]{6}$/i;
const LOOK_FIELDS = {
  beardColor: (v) => HEX.test(v), helm: (v) => HEX.test(v), tunic: (v) => HEX.test(v), boots: (v) => HEX.test(v), skin: (v) => HEX.test(v),
  beard: (v) => ['long', 'short', 'forked', 'braided', 'twin'].includes(v),
  bigNose: (v) => typeof v === 'boolean', buckle: (v) => typeof v === 'boolean', horn: (v) => typeof v === 'boolean',
};
function customiseDwarf(body) {
  const d = roster.dwarves.find((x) => x.id === body.id);
  if (!d) return false;
  // first name and surname, each typed or rolled; an empty one goes back to the generated part
  for (const key of ['firstName', 'lastName']) {
    if (typeof body[key] !== 'string') continue;
    const part = body[key].replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
    if (part) d[key] = part; else delete d[key];
    delete d.nameSeed; // an older way of keeping a rolled name: the two parts replace it
  }
  if (body.nameSeed === null) delete d.nameSeed;
  if (body.look === null) delete d.look;
  else if (body.look && typeof body.look === 'object') {
    const look = {};
    for (const [k, ok] of Object.entries(LOOK_FIELDS)) if (k in body.look && ok(body.look[k])) look[k] = body.look[k];
    if (Object.keys(look).length) d.look = look; else delete d.look;
  }
  rosterDirty = true;
  saveRoster(true);
  return true;
}

// --- day and night -------------------------------------------------------------
// When it is daylight in the mine: the work days and the daylight hours (one or more windows; the
// gaps between them, like a lunch break, are night). Saved next to the roster; null means the default.
const SETTINGS_FILE = path.join(path.dirname(ROSTER_FILE), 'settings.json');
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const hmMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
function cleanSchedule(sched) {
  if (!sched || typeof sched !== 'object' || !Array.isArray(sched.days) || !Array.isArray(sched.windows)) return null;
  const days = [...new Set(sched.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  const windows = [];
  for (const w of sched.windows.filter((w) => Array.isArray(w) && HM.test(w[0]) && HM.test(w[1]) && hmMin(w[0]) < hmMin(w[1]))
    .sort((a, b) => hmMin(a[0]) - hmMin(b[0])).slice(0, 8)) {
    if (!windows.length || hmMin(w[0]) > hmMin(windows[windows.length - 1][1])) windows.push([w[0], w[1]]);
  }
  return { days, windows };
}
const loadSchedule = () => cleanSchedule((readJson(SETTINGS_FILE) || {}).schedule);
let schedule = loadSchedule();
function saveSchedule(next) {
  schedule = next; // null: back to the default
  try {
    writeJson(SETTINGS_FILE, { schedule });
  } catch (err) {
    console.warn('could not save the settings:', err.message);
  }
}

function state(viewId, app) {
  const now = Date.now();
  const dir = path.join(CLAUDE_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { /* Claude Code not started yet */ }
  const sessions = [];
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const entry = sessionEntry(path.join(dir, file), now);
      if (entry) sessions.push(entry);
    } catch (err) {
      console.warn(`skipped ${file}:`, err.message); // one odd session file must not take the others down
    }
  }
  addAppMeta(sessions, now);
  addDriven(sessions);
  for (const s of sessions) { const p = projectOf(s.cwd); s.project = p.name; s.projectKey = p.key; s.projectRoot = p.root; s.projectColor = p.color; }
  for (const [file, t] of transcripts) if (now - t.used > CACHE_IDLE_MS) transcripts.delete(file);
  for (const [file, c] of chats) if (now - c.used > CACHE_IDLE_MS) chats.delete(file);
  const live = new Set(sessions.map((x) => x.id));
  for (const id of transcriptPaths.keys()) if (!live.has(id)) transcriptPaths.delete(id);
  liveSessions = new Set(sessions.map((s) => s.id));
  liveNames = new Map(sessions.map((s) => [s.id, s.name]));
  flushEndedCarts();
  for (const s of sessions) s.cart = cartTotal(roster.carts[s.id]);
  const crew = assignDwarves(sessions, now);
  lastCrew = new Map();
  for (const s of sessions) {
    const d = crew.get(s.id);
    s.dwarf = dwarfInfo(d);
    lastCrew.set(d.id, { id: s.id, name: s.name, status: s.status });
  }
  return { now, contextWindow: CONTEXT_WINDOW, sessions, usage: usageScan.summary, roster: roster.dwarves.length, schedule, ore: roster.ore, reporter: isReporter(viewId, app, now) };
}

// --- opening a session in the Claude desktop app --------------------------------
// Desktop sessions record their app-side id (hostSessionId, "local_…") in their session file. The Claude
// app opens one through claude://code/continue?session=local_…, the link it builds itself for its own
// "continue" entries. That link is not documented, so an app update could change it.
const HOST_ID = /^local_[A-Za-z0-9-]{1,64}$/;

function hostIdOf(sessionId) {
  const dir = path.join(CLAUDE_DIR, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return null; }
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    const s = readJson(path.join(dir, file));
    if (s && s.sessionId === sessionId && HOST_ID.test(String(s.hostSessionId)) && running(s)) return s.hostSessionId;
  }
  return null;
}

function openInClaude(hostId) {
  const url = 'claude://code/continue?session=' + hostId; // hostId matched HOST_ID, so no quoting issues
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', (err) => {
    console.warn('could not open the Claude app:', err.message);
  }).unref();
}

// --- subsessions --------------------------------------------------------------
// A desktop session can start another one (a "New task" card, a hand-off). The app records that in its own
// metadata for the new session, Claude-Data\<install>\claude-code-sessions\<a>\<b>\local_<id>.json, as
// spawnedFrom.sessionId: the parent's local_… id. That file is undocumented and has only been seen on
// Windows, so an app update could move it; without it every session is simply its own tunnel.
// The same file lists the session's pull requests (prs: [{ prNumber, state: 'OPEN' | 'MERGED' | … }]),
// which the app keeps up to date, so it is re-read when it changes.
const APP_DATA = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Claude-Data') : null;
const APP_DIRS_RECHECK_MS = 60 * 1000;
const APP_META_RECHECK_MS = 5 * 1000;
const appDirs = { list: [], at: 0 };
const appMeta = new Map(); // local_… id -> { file, mtimeMs, checked, parent, prs }

const subdirs = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)); }
  catch { return []; }
};
function appSessionDirs(now) {
  if (!APP_DATA || now - appDirs.at < APP_DIRS_RECHECK_MS) return appDirs.list;
  appDirs.at = now;
  appDirs.list = subdirs(APP_DATA).flatMap((install) => subdirs(path.join(install, 'claude-code-sessions')))
    .flatMap(subdirs);
  return appDirs.list;
}
const mtimeOf = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return null; } };
// how many pull requests the session has, and how many are open or merged (the app shows the count,
// green while any is open, purple once all are merged)
function prSummary(prs) {
  if (!Array.isArray(prs) || !prs.length) return null;
  const count = (state) => prs.filter((p) => p && p.state === state).length;
  return { count: prs.length, open: count('OPEN'), merged: count('MERGED') };
}
function appMetaOf(hostId, now) {
  let m = appMeta.get(hostId);
  if (m && now - m.checked < (m.file ? APP_META_RECHECK_MS : MISS_RETRY_MS)) return m;
  let file = m && m.file, mtimeMs = file && mtimeOf(file);
  if (m && file && mtimeMs === m.mtimeMs) { m.checked = now; return m; }
  if (!mtimeMs) { // not found yet, or moved: look for it again
    file = null;
    for (const dir of appSessionDirs(now)) {
      const f = path.join(dir, hostId + '.json');
      if ((mtimeMs = mtimeOf(f))) { file = f; break; }
    }
  }
  const meta = file && readJson(file);
  const from = meta && meta.spawnedFrom && meta.spawnedFrom.sessionId;
  m = {
    file: meta ? file : null, mtimeMs, checked: now,
    parent: HOST_ID.test(String(from)) && from !== hostId ? from : null,
    prs: meta ? prSummary(meta.prs) : null,
  };
  appMeta.set(hostId, m);
  return m;
}
// Each session gets parent: the id of the running session that started it, or null; and prs.
function addAppMeta(sessions, now) {
  const byHost = new Map(sessions.filter((s) => s.hostId).map((s) => [s.hostId, s.id]));
  for (const s of sessions) {
    const meta = s.hostId ? appMetaOf(s.hostId, now) : null;
    s.parent = (meta && meta.parent && byHost.get(meta.parent)) || null;
    s.prs = meta ? meta.prs : null;
    delete s.hostId;
  }
  for (const id of appMeta.keys()) if (!byHost.has(id)) appMeta.delete(id);
}

// /compact (and other slash commands) write nothing to the transcript until they finish: the entries for a
// manual compaction all land at once, about a minute later. So a session that turned busy after its last
// reply ended, and has written nothing since, is working outside the conversation, almost always compacting.
// Auto-compaction mid-turn looks like a quiet model call and cannot be told apart.
const OUTSIDE_CHAT_MS = 4000;
function busyOutsideChat(s, t, now) {
  const since = s.statusUpdatedAt || 0;
  return s.status === 'busy' && !!t && !!t.step.ended && t.at < since && now - since > OUTSIDE_CHAT_MS;
}

function sessionEntry(file, now) {
  const s = readJson(file);
  if (!s || typeof s.sessionId !== 'string' || titleCalls.has(s.sessionId) || !running(s)) return null;
  const cwd = typeof s.cwd === 'string' ? s.cwd : '';
  const transcript = transcriptPath(s.sessionId, cwd);
  const t = transcript ? readTranscript(transcript) : null;
  return {
      id: s.sessionId,
      pid: s.pid,
      name: sessionName(s, cwd),
      cwd,
      openable: HOST_ID.test(String(s.hostSessionId)), // a desktop-app session that "Open in Claude" can reach
      hostId: HOST_ID.test(String(s.hostSessionId)) ? s.hostSessionId : null, // replaced by parent and prs in addAppMeta
      status: s.status || 'unknown',
      since: s.statusUpdatedAt || s.updatedAt || s.startedAt || now,
      startedAt: s.startedAt || 0,
      model: t ? t.model : '',
      pricing: pricing(t && t.model, t && t.speed),
      tokens: tokensOf(t),
      contextWindow: contextWindowOf(t && t.model, t && t.context),
      prompt: t ? t.prompt : '',
      toolCalls: t ? t.toolCalls : 0,
      // when the last turn happened (survives app restarts, unlike statusUpdatedAt) and whether it asked you something
      turn: t ? { at: t.lastTurnAt || null, asked: askedYou(t) } : null,
      activity: busyOutsideChat(s, t, now) ? { at: s.statusUpdatedAt, kind: 'compacting' } : activityOf(t),
      feed: t ? t.tools.slice(-FEED_SEND).reverse() : [], // newest first
      agents: transcript ? listAgents(transcript, now) : [],
      jobs: jobsOf(t, s.startedAt || 0), // background jobs still running (see jobOf)
  };
}

// --- plan usage ------------------------------------------------------------------
// The plan's 5-hour and weekly limits, as the Claude app's "Your usage limits" card shows them. The real
// figures come with each reply in a session Dwarfwatch runs (a rate_limit_event: see takeLiveReading) or
// are typed in; between readings they are estimated: every reply in every local transcript of the past
// week, priced at list price per model, summed over the current 5-hour and weekly windows, and scaled by
// the last reading (usage-calibration.json: percent and reset time of each window, plus when they were
// read). Usage from other devices or claude.ai in a browser is not in the local logs, and list prices are
// not how the plan counts each model, so the estimate drifts; the next reading puts it right.
// The file lives with the roster, so a new release unzipped somewhere else keeps it. It used to sit next to
// server.js: one found there is copied over on start (and left where it was).
const fsp = fs.promises;
const CALIBRATION_FILE = process.env.DWARFWATCH_CALIBRATION || path.join(path.dirname(ROSTER_FILE), 'usage-calibration.json');
function bringOverCalibration() {
  const old = path.join(__dirname, 'usage-calibration.json');
  if (process.env.DWARFWATCH_CALIBRATION || fs.existsSync(CALIBRATION_FILE) || !fs.existsSync(old)) return;
  try {
    fs.mkdirSync(path.dirname(CALIBRATION_FILE), { recursive: true });
    fs.copyFileSync(old, CALIBRATION_FILE);
    console.log(`moved the usage calibration to ${CALIBRATION_FILE}; edit it there from now on`);
  } catch (err) { console.warn('could not copy the usage calibration:', err.message); }
}
const HOUR = 3600 * 1000, FIVE_HOURS = 5 * HOUR, WEEK = 7 * 24 * HOUR;
const usageScan = { files: new Map(), busy: false, summary: null, complete: false };

function replyCost(model, u) {
  const p = pricing(model, u.speed);
  if (p.input == null) return 0;
  const fresh = u.input_tokens || 0, written = u.cache_creation_input_tokens || 0, read = u.cache_read_input_tokens || 0;
  const long = LONG_PRICES[modelKey(model)];
  const [inPrice, outPrice] = long && fresh + written + read > long.over ? long.price : [p.input, p.output];
  return ((fresh + written * 1.25 + read * 0.1) * inPrice + (u.output_tokens || 0) * outPrice) / 1e6;
}

async function scanUsageFile(file) {
  const st = await fsp.stat(file);
  let u = usageScan.files.get(file);
  if (!u || st.size < u.offset) { u = { offset: 0, rest: null, replies: new Map(), mtime: 0, ...ledgerFileOf(file) }; usageScan.files.set(file, u); }
  u.mtime = st.mtimeMs;
  if (st.size <= u.offset) return;
  const fh = await fsp.open(file, 'r');
  try {
    while (u.offset < st.size) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, st.size - u.offset));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, u.offset);
      if (!bytesRead) break;
      u.offset += bytesRead;
      const buf = u.rest ? Buffer.concat([u.rest, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const end = buf.lastIndexOf(10);
      if (end < 0) { u.rest = Buffer.from(buf); continue; }
      u.rest = end + 1 < buf.length ? Buffer.from(buf.subarray(end + 1)) : null;
      for (const line of buf.toString('utf8', 0, end).split('\n')) {
        if (line.startsWith('{"type":"api-request')) continue;
        // a reply's usage; for the ledger's name of the session also its title, or else its first prompt
        const wantTitle = line.includes('"custom-title"'), wantPrompt = !u.prompt && !u.sub && line.includes('"type":"user"');
        if (!line.includes('"usage"') && !wantTitle && !wantPrompt) continue;
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        if (!d || typeof d !== 'object') continue;
        if (d.type === 'custom-title' && typeof d.customTitle === 'string') { u.title = shortName(d.customTitle); continue; }
        if (d.type === 'user') {
          const um = !u.prompt && !d.isMeta && (!d.origin || d.origin.kind === 'human') && d.message;
          const text = um && typeof um.content === 'string' ? um.content : '';
          if (text && !NOT_A_PROMPT.test(text) && !INTERRUPTED.test(text)) u.prompt = clip(text, 80);
          continue;
        }
        const m = d.type === 'assistant' && d.message;
        if (!m || !m.usage || !m.id || m.model === '<synthetic>') continue;
        if (!u.cwd && typeof d.cwd === 'string') u.cwd = d.cwd;
        const at = Date.parse(d.timestamp) || 0, cost = replyCost(m.model, m.usage);
        const input = (m.usage.input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0) + (m.usage.cache_read_input_tokens || 0);
        const output = m.usage.output_tokens || 0;
        const seen = u.replies.get(m.id); // one reply is written as several entries: count it once
        if (!seen) u.replies.set(m.id, { at, cost, model: m.model || '', input, output, priced: pricing(m.model, m.usage.speed).input != null });
        else Object.assign(seen, { cost: Math.max(cost, seen.cost), input: Math.max(input, seen.input), output: Math.max(output, seen.output) });
      }
      await new Promise((r) => setImmediate(r)); // let polls through while a big file is read
    }
  } finally {
    await fh.close();
  }
}

async function recentTranscripts(since) {
  const out = [];
  const projects = path.join(CLAUDE_DIR, 'projects');
  let dirs = [];
  try { dirs = await fsp.readdir(projects); } catch { return out; }
  for (const dir of dirs) {
    const base = path.join(projects, dir);
    let names = [];
    try { names = await fsp.readdir(base); } catch { continue; }
    for (const name of names) {
      const full = path.join(base, name);
      if (name.endsWith('.jsonl')) out.push(full);
      else if (!name.includes('.')) { // a session folder: its subagents
        try { for (const sub of await fsp.readdir(path.join(full, 'subagents'))) if (sub.endsWith('.jsonl')) out.push(path.join(full, 'subagents', sub)); } catch { /* none */ }
      }
    }
  }
  const fresh = [];
  for (const f of out) { try { if ((await fsp.stat(f)).mtimeMs >= since) fresh.push(f); } catch { /* gone */ } }
  return fresh;
}

function costBetween(from, to) {
  let sum = 0;
  for (const u of usageScan.files.values()) for (const r of u.replies.values()) if (r.at >= from && r.at < to) sum += r.cost;
  return sum;
}

function firstReplyAfter(t) {
  let first = Infinity;
  for (const u of usageScan.files.values()) for (const r of u.replies.values()) if (r.at >= t && r.at < first) first = r.at;
  return first === Infinity ? null : first;
}

// --- the ledger ------------------------------------------------------------------
// Tokens and cost per project and per session, today or over the last 7 days, from the replies the usage
// scan has already read (so nothing more is read for it). Cost is at API list prices, like the pickaxe
// tiers: a measure of how heavy the work was, not what a Pro or Max plan bills. A subagent's replies count
// for the session that started it. Days start at local midnight on this machine.
const LEDGER_TOP = 10;
let liveNames = new Map(); // running sessions' names, from the latest state()

// projects/<folder>/<id>.jsonl is a session; projects/<folder>/<id>/subagents/<name>.jsonl one of its subagents
function ledgerFileOf(file) {
  const parts = file.split(/[\\/]/);
  const sub = parts[parts.length - 2] === 'subagents';
  return { session: sub ? parts[parts.length - 3] : path.basename(file, '.jsonl'), sub, cwd: null, title: '', prompt: '' };
}

const startOfDay = (t, back = 0) => { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - back); return d.getTime(); };

function ledger(range, now = Date.now()) {
  const week = range === 'week';
  const from = startOfDay(now, week ? 6 : 0);
  const blank = () => ({ cost: 0, input: 0, output: 0, replies: 0, unpriced: 0 });
  const add = (a, r) => { a.cost += r.cost; a.input += r.input; a.output += r.output; a.replies++; if (!r.priced) a.unpriced++; };
  const total = blank(), sessions = new Map();
  const days = week ? Array.from({ length: 7 }, (_, i) => ({ from: startOfDay(now, 6 - i), cost: 0 })) : [];
  for (const u of usageScan.files.values()) {
    for (const r of u.replies.values()) {
      if (r.at < from || r.at > now) continue;
      add(total, r);
      let s = sessions.get(u.session);
      if (!s) { s = { id: u.session, ...blank(), sub: 0, last: 0, cwd: null, title: '', prompt: '', models: new Map() }; sessions.set(u.session, s); }
      add(s, r);
      if (u.sub) s.sub += r.cost;
      s.last = Math.max(s.last, r.at);
      s.models.set(r.model, (s.models.get(r.model) || 0) + r.cost + r.output / 1e9); // by cost; tokens break ties when unpriced
      for (let i = days.length - 1; i >= 0; i--) if (r.at >= days[i].from) { days[i].cost += r.cost; break; }
    }
    const s = sessions.get(u.session);
    if (s && !u.sub) { s.cwd = u.cwd || s.cwd; s.title = u.title || s.title; s.prompt = u.prompt || s.prompt; }
    else if (s && !s.cwd) s.cwd = u.cwd;
  }
  const projects = new Map();
  for (const s of sessions.values()) {
    const key = s.cwd || '';
    let p = projects.get(key);
    if (!p) { p = { cwd: s.cwd, name: s.cwd ? path.basename(s.cwd) || s.cwd : 'Unknown folder', ...blank(), sessions: 0 }; projects.set(key, p); }
    for (const k of ['cost', 'input', 'output', 'replies', 'unpriced']) p[k] += s[k];
    p.sessions++;
  }
  const cents = (n) => Math.round(n * 1e4) / 1e4;
  const byCost = (a, b) => b.cost - a.cost || b.output - a.output;
  const top = [...sessions.values()].sort(byCost).slice(0, LEDGER_TOP).map((s) => ({
    id: s.id, name: liveNames.get(s.id) || nameOf(s.id) || s.title || s.prompt || 'Session ' + s.id.slice(0, 8),
    cwd: s.cwd, project: s.cwd ? path.basename(s.cwd) || s.cwd : '',
    model: [...s.models].sort((a, b) => b[1] - a[1])[0][0], cost: cents(s.cost), sub: cents(s.sub),
    input: s.input, output: s.output, replies: s.replies, unpriced: s.unpriced, last: s.last, live: liveSessions.has(s.id),
  }));
  return {
    range: week ? 'week' : 'today', from, now, scanned: usageScan.files.size > 0,
    total: { ...total, cost: cents(total.cost), sessions: sessions.size },
    days: days.map((d) => ({ ...d, cost: cents(d.cost) })),
    projects: [...projects.values()].sort(byCost).map((p) => ({ ...p, cost: cents(p.cost) })),
    sessions: top,
  };
}

// Turns the calibration into current percentages. Windows roll forward from the calibrated reset times:
// the weekly one every 7 days; a 5-hour one starts with the first reply after the previous one ended.
function usageSummary(now, complete) {
  const cal = readJson(CALIBRATION_FILE);
  if (!cal || !cal.fiveHour || !cal.weekly) return null;
  const measured = Date.parse(cal.measuredAt);
  let changed = false;
  for (const [key, span] of [['fiveHour', FIVE_HOURS], ['weekly', WEEK]]) {
    const w = cal[key];
    // A capacity is worked out once per reading (capacityFrom: the measuredAt it came from), so new
    // numbers typed over an old reading are used instead of the capacity saved from it. Files from
    // before capacityFrom keep their capacity, which is taken to be from the reading they hold.
    if (w.capacity && w.capacityFrom === undefined) { w.capacityFrom = cal.measuredAt; changed = true; }
    if ((!w.capacity || w.capacityFrom !== cal.measuredAt) && w.percent > 0 && (!w.capacity || w.percent >= CAPACITY_MIN_PERCENT)) {
      // Saved for good, so only from a scan that read every transcript (a locked file would make it too
      // small and every later percentage too high), and never zero (no replies in that window yet).
      const capacity = costBetween(Date.parse(w.resetsAt) - span, measured) / (w.percent / 100);
      if (!complete || !(capacity > 0)) return null;
      w.capacity = capacity;
      w.capacityFrom = cal.measuredAt;
      changed = true;
    }
  }
  if (changed) { try { writeJson(CALIBRATION_FILE, cal, 2); } catch { /* keep in memory */ } }

  const { weekStart, weekEnd, fiveStart, fiveEnd } = usageWindows(cal, now);
  const weekly = { percent: Math.round(usedSince(cal, 'weekly', weekStart, now)), resetsAt: new Date(weekEnd).toISOString() };
  const fiveHour = fiveStart === null ? { percent: 0, resetsAt: null }
    : { percent: Math.round(usedSince(cal, 'fiveHour', fiveStart, now)), resetsAt: new Date(fiveEnd).toISOString() };
  return { estimated: true, live: isLive(cal, now), plan: cal.plan || '', calibratedAt: cal.measuredAt, fiveHour, weekly };
}

// The percentage of a window used by now. When the reading was taken in this window, it is the reading's
// percentage plus what the transcripts add since, so it stays right however far off the scale is; otherwise
// it is all estimated from the transcripts.
function usedSince(cal, key, start, now) {
  const measured = Date.parse(cal.measuredAt), w = cal[key];
  if (measured >= start && measured <= now) return w.percent + costBetween(measured, now) / w.capacity * 100;
  return costBetween(start, now) / w.capacity * 100;
}

// --- real readings from the sessions Dwarfwatch runs ------------------------------
// After each reply the CLI sends a rate_limit_event with the plan's windows as the Claude app shows them
// (rate_limit_info.unifiedWindows: five_hour and seven_day, each with utilization 0..1 and resetsAt in
// seconds). Each one becomes the reading (source "live"), so the meters are right whenever a session
// Dwarfwatch runs has replied lately, and the scale is worked out again from it for the time in between.
// Written at most once a minute unless a number changed.
const LIVE_MS = 15 * 60 * 1000; // a live reading this recent is shown as the real figure
const CAPACITY_MIN_PERCENT = 10; // a smaller reading says too little about a window's size to rescale it
const isLive = (cal, now) => cal.source === 'live' && now - Date.parse(cal.measuredAt) < LIVE_MS;
let liveWritten = { key: '', at: 0 };
function liveReading(info, now = Date.now()) {
  const w = info && info.unifiedWindows;
  const win = (x) => x && Number.isFinite(x.utilization) && Number.isFinite(x.resetsAt)
    ? { percent: x.utilization * 100, resetsAt: new Date(x.resetsAt * 1000).toISOString() } : null;
  const fiveHour = win(w && w.five_hour), weekly = win(w && w.seven_day);
  if (!fiveHour || !weekly) return null;
  const r = cleanReading({ fiveHour, weekly }, now);
  return r.error ? null : { ...r, source: 'live' };
}
function takeLiveReading(info, now = Date.now()) {
  const r = liveReading(info, now);
  if (!r) return false;
  const key = JSON.stringify([r.fiveHour.percent, r.fiveHour.resetsAt, r.weekly.percent, r.weekly.resetsAt]);
  if (key === liveWritten.key && now - liveWritten.at < 60 * 1000) return false;
  try { writeJson(CALIBRATION_FILE, r, 2); } catch (err) { console.warn('could not save the live usage reading:', err.message); return false; }
  liveWritten = { key, at: now };
  usageScan.summary = usageSummary(now, usageScan.complete) || usageScan.summary; // from the replies already read
  return true;
}

// The windows running at now: the weekly one (rolled forward from its reset time), and the 5-hour one
// (fiveStart null when none is running, as nothing has been used since the last one ended).
function usageWindows(cal, now) {
  let weekEnd = Date.parse(cal.weekly.resetsAt);
  while (weekEnd <= now) weekEnd += WEEK;
  let fiveEnd = Date.parse(cal.fiveHour.resetsAt), fiveStart = fiveEnd - FIVE_HOURS;
  while (fiveEnd <= now) {
    const next = firstReplyAfter(fiveEnd);
    if (next === null || next > now) { fiveStart = null; break; }
    fiveStart = next; fiveEnd = next + FIVE_HOURS;
  }
  return { weekStart: weekEnd - WEEK, weekEnd, fiveStart, fiveEnd };
}

// --- the Usage panel ---------------------------------------------------------------
// More than the meters: when each window started, a forecast for its end, the week day by day, and the
// sessions using the 5-hour window. Percentages have one decimal. The forecast goes on at a recent rate: for
// the 5-hour window the last hour's (or the window's so far, in its first hour), for the week the week's so
// far; fullAt is when it would reach 100% at that rate, if that comes before the reset. ready is false
// until there is a reading with sizes worked out (see usageSummary).
const USAGE_SESSIONS_MAX = 8;
function usageDetail(now = Date.now(), cal = readJson(CALIBRATION_FILE)) {
  if (!cal || !cal.fiveHour || !cal.weekly || !(cal.fiveHour.capacity > 0) || !(cal.weekly.capacity > 0)) return { ready: false, calibrated: !!(cal && cal.fiveHour) };
  const { weekStart, weekEnd, fiveStart, fiveEnd } = usageWindows(cal, now);
  const one = (x) => Math.round(x * 10) / 10;
  const iso = (t) => new Date(t).toISOString();
  const forecast = (used, perMs, end) => {
    const atReset = used + Math.max(0, perMs) * (end - now);
    return atReset >= 100 && perMs > 0 ? { atReset: one(atReset), fullAt: iso(now + Math.max(0, 100 - used) / perMs) } : { atReset: one(atReset) };
  };
  const weekUsed = usedSince(cal, 'weekly', weekStart, now);
  const weekly = { percent: one(weekUsed), startedAt: iso(weekStart), resetsAt: iso(weekEnd),
    forecast: forecast(weekUsed, weekUsed / Math.max(1, now - weekStart), weekEnd) };
  let fiveHour = { percent: 0, startedAt: null, resetsAt: null, forecast: null };
  if (fiveStart !== null) {
    const used = usedSince(cal, 'fiveHour', fiveStart, now);
    const from = Math.max(fiveStart, now - HOUR);
    const recent = costBetween(from, now) / cal.fiveHour.capacity * 100;
    fiveHour = { percent: one(used), startedAt: iso(fiveStart), resetsAt: iso(fiveEnd), forecast: forecast(used, recent / Math.max(1, now - from), fiveEnd) };
  }
  // the week by local day: the share of the weekly limit used each day (the first and last only partly in it)
  const days = [];
  for (let d = startOfDay(weekStart); d < now; ) {
    const next = new Date(d); next.setDate(next.getDate() + 1);
    days.push({ day: iso(d), percent: one(costBetween(Math.max(d, weekStart), Math.min(next.getTime(), now)) / cal.weekly.capacity * 100) });
    d = next.getTime();
  }
  // the sessions with replies in the 5-hour window, by their share of it (a subagent's count for its session)
  const bySession = new Map();
  if (fiveStart !== null) {
    for (const u of usageScan.files.values()) {
      for (const r of u.replies.values()) {
        if (r.at < fiveStart || r.at > now) continue;
        let s = bySession.get(u.session);
        if (!s) { s = { id: u.session, cost: 0, models: new Map(), cwd: null, title: '', prompt: '' }; bySession.set(u.session, s); }
        s.cost += r.cost;
        s.models.set(r.model, (s.models.get(r.model) || 0) + r.cost + r.output / 1e9);
      }
      const s = bySession.get(u.session);
      if (s && (!u.sub || !s.cwd)) { s.cwd = u.cwd || s.cwd; if (!u.sub) { s.title = u.title || s.title; s.prompt = u.prompt || s.prompt; } }
    }
  }
  const sessions = [...bySession.values()].filter((s) => s.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, USAGE_SESSIONS_MAX).map((s) => ({
    id: s.id, name: liveNames.get(s.id) || nameOf(s.id) || s.title || s.prompt || 'Session ' + s.id.slice(0, 8),
    project: s.cwd ? projectOf(s.cwd).name : '', model: [...s.models].sort((a, b) => b[1] - a[1])[0][0],
    percent: one(s.cost / cal.fiveHour.capacity * 100), live: liveSessions.has(s.id),
  }));
  return { ready: true, live: isLive(cal, now), plan: cal.plan || '', calibratedAt: cal.measuredAt, now: iso(now), fiveHour, weekly, days, sessions };
}

// A reading typed into the settings panel: the percentages and reset times the Claude app shows now. It
// replaces the file's reading (its plan is kept) and is dated now; each window keeps the scale worked out
// from the last reading, so a 0% window (one that just reset) still has one. null when it is not a
// reading, as { error } when it can't be used.
function cleanReading(body, now) {
  const cal = readJson(CALIBRATION_FILE) || {};
  const out = { plan: typeof cal.plan === 'string' ? cal.plan : '', measuredAt: new Date(now).toISOString() };
  for (const [key, span, name] of [['fiveHour', FIVE_HOURS, '5-hour'], ['weekly', WEEK, 'weekly']]) {
    const w = body && body[key];
    const percent = w && Number(w.percent), resets = w && Date.parse(w.resetsAt);
    if (!w || !Number.isFinite(percent) || percent < 0 || percent > 100) return { error: `Type the ${name} limit's percentage (0 to 100).` };
    if (!Number.isFinite(resets) || resets <= now || resets > now + span + HOUR) return { error: `The ${name} limit's reset time isn't within its window.` };
    const old = cal[key] || {};
    if (percent === 0 && !old.capacity) return { error: `The ${name} limit is at 0%, which says nothing about its size yet; take a reading once it is above 0%.` };
    out[key] = { percent: Math.round(percent * 10) / 10, resetsAt: new Date(resets).toISOString(),
      ...(old.capacity ? { capacity: old.capacity, capacityFrom: old.capacityFrom } : {}) };
  }
  return out;
}

async function refreshUsage() {
  if (usageScan.busy) return;
  usageScan.busy = true;
  try {
    const since = Date.now() - WEEK - 6 * HOUR;
    const files = await recentTranscripts(since);
    let complete = true;
    for (const f of files) { try { await scanUsageFile(f); } catch { complete = false; /* locked or gone: next time */ } }
    for (const [f, u] of usageScan.files) if (u.mtime < since) usageScan.files.delete(f);
    usageScan.complete = complete;
    usageScan.summary = usageSummary(Date.now(), complete) || usageScan.summary;
  } catch (err) {
    console.warn('usage estimate failed:', err.message);
  } finally {
    usageScan.busy = false;
  }
}

// --- http --------------------------------------------------------------------

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/mine.js': ['mine.js', 'text/javascript; charset=utf-8'],
  '/page-lib.js': ['page-lib.js', 'text/javascript; charset=utf-8'],
  '/vendor/dockview-core.min.js': ['vendor/dockview-core.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/highlight.min.js': ['vendor/highlight.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.js': ['vendor/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm-addon-fit.js': ['vendor/xterm-addon-fit.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['vendor/xterm.css', 'text/css; charset=utf-8'],
};

const createServer = () => http.createServer((req, res) => {
  // Loopback only, and refuse foreign Host headers (DNS rebinding).
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  if (host !== 'localhost' && host !== '127.0.0.1') { res.writeHead(403).end(); return; }

  const url = req.url.split('?')[0];
  if (url === '/api/open') {
    // POST with a custom header: a page on another site can't send that without a CORS preflight,
    // which this server never approves, so only Dwarfwatch's own page can open sessions.
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1') { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 200) req.destroy(); });
    req.on('end', () => {
      const hostId = hostIdOf(body.trim());
      if (!hostId) { res.writeHead(404).end(); return; }
      openInClaude(hostId);
      res.writeHead(204).end();
    });
    return;
  }
  if (url.startsWith('/api/session/')) {
    // Starting and steering sessions runs code on this machine, so these only come from Dwarfwatch's own
    // page: a POST with the custom header (another site cannot send it without a CORS preflight, which
    // this server never approves), from our own origin when the browser says which, on our own Host
    // (checked above, against DNS rebinding).
    const action = url.slice('/api/session/'.length);
    const actions = {
      start: async (b) => { const problem = await cliProblem(); return problem ? { error: problem } : driveStart(b); },
      send: (b) => ({ error: driveSend(b) }),
      answer: (b) => ({ error: driveAnswer(b) }),
      stop: (b) => ({ error: driveStop(b) }),
      end: (b) => ({ error: driveEnd(b) }),
      settings: (b) => ({ error: driveSettings(b) }),
      files: (b) => ({ error: driveFiles(b) }), // a rewind's files: { id, restore: true to put them back, else keep }
      task: (b) => ({ error: driveTask(b) }), // stop a background task: { id, task }
      background: driveBackground, // send what Claude waits on to the background: { id, task? }
      unqueue: driveUnqueue, // take back a message waiting its turn: { id, message } -> { text, images }
      'send-now': driveSendNow, // a message waiting its turn goes now: { id, message } -> { how }
      mcp: async (b) => ({ error: await driveMcp(b) }), // an MCP server: { id, server, op: enable, disable or reconnect }
      'mcp-auth': driveMcpAuth, // sign in to an MCP server: { id, server } -> { url, back }
      side: driveSide, // a side question: { id, question, history } -> { answer }
      rename: (b) => ({ error: renameSession(b) }),
      project: (b) => ({ error: updateProject(b) }), // name or colour a project: { id: its key, name?, color? }
      archive: (b) => ({ error: archiveSession(b) }),
    };
    if (!Object.hasOwn(actions, action)) { res.writeHead(404).end(); return; }
    const origin = req.headers.origin;
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1' || (origin && origin !== 'http://' + req.headers.host)) {
      res.writeHead(403).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; if (body.length > DRIVE_BODY_MAX) req.destroy(); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (!data || typeof data !== 'object' || (action !== 'start' && typeof data.id !== 'string')) { res.writeHead(400).end(); return; }
      Promise.resolve(actions[action](data)).then((out) => {
        res.writeHead(out.error ? 409 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(out.error ? { error: out.error } : out));
      }, (err) => { console.error(action + ' failed:', err); res.writeHead(500).end(); });
    });
    return;
  }
  if (url === '/api/cli' && req.method === 'GET') {
    // ?fresh=1 asks again now (the page's "Check again"); { found, version, loggedIn, problem }
    const fresh = new URL(req.url, 'http://localhost').searchParams.get('fresh') === '1';
    checkCli(fresh).then((cli) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...cli, problem: !cli.found ? CLI_MISSING : cli.loggedIn === false ? CLI_LOGGED_OUT : '', defaultModel: defaultModel() }));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/usage' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(usageDetail()));
    return;
  }
  if (url === '/api/ledger' && req.method === 'GET') {
    const range = new URL(req.url, 'http://localhost').searchParams.get('range');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(ledger(range)));
    return;
  }
  if (url === '/api/recent' && req.method === 'GET') {
    // ?all=1 lists every session, not just the latest; ?archived=1 the archived ones instead
    const q = new URL(req.url, 'http://localhost').searchParams;
    const all = q.get('all') === '1';
    recentSessions(all ? Infinity : undefined, { archived: q.get('archived') === '1' }).then((list) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ sessions: list }));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/projects' && req.method === 'GET') {
    knownProjects().then((list) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ projects: list }));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/folder' && req.method === 'GET') {
    // ?at=<a project's root or a session's folder>
    const q = new URL(req.url, 'http://localhost').searchParams;
    folderOf(q.get('at')).then((f) => {
      if (!f) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Dwarfwatch does not know that folder.' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(f));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/folder/file' && req.method === 'GET') {
    // ?at=<as above>&path=<relative to the folder shown>[&from=<where a renamed file was>]
    const q = new URL(req.url, 'http://localhost').searchParams;
    folderFile(q.get('at'), q.get('path'), q.get('from') || '').then((f) => {
      if (!f) { res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'Not a file in a folder Dwarfwatch knows.' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(f));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/chat' && req.method === 'GET') {
    // ?id=<session id>&v=<version the page has>; read-only, like /api/state
    const q = new URL(req.url, 'http://localhost').searchParams;
    const v = q.get('v');
    chatOf(String(q.get('id') || ''), v === null || v === '' ? null : Number(v)).then((chat) => {
      if (!chat) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(chat));
    }, (err) => {
      console.error('chat failed:', err);
      res.writeHead(500).end();
    });
    return;
  }
  if (url === '/api/chat/patch' && req.method === 'GET') {
    // ?id=<session>&g=<chat gen>&n=<message>: a finished Edit or Write's patch, when you open it in the chat
    const q = new URL(req.url, 'http://localhost').searchParams;
    chatPatch(String(q.get('id') || ''), Number(q.get('g')), Number(q.get('n'))).then((patch) => {
      if (!patch) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(patch));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/chat/commands' && req.method === 'GET') {
    // ?id=<session>: what can be typed with a / in a session Dwarfwatch runs (empty until the CLI has said)
    const d = drivers.get(String(new URL(req.url, 'http://localhost').searchParams.get('id') || ''));
    if (!d) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ commands: d.commands || [] }));
    return;
  }
  if (url === '/api/chat/files' && req.method === 'GET') {
    // ?id=<session>&q=<typed after @>: files in the folder of a session Dwarfwatch runs, for @ suggestions
    const q = new URL(req.url, 'http://localhost').searchParams;
    const d = drivers.get(String(q.get('id') || ''));
    if (!d || !isDir(d.cwd)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ files: rankFiles(filesOf(d.cwd), String(q.get('q') || '').slice(0, 200)) }));
    return;
  }
  if ((url === '/api/chat/rules' || url === '/api/chat/context') && req.method === 'GET') {
    // ?id=<session>: a running session's permission rules (see rulesOf), or what fills its context (contextOf)
    const q = new URL(req.url, 'http://localhost').searchParams;
    const d = drivers.get(String(q.get('id') || ''));
    if (!d || d.ended) { res.writeHead(404).end(); return; }
    (url === '/api/chat/rules' ? permissionRules(d) : contextUsage(d)).then((out) => {
      res.writeHead(out.error ? 409 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url === '/api/chat/mcp' && req.method === 'GET') {
    // ?id=<session>: a running session's MCP servers (see mcpServersOf)
    const q = new URL(req.url, 'http://localhost').searchParams;
    const d = drivers.get(String(q.get('id') || ''));
    if (!d || d.ended) { res.writeHead(404).end(); return; }
    mcpStatus(d).then((out) => {
      res.writeHead(out.error ? 409 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url === '/api/chat/diff' && req.method === 'GET') {
    // ?id=<session>: everything changed in a running session's folder (see sessionDiff)
    const q = new URL(req.url, 'http://localhost').searchParams;
    const d = drivers.get(String(q.get('id') || ''));
    if (!d || d.ended) { res.writeHead(404).end(); return; }
    sessionDiff(d).then((out) => {
      res.writeHead(out.error ? 409 : 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url === '/api/chat/task-output' && req.method === 'GET') {
    // ?id=<session>&task=<task id>: the end of a background shell or Monitor task's output
    const q = new URL(req.url, 'http://localhost').searchParams;
    const d = drivers.get(String(q.get('id') || ''));
    if (!d || d.ended) { res.writeHead(404).end(); return; }
    taskOutput(d, String(q.get('task') || '')).then((out) => {
      if (!out) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url === '/api/chat/output' && req.method === 'GET') {
    // ?id=<session>&g=<chat gen>&n=<message>: what a finished tool call returned, when you open it in the chat
    const q = new URL(req.url, 'http://localhost').searchParams;
    chatOutput(String(q.get('id') || ''), Number(q.get('g')), Number(q.get('n'))).then((out) => {
      if (!out) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/chat/widget' && req.method === 'GET') {
    // ?id=<session>&g=<chat gen>&n=<message>: a chart Claude drew, for the chat panel's <iframe>; not for other
    // sites, and sandboxed by its CSP (see widgetPage)
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') { res.writeHead(403).end(); return; }
    const q = new URL(req.url, 'http://localhost').searchParams;
    chatWidget(String(q.get('id') || ''), Number(q.get('g')), Number(q.get('n'))).then((page) => {
      if (!page) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': WIDGET_CSP,
        'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(page);
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/chat/image' && req.method === 'GET') {
    // ?id=<session>&g=<chat gen>&n=<message>&i=<image>, for the chat panel's <img>; not for other sites
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') { res.writeHead(403).end(); return; }
    const q = new URL(req.url, 'http://localhost').searchParams;
    chatImage(String(q.get('id') || ''), Number(q.get('g')), Number(q.get('n')), Number(q.get('i'))).then((img) => {
      if (!img) { res.writeHead(404).end(); return; }
      // the same gen, message and index always mean the same image
      res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      res.end(img.body);
    }, () => res.writeHead(500).end());
    return;
  }
  if (url === '/api/roster' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ dwarves: rosterList() }));
    return;
  }
  if (url === '/api/dwarf') {
    // same guard as /api/open: only Dwarfwatch's own page can send this custom header
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1') { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (!data || typeof data.id !== 'string' || !customiseDwarf(data)) { res.writeHead(404).end(); return; }
      res.writeHead(204).end();
    });
    return;
  }
  if (url === '/api/ore') {
    // same guard as /api/open: only Dwarfwatch's own page can send this custom header
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1') { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 200) req.destroy(); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const ok = data && data.op === 'mine' ? mineOre(data) : data && data.op === 'haul' ? haulOre(data) : false;
      res.writeHead(ok ? 204 : 400).end();
    });
    return;
  }
  if (url === '/api/calibration') {
    // same guard as /api/settings; body { fiveHour: { percent, resetsAt }, weekly: { ... } }, or { off: true }
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1') { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 2000) req.destroy(); });
    req.on('end', async () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
      try {
        if (data && data.off === true) {
          fs.rmSync(CALIBRATION_FILE, { force: true });
          usageScan.summary = null;
          reply(200, { usage: null });
          return;
        }
        const reading = cleanReading(data, Date.now());
        if (reading.error) { reply(409, reading); return; }
        writeJson(CALIBRATION_FILE, reading, 2);
        usageScan.summary = null; // worked out again from the new reading
        for (let i = 0; i < 300 && usageScan.busy; i++) await new Promise((r) => setTimeout(r, 100)); // a scan under way would skip ours
        await refreshUsage();
        reply(200, { usage: usageScan.summary });
      } catch (err) {
        console.warn('could not save the usage reading:', err.message);
        reply(500, { error: 'Could not save the reading.' });
      }
    });
    return;
  }
  if (url === '/api/about' && req.method === 'GET') {
    // the settings panel's About: Dwarfwatch's version (from package.json) and where it keeps its data
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ version: (readJson(path.join(__dirname, 'package.json')) || {}).version || '', dataDir: path.dirname(ROSTER_FILE) }));
    return;
  }
  if (url === '/api/settings') {
    // same guard as /api/open; body { schedule: { days, windows } } or { schedule: null } for the default
    if (req.method !== 'POST' || req.headers['x-dwarfwatch'] !== '1') { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 2000) req.destroy(); });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (!data || !('schedule' in data)) { res.writeHead(400).end(); return; }
      const next = data.schedule === null ? null : cleanSchedule(data.schedule);
      if (data.schedule !== null && !next) { res.writeHead(400).end(); return; }
      saveSchedule(next);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ schedule }));
    });
    return;
  }
  if (url === '/api/state') {
    let body;
    try {
      const q = new URL(req.url, 'http://localhost').searchParams;
      body = JSON.stringify(state(String(q.get('view') || '').slice(0, 64), q.get('app') === '1' ? 1 : 0));
    } catch (err) {
      console.error('state failed:', err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: String((err && err.message) || err) }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } else if (STATIC[url]) {
    const [file, type] = STATIC[url];
    fs.readFile(path.join(__dirname, file), (err, body) => {
      if (err) { res.writeHead(500).end(file + ' missing'); return; }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(body);
    });
  } else {
    res.writeHead(404).end();
  }
});

// --- start -------------------------------------------------------------------
// Everything with side effects (old data copied over, timers, signal handlers, the port) happens here,
// so the tests can load this file without starting a server.

function start() {
  if (bringOverOldData()) { Object.assign(roster, loadRoster()); schedule = loadSchedule(); }
  bringOverCalibration();
  process.on('exit', () => { saveRoster(true); endAllDrivers(); }); // sessions it runs end with it
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveRoster(true); process.exit(0); });
  refreshUsage();
  setInterval(refreshUsage, 30 * 1000);
  setInterval(sleepIdle, 60 * 1000);
  createServer().on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    // Exit code 2 tells the overlay app the port is taken, so it can say so instead of waiting forever.
    console.error(`Port ${PORT} is already in use. Is Dwarfwatch already running? Otherwise set PORT to a free port.`);
    process.exit(2);
  }).listen(PORT, '127.0.0.1', () => {
    console.log(`Dwarfwatch running at http://localhost:${PORT}`);
    clearToolsConfigs(); // the port is ours, so no other Dwarfwatch runs sessions with them
    resumeDriven();
  });
}

if (require.main === module) start();

module.exports = {
  rulesOf, contextOf, clearToolsConfigs, toolsDir,
  pricing, contextWindowOf, thinkingPicks, driverEnv, freshStats, ingest, jobsOf, askedYou, readTranscript, listAgents, transcriptPath, freshChat, chatIngest, taskStep, readChat,
  levelOf, xpFor, assignDwarves, customiseDwarf, cleanSchedule, mineOre, haulOre, moveToStore,
  diffOf, mcpServersOf, replyCost, refreshUsage, usage: () => usageScan.summary, usageDetail, liveReading, takeLiveReading, ledger, patchOf, outputOf, imagesOf, widgetPage, WIDGET_CSP, commandsOf, rankFiles, filesOf, changeOf, checkCli, cleanReading, createServer, roster, recentSessions, endAllDrivers, resumeDriven, drivenFile, sleepIdle, DRIVE_MAX,
  nameOf, setSessionName, sessionName, shortName, cleanTitle, NAMES_FILE, projectName, projectOf, knownProjects, folderOf, folderFile, updateProject, PROJECTS_FILE,
  _setLiveSessions: (ids) => { liveSessions = new Set(ids); }, // for the tests
};
