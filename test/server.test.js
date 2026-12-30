'use strict';
// Tests for server.js. Claude Code's transcripts and session files are not a documented format, so these
// pin down what Dwarfwatch understands of them: when a format change breaks parsing, a test should fail.
// Everything runs against a throwaway folder; nothing of yours is read or written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwarfwatch-test-'));
const CLAUDE = path.join(tmp, 'claude');
process.env.CLAUDE_CONFIG_DIR = CLAUDE;
process.env.DWARFWATCH_ROSTER = path.join(tmp, 'data', 'roster.json');
process.env.DWARFWATCH_CALIBRATION = path.join(tmp, 'data', 'usage-calibration.json');
process.env.LOCALAPPDATA = path.join(tmp, 'appdata'); // where the Claude desktop app's session metadata is looked for
// sessions started from the chat run this stand-in for the Claude CLI, which logs what it gets
const FAKE_LOG = path.join(tmp, 'fake-claude.log');
process.env.DWARFWATCH_CLAUDE = `"${process.execPath}" "${path.join(__dirname, '..', 'tools', 'fake-claude.js')}"`;
process.env.FAKE_CLAUDE_LOG = FAKE_LOG;
process.env.DWARFWATCH_TERMINAL_TOOLS = '1'; // on every system here, so the tests see it (it is Windows-only otherwise)
const dw = require('../server.js');

process.on('exit', () => { dw.endAllDrivers(); fs.rmSync(tmp, { recursive: true, force: true }); });

// --- transcript entries, shaped like Claude Code writes them -------------------------------------

const at = (sec) => new Date(Date.UTC(2026, 10, 27, 10, 0, sec)).toISOString();
const assistant = (content, { id = 'msg_1', usage, stop = null, model = 'claude-opus-5-5', sec = 0 } = {}) =>
  ({ type: 'assistant', timestamp: at(sec), message: { id, model, role: 'assistant', content, usage, stop_reason: stop } });
const user = (content, { sec = 0, ...extra } = {}) => ({ type: 'user', timestamp: at(sec), message: { role: 'user', content }, ...extra });
const toolUse = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, isError = false) => ({ type: 'tool_result', tool_use_id: id, content: 'done', is_error: isError });
const text = (t) => ({ type: 'text', text: t });

function feed(entries) {
  const s = dw.freshStats();
  for (const e of entries) dw.ingest(s, typeof e === 'string' ? e : JSON.stringify(e));
  return s;
}
const jsonl = (entries) => entries.map((e) => JSON.stringify(e) + '\n').join('');

// --- pricing --------------------------------------------------------------------------------------

test('pricing ranks models into pickaxe tiers', () => {
  assert.deepEqual(dw.pricing('claude-opus-5-5'), { tier: 'gold', input: 4, output: 20, fast: false });
  assert.equal(dw.pricing('claude-opus-5-5[1m]').tier, 'gold', 'context-size suffix is ignored');
  assert.equal(dw.pricing('claude-haiku-4-5-20251001').tier, 'iron', 'date suffix is ignored');
  assert.equal(dw.pricing('haiku').tier, 'copper', 'aliases resolve to the current model');
  assert.equal(dw.pricing('claude-fable-5-2').tier, 'diamond');
  assert.deepEqual(dw.pricing('claude-opus-5-5', 'fast'), { tier: 'diamond', input: 8, output: 40, fast: true });
  assert.equal(dw.pricing('claude-sonnet-5-5', 'fast').fast, false, 'no fast price: the normal one');
  assert.equal(dw.pricing('claude-opus-6').tier, 'gold', 'a newer model is priced like its family');
  assert.equal(dw.pricing('claude-sonnet-6-1-20270101').tier, 'iron');
  assert.equal(dw.pricing('claude-haiku-6').tier, 'copper');
  assert.equal(dw.pricing('claude-opus-6', 'fast').tier, 'diamond');
  assert.deepEqual(dw.pricing('some-new-model'), { tier: 'wood', input: null, output: null, fast: false });
  assert.equal(dw.pricing(undefined).tier, 'wood');
  assert.deepEqual(dw.pricing('claude-opus-5-6'), { tier: 'gold', input: 4, output: 20, fast: false });
  assert.deepEqual(dw.pricing('claude-sonnet-5-6'), { tier: 'iron', input: 2, output: 10, fast: false });
});

// --- reading transcripts --------------------------------------------------------------------------

test('tool calls are counted once and get their results', () => {
  const s = feed([
    user('fix the bug'),
    assistant([toolUse('t1', 'Read', { file_path: '/x/src/app.js' })]),
    assistant([toolUse('t1', 'Read', { file_path: '/x/src/app.js' })]), // same reply written again
    user([toolResult('t1')]),
    assistant([toolUse('t2', 'Bash', { command: 'npm test', description: 'Run the tests' })], { id: 'msg_2' }),
    user([toolResult('t2', true)]),
    assistant([toolUse('t3', 'mcp__grafana__query_loki_logs', { query: '{app="x"}' })], { id: 'msg_3' }),
  ]);
  assert.equal(s.toolCalls, 3);
  assert.deepEqual(s.tools.map((t) => [t.tool, t.detail, t.state]), [
    ['Read', 'app.js', 'ok'],
    ['Bash', 'Run the tests', 'error'],
    ['grafana: query_loki_logs', '{app="x"}', 'running'],
  ]);
  assert.deepEqual(s.step, { kind: 'tool', tool: 'grafana: query_loki_logs', detail: '{app="x"}' });
});

test('only the last few tool calls are kept', () => {
  const entries = [];
  for (let i = 0; i < 12; i++) entries.push(assistant([toolUse('t' + i, 'Grep', { pattern: 'p' + i })], { id: 'm' + i }));
  const s = feed(entries);
  assert.equal(s.toolCalls, 12);
  assert.equal(s.tools.length, 8);
  assert.equal(s.tools[0].detail, 'p4');
});

test('tokens: output counted once per reply, context from the latest reply', () => {
  const s = feed([
    assistant([text('a')], { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 10 } }),
    assistant([toolUse('t1', 'Read')], { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 25 } }),
    assistant([text('b')], { id: 'm2', usage: { input_tokens: 5, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 5, speed: 'fast' } }),
  ]);
  assert.equal(s.output, 30);
  assert.equal(s.context, 2305);
  assert.equal(s.speed, 'fast');
  assert.equal(s.model, 'claude-opus-5-5');
});

test('synthetic replies do not change the model', () => {
  const s = feed([assistant([text('hi')]), assistant([text('No response requested.')], { id: 'm2', model: '<synthetic>' })]);
  assert.equal(s.model, 'claude-opus-5-5');
});

test('a typed prompt starts a new turn; slash commands and meta entries do not', () => {
  const s = feed([
    user('first question', { sec: 1 }),
    assistant([toolUse('t1', 'Read')], { sec: 2 }),
    user('<command-name>/compact</command-name>', { sec: 3 }),
    user('caveat text', { sec: 4, isMeta: true }),
  ]);
  assert.equal(s.prompt, 'first question');
  assert.equal(s.tools[0].state, 'running', 'a slash command does not end the running call');
  const s2 = feed([user('first'), assistant([toolUse('t1', 'Read')]), user([text('second prompt')], { sec: 9 })]);
  assert.equal(s2.prompt, 'second prompt');
  assert.equal(s2.tools[0].state, 'stopped', 'a new prompt means the old call never got a result');
  assert.equal(s2.lastTurnAt, Date.parse(at(9)));
});

test('the last-prompt entry sets the prompt', () => {
  assert.equal(feed([{ type: 'last-prompt', lastPrompt: 'resume me' }]).prompt, 'resume me');
});

test('broken and irrelevant lines are skipped', () => {
  const s = feed(['', '{not json', 'null', '42', '{"type":"api-request","body":{}}', { type: 'summary', summary: 'x' }]);
  assert.equal(s.toolCalls, 0);
  assert.equal(s.prompt, '');
});

test('a reply that ends the turn is marked ended', () => {
  assert.deepEqual(feed([assistant([text('All done.')], { stop: 'end_turn' })]).step, { kind: 'writing', ended: true });
  assert.deepEqual(feed([assistant([text('Looking…')])]).step, { kind: 'writing', ended: false });
  assert.deepEqual(feed([assistant([{ type: 'thinking', thinking: '' }])]).step, { kind: 'thinking' });
});

// --- did the turn ask you something? ----------------------------------------------------------------

test('asked: a question in the final paragraph', () => {
  assert.equal(dw.askedYou(feed([user('go'), assistant([text('Done.\n\nShall I commit it?')])])), true);
  assert.equal(dw.askedYou(feed([user('go'), assistant([text('Should I? I did.\n\nIt is done.')])])), false, 'earlier paragraph');
  assert.equal(dw.askedYou(feed([user('go'), assistant([text('See https://x.test/?q=1 and `a?b`.')])])), false, 'links and code');
});

test('asked: the text of the latest reply counts, not an earlier one', () => {
  const s = feed([user('go'), assistant([text('Which one?')]), assistant([text('Picked the first. Done.')], { id: 'm2' })]);
  assert.equal(dw.askedYou(s), false);
});

test('asked: an unanswered AskUserQuestion, until it is answered', () => {
  const s = feed([user('go'), assistant([toolUse('q1', 'AskUserQuestion', { questions: [] })])]);
  assert.equal(dw.askedYou(s), true);
  dw.ingest(s, JSON.stringify(user([toolResult('q1')])));
  dw.ingest(s, JSON.stringify(assistant([text('Thanks, done.')], { id: 'm2' })));
  assert.equal(dw.askedYou(s), false);
});

test('asked: a desktop-app wrap-up with a question', () => {
  const s = feed([user('go'), assistant([toolUse('w1', 'mcp__ccd_turn__wrap_up', { recap: 'r', ask: 'Commit?' })]), assistant([text('Done.')], { id: 'm2' })]);
  assert.equal(dw.askedYou(s), true);
  dw.ingest(s, JSON.stringify(user('yes')));
  assert.equal(dw.askedYou(s), false, 'your next prompt answers it');
});

test('asked: you interrupted the turn', () => {
  const s = feed([user('go'), assistant([toolUse('t1', 'Bash')]), user([text('[Request interrupted by user]')])]);
  assert.equal(dw.askedYou(s), true);
  assert.equal(s.tools[0].state, 'stopped');
  assert.equal(s.prompt, 'go', 'the interruption is not a prompt');
});

test('a turn started by something else clears the question but keeps your prompt', () => {
  const s = feed([
    user('go'),
    assistant([text('Want me to continue?')]),
    user('<task-notification>agent finished</task-notification>', { origin: { kind: 'task-notification' } }),
  ]);
  assert.equal(dw.askedYou(s), false);
  assert.equal(s.prompt, 'go');
  assert.deepEqual(s.step, { kind: 'thinking' });
});

test('background jobs: started by their tool result, ended by a final task notification or a stop', () => {
  const ended = (id, status) => `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>x</tool-use-id>\n<status>${status}</status>\n<summary>s</summary>\n</task-notification>`;
  const s = feed([
    user('go'),
    assistant([toolUse('t1', 'Bash', { command: 'npm test', description: 'Run the tests' }), toolUse('t2', 'Monitor', { description: 'Watch the build' }),
      toolUse('t3', 'Workflow', {}), toolUse('t4', 'Bash', { command: 'make' }), toolUse('t5', 'TaskUpdate', {})]),
    user([toolResult('t1')], { sec: 5, toolUseResult: { stdout: '', backgroundTaskId: 'b1' } }),
    user([toolResult('t2')], { sec: 5, toolUseResult: { taskId: 'm1', timeoutMs: 300000, persistent: false } }),
    user([toolResult('t3')], { sec: 5, toolUseResult: { status: 'async_launched', taskId: 'w1', taskType: 'local_workflow' } }),
    user([toolResult('t4')], { sec: 5, toolUseResult: { stdout: 'built' } }),
    user([toolResult('t5')], { sec: 5, toolUseResult: { success: true, taskId: '1' } }), // the task list, not a job
  ]);
  assert.deepEqual(dw.jobsOf(s, 0).map((j) => j.id), ['b1', 'm1', 'w1']);
  assert.equal(dw.jobsOf(s, 0)[0].tool, 'Bash');
  assert.equal(dw.jobsOf(s, Date.parse(at(6))).length, 0, 'started before this run of the CLI: gone with the one that ran it');
  // a Monitor event has no final status; the shell command's end is queued at once
  dw.ingest(s, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>m1</task-id>\n<event>line</event>\n</task-notification>' + ended('b1', 'completed') }));
  assert.deepEqual(dw.jobsOf(s, 0).map((j) => j.id), ['m1', 'w1']);
  dw.ingest(s, JSON.stringify(user(ended('w1', 'failed'), { origin: { kind: 'task-notification' } })));
  dw.ingest(s, JSON.stringify(user(ended('m1', 'completed')))); // quoted by you: not a notification
  assert.deepEqual(dw.jobsOf(s, 0).map((j) => j.id), ['m1']);
  dw.ingest(s, JSON.stringify(assistant([toolUse('t6', 'TaskStop', { task_id: 'm1' })], { id: 'm2' })));
  assert.equal(dw.jobsOf(s, 0).length, 0);
});

test('background jobs: a Monitor out of time has only an event that says so, and one notification can end several', () => {
  const monitor = (id) => user([toolResult('x')], { toolUseResult: { taskId: id, timeoutMs: 300000, persistent: false } });
  const queued = (content) => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content });
  const s = feed([user('go'), monitor('m1'), monitor('m2'), monitor('m3')]);
  dw.ingest(s, queued('<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "x"</summary>\n<event>[Monitor expired after 5m with no events delivered. Re-arm it if you still need the watch.]</event>\n</task-notification>'));
  assert.deepEqual(dw.jobsOf(s, 0).map((j) => j.id), ['m2', 'm3']);
  dw.ingest(s, queued('<task-notification>\n<task-id>m2</task-id>\n<task-id>m3</task-id>\n<status>stopped</status>\n</task-notification>'));
  assert.equal(dw.jobsOf(s, 0).length, 0);
});

// --- files on disk ---------------------------------------------------------------------------------

test('transcripts are read incrementally, whole lines only', () => {
  const file = path.join(tmp, 'incremental.jsonl');
  const first = JSON.stringify(assistant([toolUse('t1', 'Read')]));
  const second = JSON.stringify(assistant([toolUse('t2', 'Edit')], { id: 'm2' }));
  fs.writeFileSync(file, first + '\n' + second.slice(0, 30));
  assert.equal(dw.readTranscript(file).toolCalls, 1);
  fs.appendFileSync(file, second.slice(30) + '\n');
  assert.equal(dw.readTranscript(file).toolCalls, 2);
  assert.equal(dw.readTranscript(file).toolCalls, 2, 'nothing new, nothing counted again');
  fs.writeFileSync(file, first + '\n'); // replaced by a shorter file: start over
  assert.equal(dw.readTranscript(file).toolCalls, 1);
  assert.equal(dw.readTranscript(path.join(tmp, 'missing.jsonl')), null);
});

test('transcripts are found by the session folder, or by searching', () => {
  const projects = path.join(CLAUDE, 'projects');
  const byCwd = path.join(projects, 'C--work-my-app');
  const elsewhere = path.join(projects, 'C--old-place');
  fs.mkdirSync(byCwd, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(byCwd, 'aaa.jsonl'), '');
  fs.writeFileSync(path.join(elsewhere, 'bbb.jsonl'), '');
  assert.equal(dw.transcriptPath('aaa', 'C:\\work\\my_app'), path.join(byCwd, 'aaa.jsonl'));
  assert.equal(dw.transcriptPath('bbb', 'C:\\work\\my_app'), path.join(elsewhere, 'bbb.jsonl'));
  assert.equal(dw.transcriptPath('ccc', 'C:\\work\\my_app'), null);
});

test('subagents: running ones shown, finished ones linger briefly, stale ones hidden', () => {
  const dir = path.join(tmp, 'agents');
  const transcript = path.join(dir, 'sess.jsonl');
  const subs = path.join(dir, 'sess', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  const agent = (id, meta, entries, ageMs = 0) => {
    fs.writeFileSync(path.join(subs, id + '.meta.json'), JSON.stringify(meta));
    fs.writeFileSync(path.join(subs, id + '.jsonl'), jsonl(entries));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(path.join(subs, id + '.jsonl'), t, t);
  };
  agent('agent-run', { agentType: 'Explore', description: 'Find the config' }, [assistant([toolUse('t1', 'Grep')], { model: 'claude-haiku-5-5' })]);
  agent('agent-done', { agentType: 'Plan', finished: true, model: 'claude-sonnet-5-5' }, [assistant([text('plan')])], 30 * 1000);
  agent('agent-gone', { agentType: 'Plan', finished: true }, [assistant([text('plan')])], 5 * 60 * 1000);
  agent('agent-ended', { agentType: 'general-purpose' }, [assistant([text('report')], { stop: 'end_turn' })]);
  agent('agent-stale', { agentType: 'Explore' }, [assistant([toolUse('t1', 'Grep')])], 60 * 60 * 1000);

  const agents = dw.listAgents(transcript, Date.now());
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.deepEqual(Object.keys(byId).sort(), ['agent-done', 'agent-ended', 'agent-run']);
  assert.equal(byId['agent-run'].finished, false);
  assert.equal(byId['agent-run'].type, 'Explore');
  assert.equal(byId['agent-run'].pricing.tier, 'copper', 'model from the transcript');
  assert.equal(byId['agent-done'].finished, true);
  assert.equal(byId['agent-ended'].finished, true, 'a reply that ended the turn');
  assert.deepEqual(dw.listAgents(path.join(tmp, 'none.jsonl'), Date.now()), []);
});

// --- the crew ---------------------------------------------------------------------------------------

test('levels follow XP', () => {
  assert.deepEqual([0, 19, 20, 59, 60, 120, 200].map(dw.levelOf), [1, 1, 2, 2, 3, 4, 5]);
  for (let xp = 0; xp < 2000; xp += 7) {
    const level = dw.levelOf(xp);
    assert.ok(dw.xpFor(level) <= xp && xp < dw.xpFor(level + 1), `xp ${xp}`);
  }
});

test('dwarves: hired when needed, kept per session, matched to the project, paid in XP', () => {
  const session = (id, cwd, toolCalls, startedAt = 1) => ({ id, cwd, toolCalls, startedAt, status: 'busy', tokens: { output: toolCalls * 10 } });
  let crew = dw.assignDwarves([session('s1', 'C:\\a', 5), session('s2', 'C:\\b', 3, 2)], 1000);
  const d1 = crew.get('s1'), d2 = crew.get('s2');
  assert.notEqual(d1.id, d2.id);
  assert.equal(dw.roster.dwarves.length, 2);
  assert.equal(d1.xp, 5);

  crew = dw.assignDwarves([session('s1', 'C:\\a', 9), session('s2', 'C:\\b', 3, 2)], 2000);
  assert.equal(crew.get('s1'), d1, 'a session keeps its dwarf');
  assert.equal(d1.xp, 9, 'only new tool calls earn XP');
  assert.equal(d1.tokens, 90);

  // both end; a new session in C:\a gets the dwarf who has worked there, though d2 rested longer
  crew = dw.assignDwarves([session('s3', 'C:\\a', 0, 3)], 3000);
  assert.equal(crew.get('s3'), d1);
  assert.equal(dw.roster.dwarves.length, 2, 'nobody new is hired while someone is free');

  // s2 is resumed: it gets its old dwarf back; a third session at the same time needs a new hire
  crew = dw.assignDwarves([session('s3', 'C:\\a', 0, 3), session('s2', 'C:\\b', 3, 2), session('s4', 'C:\\c', 0, 4)], 4000);
  assert.equal(crew.get('s2'), d2);
  assert.equal(d2.xp, 3, 'a resumed session brings no XP twice');
  assert.equal(dw.roster.dwarves.length, 3);
  assert.ok(fs.existsSync(process.env.DWARFWATCH_ROSTER), 'the roster is saved');
});

test('dwarves: names and looks are cleaned before they are kept', () => {
  const d = dw.roster.dwarves[0];
  assert.equal(dw.customiseDwarf({ id: 'nobody' }), false);
  assert.equal(dw.customiseDwarf({ id: d.id, firstName: '  Gimli\u0007 the very long name ', lastName: '', look: { beard: 'forked', helm: '#a0b1c2', tunic: 'red', hat: '#000000' } }), true);
  assert.equal(d.firstName, 'Gimli the very l');
  assert.equal(d.lastName, undefined);
  assert.deepEqual(d.look, { beard: 'forked', helm: '#a0b1c2' });
  dw.customiseDwarf({ id: d.id, look: null });
  assert.equal(d.look, undefined);
});

test('ore: mined into live sessions\' carts, hauled to the store, nothing lost', () => {
  dw._setLiveSessions(['live']);
  const storeBefore = { ...dw.roster.ore };
  assert.equal(dw.mineOre({ session: 'live', tier: 'gold', n: 3 }), true);
  assert.equal(dw.mineOre({ session: 'live', tier: 'iron', n: 2 }), true);
  assert.equal(dw.mineOre({ session: 'gone', tier: 'gold', n: 1 }), false, 'only live sessions mine');
  assert.equal(dw.mineOre({ session: 'live', tier: 'mithril', n: 1 }), false);
  assert.equal(dw.mineOre({ session: 'live', tier: 'gold', n: 21 }), false);
  assert.equal(dw.mineOre({ session: 'live', tier: 'gold', n: 1.5 }), false);
  assert.equal(dw.haulOre({ session: 'live', n: 4 }), true);
  assert.deepEqual(dw.roster.carts.live, { iron: 1 }, 'the biggest pile goes up first');
  assert.equal(dw.moveToStore('live', Infinity), 1);
  assert.equal(dw.roster.carts.live, undefined);
  assert.equal((dw.roster.ore.gold || 0) - (storeBefore.gold || 0), 3);
  assert.equal((dw.roster.ore.iron || 0) - (storeBefore.iron || 0), 2);
});

// --- day and night ----------------------------------------------------------------------------------

test('schedules: bad values dropped, windows sorted, overlaps removed', () => {
  assert.equal(dw.cleanSchedule(null), null);
  assert.equal(dw.cleanSchedule({ days: [1] }), null);
  assert.deepEqual(dw.cleanSchedule({
    days: [1, 1, 5, 7, -1, 2.5, '3'],
    windows: [['13:00', '17:00'], ['08:00', '12:00'], ['09:00', '10:00'], ['25:00', '26:00'], ['15:00', '14:00'], 'x'],
  }), { days: [1, 5], windows: [['08:00', '12:00'], ['13:00', '17:00']] });
});

// --- usage estimate ---------------------------------------------------------------------------------

test('reply cost: cache writes cost more, cache reads less', () => {
  const cost = dw.replyCost('claude-opus-5-5', { input_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 });
  assert.ok(Math.abs(cost - (4 + 5 + 0.4 + 20)) < 1e-9);
  assert.equal(dw.replyCost('unknown-model', { input_tokens: 1e6 }), 0);
});

test('reply cost: Haiku 5.5 charges more for a prompt over 100k tokens, cached ones included', () => {
  const cost = (u) => dw.replyCost('claude-haiku-5-5', u);
  assert.ok(Math.abs(cost({ input_tokens: 1e5, output_tokens: 1000 }) - (0.01 + 0.0005)) < 1e-9);
  assert.ok(Math.abs(cost({ input_tokens: 1000, cache_read_input_tokens: 1e5, output_tokens: 1000 }) - (0.0005 + 0.005 + 0.0025)) < 1e-9);
});

test('context window: by the model, or 1M once a session holds more than that', () => {
  assert.deepEqual(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001', 'claude-sonnet-7', ''].map((m) => dw.contextWindowOf(m)),
    [1000000, 1000000, 1000000, 200000, 200000, 1000000, 1000000]);
  assert.equal(dw.contextWindowOf('claude-sonnet-4-6', 199000), 200000);
  assert.equal(dw.contextWindowOf('claude-sonnet-4-6', 300000), 1000000);
});

test('thinking budget: offered only where the CLI says the model takes it', () => {
  const models = [{ value: 'default', resolvedModel: 'claude-opus-5-6', supportsThinkingOff: false }, { value: 'opus', resolvedModel: 'claude-opus-5-6', supportsThinkingOff: false },
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', supportsThinkingOff: true }];
  assert.equal(dw.thinkingPicks(models, 'claude-opus-5-6[1m]'), false);
  assert.equal(dw.thinkingPicks(models, 'opus'), false);
  assert.equal(dw.thinkingPicks(models, ''), false, 'no model picked: the default one');
  assert.equal(dw.thinkingPicks(models, 'claude-opus-4-6'), true);
  assert.equal(dw.thinkingPicks([{ value: 'opus' }], 'opus'), true, 'a CLI that does not say: as before');
  assert.equal(dw.thinkingPicks(undefined, 'opus'), false, 'not answered yet');
});

test('sessions get the task tools, unless the environment says otherwise', () => {
  const was = process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS, nested = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
  try {
    delete process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS;
    assert.equal(dw.driverEnv().CLAUDE_CODE_ENABLE_TODO_TOOLS, '1');
    process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '0';
    assert.equal(dw.driverEnv().CLAUDE_CODE_ENABLE_TODO_TOOLS, '0');
  } finally {
    if (was === undefined) delete process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS; else process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS = was;
    if (nested !== undefined) process.env.CLAUDECODE = nested;
  }
});

test('usage: scaled by the calibration, and recalibrated when new numbers are typed over it', async () => {
  const now = Date.now(), min = 60 * 1000, iso = (t) => new Date(t).toISOString();
  const reply = (id, t) => ({ type: 'assistant', timestamp: iso(t), message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [], usage: { output_tokens: 1e6 } } });
  const folder = path.join(CLAUDE, 'projects', 'usage-test');
  fs.mkdirSync(folder, { recursive: true });
  // the same cost before the reading and after it, so usage has doubled since
  fs.writeFileSync(path.join(folder, 'u.jsonl'), jsonl([reply('u1', now - 100 * min), reply('u2', now - 30 * min)]));
  const file = process.env.DWARFWATCH_CALIBRATION;
  const reading = (measured, five, week) => ({
    measuredAt: iso(measured),
    fiveHour: { percent: five, resetsAt: iso(now + 180 * min) },
    weekly: { percent: week, resetsAt: iso(now + 24 * 60 * min) },
  });

  fs.writeFileSync(file, JSON.stringify(reading(now - 60 * min, 10, 5)));
  await dw.refreshUsage();
  assert.equal(dw.usage().fiveHour.percent, 20);
  assert.equal(dw.usage().weekly.percent, 10);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.fiveHour.capacity > 0, 'the capacity is saved');
  assert.equal(saved.fiveHour.capacityFrom, saved.measuredAt);

  // new numbers typed over the old reading, its saved capacity left in the file
  const next = { ...saved, ...reading(now - 10 * min, 50, 30) };
  next.fiveHour.capacity = saved.fiveHour.capacity; next.fiveHour.capacityFrom = saved.measuredAt;
  next.weekly.capacity = saved.weekly.capacity; next.weekly.capacityFrom = saved.measuredAt;
  fs.writeFileSync(file, JSON.stringify(next));
  await dw.refreshUsage();
  assert.equal(dw.usage().fiveHour.percent, 50);
  assert.equal(dw.usage().weekly.percent, 30);
});

test('usage detail: window starts, a forecast at the recent rate, the week by day, the sessions in the 5-hour window', async () => {
  // far from the other tests' replies, so only these count
  const now = Date.UTC(2031, 0, 15, 12), hour = 3600 * 1000, day = 24 * hour, iso = (t) => new Date(t).toISOString();
  const S = 'bbbbbbbb-2222-4222-8222-000000000001';
  const reply = (id, t) => ({ type: 'assistant', timestamp: iso(t), cwd: path.join(tmp, 'usage-detail'), message: { id, model: 'claude-opus-5-5', role: 'assistant', content: [], usage: { output_tokens: 1e6 } } });
  const folder = path.join(CLAUDE, 'projects', 'usage-detail-test');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, S + '.jsonl'), jsonl([
    { type: 'user', timestamp: iso(now - 2 * hour), cwd: path.join(tmp, 'usage-detail'), message: { role: 'user', content: 'forecast me' } },
    reply('d1', now - 2 * hour), reply('d2', now - 30 * 60 * 1000), reply('d0', now - 3 * day),
  ]));
  await dw.refreshUsage();
  const C = dw.pricing('claude-opus-5-5').output; // one reply's cost
  assert.ok(C > 0);
  // read before both windows began, so nothing is anchored on it: all estimated from the transcripts
  const cal = { plan: 'Max', measuredAt: iso(now - 7 * day),
    fiveHour: { percent: 1, resetsAt: iso(now + 3 * hour), capacity: 4 * C },
    weekly: { percent: 1, resetsAt: iso(now + day), capacity: 30 * C } };
  const u = dw.usageDetail(now, cal);
  assert.equal(u.ready, true);
  // 5-hour: started 2 h ago, two replies = 50%; one in the last hour = 25% an hour, so 3 h more reaches 125%,
  // and 100% in 2 h
  assert.equal(u.fiveHour.startedAt, iso(now - 2 * hour));
  assert.equal(u.fiveHour.percent, 50);
  assert.deepEqual(u.fiveHour.forecast, { atReset: 125, fullAt: iso(now + 2 * hour) });
  // week: started 6 days ago, three replies = 10%, at that rate 11.7% by the reset a day from now
  assert.equal(u.weekly.startedAt, iso(now - 6 * day));
  assert.equal(u.weekly.percent, 10);
  assert.deepEqual(u.weekly.forecast, { atReset: 11.7 });
  assert.equal(u.days.reduce((a, d) => a + d.percent, 0).toFixed(1), '10.0');
  assert.ok(u.days.length >= 7 && u.days.length <= 8);
  assert.deepEqual(u.sessions.map((s) => [s.id, s.name, s.percent, s.model]), [[S, 'forecast me', 50, 'claude-opus-5-5']]);
  assert.deepEqual(dw.usageDetail(now, { fiveHour: { percent: 1, resetsAt: iso(now) }, weekly: {} }), { ready: false, calibrated: true });
  assert.deepEqual(dw.usageDetail(now, null), { ready: false, calibrated: false });
});

test('usage: a reading taken in the window is the base, and the transcripts add what came after it', async () => {
  const now = Date.UTC(2031, 0, 15, 12), hour = 3600 * 1000, day = 24 * hour, iso = (t) => new Date(t).toISOString();
  const C = dw.pricing('claude-opus-5-5').output;
  // the same replies as the detail test: two in the last 2 hours, one 3 days ago
  const cal = { plan: 'Max', source: 'live', measuredAt: iso(now - 90 * 60 * 1000),
    fiveHour: { percent: 70, resetsAt: iso(now + 3 * hour), capacity: 4 * C },
    weekly: { percent: 40, resetsAt: iso(now + day), capacity: 30 * C } };
  const u = dw.usageDetail(now, cal);
  // one reply since the reading: 70% + 25%, and 40% + 3.3%, however little the transcripts saw before it
  assert.equal(u.fiveHour.percent, 95);
  assert.equal(u.weekly.percent, 43.3);
  assert.equal(u.live, false, 'a reading 90 minutes old is no longer live');
  assert.equal(dw.usageDetail(now - 85 * 60 * 1000, cal).live, true, 'but it was 5 minutes after it came');
  assert.equal(dw.usageDetail(now - 85 * 60 * 1000, { ...cal, source: undefined }).live, false, 'a typed reading is never live');
});

test('usage: a rate_limit_event from a session becomes the reading', () => {
  const now = Date.now(), file = process.env.DWARFWATCH_CALIBRATION;
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  try {
    const s = (t) => Math.floor(t / 1000);
    const info = { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.12, resetsAt: s(now + 4 * 3600e3), status: 'allowed' },
      seven_day: { utilization: 0.19, resetsAt: s(now + 2 * 3600e3), status: 'allowed' } } };
    const r = dw.liveReading(info, now);
    assert.equal(r.source, 'live');
    assert.deepEqual([r.fiveHour.percent, r.weekly.percent], [12, 19]);
    assert.equal(r.fiveHour.resetsAt, new Date(s(now + 4 * 3600e3) * 1000).toISOString());
    assert.equal(dw.liveReading({ status: 'allowed' }, now), null, 'no windows, no reading');
    assert.equal(dw.liveReading({ unifiedWindows: { five_hour: info.unifiedWindows.five_hour } }, now), null, 'both windows needed');
    assert.equal(dw.takeLiveReading(info, now), true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).source, 'live');
    assert.equal(dw.takeLiveReading(info, now + 1000), false, 'the same numbers within a minute are not written again');
  } finally {
    if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before);
  }
});

test('ledger: tokens and cost per session and project, today and over the last 7 days', async () => {
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const now = noon.getTime(), hour = 3600 * 1000, day = 24 * hour, iso = (t) => new Date(t).toISOString();
  const reply = (id, t, cwd, model, usage) => ({ type: 'assistant', timestamp: iso(t), cwd, message: { id, model, role: 'assistant', content: [], usage } });
  const A = 'aaaaaaaa-1111-4111-8111-000000000001', B = 'aaaaaaaa-1111-4111-8111-000000000002';
  const cwdA = path.join(tmp, 'ledger', 'alpha'), cwdB = path.join(tmp, 'ledger', 'beta');
  const folder = path.join(CLAUDE, 'projects', 'ledger-test');
  fs.mkdirSync(path.join(folder, A, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(folder, A + '.jsonl'), jsonl([
    { type: 'user', timestamp: iso(now - 2 * hour), cwd: cwdA, message: { role: 'user', content: 'make the thing' } },
    // one reply written as two entries: counted once
    reply('a1', now - 2 * hour, cwdA, 'claude-opus-5-5', { input_tokens: 10, output_tokens: 500000 }),
    reply('a1', now - 2 * hour, cwdA, 'claude-opus-5-5', { input_tokens: 10, output_tokens: 1000000 }),
    reply('a0', now - 2 * hour, cwdA, '<synthetic>', { input_tokens: 0, output_tokens: 5 }), // not a model call
    { type: 'custom-title', customTitle: 'Alpha work', sessionId: A },
  ]));
  fs.writeFileSync(path.join(folder, A, 'subagents', 'agent-1.jsonl'), jsonl([
    reply('s1', now - hour, cwdA, 'claude-haiku-5-5', { input_tokens: 1000000, output_tokens: 0 }),
  ]));
  fs.writeFileSync(path.join(folder, B + '.jsonl'), jsonl([
    { type: 'user', timestamp: iso(now - 3 * day), cwd: cwdB, message: { role: 'user', content: 'tidy the beta docs' } },
    reply('b1', now - 3 * day, cwdB, 'claude-sonnet-5-5', { input_tokens: 0, output_tokens: 1000000 }),
    reply('b2', now - 10 * day, cwdB, 'claude-sonnet-5-5', { input_tokens: 0, output_tokens: 1000000 }), // too old
    reply('b3', now - hour, cwdB, 'claude-unknown-1', { input_tokens: 5, output_tokens: 7 }), // not in the price table
    reply('b4', now + hour, cwdB, 'claude-sonnet-5-5', { input_tokens: 0, output_tokens: 1000000 }), // after "now"
  ]));
  await dw.refreshUsage();

  const today = dw.ledger('today', now);
  const a = today.sessions.find((x) => x.id === A), b = today.sessions.find((x) => x.id === B);
  assert.deepEqual({ ...a, last: 0 }, {
    id: A, name: 'Alpha work', cwd: cwdA, project: 'alpha', model: 'claude-opus-5-5', cost: 20.5, sub: 0.5,
    input: 1000010, output: 1000000, replies: 2, unpriced: 0, last: 0, live: false,
  });
  assert.equal(a.last, now - hour, 'its subagent ran last');
  assert.deepEqual([b.name, b.cost, b.unpriced, b.output], ['tidy the beta docs', 0, 1, 7], 'today: only the unpriced reply');
  const alpha = today.projects.find((p) => p.cwd === cwdA);
  assert.deepEqual([alpha.name, alpha.cost, alpha.sessions], ['alpha', 20.5, 1]);
  assert.equal(today.days.length, 0);

  const week = dw.ledger('week', now);
  const bw = week.sessions.find((x) => x.id === B);
  assert.deepEqual([bw.cost, bw.replies, bw.model], [10, 2, 'claude-sonnet-5-5'], 'three days ago counts, ten days ago does not');
  assert.equal(week.days.length, 7);
  assert.equal(week.days[3].from, new Date(now - 3 * day).setHours(0, 0, 0, 0), 'days start at local midnight');
  assert.ok(week.days[3].cost >= 10 && week.days[6].cost >= 20.5);
  assert.ok(week.sessions.indexOf(week.sessions.find((x) => x.id === A)) < week.sessions.indexOf(bw), 'most expensive first');
  assert.ok(week.total.cost >= 30.5 && week.total.sessions >= 2);
});

test('diffs: what an Edit or Write asks to change, read against the file as it is now', () => {
  const dir = path.join(tmp, 'change');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\nthree\nfour\n');
  assert.deepEqual(dw.changeOf('Edit', { file_path: 'a.js', old_string: 'three', new_string: '3' }, dir),
    { file: 'a.js', created: false, edits: [{ before: 'three', after: '3', line: 3, all: false }] }, 'relative to the session folder, placed at its line');
  assert.equal(dw.changeOf('Edit', { file_path: path.join(dir, 'a.js'), old_string: 'nine', new_string: '9', replace_all: true }, '/').edits[0].line, null, 'not found: unplaced');
  assert.deepEqual(dw.changeOf('Write', { file_path: 'a.js', content: 'new\n' }, dir).edits, [{ before: 'one\ntwo\nthree\nfour\n', after: 'new\n', line: 1, all: false }]);
  assert.equal(dw.changeOf('Write', { file_path: 'b.js', content: 'x' }, dir).created, true);
  assert.deepEqual(dw.changeOf('MultiEdit', { file_path: 'a.js', edits: [{ old_string: 'two', new_string: '2' }, { bad: 1 }] }, dir).edits,
    [{ before: 'two', after: '2', line: 2, all: false }]);
  assert.equal(dw.changeOf('Edit', { file_path: 'a.js', old_string: 'x'.repeat(200 * 1024), new_string: '' }, dir), null, 'too big to send');
  assert.equal(dw.changeOf('Bash', { command: 'ls' }, dir), null);
  assert.equal(dw.changeOf('Edit', { old_string: 'a', new_string: 'b' }, dir), null, 'no file');
});

test('diffs: a finished Edit or Write keeps its patch, and the chat line says how big it is', () => {
  const patch = {
    filePath: 'C:\\p\\a.js', oldString: 'b', newString: 'c', originalFile: 'big', structuredPatch: [
      { oldStart: 4, oldLines: 2, newStart: 4, newLines: 3, lines: [' a', '-b', '+c', '+d', '\\ No newline at end of file'] }],
  };
  assert.deepEqual(dw.patchOf(patch), {
    file: 'C:\\p\\a.js', created: false, cut: false, stats: { added: 2, removed: 1 },
    hunks: [{ oldStart: 4, newStart: 4, lines: [' a', '-b', '+c', '+d'] }],
  });
  assert.deepEqual(dw.patchOf({ type: 'create', filePath: 'n.txt', content: 'x\r\ny\n', structuredPatch: [] }).hunks,
    [{ oldStart: 0, newStart: 1, lines: ['+x', '+y'] }], 'a new file: its content, added');
  const long = dw.patchOf({ type: 'create', filePath: 'n.txt', content: 'l\n'.repeat(2500) });
  assert.deepEqual([long.cut, long.hunks[0].lines.length, long.stats.added], [true, 2000, 2500], 'kept short, counted in full');
  assert.equal(dw.patchOf({ stdout: 'ok' }), null);
  assert.equal(dw.patchOf(null), null);

  const c = dw.freshChat();
  for (const e of [
    assistant([toolUse('e1', 'Edit', { file_path: 'a.js', old_string: 'b', new_string: 'c' })], { id: 'm1' }),
    { type: 'user', timestamp: at(1), message: { role: 'user', content: [toolResult('e1')] }, toolUseResult: patch },
    assistant([toolUse('e2', 'Edit', { file_path: 'a.js' })], { id: 'm2' }),
    { type: 'user', timestamp: at(2), message: { role: 'user', content: [toolResult('e2', true)] }, toolUseResult: patch }, // failed: no patch
  ]) dw.chatIngest(c, JSON.stringify(e));
  const [ok, failed] = c.messages;
  assert.deepEqual(ok.change, { added: 2, removed: 1 });
  assert.deepEqual(c.patches.get(ok.n).hunks, [{ oldStart: 4, newStart: 4, lines: [' a', '-b', '+c', '+d'] }]);
  assert.equal(failed.change, undefined);
  assert.equal(c.patches.has(failed.n), false);
  const sent = JSON.stringify(c.messages);
  assert.ok(!sent.includes('originalFile') && !sent.includes('+d'), 'the chat itself carries only the counts');
});

test('output: a finished tool call keeps what it returned, without colour codes, and long output keeps both ends', () => {
  assert.deepEqual(dw.outputOf('\x1b[31mFAIL\x1b[0m a.test\r\n1 failed\n\n'), { text: 'FAIL a.test\n1 failed', lines: 2, cut: 0 });
  assert.deepEqual(dw.outputOf([text('found 2'), { type: 'image', source: {} }]), { text: 'found 2', lines: 1, cut: 0 }, 'images are shown as images');
  assert.equal(dw.outputOf([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]), null);
  assert.equal(dw.outputOf(''), null);
  assert.equal(dw.outputOf('  \n'), null);
  assert.equal(dw.outputOf(undefined), null);
  const long = dw.outputOf('start\n' + 'x'.repeat(40000) + '\nthe end');
  assert.ok(long.cut > 0 && long.text.startsWith('start\n') && long.text.endsWith('\nthe end'), 'its start and its end');
  assert.ok(long.text.length < 17000);
  assert.equal(long.lines, 3, 'counted in full');

  const c = dw.freshChat();
  for (const e of [
    assistant([toolUse('b1', 'Bash', { command: 'npm test' }), toolUse('b2', 'Bash', { command: 'false' }), toolUse('b3', 'Glob', { pattern: '*.x' })], { id: 'm1' }),
    user([{ type: 'tool_result', tool_use_id: 'b1', content: 'ok 12 tests' }]),
    user([{ type: 'tool_result', tool_use_id: 'b2', content: [text('Exit code 1')], is_error: true }]),
    user([{ type: 'tool_result', tool_use_id: 'b3', content: '' }]),
  ]) dw.chatIngest(c, JSON.stringify(e));
  const [ran, failed, empty] = c.messages;
  assert.deepEqual([ran.state, ran.out, c.outputs.get(ran.n).text], ['ok', 1, 'ok 12 tests']);
  assert.deepEqual([failed.state, failed.out, c.outputs.get(failed.n).text], ['error', 1, 'Exit code 1'], 'an error says why');
  assert.equal(empty.out, undefined, 'nothing to open');
  assert.ok(!JSON.stringify(c.messages).includes('12 tests'), 'the chat itself carries only the line count');
});

test('visuals: images a tool call returned, and charts Claude drew with show_widget, are kept for the chat', () => {
  const png = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
  assert.deepEqual(dw.imagesOf([text('panel'), png('AAAA'), { type: 'image', source: { type: 'url', url: 'https://x' } }]),
    [{ type: 'image/png', data: 'AAAA' }], 'only base64 ones');
  assert.deepEqual(dw.imagesOf('text'), []);

  const code = '<svg viewBox="0 0 680 100"><text class="t">Latency</text></svg>';
  const c = dw.freshChat();
  for (const e of [
    assistant([toolUse('g1', 'mcp__grafana__get_panel_image', { dashboardUid: 'abc' }), toolUse('g2', 'mcp__grafana__get_panel_image', {})], { id: 'm1' }),
    user([{ type: 'tool_result', tool_use_id: 'g1', content: [text('Panel 2'), png('AAAA'), png('BBBB')] }]),
    user([{ type: 'tool_result', tool_use_id: 'g2', content: [png('CCCC')], is_error: true }]),
    assistant([toolUse('w1', 'mcp__visualize__show_widget', { title: 'p95_latency', loading_messages: ['x'], widget_code: code })], { id: 'm2' }),
    assistant([toolUse('w2', 'mcp__visualize__show_widget', { title: 'empty', widget_code: '  ' })], { id: 'm3' }),
  ]) dw.chatIngest(c, JSON.stringify(e));
  const [panel, failed, widget, empty] = c.messages;
  assert.equal(panel.images, 2);
  assert.deepEqual(c.images.get(panel.n).map((i) => i.data), ['AAAA', 'BBBB']);
  assert.deepEqual([panel.out, c.outputs.get(panel.n).text], [1, 'Panel 2'], 'its text still opens from its line');
  assert.equal(failed.images, undefined, 'a failed call shows no images');
  assert.deepEqual([widget.widget, widget.detail, c.widgets.get(widget.n)], [true, 'p95_latency', { code, title: 'p95_latency' }]);
  assert.equal(empty.widget, undefined, 'nothing to draw');
  const sent = JSON.stringify(c.messages);
  assert.ok(!sent.includes('AAAA') && !sent.includes('Latency'), 'the chat itself carries only that there is something to show');

  // a session driving a browser returns a screenshot nearly every call: only the latest are kept
  const s = dw.freshChat();
  for (let i = 0; i < 70; i++) {
    dw.chatIngest(s, JSON.stringify(assistant([toolUse('s' + i, 'mcp__Claude_Browser__computer', {})], { id: 'a' + i })));
    dw.chatIngest(s, JSON.stringify(user([{ type: 'tool_result', tool_use_id: 's' + i, content: [png('S' + i)] }])));
  }
  assert.equal(s.images.size, 60);
  assert.equal(s.images.has(s.messages[0].n), false, 'the oldest let go');
  assert.equal(s.images.get(s.messages[69].n)[0].data, 'S69');
});

test('visuals: a widget runs in a page of its own, sandboxed, with the names the Claude app gives widgets', () => {
  const page = dw.widgetPage('<div id="x" style="color: var(--text-primary)">hi</div><script>sendPrompt("more")</script>', 'a <b> chart');
  assert.ok(page.startsWith('<!DOCTYPE html>'));
  assert.ok(page.includes('<title>a &lt;b&gt; chart</title>'), 'the title escaped');
  assert.ok(page.indexOf('window.sendPrompt') < page.indexOf('<div id="x"'), 'sendPrompt is there before its code runs');
  for (const name of ['--text-primary', '--surface-1', '--border', '--bg-neutral', '.c-blue', '.sr-only', 'tabler-icons']) assert.ok(page.includes(name), name);
  assert.match(dw.WIDGET_CSP, /^sandbox allow-scripts /, 'no origin of its own: it cannot reach the API or the page around it');
  assert.ok(!/allow-same-origin/.test(dw.WIDGET_CSP));
  assert.match(dw.WIDGET_CSP, /default-src 'none'/);
  assert.match(dw.WIDGET_CSP, /connect-src https:\/\/cdnjs\.cloudflare\.com/, 'only the CDNs');
});

test("tasks: Claude's task list, from the CLI's task tools, TodoWrite and the desktop app's list", () => {
  const states = (tasks) => tasks.map((t) => `${t.status}:${t.text}`);
  const ok = (id, content, extra = {}) => user([{ type: 'tool_result', tool_use_id: id, content }], extra);

  // the CLI: TaskCreate (its id comes back with the result), TaskUpdate by id; failed calls change nothing
  let c = dw.freshChat();
  for (const e of [
    assistant([toolUse('c1', 'TaskCreate', { subject: 'Fix the build', activeForm: 'Fixing the build' })], { id: 'a1' }),
    ok('c1', 'Task #1 created successfully: Fix the build', { toolUseResult: { task: { id: '1', subject: 'Fix the build' } } }),
    assistant([toolUse('c2', 'TaskCreate', { subject: 'Run the tests' })], { id: 'a2' }),
    ok('c2', 'Task #2 created successfully: Run the tests'), // no toolUseResult: the id from the text
    assistant([toolUse('u1', 'TaskUpdate', { taskId: '1', status: 'in_progress' })], { id: 'a3' }),
    ok('u1', 'Updated task #1 status'),
    assistant([toolUse('u2', 'TaskUpdate', { taskId: '2', status: 'completed' })], { id: 'a4' }),
    user([{ type: 'tool_result', tool_use_id: 'u2', content: 'No such task', is_error: true }]),
  ]) dw.chatIngest(c, JSON.stringify(e));
  assert.deepEqual(c.tasks, [
    { text: 'Fix the build', status: 'in_progress', active: 'Fixing the build', id: '1' },
    { text: 'Run the tests', status: 'pending', id: '2' },
  ]);
  const tasks = c.tasks;
  dw.taskStep(tasks, 'TaskUpdate', { taskId: '2', status: 'deleted' });
  dw.taskStep(tasks, 'TaskUpdate', { taskId: '1', status: 'completed', subject: 'Fix the build on CI' });
  assert.deepEqual(states(tasks), ['completed:Fix the build on CI']);
  assert.equal(dw.taskStep(tasks, 'TaskUpdate', { taskId: '9', status: 'completed' }), false, 'no such task');
  dw.taskStep(tasks, 'TaskCreate', { subject: 'Next piece of work' }, { task: { id: '3' } });
  assert.deepEqual(states(tasks), ['pending:Next piece of work'], 'all done: a new list starts');

  // TodoWrite: the whole list each time
  const todo = [];
  dw.taskStep(todo, 'TodoWrite', { todos: [{ content: 'a', status: 'completed', activeForm: 'Doing a' }, { content: 'b', status: 'weird' }] });
  assert.deepEqual(todo, [{ text: 'a', status: 'completed', active: 'Doing a' }, { text: 'b', status: 'pending' }]);

  // the desktop app's list: items, advance, done/start by number, and wrap_up checks it all off
  const plan = [];
  const step = (input) => dw.taskStep(plan, 'mcp__ccd_turn__update_plan', input);
  step({ items: [{ content: 'Look', status: 'in_progress' }, { content: 'Build', status: 'pending' }, { content: 'Test', status: 'pending' }], scope: 'first_task' });
  step({ advance: true });
  assert.deepEqual(states(plan), ['completed:Look', 'in_progress:Build', 'pending:Test']);
  step({ done: [2], start: 3 });
  assert.deepEqual(states(plan), ['completed:Look', 'completed:Build', 'in_progress:Test']);
  step({ done: [7], start: 0 });
  assert.equal(plan.length, 3, 'numbers out of range change nothing');
  step({ items: [{ content: 'Look', status: 'completed' }, { content: 'Report', status: 'pending' }] });
  dw.taskStep(plan, 'mcp__ccd_turn__wrap_up', { recap: 'done' });
  assert.deepEqual(states(plan), ['completed:Look', 'completed:Report']);

  // kept short
  const many = [];
  dw.taskStep(many, 'TodoWrite', { todos: Array.from({ length: 80 }, (_, i) => ({ content: 'x'.repeat(300) + i, status: 'pending' })) });
  assert.equal(many.length, 50);
  assert.equal(many[0].text.length, 200);
});

test('http: the Claude CLI is checked before a session starts, and its problems are said plainly', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const cli = async (fresh) => JSON.parse((await request(port, { url: '/api/cli' + (fresh ? '?fresh=1' : ''), host })).body);
  const cwd = path.join(tmp, 'cli-check');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    // found and logged in: its version, and nothing about the account
    fs.rmSync(path.join(path.dirname(process.env.DWARFWATCH_ROSTER), 'default-model.json'), { force: true });
    const ok = await cli(true);
    assert.deepEqual(ok, { found: true, version: '2.1.0', loggedIn: true, problem: '', defaultModel: null });

    // logged out: said before anything starts, and the start is refused with the same words
    process.env.FAKE_CLAUDE_LOGGED_OUT = '1';
    const out = await cli(true);
    assert.equal(out.loggedIn, false);
    assert.match(out.problem, /claude auth login/);
    const refused = await post('start', { cwd, text: 'hi' });
    assert.equal(refused.status, 409);
    assert.equal(JSON.parse(refused.body).error, out.problem);
    delete process.env.FAKE_CLAUDE_LOGGED_OUT;
    assert.equal((await cli(true)).problem, '');

    // logged out halfway: the turn's "Please run /login" (not possible here) becomes how to log in
    const { id } = JSON.parse((await post('start', { cwd, text: 'logout now' })).body);
    let c;
    for (let i = 0; i < 100; i++) {
      c = JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
      if (c.error) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(c.error, /isn't logged in.*claude auth login/);
    // started without a model: the one it reported is the default the form names from now on
    assert.deepEqual((await cli(false)).defaultModel, { model: 'claude-opus-5-6', from: 'seen' });
  } finally {
    delete process.env.FAKE_CLAUDE_LOGGED_OUT;
    dw.endAllDrivers();
    server.close();
  }

  // no CLI at all (the command is read when the server loads, so this runs in a process of its own)
  const missing = JSON.parse(require('child_process').execFileSync(process.execPath,
    ['-e', "require('./server.js').checkCli().then((r) => process.stdout.write(JSON.stringify(r)))"],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, DWARFWATCH_CLAUDE: 'dwarfwatch-no-such-cli' }, encoding: 'utf8' }));
  assert.deepEqual(missing, { found: false, version: '', loggedIn: false });
});

test('http: a usage reading typed into the settings, saved, used and cleared', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const send = (data, headers = { 'X-Dwarfwatch': '1' }) => request(port, { method: 'POST', url: '/api/calibration', host,
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const file = process.env.DWARFWATCH_CALIBRATION;
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  const now = Date.now(), min = 60 * 1000, iso = (t) => new Date(t).toISOString();
  const reading = (five, week, fiveIn = 120 * min, weekIn = 3 * 24 * 60 * min) => ({
    fiveHour: { percent: five, resetsAt: iso(now + fiveIn) }, weekly: { percent: week, resetsAt: iso(now + weekIn) } });
  try {
    fs.writeFileSync(file, JSON.stringify({ plan: 'Max', measuredAt: iso(now - 9 * 24 * 60 * min), fiveHour: { percent: 1, resetsAt: iso(now) }, weekly: { percent: 1, resetsAt: iso(now) } }));
    assert.equal((await send(reading(30, 20), {})).status, 403, 'only from our own page');
    assert.equal((await request(port, { url: '/api/calibration', host, headers: { 'X-Dwarfwatch': '1' } })).status, 403, 'POST only');

    // nonsense is refused with a reason
    const refused = async (data, re) => { const r = await send(data); assert.equal(r.status, 409); assert.match(JSON.parse(r.body).error, re); };
    await refused(reading(130, 20), /5-hour limit's percentage/);
    await refused(reading(30, 20, 7 * 60 * min), /5-hour limit's reset time/);
    await refused(reading(30, 20, 120 * min, 9 * 24 * 60 * min), /weekly limit's reset time/);
    await refused(reading(0, 20), /0%.*above 0%/, 'a 0% window with no earlier scale');

    // saved as read now, the plan kept, and the meters worked out from it at once
    const saved = await send(reading(30, 20));
    assert.equal(saved.status, 200);
    const cal = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(cal.plan, 'Max');
    assert.ok(Math.abs(Date.parse(cal.measuredAt) - now) < 60 * 1000, 'dated now');
    assert.deepEqual([cal.fiveHour.percent, cal.weekly.percent], [30, 20]);
    const usage = JSON.parse(saved.body).usage;
    if (usage) assert.equal(usage.calibratedAt, cal.measuredAt); // (null when there is nothing in the window to scale by)

    // a window that just reset (0%) keeps the scale from the reading before
    if (cal.fiveHour.capacity) {
      assert.equal((await send(reading(0, 25))).status, 200);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fiveHour.capacity, cal.fiveHour.capacity);
    }

    // turned off: no file, no meters
    const off = await send({ off: true });
    assert.equal(off.status, 200);
    assert.equal(fs.existsSync(file), false);
    assert.equal(dw.usage(), null);
  } finally {
    if (before) fs.writeFileSync(file, before); else fs.rmSync(file, { force: true });
    server.close();
  }
});

test('http: about, for the settings panel', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const about = JSON.parse((await request(port, { url: '/api/about', host: 'localhost:' + port })).body);
    assert.equal(about.version, require('../package.json').version);
    assert.equal(about.dataDir, path.dirname(process.env.DWARFWATCH_ROSTER || path.join(tmp, 'data', 'roster.json')));
  } finally {
    server.close();
  }
});

// --- the chat panel ---------------------------------------------------------------------------------

test('chat: prompts, replies and tool calls, in order and each once', () => {
  const c = dw.freshChat();
  const entries = [
    { ...user('fix the bug'), uuid: 'u1' },
    { ...assistant([text('Looking.'), toolUse('t1', 'Read', { file_path: '/x/app.js' })]), uuid: 'a1' },
    { ...assistant([text('Looking.'), toolUse('t1', 'Read', { file_path: '/x/app.js' })]), uuid: 'a1' }, // written again
    { ...user([toolResult('t1')]), uuid: 'u2' },
    { ...assistant([toolUse('t2', 'Bash', { command: 'npm test' })], { id: 'msg_2' }), uuid: 'a2' },
    { ...user([toolResult('t2', true)]), uuid: 'u3' },
    { ...user('<command-name>/compact</command-name>\n<command-args>keep tests</command-args>'), uuid: 'u4' },
    { ...user('<local-command-stdout>Compacted</local-command-stdout>'), uuid: 'u5' },
    { ...user('summary of before', { isCompactSummary: true }), uuid: 'u6' },
    { ...user('hook context', { isMeta: true }), uuid: 'u7' },
    { ...user('<task-notification>agent done</task-notification>', { origin: { kind: 'task' } }), uuid: 'u8' },
    { ...assistant([toolUse('t3', 'Edit', { file_path: '/x/b.js' }), { type: 'thinking', thinking: 'hm' }], { id: 'msg_3' }), uuid: 'a3' },
    { ...user([text('[Request interrupted by user]')]), uuid: 'u9' },
    { ...user('this quotes <command-name>/x</command-name> mid-text'), uuid: 'u10' }, // not a command
    { ...user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>1</command-args>'), uuid: 'u11' },
    // how the CLI records a model change made from Dwarfwatch: message after the name, then what it printed
    { ...user('<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>'), uuid: 'u12' },
    { ...user('<local-command-stdout>Set model to `sonnet (claude-sonnet-5-5)`</local-command-stdout>'), uuid: 'u13' },
  ];
  for (const e of entries) dw.chatIngest(c, JSON.stringify(e));
  assert.deepEqual(c.messages.map((m) => [m.kind, m.text || `${m.tool} ${m.detail} ${m.state}`]), [
    ['user', 'fix the bug'],
    ['assistant', 'Looking.'],
    ['tool', 'Read app.js ok'],
    ['tool', 'Bash npm test error'],
    ['user', '/compact keep tests'],
    ['note', 'Compacted'], // what the command printed
    ['note', 'Conversation compacted'],
    ['event', '<task-notification>agent done</task-notification>'],
    ['tool', 'Edit b.js stopped'],
    ['thinking', 'hm'],
    ['note', 'Interrupted'],
    ['user', 'this quotes <command-name>/x</command-name> mid-text'],
    ['user', '/review 1'],
    ['user', '/model sonnet'],
    ['note', 'Set model to sonnet (claude-sonnet-5-5)'],
  ]);
  assert.deepEqual(c.messages.map((m) => m.n), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14], 'each message numbered once');
});

test('chat: only the latest messages are kept, read incrementally from the file', async () => {
  const file = path.join(tmp, 'chat.jsonl');
  const many = Array.from({ length: 450 }, (_, i) => ({ ...user('prompt ' + i), uuid: 'p' + i }));
  fs.writeFileSync(file, jsonl(many));
  const c = await dw.readChat(file);
  assert.equal(c.messages.length, 400);
  assert.equal(c.messages[0].text, 'prompt 50');
  const v = c.version;
  assert.equal((await dw.readChat(file)).version, v, 'nothing new: same version');
  fs.appendFileSync(file, jsonl([{ ...assistant([text('done')]), uuid: 'x' }]));
  const again = await dw.readChat(file);
  assert.ok(again.version > v);
  assert.equal(again.messages.at(-1).text, 'done');
});

test('chat: reads at the same time see each line once', async () => {
  const file = path.join(tmp, 'chat-race.jsonl');
  fs.writeFileSync(file, jsonl(Array.from({ length: 50 }, (_, i) => ({ ...user('p' + i), uuid: 'r' + i }))));
  const [a, b] = await Promise.all([dw.readChat(file), dw.readChat(file)]);
  assert.equal(a, b);
  assert.equal(a.messages.length, 50);
  assert.deepEqual(a.messages.map((m) => m.n), Array.from({ length: 50 }, (_, i) => i));
});

test('chat: a transcript that shrinks is read again as a new generation', async () => {
  const file = path.join(tmp, 'chat-gen.jsonl');
  fs.writeFileSync(file, jsonl([{ ...user('first one, a long prompt'), uuid: 'g1' }, { ...user('second'), uuid: 'g2' }]));
  const before = await dw.readChat(file);
  const { gen, version } = before;
  fs.writeFileSync(file, jsonl([{ ...user('other'), uuid: 'g3' }]));
  const after = await dw.readChat(file);
  assert.notEqual(after.gen, gen, 'the page must not keep messages by number');
  assert.ok(after.version > version);
  assert.deepEqual(after.messages.map((m) => [m.n, m.text]), [[0, 'other']]);
});

// --- the HTTP server --------------------------------------------------------------------------------

function request(port, { method = 'GET', url = '/', host = 'localhost', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: host, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('http: guards, the page and the state of a live session', async () => {
  // a running session: this test process, with a transcript in its project folder
  const cwd = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(CLAUDE, 'sessions'), { recursive: true });
  // named by the CLI after its folder, as it names any session nobody named
  const sessionFile = path.join(CLAUDE, 'sessions', process.pid + '.json');
  const live = { pid: process.pid, sessionId: 'live-1', cwd, status: 'busy', startedAt: 1, hostSessionId: 'local_abc-123', name: 'proj-2', nameSource: 'derived' };
  fs.writeFileSync(sessionFile, JSON.stringify(live));
  // the desktop app's metadata for it, with its pull requests
  const meta = path.join(process.env.LOCALAPPDATA, 'Claude-Data', 'install', 'claude-code-sessions', 'a', 'b');
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(path.join(meta, 'local_abc-123.json'), JSON.stringify({
    sessionId: 'local_abc-123', prs: [{ prNumber: 1, state: 'MERGED' }, { prNumber: 2, state: 'OPEN' }, { prNumber: 3, state: 'OPEN' }],
  }));
  const folder = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'live-1.jsonl'), jsonl([
    user('make it so'),
    assistant([toolUse('t1', 'Edit', { file_path: path.join(cwd, 'a.js') })], { usage: { input_tokens: 100, output_tokens: 7 } }),
  ]));

  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    assert.equal((await request(port, { url: '/api/state', host: 'evil.test' })).status, 403, 'foreign Host (DNS rebinding)');
    assert.equal((await request(port, { method: 'POST', url: '/api/open', body: 'live-1' })).status, 403, 'no custom header');
    assert.equal((await request(port, { url: '/api/dwarf' })).status, 403, 'GET where POST is needed');
    assert.equal((await request(port, { url: '/nope' })).status, 404);
    assert.equal((await request(port, { url: '/server.js' })).status, 404, 'only the page and mine.js are served');
    const page = await request(port, { url: '/' });
    assert.equal(page.status, 200);
    assert.match(page.body, /<html/i);

    const res = await request(port, { url: '/api/state?view=v1&app=1', host: 'localhost:' + port });
    assert.equal(res.status, 200);
    const state = JSON.parse(res.body);
    assert.equal(state.reporter, true);
    assert.equal(state.sessions.length, 1);
    const s = state.sessions[0];
    assert.equal(s.id, 'live-1');
    assert.equal(s.name, 'proj-2', "the CLI's name when Dwarfwatch has none");
    assert.equal(s.openable, true);
    assert.equal(s.parent, null);
    assert.deepEqual(s.prs, { count: 3, open: 2, merged: 1 });
    assert.equal(s.prompt, 'make it so');
    assert.equal(s.toolCalls, 1);
    assert.deepEqual(s.feed.map((f) => f.detail), ['a.js']);
    assert.equal(s.pricing.tier, 'gold');
    assert.equal(typeof s.dwarf.id, 'string');

    // Dwarfwatch's name beats the CLI's derived one, but not one you or the Claude app gave it
    const nameNow = async () => JSON.parse((await request(port, { url: '/api/state', host: 'localhost:' + port })).body).sessions[0].name;
    dw.setSessionName('live-1', 'Make it so', 'prompt');
    assert.equal(await nameNow(), 'Make it so');
    fs.writeFileSync(sessionFile, JSON.stringify({ ...live, name: 'Chosen', nameSource: 'user' }));
    assert.equal(await nameNow(), 'Chosen');
    fs.writeFileSync(sessionFile, JSON.stringify({ ...live, name: undefined, nameSource: undefined }));
    assert.equal(await nameNow(), 'Make it so');

    const chat =await request(port, { url: '/api/chat?id=live-1' });
    assert.equal(chat.status, 200);
    const c = JSON.parse(chat.body);
    assert.deepEqual(c.messages.map((m) => m.kind), ['user', 'tool']);
    assert.equal(c.messages[0].text, 'make it so');
    assert.deepEqual(JSON.parse((await request(port, { url: '/api/chat?id=live-1&v=' + c.version })).body), { version: c.version, gen: c.gen, control: { driven: false, canSend: false }, same: true });
    assert.equal((await request(port, { url: '/api/chat?id=not-running' })).status, 404, 'only running sessions');
    assert.equal((await request(port, { url: '/api/chat?id=' + encodeURIComponent('../../x') })).status, 404);
    assert.equal((await request(port, { url: '/api/chat?id=live-1', host: 'evil.test' })).status, 403, 'foreign Host');

    // a tool call's output is served when you open it, for the chat's current generation only
    fs.appendFileSync(path.join(folder, 'live-1.jsonl'), jsonl([
      assistant([toolUse('t2', 'Bash', { command: 'npm test' })], { id: 'msg_2', sec: 1 }),
      user([{ type: 'tool_result', tool_use_id: 't2', content: 'ok 12 tests' }], { sec: 2 }),
    ]));
    const c2 = JSON.parse((await request(port, { url: '/api/chat?id=live-1' })).body);
    const ran = c2.messages.find((m) => m.kind === 'tool' && m.id === 't2');
    assert.equal(ran.out, 1);
    const output = (q, host) => request(port, { url: '/api/chat/output?id=live-1&' + q, host });
    const got = await output(`g=${c2.gen}&n=${ran.n}`);
    assert.equal(got.status, 200);
    assert.deepEqual(JSON.parse(got.body), { text: 'ok 12 tests', cut: 0 });
    assert.equal((await output(`g=${c2.gen + 1}&n=${ran.n}`)).status, 404, 'another generation');
    assert.equal((await output(`g=${c2.gen}&n=0`)).status, 404, 'a message with no output');
    assert.equal((await output(`g=${c2.gen}&n=${ran.n}`, 'evil.test')).status, 403, 'foreign Host');

    const settings = { method: 'POST', url: '/api/settings', headers: { 'X-Dwarfwatch': '1' } };
    const ok = await request(port, { ...settings, body: JSON.stringify({ schedule: { days: [1, 2], windows: [['08:00', '16:00']] } }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body).schedule, { days: [1, 2], windows: [['08:00', '16:00']] });
    assert.equal((await request(port, { ...settings, body: JSON.stringify({ schedule: 'x' }) })).status, 400);
    assert.equal((await request(port, { ...settings, body: '{' })).status, 400);
  } finally {
    server.close();
  }
});

// --- running sessions from the chat ------------------------------------------------------------------

test('http: a new enough CLI streams the reply as it is written, until the transcript has it', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const chatNow = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body);
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await chatNow(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 30)); }
    throw new Error('timed out waiting for ' + what);
  };
  const replies = (c) => (c.messages || []).filter((m) => m.kind === 'assistant').map((m) => m.text);
  const cwd = path.join(tmp, 'drive-stream');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_VERSION = '2.1.314';
  await dw.checkCli(true);
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'stream it' })).body);

    // as it is written, without the subagent's text that came in between
    let c = await until(id, (x) => x.live && x.live.text.startsWith('Hello'), 'the reply so far');
    assert.equal(c.live.text, 'Hello, wor');
    const args = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.args && m.args.includes(id)).pop().args;
    assert.ok(args.includes('--include-partial-messages'), 'asks the CLI for the reply as it is written');
    assert.deepEqual(replies(c), []);
    // finished, not in the transcript yet: still shown live, and only there
    c = await until(id, (x) => x.live && x.live.text === 'Hello, world', 'the finished block');
    assert.deepEqual(replies(c), []);
    // the transcript has it: a message, and no longer live
    c = await until(id, (x) => replies(x).length, 'the transcript to have it');
    assert.deepEqual(replies(c), ['Hello, world']);
    assert.equal(c.live, undefined);
    await until(id, (x) => !x.control.busy, 'the turn to end');

    // stopped halfway: what it had written goes, and nothing is added
    assert.equal((await post('send', { id, text: 'stream again' })).status, 200);
    await until(id, (x) => x.live && x.live.text === 'Hello, wor', 'the second reply so far');
    assert.equal((await post('stop', { id })).status, 200);
    c = await until(id, (x) => !x.control.busy && !x.live, 'the stop');
    assert.deepEqual(replies(c), ['Hello, world']);
  } finally {
    delete process.env.FAKE_CLAUDE_VERSION;
    await dw.checkCli(true);
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a failed API request the CLI tries again is shown until the API answers or the turn ends', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 30)); }
    throw new Error('timed out waiting for ' + what);
  };
  const cwd = path.join(tmp, 'drive-retry');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'retry now' })).body);
    // the first try got no answer (no status), the second a 529: the latest one, with the time till the next
    let c = await until(id, (x) => x.retry && x.retry.attempt === 2, 'the second try');
    const { inMs, ...rest } = c.retry;
    assert.deepEqual(rest, { attempt: 2, max: 10, status: 529, cause: 'overloaded' });
    assert.ok(inMs > 0 && inMs <= 800, 'counts down to the next try');
    assert.equal(c.busy, true);
    // the API answered and the turn ended: no longer shown
    c = await until(id, (x) => !x.busy, 'the reply');
    assert.equal(c.retry, null);
    assert.equal(c.error, '');

    // stopped while it waits to try again
    assert.equal((await post('send', { id, text: 'retry again' })).status, 200);
    await until(id, (x) => x.retry, 'a failed try');
    assert.equal((await post('stop', { id })).status, 200);
    c = await until(id, (x) => !x.busy, 'the stop');
    assert.equal(c.retry, null);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a new enough CLI suggests your next message after a turn, until you send one', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const cwd = path.join(tmp, 'drive-suggest');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_VERSION = '2.1.314';
  await dw.checkCli(true);
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'make a file' })).body);
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the permission prompt');
    assert.equal(c.suggestion, '', 'none while it works');
    const args = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.args && m.args.includes(id)).pop().args;
    const at = args.indexOf('--prompt-suggestions');
    assert.ok(at > 0 && args[at + 1] === 'true', 'passes --prompt-suggestions true');
    await post('answer', { id, request: c.pending[0].id, decision: 'allow' });
    c = await until(id, (x) => x.suggestion, 'the suggestion');
    assert.equal(c.suggestion, 'now read it back', 'on one line');
    assert.equal((await post('send', { id, text: 'again' })).status, 200);
    c = await control(id);
    assert.equal(c.suggestion, '', 'gone once you send something');
  } finally {
    delete process.env.FAKE_CLAUDE_VERSION;
    await dw.checkCli(true);
    dw.endAllDrivers();
    server.close();
  }
});

test('http: start a session, answer its permission prompt, stop it and end it', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data, extra = {}) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const logged = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cwd = path.join(tmp, 'drive');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(FAKE_LOG, ''); // this test reads the log from the start
  try {
    // guards: only Dwarfwatch's own page may start sessions
    assert.equal((await request(port, { method: 'POST', url: '/api/session/start', host, body: '{}' })).status, 403, 'no custom header');
    assert.equal((await post('start', { cwd, text: 'hi' }, { Origin: 'https://evil.test' })).status, 403, 'another site');
    assert.equal((await request(port, { url: '/api/session/start', host, headers: { 'X-Dwarfwatch': '1' } })).status, 403, 'GET');
    assert.equal((await post('nope', {})).status, 404);
    // bad input is refused with a reason
    assert.equal((await post('start', { cwd: path.join(tmp, 'missing'), text: 'hi' })).status, 409);
    assert.equal((await post('start', { cwd: 'relative', text: 'hi' })).status, 409);
    assert.equal((await post('start', { cwd, text: 'hi', model: 'gpt; rm -rf /' })).status, 409, 'only known models');
    assert.equal((await post('start', { resume: 'not-a-uuid' })).status, 409);
    assert.equal((await post('send', { id: 'nobody', text: 'hi' })).status, 409);

    const started = await post('start', { cwd, text: 'make a file', model: 'haiku' }, { Origin: 'http://' + host });
    assert.equal(started.status, 200);
    const { id, name } = JSON.parse(started.body);
    assert.match(id, /^[0-9a-f-]{36}$/);
    // named from the first message at once, then by the title call (no tools, nothing saved, message on stdin)
    assert.equal(name, 'make a file');
    for (let i = 0; i < 100 && dw.nameOf(id) === 'make a file'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(dw.nameOf(id), 'Title for make a file');
    assert.equal(JSON.parse(fs.readFileSync(dw.NAMES_FILE, 'utf8'))[id].name, 'Title for make a file', 'kept on disk');

    // it asks before writing; the chat shows the question
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the permission prompt');
    assert.equal(c.driven, true);
    assert.equal(c.canSend, true);
    assert.equal(c.busy, true);
    assert.equal(c.pending[0].tool, 'Write');
    assert.match(c.pending[0].input, /a\.txt\nhi/);
    assert.deepEqual(c.pending[0].suggestions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
    // with what it would change, for the diff: a new file in the session's folder
    assert.deepEqual(c.pending[0].change, { file: 'a.txt', created: true, edits: [{ before: '', after: 'hi', line: 1, all: false }] });

    // allow, and don't ask again: the answer carries the suggested permission change
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'always' })).status, 200);
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'allow' })).status, 409, 'answered once');
    c = await until(id, (x) => !x.busy, 'the turn to end');
    const answer = logged().find((m) => m.type === 'control_response');
    assert.deepEqual(answer.response.response, { behavior: 'allow', updatedInput: { file_path: 'a.txt', content: 'hi' },
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });

    // a second message, denied this time, then stopped
    assert.equal((await post('send', { id, text: 'again' })).status, 200);
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the second prompt');
    assert.equal((await post('stop', { id })).status, 200);
    await until(id, (x) => !x.busy && !x.pending.length, 'the stop');
    assert.ok(logged().some((m) => m.type === 'control_request' && m.request.subtype === 'interrupt'));

    // the CLI got the right flags, and messages as stream-json
    const args = logged()[0].args;
    for (const flag of ['-p', '--input-format', 'stream-json', '--output-format', '--permission-prompt-tool', 'stdio', '--session-id', id, '--model', 'haiku']) {
      assert.ok(args.includes(flag), 'passes ' + flag);
    }
    // Claude's terminal tools: an MCP server for this session alone, in a config file of its own
    const mcp = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.dwarfwatch;
    assert.equal(mcp.env.DWARFWATCH_SESSION, id);
    assert.match(mcp.args[0], /terminal-mcp\.js$/);
    assert.ok(!args.includes('--prompt-suggestions'), 'not to a CLI older than the one it was seen working in');
    // first it asks what can be typed with a / (for the chat's suggestions), then your message goes in
    assert.deepEqual(logged()[1].request, { subtype: 'initialize' });
    const { uuid, ...sent } = logged()[2]; // (with a uuid of its own, for the queue)
    assert.deepEqual(sent, { type: 'user', message: { role: 'user', content: 'make a file' } });
    assert.match(uuid, /^[0-9a-f-]{36}$/);
    const commands = JSON.parse((await request(port, { url: '/api/chat/commands?id=' + id, host })).body).commands;
    assert.deepEqual(commands, [
      { name: 'compact', description: 'Free up context by summarizing the conversation so far', hint: '<optional custom summarization instructions>' },
      { name: 'code-review', description: 'Review the current diff', hint: '[low|high]', aliases: ['review'] },
    ]);
    assert.equal((await request(port, { url: '/api/chat/commands?id=nope', host })).status, 404);

    // ending it ends the CLI
    assert.equal((await post('end', { id })).status, 200);
    c = await until(id, (x) => x.ended, 'the session to end');
    assert.equal(c.canSend, false);
    assert.equal((await post('send', { id, text: 'too late' })).status, 409);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a session started with model, effort and mode, then changed while it runs', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const cwd = path.join(tmp, 'drive-settings');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(FAKE_LOG, '');
  try {
    assert.equal((await post('start', { cwd, text: 'hi', effort: 'huge' })).status, 409, 'only known effort levels');
    assert.equal((await post('start', { cwd, text: 'hi', mode: 'bypassPermissions' })).status, 409, 'no bypass from a web page');
    const { id } = JSON.parse((await post('start', { cwd, text: 'hi', model: 'haiku', effort: 'low', mode: 'plan' })).body);
    let c = await until(id, (x) => x.model === 'claude-haiku-5-5', 'the CLI to name the model');
    assert.deepEqual([c.model, c.effort, c.mode], ['claude-haiku-5-5', 'low', 'plan']);
    const args = JSON.parse(fs.readFileSync(FAKE_LOG, 'utf8').split('\n')[0]).args;
    assert.equal(args[args.indexOf('--effort') + 1], 'low');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
    await post('answer', { id, request: c.pending[0].id, decision: 'deny' });
    await until(id, (x) => !x.busy, 'the first turn to end');

    // while it runs: model and mode through the CLI's requests, effort as the /effort command
    assert.equal((await post('settings', { id, model: 'sonnet', mode: 'acceptEdits' })).status, 200);
    c = await until(id, (x) => x.model === 'claude-sonnet-5-6' && x.mode === 'acceptEdits', 'the new model and mode');
    assert.equal((await post('settings', { id, effort: 'high' })).status, 200);
    c = await until(id, (x) => x.effort === 'high' && !x.busy, 'the effort change');
    assert.ok(fs.readFileSync(FAKE_LOG, 'utf8').includes('"content":"/effort high"'));
    assert.equal((await post('settings', { id, mode: 'bypassPermissions' })).status, 409);
    assert.equal((await post('settings', { id, model: 'gpt' })).status, 409);
    assert.equal((await post('settings', { id })).status, 409, 'nothing to change');
    // a manual session reports itself as "default": shown as manual
    const m = JSON.parse((await post('start', { cwd, text: 'hi', mode: 'manual' })).body);
    c = await until(m.id, (x) => x.mode && x.model, 'the second session');
    assert.equal(c.mode, 'manual');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('recent sessions: newest first, limited unless all are asked for, changes read again', async () => {
  const dir = path.join(CLAUDE, 'projects', 'C--work-recent');
  fs.mkdirSync(dir, { recursive: true });
  const ids = [1, 2, 3].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
  ids.forEach((id, i) => {
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ ...user(`prompt ${i + 1}`), cwd: tmp }) + '\n');
    fs.utimesSync(file, new Date(2030, 0, 1, 0, i), new Date(2030, 0, 1, 0, i));
  });
  const mine = (list) => list.filter((s) => ids.includes(s.id));
  assert.deepEqual(mine(await dw.recentSessions(Infinity)).map((s) => s.prompt), ['prompt 3', 'prompt 2', 'prompt 1']);
  assert.equal((await dw.recentSessions(2)).length, 2);
  const file = path.join(dir, `${ids[0]}.jsonl`);
  fs.appendFileSync(file, JSON.stringify(user('later')) + '\n');
  fs.utimesSync(file, new Date(2030, 0, 2), new Date(2030, 0, 2));
  assert.equal(mine(await dw.recentSessions(Infinity))[0].prompt, 'later');

  // named by the Claude app's title in the transcript, or by Dwarfwatch, which wins
  const named = path.join(dir, `${ids[1]}.jsonl`);
  fs.appendFileSync(named, JSON.stringify({ type: 'custom-title', customTitle: 'Stuck jobs on a store', sessionId: ids[1] }) + '\n');
  fs.utimesSync(named, new Date(2030, 0, 3), new Date(2030, 0, 3));
  const byId = async () => new Map(mine(await dw.recentSessions(Infinity)).map((s) => [s.id, s.name]));
  assert.equal((await byId()).get(ids[1]), 'Stuck jobs on a store');
  assert.equal((await byId()).get(ids[2]), '', 'no name: the page shows the prompt');
  dw.setSessionName(ids[2], 'Named here', 'haiku');
  assert.equal((await byId()).get(ids[2]), 'Named here');
});

test('http: a finished session can be read, read-only, with its tool output; only by a session id', async () => {
  const id = '0000000f-0000-4000-8000-00000000f1f1';
  const dir = path.join(CLAUDE, 'projects', 'C--work-finished');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), jsonl([
    { ...user('what broke?'), cwd: tmp },
    assistant([toolUse('f1', 'Bash', { command: 'npm test' })], { id: 'msg_f1' }),
    user([{ type: 'tool_result', tool_use_id: 'f1', content: '1 failed' }], { sec: 1 }),
    assistant([text('One test fails.')], { id: 'msg_f2', sec: 2 }),
  ]));
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  try {
    const res = await request(port, { url: '/api/chat?id=' + id, host });
    assert.equal(res.status, 200);
    const c = JSON.parse(res.body);
    assert.deepEqual(c.control, { driven: false, canSend: false, closed: true }, 'not running anywhere: it can be continued');
    assert.deepEqual(c.messages.map((m) => m.kind), ['user', 'tool', 'assistant']);
    assert.deepEqual(c.tasks, [], 'the task list comes with the chat');
    const out = await request(port, { url: `/api/chat/output?id=${id}&g=${c.gen}&n=${c.messages[1].n}`, host });
    assert.deepEqual(JSON.parse(out.body), { text: '1 failed', cut: 0 });

    assert.equal((await request(port, { url: '/api/chat?id=0000000f-0000-4000-8000-0000000000ff', host })).status, 404, 'no such transcript');
    assert.equal((await request(port, { url: '/api/chat?id=' + encodeURIComponent('../C--work-finished/' + id), host })).status, 404, 'not a path');
    assert.equal((await request(port, { url: '/api/chat?id=' + id, host: 'evil.test' })).status, 403, 'foreign Host');
    const sent = await request(port, { method: 'POST', url: '/api/session/send', host,
      headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ id, text: 'hi' }) });
    assert.notEqual(sent.status, 200, 'read-only until it is continued');
  } finally {
    server.close();
  }
});

test('session names: short, one line, and the title cleaned of what models add', () => {
  assert.equal(dw.shortName('  fix\n the   build '), 'fix the build');
  const long = dw.shortName('Right now Dwarfwatch is only in overlay mode. Could we have a toggle where it becomes a normal app?');
  assert.ok(long.length <= 60 && long.endsWith('…'), long);
  assert.ok(!/\s…$/.test(long), 'cut between words');
  assert.equal(dw.shortName('x'.repeat(100)).length, 60, 'one long word is cut anyway');
  assert.equal(dw.cleanTitle('"Dwarfwatch to normal window toggle."\n'), 'Dwarfwatch to normal window toggle');
  assert.equal(dw.cleanTitle('\n**Title:** Fix the build\nmore text'), 'Fix the build');
  assert.equal(dw.cleanTitle('Title: Fix the build'), 'Fix the build');
  assert.equal(dw.cleanTitle(''), '');
  assert.equal(dw.cleanTitle('word '.repeat(40)), '', 'a rambling reply is not a title');
});

test('images: sent as image blocks, refused when wrong, shown in the chat and served one by one', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const cwd = path.join(tmp, 'drive-images');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(FAKE_LOG, '');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  try {
    // only the image types and sizes the API takes
    assert.equal((await post('start', { cwd, text: 'hi', images: [{ type: 'image/svg+xml', data: png }] })).status, 409, 'no SVG');
    assert.equal((await post('start', { cwd, text: 'hi', images: [{ type: 'image/png', data: 'not base64!' }] })).status, 409);
    assert.equal((await post('start', { cwd, text: 'hi', images: 'x' })).status, 409);
    const big = 'A'.repeat(Math.ceil(5 * 1024 * 1024 / 3) * 4 + 4);
    assert.equal((await post('start', { cwd, text: 'hi', images: [{ type: 'image/png', data: big }] })).status, 409, 'over 5 MB');
    assert.equal((await post('start', { cwd, images: [] })).status, 409, 'no text and no images');

    // a first message of only an image is fine; it goes to the CLI as an image block
    const started = await post('start', { cwd, images: [{ type: 'image/png', data: png }] });
    assert.equal(started.status, 200);
    const { id } = JSON.parse(started.body);
    // and with text, the images come first, like the Claude app sends them
    for (let i = 0; i < 50 && !fs.readFileSync(FAKE_LOG, 'utf8').includes('"type":"user"'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await post('send', { id, text: 'what is this?', images: [{ type: 'image/png', data: png }, { type: 'image/jpeg', data: png }] })).status, 200);
    let sent = [];
    for (let i = 0; i < 50 && sent.length < 2; i++) {
      sent = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.type === 'user');
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(sent[0].message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }]);
    assert.deepEqual(sent[1].message.content.map((b) => b.type === 'image' ? b.source.media_type : b.text), ['image/png', 'image/jpeg', 'what is this?']);

    // the transcript has them: the chat says how many, and serves each
    const folder = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, id + '.jsonl'), jsonl([
      user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }]),
      user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }, text('what is this?')], { sec: 1 }),
      user([toolResult('t1'), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }], { sec: 2 }),
    ]));
    const c = JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body);
    assert.deepEqual(c.messages.map((m) => [m.kind, m.text, m.images]), [['user', '', 1], ['user', 'what is this?', 1]], 'a screenshot in a tool result is not yours');
    const img = (q, headers) => request(port, { url: `/api/chat/image?id=${id}&g=${c.gen}&${q}`, host, headers });
    const got = await img('n=' + c.messages[1].n + '&i=0');
    assert.equal(got.status, 200);
    assert.equal(Buffer.from(got.body, 'latin1').length > 0, true);
    assert.equal((await img('n=' + c.messages[1].n + '&i=1')).status, 404);
    assert.equal((await request(port, { url: `/api/chat/image?id=${id}&g=${c.gen + 1}&n=0&i=0`, host })).status, 404, 'another generation');
    assert.equal((await img('n=0&i=0', { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'not for other sites');
    assert.equal((await request(port, { url: `/api/chat/image?id=nobody&g=${c.gen}&n=0&i=0`, host })).status, 404);

    // a Grafana panel a tool call returned, and a chart Claude drew: the chat serves both
    fs.appendFileSync(path.join(folder, id + '.jsonl'), jsonl([
      assistant([toolUse('g1', 'mcp__grafana__get_panel_image', {}), toolUse('w1', 'mcp__visualize__show_widget', { title: 'p95', widget_code: '<p>p95 latency</p>' })], { sec: 3 }),
      user([{ type: 'tool_result', tool_use_id: 'g1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }], { sec: 4 }),
    ]));
    const c2 = JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body);
    const [panel, chart] = c2.messages.slice(-2);
    assert.deepEqual([panel.images, chart.widget], [1, true]);
    assert.equal((await img('n=' + panel.n + '&i=0')).status, 200, "a tool call's image, like yours");
    const widget = (n, headers) => request(port, { url: `/api/chat/widget?id=${id}&g=${c2.gen}&n=${n}`, host, headers });
    const got2 = await widget(chart.n);
    assert.equal(got2.status, 200);
    assert.match(got2.headers['content-type'], /^text\/html/);
    assert.match(got2.headers['content-security-policy'], /^sandbox allow-scripts/);
    assert.ok(got2.body.includes('<p>p95 latency</p>'));
    assert.equal((await widget(panel.n)).status, 404, 'not a widget');
    assert.equal((await widget(chart.n, { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'not for other sites');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a session started in its own worktree, only in a git repository, and resumed there', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const saved = (id) => JSON.parse(fs.readFileSync(dw.drivenFile(), 'utf8')).find((e) => e.id === id);
  const argsOf = async (id) => { // what the CLI was started with, once it has started
    for (let i = 0; i < 100; i++) {
      const log = fs.existsSync(FAKE_LOG) ? fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
      const hit = log.filter((m) => m.args && m.args.includes(id)).pop();
      if (hit) return hit.args;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the CLI did not start');
  };
  const plain = path.join(tmp, 'drive-wt-plain'), repo = path.join(tmp, 'drive-wt-repo');
  fs.mkdirSync(plain, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  require('child_process').execFileSync('git', ['init', '-q'], { cwd: repo });
  try {
    // not a repository: said before anything starts
    const refused = await post('start', { cwd: plain, text: 'go', worktree: true });
    assert.equal(refused.status, 409);
    assert.match(JSON.parse(refused.body).error, /git repository/);

    // a repository: --worktree with a name from the session id; the session moves to the folder it reports
    const started = JSON.parse((await post('start', { cwd: repo, text: 'make a file', worktree: true })).body);
    const { id } = started;
    assert.equal(started.worktree, 'dw-' + id.slice(0, 8));
    const args = await argsOf(id);
    assert.equal(args[args.indexOf('--worktree') + 1], started.worktree);
    const wt = path.join(repo, '.claude', 'worktrees', started.worktree);
    // its transcript, filed under the worktree's folder as the real CLI does at once
    const folder = path.join(CLAUDE, 'projects', wt.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, id + '.jsonl'), jsonl([user('make a file', { cwd: wt })]));
    const c = await until(id, (x) => x.cwd === wt, 'the worktree folder');
    assert.equal(saved(id).cwd, wt, 'resumed in the worktree after a restart');
    await post('answer', { id, request: (await until(id, (x) => x.pending && x.pending.length, 'the prompt')).pending[0].id, decision: 'deny' });
    assert.ok(c);

    // continued: in the worktree, never a second one
    await post('end', { id });
    await until(id, (x) => x.ended, 'the end');
    const again = JSON.parse((await post('start', { resume: id, worktree: true })).body);
    assert.equal(again.cwd, wt, JSON.stringify(again));
    // (a resume logs its args again: the latest are the resume's)
    for (let i = 0; i < 100 && !(await argsOf(id)).includes('--resume'); i++) await new Promise((r) => setTimeout(r, 50));
    const resumed = await argsOf(id);
    assert.ok(resumed.includes('--resume') && !resumed.includes('--worktree'));

    // without asking for one: no worktree
    const { id: other } = JSON.parse((await post('start', { cwd: repo, text: 'go' })).body);
    assert.ok(!(await argsOf(other)).includes('--worktree'));
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: sessions Dwarfwatch runs are saved, and resumed after a restart', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const saved = (id) => JSON.parse(fs.readFileSync(dw.drivenFile(), 'utf8')).find((e) => e.id === id);
  const logged = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cwd = path.join(tmp, 'drive-resume');
  fs.mkdirSync(cwd, { recursive: true });
  const liveFile = path.join(CLAUDE, 'sessions', '4242424242.json'), closingFile = path.join(CLAUDE, 'sessions', '4242424243.json');
  try {
    // started: saved with what was picked, busy while its turn runs, idle once it is done
    const { id } = JSON.parse((await post('start', { cwd, text: 'make a file', model: 'haiku', effort: 'high', mode: 'plan' })).body);
    assert.deepEqual({ ...saved(id), startedAt: 0 }, { id, cwd, model: 'haiku', effort: 'high', mode: 'plan', thinking: '', busy: true, startedAt: 0 });
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the permission prompt');
    await post('answer', { id, request: c.pending[0].id, decision: 'allow' });
    await until(id, (x) => !x.busy, 'the turn to end');
    assert.equal(saved(id).busy, false);
    // a model change is kept as its alias
    await post('settings', { id, model: 'sonnet' });
    for (let i = 0; i < 100 && saved(id).model !== 'sonnet'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(saved(id).model, 'sonnet');
    // ended on purpose: not resumed
    await post('end', { id });
    assert.equal(saved(id), undefined);

    // after a restart: one cut off mid-turn comes back, unless its folder is gone; one open elsewhere is waited
    // for (a CLI of the server before may still be on its way out), and dropped if it stays open. Idle ones
    // sleep till your next message.
    const crypto = require('crypto');
    const [cut, gone, elsewhere, closing] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const transcript = (sid, dir) => {
      const folder = path.join(CLAUDE, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, sid + '.jsonl'), jsonl([user('do the thing', { cwd: dir })]));
    };
    transcript(cut, cwd);
    transcript(gone, path.join(tmp, 'no-such-folder'));
    transcript(elsewhere, cwd);
    transcript(closing, cwd);
    fs.writeFileSync(liveFile, JSON.stringify({ pid: process.pid, sessionId: elsewhere, cwd, status: 'idle', startedAt: 1 }));
    fs.writeFileSync(closingFile, JSON.stringify({ pid: process.ppid, sessionId: closing, cwd, status: 'idle', startedAt: 1 }));
    fs.writeFileSync(dw.drivenFile(), JSON.stringify([
      { id: cut, cwd, model: 'sonnet', effort: 'low', mode: 'acceptEdits', thinking: '4000', busy: true },
      { id: gone, cwd, model: '', effort: '', mode: '', busy: false },
      { id: elsewhere, cwd, model: '', effort: '', mode: '', busy: true },
      { id: closing, cwd, model: 'haiku', effort: '', mode: '', busy: false },
      { id: 'not-a-session', cwd },
    ]));
    await dw.resumeDriven({ tries: 4, wait: 300 });
    assert.ok(saved(elsewhere), 'kept while it is open elsewhere');
    assert.deepEqual({ asleep: saved(closing).asleep, model: saved(closing).model }, { asleep: true, model: 'haiku' }, 'idle: asleep, with its settings');
    const startedWith = () => logged().filter((m) => m.args && m.args.includes(cut)).pop();
    for (let i = 0; i < 100 && !startedWith(); i++) await new Promise((r) => setTimeout(r, 50));
    const { args } = startedWith();
    for (const flag of ['--resume', cut, '--model', 'sonnet', '--effort', 'low', '--permission-mode', 'acceptEdits']) assert.ok(args.includes(flag), 'passes ' + flag);
    for (let i = 0; i < 100 && saved(elsewhere); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!logged().some((m) => m.args && (m.args.includes(gone) || m.args.includes(elsewhere) || m.args.includes(closing))), 'not started');

    // asleep: the chat can write to it; while it is open elsewhere that is refused, then it wakes as it was
    c = await control(closing);
    assert.deepEqual({ driven: c.driven, canSend: c.canSend, asleep: c.asleep, busy: c.busy, model: c.model }, { driven: true, canSend: true, asleep: true, busy: false, model: 'haiku' });
    assert.match(JSON.parse((await post('send', { id: closing, text: 'hello again' })).body).error, /open in the Claude app/);
    fs.rmSync(closingFile); // its CLI has gone now
    assert.equal((await post('send', { id: closing, text: 'make a file' })).status, 200);
    c = await until(closing, (x) => x.pending && x.pending.length === 1, 'the woken turn');
    assert.equal(c.asleep, undefined);
    assert.ok(logged().some((m) => m.args && m.args.includes(closing) && m.args.includes('--resume') && m.args.includes('haiku')), 'woken with --resume and its model');
    assert.equal(saved(closing).asleep, undefined, 'awake');
    await post('answer', { id: closing, request: c.pending[0].id, decision: 'allow' });
    await until(closing, (x) => !x.busy, 'the turn to end');
    // the thinking budget has no flag: it is set again once the CLI runs
    for (let i = 0; i < 100 && !logged().some((m) => m.request && m.request.subtype === 'set_max_thinking_tokens' && m.request.max_thinking_tokens === 4000); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(logged().some((m) => m.request && m.request.subtype === 'set_max_thinking_tokens' && m.request.max_thinking_tokens === 4000), 'thinking budget set again');
    assert.equal(saved(cut).thinking, '4000');
    assert.equal(saved(gone), undefined);
    assert.equal(saved(elsewhere), undefined);
    assert.equal(saved(cut).busy, true, 'still cut off');

    // its last turn was cut off: the chat says so until you send something
    c = await control(cut);
    assert.equal(c.driven, true);
    assert.equal(c.canSend, true);
    assert.equal(c.interrupted, true);
    assert.equal(c.model, 'sonnet', 'the model it was resumed with, before the CLI has named it');
    assert.equal((await post('send', { id: cut, text: 'Continue where you left off.' })).status, 200);
    c = await until(cut, (x) => x.pending && x.pending.length === 1, 'the continued turn');
    assert.equal(c.interrupted, false);
    await post('answer', { id: cut, request: c.pending[0].id, decision: 'allow' });
    await until(cut, (x) => !x.busy, 'the turn to end');
    assert.equal(saved(cut).busy, false);
  } finally {
    fs.rmSync(liveFile, { force: true });
    fs.rmSync(closingFile, { force: true });
    dw.endAllDrivers();
    server.close();
  }
});

test('http: an idle session sleeps, wakes with your next message, and makes room at the limit', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const wait = async (ok, what) => {
    for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const until = async (id, ok, what) => { let c; await wait(async () => ok(c = await control(id)), what); return c; };
  const saved = (id) => JSON.parse(fs.readFileSync(dw.drivenFile(), 'utf8')).find((e) => e.id === id);
  const runs = (id) => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.args && m.args.includes(id));
  const later = (ms) => Date.now() + ms;
  const HOUR = 60 * 60 * 1000;
  const cwd = path.join(tmp, 'drive-sleep');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'make a file', model: 'haiku' })).body);
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the permission prompt');
    dw.sleepIdle(later(3 * HOUR));
    assert.equal((await control(id)).pending.length, 1, 'waiting for you: never sleeps');
    await post('answer', { id, request: c.pending[0].id, decision: 'allow' });
    await until(id, (x) => !x.busy, 'the turn to end');
    dw.sleepIdle(later(HOUR / 2));
    assert.equal((await control(id)).asleep, undefined, 'idle for less than an hour: awake');
    // (the real CLI has written its transcript by now, which waking it needs)
    const folder = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, id + '.jsonl'), jsonl([user('make a file', { cwd })]));

    // idle for an hour, no chat asking about it for a minute: asleep, settings kept, and they can change
    dw.sleepIdle(later(2 * HOUR));
    c = await until(id, (x) => x.asleep, 'it to sleep');
    assert.deepEqual({ canSend: c.canSend, busy: c.busy, model: c.model }, { canSend: true, busy: false, model: 'haiku' });
    assert.equal(saved(id).asleep, true);
    assert.equal((await post('settings', { id, mode: 'plan' })).status, 200);
    assert.equal(saved(id).mode, 'plan');
    // your message wakes it, resumed with them
    assert.equal((await post('send', { id, text: 'make a file' })).status, 200);
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the woken turn');
    assert.equal(runs(id).length, 2);
    for (const flag of ['--resume', '--model', 'haiku', '--permission-mode', 'plan']) assert.ok(runs(id)[1].args.includes(flag), 'passes ' + flag);
    await post('answer', { id, request: c.pending[0].id, decision: 'allow' });
    await until(id, (x) => !x.busy, 'the turn to end');
    // ended while asleep: forgotten, so it is closed
    dw.sleepIdle(later(2 * HOUR));
    await until(id, (x) => x.asleep, 'it to sleep again');
    assert.equal((await post('end', { id })).status, 200);
    assert.equal(saved(id), undefined);
    assert.equal((await control(id)).closed, true);

    // at the limit, a new session puts the idle one used longest ago to sleep (/effort ends its turn at once,
    // and no chat asks about these)
    const ids = [];
    for (let i = 0; i < dw.DRIVE_MAX; i++) {
      const out = JSON.parse((await post('start', { cwd, text: '/effort low' })).body);
      assert.ok(out.id, JSON.stringify(out));
      ids.push(out.id);
      await wait(() => saved(out.id) && saved(out.id).busy === false, 'its turn to end');
    }
    const extra = JSON.parse((await post('start', { cwd, text: '/effort low' })).body);
    assert.ok(extra.id, JSON.stringify(extra));
    await wait(() => saved(ids[0]).asleep === true, 'the oldest to sleep');
    assert.ok(ids.slice(1).every((x) => !saved(x).asleep), 'only that one');
    // all open in a chat: none can sleep, so no room
    for (const x of [...ids.slice(1), extra.id]) await control(x);
    assert.match(JSON.parse((await post('start', { cwd, text: '/effort low' })).body).error, /at most \d+ sessions at once/);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('files: listed from git or a walk, and ranked by what was typed after @', () => {
  const files = ['src/main.js', 'src/lib/mainframe.txt', 'README.md', 'docs/domain.md', 'test/main.test.js'];
  assert.deepEqual(dw.rankFiles(files, 'main'), ['src/main.js', 'test/main.test.js', 'src/lib/mainframe.txt', 'docs/domain.md'],
    'the name starting with it first, shorter first; then the name containing it');
  assert.deepEqual(dw.rankFiles(files, 'SRC/'), ['src/main.js', 'src/lib/mainframe.txt'], 'a path, without case');
  assert.deepEqual(dw.rankFiles(files, 'src\\lib'), ['src/lib/mainframe.txt'], 'backslashes as typed on Windows');
  assert.deepEqual(dw.rankFiles(files, '', 2), ['README.md', 'src/main.js']);
  assert.deepEqual(dw.rankFiles(files, 'zzz'), []);

  // a plain folder is walked, leaving out dependencies and build output
  const dir = path.join(tmp, 'files-walk');
  for (const f of ['a.txt', 'sub/b.txt', 'node_modules/x/c.js', 'bin/d.dll']) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'x');
  }
  assert.deepEqual(dw.filesOf(dir).sort(), ['a.txt', 'sub/b.txt']);
  // a repository: git's list, without what .gitignore leaves out
  const repo = path.join(tmp, 'files-repo');
  fs.mkdirSync(path.join(repo, 'out'), { recursive: true });
  require('child_process').execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.gitignore'), 'out/\n');
  fs.writeFileSync(path.join(repo, 'keep.js'), 'x');
  fs.writeFileSync(path.join(repo, 'out', 'gone.js'), 'x');
  assert.deepEqual(dw.filesOf(repo).sort(), ['.gitignore', 'keep.js']);
});

test('chat: thinking with text is shown, empty thinking is not; your prompts can be rewound to the reply before', () => {
  const c = dw.freshChat();
  const reply = (uuid, content) => ({ ...assistant(content, { id: uuid }), uuid });
  for (const e of [
    { ...user('first'), uuid: '00000000-0000-4000-8000-0000000000a1' },
    reply('00000000-0000-4000-8000-0000000000b1', [{ type: 'thinking', thinking: '', signature: 'x' }, text('one')]),
    { ...user('second'), uuid: '00000000-0000-4000-8000-0000000000a2' },
    reply('00000000-0000-4000-8000-0000000000b2', [{ type: 'thinking', thinking: 'Let me **check** the build.' }, text('two')]),
    { ...user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]), uuid: '00000000-0000-4000-8000-0000000000a3' },
    { ...user('<command-name>/compact</command-name>'), uuid: '00000000-0000-4000-8000-0000000000a4' },
  ]) dw.chatIngest(c, JSON.stringify(e));
  // rewind: the reply before it; prompt: its own uuid, for putting the files back as they were before it
  assert.deepEqual(c.messages.map((m) => [m.kind, m.text, m.rewind || null, m.prompt || null]), [
    ['user', 'first', null, null], // nothing before it to go back to
    ['assistant', 'one', null, null],
    ['user', 'second', '00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000a2'],
    ['thinking', 'Let me **check** the build.', null, null],
    ['assistant', 'two', null, null],
    ['user', '/compact', '00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000a4'],
  ]);
});

test('chat: tool calls refused without asking show by whom and why; model switches and refusals are notices', () => {
  const c = dw.freshChat();
  const result = (id, content, isError) => user([{ type: 'tool_result', tool_use_id: id, content, is_error: isError }]);
  for (const e of [
    user('deploy it'),
    assistant([toolUse('t1', 'Bash'), toolUse('t2', 'Bash'), toolUse('t3', 'Bash'), toolUse('t4', 'Bash')]),
    // as Claude Code writes them (the text to the model, cut short here)
    result('t1', "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Production Deploy]. If you have other tasks that don't depend on this action, continue working on those.", true),
    result('t2', [{ type: 'text', text: 'Permission for this command was denied by a built-in Claude Code safety check, not by the user. The check stops removals that can delete far more than intended.' }], true),
    result('t3', 'The user denied this in Dwarfwatch.', true), // you said no: an ordinary failure
    result('t4', 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: fine.', false), // not an error: done
    { type: 'system', subtype: 'model_refusal_fallback', level: 'warning', content: "Fable 5.1's safeguards flagged this message. Switched to Opus 4.8.\n\nDetails: `[cyber]`",
      trigger: 'refusal', direction: 'retry', originalModel: 'claude-fable-5-1', fallbackModel: 'claude-opus-4-8', uuid: 'f1', timestamp: at(9) },
    // a refusal with nothing to switch to writes no text of its own
    { type: 'system', subtype: 'model_refusal_no_fallback', level: 'warning', content: '', apiRefusalCategory: 'cyber', uuid: 'f2', timestamp: at(10) },
    { type: 'system', subtype: 'model_refusal_no_fallback', level: 'warning', content: '', uuid: 'f3', timestamp: at(11) },
    { type: 'system', subtype: 'turn_duration', content: 'not shown', uuid: 'f4', timestamp: at(12) },
  ]) dw.chatIngest(c, JSON.stringify(e));
  assert.deepEqual(c.messages.filter((m) => m.kind === 'tool').map((m) => [m.id, m.state, m.denied || null]), [
    ['t1', 'denied', 'Refused by the auto mode classifier: Production Deploy'],
    ['t2', 'denied', 'Refused by the built-in safety check'],
    ['t3', 'error', null],
    ['t4', 'ok', null],
  ]);
  assert.deepEqual(c.messages.filter((m) => m.kind === 'notice').map((m) => m.text), [
    "Fable 5.1's safeguards flagged this message. Switched to Opus 4.8.\n\nDetails: `[cyber]`",
    'The model refused this (cyber), and no other model was set up to try it.',
    'The model refused this, and no other model was set up to try it.',
  ]);
});

test('http: rename and archive any session; your name wins, archived ones leave the list to continue', async () => {
  const dir = path.join(CLAUDE, 'projects', 'C--work-archive');
  fs.mkdirSync(dir, { recursive: true });
  const id = '0000000a-0000-4000-8000-00000000a1a1';
  fs.writeFileSync(path.join(dir, id + '.jsonl'), jsonl([{ ...user('tidy up'), cwd: tmp },
    { type: 'custom-title', customTitle: 'Title from the app', sessionId: id }]));
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const listed = async (q = '') => JSON.parse((await request(port, { url: '/api/recent?all=1' + q, host })).body).sessions.find((s) => s.id === id);
  try {
    assert.equal((await listed()).name, 'Title from the app');
    assert.equal((await post('rename', { id, name: '  Tidy the   docs ' })).status, 200);
    assert.equal((await listed()).name, 'Tidy the docs', 'yours, cleaned up');
    assert.equal(dw.nameOf(id), 'Tidy the docs');
    assert.equal(dw.sessionName({ sessionId: id, name: 'Named in the app', nameSource: 'user' }, tmp), 'Tidy the docs', 'beats the Claude app');
    await post('rename', { id, name: '' });
    assert.equal((await listed()).name, 'Title from the app', 'empty: the others show again');
    assert.equal((await post('rename', { id: '../x', name: 'n' })).status, 409);

    assert.equal((await post('archive', { id })).status, 200);
    assert.equal(await listed(), undefined, 'archived: not in the list to continue');
    assert.ok(await listed('&archived=1'), 'listed under Archived');
    assert.ok(fs.readFileSync(path.join(tmp, 'data', 'archived-sessions.json'), 'utf8').includes(id), 'kept on disk');
    await post('archive', { id, archived: false });
    assert.ok(await listed());
    assert.equal(await listed('&archived=1'), undefined);
  } finally {
    server.close();
  }
});

test('http: an MCP server asking for input (elicitation) is shown as a form and answered with what you fill in', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const lastAnswer = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.type === 'control_response').pop();
  const cwd = path.join(tmp, 'drive-elicit');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'elicit something' })).body);
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the question');
    const q = c.pending[0];
    assert.deepEqual({ ...q, at: 0 }, { id: q.id, kind: 'elicit', server: 'probe', message: 'What is your **favourite** colour?', at: 0, fields: [
      { key: 'colour', type: 'string', title: 'Colour', description: '', required: true, options: [{ value: 'red', label: 'red' }, { value: 'blue', label: 'blue' }] },
      { key: 'count', type: 'integer', title: 'How many', description: '', required: true, min: 1, max: 9 },
      { key: 'sure', type: 'boolean', title: 'Sure', description: '', required: false, default: false },
      { key: 'why', type: 'string', title: 'Why', description: '', required: false },
    ] });
    // checked against the form before it goes back
    const bad = async (values, re) => { const r = await post('answer', { id, request: q.id, decision: 'accept', values }); assert.equal(r.status, 409); assert.match(JSON.parse(r.body).error, re); };
    await bad({ count: 2 }, /Fill in Colour/);
    await bad({ colour: 'green', count: 2 }, /options for Colour/);
    await bad({ colour: 'red', count: 2.5 }, /whole number/);
    await bad({ colour: 'red', count: 10 }, /out of range/);
    assert.equal((await post('answer', { id, request: q.id, decision: 'accept', values: { colour: 'blue', count: '3', sure: true, why: '' } })).status, 200);
    await until(id, (x) => !x.busy, 'the turn to end');
    assert.deepEqual(lastAnswer().response, { subtype: 'success', request_id: q.id, response: { action: 'accept', content: { colour: 'blue', count: 3, sure: true } } });

    // declined
    await post('send', { id, text: 'elicit again' });
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the next question');
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'deny' })).status, 200);
    await until(id, (x) => !x.busy, 'the turn to end');
    assert.deepEqual(lastAnswer().response.response, { action: 'decline' });
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: fork a session, or rewind a copy to the reply before one of your messages; @ files of a running one', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const argsOf = async (id) => {
    for (let i = 0; i < 100; i++) {
      const log = fs.existsSync(FAKE_LOG) ? fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
      const hit = log.filter((m) => m.args && m.args.includes(id)).pop();
      if (hit) return hit.args;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the CLI did not start');
  };
  const cwd = path.join(tmp, 'drive-fork');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'notes.md'), 'x');
  const src = '0000000b-0000-4000-8000-00000000b1b1', at = '0000000b-0000-4000-8000-0000000000c1';
  const folder = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, src + '.jsonl'), jsonl([{ ...user('build it'), cwd }, { type: 'custom-title', customTitle: 'Build it', sessionId: src }]));
  try {
    const fork = JSON.parse((await post('start', { resume: src, fork: true })).body);
    assert.notEqual(fork.id, src);
    assert.equal(fork.name, 'Fork of Build it');
    let args = await argsOf(fork.id);
    assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 5), ['--resume', src, '--fork-session', '--session-id', fork.id]);
    assert.ok(!args.includes('--resume-session-at'));

    const back = JSON.parse((await post('start', { resume: src, fork: true, at })).body);
    assert.equal(back.name, 'Rewound: Build it');
    args = await argsOf(back.id);
    assert.equal(args[args.indexOf('--resume-session-at') + 1], at);
    assert.equal((await post('start', { resume: src, fork: true, at: 'nope' })).status, 409);

    // the folder's files, for @ in a session Dwarfwatch runs
    const files = JSON.parse((await request(port, { url: `/api/chat/files?id=${fork.id}&q=note`, host })).body).files;
    assert.deepEqual(files, ['notes.md']);
    assert.equal((await request(port, { url: `/api/chat/files?id=${src}&q=x`, host })).status, 404, 'only of sessions it runs');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: background tasks show with their state and output, and stop; one finishing starts a turn', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 200; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out waiting for ' + what);
  };
  const output = async (id, task) => {
    const res = await request(port, { url: `/api/chat/task-output?id=${id}&task=${task}`, host });
    return res.status === 200 ? JSON.parse(res.body) : res.status;
  };
  const cwd = path.join(tmp, 'drive-tasks');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_TASK_MS = '1500';
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'background please' })).body);
    let c = await until(id, (x) => x.tasks.length === 2 && !x.busy, 'the tasks');
    // not the housekeeping one, nor the subagent Claude waited for
    assert.deepEqual(c.tasks.map((t) => [t.id, t.type, t.description, t.agent, t.status, t.output]), [
      ['bg-shell', 'local_bash', 'Count to ten', '', 'running', true],
      ['bg-agent', 'local_agent', 'Look through the docs', 'Explore', 'running', false],
    ]);
    assert.deepEqual([c.tasks[1].toolUses, c.tasks[1].tokens, c.tasks[1].lastTool], [3, 1200, 'Grep']);

    // the shell's output, as plain text; a subagent has none to read
    await new Promise((r) => setTimeout(r, 500));
    const o = await output(id, 'bg-shell');
    assert.match(o.output, /^tick 1\ntick 2\n/);
    assert.ok(!o.output.includes('\x1b'), 'without the colours');
    assert.equal(await output(id, 'bg-agent'), 404);
    assert.equal(await output(id, 'nope'), 404);

    // Stop
    assert.equal((await post('task', { id, task: 'bg-shell' })).status, 200);
    c = await until(id, (x) => x.tasks.some((t) => t.id === 'bg-shell' && t.status === 'stopped'), 'the stop');
    assert.equal(c.tasks[0].id, 'bg-agent', 'running ones first');
    assert.ok(c.tasks[1].endedAt >= c.tasks[1].startedAt);
    const calls = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === 'stop_task');
    assert.deepEqual(calls.pop().request, { subtype: 'stop_task', task_id: 'bg-shell' });
    assert.equal((await post('task', { id, task: 'bg-shell' })).status, 409, 'ended already');
    assert.equal((await post('task', { id, task: 'fg-agent' })).status, 409, 'not one of the shown');

    // the other finishes by itself, and the CLI starts a turn to tell Claude: working till it ends
    c = await until(id, (x) => x.busy, 'the turn the CLI starts');
    c = await until(id, (x) => !x.busy, 'that turn to end');
    assert.deepEqual(c.tasks.map((t) => [t.id, t.status, t.summary]), [
      ['bg-agent', 'completed', 'Found three docs'],
      ['bg-shell', 'stopped', 'Count to ten'],
    ]);
  } finally {
    delete process.env.FAKE_CLAUDE_TASK_MS;
    dw.endAllDrivers();
    server.close();
  }
});

test('http: Changes: the CLI diff of the folder, kept to what the chat draws', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const diff = async (id) => { const res = await request(port, { url: '/api/chat/diff?id=' + id, host }); return res.status === 200 ? JSON.parse(res.body) : res.status; };
  const plain = path.join(tmp, 'drive-diff-plain'), repo = path.join(tmp, 'drive-diff-repo');
  fs.mkdirSync(plain, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  try {
    assert.equal(await diff('0000000e-0000-4000-8000-00000000e1e1'), 404, 'only of a session running here');
    const a = JSON.parse((await post('start', { cwd: plain, text: 'hi' })).body);
    assert.deepEqual(await diff(a.id), { diff: null }, 'not a git repository');

    const b = JSON.parse((await post('start', { cwd: repo, text: 'hi' })).body);
    const d = (await diff(b.id)).diff;
    assert.deepEqual([d.count, d.added, d.removed, d.base], [5, 4, 2, { branch: 'main', ref: '0123456789abcdef0123456789abcdef01234567' }]);
    assert.deepEqual(d.files.map((f) => [f.path, f.previous, f.status, f.added, f.removed, f.binary, f.untracked, f.why, f.hunks ? f.hunks.length : null]), [
      ['a.txt', '', 'modified', 2, 1, false, false, '', 1],
      ['docs/new.md', 'docs/old.md', 'renamed', 1, 1, false, false, '', 1], // its plain name, not git's rename form
      ['logo.png', '', 'modified', 0, 0, true, false, '', null],
      ['notes.txt', '', 'added', 1, 0, false, true, '', null],
      ['big.log', '', 'modified', 0, 0, false, false, 'large', null], // no status: modified
    ]);
    assert.deepEqual(d.files[0].hunks[0], { oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' one', '-two', '+TWO', '+two and a half', ' three'] });
    assert.equal(d.files[0].cut, false);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: MCP servers: listed without their config, turned off and on, reconnected', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const mcp = async (id) => { const res = await request(port, { url: '/api/chat/mcp?id=' + id, host }); return res.status === 200 ? JSON.parse(res.body) : res.status; };
  const cwd = path.join(tmp, 'drive-mcp');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    assert.equal(await mcp('0000000f-0000-4000-8000-00000000f1f1'), 404, 'only of a session running here');
    const { id } = JSON.parse((await post('start', { cwd, text: 'hi' })).body);
    for (let i = 0; i < 100 && (await control(id)).mcpFailed !== 1; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal((await control(id)).mcpFailed, 1, 'from the init message: one failed');

    const raw = await request(port, { url: '/api/chat/mcp?id=' + id, host });
    assert.ok(!raw.body.includes('sekrit') && !raw.body.includes('files.example'), 'no config: not its URL, headers or token');
    assert.deepEqual(JSON.parse(raw.body).servers, [
      { name: 'files', status: 'connected', error: '', scope: 'user', type: 'http', tools: 3, version: '1.2.0', own: false },
      { name: 'broken', status: 'failed', error: 'Connection closed', scope: 'local', type: 'stdio', tools: 0, version: '', own: false },
      { name: 'claude.ai Gmail', status: 'needs-auth', error: '', scope: 'claudeai', type: 'claudeai-proxy', tools: 0, version: '', own: false },
      { name: 'tickets', status: 'needs-auth', error: '', scope: 'project', type: 'http', tools: 0, version: '', own: false },
      { name: 'dwarfwatch', status: 'connected', error: '', scope: 'dynamic', type: 'stdio', tools: 2, version: '1.0.0', own: true },
    ]);

    assert.equal((await post('mcp', { id, server: 'files', op: 'disable' })).status, 200);
    assert.equal((await mcp(id)).servers[0].status, 'disabled');
    assert.equal((await post('mcp', { id, server: 'files', op: 'enable' })).status, 200);
    assert.equal((await mcp(id)).servers[0].status, 'connected');
    const calls = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === 'mcp_toggle');
    assert.deepEqual(calls.slice(-2).map((m) => m.request), [
      { subtype: 'mcp_toggle', serverName: 'files', enabled: false }, { subtype: 'mcp_toggle', serverName: 'files', enabled: true }]);

    assert.equal((await post('mcp', { id, server: 'files', op: 'reconnect' })).status, 200);
    const failed = await post('mcp', { id, server: 'broken', op: 'reconnect' });
    assert.equal(failed.status, 409);
    assert.equal(JSON.parse(failed.body).error, 'Failed to reconnect to broken.');
    assert.equal((await control(id)).error, '', "the CLI's refusal is the answer, not the session's error");
    assert.equal((await post('mcp', { id, server: 'nope', op: 'reconnect' })).status, 409);
    assert.equal((await post('mcp', { id, server: 'files', op: 'explode' })).status, 409);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: messages sent while Claude works wait, and can be taken back till they start', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 200; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out waiting for ' + what);
  };
  const userLines = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.type === 'user' && !m.dequeued);
  const cwd = path.join(tmp, 'drive-queue');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_SLOW_MS = '1500';
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'slow one' })).body);
    await until(id, (x) => x.busy, 'the slow turn');
    assert.match(userLines().pop().uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'each message goes with a uuid');
    assert.deepEqual((await control(id)).queued, [], 'started at once: not waiting');

    await post('send', { id, text: 'second' });
    await post('send', { id, text: 'third' });
    let c = await until(id, (x) => x.queued.length === 2, 'two waiting');
    assert.deepEqual(c.queued.map((q) => [q.text, q.images]), [['second', 0], ['third', 0]]);
    const [second, third] = c.queued;

    // taken back: its text comes back, and it is not sent
    const back = await post('unqueue', { id, message: second.id });
    assert.equal(back.status, 200);
    assert.deepEqual(JSON.parse(back.body), { text: 'second', images: 0 });
    assert.deepEqual((await control(id)).queued.map((q) => q.text), ['third']);
    const cancels = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === 'cancel_async_message');
    assert.deepEqual(cancels.pop().request, { subtype: 'cancel_async_message', message_uuid: second.id });
    assert.equal((await post('unqueue', { id, message: second.id })).status, 409, 'not twice');

    // the rest goes once the turn is done, and then it can't be taken back
    c = await until(id, (x) => !x.queued.length, 'the third to start');
    assert.equal((await post('send-now', { id, message: third.id })).status, 409, 'nothing waiting to send now');
    const late = await post('unqueue', { id, message: third.id });
    assert.equal(late.status, 409);
    assert.match(JSON.parse(late.body).error, /started/);
    assert.equal((await control(id)).error, '');
  } finally {
    delete process.env.FAKE_CLAUDE_SLOW_MS;
    dw.endAllDrivers();
    server.close();
  }
});

test('http: Move to background: what Claude waits on goes on in the background, and the turn carries on', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 200; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out waiting for ' + what);
  };
  const calls = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === 'background_tasks');
  const cwd = path.join(tmp, 'drive-to-background');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_SLOW_MS = '30000';
  process.env.FAKE_CLAUDE_TASK_MS = '200';
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'long build' })).body);
    let c = await until(id, (x) => x.foreground.length, 'the foreground command');
    assert.deepEqual(c.foreground, [{ id: 'fg-shell', type: 'local_bash', description: 'Build it all', agent: '' }]);
    assert.deepEqual(c.tasks, [], 'not a background task yet');

    // one by its task: the CLI is asked for that tool call only
    const before = calls().length;
    assert.equal((await post('background', { id, task: 'nope' })).status, 409);
    assert.equal(calls().length, before, 'nothing asked for a task not running');
    const moved = await post('background', { id, task: 'fg-shell' });
    assert.equal(moved.status, 200);
    assert.deepEqual(calls().pop().request, { subtype: 'background_tasks', tool_use_id: 'toolu_fg-shell' });

    // the turn carries on (here it ends), the command shows in the background, then ends there
    c = await until(id, (x) => !x.busy, 'the turn to end');
    assert.deepEqual(c.foreground, []);
    c = await until(id, (x) => x.tasks.length && x.tasks[0].status === 'completed', 'the command to finish in the background');
    assert.equal(c.tasks[0].id, 'fg-shell');
    assert.equal((await post('background', { id })).status, 409, 'nothing in the foreground now');

    // all of it, as Ctrl+B does
    await post('send', { id, text: 'long again' });
    await until(id, (x) => x.foreground.length, 'the next foreground command');
    assert.equal((await post('background', { id })).status, 200);
    assert.deepEqual(calls().pop().request, { subtype: 'background_tasks' });
    await until(id, (x) => !x.busy && !x.foreground.length, 'that turn to end');
    assert.equal((await control(id)).error, '');
  } finally {
    delete process.env.FAKE_CLAUDE_SLOW_MS;
    delete process.env.FAKE_CLAUDE_TASK_MS;
    dw.endAllDrivers();
    server.close();
  }
});

test('http: side questions, MCP sign-in, permission rules, thinking budget and context usage', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const get = async (what, id) => { const r = await request(port, { url: '/api/chat/' + what + '?id=' + id, host }); return { status: r.status, body: JSON.parse(r.body || '{}') }; };
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const asked = (subtype) => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === subtype);
  // settings are sent to the CLI without waiting for it, so wait until it has logged the new request
  const askedAfter = async (subtype, send) => {
    const before = asked(subtype).length;
    await send();
    for (let i = 0; i < 100 && asked(subtype).length === before; i++) await new Promise((r) => setTimeout(r, 20));
    return asked(subtype).pop();
  };
  const cwd = path.join(tmp, 'drive-rest');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_AUTH_MS = '100';
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'hello' })).body);

    // a side question, then one that follows on: the earlier ones go with it
    let r = await post('side', { id, question: '  what did we decide? ' });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { answer: 'On the side: what did we decide?' });
    r = await post('side', { id, question: 'and why?', history: [{ question: 'what did we decide?', response: 'X' }, { question: 1 }] });
    assert.deepEqual(JSON.parse(r.body), { answer: 'On the side: and why? (after 1 before)' });
    assert.deepEqual(asked('side_question').pop().request, { subtype: 'side_question', question: 'and why?', history: [{ question: 'what did we decide?', response: 'X' }] });
    assert.equal((await post('side', { id, question: '   ' })).status, 409);

    // MCP sign-in: the page gets the sign-in page; the server connects once the browser came back
    r = await post('mcp-auth', { id, server: 'tickets' });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { url: 'https://tickets.example/authorize?state=s1', back: true });
    assert.deepEqual(asked('mcp_authenticate').pop().request, { subtype: 'mcp_authenticate', serverName: 'tickets' });
    assert.deepEqual(JSON.parse((await post('mcp-auth', { id, server: 'claude.ai Gmail' })).body), { url: 'https://claude.ai/settings/connectors?server=gmail', back: false });
    r = await post('mcp-auth', { id, server: 'nope' });
    assert.equal(r.status, 409);
    assert.match(JSON.parse(r.body).error, /Server not found/);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal((await get('mcp', id)).body.servers.find((x) => x.name === 'tickets').status, 'connected');
    assert.deepEqual(JSON.parse((await post('mcp-auth', { id, server: 'tickets' })).body), { url: '' }, 'signed in already: nothing to open');

    // permission rules: as written, with where they come from; a rule that makes no sense is left out
    r = await get('rules', id);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.rules.map((x) => [x.behavior, x.source, x.rule]), [['allow', 'userSettings', 'Bash(npm run test:*)'], ['allow', 'session', 'Edit'],
      ['ask', 'projectSettings', 'WebFetch'], ['deny', 'policySettings', 'Read(./.env\u200b)']]);
    assert.deepEqual(r.body.rules[0].description, { prefix: 'Any Bash command starting with ', emphasis: 'npm run test', suffix: '' });
    assert.equal(r.body.rules[2].description, null);
    assert.deepEqual(r.body.folders, ['D:\\shared']);
    assert.equal(r.body.cwd, cwd);

    // context: the parts, and per MCP server; what the files say is not passed on
    r = await get('context', id);
    assert.equal(r.status, 200);
    const c = r.body;
    assert.equal(c.total, 34031);
    assert.equal(c.max, 200000);
    assert.equal(c.percent, 17);
    assert.equal(c.autoCompact, 167000);
    assert.deepEqual(c.categories.find((x) => x.name === 'MCP tools (deferred)'), { name: 'MCP tools (deferred)', tokens: 51522, kind: 'deferred' });
    assert.deepEqual(c.mcp, [{ name: 'big', tools: 1, loaded: 0, tokens: 51522, loadedTokens: 0 }, { name: 'files', tools: 2, loaded: 2, tokens: 596, loadedTokens: 596 }]);
    assert.deepEqual(c.memory, [{ path: path.join(cwd, 'CLAUDE.md'), tokens: 1200 }]);
    assert.deepEqual(c.skills.map((k) => k.name), ['deploy', 'lint']);
    assert.deepEqual(c.agents, [{ name: 'Explore', tokens: 220 }]);
    assert.equal(c.messages.toolResults, 8000);
    assert.ok(!JSON.stringify(c).includes('secret notes'));

    // the thinking budget: a setting like effort, sent as set_max_thinking_tokens
    assert.equal((await control(id)).thinking, '');
    assert.equal((await control(id)).thinkingPicks, false, 'not offered: this model ignores it');
    let status;
    assert.deepEqual((await askedAfter('set_max_thinking_tokens', async () => { status = (await post('settings', { id, thinking: '16000' })).status; })).request,
      { subtype: 'set_max_thinking_tokens', max_thinking_tokens: 16000 });
    assert.equal(status, 200);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal((await control(id)).thinking, '16000');
    assert.deepEqual((await askedAfter('set_max_thinking_tokens', () => post('settings', { id, thinking: 'off' }))).request,
      { subtype: 'set_max_thinking_tokens', max_thinking_tokens: 0 });
    assert.deepEqual((await askedAfter('set_max_thinking_tokens', () => post('settings', { id, thinking: 'default' }))).request,
      { subtype: 'set_max_thinking_tokens', max_thinking_tokens: null });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal((await control(id)).thinking, '');
    assert.equal((await post('settings', { id, thinking: '7' })).status, 409);

    assert.equal((await get('rules', 'nope')).status, 404);
    assert.equal((await post('side', { id: 'nope', question: 'x' })).status, 409);
  } finally {
    delete process.env.FAKE_CLAUDE_AUTH_MS;
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a session ending fails what was still asked of it, and takes its terminal-tools config with it', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const cwd = path.join(tmp, 'drive-ending');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'hello' })).body);
    const config = path.join(dw.toolsDir(), id + '.json');
    assert.ok(fs.existsSync(config), 'written for the session');
    // a side question the CLI never answers, then End: answered at once, not after 3 minutes
    const asked = post('side', { id, question: 'hang' });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    await post('end', { id });
    const r = await asked;
    assert.equal(r.status, 409);
    assert.equal(JSON.parse(r.body).error, 'The session ended.');
    assert.ok(Date.now() - t0 < 10000, 'not at its timeout');
    for (let i = 0; i < 100 && fs.existsSync(config); i++) await new Promise((res) => setTimeout(res, 25));
    assert.ok(!fs.existsSync(config), 'removed once the CLI exited');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('startup: terminal-tools configs left by a crash are removed', () => {
  fs.mkdirSync(dw.toolsDir(), { recursive: true });
  const left = path.join(dw.toolsDir(), '12345678-1234-1234-1234-123456789abc.json');
  const other = path.join(dw.toolsDir(), 'keep.txt');
  fs.writeFileSync(left, '{}');
  fs.writeFileSync(other, 'x');
  dw.clearToolsConfigs();
  assert.ok(!fs.existsSync(left));
  assert.ok(fs.existsSync(other), 'only its own configs');
  fs.rmSync(other);
});

test('http: Send now: a waiting message goes at once, the turn before it stopped', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 200; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out waiting for ' + what);
  };
  const cwd = path.join(tmp, 'drive-send-now');
  fs.mkdirSync(cwd, { recursive: true });
  process.env.FAKE_CLAUDE_SLOW_MS = '30000';
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'slow one' })).body);
    await until(id, (x) => x.busy, 'the slow turn');
    await post('send', { id, text: 'ask now' });
    const [q] = (await until(id, (x) => x.queued.length === 1, 'it to wait')).queued;
    const sent = await post('send-now', { id, message: q.id });
    assert.equal(sent.status, 200);
    assert.deepEqual(JSON.parse(sent.body), { how: 'stopped' });
    const calls = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.request && m.request.subtype === 'interrupt');
    assert.deepEqual(calls.pop().request, { subtype: 'interrupt', send_now: true, message_uuid: q.id });
    // the slow turn ends at once, and Claude is on the message: working, nothing waiting, no error
    const c = await until(id, (x) => !x.queued.length && x.pending && x.pending.length, 'the message to start');
    assert.equal(c.busy, true, 'working on it, though the stopped turn has sent its result');
    assert.equal(c.error, '');
    assert.equal((await post('send-now', { id, message: 'nope' })).status, 409);
  } finally {
    delete process.env.FAKE_CLAUDE_SLOW_MS;
    dw.endAllDrivers();
    server.close();
  }
});

test('chat: a diff too long is cut to what the chat draws', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => '+line ' + i);
  const d = dw.diffOf({ diff: { stats: { filesCount: 1, linesAdded: 5000, linesRemoved: 0 }, perFileStats: [{ path: 'x', added: 5000, removed: 0 }],
    hunks: [{ path: 'x', hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 5000, lines }, { oldStart: 0, oldLines: 0, newStart: 9, newLines: 1, lines: ['+more'] }] }],
    skippedLarge: [], restricted: [], source: { kind: 'working-tree' } } }).diff;
  assert.equal(d.files[0].hunks.length, 1);
  assert.equal(d.files[0].hunks[0].lines.length, 3000);
  assert.equal(d.files[0].cut, true);
  assert.equal(d.base, null);
  assert.deepEqual(dw.diffOf({ diff: null }), { diff: null });
  assert.deepEqual(dw.diffOf({}), { diff: null });
});

test('http: a rewound copy offers to put the files back as they were before your message, and does on Restore', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const cwd = path.join(tmp, 'drive-restore');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'two\n');
  const src = '0000000c-0000-4000-8000-00000000c1c1', at = '0000000c-0000-4000-8000-0000000000d1';
  const prompt = '0000000c-0000-4000-8000-0000000000e1';
  const folder = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, src + '.jsonl'), jsonl([{ ...user('change a.txt'), cwd }]));
  try {
    assert.equal((await post('start', { resume: src, fork: true, restore: prompt })).status, 409, 'only with a reply to rewind to');
    assert.equal((await post('start', { resume: src, fork: true, at, restore: 'nope' })).status, 409);

    // asked of the CLI as a dry run (it only can with checkpointing on, which Dwarfwatch turns on)
    const back = JSON.parse((await post('start', { resume: src, fork: true, at, restore: prompt })).body);
    let c = await until(back.id, (x) => x.restore && x.restore.state !== 'checking', 'the dry run');
    assert.deepEqual(c.restore, { state: 'ask', files: ['a.txt'], count: 1, insertions: 1, deletions: 1, error: '' });
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'two\n', 'nothing changed yet');
    const calls = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .filter((m) => m.request && m.request.subtype === 'rewind_files').map((m) => m.request);
    assert.deepEqual(calls().pop(), { subtype: 'rewind_files', user_message_id: prompt, dry_run: true });

    assert.equal((await post('files', { id: back.id, restore: true })).status, 200);
    c = await until(back.id, (x) => x.restore && x.restore.state === 'done', 'the files to be put back');
    assert.deepEqual(calls().pop(), { subtype: 'rewind_files', user_message_id: prompt });
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'one\n');
    assert.equal((await post('files', { id: back.id, restore: true })).status, 409, 'once');
    assert.equal((await post('files', { id: back.id, restore: false })).status, 200); // OK
    assert.equal((await control(back.id)).restore, null);

    // Keep them: left as they are
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'two\n');
    const kept = JSON.parse((await post('start', { resume: src, fork: true, at, restore: prompt })).body);
    await until(kept.id, (x) => x.restore && x.restore.state === 'ask', 'the dry run');
    assert.equal((await post('files', { id: kept.id, restore: false })).status, 200);
    assert.equal((await control(kept.id)).restore, null);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'two\n');

    // sending a message without restoring keeps them too; nothing changed since: nothing to offer
    const sent = JSON.parse((await post('start', { resume: src, fork: true, at, restore: prompt })).body);
    await until(sent.id, (x) => x.restore && x.restore.state === 'ask', 'the dry run');
    await post('send', { id: sent.id, text: 'hello' });
    assert.equal((await control(sent.id)).restore, null);
    const same = JSON.parse((await post('start', { resume: src, fork: true, at, restore: 'ffffffff-0000-4000-8000-0000000000e1' })).body);
    await until(same.id, (x) => !x.restore, 'nothing to restore');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('http: a plan (ExitPlanMode) is shown to approve with the mode to carry on in, or sent back with changes', async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const lastAnswer = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.type === 'control_response').pop();
  const cwd = path.join(tmp, 'drive-plan');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, mode: 'plan', text: 'plan it' })).body);
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the plan');
    assert.equal(c.mode, 'plan');
    const p = c.pending[0];
    assert.deepEqual({ ...p, at: 0 }, { id: p.id, kind: 'plan', plan: '## Plan\n1. Write **hello.txt**\n2. Read it back', at: 0 }, 'the plan itself, not its JSON');

    // sent back: Claude gets what should change, and stays in plan mode
    assert.equal((await post('answer', { id, request: p.id, decision: 'deny', feedback: 'x'.repeat(5001) })).status, 409, 'too long');
    assert.equal((await post('answer', { id, request: p.id, decision: 'deny', feedback: ' Also delete it after. ' })).status, 200);
    c = await until(id, (x) => !x.busy, 'the turn to end');
    const back = lastAnswer().response.response;
    assert.equal(back.behavior, 'deny');
    assert.match(back.message, /wants changes: Also delete it after\.\nRevise the plan/);
    assert.equal(c.mode, 'plan');

    // sent back without a word: Claude asks what to change
    await post('send', { id, text: 'plan again' });
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the next plan');
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'deny' })).status, 200);
    await until(id, (x) => !x.busy, 'the turn to end');
    assert.match(lastAnswer().response.response.message, /ask what they want changed/);

    // approved, asking first: the input goes back as it was, and the session carries on in manual
    await post('send', { id, text: 'plan once more' });
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the third plan');
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'allow', mode: 'manual' })).status, 200);
    c = await until(id, (x) => !x.busy, 'the turn to end');
    const yes = lastAnswer().response.response;
    assert.equal(yes.behavior, 'allow');
    assert.equal(yes.updatedInput.planFilePath, '/home/x/.claude/plans/a-plan.md');
    assert.deepEqual(yes.updatedPermissions, [{ type: 'setMode', mode: 'default', destination: 'session' }]);
    assert.equal(c.mode, 'manual');

    // approved with a mode that is not offered: accept edits
    await post('send', { id, text: 'plan the last' });
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the last plan');
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'allow', mode: 'bypassPermissions' })).status, 200);
    c = await until(id, (x) => !x.busy, 'the turn to end');
    assert.deepEqual(lastAnswer().response.response.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
    assert.equal(c.mode, 'acceptEdits');
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test("http: Claude's questions (AskUserQuestion) are shown with their options and answered from the chat", async () => {
  const server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const host = 'localhost:' + port;
  const post = (action, data) => request(port, { method: 'POST', url: '/api/session/' + action, host,
    headers: { 'X-Dwarfwatch': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const control = async (id) => JSON.parse((await request(port, { url: '/api/chat?id=' + id, host })).body).control;
  const until = async (id, ok, what) => {
    for (let i = 0; i < 100; i++) { const c = await control(id); if (ok(c)) return c; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error('timed out waiting for ' + what);
  };
  const logged = () => fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const cwd = path.join(tmp, 'drive-ask');
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { id } = JSON.parse((await post('start', { cwd, text: 'ask me' })).body);
    let c = await until(id, (x) => x.pending && x.pending.length === 1, 'the questions');
    // the tool is no longer turned off
    const args = logged().filter((m) => m.args && m.args.includes(id)).pop().args;
    assert.ok(!args.includes('AskUserQuestion'), 'not disallowed');
    const q = c.pending[0];
    assert.equal(q.kind, 'question');
    assert.deepEqual(q.questions, [
      { question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] },
      { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S', description: '' }, { label: 'L', description: '' }] },
    ]);

    // every question needs an answer
    assert.equal((await post('answer', { id, request: q.id, decision: 'answer', answers: ['Blue'] })).status, 409);
    assert.equal((await post('answer', { id, request: q.id, decision: 'answer', answers: ['Blue', '  '] })).status, 409);
    assert.equal((await post('answer', { id, request: q.id, decision: 'answer', answers: 'Blue' })).status, 409);
    assert.equal((await control(id)).pending.length, 1, 'still asked');
    // answered: keyed by the question text, the input passed back with them
    assert.equal((await post('answer', { id, request: q.id, decision: 'answer', answers: [' Blue ', 'S, L, XXL'] })).status, 200);
    await until(id, (x) => !x.busy, 'the turn to end');
    const answer = logged().filter((m) => m.type === 'control_response').pop();
    assert.equal(answer.response.request_id, q.id);
    assert.equal(answer.response.response.behavior, 'allow');
    assert.deepEqual(answer.response.response.updatedInput.answers, { 'Which colour?': 'Blue', 'Which sizes?': 'S, L, XXL' });
    assert.equal(answer.response.response.updatedInput.questions.length, 2);
    assert.equal((await post('answer', { id, request: q.id, decision: 'answer', answers: ['Red', 'S'] })).status, 409, 'answered once');

    // skipped: Claude is told you did not answer
    await post('send', { id, text: 'ask again' });
    c = await until(id, (x) => x.pending && x.pending.length === 1, 'the next questions');
    assert.equal((await post('answer', { id, request: c.pending[0].id, decision: 'deny' })).status, 200);
    await until(id, (x) => !x.busy, 'the turn to end');
    const skipped = logged().filter((m) => m.type === 'control_response').pop();
    assert.equal(skipped.response.response.behavior, 'deny');
    assert.match(skipped.response.response.message, /skipped/);
  } finally {
    dw.endAllDrivers();
    server.close();
  }
});

test('server: a session belongs to its git repository: worktrees and subfolders too', () => {
  const repo = path.join(tmp, 'projects', 'Shop');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'brave-owl'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  const wt = path.join(repo, 'src', '.claude', 'worktrees', 'brave-owl');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'brave-owl').split(path.sep).join('/')}\n`);
  const plain = path.join(tmp, 'projects', 'notes');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(dw.projectName(repo), 'Shop');
  assert.equal(dw.projectName(path.join(repo, 'src', 'deep')), 'Shop');
  assert.equal(dw.projectName(wt), 'Shop');
  assert.equal(dw.projectName(plain), 'notes'); // no repository (the temp folder is not in one)
  assert.equal(dw.projectName(path.join(tmp, 'gone', 'away')), 'away'); // a folder that no longer exists
  assert.equal(dw.projectName(''), '');
});

test('server: a project you rename keeps its name, by its repository, and empty gives the folder name back', () => {
  const repo = path.join(tmp, 'projects', 'Till');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'web'), { recursive: true });
  const p = dw.projectOf(repo);
  assert.equal(p.name, 'Till');
  assert.equal(dw.projectOf(path.join(repo, 'web')).key, p.key); // a subfolder is the same project
  assert.equal(dw.updateProject({ id: p.key, name: '  Point   of sale ' }), '');
  assert.equal(dw.projectName(path.join(repo, 'web')), 'Point of sale');
  assert.equal(JSON.parse(fs.readFileSync(dw.PROJECTS_FILE, 'utf8'))[p.key].name, 'Point of sale');
  assert.equal(dw.updateProject({ id: p.key, name: '' }), '');
  assert.equal(dw.projectName(repo), 'Till');
  assert.equal(dw.updateProject({ id: p.key, name: 'Till' }), ''); // its own name: nothing kept
  assert.ok(!(p.key in JSON.parse(fs.readFileSync(dw.PROJECTS_FILE, 'utf8'))));
  assert.match(dw.updateProject({ id: 'c:\nowhere', name: 'x' }), /does not know/);
  // a colour, kept apart from the name: setting one leaves the other
  assert.equal(dw.updateProject({ id: p.key, color: 'teal' }), '');
  assert.equal(dw.updateProject({ id: p.key, name: 'Till app' }), '');
  assert.deepEqual([dw.projectOf(repo).name, dw.projectOf(repo).color], ['Till app', 'teal']);
  assert.match(dw.updateProject({ id: p.key, color: '#ff0000' }), /colours/);
  assert.equal(dw.updateProject({ id: p.key, color: '' }), '');
  assert.equal(dw.projectOf(repo).color, '');
  assert.equal(dw.projectOf(repo).name, 'Till app');
});

test('folder: a known folder\'s files and git changes, one file now and at HEAD, nothing outside it', async () => {
  // spelled as git spells it: on Windows the temp folder can come as a short 8.3 name (C:\Users\RUNNER~1),
  // and git gives the long one
  const repo = path.join(fs.realpathSync.native(tmp), 'folder-repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const git = (...args) => require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'gone.txt'), 'bye\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'one\nTWO\n');
  fs.writeFileSync(path.join(repo, 'new.md'), '# new\n');
  fs.rmSync(path.join(repo, 'gone.txt'));
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'no');

  assert.equal(await dw.folderOf(repo), null, 'not known until a session or project has it');
  dw.projectOf(path.join(repo, 'src')); // a session in a subfolder: the folder shown is the checkout
  const f = await dw.folderOf(path.join(repo, 'src'));
  assert.equal(f.root, repo);
  assert.equal(f.git, true);
  assert.ok(f.files.includes('src/app.js') && f.files.includes('new.md'));
  const byPath = Object.fromEntries(f.changes.map((c) => [c.path, c.status]));
  assert.deepEqual(byPath, { 'src/app.js': 'modified', 'gone.txt': 'deleted', 'new.md': 'added' });

  const app = await dw.folderFile(repo, 'src/app.js');
  assert.equal(app.text, 'one\nTWO\n');
  assert.equal(app.head, 'one\ntwo\n');
  const gone = await dw.folderFile(repo, 'gone.txt');
  assert.deepEqual([gone.text, gone.head], [null, 'bye\n']);
  const added = await dw.folderFile(repo, 'new.md');
  assert.deepEqual([added.text, added.head], ['# new\n', null]);
  assert.equal(await dw.folderFile(repo, '../secret.txt'), null);
  assert.equal(await dw.folderFile(repo, path.join(tmp, 'secret.txt')), null);
  const stranger = path.join(tmp, 'folder-stranger');
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, 'secret.txt'), 'no');
  assert.equal(await dw.folderFile(stranger, 'secret.txt'), null, 'not a known folder');
});

test('server: the projects to start a session in: one per repository, by name, with its folder as spelled', async () => {
  const repo = path.join(tmp, 'projects', 'Kiosk');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
  // a closed session in a subfolder of the repository, found through its transcript
  const dir = path.join(CLAUDE, 'projects', 'C--kiosk-app');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0000000a-0000-4000-8000-000000000000.jsonl'), JSON.stringify({ ...user('fix the kiosk'), cwd: path.join(repo, 'app') }) + '\n');
  dw.projectOf(repo); // a running one in the repository itself: the same project
  dw.projectOf(path.join(tmp, 'gone', 'kiosk-old')); // its folder is gone: not offered
  const list = await dw.knownProjects();
  const kiosk = list.filter((p) => p.root === repo);
  assert.equal(kiosk.length, 1);
  assert.equal(kiosk[0].name, 'Kiosk');
  assert.equal(kiosk[0].sessions, 1, 'its closed session is counted');
  assert.ok(!list.some((p) => p.name === 'kiosk-old'));
  const names = list.map((p) => p.name);
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })));
});
