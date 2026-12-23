# Using Dwarfwatch

Everything Dwarfwatch shows and lets you do, in detail. For what it is and how to install it, see the
[README](../README.md); for what goes on underneath, [How it works](how-it-works.md).

- [The mine](#the-mine)
- [The page and the pop-out](#the-page-and-the-pop-out)
- [The overlay app](#the-overlay-app)
- [Reading a session's conversation](#reading-a-sessions-conversation)
- [Typing into sessions](#typing-into-sessions)
- [The ledger](#the-ledger)
- [Plan usage (an estimate)](#plan-usage-an-estimate)
- [Settings](#settings)
- [If something is missing](#if-something-is-missing)

## The mine

- **Sessions as dwarves.** The tunnel grows with the session's tool calls. The dwarf's animation follows
  what it is doing: a lantern for reading, hammer and chisel for edits, an ore cart for shell commands, a
  spyglass for web and browser tools, a wave when it calls in subagents, a pickaxe for everything else.
  A session waiting for you has its dwarf climb up to the surface with a green "!".
- **Subagents as gnomes,** dressed by type: explorers dig, general-purpose helpers carry a lantern,
  planners carry a sack.
- **Subsessions in side shafts.** A session started by another running session (a "New task" in the
  desktop app) gets its gallery under its parent's, reached by its own ladder down from the parent's
  gallery; its ore climbs that ladder to the windlass.
- **The model by its pickaxe:** wood, copper, iron, gold or diamond, by the model's price.
- **Context** per session on its tunnel sign: how full the context window is, with a coloured bar.
- **Pull requests** on the tunnel sign, like the desktop app shows them: green while any is open,
  purple once all are merged, with the count; a merge sends up a couple of rockets.
- **Plan usage:** an estimate of your 5-hour and weekly limits (see [below](#plan-usage-an-estimate)).
- **A crew that grows.** Dwarves are kept in a roster: free dwarves take new sessions (preferring ones
  that know the project), earn XP per tool call, level up (with fireworks), and can be renamed and
  restyled in the tavern.
- **Ore.** Mined ore fills each tunnel's cart; full carts are hauled up by the windlass onto an ore store
  that grows over time. No ore is lost to restarts or closed sessions.
- **The next tunnel:** a dashed **＋ New session** sign marks where the next session's gallery would be
  dug; a click on it starts one there (like **＋** in the bar). The page makes room for it; the overlay
  shows it when it fits.
- **The ledger:** click the ore store (or **⚖ Ledger** on the full page) for tokens and cost per project
  and per session (see [below](#the-ledger)).
- **Day and night** follow your working hours (set them in ⚙ Settings), with sunrise, sunset and a
  moon.

The mine is drawn at most 30 times a second, and 8 while only the scenery moves, so an idle overlay costs
little. With Windows' "reduce motion" setting on, the decorative motion stops: dwarves move to where they
are going without walking, and clouds, smoke and swings stand still.

## The page and the pop-out

Run from source, the page is at <http://localhost:4777>. It lists the sessions as cards under the mine, in
three lanes: needs you, working, finished. Each card has a **Chat** button, and desktop-app sessions
an **Open in Claude** button. **Pop out** puts the mine in a small always-on-top window (Chrome and Edge's
Document Picture-in-Picture). On the page, **N** opens the session that has waited longest for your input,
like the overlay's hotkey (see [below](#the-overlay-app)).

## The overlay app

The app (Windows) has two windows, and either or both can be open:

- The **overlay**: a small borderless, always-on-top window with just the mine, a bar of shortcuts to your
  sessions. A click on a dwarf or a tunnel sign opens that session where it runs: a Claude desktop app
  session in Claude, anything else (a session Dwarfwatch runs, or one it can only show) at its chat in the
  Dwarfwatch window. **＋** in its bar starts a new session there, and the tavern (the crew) and the ore store
  (the ledger) open there too. Drag the overlay by its top bar; it snaps to screen edges and corners (hold
  **Alt** while dragging to place it freely). **Window** in its bar opens the Dwarfwatch window; **✕** closes
  the overlay.
- The **Dwarfwatch window**: a normal window with your panels (chats, folders, files, terminals), described
  below. The small-window button in its bar shows the overlay.

In both, the bar is a shortcut too: **2 need you** opens the session that has waited longest for you (again
for the next, like the jump hotkey and **N**), each name after it opens that session, and in the window the usage
meters under it open the **Usage** panel. The full page (the mine big, with the lanes and cards) opens from
[⚙ Settings](#settings) → **About**.

The app starts the server itself if nothing is running on the port, and ends when both windows are closed;
the next time, it opens the ones that were open then. Each window remembers where you put it.

The window's views are panels you arrange like an editor's tool windows: **Mine**, **Sessions** (the list below),
**Chat**, **Ledger**, **Crew** (the dwarves, also opened from the tavern in the mine), **Usage** (see [Plan usage](#plan-usage-an-estimate)), **Folder**, **Diff**, **Editor** (see [below](#the-folder-panel)) and **Terminal** (see [below](#the-terminal-panel)). Drag a panel's tab onto an edge of another to split them, or onto another tab bar
to stack them as tabs; drag the line between two to resize them; close one with the ✕ on its tab (every
tab has one, dim until you point at it), and right-click a tab to maximize it. A panel you open goes where
it belongs, but never over the one you are using: rather into another group, or beside it. **Layout** in the bar lists the views (↑ ↓ move through it; tick one to open or close it; **Chat**
opens the conversation you closed last, or **＋ New session** when there is none) and three
ready-made layouts: **Mine alone**, **Sessions alone** and **Sessions beside the mine**. A panel alone in its
group shows no tab bar, so it shows only its own header: hold the pointer at its top edge a moment and its tab
appears over it (passing over the edge, say on the way to a chat's tabs, doesn't bring it),
to drag or close it (and it shows on every panel while you drag one). A group with more panels keeps its tabs,
to switch between them. **Save this
layout…** keeps the current one under a name (Enter saves; the same name replaces it); it is then listed
under **Saved**, to bring back with a click, or delete with the ✕ that shows when you point at it. A saved
layout opens or closes the Ledger and the Crew as they were; an open chat keeps its panel, in the layout's spot for it.
No layout, saved or ready-made, ends a terminal or closes a Chat panel of its own: those that are open stay,
put back under the mine and beside the chat when the layout has no place for them.
The current layout is remembered too. Both are kept in the window's own browser storage, so the Dwarfwatch
window and a `?overlay=1` tab in your browser each have their own. When the window is resized, the widest
panel (usually the mine) takes the difference, so the list and the chat keep their widths; a window made
narrow squeezes them, and widened again it gives them back the widths you left them at. The chat's
panel opens with the chat, where you last had it: at the right, or stacked with the panel you put it with.
The pop-out window (from the full page) keeps the simpler views: **Sessions** for just the list, **Mine** for the
mine, **Split** for the list beside the mine.

### The Folder panel

**Folder** (open it from **Layout**) shows a project's files as a tree. By default it follows the chat: the
folder of the chat you used last (the git checkout its session runs in, so a session in its own worktree
shows that worktree), whether the main Chat panel or a Chat panel of its own, or of the last chat you had
open. The list at its top picks a project instead (every project
Dwarfwatch has seen a session in); **The chat's folder** goes back to following. **All** shows every file
git knows (tracked, and new ones it doesn't ignore; outside git, a walk that skips folders such as
`node_modules`, `bin` and `obj`), with a dot on folders that hold a change; **Changes** shows only what git
says changed since the last commit, marked **M** (modified), **A** (added), **D** (deleted), **R** (renamed)
or **!** (a conflict). **Session** (while it follows a chat whose session Dwarfwatch runs) shows what that
session changed, as Claude Code compares it: the same view as the chat's **Changes** (below), which in the
Dwarfwatch window opens here. **Find a file** lists the files whose path contains what you type.

In the Dwarfwatch window, a click on a file opens it in the **Editor** panel, stacked with the mine: that is
[MRAkdown](https://github.com/MtnGoatDK/MRAkdown), run inside the app, so the file opens as a page you can
read and edit. Markdown reads as it looks, and edits as it looks or as source; JSON, XML and CSV show as
trees and tables; other text and code are coloured by language. Each file you open gets a tab there, and
MRAkdown's toolbar has its views and comparing with git. It looks like Dwarfwatch (dark, amber accent),
whatever theme the MRAkdown app uses; its ⚙ keeps only its keyboard shortcuts (kept apart from the MRAkdown
app's), and how it saves is under **Editor** in Dwarfwatch's [⚙ Settings](#settings): **Save automatically**,
and what happens when a file you're editing changes on disk (**Ask me**, **Keep mine** or **Take new**; a
session editing the file counts). Its own folder panel is left out: the Folder panel picks the files. It follows changes made on disk,
a session's edits included, without losing yours. It saves when you choose, or automatically if you turn
that on. Closing the panel, or the window, with edits not saved asks first (Save,
Don't save, Cancel); Cancel keeps it open. **Editor** under **Layout** opens or closes it. Opening a folder in it
also makes it the MRAkdown app's last folder.

A changed file's mark in the Folder panel (**M**, **A**, ...) opens what changed since the last commit in the
**Diff** panel instead (its tab says "Diff: name"); **Whole file** there shows the file as it is now, and
**✎** opens it in the Editor. **Diff** under **Layout** opens it again with the file you last picked.

In a `?overlay=1` browser tab, without the app, a click on a file opens the Diff panel: for a changed file
what changed (**Diff**), else the whole file (titled with its name), its code coloured
by language (C#, JavaScript, TypeScript, Python, JSON, XML and project files, YAML, SQL, Markdown and more;
files over 400 KB show plain). A deleted file shows how it was.

The Folder panel and the Diff view follow along every few seconds while they are shown, so you can watch a
session's edits land, and come back as they were when Dwarfwatch starts again. Files over 1 MB or binary
files are not shown there. They only open folders Dwarfwatch knows from a session or a project, and only
files inside them.

The sessions list: **Needs you** is on top, and those sessions
also show first under their project (turn that off with **Also under projects** on the Needs you heading;
remembered). Everything else is grouped by project: the git repository a session runs in (a worktree or a subfolder counts as its
repository), or its folder outside one. A project is one line: its name folds it, and its **3 finished**
and **5 closed** show those sessions under its working ones (all remembered per project). To rename a
project, point at its line and press **✎** (or **F2** on its name); an empty name gives the folder's name
back. The **○** next to it picks a colour: a stripe down the project's left edge, and its name in that
colour on the sessions in Needs you (**∅** takes it off). Pointing at the line also shows **＋ Session**
(the New session form, in that project's folder) and, in the Dwarfwatch window, **Folder** (its files in the
Folder panel) and **Terminal** (a shell in its folder). In the mine, its sessions' tunnels fly a banner
of that colour at the entrance, hold a faint haze of it, and have their signs stained with it. Names and colours are kept per repository in
`projects.json` in Dwarfwatch's data folder. Projects with
nothing running wait at the bottom in **Other projects**. **Closed** counts every session that is not
running, and **archived** (shown only when a project has any) the ones you archived from their chat; a
long list shows its newest 10 and a **Show N older** row for the rest. A click on one opens the
conversation docked at the side, and **Continue here** picks it up. The first time after Dwarfwatch starts,
the closed sessions take a moment to appear: every transcript is read once. The dwarves keep digging while
the mine is hidden, so no ore is missed. If another program
already uses the port, the server stops and the overlay says so; set `DWARFWATCH_PORT` to a free port.

The Dwarfwatch window has a taskbar button and is not always on top; Windows Snap works on it as usual. It has
no separate title bar: Dwarfwatch's bar is the title bar, with **minimize**, **maximize** (restore, when
maximized) and **close** at its right edge. Drag its empty parts to move the window, double-click them to
maximize, or right-click for the window menu; resize from any edge. (Hovering maximize doesn't show Windows
11's snap layouts; dragging to a screen edge or Win+arrow keys still snap it.) The button left of those is
the pin that shows the overlay. Its taskbar button carries a green badge with how many sessions need your
input (9+ above nine; none when nothing waits). The window title says it too, for example "(2) Dwarfwatch".

**Win+Shift+D**, from any app, brings up the overlay (the Dwarfwatch window when the overlay is closed) and
opens the session that has waited longest for your input, where it runs: a session Dwarfwatch runs opens at
its chat in the Dwarfwatch window with **Allow** (or the question's first option) ready for the keyboard, a
Claude desktop app session opens in Claude. Press it again within 10 seconds for the next one; a note under
the bar says which one of how many it is, or that nothing needs you. Finished sessions (their turn done,
nothing asked) are left out. To use another key, or none, use [⚙ Settings](#settings); it applies at once. (It is kept as
`"Hotkey"` in `%LOCALAPPDATA%\Dwarfwatch\overlay.json`, which can also be edited while Dwarfwatch is
closed.) If another app already has the key when Dwarfwatch starts, Dwarfwatch says so.

### The Terminal panel

In the Dwarfwatch window, **New terminal** under **Layout** opens a **Terminal** panel below the mine: a shell
(PowerShell 7 when it's installed, else Windows PowerShell) in the Folder panel's folder, or else the chat's.
Open as many as you like; each is named after its folder. The app runs the shell in a Windows pseudo console,
so colours, prompts and full-screen programs work as in Windows Terminal. **Ctrl+C** copies what you've
selected (with nothing selected it goes to the shell, to stop what runs); **Ctrl+V** pastes. Closing the
panel ends its shell. When the shell ends by itself, the panel says so, and **Enter** starts a new one. A
saved layout, or the next start, opens its terminals again with new shells in their folders (reloading the
page ends the ones that ran); a terminal already running keeps its shell when you pick a layout. It needs the overlay app: in a `?overlay=1` browser tab the panel says so.

A PowerShell (or cmd) block in Claude's reply has a **▶ Terminal** button: it runs the block in that session's
terminal right away, as if typed in and Enter pressed (each line of a longer block in turn). That's the
terminal opened for the session, else one already in its folder, else a new one there; a shell still starting
runs it as soon as it is up. It works from the Chat panel and from Chat panels of their own. The command comes
from Claude, so read it before you click.

**Send to chat**, which shows when you point at a terminal, puts what you've selected there (or what it shows)
in its session's message box as a code block, to add a line to and send. Where that session can't be written
to, it goes to the clipboard.

Sessions Dwarfwatch runs can also reach their terminal themselves, with two tools Dwarfwatch gives them:
**terminal_read** (what the terminal shows, or its last lines) and **terminal_run** (type a command in, and get
back what it printed until it went quiet). So "look at my terminal" or "run the tests in my terminal" works. They
are tools like any other: in your permission mode Claude asks before using them, in the chat as usual. The
terminal is the session's (as for **▶ Terminal**); `terminal_run` opens one in its folder if it has none. Whatever
the terminal shows goes to Claude when it reads it, so don't read secrets there out loud to it. Sessions in the
Claude desktop app don't get them: Dwarfwatch can only add tools to sessions it starts or continues. They work
while the Dwarfwatch window is open (the terminals are in it); set `DWARFWATCH_TERMINAL_TOOLS=0` to leave them out.

### The Browser panel

Sessions Dwarfwatch runs can use a web browser you watch live: a **Browser** panel in the Dwarfwatch window, one
per session, named after it. It opens, stacked with the mine, the first time that session's Claude uses one of
its browser tools, and you can use it yourself too: type an address in its bar (Enter), and use **←**, **→** and
**⟳**. The page in it is a real browser (the app's WebView2), so you can click, scroll and sign in.
A web link in a session's chat has a small window button after it: it opens the link in that session's Browser
panel (opening the panel if needed), as if you had typed it there; the link itself still opens your own browser.

The tools are **browser_navigate** (open an address, or go back, forward or reload), **browser_read** (the page's
text, and what can be clicked or typed in, each with a ref such as `e12`), **browser_screenshot** (a picture of
what the panel shows), **browser_click** (an element by its ref, or a point of a screenshot), **browser_type**
(text into a field, emptying it first or pressing Enter after if asked), **browser_upload** (a file of yours into
a page's file field, once you said yes to it), **browser_key** (Enter, Tab, Escape,
arrows, or ctrl+a and the like), **browser_scroll** and **browser_wait** (for some text to show, or a while).
While Claude works in it, a line under the address bar says what it is doing. As with the terminal tools, your
permission mode decides whether Claude asks before each one, and they work while the Dwarfwatch window is open.

What it can do is kept small:

- **Sites**: the first time Claude wants a site (by opening an address, or by a click that leads to another site),
  the panel asks: **Allow once** (while Claude stays on that site), **Always for this session**, or **No**. Its
  tool waits for your answer, up to five minutes. A site is its host and port, so `localhost:3000` and
  `localhost:5173` are asked about apart. What you open yourself, in its address bar or by clicking, is allowed
  while you are on it.
- **Files**: a file of yours goes into a page only through **browser_upload**, and the panel asks every time,
  naming the file, its size and folder, and the site: **Attach** or **No** (there is no "always"). Claude gives
  the file's path, or one from the session's folder. Yes puts that one file in the page's file field and does not
  send the form: that is a click you can watch. If the file changed or the page left the site while you were
  asked, nothing is attached.
- **Only http and https**, and never Dwarfwatch itself (its own address is refused, from pages too).
- **Downloads are blocked**, and so are requests for the camera, microphone, location, notifications and the like.
- **A new window** a page opens comes up in the same panel, through the same checks.
- **Alerts and confirm boxes** are answered at once (OK) and told to Claude with its next answer.
- It has **its own profile** (cookies, sign-ins, history) in `Browser` in Dwarfwatch's data folder, apart from
  the Dwarfwatch window's, kept between starts. Whatever is on a page Claude reads or takes a picture of goes to
  Claude, so think before signing in to something there.

The app's browser is drawn on top of the page, so while a menu, Settings or a dragged tab would be under it, it
steps aside, and the panel shows the page's title instead. Reloading the Dwarfwatch page closes the browsers; their
panels open them again at the pages they were on. Settings → Chat → **Let Claude use a browser** turns the tools
off (a session asking then hears they are off).

## Reading a session's conversation

**Click a dwarf or a sign** to read that session's conversation over the mine: your prompts, Claude's
replies and a line per tool call, kept up to date while it works. A finished Edit or Write shows how many
lines it added and removed; a click on it opens the change as a diff. A click on any other finished call
opens what it returned: a command's output, what a search found, the error it failed with (in red). Colour
codes are taken out, and very long output keeps its start and its end. Images a call returned (a Grafana
panel, for example) show under its line, and so do charts and diagrams Claude drew in the Claude app
(`show_widget`), live, in a sandboxed frame; a `sendPrompt` button in one puts its text in the message box, after anything you had typed.
Screenshots from driving a browser or the desktop stay folded with the calls around them. Sessions you start or continue from
**＋ New session** can be typed into (see [below](#typing-into-sessions)); others are read-only, and
desktop-app sessions have **Open in Claude** under the conversation (and in the **Session ▾** menu) to reply
there. Closed sessions can be read too: pick one in **＋ New session**'s list or the ledger; **Continue here**
at the bottom starts it again.

A tool call Claude Code refused without asking you (the auto mode classifier, or a built-in safety check)
shows as **Refused** in amber, with by whom and why (such as "Refused by the auto mode classifier: Production
Deploy"); a click shows what Claude was told. A call you denied, or one that failed, stays red. When Claude
Code switches to another model (its safeguards flagged a message, the model is unavailable) or the model
refuses, its notice shows in the conversation in an amber box, in its own words. Both are read from the
transcript, so they show for every session, the Claude app's too.

Claude's thinking, where the transcript has it (most thinking is written without its text), shows as a
quiet **Thinking** line that opens into it.

What you type in a session's message box, and the images you attach, stay with that session: switching to
another tab, opening New session or closing the chat keeps them, and they are back when you open it again.
**Esc** steps back one thing at a time: from Changes, MCP servers, Context or Rules to the conversation, out
of a box you have typed in (what you typed stays), and only then closes the chat. A New session form with a
first message or images in it stays open. A chat opens with the conversation focused, and the message box
once it is known that you can type there; after you answer a question, the next one (or the box) gets the
focus. In the Dwarfwatch window, an opening chat comes to the front of the panels it is stacked with.

**Click the title** to rename a session (any session; Enter saves, Escape doesn't). Your name wins over the
Claude app's and Dwarfwatch's own; an empty one gives theirs back. A finished session has **Archive** next
to Continue here: it leaves the list of sessions to continue, and **Archived** in that list shows them (with
**Unarchive**).

**Fork** in the **Session ▾** menu starts a copy of the session, run here, with all of it so far; **↶ Rewind**, under
any of your messages but the first (point at it), starts a copy from just before that message and puts the
message in the box to change and send. Either way the session itself is left as it is, so it also works on
one that is running elsewhere. The copy is named "Fork of …" or "Rewound: …"; rename it as you like.

A rewind also offers to put the **files** back. Once the copy has started, a box above the message box says
which files Claude changed since that message (with the lines added and removed): **Restore files** puts them
back as they were before it, **Keep them** leaves them as they are and only the conversation is rewound
(sending a message without choosing keeps them too). The files are in the session's folder, so restoring them
changes them for any other session working there too, the one it was copied from included. Claude Code keeps
a copy of each file before Claude changes it: sessions from the Claude app and the terminal do that anyway,
and sessions Dwarfwatch runs do from this version on. For a message from before then, the box says the files
can't be put back. Only files Claude changed with its own tools (Edit, Write and the like) are kept, not what
a shell command changed.

Each conversation you open gets a **tab** above the chat's header (the strip shows from two on), next to the
one you were reading: a click shows it again, its **✕** (or a middle click) closes it, and closing the one
shown moves to its neighbour, or closes the chat with the last. A tab has its project's colour, as a line
along its top and its dot, and the dot turns green while that session needs you. The tabs are kept per
window, at most 12 (the oldest one not shown goes). Drag a tab along the strip to put it in another place.

In the Dwarfwatch window, **Open in its own panel** in the chat's **Session ▾** menu moves the conversation shown to a **Chat panel of its own**, next
to the Chat panel (or drag its tab out of the strip onto the panels: it lands where you drop it, beside a panel
or stacked with it, like a panel's tab), so you can keep two or more side by side, stacked or wherever you drag them; the Chat
panel goes on with its next tab. Each such panel shows one conversation, with everything the chat has
(replies, permission prompts, Continue here), named after its session; its **✕** (or Esc) closes it. They
are kept with the layout, and picking another layout keeps them open. Opening a session that has a Chat panel
of its own (from the mine, the list or the jump hotkey) shows that panel.

When Claude keeps a task list, it shows above the message box: how many tasks are done and what Claude is
doing now, opening into the whole checklist (remembered). It shares a line with the background tasks below
while both are folded; an opened one takes the width. It follows the CLI's task tools as well as the
desktop app's list, so it works for every kind of session.

In a session Dwarfwatch runs, what Claude runs in the **background** (a shell command, a subagent, a Monitor)
shows above the message box too: how many are running, opening into each with what kind it is, how long it
has run (or how it ended and how long it took) and, for a subagent, its tool calls so far. **Output** shows
the end of what a shell command or Monitor has written (the last 8 KB), read every 2 seconds while it runs;
**Stop** stops it. When one ends, Claude Code tells Claude by itself, and the chat shows Claude working on
that. The latest 10 that ended stay in the list while the session runs.

While Claude waits on a shell command or subagent (Claude Code says so after a few seconds), **Move to
background** shows above the box, as Ctrl+B does in the terminal: what Claude waits on goes on running in
the background, and Claude carries on (or ends its turn) without it. It then shows with the background tasks.

The chat's header keeps to a few buttons: **Changes**, the **Session ▾** menu (Context, MCP servers and
Rules, then Open in its own panel, Fork, Open in Claude and End session), **◨** and **✕**; the text size is in ⚙ Settings.
Under the session's name, after its state, a session Dwarfwatch runs shows how much context it has (the same
number as on its tunnel sign) and, when one failed to connect, how many MCP servers failed, in red: a click on
either opens that view. When the panel is too narrow for the buttons, they go on a second row. A view in the
conversation's place leaves the message box (and what waits above it) where it is, so you can write to Claude
while you read it; when Claude asks you something meanwhile, a line above the box says so, and **Show it** goes
back to the question.

**Changes** in the header of a session Dwarfwatch runs shows everything changed in its folder. In the
Dwarfwatch window (and a `?overlay=1` tab) it opens the [Folder panel](#the-folder-panel), following that
chat, in its **Session** mode; on the full page and in the pop-out it shows in place of the conversation
(**← Conversation** goes back, **↻** reads it again). Either way it lists each file with whether it is new, changed, deleted or renamed and its lines added and
removed, opening into its diff. It is Claude Code's own
diff, the one the Claude app shows: on a branch with commits beyond the default branch, it compares with where
the branch left it, so what is committed on the branch and what is not show together; otherwise it shows what
is not committed yet. It needs a git repository, and lists at most 50 files; a binary file, one too big, or
one git doesn't know yet shows only its counts.

**MCP servers** (in the Session menu) lists the session's MCP servers, in place of the conversation: whether each is connected,
failed (with why), connecting, off or waiting for you to sign in, where it is set up (yours, this folder, the
project's `.mcp.json`, claude.ai) and how many tools it gives Claude. **Reconnect** connects one again, and
**Turn off** / **Turn on** switch it. Claude Code saves that for the folder, as its `/mcp` does, so later
sessions there start the same way. A server that failed to connect shows in red under the session's name. A server
waiting for you to sign in has **Sign in**: its sign-in page opens in your browser, and once you are done
there Claude Code connects it by itself (the list reads itself again every few seconds). A claude.ai
connector is connected on claude.ai instead: **Sign in** opens its page there; press **Reconnect** after.

**Context** (in the Session menu, or a click on the context under the name) shows what fills the session's context window, as `/context` does in Claude Code: how much of it
is used, as a bar and per part (system prompt, tools, MCP tools, memory files, skills, messages, the buffer
kept free for compacting), and when Claude Code compacts the conversation. Tools that are only loaded when
Claude needs them are listed but not counted. Below, folded: messages by kind, each MCP server's tools, the
memory files, skills and agents, with their tokens.

**Rules** (in the Session menu) lists the session's permission rules, as `/permissions` does: what Claude may do without asking,
what it asks you about first and what it may not do, each in plain words with the rule as written and where
it comes from (your settings, the project's, your organization's, how the session started, or allowed while
it runs), and the folders Claude works in. To change them, edit the settings files (or `/permissions` in
Claude Code).

In the Dwarfwatch window, the chat is always a panel of its own (see [The overlay app](#the-overlay-app)), resized and
moved like any other. On the full page and in the pop-out, it opens over the mine, or the **◨** button docks it
at the side instead (remembered).
Drag the docked panel's left edge to resize it (or focus it and use the arrow keys); double-click the
edge for the default width. The width is remembered.

## Typing into sessions

**＋ New session** (in the page header and the overlay bar) starts Claude in a folder you pick, with a
model and a first message (**Project** lists every project Dwarfwatch has seen a session in, by name, and
fills in its repository's folder), or continues a session that is not running anywhere else: the latest 30, or
**All** of them, newest first or grouped **By project** (the project with the newest session first). A click
on one opens its conversation first; **Continue here** under it picks the session up (one whose folder no
longer exists can only be read). In the form, Enter starts the session (Shift+Enter for a new line), the model,
effort, mode and worktree are folded under **Options** (the line shows what is picked), and **← Back** (or Esc)
goes back to the conversation you came from. Dwarfwatch runs those sessions itself through the Claude Code
CLI, so you can type into them from the chat panel:

- **In its own worktree** (under **Options**, remembered) starts the session in a git worktree of its own, so sessions in the
  same repository don't edit each other's files: the Claude CLI makes it under `.claude\worktrees\dw-…` in
  the repository, on a new branch `worktree-dw-…`, and the session works there from then on, also when
  continued. It needs a folder in a git repository. Merging the branch and removing the worktree when you
  are done are up to you (`git worktree remove`); add `.claude/worktrees/` to the repository's `.gitignore`
  if you don't want git to list it as untracked;

- your messages go in from the box at the bottom (paste, drop or attach images too). While Claude works,
  **Send** is **Stop** as long as the box is empty: it interrupts the turn (type something and it is Send
  again, to queue the message); **End session** in the Session menu stops the session (continue it later from the same panel or from New session);
  while Claude works or messages wait their turn, the first click asks, and a second one ends it;
- a message you send while Claude works waits its turn: it shows faded above the box, marked **Queued**,
  till Claude gets to it. **Send now** sends it at once: Claude stops what it is doing (or moves it to the
  background) and takes the message. **Edit** takes it back into the box to change and send again, **✕**
  drops it; once Claude has started on it, it can't be taken back. Pictures sent with it are not put back:
  attach them again;
- Claude's replies show as they are written, under the conversation, like in the Claude app; the part it
  wrote before you press **Stop** goes, as it is not kept in the session. A subagent's replies don't show
  this way. It needs Claude Code 2.1.314 or later (before that, a reply shows once it is done);
- when a request to the API fails and Claude Code tries again (no connection, the API overloaded or rate
  limiting, a server error), a line above the box says so in amber: what
  went wrong, which try comes next and in how many seconds. It goes as soon as the API answers; if Claude
  Code gives up, the turn ends with its error in red (its **✕** dismisses it);
- after a turn, Claude often suggests what you might say next: it shows greyed in the empty box, and
  **Tab** puts it in the box to change or send (it is never sent by itself). Not every turn gets one (never
  the first, and fewer when you keep ignoring them). It needs Claude Code 2.1.314 or later;
- a **/** at the start of the box lists the commands you can type, skills too, with what each does and
  takes, narrowed as you type (by name or alias): the arrow keys pick, **Tab** or **Enter** puts it in the
  box, **Escape** closes the list. The list is the session's own, as the CLI reports it, so commands that
  only work in a terminal are not in it;
- an **@** (at the start or after a space) lists the files in the session's folder as you type a name or
  path (git's list in a repository, so ignored files stay out); picking one puts `@path` in the box (quoted
  when it has a space), which Claude Code attaches to your message;
- like the bar under the Claude app's message box, pickers above it choose the **model** (Opus,
  Sonnet, Haiku, Fable), the **effort** (low to max) and the **permission mode** (Ask, Accept edits, Auto,
  Plan, Don't ask), also when starting; they can be changed while the session runs (an effort change is
  sent as the `/effort` command, so it shows in the chat). Bypassing permissions is not offered. While it
  runs, a fourth sets the **thinking budget**: the most tokens Claude may think with before it answers (4k,
  16k or 32k), **No thinking**, or **Default thinking**, the session's own;
- `/btw` and a question asks Claude a **side question**: answered from the conversation so far, also while
  Claude works, without becoming part of it. The answer shows in a box above the message box; more `/btw`
  questions follow on from the ones before, and **✕** closes them;
- when Claude wants to run a command or edit a file you have not allowed, the question shows in the
  chat with **Allow**, **Allow, and …** (the CLI's own suggestion, such as accepting edits for the rest of
  the session) and **Deny**; the dwarf climbs up for it like for any question. An Edit or Write shows as a
  diff against the file as it is now: the lines around the change numbered as in the file, the changed
  words marked, a new file as all added lines;
- when an MCP server asks you for something (its tool needs an answer from you), its question shows in the
  chat as a small form, one field per thing it asks: **Send** answers it, **Decline** tells it no;
- when Claude asks you something with its question tool (`AskUserQuestion`), the questions show in the chat
  with their options: pick one (or several, where it says so) or type your own answer, then **Send**;
  **Skip** tells Claude you are not answering;
- when a session in Plan mode is done planning, its plan shows in the chat, laid out like Claude's replies.
  **Approve, accept edits** or **Approve, ask first** lets Claude start, in that permission mode (the
  picker follows); **Keep planning** sends the plan back with what you typed in the box above it, and the
  session stays in Plan mode;
- they write their transcripts like any session, so they are dwarves in the mine and can be opened in
  the desktop app's history afterwards; don't open one in the app while Dwarfwatch is running it;
- they get a name: Dwarfwatch names them from the first message at once, then asks Haiku for a short
  title (see [How it works](how-it-works.md#sessions-dwarfwatch-runs)). A continued session keeps the
  title the Claude app gave it.

Sessions open in the desktop app or a terminal belong to that process and stay read-only here. Under the
conversation, **Open in Claude** (desktop-app sessions) opens them there to reply, and **Fork here** starts a
copy here to type into.

A session's state reads the same everywhere (its card, the list, the chat's header): **Needs you** (it asked
you something), **Working**, **Finished** (its turn is done, nothing asked), **Ended** (a session Dwarfwatch ran
that you or it stopped) and **Closed** (not running anywhere; **Continue here** picks it up). While a session works, the chat's **Working** has a breathing dot, and a line at the end of the conversation
says what Claude is doing (thinking, writing, or the tool it runs and on what) and for how long.

The sessions Dwarfwatch runs end when it stops (closing or updating the overlay app, a crash), but they
come back on its next start, with the model, effort, permission mode and thinking budget they had. One that was in the
middle of a turn says so in the chat, with a **Resume turn** button; it is not continued by itself, since the
turn may have been cut off halfway through a command (Claude runs that command again when you continue,
asking first as usual). Sessions you **End**, ones that stopped by themselves, and ones you have since
opened in the Claude app are not resumed. (Right after a restart, a session can still look open elsewhere
for a few seconds while its old Claude Code process closes: Dwarfwatch waits for it, up to about 15 seconds.)

This needs the Claude Code CLI installed and logged in once (`claude auth login`, the same account as the
desktop app); Dwarfwatch never sees your credentials.

## The ledger

Click the ore store in the mine, or **⚖ Ledger** on the full page, for tokens and cost today or over the
last 7 days: the total, a bar per day, the projects (by working folder) and the ten most expensive
sessions, each with its subagents' share. A click on a session opens it; one that has finished opens its
conversation read-only, with **Continue here**. Days start at local midnight.

The ledger adds up the same replies the usage meters read: every reply in this computer's transcripts
over the last 7 days, a subagent's counting for the session that started it. The cost is at Anthropic API
list prices, the table the pickaxes come from: it shows how heavy the work was, not what a Pro or Max plan
bills. Replies from a model that isn't in the table count their tokens but no cost, and claude.ai in a
browser or other devices aren't in the local logs. Unlike the meters, it needs no calibration.

## Plan usage

Every reply in a session Dwarfwatch runs comes with Claude's own figures for your 5-hour and weekly limits,
and Dwarfwatch takes them as its reading. For 15 minutes after one, the meters show the real percentage
(without the **~**), plus what your local transcripts add since. Sessions started in the Claude app itself
don't send their figures to Dwarfwatch.

In between, the meters are an estimate worked out from the token use in your local transcripts, scaled to
match the last reading. The estimate prices each model at list price, which is not necessarily how your
plan counts it, so it can be far off when you use other models than at the last reading. You can also type a
reading in yourself: in **⚙ Settings**, under **Usage meters**, type in what the app shows for your
limits right now: the 5-hour limit's percentage and how long until it resets, and the weekly limit's
percentage and when it resets; **Save reading**. Until there is a reading the meters are hidden. Usage
from other devices or claude.ai in a browser is not included, so the estimate drifts over time: after 3
days the meters' labels turn amber, and the full page says how old the reading is. **Turn off the meters**
removes the reading.

In the Dwarfwatch window, **Usage** under **Layout** opens a panel with more than the meters (while it shows, the meters
under the bar step aside). For each limit it shows when
the window started and resets, and a tick on its bar for how much of the window has passed (fill left of the
tick is under pace). It also gives a forecast for the reset: the 5-hour limit at the last hour's rate (the
window's so far, in its first hour), the weekly limit at the week's rate so far; when that would reach 100%
before the reset, it says when, in red. Below are the week day by day, as each day's share of the weekly
limit against a dashed even pace, the sessions using the current 5-hour window with their share and main
model (a running one opens with a click), and how old the reading is, with **Take a new reading**.

The reading is kept in `%LOCALAPPDATA%\Dwarfwatch\usage-calibration.json` (`~/.local/share/Dwarfwatch/`
elsewhere), in the format of [`usage-calibration.example.json`](../usage-calibration.example.json); the
`capacity` the server adds is worked out again for each new reading of 10% or more (a smaller one says
too little about a window's size). A reading taken from a session has `"source": "live"`. The file used to go next to
`server.js`; one found there is copied to the data folder on start.

## Settings

**⚙** in the window's bar, or **⚙ Settings** on the full page, opens them in a dialog over the window; the
small overlay's **⚙** opens them in the Dwarfwatch window, which has the room. Esc, **✕** or a click beside
it closes it, and Tab stays inside it while it is open. The page shows dimmed behind it, so the mine shows the
hours as you set them. **Take a new reading** in the Usage panel opens it at the usage meters.

- **Alerts:** a chime when a session finishes or needs you, and in a browser tab a desktop notification
  while the tab is in the background. Each browser tab keeps its own; the app's overlay and window share
  one, and only one of them chimes. Browsers play sound only after a click on the page: until then the full
  page's header says **Click for alert sound**.
- **Jump hotkey** (the overlay app): **Change** and press the new keys; it works at once and is kept. A
  combination another app (or Windows) already has never reaches Dwarfwatch, so if nothing happens when
  you press one, try another. **Turn off** leaves only **N** within the page.
- **Chat**: the text size; in the Dwarfwatch window, whether Claude may use a browser (the Browser panel); on the full page and in the pop-out, docked at the side or over the mine; and the
  **Context window** the cards and tunnel signs measure against (the real one is not recorded, so pick the one
  your sessions run with; by default the `CONTEXT_WINDOW` below).
- **Editor** (the Dwarfwatch window): how the [Editor panel](#the-folder-panel) saves: **Save automatically**, and
  what happens when a file you're editing changes on disk. They apply to an open Editor at once.
- **Usage meters:** the reading described [above](#plan-usage-an-estimate).
- **Day and night:** the work days and daylight hours, with presets. Changes show in the mine as you make
  them; **Save hours** keeps them, and closing the panel without saving puts the saved ones back.
- **Clock:** 24 hours, or 12.
- **About:** Dwarfwatch's version, the Claude CLI's (and whether it is logged in), where Dwarfwatch
  keeps its data, and (in the app and a `?overlay=1` tab) **Open the full page**.

These environment variables are read when the server or the overlay app starts:

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `4777` | the server's port |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | where Claude Code keeps its sessions and transcripts |
| `DWARFWATCH_ROSTER` | `%LOCALAPPDATA%\Dwarfwatch\roster.json` | the dwarf roster and ore file |
| `DWARFWATCH_CALIBRATION` | `%LOCALAPPDATA%\Dwarfwatch\usage-calibration.json` | the plan usage calibration |
| `CONTEXT_WINDOW` | `1000000` | the context window size the tunnel signs measure against, unless Settings → Chat picks one |
| `DWARFWATCH_PORT` | `4777` | the port the overlay app connects to |
| `DWARFWATCH_SERVER` | found next to the app | the `server.js` the overlay app starts when none is running |
| `DWARFWATCH_CLAUDE` | `claude` | the command that runs the Claude Code CLI for sessions started from the chat (quote a path with spaces) |

The app's own settings (where the overlay and the window are, which are open, and the hotkey) are in
`%LOCALAPPDATA%\Dwarfwatch\overlay.json`. The old `AGENT_WATCH_*` names of these variables still work.

## If something is missing

Dwarfwatch says what is wrong where you would run into it:

- **No Node.js, or one older than 18:** the overlay app says so in its window, with a **Get Node.js**
  button (nodejs.org). Install it, then start Dwarfwatch again: a program only sees what was installed
  before it started.
- **`server.js` not next to `Dwarfwatch.exe`:** unzip the whole release into one folder, or start the
  server yourself with `node server.js`.
- **No Claude CLI:** typing into sessions needs Claude Code's `claude` command. **New session** says so
  and waits; install Claude Code, check that `claude` runs in a terminal, then **Check again**. Watching
  sessions in the mine works without it.
- **The CLI isn't logged in:** run `claude auth login` in a terminal (the same account as the Claude app),
  then **Check again**. The check runs `claude --version` and `claude auth status` on your computer and
  keeps only whether the CLI is there, its version and whether it is logged in.
- **The port is taken:** another program uses port 4777, and the overlay says so; set `DWARFWATCH_PORT`
  to a free port.
- **The server stops while Dwarfwatch runs:** the full page says so above the sessions; the overlay, the
  Dwarfwatch window and the pop-out turn their bar's dot red and say **No server**, as what they show is from
  before. Close Dwarfwatch and start it again (the app starts the server), or run `node server.js`.
