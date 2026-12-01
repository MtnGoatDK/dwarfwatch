'use strict';
// The page's logic that needs no page (page-lib.js): formatting, the order of sessions, the chat's
// grouping and the Markdown renderer, run against a small stand-in for the DOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const DW = require('../page-lib.js');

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
  if (n.style.marginLeft) attrs.push('indent=' + n.style.marginLeft);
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

// --- Markdown -----------------------------------------------------------------------------------

test('markdown: blocks', () => {
  assert.deepEqual(md('# Title #\n\n## Sub'), ['div.ch-h[level=1]("Title")', 'div.ch-h[level=2]("Sub")']);
  assert.deepEqual(md('one\ntwo\n\nthree'), ['p("one" br "two")', 'p("three")']);
  assert.deepEqual(md('```js\nconst a = 1;\n  <b>x</b>\n```\nafter'), ['pre(code("const a = 1;\\n  <b>x</b>"))', 'p("after")']);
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
  assert.deepEqual(md('| A | B |\n|---|:-:|\n| `x` | 2 |'), ['div.ch-table(table(tr(th("A") th("B")) tr(td(code("x")) td("2"))))']);
  assert.deepEqual(md('| no | head |'), ['div.ch-table(table(tr(td("no") td("head"))))']);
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
});
