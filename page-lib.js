'use strict';
// The page's logic that needs no page: formatting, the order of sessions, how the chat is grouped and how
// Claude's Markdown becomes elements. index.html loads it as window.DW; the tests require() it, with a
// small stand-in for the DOM where it builds elements. Keep anything that touches the page itself (its
// state, fetches, timers) out of here.
(function (root, factory) {
  const lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.DW = lib;
})(typeof self !== 'undefined' ? self : this, () => {
  // --- numbers ---------------------------------------------------------------------

  // "45s", "12m", "3h 5m", "2d 4h"
  const fmtAge = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  };

  // "950", "12k", "1.5M"
  const fmtTokens = (n) => {
    if (n >= 999500) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return Math.round(n / 1000) + 'k';
    return String(n);
  };

  // tokens with billions too: cache reads run into them over a week
  const fmtBig = (n) => (n >= 999.5e6 ? (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B' : fmtTokens(n));

  // "$0", "<$0.01", "$4.20", "$1,234"
  const fmtCost = (n) => (n <= 0 ? '$0' : n < 0.01 ? '<$0.01' : '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2)));

  const plural = (n, word) => n.toLocaleString() + ' ' + word + (n === 1 ? '' : 's');

  // how full a usage meter is
  const levelOf = (p) => (p >= 90 ? 'max' : p >= 70 ? 'high' : 'ok');

  // --- sessions --------------------------------------------------------------------

  // What a busy session is doing, as [step, detail].
  const stepOf = (a) => {
    if (!a || !a.kind) return ['Working', ''];
    if (a.kind === 'tool') return [a.tool || 'Tool', a.detail || ''];
    return [a.kind === 'thinking' ? 'Thinking' : a.kind === 'compacting' ? 'Compacting the conversation' : 'Writing', ''];
  };

  // busy: working. ready: idle and its last reply asked you something. done: idle, nothing asked
  // (including a session with no transcript yet). mine.js uses the same rule.
  const stateOf = (s) => (s.status === 'busy' ? 'busy' : s.turn && s.turn.asked ? 'ready' : 'done');
  // The status timestamp resets when the app restarts a session, so idle time comes from the transcript.
  const sinceOf = (s) => (s.status !== 'busy' && s.turn && s.turn.at) || s.since;

  // The jump (the overlay app's hotkey, or N): the sessions that need you, longest waiting first, and the
  // next one to open: the first not yet seen this round, or, once all have been, the first again
  // (wrapped: start a new round).
  const waitingQueue = (ready) => ready.slice().sort((a, b) => sinceOf(a) - sinceOf(b));
  function pickNext(queue, seen) {
    if (!queue.length) return null;
    const i = queue.findIndex((s) => !seen.has(s.id));
    return i < 0 ? { i: 0, s: queue[0], wrapped: true } : { i, s: queue[i], wrapped: false };
  }

  // --- models and permission prompts -----------------------------------------------

  const MODEL_CHOICES = [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['fable', 'Fable']];

  // "claude-opus-5-5" -> "Opus 5.5" (a date or a context-size suffix is dropped)
  function modelLabel(id) {
    const m = /^(?:claude-)?([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/i.exec(String(id).replace(/\[.*\]$/, ''));
    return m ? m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') : String(id);
  }
  // the picker's alias for a model id ("claude-opus-5-5" -> "opus"), '' for none
  const modelAlias = (id) => (MODEL_CHOICES.find(([alias]) => String(id).toLowerCase().includes(alias)) || [''])[0];

  // The label of the button that allows a permission prompt and takes the CLI's suggestion with it.
  function suggestionText(list) {
    const MODES = { acceptEdits: 'accept edits for the rest of this session', plan: 'switch to plan mode', bypassPermissions: 'stop asking for this session' };
    const parts = list.map((s) => s.type === 'setMode' ? MODES[s.mode] || 'switch to ' + s.mode
      : s.type === 'addRules' && Array.isArray(s.rules) ? 'always allow ' + s.rules.map((r) => r.toolName + (r.ruleContent ? ` ${r.ruleContent}` : '')).join(', ')
      : s.type === 'addDirectories' && Array.isArray(s.directories) ? 'allow ' + s.directories.join(', ')
      : 'remember this');
    return 'Allow, and ' + parts.join('; ');
  }

  // --- the chat ----------------------------------------------------------------------

  const CHAT_GAP_MS = 20 * 60 * 1000; // a pause this long gets a time line

  // The conversation as units the panel draws and keeps by key (sig changes when one must be redrawn): a
  // time line after a long pause, a run of tool calls as one unit, and each message, Claude's first reply
  // of a turn labelled. build: { sep(at), tools(run, key), message(m, label) } make the elements.
  function chatUnits(messages, build) {
    const units = [];
    let prevAt = 0, newTurn = true;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.at && (!prevAt || m.at - prevAt > CHAT_GAP_MS)) units.push({ key: 'd' + m.n, sig: '', build: () => build.sep(m.at) });
      if (m.kind === 'tool') {
        const run = [m];
        while (i + 1 < messages.length && messages[i + 1].kind === 'tool') run.push(messages[++i]);
        for (const t of run) if (t.at) prevAt = t.at;
        const key = 't' + m.n;
        units.push({ key, sig: run.map((t) => t.n + t.state).join(), build: () => build.tools(run, key) });
        continue;
      }
      if (m.at) prevAt = m.at;
      const label = m.kind === 'assistant' && newTurn; // "Claude" over the first reply of each turn
      if (m.kind === 'assistant') newTurn = false;
      else if (m.kind === 'user' || m.kind === 'event') newTurn = true;
      units.push({ key: 'm' + m.n, sig: label ? 'l' : '', build: () => build.message(m, label) });
    }
    return units;
  }

  // --- Markdown ------------------------------------------------------------------------
  // Enough of it for Claude's replies: fenced code, headings, rules, tables, quotes, lists and paragraphs;
  // inline code, links, bold and italics. Built as elements in el's own document (the page, or the
  // pop-out window), never as HTML, so nothing in a reply can run. Only http(s) links become links (opening
  // in a new window); other targets, such as file paths, show as text with the target as a tooltip.

  const MD_FENCE = /^\s*(```|~~~)/;
  const MD_HEAD = /^(#{1,6})\s+(.*)$/;
  const MD_RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const MD_TABLE = /^\s*\|.*\|\s*$/;
  const MD_QUOTE = /^\s*>\s?(.*)$/;
  const MD_LIST = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
  const MD_INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
  const mdBlockStart = (l) => MD_FENCE.test(l) || MD_HEAD.test(l) || MD_RULE.test(l) || MD_TABLE.test(l) || MD_QUOTE.test(l) || MD_LIST.test(l);

  function elIn(doc, tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function renderMarkdown(el, text) {
    const doc = el.ownerDocument, make = (tag, cls, t) => elIn(doc, tag, cls, t);
    const lines = String(text).replace(/\r/g, '').split('\n');
    let i = 0, m;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (MD_FENCE.test(line)) {
        const fence = line.trim().slice(0, 3), body = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence); i++) body.push(lines[i]);
        i++; // the closing fence
        const pre = make('pre');
        pre.append(make('code', '', body.join('\n')));
        el.append(pre);
      } else if ((m = MD_HEAD.exec(line))) {
        const h = make('div', 'ch-h');
        h.dataset.level = String(m[1].length);
        inline(h, m[2].replace(/\s#+\s*$/, ''));
        el.append(h);
        i++;
      } else if (MD_RULE.test(line)) {
        el.append(make('hr'));
        i++;
      } else if (MD_TABLE.test(line)) {
        const rows = [];
        while (i < lines.length && MD_TABLE.test(lines[i])) rows.push(lines[i++]);
        el.append(mdTable(doc, rows));
      } else if (MD_QUOTE.test(line)) {
        const quoted = [];
        while (i < lines.length && (m = MD_QUOTE.exec(lines[i]))) { quoted.push(m[1]); i++; }
        const q = make('blockquote', 'ch-reply');
        renderMarkdown(q, quoted.join('\n'));
        el.append(q);
      } else if (MD_LIST.test(line)) {
        const list = make('div', 'ch-ul');
        let body = null;
        while (i < lines.length) {
          const l = lines[i];
          if ((m = MD_LIST.exec(l))) {
            const item = make('div', 'ch-li');
            const depth = Math.min(4, Math.floor(m[1].replace(/\t/g, '  ').length / 2));
            if (depth) item.style.marginLeft = depth * 1.4 + 'em';
            body = make('div', 'ch-li-body');
            inline(body, m[3]);
            item.append(make('span', 'ch-mark', /\d/.test(m[2]) ? m[2] : '•'), body);
            list.append(item);
            i++;
          } else if (body && l.trim() && /^\s/.test(l)) { // a wrapped line of the item above
            body.append(make('br'));
            inline(body, l.trim());
            i++;
          } else if (!l.trim() && i + 1 < lines.length && MD_LIST.test(lines[i + 1])) {
            i++; // a blank line between items
          } else break;
        }
        el.append(list);
      } else {
        const p = make('p');
        for (let first = true; i < lines.length && lines[i].trim() && (first || !mdBlockStart(lines[i])); first = false, i++) {
          if (!first) p.append(make('br'));
          inline(p, lines[i]);
        }
        el.append(p);
      }
    }
  }

  function mdTable(doc, rows) {
    const cells = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const head = rows.length > 1 && /^[\s|:-]+$/.test(rows[1]);
    const wrap = elIn(doc, 'div', 'ch-table'), table = elIn(doc, 'table');
    rows.forEach((r, k) => {
      if (head && k === 1) return; // the |---|---| line
      const tr = elIn(doc, 'tr');
      for (const c of cells(r)) {
        const cell = elIn(doc, head && k === 0 ? 'th' : 'td');
        inline(cell, c);
        tr.append(cell);
      }
      table.append(tr);
    });
    wrap.append(table);
    return wrap;
  }

  function inline(el, text) {
    const doc = el.ownerDocument;
    text = String(text);
    let last = 0;
    for (const m of text.matchAll(MD_INLINE)) {
      if (m.index > last) el.append(doc.createTextNode(text.slice(last, m.index)));
      last = m.index + m[0].length;
      let node;
      if (m[1] !== undefined) node = elIn(doc, 'code', '', m[1]);
      else if (m[2] !== undefined) {
        const url = m[3];
        if (/^https?:\/\//i.test(url)) {
          node = elIn(doc, 'a');
          node.href = url; node.target = '_blank'; node.rel = 'noopener noreferrer';
        } else node = elIn(doc, 'span', 'ch-ref');
        node.title = url;
        inline(node, m[2]);
      } else if (m[4] !== undefined) { node = elIn(doc, 'b'); inline(node, m[4]); }
      else { node = elIn(doc, 'i'); inline(node, m[5]); }
      el.append(node);
    }
    if (last < text.length) el.append(doc.createTextNode(text.slice(last)));
  }

  return {
    fmtAge, fmtTokens, fmtBig, fmtCost, plural, levelOf,
    stepOf, stateOf, sinceOf, waitingQueue, pickNext,
    MODEL_CHOICES, modelLabel, modelAlias, suggestionText,
    CHAT_GAP_MS, chatUnits, renderMarkdown,
  };
});
