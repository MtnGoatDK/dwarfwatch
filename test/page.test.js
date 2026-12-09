'use strict';
// The page's logic that needs no page (page-lib.js): formatting, the order of sessions, the chat's
// grouping and the Markdown renderer, run against a small stand-in for the DOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const DW = require('../page-lib.js');

test('commands: suggested while typing one, names first, then aliases and what only contains it', () => {
  const list = [
    { name: 'compact', description: 'Free up context' },
    { name: 'code-review', aliases: ['review'] },
    { name: 'security-review' },
    { name: 'caveman' },
  ];
  const names = (text, max) => (DW.commandMatches(list, text, max) || []).map((c) => c.name);
  assert.deepEqual(names('/c'), ['compact', 'code-review', 'caveman', 'security-review'], 'starting with it first');
  assert.deepEqual(names('/COMP'), ['compact'], 'without case');
  assert.deepEqual(names('/rev'), ['code-review', 'security-review'], 'an alias starts with it; the other only contains it');
  assert.deepEqual(names('/'), ['compact', 'code-review', 'security-review', 'caveman']);
  assert.deepEqual(names('/', 2), ['compact', 'code-review']);
  assert.deepEqual(names('/zzz'), []);
  assert.equal(DW.commandMatches(list, 'compact'), null, 'not a command');
  assert.equal(DW.commandMatches(list, '/compact now'), null, 'its arguments are being typed');
  assert.equal(DW.commandMatches(list, '/usr/bin'), null, 'a path');
  assert.equal(DW.commandMatches(null, '/c'), null);
});

test('mentions: the @ word at the caret, at the start or after a space', () => {
  assert.deepEqual(DW.mentionAt('look at @src/ma', 15), { start: 8, query: 'src/ma' });
  assert.deepEqual(DW.mentionAt('@', 1), { start: 0, query: '' });
  assert.deepEqual(DW.mentionAt('see @a.js and @b', 9), { start: 4, query: 'a.js' }, 'the one the caret is in');
  assert.equal(DW.mentionAt('mail me@example.com', 19), null, 'an e-mail address');
  assert.equal(DW.mentionAt('@a.js done', 10), null, 'past it');
});

// --- a stand-in for the DOM: just what the Markdown renderer uses ---------------------------------
function fakeDocument() {
  const doc = {
    createElement(tag) {
      const el = {
        tag, ownerDocument: doc, children: [], className: '', dataset: {}, style: {},
        append(...nodes) { for (const n of nodes) this.children.push(n); },
        set textContent(t) { this.children = [{ text: String(t) }]; },
        get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(''); },
      };
      return el;
    },
    createTextNode(text) { return { text }; },
  };
  return doc;
}
// elements as compact strings: tag.class[attrs](children), text as "quoted"
function show(n) {
  if (n.text !== undefined) return JSON.stringify(n.text);
  const attrs = ['href', 'target', 'rel', 'title'].filter((k) => n[k] !== undefined).map((k) => `${k}=${n[k]}`);
  if (n.dataset.level) attrs.push('level=' + n.dataset.level);
  if (n.dataset.lang) attrs.push('lang=' + n.dataset.lang);
  if (n.style.marginLeft) attrs.push('indent=' + n.style.marginLeft);
  if (n.style.textAlign) attrs.push('align=' + n.style.textAlign);
  return n.tag + (n.className ? '.' + n.className : '') + (attrs.length ? `[${attrs.join(' ')}]` : '') +
    (n.children.length ? '(' + n.children.map(show).join(' ') + ')' : '');
}
function md(text) {
  const root = fakeDocument().createElement('div');
  DW.renderMarkdown(root, text);
  return root.children.map(show);
}

// --- numbers ------------------------------------------------------------------------------------

test('page: ages, tokens and costs read the same everywhere', () => {
  assert.deepEqual([0, 59_400, 60_000, 3_599_000, 3_600_000, 90_000_000, -5].map(DW.fmtAge),
    ['0s', '59s', '1m', '59m', '1h 0m', '1d 1h', '0s']);
  assert.deepEqual([950, 1000, 12_345, 999_499, 999_500, 1_500_000, 2_000_000].map(DW.fmtTokens),
    ['950', '1k', '12k', '999k', '1M', '1.5M', '2M']);
  assert.deepEqual([999_000_000, 1_324_729_141, 2e9].map(DW.fmtBig), ['999M', '1.3B', '2B']);
  assert.deepEqual([0, -1, 0.004, 0.01, 4.2, 99.994, 100, 1234.5].map(DW.fmtCost),
    ['$0', '$0', '<$0.01', '$0.01', '$4.20', '$99.99', '$100', '$1,235']);
  assert.deepEqual([[1, 'session'], [2, 'session'], [0, 'reply']].map(([n, w]) => DW.plural(n, w)), ['1 session', '2 sessions', '0 replys']);
  assert.deepEqual([69, 70, 89, 90].map(DW.levelOf), ['ok', 'high', 'high', 'max']);
});

// --- sessions -----------------------------------------------------------------------------------

test('page: a session is working, needs you or is done, and has waited since its last turn', () => {
  assert.equal(DW.stateOf({ status: 'busy', turn: { asked: true } }), 'busy');
  assert.equal(DW.stateOf({ status: 'idle', turn: { asked: true } }), 'ready');
  assert.equal(DW.stateOf({ status: 'idle', turn: { asked: false } }), 'done');
  assert.equal(DW.stateOf({ status: 'idle', turn: null }), 'done', 'no transcript yet');
  assert.equal(DW.sinceOf({ status: 'idle', turn: { at: 5 }, since: 9 }), 5, 'idle: from the transcript');
  assert.equal(DW.sinceOf({ status: 'busy', turn: { at: 5 }, since: 9 }), 9, 'busy: from the status');
  assert.equal(DW.sinceOf({ status: 'idle', turn: { at: null }, since: 9 }), 9);
  assert.deepEqual(DW.stepOf({ kind: 'tool', tool: 'Edit', detail: 'a.js' }), ['Edit', 'a.js']);
  assert.deepEqual(DW.stepOf({ kind: 'compacting' }), ['Compacting the conversation', '']);
  assert.deepEqual(DW.stepOf(null), ['Working', '']);
});

test('page: the jump goes longest waiting first, then on, then from the top', () => {
  const s = (id, at) => ({ id, status: 'idle', turn: { at, asked: true }, since: 0 });
  const ready = [s('new', 300), s('old', 100), s('mid', 200)];
  const queue = DW.waitingQueue(ready);
  assert.deepEqual(queue.map((x) => x.id), ['old', 'mid', 'new']);
  assert.deepEqual(ready.map((x) => x.id), ['new', 'old', 'mid'], 'the lane itself is left as it is');
  const seen = new Set(), order = [];
  for (let k = 0; k < 4; k++) {
    const next = DW.pickNext(queue, seen);
    if (next.wrapped) seen.clear();
    seen.add(next.s.id);
    order.push(`${next.i + 1}:${next.s.id}${next.wrapped ? ' (again)' : ''}`);
  }
  assert.deepEqual(order, ['1:old', '2:mid', '3:new', '1:old (again)']);
  // one answered meanwhile: the rest of the round goes on without it
  const left = DW.waitingQueue([s('old', 100), s('new', 300)]);
  assert.deepEqual(DW.pickNext(left, new Set(['old'])), { i: 1, s: left[1], wrapped: false });
  assert.equal(DW.pickNext([], new Set()), null);
});

// --- models and permission prompts --------------------------------------------------------------

test('page: the status line while the API fails and the CLI tries again', () => {
  // no answer at all (no connection), as the CLI reports it: status null, cause unknown
  assert.equal(DW.retryText({ attempt: 3, max: 10, status: null, cause: 'unknown', inMs: 2415 }), "Can't reach the API. Trying again (try 3 of 10) in 3 s…");
  assert.equal(DW.retryText({ attempt: 1, max: 10, status: 529, cause: 'overloaded', inMs: 500 }), 'The API is overloaded (HTTP 529). Trying again (try 1 of 10) in 1 s…');
  assert.equal(DW.retryText({ attempt: 2, max: 0, status: 500, cause: 'server_error', inMs: 0 }), 'The API had an error (HTTP 500). Trying again (try 2)…');
  assert.equal(DW.retryText({ attempt: 4, max: 10, status: 418, cause: 'unknown', inMs: 0 }), 'The API request failed (HTTP 418). Trying again (try 4 of 10)…');
  assert.equal(DW.retryText({ attempt: 1, max: 10, status: null, cause: 'model_not_found', inMs: 0 }), 'The API request failed. Trying again (try 1 of 10)…');
});

test('page: model names and the words on the "allow, and ..." button', () => {
  assert.deepEqual(['claude-opus-5-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-5[1m]', 'claude-fable-5-2', 'gpt-x'].map(DW.modelLabel),
    ['Opus 5.5', 'Haiku 4.5', 'Sonnet 5', 'Fable 5.2', 'gpt-x']);
  assert.deepEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'mystery'].map(DW.modelAlias), ['opus', 'sonnet', '']);
  assert.equal(DW.suggestionText([{ type: 'setMode', mode: 'acceptEdits' }]), 'Allow, and accept edits for the rest of this session');
  assert.equal(DW.suggestionText([
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }, { toolName: 'Read' }] },
    { type: 'addDirectories', directories: ['C:\\src'] },
    { type: 'setMode', mode: 'other' },
    { type: 'something new' },
  ]), 'Allow, and always allow Bash npm test, Read; allow C:\\src; switch to other; remember this');
});

// --- the chat -----------------------------------------------------------------------------------

test('page: the chat is grouped into time lines, runs of tool calls and labelled replies', () => {
  const min = 60 * 1000, gap = DW.CHAT_GAP_MS;
  const messages = [
    { n: 1, kind: 'user', at: 1000 },
    { n: 2, kind: 'assistant', at: 1000 + min },
    { n: 3, kind: 'tool', at: 1000 + 2 * min, state: 'ok' },
    { n: 4, kind: 'tool', at: 1000 + 3 * min, state: 'running' },
    { n: 5, kind: 'assistant', at: 1000 + 4 * min },
    { n: 6, kind: 'user', at: 1000 + 4 * min + gap + 1 }, // after a long pause
    { n: 7, kind: 'assistant', at: 0 },                    // no time: no time line
  ];
  const built = [];
  const units = DW.chatUnits(messages, {
    sep: (at) => built.push('sep ' + at), tools: (run, key) => built.push(`tools ${key} ${run.map((t) => t.n)}`),
    message: (m, label) => built.push(`msg ${m.n}${label ? ' labelled' : ''}`),
  });
  assert.deepEqual(units.map((u) => `${u.key}|${u.sig}`), ['d1|', 'm1|', 'm2|l', 't3|3ok,4running', 'm5|', 'd6|', 'm6|', 'm7|l']);
  for (const u of units) u.build();
  assert.deepEqual(built, ['sep 1000', 'msg 1', 'msg 2 labelled', 'tools t3 3,4', 'msg 5', `sep ${messages[5].at}`, 'msg 6', 'msg 7 labelled']);
});

test('page: a tool call with a chart or images stands on its own; screenshots from driving a browser stay in the run', () => {
  const tool = (n, extra = {}) => ({ n, kind: 'tool', tool: 'Bash', state: 'ok', ...extra });
  const messages = [
    tool(1), tool(2, { tool: 'grafana: get_panel_image', images: 1 }), tool(3),
    tool(4, { tool: 'visualize: show_widget', widget: true }),
    tool(5, { tool: 'Claude_Browser: computer', images: 1 }), tool(6, { tool: 'claude-in-chrome: computer', images: 1 }),
  ];
  const units = DW.chatUnits(messages, { sep: () => {}, tools: () => {}, message: () => {} });
  assert.deepEqual(units.map((u) => `${u.key}|${u.sig}`), ['t1|1ok', 't2|2ok1', 't3|3ok', 't4|4ok', 't5|5ok1,6ok1']);
});

// --- Markdown -----------------------------------------------------------------------------------

test('markdown: blocks', () => {
  assert.deepEqual(md('# Title #\n\n## Sub'), ['div.ch-h[level=1]("Title")', 'div.ch-h[level=2]("Sub")']);
  assert.deepEqual(md('one\ntwo\n\nthree'), ['p("one" br "two")', 'p("three")']);
  assert.deepEqual(md('```js\nconst a = 1;\n  <b>x</b>\n```\nafter'), ['pre[lang=js](code("const a = 1;\\n  <b>x</b>"))', 'p("after")']);
  assert.deepEqual(md('```PowerShell title\ndotnet build\n```'), ['pre[lang=powershell](code("dotnet build"))'], 'the language, lower case, for a Terminal button');
  assert.deepEqual(md('~~~\nunclosed'), ['pre(code("unclosed"))'], 'an unclosed fence runs to the end');
  assert.deepEqual(md('---\n***'), ['hr', 'hr']);
  assert.deepEqual(md('> quoted **bold**\n> more'), ['blockquote.ch-reply(p("quoted " b("bold") br "more"))']);
  assert.deepEqual(md('text\n- item'), ['p("text")', 'div.ch-ul(div.ch-li(span.ch-mark("•") div.ch-li-body("item")))'], 'a list ends a paragraph');
});

test('markdown: lists and tables', () => {
  assert.deepEqual(md('- a\n  wrapped\n\n- b\n    - deep\n1. one'), [
    'div.ch-ul(div.ch-li(span.ch-mark("•") div.ch-li-body("a" br "wrapped")) div.ch-li(span.ch-mark("•") div.ch-li-body("b")) ' +
    'div.ch-li[indent=2.8em](span.ch-mark("•") div.ch-li-body("deep")) div.ch-li(span.ch-mark("1.") div.ch-li-body("one")))',
  ]);
  assert.deepEqual(md('| A | B |\n|---|:-:|\n| `x` | 2 |'), ['div.ch-table(table(thead(tr(th("A") th[align=center]("B"))) tbody(tr(td(code("x")) td[align=center]("2")))))']);
  assert.deepEqual(md('| no | head |'), ['div.ch-table(table(tbody(tr(td("no") td("head")))))']);
  // a column of numbers goes right unless the |---| line says otherwise
  assert.deepEqual(md('| What | Count | Time |\n|---|---|:--|\n| a | 14,821 | 47 s |\n| b | **0** | 1,814 s |'),
    ['div.ch-table(table(thead(tr(th("What") th[align=right]("Count") th("Time"))) tbody(tr(td("a") td[align=right]("14,821") td("47 s")) tr(td("b") td[align=right](b("0")) td("1,814 s")))))']);
  assert.deepEqual(md('| What | Note |\n|---|---|\n| a | 20, including 2208 |'),
    ['div.ch-table(table(thead(tr(th("What") th("Note"))) tbody(tr(td("a") td("20, including 2208")))))']);
});

test('markdown: inline, and nothing runs', () => {
  assert.deepEqual(md('a `code` and **bold *both* here** and *it* but 2*3*4 and snake_case_name'),
    ['p("a " code("code") " and " b("bold " i("both") " here") " and " i("it") " but 2*3*4 and snake_case_name")']);
  // known limit: bold and italic ending together (***) closes the bold at the first ** it finds
  assert.deepEqual(md('**bold *both***'), ['p(b("bold *both") "*")']);
  assert.deepEqual(md('[docs](https://example.com/x) and [file](src/a.js) and [bad](javascript:alert(1))'), [
    'p(a[href=https://example.com/x target=_blank rel=noopener noreferrer title=https://example.com/x]("docs") " and " ' +
    'span.ch-ref[title=src/a.js]("file") " and " span.ch-ref[title=javascript:alert(1]("bad") ")")',
  ]);
  assert.deepEqual(md('<img src=x onerror=alert(1)>'), ['p("<img src=x onerror=alert(1)>")'], 'HTML stays text');
  // bare addresses are links too, without the punctuation after them
  const a = (u) => `a[href=${u} target=_blank rel=noopener noreferrer title=${u}]("${u}")`;
  assert.deepEqual(md("I've made a page: https://claude.ai/artifact/KZxZXT9 and it links back."),
    [`p("I've made a page: " ${a('https://claude.ai/artifact/KZxZXT9')} " and it links back.")`]);
  assert.deepEqual(md('See https://x.com/a. Or (https://x.com/b), or https://en.wikipedia.org/wiki/Foo_(bar)!'),
    [`p("See " ${a('https://x.com/a')} ". Or (" ${a('https://x.com/b')} "), or " ${a('https://en.wikipedia.org/wiki/Foo_(bar)')} "!")`]);
  assert.deepEqual(md('<https://x.com/c> and **at https://x.com/d**'), [`p(${a('https://x.com/c')} " and " b("at " ${a('https://x.com/d')}))`]);
  assert.deepEqual(md('`https://x.com/code` and mail@https://no and ftp://x.com'), ['p(code("https://x.com/code") " and mail@https://no and ftp://x.com")'],
    'in code, after other text, or another scheme: not a link');
  // something after each web link, when asked for (the app window's Browser panel button); not after other targets
  DW.setLinkExtra((doc, url) => doc.createElement('button'));
  try {
    assert.deepEqual(md('[a](https://x.com/a) https://x.com/b [f](src/a.js)'),
      [`p(a[href=https://x.com/a target=_blank rel=noopener noreferrer title=https://x.com/a]("a") button " " ${a('https://x.com/b')} button " " span.ch-ref[title=src/a.js]("f"))`]);
  } finally { DW.setLinkExtra(null); }
});

// --- diffs (the line diff is MRAkdown's) ---------------------------------------------------------

test('diff: hunks with context, line numbers and the words that changed', () => {
  const file = Array.from({ length: 20 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
  const edited = file.replace('line 3\n', 'line three\n').replace('line 15\n', 'line 15\nnew A\nnew B\n');
  assert.deepEqual(DW.hunksOf(file, edited), [
    { oldStart: 1, newStart: 1, lines: [' line 1', ' line 2', '-line 3', '+line three', ' line 4', ' line 5', ' line 6'] },
    { oldStart: 13, newStart: 13, lines: [' line 13', ' line 14', ' line 15', '+new A', '+new B', ' line 16', ' line 17', ' line 18'] },
  ]);
  assert.deepEqual(DW.patchStats(DW.hunksOf(file, edited)), { added: 3, removed: 1 });
  // an edit's snippet, placed at line 40 of its file; or not placed at all
  assert.deepEqual(DW.hunksOf('a\nb', 'a\nc', 40), [{ oldStart: 40, newStart: 40, lines: [' a', '-b', '+c'] }]);
  assert.deepEqual(DW.hunksOf('a\nb', 'a\nc', null), [{ oldStart: null, newStart: null, lines: [' a', '-b', '+c'] }]);
  assert.deepEqual(DW.hunksOf('', 'new\nfile\n'), [{ oldStart: 1, newStart: 1, lines: ['+new', '+file'] }], 'a new file');
  assert.deepEqual(DW.hunksOf('x\r\ny\r\n', 'x\ny\n'), [], 'line ends alone are no change');
  assert.deepEqual(DW.wordSpans('const a = foo(1);', 'const a = bar(1, 2);'), [
    [{ text: 'const a = ', changed: false }, { text: 'foo', changed: true }, { text: '(1);', changed: false }],
    [{ text: 'const a = ', changed: false }, { text: 'bar', changed: true }, { text: '(1', changed: false }, { text: ', 2', changed: true }, { text: ');', changed: false }],
  ]);
  const long = 'x'.repeat(3000);
  assert.deepEqual(DW.wordSpans(long, long + 'y'), [[{ text: long, changed: false }], [{ text: long + 'y', changed: false }]], 'too long to compare');
});

test('diff: texts with nothing in common, and very different ones, still come out right', () => {
  const ops = DW.diffLines(['a', 'b'], ['c', 'd', 'e']);
  assert.deepEqual(ops.filter((o) => o[0] === '-').length, 2);
  assert.deepEqual(ops.filter((o) => o[0] === '+').length, 3);
  // past MAX_EDITS the exact search gives way to patience on the unique lines
  const a = Array.from({ length: 3000 }, (_, i) => (i % 2 ? 'odd ' : 'even ') + i);
  const b = a.map((l, i) => (i % 3 ? l : l + ' changed'));
  const result = DW.diffLines(a, b);
  // the kept and added lines, in order, give b back; the kept and removed ones give a back
  assert.deepEqual(result.filter((o) => o[0] !== '-').map((o) => (o[0] === '=' ? a[o[1]] : b[o[1]])), b);
  assert.deepEqual(result.filter((o) => o[0] !== '+').map((o) => a[o[1]]), a);
});

test('diff: drawn as rows, numbered, with changed words marked, and text stays text', () => {
  const root = fakeDocument().createElement('div');
  DW.renderPatch(root, [
    { oldStart: 9, newStart: 9, lines: [' keep', '-old <b>x</b>', '+new <b>x</b>', '+added'] },
    { oldStart: 30, newStart: 31, lines: ['-gone'] },
  ]);
  assert.deepEqual(root.children.map(show), [
    'div.ch-diff(div.ch-dhunk("⋯ line 9") ' +
    'div.ch-dl(span.ch-dn("9") span.ch-ds("") span.ch-dc("keep")) ' +
    'div.ch-dl(span.ch-dn("10") span.ch-ds("−") span.ch-dc(span.ch-dw("old") " <b>x</b>")) ' +
    'div.ch-dl(span.ch-dn("10") span.ch-ds("+") span.ch-dc(span.ch-dw("new") " <b>x</b>")) ' +
    'div.ch-dl(span.ch-dn("11") span.ch-ds("+") span.ch-dc("added")) ' +
    'div.ch-dhunk("⋯ line 31") ' +
    'div.ch-dl(span.ch-dn("30") span.ch-ds("−") span.ch-dc("gone")))',
  ]);
  // only so many lines are drawn
  const big = fakeDocument().createElement('div');
  DW.renderPatch(big, [{ oldStart: 0, newStart: 1, lines: Array.from({ length: DW.DIFF_SHOW_MAX + 5 }, (_, i) => '+l' + i) }]);
  const box = big.children[0];
  assert.equal(box.children.length, DW.DIFF_SHOW_MAX + 1);
  assert.equal(show(box.children[box.children.length - 1]), 'div.ch-dhunk("⋯ 5 more lines not shown")');
});

// --- settings -----------------------------------------------------------------------------------

test('settings: reset times typed in from the Claude app, and back again', () => {
  const now = new Date(2026, 11, 4, 10, 0).getTime(); // a Friday, 10:00 local
  assert.equal(DW.resetIn(now, 2, 15), new Date(now + 135 * 60000).toISOString());
  assert.equal(DW.resetIn(now, '', '40'), new Date(now + 40 * 60000).toISOString(), 'blank hours are none');
  assert.equal(DW.nextWeekday(now, 5, '14:00'), new Date(2026, 11, 4, 14, 0).toISOString(), 'later today');
  assert.equal(DW.nextWeekday(now, 5, '09:00'), new Date(2026, 11, 11, 9, 0).toISOString(), 'earlier today: next week');
  assert.equal(DW.nextWeekday(now, 1, '08:00'), new Date(2026, 11, 7, 8, 0).toISOString(), 'Monday');
  assert.equal(DW.nextWeekday(now, 4, '23:30'), new Date(2026, 11, 10, 23, 30).toISOString(), 'Thursday, round the week');
  assert.deepEqual(DW.untilParts(now, new Date(now + 135 * 60000 + 20000).toISOString()), { h: 2, m: 15 });
  assert.deepEqual(DW.untilParts(now, new Date(now - 60000).toISOString()), { h: 0, m: 0 }, 'passed');
  assert.deepEqual(DW.weekdayTime(new Date(2026, 11, 7, 8, 5).toISOString()), { day: 1, time: '08:05' });
});

test('settings: times typed on a 24-hour clock, and shown on either clock', () => {
  for (const [typed, hm] of [['9', '09:00'], ['9:30', '09:30'], ['930', '09:30'], ['09.30', '09:30'], ['1715', '17:15'], [' 0:05 ', '00:05'], ['23:59', '23:59']]) {
    assert.equal(DW.parseHM(typed), hm, typed);
  }
  for (const bad of ['', '24:00', '12:60', '9:3', 'noon', '123456']) assert.equal(DW.parseHM(bad), '', bad);
  assert.equal(DW.fmtHM('17:15', false), '17:15');
  assert.equal(DW.fmtHM('17:15', true), '5:15 PM');
  assert.equal(DW.fmtHM('00:05', true), '12:05 AM');
  assert.equal(DW.fmtHM('12:00', true), '12:00 PM');
  assert.equal(DW.fmtHM('09:30', true), '9:30 AM');
});

test('settings: a key press as the overlay app names hotkeys', () => {
  const k = (code, mods = {}) => DW.hotkeyOf({ code, ...mods });
  assert.equal(k('KeyD', { metaKey: true, shiftKey: true }), 'Win+Shift+D');
  assert.equal(k('KeyK', { ctrlKey: true, altKey: true }), 'Ctrl+Alt+K');
  assert.equal(k('Digit1', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+1');
  assert.equal(k('F9', { altKey: true }), 'Alt+F9');
  assert.equal(k('Space', { ctrlKey: true }), 'Ctrl+Space');
  assert.equal(k('KeyD'), '', 'a modifier is needed');
  assert.equal(k('ShiftLeft', { shiftKey: true }), '', 'a modifier alone is not a hotkey');
  assert.equal(k('Semicolon', { ctrlKey: true }), '', 'not a key the app knows by name');
  // the virtual key wins (keys sent without a scan code have no code at all)
  assert.equal(k('', { ctrlKey: true, altKey: true, keyCode: 75 }), 'Ctrl+Alt+K');
  assert.equal(k('', { metaKey: true, keyCode: 120 }), 'Win+F9');
  assert.equal(k('', { altKey: true, keyCode: 186 }), '', 'a VK the app has no name for');
});
