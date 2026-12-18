'use strict';
// Smoke tests for the page: it is opened in a real browser (Chrome or Edge, headless, already on the machine)
// against a real server on a throwaway data folder, and driven through the browser's DevTools protocol with
// Node's own WebSocket, so no browser library is installed for it. Where there is no such browser, or no
// WebSocket in this Node (before 22), they are skipped, saying why. They check that the page's parts start
// and work together without errors (the dock and its views, the menus, the settings dialog, chat tabs, the
// full page and a chat panel's page); what the server reads is covered by server.test.js.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// before the data folders below are pointed at the throwaway one (LOCALAPPDATA is one of them)
function findBrowser() {
  if (process.env.DWARFWATCH_BROWSER) return fs.existsSync(process.env.DWARFWATCH_BROWSER) ? process.env.DWARFWATCH_BROWSER : null;
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = process.platform === 'win32' ? [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((f) => f && fs.existsSync(f)) || null;
}
const BROWSER = findBrowser();
const skip = typeof WebSocket !== 'function' ? 'no WebSocket in this Node (22 or later has one)'
  : !BROWSER ? 'no Chrome or Edge found (set DWARFWATCH_BROWSER to one)' : false;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwarfwatch-smoke-'));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.DWARFWATCH_ROSTER = path.join(tmp, 'data', 'roster.json');
process.env.DWARFWATCH_CALIBRATION = path.join(tmp, 'data', 'usage-calibration.json');
process.env.LOCALAPPDATA = path.join(tmp, 'appdata');
const dw = require('../server.js');

// --- a small DevTools protocol client ---------------------------------------------------
function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let next = 0;
    const waiting = new Map(), listeners = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && waiting.has(m.id)) {
        const { ok, fail } = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) fail(new Error(m.error.message)); else ok(m.result);
      } else for (const fn of listeners) fn(m);
    };
    ws.onerror = () => reject(new Error('could not reach the browser'));
    ws.onopen = () => resolve({
      send(method, params = {}, sessionId) {
        const id = ++next;
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        return new Promise((ok, fail) => waiting.set(id, { ok, fail }));
      },
      on(fn) { listeners.push(fn); },
      close() { ws.close(); },
    });
  });
}

let server, port, browser, cdp, session, profile;
const errors = []; // uncaught errors and console.error calls in the page

before(async () => {
  if (skip) return;
  server = dw.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dwarfwatch-browser-'));
  browser = spawn(BROWSER, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--window-size=1400,900', ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []), // (CI runners' Chrome)
    'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('the browser did not start: ' + text.slice(-400))), 20000);
    browser.stderr.on('data', (d) => {
      text += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(text);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  cdp = await connect(wsUrl);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: session } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
  cdp.on((m) => {
    if (m.sessionId !== session) return;
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  });
  await cdp.send('Runtime.enable', {}, session);
  await cdp.send('Page.enable', {}, session);
});

after(async () => {
  if (cdp) cdp.close();
  // the browser's profile can go once it has exited and let go of its files
  if (browser && browser.exitCode === null) await new Promise((r) => { browser.once('exit', r); browser.kill(); setTimeout(r, 5000); });
  if (server) await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
  if (profile) { try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* still held: left to the temp folder */ } }
});

// Runs code in the page (an async function body) and gives back what it returns.
async function page(body) {
  const r = await cdp.send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, session);
  if (r.exceptionDetails) throw new Error('in the page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
async function waitFor(expr, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await page(`return !!(${expr});`).catch(() => false)) return;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}
// a fresh page: nothing remembered from a test before
async function open(pathAndQuery, ready, what) {
  await cdp.send('Page.navigate', { url: `http://localhost:${port}/` }, session);
  await waitFor('document.readyState === "complete"', 'the page');
  await page('localStorage.clear();');
  errors.length = 0;
  await cdp.send('Page.navigate', { url: `http://localhost:${port}${pathAndQuery}` }, session);
  await waitFor('document.readyState === "complete"', 'the page');
  await waitFor(ready, what);
}
const noErrors = () => assert.deepEqual(errors, [], 'errors in the page');
const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const opts = { skip, timeout: 60000 };

test('overlay: the dock starts with the mine, without errors', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page('return { panels: dock.panels.map((p) => p.id), title: dock.getPanel("mine").title, body: document.body.className };');
  assert.deepEqual(r.panels, ['mine']);
  assert.equal(r.title, 'Mine');
  assert.match(r.body, /docking/);
  noErrors();
});

test('overlay: every view in the Layout menu opens a panel with its name, and closes again', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const views = { Sessions: 'list', Ledger: 'ledger', Crew: 'crew', Folder: 'folder', Usage: 'usage', Diff: 'file' };
  const items = await page('document.querySelector(".ov-layout").click(); const t = [...document.querySelectorAll(".dock-item")].map((b) => b.textContent.replace("✓", "")); closeDockMenu(); return t;');
  for (const name of ['Mine', 'Chat', ...Object.keys(views), 'Mine alone', 'Sessions alone', 'Sessions beside the mine']) assert.ok(items.includes(name), `the menu has ${name}`);
  for (const [name, id] of Object.entries(views)) {
    const pick = `document.querySelector(".ov-layout").click(); [...document.querySelectorAll(".dock-item")].find((b) => b.textContent.endsWith(${JSON.stringify(name)})).click();`;
    await page(pick);
    await waitFor(`dock.getPanel(${JSON.stringify(id)})`, `the ${name} panel`);
    assert.equal(await page(`return dock.getPanel(${JSON.stringify(id)}).title;`), name);
    await page(pick);
    await waitFor(`!dock.getPanel(${JSON.stringify(id)})`, `the ${name} panel to close`);
  }
  noErrors();
});

test('overlay: widths kept through a narrow window, one ✕ on a stacked view, and a list that never scrolls sideways', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    applyPreset('split');
    const host = document.querySelector('.dock'), wait = (ms) => new Promise((d) => setTimeout(d, ms));
    const widths = () => dock.groups.map((g) => g.panels.map((p) => p.id).join('+') + ':' + Math.round(g.api.width));
    host.style.width = '1200px'; await wait(200);
    // three side by side, so that once squeezed the widest is no longer the mine (it then took all the room back)
    openLedger(); await wait(300);
    dock.getPanel('ledger').api.moveTo({ group: dock.getPanel('mine').group, position: 'right' }); await wait(300);
    dock.getPanel('list').group.api.setSize({ width: 300 }); // (drags: what you want from now on)
    dock.getPanel('ledger').group.api.setSize({ width: 360 }); await wait(600);
    const before = widths();
    host.style.width = '420px'; await wait(200);
    const squeezed = widths();
    host.style.width = '1200px'; await wait(200);
    const after = widths();
    host.style.width = '';
    closeLedger(true); applyPreset('split'); await wait(300);
    // the Ledger stacked with the mine has its tab's ✕ only; on its own, its tab bar hides, so its own ✕ shows
    openLedger(); await wait(300);
    const x = () => getComputedStyle(ledgerPanel.querySelector('.tv-close')).display;
    const stacked = { with: dock.getPanel('ledger').group.panels.length, x: x() };
    for (const p of dock.getPanel('ledger').group.panels.filter((p) => p.id !== 'ledger')) p.api.close();
    await wait(300);
    const alone = { with: dock.getPanel('ledger').group.panels.length, x: x() };
    closeLedger(true);
    applyPreset('split'); await wait(300);
    return { before, squeezed, after, stacked, alone, sideways: miniList.scrollWidth - miniList.clientWidth };`);
  assert.equal(r.before.length, 3);
  assert.notDeepEqual(r.squeezed, r.before, 'the narrow window squeezed them');
  assert.deepEqual(r.after, r.before, 'back to the widths you left them at');
  assert.deepEqual(r.stacked, { with: 2, x: 'none' });
  assert.deepEqual(r.alone, { with: 1, x: 'block' });
  assert.equal(r.sideways, 0);
  noErrors();
});

test('overlay: ready-made layouts, and a lone panel\'s tab bar that shows at its top edge', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const ids = async () => (await page('return dock.panels.map((p) => p.id).sort();'));
  await page('applyPreset("split");');
  assert.deepEqual(await ids(), ['list', 'mine']);
  await page('applyPreset("list");');
  assert.deepEqual(await ids(), ['list']);
  await page('applyPreset("split");');
  const tab = await page(`
    const g = dock.getPanel('list').group, bar = g.element.querySelector(':scope > .dv-tabs-and-actions-container');
    const r = g.element.getBoundingClientRect(), op = () => getComputedStyle(bar).opacity;
    await new Promise((d) => setTimeout(d, 250)); // its fade out, the layout just made
    const atRest = op();
    revealTabBar(r.left + 40, r.top + 2);
    await new Promise((d) => setTimeout(d, 100));
    const passing = op(); // not yet: passing through the edge does not bring it
    await new Promise((d) => setTimeout(d, 450));
    const atEdge = op();
    revealTabBar(r.left + 40, r.top + 150);
    return { solo: g.element.classList.contains('dw-solo'), atRest, passing, atEdge };`);
  assert.equal(tab.solo, true);
  assert.equal(tab.atRest, '0');
  assert.equal(tab.passing, '0');
  assert.equal(tab.atEdge, '1');
  noErrors();
});

test('overlay: settings opens as a dialog, and Esc or a click beside it closes it', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    document.querySelector('.ov-settings').click();
    const dlg = document.querySelector('.st-dialog'), shown = !dlg.hidden;
    const sections = [...dlg.querySelectorAll('.st-sec h3')].map((h) => h.firstChild.textContent.trim());
    const chatSec = [...dlg.querySelectorAll('.st-sec')].find((s) => s.querySelector('h3').textContent.trim() === 'Chat');
    const chatParts = chatSec ? { size: !!chatSec.querySelector('select'), dock: !!chatSec.querySelector('input[type=checkbox]') } : null;
    dlg.querySelector('.tavern.settings').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const afterEsc = dlg.hidden;
    openSettings();
    dlg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    return { shown, sections, chatParts, afterEsc, afterBeside: dlg.hidden };`);
  assert.equal(r.shown, true);
  assert.ok(r.sections.includes('Alerts') && r.sections.includes('About'));
  assert.deepEqual(r.chatParts, { size: true, dock: false }, 'the chat section has the text size, but not docking: in the dock the chat is a panel');
  assert.equal(r.afterEsc, true);
  assert.equal(r.afterBeside, true);
  noErrors();
});

test('overlay: chat tabs: two conversations, reordered, closed', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    openChat('${ID(1)}', false, { name: 'First', cwd: '' });
    openChat('${ID(2)}', false, { name: 'Second', cwd: '' });
    await new Promise((d) => setTimeout(d, 300));
    const names = () => [...document.querySelectorAll('.ch-tab .ch-tab-name')].map((e) => e.textContent);
    const two = { panel: !!dock.getPanel('chat'), names: names(), shown: chat.id === '${ID(2)}' };
    moveChatTab('${ID(1)}', 2);
    paintChatTabs();
    const moved = names();
    closeChatTab('${ID(2)}');
    return { two, moved, afterClose: { strip: document.querySelector('.ch-tabs').hidden, shown: chat.id === '${ID(1)}' } };`);
  assert.deepEqual(r.two, { panel: true, names: ['First', 'Second'], shown: true });
  assert.deepEqual(r.moved, ['Second', 'First']);
  assert.deepEqual(r.afterClose, { strip: true, shown: true }, 'one tab left: no strip, and its conversation shows');
});

test('overlay: the chat header: Changes, the Session menu, and the context and failed MCP servers as links', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    openChat('${ID(7)}', false, { name: 'Seventh', cwd: '' });
    await new Promise((d) => setTimeout(d, 200));
    sessionsById.set('${ID(7)}', { id: '${ID(7)}', name: 'Seventh', driven: true, tokens: { context: 123456, output: 0 } });
    chat.control = { driven: true, busy: false, mcpFailed: 2 };
    chat.version = 3;
    paintChatHead();
    const head = document.querySelector('.chat .tv-head');
    const shown = [...head.querySelectorAll(':scope > button')].filter((b) => !b.hidden).map((b) => b.textContent);
    const chips = [...head.querySelectorAll('.ch-chip')].filter((b) => !b.hidden).map((b) => b.textContent);
    head.querySelector('.ch-menu').click();
    const menu = document.querySelector('.ch-smenu');
    const items = [...menu.querySelectorAll('.dock-item')].map((b) => b.children[1].textContent);
    const focused = document.activeElement === menu.querySelector('.dock-item');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const closed = !document.querySelector('.ch-smenu') && !document.querySelector('.chat').hidden;
    chat.control = { driven: true, ended: true };
    paintChatHead();
    const ended = [...head.querySelectorAll('.ch-changes, .ch-chip')].every((b) => b.hidden);
    return { shown, chips, items, focused, closed, ended };`);
  assert.deepEqual(r.shown, ['Changes', 'Session ▾', '▣', '✕'], '⧉ is in the Session menu, so the header fits one row');
  assert.deepEqual(r.chips, ['123k context', '⚠ 2 MCP failed']);
  assert.deepEqual(r.items, ['Context', 'MCP servers', 'Rules', 'Open in its own panel', 'Fork', 'End session']);
  assert.equal(r.focused, true, 'the menu opens with its first item focused');
  assert.equal(r.closed, true, 'Esc closes the menu, not the chat');
  assert.equal(r.ended, true, 'an ended session has no Changes and no context or MCP links');
  noErrors();
});

test('overlay: the bar stays in sight: chat tabs behind another panel, and a page scrolled anyway', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    openChat('${ID(5)}', false, { name: 'Fifth', cwd: '' });
    openChat('${ID(6)}', false, { name: 'Sixth', cwd: '' });
    await new Promise((d) => setTimeout(d, 200));
    dock.getPanel('chat').api.moveTo({ group: dock.getPanel('mine').group, position: 'center' }); // the chat behind the mine's tab
    dock.getPanel('mine').api.setActive();
    for (let i = 0; i < 5; i++) { paintChatTabs(); await new Promise((d) => setTimeout(d, 50)); }
    const afterTabs = { y: window.scrollY, barTop: Math.round(document.querySelector('.ov-bar').getBoundingClientRect().top) };
    window.scrollTo(0, 60);
    document.body.scrollTop = 60;
    await new Promise((d) => setTimeout(d, 100));
    return { afterTabs, afterScroll: { y: window.scrollY, body: document.body.scrollTop, barTop: Math.round(document.querySelector('.ov-bar').getBoundingClientRect().top) } };`);
  assert.deepEqual(r.afterTabs, { y: 0, barTop: 0 });
  assert.deepEqual(r.afterScroll, { y: 0, body: 0, barTop: 0 });
});

test('overlay: a conversation moves to a Chat panel of its own', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  await page(`openChat('${ID(3)}', false, { name: 'Third', cwd: '' }); await new Promise((d) => setTimeout(d, 200)); splitChat();`);
  await waitFor(`dock.getPanel('chat:${ID(3)}')`, 'the chat panel');
  await waitFor(`[...chatFloats.values()][0].frame.contentDocument?.body.classList.contains('chatonly')`, 'the chat panel\'s page');
  const r = await page(`return { title: dock.getPanel('chat:${ID(3)}').title, inMain: chatTabs.some((t) => t.id === '${ID(3)}') };`);
  assert.deepEqual(r, { title: 'Third', inMain: false });
});

test('overlay: a Terminal panel, which in a browser tab says it needs the app', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  await page('openTerminal("C:/work/demo");');
  await waitFor('dock.panels.some((p) => p.id.startsWith("term:"))', 'the terminal panel');
  const r = await page(`const p = dock.panels.find((x) => x.id.startsWith('term:'));
    return { title: p.title, xterm: typeof Terminal === 'function' && typeof FitAddon === 'object', note: document.querySelector('.term-box .ed-note')?.textContent || '' };`);
  assert.equal(r.title, 'Terminal: demo');
  assert.equal(r.xterm, true, 'xterm.js and its fit add-on load');
  assert.match(r.note, /needs? the app|Dwarfwatch app/);
  noErrors();
});

// The overlay app's bridge (chrome.webview), faked before the page's scripts run: what the page posts is kept
// in window.sent, and window.fromApp(msg) delivers a message as the app would.
const FAKE_APP = `window.chrome = window.chrome || {};
  window.sent = [];
  const fakeListeners = [];
  window.chrome.webview = { postMessage: (m) => window.sent.push(m), addEventListener: (t, fn) => fakeListeners.push(fn), removeEventListener() {} };
  window.fromApp = (data) => fakeListeners.forEach((fn) => fn({ data }));`;
async function openInApp(pathAndQuery, ready, what) {
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_APP }, session);
  try { await open(pathAndQuery, ready, what); } finally { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, session); }
}

test('app overlay: only the mine, and a session opens where it runs', opts, async () => {
  await openInApp('/?overlay=1', 'document.querySelector(".ov-bar")', 'the overlay');
  const r = await page(`
    const bar = [...document.querySelectorAll('.ov-bar button')].map((b) => b.getAttribute('aria-label') || b.title);
    const toWindow = () => sent.filter((m) => m.type === 'to-window').map((m) => m.msg);
    sent.length = 0;
    document.querySelector('.ov-new').click();
    openCrew();
    openChat('${ID(7)}'); // one Dwarfwatch can only show: its chat in the window
    const opened = [];
    openInClaude = (id) => opened.push(id); // (instead of asking the server to open it)
    sessionsById.set('${ID(8)}', { id: '${ID(8)}', openable: true }); // a desktop-app session: in Claude
    openChat('${ID(8)}');
    sessionsById.set('${ID(9)}', { id: '${ID(9)}', driven: true }); // one Dwarfwatch runs: in the window
    openChat('${ID(9)}');
    document.querySelector('.ov-bar button[aria-label^="Open the Dwarfwatch window"]').click();
    return { mineOnly, dockMode, dock: !!document.querySelector('.dock'), mine: getComputedStyle(document.querySelector('#mine')).display !== 'none',
      chat: !document.querySelector('.tavern.chat').hidden, bar, toWindow: toWindow(), opened, last: sent[sent.length - 1] };`);
  assert.equal(r.mineOnly, true);
  assert.equal(r.dockMode, false);
  assert.equal(r.dock, false, 'no dock in the overlay');
  assert.equal(r.mine, true);
  assert.equal(r.chat, false, 'no chat in the overlay');
  assert.ok(!r.bar.some((t) => /^Layout/.test(t)), 'no Layout button');
  assert.ok(r.bar.some((t) => /^Open the Dwarfwatch window/.test(t)));
  assert.deepEqual(r.toWindow, [
    { type: 'new-session' }, { type: 'crew' },
    { type: 'open-chat', id: ID(7), focusAsk: false }, { type: 'open-chat', id: ID(9), focusAsk: false },
  ]);
  assert.deepEqual(r.opened, [ID(8)]);
  assert.deepEqual(r.last, { type: 'show-window' });
  noErrors();
});

test('app window: the dock, and what the overlay sends it', opts, async () => {
  await openInApp('/?overlay=1&window=1', 'dock && dock.panels.length', 'the window');
  const r = await page(`
    sessionsById.set('${ID(10)}', { id: '${ID(10)}', name: 'Tenth', cwd: '' });
    fromApp({ type: 'open-chat', id: '${ID(10)}', focusAsk: true });
    const opened = { panel: !!dock.getPanel('chat'), id: chat.id, focusAsk: chat.focusAsk };
    fromApp({ type: 'new-session' });
    const fresh = document.querySelector('.tavern.chat h2').textContent;
    sent.length = 0;
    document.querySelector('.ov-bar button[aria-label^="Show the overlay"]').click();
    return { mineOnly, dockMode, opened, fresh, sent: sent.slice() };`);
  assert.equal(r.mineOnly, false);
  assert.equal(r.dockMode, true);
  assert.deepEqual(r.opened, { panel: true, id: ID(10), focusAsk: ID(10) });
  assert.equal(r.fresh, 'New session');
  assert.deepEqual(r.sent, [{ type: 'show-overlay' }]);
  noErrors();
});

test('app window: a layout keeps the terminals and Chat panels of their own, with the same shell', opts, async () => {
  await openInApp('/?overlay=1&window=1', 'dock && dock.panels.length', 'the window');
  const r = await page(`
    const pid = openTerminal('C:/work/demo');
    openChatPanel('${ID(11)}', { name: 'Eleventh', cwd: '' });
    await new Promise((d) => setTimeout(d, 200));
    const term = terms.get(pid).term;
    sent.length = 0;
    applyPreset('mine');
    const afterPreset = { ids: dock.panels.map((p) => p.id).sort(), same: terms.get(pid)?.term === term, floats: chatFloats.size,
      closed: sent.filter((m) => m.type === 'term-close').length };
    dock.getPanel(pid).api.close(); // closed by you: its shell ends
    return { pid, afterPreset, closedByHand: sent.some((m) => m.type === 'term-close' && m.id === pid), left: terms.has(pid) };`);
  assert.deepEqual(r.afterPreset, { ids: ['chat:' + ID(11), 'mine', r.pid].sort(), same: true, floats: 1, closed: 0 });
  assert.equal(r.closedByHand, true);
  assert.equal(r.left, false);
  noErrors();
});

test('app window: a Browser panel for a session: opened by the app, placed, steps aside for a menu, asks about a site', opts, async () => {
  await openInApp('/?overlay=1&window=1', 'dock && dock.panels.length', 'the window');
  const r = await page(`
    const wait = (ms) => new Promise((d) => setTimeout(d, ms));
    const of = (type) => sent.filter((m) => m.type === type);
    const startup = { reset: of('web-reset').length, tools: of('web-tools').map((m) => m.on) };
    sessionsById.set('${ID(20)}', { id: '${ID(20)}', name: 'Twentieth', cwd: '' });
    sent.length = 0;
    fromApp({ type: 'web-ensure', session: '${ID(20)}' }); // Claude asked for its browser
    await wait(300);
    const pid = 'web:${ID(20)}', p = dock.getPanel(pid);
    const opened = { title: p && p.title, open: of('web-open').map((m) => [m.id, m.session, m.url]), withMine: p && p.group === dock.getPanel('mine')?.group };
    const placed = of('web-place').pop();
    // the app's view is drawn over everything: a menu over the dock sends it aside, and back after
    sent.length = 0;
    toggleDockMenu(); await wait(50);
    const aside = of('web-place').pop();
    closeDockMenu(); await wait(50);
    const back = of('web-place').pop();
    // the app says where it is; Claude wants a site
    fromApp({ type: 'web-state', id: pid, url: 'http://localhost:3000/', title: 'My app', loading: false, back: true, forward: false });
    const addr = document.querySelector('.web-addr').value, backOn = !document.querySelector('.web-nav[aria-label="Back"]').disabled;
    fromApp({ type: 'web-ask', id: pid, req: 7, site: 'example.com', url: 'https://example.com/' });
    const ask = document.querySelector('.web-ask');
    const asking = { shown: !ask.hidden, text: ask.textContent, buttons: [...ask.querySelectorAll('button')].map((b) => b.textContent) };
    sent.length = 0;
    [...ask.querySelectorAll('button')].find((b) => b.textContent === 'Always for this session').click();
    const answered = of('web-answer')[0];
    // Claude wants to attach a file: asked about that one file, with no "always"
    fromApp({ type: 'web-ask', id: pid, req: 8, site: 'localhost:3000', file: 'notes.png', folder: 'C:/work', size: 2048 });
    const fileAsk = { shown: !ask.hidden, text: ask.textContent, buttons: [...ask.querySelectorAll('button')].map((b) => b.textContent) };
    sent.length = 0;
    [...ask.querySelectorAll('button')].find((b) => b.textContent === 'Attach').click();
    const attached = of('web-answer')[0];
    // typing an address
    const box = document.querySelector('.web-addr');
    box.value = 'example.org';
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const went = of('web-go')[0];
    // closed by you: its browser closes
    p.api.close();
    return { startup, opened, placed, aside, back, addr, backOn, asking, askGone: ask.hidden, answered, fileAsk, attached, went, closed: of('web-close').map((m) => m.id) };`);
  assert.deepEqual(r.startup, { reset: 1, tools: [true] });
  assert.deepEqual(r.opened, { title: 'Browser: Twentieth', open: [['web:' + ID(20), ID(20), '']], withMine: true });
  assert.equal(r.placed.show, true);
  assert.ok(r.placed.w > 100 && r.placed.h > 100, 'a real size: ' + JSON.stringify(r.placed));
  assert.equal(r.aside.show, false, 'aside while the Layout menu is open');
  assert.equal(r.back.show, true, 'back once it closes');
  assert.equal(r.addr, 'http://localhost:3000/');
  assert.equal(r.backOn, true);
  assert.deepEqual(r.asking, { shown: true, text: 'Claude wants to open example.comAllow onceAlways for this sessionNo', buttons: ['Allow once', 'Always for this session', 'No'] });
  assert.equal(r.askGone, true);
  assert.deepEqual(r.answered, { type: 'web-answer', id: 'web:' + ID(20), req: 7, answer: 'session', site: 'example.com' });
  assert.deepEqual(r.fileAsk, { shown: true, text: 'Claude wants to attach notes.png (2 KB, from C:/work) to a form on localhost:3000AttachNo', buttons: ['Attach', 'No'] });
  assert.deepEqual(r.attached, { type: 'web-answer', id: 'web:' + ID(20), req: 8, answer: 'attach', site: 'localhost:3000' });
  assert.deepEqual(r.went, { type: 'web-go', id: 'web:' + ID(20), to: 'example.org' });
  assert.deepEqual(r.closed, ['web:' + ID(20)]);
  noErrors();
});

test("app window: a web link in the chat opens in its session's Browser panel from the button after it", opts, async () => {
  await openInApp('/?overlay=1&window=1', 'dock && dock.panels.length', 'the window');
  const r = await page(`
    const wait = (ms) => new Promise((d) => setTimeout(d, ms));
    const id = '${ID(31)}';
    sessionsById.set(id, { id, name: 'Thirty-first', cwd: '', status: 'idle' });
    openChat(id, false, { name: 'Thirty-first', cwd: '' });
    await wait(200);
    const p = document.createElement('div');
    renderMarkdown(p, 'See https://example.com/a and [docs](https://example.com/b).');
    document.querySelector('.ch-scroll').append(p);
    const btns = [...p.querySelectorAll('.ch-inweb')];
    sent.length = 0;
    btns[0].click(); await wait(300);
    const panel = dock.getPanel('web:' + id);
    const opened = sent.filter((m) => m.type === 'web-open').map((m) => [m.session, m.url]);
    sent.length = 0;
    btns[1].click(); await wait(100);
    return { n: btns.length, after: btns.map((b) => b.previousSibling.tagName), title: panel && panel.title, opened,
      went: sent.filter((m) => m.type === 'web-go').map((m) => m.to), panels: dock.panels.filter((x) => x.id.startsWith('web:')).length };`);
  assert.deepEqual(r, { n: 2, after: ['A', 'A'], title: 'Browser: Thirty-first', opened: [[ID(31), 'https://example.com/a']],
    went: ['https://example.com/b'], panels: 1 });
  noErrors();
});

test('overlay: while Claude works, a line at the end of the conversation says so, with what it does and how long', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    const id = '${ID(30)}';
    const s = { id, name: 'Thirtieth', cwd: '', status: 'busy', since: Date.now() - 75000, activity: { kind: 'tool', tool: 'Bash', detail: 'npm test' } };
    sessionsById.set(id, s);
    openChat(id, false, { name: 'Thirtieth', cwd: '' });
    await new Promise((d) => setTimeout(d, 200));
    paintChatHead();
    const el = document.querySelector('.ch-working');
    const busy = { shown: !el.hidden, say: el.querySelector('.ch-wsay').textContent, step: el.querySelector('.ch-wstep').textContent, time: el.querySelector('.ch-wtime').textContent };
    s.activity = { kind: 'thinking' };
    paintChatHead();
    const thinking = { say: el.querySelector('.ch-wsay').textContent, step: el.querySelector('.ch-wstep').textContent };
    s.status = 'idle';
    paintChatHead();
    return { busy, thinking, idle: el.hidden };`);
  assert.deepEqual(r.busy, { shown: true, say: 'Claude is working', step: 'Bash: npm test', time: r.busy.time });
  assert.match(r.busy.time, /^1m/);
  assert.deepEqual(r.thinking, { say: 'Claude is thinking', step: '' });
  assert.equal(r.idle, true, 'gone once it is done');
  noErrors();
});

test('overlay: a draft stays with its session, Esc steps back, and the chat comes to the front', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    openChat('${ID(12)}', false, { name: 'Twelfth', cwd: '' });
    await new Promise((d) => setTimeout(d, 150));
    const box = document.querySelector('.ch-compose textarea'), panel = document.querySelector('.tavern.chat');
    box.value = 'for twelve';
    openChat('${ID(13)}', false, { name: 'Thirteenth', cwd: '' });
    const other = box.value;
    openChat('${ID(12)}', false, { name: 'Twelfth', cwd: '' });
    const back = box.value;
    const esc = (t) => t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    box.focus();
    esc(box); // a box with text in it: only lets go of the focus
    const afterTyped = { open: !panel.hidden, focused: document.activeElement === box };
    showSideView('rules');
    esc(document.querySelector('.ch-scroll'));
    const afterView = { open: !panel.hidden, view: sideView() };
    // stacked behind the mine, a chat that opens comes to the front
    dock.getPanel('chat').api.moveTo({ group: dock.getPanel('mine').group, position: 'center' });
    dock.getPanel('mine').api.setActive();
    openChat('${ID(13)}', false, { name: 'Thirteenth', cwd: '' });
    const front = dock.getPanel('chat').api.isVisible;
    esc(document.querySelector('.ch-scroll'));
    return { other, back, afterTyped, afterView, front, closed: panel.hidden, kept: chatDrafts.get('${ID(12)}')?.text || '' };`);
  assert.equal(r.other, '', 'another session starts with its own (empty) box');
  assert.equal(r.back, 'for twelve', 'and the draft comes back with its session');
  assert.deepEqual(r.afterTyped, { open: true, focused: false });
  assert.deepEqual(r.afterView, { open: true, view: null }, 'Esc in a side view goes back to the conversation');
  assert.equal(r.front, true);
  assert.equal(r.closed, true, 'then Esc closes the chat');
  assert.equal(r.kept, 'for twelve', 'drafts of sessions not shown are kept');
  noErrors();
});

test('overlay: the bar says when the server is gone, and End session asks first mid-turn', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    showOffline(true);
    const bar = document.querySelector('.ov-bar');
    const off = { flag: bar.dataset.offline, count: bar.querySelector('.ov-count').textContent };
    showOffline(false);
    openChat('${ID(14)}', false, { name: 'Fourteenth', cwd: '' });
    await new Promise((d) => setTimeout(d, 150));
    const onOpen = document.activeElement.className;
    sessionsById.set('${ID(14)}', { id: '${ID(14)}', name: 'Fourteenth', driven: true });
    chat.control = { driven: true, busy: true, canSend: true };
    renderControl(chat.control);
    const typing = document.activeElement === document.querySelector('.ch-compose textarea');
    paintChatHead();
    document.querySelector('.ch-menu').click();
    const end = [...document.querySelectorAll('.ch-smenu .dock-item')].find((b) => b.textContent.includes('End session'));
    end.click();
    const asked = { text: end.textContent, open: !!document.querySelector('.ch-smenu') };
    closeSessionMenu();
    return { off, back: bar.dataset.offline, asked, onOpen, typing };`);
  assert.equal(r.onOpen, 'ch-scroll', 'a chat opens with the focus in the conversation, not on ✕');
  assert.equal(r.typing, true, 'and where you can type, the box gets it');
  assert.deepEqual(r.off, { flag: 'true', count: 'No server' });
  assert.equal(r.back, 'false');
  assert.deepEqual(r.asked, { text: 'End it? Claude stops mid-turn', open: true }, 'the first click asks, the menu stays');
  noErrors();
});

test('overlay: one name per state, and a read-only session says where to reply, with a copy to type into', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    sessionsById.set('${ID(15)}', { id: '${ID(15)}', name: 'Fifteenth', cwd: '', openable: true, status: 'done' });
    openChat('${ID(15)}');
    await new Promise((d) => setTimeout(d, 150));
    chat.version = 2;
    const look = (c) => {
      chat.control = c; paintChatHead(); renderControl(c);
      const shown = (sel) => !document.querySelector(sel).hidden;
      return { state: document.querySelector('.ch-state').textContent, text: document.querySelector('.ch-foot-text').textContent,
        open: shown('.ch-footopen'), fork: shown('.ch-footfork'), cont: shown('.ch-continue') };
    };
    const elsewhere = look({ driven: false, canSend: false });
    const driven = look({ driven: true, canSend: true, busy: false });
    sessionsById.delete('${ID(15)}');
    const closed = look({ driven: false, canSend: false, closed: true });
    return { elsewhere, driven, closed };`);
  assert.deepEqual(r.elsewhere, { state: 'Finished', text: 'Read-only: this session is open in the Claude app.', open: true, fork: true, cont: false });
  assert.equal(r.driven.state, 'Finished', 'a turn done is Finished, as on its card (not "Waiting for you")');
  assert.deepEqual(r.closed, { state: 'Closed', text: 'This session is closed. Continue it here to reply.', open: false, fork: false, cont: true });
  noErrors();
});

test('overlay: the bar, Send as Stop, the New session form, Settings at a section, and Changes in the Folder panel', opts, async () => {
  await open('/?overlay=1', 'dock && dock.panels.length', 'the dock');
  const r = await page(`
    const out = {};
    // the bar: its count is a button, the meters open Usage
    out.count = document.querySelector('.ov-bar .ov-count').tagName;
    const strip = document.querySelector('.ov-usage');
    strip.click();
    out.usage = !!dock.getPanel('usage');

    // Send is Stop while Claude works and the box is empty
    sessionsById.set('${ID(16)}', { id: '${ID(16)}', name: 'Sixteenth', cwd: 'C:\\\\x', driven: true, status: 'busy' });
    openChat('${ID(16)}');
    await new Promise((d) => setTimeout(d, 150));
    clearInterval(chat.timer);
    chat.control = { driven: true, canSend: true, busy: true, pending: [], queued: [] };
    renderControl(chat.control);
    const send = document.querySelector('.ch-send'), box = document.querySelector('.ch-compose textarea');
    out.working = [send.textContent, document.querySelector('.ch-status').hidden];
    box.value = 'later'; box.dispatchEvent(new Event('input'));
    out.typed = send.textContent;
    box.value = ''; box.dispatchEvent(new Event('input'));

    // a question under a side view: pointed to above the box
    chat.control.pending = [{ id: 'q', kind: 'permission', tool: 'Bash', input: {} }];
    showSideView('rules');
    paintAskNote();
    out.askNote = !document.querySelector('.ch-asknote').hidden;
    showSideView(null);

    // the New session form: options folded, Back to where you were, Enter starts
    openNewSession('C:\\\\proj');
    out.form = { folder: document.querySelector('.ch-newform input[type=text]').value, folded: !document.querySelector('.ch-newopts').open,
      tabs: document.querySelector('.ch-tabs').hidden };
    document.querySelector('.ch-newbtns .tv-btn:not(.primary)').click();
    out.back = chat.id === '${ID(16)}';

    // Settings at a section; Esc closes it from outside it
    openSettings('usage');
    out.settings = document.activeElement.closest('.st-sec')?.dataset.k;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    out.settingsClosed = document.querySelector('.st-dialog').hidden;

    // Changes in the window: the Folder panel, following the chat
    openChanges();
    out.changes = { folder: !!dock.getPanel('folder'), side: sideView(), pick: folder.pick, session: !document.querySelector('.fv [data-mode="session"]').hidden };
    sessionsById.delete('${ID(16)}');
    return out;`);
  assert.equal(r.count, 'BUTTON');
  assert.equal(r.usage, true, 'the meters open the Usage panel');
  assert.deepEqual(r.working, ['Stop', true], 'working, with nothing typed: Stop, and no "working" line');
  assert.equal(r.typed, 'Send', 'something typed is sent to wait its turn');
  assert.equal(r.askNote, true);
  assert.deepEqual(r.form, { folder: 'C:\\proj', folded: true, tabs: true });
  assert.equal(r.back, true, 'Back goes to the conversation you came from');
  assert.equal(r.settings, 'usage');
  assert.equal(r.settingsClosed, true);
  assert.deepEqual(r.changes, { folder: true, side: null, pick: '', session: true });
  noErrors();
});

test('full page: loads without errors, with settings as a dialog', opts, async () => {
  await open('/', 'document.querySelector("#settings-btn")', 'the page');
  const r = await page(`
    await new Promise((d) => setTimeout(d, 1500)); // a poll or two
    document.querySelector('#settings-btn').click();
    const dlg = document.querySelector('.st-dialog');
    const r = { dockMode, shown: !dlg.hidden, chatSection: [...dlg.querySelectorAll('.st-sec h3')].some((h) => h.firstChild.textContent.trim() === 'Chat') };
    closeSettings();
    return r;`);
  assert.deepEqual(r, { dockMode: false, shown: true, chatSection: true });
  noErrors();
});

test('chat panel page: only the chat, for its session', opts, async () => {
  await open(`/?chatonly=${ID(4)}&name=Fourth`, 'document.body.classList.contains("chatonly")', 'the chat-only page');
  const r = await page(`return { chat: !document.querySelector('.tavern.chat').hidden, title: document.querySelector('.tavern.chat h2').textContent,
    shown: [...document.body.children].filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.className) };`);
  assert.equal(r.chat, true);
  assert.equal(r.title, 'Fourth');
  assert.deepEqual(r.shown, ['tavern chat docked']);
  noErrors();
});
