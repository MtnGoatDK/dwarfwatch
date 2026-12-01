<p align="center"><img src="assets/logo.png" alt="Dwarfwatch" width="664"></p>

A little pixel-art dwarven mine that shows what your Claude Code sessions are doing.

![Dwarfwatch demo](demo.gif)

Each running Claude Code session is a dwarf digging its own tunnel; subagents are gnomes that come down
to help. You can see at a glance which sessions are working, which have finished, and which are waiting
for you (their dwarf climbs up to the surface with a green "!").

## What it shows

- **Sessions as dwarves.** The tunnel grows with the session's tool calls. The dwarf's animation follows
  what it is doing: a lantern for reading, hammer and chisel for edits, an ore cart for shell commands, a
  spyglass for web and browser tools, a wave when it calls in subagents, a pickaxe for everything else.
- **Subagents as gnomes,** dressed by type: explorers dig, general-purpose helpers carry a lantern,
  planners carry a sack.
- **Subsessions in side shafts.** A session started by another running session (a "New task" in the
  desktop app) gets its gallery under its parent's, reached by its own ladder down from the parent's
  gallery; its ore climbs that ladder to the windlass.
- **The model by its pickaxe:** wood, copper, iron, gold or diamond, by the model's price.
- **Context** per session on its tunnel sign: how full the context window is, with a coloured bar.
- **Pull requests** on the tunnel sign, like the desktop app shows them: green while any is open,
  purple once all are merged, with the count; a merge sends up a couple of rockets.
- **Plan usage:** an estimate of your 5-hour and weekly limits (see below).
- **A crew that grows.** Dwarves are kept in a roster: free dwarves take new sessions (preferring ones
  that know the project), earn XP per tool call, level up (with fireworks), and can be renamed and
  restyled in the tavern.
- **Ore.** Mined ore fills each tunnel's cart; full carts are hauled up by the windlass onto an ore store
  that grows over time. No ore is lost to restarts or closed sessions.
- **The ledger:** click the ore store (or **⚖ Ledger** on the full page) for tokens and cost per project
  and per session, today or over the last 7 days, with a bar per day (see below).
- **Day and night** follow your working hours (set them with the ☀ button), with sunrise, sunset and a
  moon.
- **Click a dwarf or a sign** to read that session's conversation over the mine: your prompts, Claude's
  replies and a line per tool call, kept up to date while it works. Sessions you start or continue from
  **＋ New session** can be typed into, with Allow / Deny for Claude's permission questions (see
  [Typing into sessions](#typing-into-sessions)); others are read-only, and desktop-app sessions get an
  **Open in Claude** button to reply there. Each session card has a **Chat** button too. The **◨**
  button docks the chat at the side instead (remembered): the overlay window then widens to make room
  and shrinks back when you close the chat, and in the mini view a click on a session opens it there.
  Drag the docked panel's left edge to resize it (or focus it and use the arrow keys); double-click the
  edge for the default width. The width is remembered. In the overlay, resizing takes the room from the
  mine and keeps the window's size, until the mine is down to 200px; only then does the window grow.

## Download (Windows)

1. Install [Node.js](https://nodejs.org) 18 or later, if you don't have it.
2. Download `Dwarfwatch-…-win-x64.zip` from the [latest release](https://github.com/MtnGoatDK/dwarfwatch/releases/latest)
   and unzip it anywhere.
3. Run `Dwarfwatch.exe`. It opens the mine in a small always-on-top window and starts its server itself.

Use Claude Code on the same computer (the desktop app or the CLI) and your sessions appear as dwarves.
The exe includes .NET, so nothing else needs installing. It isn't code-signed, so Windows SmartScreen
may ask you to confirm the first time (More info → Run anyway). Set your working hours with the ☀
button.

## Running it from source

Requirements: [Node.js](https://nodejs.org) 18 or later, and Claude Code on the same machine.

```
node server.js
```

Then open <http://localhost:4777>. The page lists the sessions as cards under the mine; **Pop out** puts
the mine in a small always-on-top window (Chrome).

### The desktop overlay (Windows)

`overlay/` is a small borderless, always-on-top window (WinForms + WebView2) that shows just the mine.
It snaps to screen edges and corners, remembers where you put it, and starts the server itself if
nothing is running on the port.

Requirements: the .NET 10 SDK and the WebView2 runtime (part of current Windows).

```
cd overlay
dotnet publish -c Release -o app
app\Dwarfwatch.exe
```

Drag it by its top bar; hold **Alt** while dragging to place it without snapping. The **☰** button in
the bar switches to a mini view for small screens: no mine, just the sessions in a short list (needs you,
working, finished), each opening its session on a click; **⛏** brings the mine back. The overlay
remembers which you used last, and the pop-out window has the same button (`?overlay=1&mini=1` opens
straight into it). The dwarves keep digging while the mine is hidden, so no ore is missed. If another program
already uses the port, the server stops and the overlay says so; set `DWARFWATCH_PORT` to a free port.

**❐** in the bar turns the overlay into a normal window: a title bar, a taskbar button, minimize and
maximize, not always on top and no snapping of its own (Windows Snap works as usual). **❐** again turns it
back into the overlay. Each mode remembers its own position, and the app starts in the mode you used last.
As a normal window, a docked chat takes its room from the mine instead of widening the window, and its
taskbar button carries a green badge with how many sessions need your input (9+ above nine; none when
nothing waits). The window title says it too, for example "(2) Dwarfwatch".

**Win+Shift+D**, from any app, brings Dwarfwatch to the front and opens the session that has waited longest
for your input: a session Dwarfwatch runs opens in the chat with its question or Allow/Deny in view, a
Claude desktop app session opens in Claude. Press it again within 10 seconds for the next one; a note
under the bar says which one of how many it is, or that nothing needs you. Sessions that just finished
("Waiting for you") are left out. To use another key, change `"Hotkey"` in
`%LOCALAPPDATA%\Dwarfwatch\overlay.json` (for example `"Ctrl+Alt+D"`, or `""` for none); it applies from
the next start. If another app already has the key, the overlay says so. On the page in a browser, **N**
does the same within the page.

## How it works

`server.js` (no dependencies) reads Claude Code's own local files:

- `~/.claude/sessions/*.json`, the running sessions and whether each is busy or idle;
- each session's transcript (`~/.claude/projects/...jsonl`), read incrementally, for the model, tool
  calls, tokens, the last prompt and whether the last reply asked you something;
- the subagent transcripts next to it, for the gnomes;
- the Claude desktop app's own metadata for each session
  (`%LOCALAPPDATA%\Claude-Data\…\claude-code-sessions\…\local_….json`), only for which session started
  which (`spawnedFrom`) and its pull requests (`prs`). That file is not documented and has only been
  seen on Windows; without it every session is simply its own gallery off the main shaft, with no PRs.

The chat panel reads the same transcripts (`/api/chat`), only for running sessions and only while the
panel is open, keeping the latest 400 messages. A finished Edit or Write shows how many lines it added
and removed; a click on it opens the change as a diff, from the patch Claude Code keeps with the result
(`/api/chat/patch`, fetched only when you open it).

### Typing into sessions

**＋ New session** (in the page header and the overlay bar) starts Claude in a folder you pick, with a
model and a first message, or continues a session that is not running anywhere else: the latest 30, or
**All** of them, newest first or grouped **By project** (the project with the newest session first). Dwarfwatch
runs those sessions itself through the Claude Code CLI (`claude -p` in its stream-json mode), so you can
type into them from the chat panel:

- your messages go in from the box at the bottom; **Stop** interrupts a turn, **End** stops the session
  (continue it later from the same panel or from New session);
- like the bar under the Claude app's message box, three pickers above it choose the **model** (Opus,
  Sonnet, Haiku, Fable), the **effort** (low to max) and the **permission mode** (Ask, Accept edits, Auto,
  Plan, Don't ask), also when starting; they can be changed while the session runs (an effort change is
  sent as the `/effort` command, so it shows in the chat). Bypassing permissions is not offered;
- when Claude wants to run a command or edit a file you have not allowed, the question shows in the
  chat with **Allow**, **Allow, and …** (the CLI's own suggestion, such as accepting edits for the rest of
  the session) and **Deny**; the dwarf climbs up for it like for any question. An Edit or Write shows as a
  diff against the file as it is now: the lines around the change numbered as in the file, the changed
  words marked, a new file as all added lines (the line diff is the one from MRAkdown);
- when Claude asks you something with its question tool (`AskUserQuestion`), the questions show in the chat
  with their options: pick one (or several, where it says so) or type your own answer, then **Send**;
  **Skip** tells Claude you are not answering;
- they write their transcripts like any session, so they are dwarves in the mine and can be opened in
  the desktop app's history afterwards; don't open one in the app while Dwarfwatch is running it;
- they get a name: the CLI only names headless sessions after their folder ("dwarfwatch-3"), so
  Dwarfwatch names them from the first message at once, then asks Haiku for a 3 to 6 word title in a
  one-off `claude -p` call (no tools, nothing saved, a few hundred tokens). A continued session keeps the
  title the Claude app gave it. The names are kept in `session-names.json` next to the roster and also
  show in the list of sessions to continue.

Sessions open in the desktop app or a terminal belong to that process and stay read-only here; they have
**Open in Claude** instead.

The sessions Dwarfwatch runs end when it stops (closing or updating the overlay app, a crash), but they come
back: Dwarfwatch keeps a list of them (`drivers.json`, next to the roster), written as they start, change
and finish turns, and resumes each one on its next start with the model, effort and permission mode it
had. One that was in the middle of a turn says so in the chat, with a **Continue** button; it is not
continued by itself, since the turn may have been cut off halfway through a command (Claude runs that
command again when you continue, asking first as usual). Sessions you **End**, ones that stopped by
themselves, and ones you have since opened in the Claude app are not resumed.

This needs the CLI installed and logged in once (`claude auth login`, the same account as the desktop
app); Dwarfwatch never sees your credentials. The way the CLI asks for permission and hands over Claude's
questions over its pipes (`--permission-prompt-tool stdio`) is what the Agent SDK uses but is not
documented on its own, so a CLI update could change it. Starting and steering sessions runs code on your machine, so those requests are
only accepted from Dwarfwatch's own page (a custom header, our own origin and Host, and POST only).

It serves the page and a small JSON API on `127.0.0.1` only. `mine.js` is the canvas engine that draws
the mine (at most 30 times a second, 8 while only the scenery moves, so an idle overlay costs little); `index.html` is the page and the overlay's UI; `page-lib.js` holds the page's logic that needs
no page (formatting, the order of the jump, how the chat is grouped, the Markdown renderer), so the tests
can run it too.

Opening a session in the Claude desktop app uses the app's `claude://code/continue?session=...` link.
That link is not documented, so an app update could change it.

### Plan usage (an estimate)

The usage meters are worked out from the token use in your local transcripts, scaled to match numbers
you read off the Claude app once. Copy `usage-calibration.example.json` to
`%LOCALAPPDATA%\Dwarfwatch\usage-calibration.json` (`~/.local/share/Dwarfwatch/` elsewhere) and fill in
the 5-hour and weekly percentages and reset times the app shows you at a given moment, and when you read
them (`measuredAt`). Without that file the meters are hidden. Usage from other devices or claude.ai in a
browser is not included, so the estimate drifts over time; type new numbers and a new `measuredAt` into
the file now and then (the `capacity` the server adds to it is worked out again for each new reading).

The file used to go next to `server.js`; one found there is copied to the data folder on start.

### The ledger

The ledger adds up the same replies the usage meters read: every reply in this computer's transcripts
over the last 7 days, a subagent's counting for the session that started it. It shows the total, a bar per
day, the projects (by working folder) and the ten most expensive sessions; a click on a running session
opens it, one that has finished is found under **New session**. Days start at local midnight. The cost is
at Anthropic API list prices, the table the pickaxes come from: it shows how heavy the work was, not what a
Pro or Max plan bills. Replies from a model that isn't in the table count their tokens but no cost, and
claude.ai in a browser or other devices aren't in the local logs. Unlike the meters, it needs no
calibration.

### Your data

Dwarfwatch itself sends nothing anywhere; sessions you start from it talk to Anthropic through the Claude
CLI, like any Claude Code session. The overlay keeps its window position, and the server keeps the dwarf
roster, the ore, your day-and-night hours, the usage calibration and the list of sessions it runs, in `%LOCALAPPDATA%\Dwarfwatch\` (`~/.local/share/Dwarfwatch`
elsewhere). It used to be called Agent Watch; data in an old `AgentWatch` folder is copied over on first
start, and the old `AGENT_WATCH_*` settings below still work.

### Tests

```
node --test
```

The tests (`test/`) cover what the server reads from Claude Code's files: tool calls, tokens, whether a
turn asked you something, subagents, the roster, ore, schedules, the ledger, the chat and the HTTP guards.
They run on made-up transcripts in a temporary folder, never on yours. `test/page.test.js` covers
`page-lib.js`, the Markdown renderer included, against a small stand-in for the DOM. Starting and steering sessions is tested against
`tools/fake-claude.js`, a stand-in that speaks the CLI's protocol without calling any model. CI runs them on
every push, along with a build of the overlay.

### Trying out overlay changes

```
dotnet publish overlay -c Release -o overlay\app-next
```

An overlay running from `overlay\app` notices the new build a few seconds after the publish, closes, and
`scripts\refresh-overlay.ps1` copies the build over and starts it (log: `%LOCALAPPDATA%\Dwarfwatch\refresh.log`).
That restarts the server, which ends the sessions Dwarfwatch runs; the new one resumes them (see
[Typing into sessions](#typing-into-sessions)).

### Building a release

```
.\scripts\release.ps1
```

This runs the tests, publishes the overlay as a single self-contained exe, and zips it with the server
and page files into `release\Dwarfwatch-v<version>-win-x64.zip`, taking the version from `package.json`
(or `-Version 1.2.3`). Tagging and uploading to GitHub are left to you; the script prints the commands.

### Re-recording the demo

`tools/demo/` plays a scripted story (fake sessions, nothing of yours) on a virtual clock and records
every frame: `python tools/demo/serve.py`, open <http://127.0.0.1:4790/?overlay=1#rec> at about
480 × 680, wait for `tools/demo/done.txt` (around 30 seconds), then `python tools/demo/make_gif.py` to
write `demo.gif` (needs Pillow).

### Settings

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `4777` | the server's port |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | where Claude Code keeps its sessions and transcripts |
| `DWARFWATCH_ROSTER` | `%LOCALAPPDATA%\Dwarfwatch\roster.json` | the dwarf roster and ore file |
| `DWARFWATCH_CALIBRATION` | `%LOCALAPPDATA%\Dwarfwatch\usage-calibration.json` | the plan usage calibration |
| `CONTEXT_WINDOW` | `1000000` | the context window size the tunnel signs measure against |
| `DWARFWATCH_PORT` | `4777` | the port the overlay app connects to |
| `DWARFWATCH_SERVER` | found next to the app | the `server.js` the overlay app starts when none is running |
| `DWARFWATCH_CLAUDE` | `claude` | the command that runs the Claude Code CLI for sessions started from the chat (quote a path with spaces) |

## License

Dwarfwatch is free software under the [GNU General Public License v3.0](LICENSE).

The overlay uses the WebView2 SDK (BSD-3-Clause style, Microsoft), and the release exe includes the .NET runtime
(MIT).

Dwarfwatch isn't affiliated with or endorsed by Anthropic.
