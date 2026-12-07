# Developing Dwarfwatch

Building, testing and releasing. Back to the [README](../README.md); see also
[How it works](how-it-works.md).

## Running from source

Requirements: [Node.js](https://nodejs.org) 18 or later, and Claude Code on the same machine.

```
node server.js
```

Then open <http://localhost:4777>.

## The desktop overlay

`overlay/` is the desktop app (WinForms + WebView2): two windows on the same page, the overlay (small,
borderless, always on top, just the mine: `?overlay=1`, where the page routes clicks to Claude or to the window)
and the Dwarfwatch window (`?overlay=1&window=1`, the dock with the panels). `DwarfwatchApp.cs` holds them and
what they share: the server it starts, the jump hotkey (`JumpHotkey.cs`), the watch for new builds, and
`overlay.json` (`Saved.cs`); each window is an `OverlayForm`. The overlay sends the window's page messages
through the app (`to-window`), kept until that page has loaded.
It needs the .NET 10 SDK and the WebView2 runtime (part of current Windows), and MRAkdown in
`external/MRAkdown`, a git submodule: clone with `git clone --recurse-submodules`, or run
`git submodule update --init` in a clone you have. The build stops with that hint when it's missing.

The File panel in the overlay app is [MRAkdown](https://github.com/MtnGoatDK/MRAkdown) (GPL-3.0, like Dwarfwatch): the
overlay compiles `MRAkdown.Core`'s source files in (`Dwarfwatch.Overlay.csproj`), embeds its `web/` folder,
and serves both to the panel's frame on `https://mrakdown.dwarfwatch`, a host name only the overlay's
WebView answers (`overlay/EditorHost.cs`). MRAkdown's page asks its host things through
`window.chrome.webview`; in the frame a small bridge script, added to its page as it is served, sends that to
the Dwarfwatch page, which passes it to the overlay and back. To take a newer MRAkdown:
`git -C external/MRAkdown pull origin main`, build, and commit the submodule.

```
cd overlay
dotnet publish -c Release -o app
app\Dwarfwatch.exe
```

## Third-party code

The overlay's panels are built on [dockview](https://github.com/dockview/dockview) (MIT), checked in as
`vendor/dockview-core.min.js` (version 8.9.1, the build with its styles included) with its licence next to it. There is no
`npm install`: to update it, take `dist/dockview-core.min.js` from `npm pack dockview-core@<version>` and
replace the file. The Terminal panel draws with [xterm.js](https://xtermjs.org/) 6.0 (MIT), `vendor/xterm.js`, `vendor/xterm.css` and
`vendor/xterm-addon-fit.js` (its fit add-on 0.11), from `npm pack @xterm/xterm@<version> @xterm/addon-fit@<version>`; the
shells run in the overlay app (`overlay/ConPtyTerminal.cs`, `overlay/TerminalPanels.cs`). Claude's terminal tools
are `terminal-mcp.js`, an MCP server (stdio, no dependencies) that `server.js` gives each session it runs with
`--mcp-config` (a file per session under `mcp/` in the data folder, naming the session). It asks the overlay app on
a named pipe for this Windows user only, with a secret made at each start (both in `terminal-tools.json` in the
data folder while the app runs; `overlay/TerminalTools.cs`), and the app asks the page, which has the terminals'
screens. `test/terminal-mcp.test.js` drives the script against a stand-in for the app. The File panel's code colours are [highlight.js](https://highlightjs.org/) 11.9 (BSD-3-Clause),
`vendor/highlight.min.js`, the same build MRAkdown ships (`external/MRAkdown/web/hljs.min.js`).

## Tests

```
node --test
```

The tests (`test/`) cover what the server reads from Claude Code's files: tool calls, tokens, whether a
turn asked you something, subagents, the roster, ore, schedules, the ledger, the chat, the diffs and the
HTTP guards. They run on made-up transcripts in a temporary folder, never on yours. `test/page.test.js`
covers `page-lib.js`, the Markdown renderer and the diffs included, against a small stand-in for the DOM.
Starting and steering sessions is tested against `tools/fake-claude.js`, a stand-in that speaks the CLI's
protocol without calling any model. CI runs them on every push, along with a build of the overlay.

`test/smoke.test.js` opens the page itself in a real browser, against a real server on a throwaway data
folder: the overlay's dock and each view in the Layout menu, the ready-made layouts and the tab bars that show
on hover, the settings dialog, chat tabs and Chat panels, the app's two windows (with its `chrome.webview`
bridge faked: the mine-only overlay's routing, and the window taking what it sends), the full page, and a Chat
panel's page, failing on
any error the page throws or logs. It drives Chrome or Edge, headless, through the DevTools protocol with
Node's own WebSocket, so nothing is installed for it; it is skipped (saying why) where neither browser is
found or Node is older than 22. `DWARFWATCH_BROWSER` points it at another Chromium-based browser. CI runs it
on Linux and Windows with the current Node.

The cards and the question and permission cards aren't covered yet; check those in a browser.

## Trying out overlay changes

```
dotnet publish overlay -c Release -o overlay\app-next
```

An overlay running from `overlay\app` notices the new build a few seconds after the publish, closes, and
`scripts\refresh-overlay.ps1` copies the build over and starts it (log: `%LOCALAPPDATA%\Dwarfwatch\refresh.log`).
That restarts the server, which ends the sessions Dwarfwatch runs; the new one resumes them (see
[Typing into sessions](using.md#typing-into-sessions)).

## Building a release

```
.\scripts\release.ps1
```

This runs the tests, publishes the overlay as a single self-contained exe, and zips it with the server,
page files and docs into `release\Dwarfwatch-v<version>-win-x64.zip`, taking the version from
`package.json` (or `-Version 1.2.3`). Tagging and uploading to GitHub are left to you; the script prints
the commands.

## Re-recording the demo

`tools/demo/` plays a scripted story (fake sessions, nothing of yours) on a virtual clock and records
every frame: `python tools/demo/serve.py`, open <http://127.0.0.1:4790/?overlay=1#rec> at about
480 × 680, wait for `tools/demo/done.txt` (around 30 seconds), then `python tools/demo/make_gif.py` to
write `demo.gif` (needs Pillow).
