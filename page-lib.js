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

  // --- usage readings ---------------------------------------------------------------
  // The settings panel takes a reading off the Claude app as "resets in 2 h 15 min" (the 5-hour limit)
  // and "resets Friday at 14:00" (the weekly one), and fills its fields from the current estimate the
  // other way round. Times are local; weekdays are 0 (Sunday) to 6, as Date has them.

  // now + h hours + m minutes, as an ISO time
  const resetIn = (now, h, m) => new Date(now + ((Number(h) || 0) * 60 + (Number(m) || 0)) * 60000).toISOString();

  // the next time it is that weekday and time ("14:00"), after now: later today, or up to a week on
  function nextWeekday(now, day, hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    const d = new Date(now);
    d.setHours(h || 0, m || 0, 0, 0);
    d.setDate(d.getDate() + ((Number(day) - d.getDay() + 7) % 7));
    if (d.getTime() <= now) d.setDate(d.getDate() + 7);
    return d.toISOString();
  }

  // how long until a time, in whole hours and minutes (rounded to the minute; 0 0 when it has passed)
  function untilParts(now, iso) {
    const mins = Math.max(0, Math.round((Date.parse(iso) - now) / 60000));
    return { h: Math.floor(mins / 60), m: mins % 60 };
  }

  // a time's weekday and "HH:MM", local
  function weekdayTime(iso) {
    const d = new Date(iso);
    return { day: d.getDay(), time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') };
  }

  // --- the clock --------------------------------------------------------------------
  // Times show on a 24-hour clock unless the settings ask for 12 hours.
  // A time as typed ("9", "9:30", "930", "09.30", "1715") as "HH:MM", or '' when it is not one.
  function parseHM(text) {
    const m = /^\s*(\d{1,2})(?:[:.]?(\d{2}))?\s*$/.exec(String(text || ''));
    if (!m) return '';
    const h = Number(m[1]), min = Number(m[2] || 0);
    return h < 24 && min < 60 ? String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0') : '';
  }
  // "HH:MM" as the clock shows it: as it is on 24 hours, "9:30 AM" on 12
  function fmtHM(hm, twelve) {
    if (!twelve || !/^\d\d:\d\d$/.test(hm)) return hm;
    const h = Number(hm.slice(0, 2));
    return ((h + 11) % 12 + 1) + hm.slice(2) + (h < 12 ? ' AM' : ' PM');
  }

  // --- the hotkey -------------------------------------------------------------------
  // A key press as the overlay app names hotkeys ("Ctrl+Alt+K", "Win+Shift+F9"), or '' for one it can't
  // use: it needs a modifier, and a letter, digit, function key or one of a few named keys.
  function hotkeyOf(e) {
    const mods = [e.metaKey && 'Win', e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
    // the virtual key first (what Windows registers a hotkey by, whatever the keyboard layout), else the code
    const kc = Number(e.keyCode) || 0, code = String(e.code || '');
    const named = { Space: 'Space', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert', Pause: 'Pause' };
    const byVk = { 32: 'Space', 36: 'Home', 35: 'End', 33: 'PageUp', 34: 'PageDown', 45: 'Insert', 19: 'Pause' };
    const key = (kc >= 65 && kc <= 90) || (kc >= 48 && kc <= 57) ? String.fromCharCode(kc)
      : kc >= 112 && kc <= 135 ? 'F' + (kc - 111)
      : byVk[kc] ? byVk[kc]
      : /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5)
      : /^F([1-9]|1\d|2[0-4])$/.test(code) ? code
      : named[code] || '';
    return mods.length && key ? [...mods, key].join('+') : '';
  }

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

  // The chat's status line while the API fails and the CLI tries again (control.retry: { attempt, max, status,
  // cause, inMs }): what went wrong, which try is next and when.
  const RETRY_CAUSES = {
    overloaded: 'The API is overloaded',
    rate_limit: 'The API is rate limiting',
    server_error: 'The API had an error',
    authentication_failed: 'The API refused the login',
    billing_error: 'The API reports a billing problem',
  };
  function retryText(r) {
    const why = r.status === null && r.cause === 'unknown' ? "Can't reach the API"
      : (RETRY_CAUSES[r.cause] || 'The API request failed') + (r.status ? ` (HTTP ${r.status})` : '');
    const secs = Math.ceil((r.inMs || 0) / 1000);
    const which = r.max ? `try ${r.attempt} of ${r.max}` : `try ${r.attempt}`;
    return `${why}. Trying again (${which})${secs > 0 ? ` in ${secs} s` : ''}…`;
  }

  // The commands to suggest while you type one ("/comp"): null when the box doesn't hold just the start of a
  // command (no / first, or a space already typed), else up to max of them, those whose name (or an alias)
  // starts with what was typed first, then those that only contain it, each group in the CLI's order.
  // Matched without case; "/" alone lists the first max.
  function commandMatches(commands, text, max = 8) {
    const m = /^\/([^\s/]*)$/.exec(String(text));
    if (!m || !Array.isArray(commands)) return null;
    const q = m[1].toLowerCase();
    const names = (c) => [c.name, ...(c.aliases || [])].map((n) => String(n).toLowerCase());
    const starts = commands.filter((c) => names(c).some((n) => n.startsWith(q)));
    const within = commands.filter((c) => !starts.includes(c) && names(c).some((n) => n.includes(q)));
    return [...starts, ...within].slice(0, max);
  }

  // The @ mention being typed at the caret ("look at @src/ma|"): { start, query } with start at the @, or
  // null. The @ must start the box or follow a space, so an e-mail address is not one.
  function mentionAt(text, caret) {
    const before = String(text).slice(0, caret);
    const m = /(^|\s)@([^\s@]*)$/.exec(before);
    return m ? { start: before.length - m[2].length - 1, query: m[2] } : null;
  }

  // --- the chat ----------------------------------------------------------------------

  const CHAT_GAP_MS = 20 * 60 * 1000; // a pause this long gets a time line

  // A tool call with something to look at stands on its own instead of folding into a run of calls: a
  // chart Claude drew (widget), or images it got back, except screenshots from driving a browser or the
  // desktop, which come with nearly every call there and stay in the run.
  const SCREEN_TOOLS = /^(Claude_Browser|claude-in-chrome|computer-use|remote-devices)\b/;
  const shown = (t) => !!(t.widget || (t.images && !SCREEN_TOOLS.test(t.tool || '')));

  // The conversation as units the panel draws and keeps by key (sig changes when one must be redrawn): a
  // time line after a long pause, a run of tool calls as one unit (a call with something to look at as its
  // own), and each message, Claude's first reply of a turn labelled. build: { sep(at), tools(run, key),
  // message(m, label) } make the elements.
  function chatUnits(messages, build) {
    const units = [];
    let prevAt = 0, newTurn = true;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.at && (!prevAt || m.at - prevAt > CHAT_GAP_MS)) units.push({ key: 'd' + m.n, sig: '', build: () => build.sep(m.at) });
      if (m.kind === 'tool') {
        const run = [m];
        if (!shown(m)) while (i + 1 < messages.length && messages[i + 1].kind === 'tool' && !shown(messages[i + 1])) run.push(messages[++i]);
        for (const t of run) if (t.at) prevAt = t.at;
        const key = 't' + m.n;
        units.push({ key, sig: run.map((t) => t.n + t.state + (t.images || '')).join(), build: () => build.tools(run, key) });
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
  // (a bare http(s) address, or one in <angle brackets>, is a link too)
  const MD_INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|<?(?<![\w/@])(https?:\/\/[^\s<>"`]+)>?|\*\*(.+?)\*\*|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
  // What ends a sentence after an address isn't part of it: "see https://x.com/a." links https://x.com/a. A
  // closing bracket stays only when the address opened one (https://en.wikipedia.org/wiki/Foo_(bar)).
  function bareUrl(raw) {
    let url = raw.replace(/>$/, '');
    for (;;) {
      const end = url.slice(-1);
      if (/[.,;:!?'*_]/.test(end)) url = url.slice(0, -1);
      else if (end === ')' && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) url = url.slice(0, -1);
      else if (end === ']' && (url.match(/\[/g) || []).length < (url.match(/\]/g) || []).length) url = url.slice(0, -1);
      else return url;
    }
  }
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
        const lang = line.trim().slice(3).trim().split(/\s+/)[0].toLowerCase(); // ```powershell: for a Terminal button
        if (lang) pre.dataset.lang = lang;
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

  // A column of numbers ("14,086", "27 s", "-3.5%", "**0**") reads best right-aligned, digits under digits.
  const MD_NUM = /^[-+~≈<>]?[$€£]?\d[\d,.]*\s?(%|[a-zA-Zµ]{1,3})?$/;

  function mdTable(doc, rows) {
    const cells = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const head = rows.length > 1 && /^[\s|:-]+$/.test(rows[1]);
    const body = rows.filter((r, k) => !head || k > 1).map(cells);
    // the |:--|:-:|--:| line says how each column aligns; a column without one and only numbers goes right
    const align = (head ? cells(rows[1]) : []).map((s) => (/^:-+:$/.test(s) ? 'center' : /^-+:$/.test(s) ? 'right' : /^:-+$/.test(s) ? 'left' : ''));
    const width = Math.max(...body.map((r) => r.length), head ? cells(rows[0]).length : 0);
    for (let c = 0; c < width; c++) {
      const col = body.map((r) => (r[c] || '').replace(/\*\*|__/g, '')).filter(Boolean);
      if (!align[c] && col.length && col.every((v) => MD_NUM.test(v))) align[c] = 'right';
    }
    const fill = (tr, row, tag) => row.forEach((c, k) => {
      const cell = elIn(doc, tag);
      if (align[k] && align[k] !== 'left') cell.style.textAlign = align[k];
      inline(cell, c);
      tr.append(cell);
    });
    const wrap = elIn(doc, 'div', 'ch-table'), table = elIn(doc, 'table');
    if (head) {
      const thead = elIn(doc, 'thead'), tr = elIn(doc, 'tr');
      fill(tr, cells(rows[0]), 'th');
      thead.append(tr);
      table.append(thead);
    }
    const tbody = elIn(doc, 'tbody');
    for (const r of body) {
      const tr = elIn(doc, 'tr');
      fill(tr, r, 'td');
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.append(table);
    return wrap;
  }

  // Something to put after each web link (the app window's "open in the Browser panel" button), or nothing.
  let linkExtra = null;
  const setLinkExtra = (f) => { linkExtra = typeof f === 'function' ? f : null; };

  function inline(el, text) {
    const doc = el.ownerDocument;
    text = String(text);
    let last = 0;
    for (const m of text.matchAll(MD_INLINE)) {
      if (m.index > last) el.append(doc.createTextNode(text.slice(last, m.index)));
      last = m.index + m[0].length;
      let node, web = '';
      if (m[1] !== undefined) node = elIn(doc, 'code', '', m[1]);
      else if (m[2] !== undefined) {
        const url = m[3];
        if (/^https?:\/\//i.test(url)) {
          node = elIn(doc, 'a');
          node.href = web = url; node.target = '_blank'; node.rel = 'noopener noreferrer';
        } else node = elIn(doc, 'span', 'ch-ref');
        node.title = url;
        inline(node, m[2]);
      } else if (m[4] !== undefined) {
        const url = bareUrl(m[4]), angled = m[0].startsWith('<') && m[0].endsWith('>') && url === m[4];
        if (m[0].startsWith('<') && !angled) el.append(doc.createTextNode('<')); // a < that wasn't a bracket pair
        node = elIn(doc, 'a', '', url);
        node.href = web = url; node.target = '_blank'; node.rel = 'noopener noreferrer'; node.title = url;
        // what was trimmed off its end goes back as text
        last = m.index + (angled ? m[0].length : (m[0].startsWith('<') ? 1 : 0) + url.length);
      } else if (m[5] !== undefined) { node = elIn(doc, 'b'); inline(node, m[5]); }
      else { node = elIn(doc, 'i'); inline(node, m[6]); }
      el.append(node);
      const extra = web && linkExtra ? linkExtra(doc, web) : null;
      if (extra) el.append(extra);
    }
    if (last < text.length) el.append(doc.createTextNode(text.slice(last)));
  }

  // --- diffs ---------------------------------------------------------------------------
  // An edit as a unified diff: the changed lines with a few unchanged ones around them, the words that
  // changed marked. The line diff (Myers, with a patience fallback for very different texts) is MRAkdown's
  // (web/diff.js), by the same author and under the same licence; the hunks, word spans and the renderer
  // are made for the chat panel, which is narrow, and build elements rather than HTML.

  const DIFF_CONTEXT = 3;            // unchanged lines kept around each change
  const MAX_EDITS = 2000;            // past this many differences the exact search gives way to patience
  const MAX_WORD_DIFF_LENGTH = 5000; // longer line pairs aren't compared word by word
  const DIFF_SHOW_MAX = 1500;        // lines drawn before the rest is left out

  /**
   * Shortest edit script between two sequences of numbers (Myers' algorithm): a list of
   * ['=', i, j] (a[i] equals b[j]), ['-', i] (a[i] removed) and ['+', j] (b[j] added), in order.
   */
  function diff(a, b) {
    // Common start and end take no work.
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

    const ops = [];
    for (let i = 0; i < start; i++) ops.push(['=', i, i]);
    const midA = a.slice(start, endA);
    const midB = b.slice(start, endB);
    const middle = myers(midA, midB) ?? patience(midA, midB);
    if (middle) {
      for (const [op, i, j] of middle) ops.push(op === '=' ? ['=', start + i, start + j] : [op, start + i]);
    } else {
      // Too different to match up: everything in between is a change.
      for (let i = start; i < endA; i++) ops.push(['-', i]);
      for (let j = start; j < endB; j++) ops.push(['+', j]);
    }
    for (let k = 0; endA + k < a.length; k++) ops.push(['=', endA + k, endB + k]);
    return ops;
  }

  /** Myers' greedy algorithm with a backtrace; null when there are more than MAX_EDITS differences. */
  function myers(a, b) {
    const n = a.length;
    const m = b.length;
    if (n === 0) return Array.from({ length: m }, (_, j) => ['+', j]);
    if (m === 0) return Array.from({ length: n }, (_, i) => ['-', i]);
    const max = Math.min(n + m, MAX_EDITS);
    const offset = max + 1;
    // v[offset + k]: the furthest x reached on diagonal k (x - y = k); -1 where none has been yet.
    const v = new Int32Array(2 * max + 3).fill(-1);
    v[offset + 1] = 0;
    // trace[d]: v for diagonals -d-1..d+1 before step d, for the backtrace.
    const trace = [];
    for (let d = 0; d <= max; d++) {
      trace.push(v.slice(offset - d - 1, offset + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x = step(v[offset + k + 1], v[offset + k - 1], k, n, m);
        if (x < 0) {
          v[offset + k] = -1;
          continue;
        }
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) { x++; y++; }
        v[offset + k] = x;
        if (x === n && y === m) return backtrack(trace, n, m);
      }
    }
    return null;
  }

  /**
   * Where diagonal k starts in the next step: from diagonal k + 1 by adding a line of b (x stays), or from k - 1 by
   * removing a line of a (x + 1), whichever gets further while staying inside both texts; -1 if neither can.
   */
  function step(fromAbove, fromLeft, k, n, m) {
    const canAdd = fromAbove >= 0 && fromAbove - (k + 1) + 1 <= m;
    const canRemove = fromLeft >= 0 && fromLeft + 1 <= n;
    if (canAdd && (!canRemove || fromAbove > fromLeft)) return fromAbove;
    return canRemove ? fromLeft + 1 : -1;
  }

  function backtrack(trace, n, m) {
    const ops = [];
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d >= 0; d--) {
      const v = trace[d];
      const at = (k) => v[k + d + 1];
      const k = x - y;
      // The same choice as the forward pass made for this diagonal.
      const start = step(at(k + 1), at(k - 1), k, n, m);
      const added = d > 0 && start === at(k + 1) && !(at(k - 1) >= 0 && at(k - 1) + 1 === start && at(k - 1) >= at(k + 1));
      const prevK = d === 0 ? 0 : added ? k + 1 : k - 1;
      const prevX = d === 0 ? 0 : at(prevK);
      const prevY = prevX - prevK;
      // The diagonal run (equal lines) back to where this step started.
      const startX = d === 0 ? 0 : added ? prevX : prevX + 1;
      while (x > startX) ops.push(['=', --x, --y]);
      if (d > 0) {
        if (added) ops.push(['+', --y]);
        else ops.push(['-', --x]);
        x = prevX;
        y = prevY;
      }
    }
    return ops.reverse();
  }

  /**
   * For texts too different for the exact search: lines that occur exactly once in each text and in the same order
   * (the longest such run) are matched first, and the stretches between them are compared on their own, like git's
   * "patience" diff. null if the texts have no such lines in common.
   */
  function patience(a, b) {
    const countA = new Map();
    const countB = new Map();
    for (const x of a) countA.set(x, (countA.get(x) ?? 0) + 1);
    b.forEach((x, j) => countB.set(x, countB.has(x) ? -1 : j)); // index of a line unique in b, or -1
    // Lines unique in both, in a's order, with their index in b.
    const pairs = [];
    a.forEach((x, i) => { if (countA.get(x) === 1 && countB.get(x) >= 0) pairs.push([i, countB.get(x)]); });
    if (!pairs.length) return null;

    // Longest run of those pairs that is in order in b too (patience sorting).
    const tails = [];      // tails[len]: index in pairs of the smallest b index ending a run of length len + 1
    const previous = [];   // previous[p]: the pair before p in its run
    pairs.forEach(([, j], p) => {
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pairs[tails[mid]][1] < j) lo = mid + 1; else hi = mid;
      }
      previous[p] = lo > 0 ? tails[lo - 1] : -1;
      tails[lo] = p;
    });
    const anchors = [];
    for (let p = tails[tails.length - 1]; p >= 0; p = previous[p]) anchors.push(pairs[p]);
    anchors.reverse();

    const ops = [];
    let i0 = 0;
    let j0 = 0;
    for (const [i, j] of [...anchors, [a.length, b.length]]) {
      for (const [op, x, y] of diff(a.slice(i0, i), b.slice(j0, j))) {
        ops.push(op === '=' ? ['=', i0 + x, j0 + y] : op === '-' ? ['-', i0 + x] : ['+', j0 + x]);
      }
      if (i < a.length) ops.push(['=', i, j]);
      i0 = i + 1;
      j0 = j + 1;
    }
    return ops;
  }

  /** Maps strings to numbers (equal strings, equal numbers), so the diff compares numbers. */
  function numbering() {
    const ids = new Map();
    return (s) => {
      let id = ids.get(s);
      if (id === undefined) ids.set(s, id = ids.size);
      return id;
    };
  }

  // A text as lines: Windows line ends count as plain ones, and a final line end makes no extra line.
  function linesOf(text) {
    if (text === '') return [];
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /**
   * The hunks between two texts, like a unified diff's: [{ oldStart, newStart, lines }], each line ' ', '-'
   * or '+' and then the text, with DIFF_CONTEXT unchanged lines around each change. oldStart and newStart
   * count from the given line numbers (1 for whole files); null when the edit's place in its file is unknown.
   */
  function hunksOf(before, after, oldStart = 1, newStart = oldStart) {
    const a = linesOf(before), b = linesOf(after);
    const id = numbering();
    const ops = diff(a.map(id), b.map(id));
    const near = new Uint8Array(ops.length);
    ops.forEach((op, k) => {
      if (op[0] === '=') return;
      for (let j = Math.max(0, k - DIFF_CONTEXT); j <= Math.min(ops.length - 1, k + DIFF_CONTEXT); j++) near[j] = 1;
    });
    const hunks = [];
    let cur = null, oi = 0, ni = 0;
    ops.forEach((op, k) => {
      if (!near[k]) { cur = null; oi++; ni++; return; } // an unchanged line far from any change
      if (!cur) {
        cur = { oldStart: oldStart == null ? null : oldStart + oi, newStart: newStart == null ? null : newStart + ni, lines: [] };
        hunks.push(cur);
      }
      if (op[0] === '=') { cur.lines.push(' ' + a[oi]); oi++; ni++; }
      else if (op[0] === '-') { cur.lines.push('-' + a[oi]); oi++; }
      else { cur.lines.push('+' + b[ni]); ni++; }
    });
    return hunks;
  }

  // Lines added and removed, for "+12 −3".
  function patchStats(hunks) {
    let added = 0, removed = 0;
    for (const h of hunks) for (const l of h.lines) { if (l[0] === '+') added++; else if (l[0] === '-') removed++; }
    return { added, removed };
  }

  /**
   * A changed line pair, word by word: [before, after], each a list of { text, changed } (neighbours of the
   * same kind joined). Lines too long to compare come back whole and unmarked.
   */
  function wordSpans(before, after) {
    if (before.length + after.length > MAX_WORD_DIFF_LENGTH) return [[{ text: before, changed: false }], [{ text: after, changed: false }]];
    const split = (s) => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
    const a = split(before), b = split(after);
    const id = numbering();
    const left = [], right = [];
    const add = (list, text, changed) => {
      const last = list[list.length - 1];
      if (last && last.changed === changed) last.text += text; else list.push({ text, changed });
    };
    for (const [op, i, j] of diff(a.map(id), b.map(id))) {
      if (op === '=') { add(left, a[i], false); add(right, b[j], false); }
      else if (op === '-') add(left, a[i], true);
      else add(right, b[i], true);
    }
    return [left, right];
  }

  /**
   * Draws hunks into el (in el's document) as a unified diff: a row per line with its number in the new
   * file (in the old one for a removed line), a mark between hunks, and the changed words of a replaced line
   * highlighted. At most DIFF_SHOW_MAX lines; the rest is said, not drawn.
   */
  function renderPatch(el, hunks) {
    const doc = el.ownerDocument, make = (tag, cls, t) => elIn(doc, tag, cls, t);
    const box = make('div', 'ch-diff');
    let shown = 0, total = 0;
    for (const h of hunks) total += h.lines.length;
    hunks.forEach((h, hi) => {
      if (shown >= DIFF_SHOW_MAX) return;
      if (hi > 0 || (h.oldStart != null && h.oldStart > 1)) {
        box.append(make('div', 'ch-dhunk', h.newStart != null ? `⋯ line ${h.newStart}` : '⋯'));
      }
      let o = h.oldStart, n = h.newStart;
      const lines = h.lines;
      for (let i = 0; i < lines.length && shown < DIFF_SHOW_MAX;) {
        // a run of removed lines, then the added lines that replace them: compared word by word, in pairs
        if (lines[i][0] === '-') {
          let r = i;
          while (r < lines.length && lines[r][0] === '-') r++;
          let e = r;
          while (e < lines.length && lines[e][0] === '+') e++;
          const removed = lines.slice(i, r).map((l) => l.slice(1)), added = lines.slice(r, e).map((l) => l.slice(1));
          const spans = removed.map((t, k) => (k < added.length ? wordSpans(t, added[k]) : null));
          removed.forEach((t, k) => { if (shown++ < DIFF_SHOW_MAX) box.append(row('-', o, spans[k] ? spans[k][0] : t)); if (o != null) o++; });
          added.forEach((t, k) => { if (shown++ < DIFF_SHOW_MAX) box.append(row('+', n, spans[k] ? spans[k][1] : t)); if (n != null) n++; });
          i = e;
          continue;
        }
        const kind = lines[i][0] === '+' ? '+' : ' ';
        box.append(row(kind, n, lines[i].slice(1)));
        shown++;
        if (n != null) n++;
        if (kind === ' ' && o != null) o++;
        i++;
      }
    });
    if (total > shown) box.append(make('div', 'ch-dhunk', `⋯ ${total - shown} more lines not shown`));
    el.append(box);
    return box;

    function row(kind, num, text) {
      const r = make('div', 'ch-dl');
      r.dataset.k = kind === ' ' ? 'same' : kind === '-' ? 'del' : 'ins';
      r.append(make('span', 'ch-dn', num == null ? '' : String(num)), make('span', 'ch-ds', kind === ' ' ? '' : kind === '-' ? '−' : '+'));
      const code = make('span', 'ch-dc');
      if (typeof text === 'string') code.append(doc.createTextNode(text || ' '));
      else for (const s of text) code.append(s.changed ? make('span', 'ch-dw', s.text) : doc.createTextNode(s.text));
      r.append(code);
      return r;
    }
  }

  return {
    fmtAge, fmtTokens, fmtBig, fmtCost, plural, levelOf,
    resetIn, nextWeekday, untilParts, weekdayTime, hotkeyOf, parseHM, fmtHM,
    stepOf, stateOf, sinceOf, waitingQueue, pickNext,
    MODEL_CHOICES, modelLabel, modelAlias, suggestionText, retryText, commandMatches, mentionAt,
    CHAT_GAP_MS, chatUnits, renderMarkdown, setLinkExtra,
    diffLines: (a, b) => { const id = numbering(); return diff(a.map(id), b.map(id)); },
    linesOf, hunksOf, patchStats, wordSpans, renderPatch, DIFF_SHOW_MAX,
  };
});
