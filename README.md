<p align="center"><img src="assets/logo.png" alt="Dwarfwatch" width="664"></p>

A little pixel-art dwarven mine that shows what your Claude Code sessions are doing.

![Dwarfwatch demo](demo.gif)

Each running Claude Code session is a dwarf digging its own tunnel; subagents are gnomes that come down
to help. You can see at a glance which sessions are working, which have finished, and which are waiting
for you (their dwarf climbs up to the surface with a green "!").

## What it does

- **Shows every session** as a dwarf whose animation follows what it is doing, with its model as a
  pickaxe, its context and pull requests on the tunnel sign, and subagents as gnomes.
- **Reads the conversation** of any session in a chat panel, finished ones too, with edits as diffs, each
  tool call's output a click away and Claude's task list.
- **Runs sessions for you:** start or continue Claude in a folder (in its own worktree if you like) and
  type into it with / commands, @ files and Claude's suggested reply (Tab) at hand, answer its permission prompts, plans and questions,
  and pick the model, effort and permission mode. Fork a session, or rewind a copy to edit a message, with
  the files Claude changed put back if you like, see and stop what Claude runs in the background (or send
  there what it waits on), see everything changed in its folder as one diff, check, switch and reconnect its
  MCP servers (signing in to one too), see what fills its context and which permission rules it has, set
  its thinking budget, ask a side question with `/btw`, and send a message still waiting its turn at once or
  take it back. They survive a restart.
- **Takes you to whoever needs you:** Win+Shift+D brings up the session that has waited longest, and the
  taskbar button counts how many are waiting.
- **Keeps a ledger** of tokens and cost per project and session, and estimates your 5-hour and weekly
  limits.
- **Grows a crew:** dwarves level up, can be renamed and restyled, and haul ore to a store that keeps
  growing.
- **Sits in a corner:** a small always-on-top window (Windows) with panels you arrange (sessions, chat, files, usage), or a normal
  window. Days and nights follow your working hours.

## Screenshots

![The mine with a session's conversation docked beside it: an edit's diff, a table and Claude's task list](docs/screenshots/chat.png)

Any session's conversation sits beside the mine, with its edits as diffs and Claude's task list. Sessions
Dwarfwatch runs for you ask here when they need you:

| Approve a plan | Allow an edit | Answer Claude's questions |
|---|---|---|
| ![A plan to approve, with the mode to carry on in](docs/screenshots/plan.png) | ![A permission card showing the edit as a diff](docs/screenshots/permission.png) | ![Claude's questions with options to pick](docs/screenshots/questions.png) |

| The ledger | Start or continue a session |
|---|---|
| ![Tokens and cost per day and per project](docs/screenshots/ledger.png) | ![Starting Claude in a folder, or picking up a recent session](docs/screenshots/new-session.png) |

The sessions in these screenshots are made up.

## Download (Windows)

1. Install [Node.js](https://nodejs.org) 18 or later, if you don't have it.
2. Download `Dwarfwatch-…-win-x64.zip` from the [latest release](https://github.com/MtnGoatDK/dwarfwatch/releases/latest)
   and unzip it anywhere.
3. Run `Dwarfwatch.exe`. It opens the mine in a small always-on-top window and starts its server itself.

Use Claude Code on the same computer (the desktop app or the CLI) and your sessions appear as dwarves.
The exe includes .NET, so nothing else needs installing. It isn't code-signed, so Windows SmartScreen
may ask you to confirm the first time (More info → Run anyway). Set your working hours, the usage
meters and alerts in ⚙ Settings. If something is missing, Dwarfwatch says what; see
[If something is missing](docs/using.md#if-something-is-missing).

## Running it from source

```
node server.js
```

Then open <http://localhost:4777> (Node.js 18 or later). Building the overlay app is in
[Developing Dwarfwatch](docs/development.md).

## Your data

- Dwarfwatch reads Claude Code's own files on your computer and sends nothing anywhere. Its server only
  listens on `127.0.0.1`.
- Sessions you start from it talk to Anthropic through the Claude Code CLI, like any Claude Code session;
  Dwarfwatch never sees your credentials.
- What it keeps (the crew, the ore, your settings, the sessions it runs) is in `%LOCALAPPDATA%\Dwarfwatch\`
  (`~/.local/share/Dwarfwatch` elsewhere).

## More

- [Using Dwarfwatch](docs/using.md): the mine, the overlay, the hotkey, typing into sessions, the ledger,
  usage calibration and settings.
- [How it works](docs/how-it-works.md): what it reads, how it runs sessions, and what it keeps.
- [Developing Dwarfwatch](docs/development.md): building, tests, releases and the demo.

## License

Dwarfwatch is free software under the [GNU General Public License v3.0](LICENSE).

The overlay uses the WebView2 SDK (BSD-3-Clause style, Microsoft), and the release exe includes the .NET runtime
(MIT).

Dwarfwatch isn't affiliated with or endorsed by Anthropic.
