# How Dwarfwatch works

What Dwarfwatch reads, what it runs and what it keeps. For what you can do with it, see
[Using Dwarfwatch](using.md); back to the [README](../README.md).

## What it reads

`server.js` (no dependencies) reads Claude Code's own local files:

- `~/.claude/sessions/*.json`, the running sessions and whether each is busy or idle;
- each session's transcript (`~/.claude/projects/...jsonl`), read incrementally, for the model, tool
  calls, tokens, the last prompt and whether the last reply asked you something;
- the subagent transcripts next to it, for the gnomes;
- the Claude desktop app's own metadata for each session
  (`%LOCALAPPDATA%\Claude-Data\…\claude-code-sessions\…\local_….json`), only for which session started
  which (`spawnedFrom`) and its pull requests (`prs`). That file is not documented and has only been
  seen on Windows; without it every session is simply its own gallery off the main shaft, with no PRs.

The usage meters and the ledger read every reply in the transcripts of the last 7 days (subagents
included), every 30 seconds, picking up where they left off in each file.

## The chat

The chat panel reads the same transcripts (`/api/chat`), only while the panel is open, keeping the latest
400 messages. A session that is not running is found by its id among `~/.claude/projects/*/<id>.jsonl`
(only a session id is taken, never a path) and read the same way, read-only. A finished Edit or Write shows how many lines it added
and removed; its diff comes from the patch Claude Code keeps with the result (`structuredPatch`), served
by `/api/chat/patch` only when you open it. Any other call's result (the `tool_result` Claude got back,
at most 16 KB of it: the first 4 KB and the end) is kept the same way and served by `/api/chat/output`.
The base64 images in a result are kept apart (for the latest 60 calls that returned any) and served by
`/api/chat/image`, like the pictures in your prompts. A `show_widget` call (the Claude app's inline charts
and diagrams) keeps its HTML or SVG, served by `/api/chat/widget` as a page of its own: its
`Content-Security-Policy` makes it a sandbox with no origin, so it can't reach Dwarfwatch's API or the page
around it, and lets it load only from the CDNs the Claude app allows widgets, with no other network
access. The page gives it the CSS variables, classes, Tabler icons and `sendPrompt()` the app gives
widgets, in the chat's dark colours, and posts its height up to the chat.

The task list comes with the chat, worked out from the calls that change it once each went through: the
CLI's `TaskCreate` and `TaskUpdate` (and the older `TodoWrite`), and the Claude desktop app's
`update_plan` and `wrap_up`. Those tools' inputs are not documented as a format, so a change to them could
leave the list behind; the tests pin down what is understood.

## Sessions Dwarfwatch runs

Sessions started or continued from **＋ New session** run through the Claude Code CLI in its stream-json
mode (`claude -p --input-format stream-json --output-format stream-json`). Your messages go to its stdin;
it writes its transcript and session file like any session, so it shows up as a dwarf and the chat panel
reads it as usual.

With `--permission-prompt-tool stdio` the CLI asks Dwarfwatch, over the same pipes, before it uses a tool
you have not allowed, and hands over Claude's questions (`AskUserQuestion`) and the end of planning
(`ExitPlanMode`, with the plan) the same way. An approved plan is answered with a `setMode` permission
update, which switches the session to the mode you picked. That is what the
Agent SDK uses, but it is not documented on its own, so a CLI update could change it. For an Edit or Write,
the server reads the file as it is now to show the change as a diff (the line diff is the one from
[MRAkdown](https://github.com/MtnGoatDK/MRAkdown)).

Right after it starts a session, Dwarfwatch sends the CLI an `initialize` control request, as the Agent SDK
does, and keeps the commands in its answer (name, description, argument hint, aliases) for the chat's
suggestions, served by `/api/chat/commands` when you first type a **/**. Of the rest of
that answer (it also names the logged-in account) only the list of models is kept, in memory, for the thinking
budget below. A CLI that doesn't answer it just means no suggestions.

Replies show as they are written thanks to the CLI's `--include-partial-messages`: it sends the API's stream
events as `stream_event` lines (`content_block_start`, `content_block_delta` with a `text_delta`,
`content_block_stop`), and each finished block again as an `assistant` message, with the `uuid` the
transcript files it under. The server keeps the text block being written (not a subagent's, which carry a
`parent_tool_use_id`) and sends it with `/api/chat` as `live`; once the transcript has that `uuid`, the block
is an ordinary message and `live` goes, so it is never shown twice or missing for a moment. A turn stopped
halfway drops it. While such a session works, the chat asks for `/api/chat` four times a second instead of
once. Like the suggested reply, the flag is passed from Claude Code 2.1.314 on.

Refused tool calls and model switches come from the transcript, not the CLI's stream, so they work for every
session. A refused call is a tool result with `is_error` whose text starts "Permission for this … was denied
by …" (the auto mode classifier, with a `Reason:`, or a built-in safety check); only that wording tells it
apart, so a CLI that words it differently shows the call as failed instead. A model switch or refusal is a
`system` entry with subtype `model_fallback`, `model_refusal_fallback`, `model_refusal_no_fallback` or
`model_consent_fallback`, shown with its `content`; `model_refusal_no_fallback` is written without text, so
the chat says the model refused (with `apiRefusalCategory` when there is one). The CLI's stream also has a
`permission_denied` message, which Dwarfwatch doesn't need for this.

When an API request fails and will be tried again, the CLI sends `{ type: 'system', subtype: 'api_retry',
attempt, max_retries, retry_delay_ms, error_status, error }`: `error_status` is null without an HTTP answer
(no connection), `error` is a cause such as `overloaded`, `rate_limit` or `server_error`. The server keeps the
latest for the session and sends it with the chat's control as `retry`, with the time left till the next try;
it goes when the API answers again (a `message_start` stream event or a reply), when the turn ends, or when
you send something. A turn that gives up ends with an error result, shown as before. The CLI sends these
without any flag.

Background tasks come from the CLI's system messages: `background_tasks_changed` with the whole set of live
background tasks whenever it changes (the one Dwarfwatch trusts for what is running), and per task
`task_started`, `task_progress` (a subagent's tokens, tool calls and latest tool), `task_updated` (a patch
with its status) and `task_notification` (it ended: completed, failed or stopped, with a summary). The server
keeps them per session and sends them with the chat's control as `tasks`, leaving out housekeeping tasks
(`ambient`) and tasks that never ran in the background. **Stop** sends `{ subtype: 'stop_task', task_id }`,
and **Output** `{ subtype: 'get_task_output', task_id }` (served by `/api/chat/task-output`), which answers
with the last 8 KB of a shell or Monitor task's output; the server takes out the terminal's escape sequences.
When a task ends, the CLI starts a turn by itself to tell Claude: the server counts the session as working
from that turn's first reply till its result. A shell command or subagent Claude waits on is reported (after
a few seconds) by `task_started` with `is_backgrounded: false`; the server sends those, while the session
works, as `foreground`. **Move to background** sends `{ subtype: 'background_tasks' }`, the terminal's Ctrl+B,
which sends all of them to the background (with `tool_use_id`, only that one, answering `backgrounded: false`
if it was not found): each such tool call returns at once, the turn goes on, and the task reports
`task_updated` with `is_backgrounded: true` and joins the background set. The CLI sends all this without any
flag; none of it is documented apart from the Agent SDK's types.

**Changes** asks the CLI for `{ subtype: 'get_workspace_diff' }` (served by `/api/chat/diff`), the git diff the
Claude app's diff view shows. The CLI picks the base: the merge base with the default branch (or the base
branch the session names) when the branch has commits beyond it, else the last commit; it answers
`{ diff: null }` outside a git repository or during a merge or rebase. Its answer has `stats`, a row per file
(`perFileStats`: path, lines added and removed, binary, untracked, `status`, and for a rename the plain
`newPath` and `previousPath`), the hunks per file (the same shape as an Edit's patch, so the chat draws them
the same way), the files too big for hunks (`skippedLarge`) or withheld by read rules (`restricted`), and
`source` (`working-tree` or `branch` with `baseBranch`). The CLI keeps it to 50 files and 1 MB a file, and
the server to 3,000 lines a file. The request is marked internal in the CLI's types, so it may change.

**MCP** asks the CLI for `{ subtype: 'mcp_status' }` (served by `/api/chat/mcp`), which lists each server with
its `status` (`connected`, `failed`, `needs-auth`, `pending` or `disabled`), `error`, `scope`, `serverInfo`,
`tools` and `config`. The config can hold a server's URL, headers and tokens, so the server passes on only its
`type`, never the rest. **Turn off** / **Turn on** send `{ subtype: 'mcp_toggle', serverName, enabled }`, which
the CLI saves in the folder's settings in `~/.claude.json` (`disabledMcpServers`), and **Reconnect**
`{ subtype: 'mcp_reconnect', serverName }`. The mark on the button comes from the `mcp_servers` list in the
CLI's `init` message and from the last `mcp_status`. **Sign in** sends `{ subtype: 'mcp_authenticate',
serverName }`, which answers as soon as the CLI has the sign-in page: `{ authUrl, requiresUserAction,
callbackExpected, callbackPort }`, or `requiresUserAction: false` when there is nothing to do. The CLI waits
on `localhost:callbackPort` for the browser to come back and then connects the server by itself; for a
claude.ai connector `authUrl` is its page on claude.ai and nothing comes back (`callbackExpected: false`).
Only an http(s) address goes to the page, which opens it. These requests are in the Agent SDK's types, not
documented on their own.

**Context** asks for `{ subtype: 'get_context_usage' }` (served by `/api/chat/context`), what `/context`
shows: `categories` (`name`, `tokens`, `kind`: `used`, `deferred`, `buffer` or `free`), `totalTokens`,
`maxTokens`, `percentage`, `autoCompactThreshold`, and per part `memoryFiles`, `mcpTools` (per tool, with
its server and whether it is loaded), `agents`, `skills` and `messageBreakdown`. The server passes on
names, paths and token counts only (MCP tools added up per server), never what the files say. **Rules** asks
for `{ subtype: 'list_permission_rules' }` (served by `/api/chat/rules`), what `/permissions` lists:
`state.rules` (`behavior`, `source`, `rule` as written, and `description`: `{ prefix, emphasis, suffix }`,
its plain-words reading), `workspaceDirectories` and `originalCwd`. A rule can hold characters that can't
be seen; the page shows them as `\u{..}`.

The **thinking budget** is `{ subtype: 'set_max_thinking_tokens', max_thinking_tokens }`: `0` turns thinking
off, a number is the budget (the CLI takes at least 1024) and `null` puts back the session's own. Newer
models ignore it: they think as much as the effort calls for, and the CLI answers "success" all the same. The
`models` in the CLI's answer to `initialize` say which (`supportsThinkingOff`), and the picker shows only where it
does something. Unlike effort, it has a request of its own and takes effect at once. It is saved with the session, and set again
with the same request when Dwarfwatch starts the session again. A **side question** (`/btw` in the box) is
`{ subtype: 'side_question', question, history: [{ question, response }] }`, which answers `{ response }`
from the conversation without adding to it, also while a turn runs; the page keeps the side questions
asked so far and sends them as `history`, so one can follow on from another.

Each message goes to the CLI with a `uuid` of its own, and the CLI reports what becomes of it as
`{ type: 'command_lifecycle', command_uuid, state }`: `queued`, `started`, `completed`, `cancelled`,
`discarded` or `refused`. A message the CLI reports queued and not yet started shows as waiting (the chat
gets them with the control as `queued`). **Edit** and **✕** send `{ subtype: 'cancel_async_message',
message_uuid }`, which answers `{ cancelled: true }` when it took the message out of the queue and `false`
when Claude had already started on it; the server then gives the page the message's text back. **Send now**
sends `{ subtype: 'interrupt', send_now: true, message_uuid }`, the terminal's send-now key: the CLI answers
`send_now: 'stopped'` (it stopped the turn, and the message runs next), `'delivering'` (it moved what the
turn waits on to the background, and the turn takes the message in) or `'nothing_waiting'`; nothing queued
is cancelled. A CLI without it (no `interrupt_send_now_v1` in its `init` capabilities) treats it as a
plain Stop, after which the queued message runs next all the same. The session counts as working again
when the CLI reports the message `started`, as the stopped turn has already sent its result. A CLI that
doesn't report these shows nothing waiting. A message the CLI discards or refuses is said as the session's
error. These are in the Agent SDK's types, not documented on their own.

The suggested reply comes from the CLI's `--prompt-suggestions true`: a second or so after a turn's result
it may send `{ type: 'prompt_suggestion', suggestion }`, which the server keeps for the session until you
send a message, and the chat shows as the box's placeholder. The CLI decides when it sends one (not after
the first turn, not in plan mode or near a rate limit, less often when they go unused). The flag is passed
only to Claude Code 2.1.314 and later, the version it was tried with, since an older CLI that doesn't know
it would refuse to start.

The **@** suggestions come from `/api/chat/files`: `git ls-files --cached --others --exclude-standard` in a
repository, else a walk of the folder that skips dependency and build folders, kept for 15 seconds. The
`@path` itself is Claude Code's own: the CLI attaches the file to the message.

An MCP server's question reaches Dwarfwatch the same way as a permission prompt, as an `elicitation`
control request with the form's schema (only the form kind is shown; anything else is refused as before).
The answer is checked against the schema and sent back as `{ action: 'accept', content }`, or
`{ action: 'decline' }`.

**Fork** and **Rewind** start the CLI with `--resume <session> --fork-session --session-id <new id>`, and for
a rewind also `--resume-session-at <the reply before your message>` (the CLI's resume-at option, which its
help doesn't list). The session itself is not touched. A rewind passes the server the uuid of your message
too; once the copy has started, the server sends the CLI `{ subtype: 'rewind_files', user_message_id, dry_run:
true }`, which answers with `canRewind`, `filesChanged`, `insertions` and `deletions` (or `canRewind: false`
and an `error`), and sends it again without `dry_run` when you choose Restore files. The CLI restores them
from its file checkpoints in `~/.claude/file-history/<session>/`, filed under each prompt's uuid (the
`file-history-snapshot` entries in the transcript), and a forked copy can use the copies of the session it
came from. In print mode the CLI only keeps and restores those copies with
`CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true`, so Dwarfwatch starts every session with it; without it the
answer is "File rewinding is not enabled." That variable and `rewind_files` are what the Agent SDK uses, not
documented on their own. Sessions also get the CLI's Artifact tools (`Artifact`, `ArtifactComments`,
`ArtifactData`: create, edit and read claude.ai artifacts), which print mode leaves off unless
`CLAUDE_CODE_ARTIFACT` is set, so Dwarfwatch sets it to `1` (an explicit `0` in its environment is kept).
Likewise the task tools (`TaskCreate` and the like), which the CLI leaves out for newer models unless
`CLAUDE_CODE_ENABLE_TODO_TOOLS` is set: Dwarfwatch sets it to `1`, for the chat's task list. For artifacts, the
docs say only that print mode has them off by default; the variable was found in the CLI (2.1.314). Names you give, and archived sessions, are kept in
`session-names.json` and `archived-sessions.json` next to the roster.

Before a session starts, the server checks the CLI (`/api/cli`): `claude --version` and
`claude auth status`, both local, kept for a minute. Only whether it was found, its version and whether
it is logged in are kept; the account that `auth status` also prints is never stored or sent on.

Starting and steering sessions runs code on your machine, so those requests are only accepted from
Dwarfwatch's own page: a custom header, our own origin and Host, and POST only.

A session started **In its own worktree** gets the CLI's `--worktree dw-<the first 8 characters of its id>`,
after `git rev-parse` has said the folder is in a git repository (the CLI refuses any other). The CLI then
reports the worktree as its folder (`cwd` in its `init` message), and Dwarfwatch keeps that folder for the
session, so a continue or a restart resumes it there, without `--worktree`.

Dwarfwatch keeps a list of the sessions it runs (`drivers.json`, next to the roster), written as they start,
change and finish turns, and resumes each one on its next start. The CLI only names headless sessions
after their folder ("dwarfwatch-3"), so Dwarfwatch names them from the first message at once, then asks
Haiku for a 3 to 6 word title in a one-off `claude -p` call (no tools, nothing saved, a few hundred tokens).
The names are kept in `session-names.json` next to the roster and also show in the list of sessions to
continue.

## The page and the server

The server serves the page and a small JSON API on `127.0.0.1` only:

- `index.html` is the page and the overlay's UI;
- `mine.js` is the canvas engine that draws the mine;
- `page-lib.js` holds the page's logic that needs no page (formatting, the order of the jump, how the chat
  is grouped, the Markdown renderer, the diffs), so the tests can run it too.

The overlay app (`overlay/`, WinForms + WebView2) shows the page with `?overlay=1`, starts the server in a
job object that ends it with the app, and talks to the page with web messages (the hotkey, the taskbar
badge, the docked chat's width).

Opening a session in the Claude desktop app uses the app's `claude://code/continue?session=...` link.
That link is not documented, so an app update could change it.

## Your data

Dwarfwatch itself sends nothing anywhere; sessions you start from it talk to Anthropic through the Claude
CLI, like any Claude Code session. The overlay keeps its window position and settings, and the server keeps
the dwarf roster, the ore, your day-and-night hours, the usage calibration, the session names and the list
of sessions it runs, in `%LOCALAPPDATA%\Dwarfwatch\` (`~/.local/share/Dwarfwatch` elsewhere). It used to
be called Agent Watch; data in an old `AgentWatch` folder is copied over on first start.
