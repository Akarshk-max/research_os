# Research OS

A desktop workspace for orchestrating AI agents on a visual canvas.

**Status: Phase 1 + connection lifecycle + session reconstruction.** Two things work, end to end and
for real: you explicitly **connect** Claude Code to Research OS (which drives
Claude Code's own login and never stores a credential), and a chat node on the
canvas *is* a Claude Code session, bound to a project directory, staying that
same session across restarts.

```
Project folder
     │
     ├── [Chat A] ── Claude session A
     ├── [Chat B] ── Claude session B
     └── [Chat C] ── Claude session C
```

Everything else — context packaging, MCP, the knowledge graph, file
provenance, multiple providers — is deliberately not here yet. Phase 1 exists
to make the session model correct before anything is built on top of it.

## Getting started

| | |
|---|---|
| **Node.js 24+** | Required. The app uses the built-in `node:sqlite`, so there is no native build step — no `node-gyp`, no `electron-rebuild`. |
| **[Claude Code](https://claude.com/claude-code)** | Required for chats. Sign in once with `claude`; Research OS uses that login and never asks for an API key. |

```bash
npm install
npm run dev
```

`npm run dev` starts Vite and Electron together. `npm run build && npm start`
runs against the built bundle.

If `claude` is not on your PATH, point at it with `RESEARCH_OS_CLAUDE_PATH`.

## What it does

1. **Connect Claude Code.** Explicitly, once. Chat creation stays disabled
   until the connection is verified.
2. **Open a project folder.** Any directory on your machine. The path is what a
   project *is*; there is no separate managed workspace.
3. **`+ Chat`.** This starts a real Claude Code session in that directory, runs
   one short turn so Claude commits the conversation, and only then puts a node
   on the canvas.
4. **Click a node.** Its own session is resumed — never a new one.
5. **Quit and reopen.** Every node still maps to the session it always had.

Each node shows its Claude session id, because in this phase that id is the
thing being validated.

## Connecting Claude Code

Research OS does not authenticate to Anthropic. Claude Code owns its login, and
Research OS drives the CLI's own commands. **No password, OAuth token, refresh
token or API key is stored in the Research OS database** — the only thing kept
is whether you connected, and which account you connected as.

The distinction this is built around:

```
Claude Code is authenticated   !=   Research OS is connected
```

Signing into Claude Code in a terminal last week does not connect it to
Research OS. The app starts **Not connected** even when it can see a valid
login, and says so:

```
Claude Code
○ Not connected
Claude Code is signed in as you@example.com,
but it is not connected to Research OS yet.
[Connect Claude Code]
```

Linking another application to your Claude account is something you do on
purpose.

### What Connect does

1. Asks Claude Code whether it is already signed in.
2. If not, runs Claude Code's own `auth login` — the browser opens, you sign
   in, Claude Code stores the credential. Research OS never sees it. **If
   Claude Code is already signed in, no second login is forced.**
3. **Verifies** with one short real request. Being logged in is not the same as
   being allowed to run: an organisation that has disabled Claude Code
   subscription access still reports `loggedIn: true`.
4. Only then records the connection.

A connection that fails verification is not a connection. The state goes to
`error` with the real reason, and nothing is persisted.

```
disconnected -> connecting -> connected
                    |
                    +-------> error
```

### Restart, and switching accounts

On restart a previous connection is restored only if Claude Code is still
signed in **as the same account**. Otherwise you are back to Not connected with
a note saying why. A login is never performed silently.

To switch accounts, use **Disconnect & sign out of Claude Code** — Claude's own
login then runs again and lets you choose. Research OS never touches the
credential itself.

### Three CLI behaviours measured, not assumed

| Measured | Consequence |
|---|---|
| `claude auth status --json` exits **0 in both states** | The exit code is not a signal; `loggedIn` in the JSON is |
| `claude auth login` needs **no TTY**, opens the browser itself, prints a fallback URL, and stays running until the round-trip finishes | Electron can drive it directly; the URL is surfaced in case the browser did not open |
| `CLAUDE_CONFIG_DIR` relocates the whole credential store | Tests exercise the disconnected path without touching your real login |

Research OS never silently falls back to an API key. If `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` or a non-default `ANTHROPIC_BASE_URL` is present, that is
reported as a warning — never read, never stored, never removed, since it may
be deliberate.

## Reading Claude's session back

Research OS keeps **no second copy of the conversation**. A chat row holds a
session id and a working directory; the title, the messages, the branches, the
tool activity and the file provenance are all reconstructed on demand from the
log Claude Code already maintains:

```
<config>/projects/<encoded-cwd>/<session-id>.jsonl
```

Claude's files are only ever read, never written.

### The log is a tree, not a list

Conversations fork — a compaction, a rewind, a retry — so the file holds
branches that are no longer live beside the one that is. Three rules, each
measured rather than assumed:

| Rule | Why |
|---|---|
| Order by `parentUuid`, **never** by timestamp | 1,201 of 35,512 local records have a timestamp earlier than the record before them |
| `attachment` records are part of the chain | Excluding them manufactures orphans; including them gives zero across the corpus |
| Walk **up** from `last-prompt.leafUuid` | Walking down would have to guess which child continues the conversation |

That anchor can itself have children — the turn continued past it — so it is
followed forward to a real leaf. Abandoned branches are preserved and readable
on their own; the data layer knows where the conversation forked.

### One message, several records

A single assistant reply routinely occupies several records sharing one
`message.id`, and a message that issues two tool calls has the first
`tool_result` recorded *between* them:

```
assistant msg-A  tool_use      <- call 1
user      -      tool_result   <- result 1
assistant msg-A  tool_use      <- call 2, same message
```

So records are grouped by `message.id`, and a group closes only when a
*different* assistant message id appears. Grouping on adjacency alone splits one
reply in two; grouping on id alone could join distant turns.

### Titles

`custom-title` -> latest `ai-title` -> `last-prompt` -> `"Chat N"`. Both title
kinds are appended repeatedly as the session evolves, so the last of each is the
current one. Locally, 110 of 132 sessions carry a real title.

### File provenance

Derived from structured fields only — nothing is parsed out of prose.

| From | Gives |
|---|---|
| `Read.input.file_path` | READ |
| `Edit` / `NotebookEdit` | MODIFY |
| `Write.toolUseResult.type` | **CREATE** or **MODIFY** — Claude records which |
| `Bash` / `PowerShell` `.input.command` | EXECUTE |

Two rules keep this from inventing history:

- **A failed tool returns a STRING, not an object.** `is_error` and the value's
  shape are both checked before any structured read, so a failed `Write` never
  becomes a file operation that never happened.
- **A failed *command* still counts as EXECUTE**, flagged not-ok — `npm test`
  exiting 1 really did run. A failed *write* changed nothing. Real sessions
  forced that distinction.

Paths are canonicalised before comparison: Claude reports absolute paths but
does not normalise them, and one session referred to the same file by both its
8.3 short form and its long form.

### Live vs historical

| | Used for |
|---|---|
| **JSONL** | conversation, tree, branches, titles, past tool activity |
| **stream-json** | live assistant output, live tool calls and results |

The stream's `tool_use_result` is the same payload the log stores as
`toolUseResult`, so live provenance needs no access to Claude's private store.
Live events are held in memory only; the log stays authoritative, and the reader
cache is invalidated by file mtime and size.

### Open in Claude Code

`claude --resume <session-id>` in the chat's own directory, launched in a real
terminal — resume is cwd-scoped, and interactive Claude Code needs a TTY. A new
session is never created, and the undocumented `claude-cli://` deep link is
deliberately not used.

## How the session identity works

Claude Code writes a conversation to disk **only after a turn completes**. A
session id that was merely generated therefore cannot be resumed —
`--resume` exits with *"No conversation found with session ID"*.

Everything else follows from that one fact:

- **Creation runs a turn.** `create()` spawns Claude with `--session-id <uuid>`,
  sends one short identity message, waits for the result, closes stdin so
  Claude commits the conversation, and confirms the conversation exists. The
  chat row is written last. A chat node cannot exist without a resumable
  session, so there is no recovery path to get wrong.
- **`session_id` is `NOT NULL UNIQUE`.** "Chat A can never take Chat B's
  session" is a storage constraint, not a rule the code has to remember.
- **Opening only resumes.** If the session cannot be resumed you get an error
  saying so. A replacement session is never created silently.

Two behaviours were measured rather than assumed, and both shaped the code:

| Measured | Consequence |
|---|---|
| In `stream-json` input mode, `system/init` arrives only **after** the first user message | Nothing may wait for `init` before sending, or it deadlocks |
| `--resume <unknown-id>` fails in ~5s **before reading stdin** | A bad resume is detected without spending a turn |

## Architecture

```
app/main/index.js          Electron: window, database, shutdown
app/main/ipc.js            the renderer's entire capability surface
app/main/db.js             SQLite: project + chat. Two tables.
app/main/claude/locate.js  finding claude, and its conversation store
app/main/claude/auth.js    ClaudeAuth: status / login / verify — talks to the CLI
app/main/claude/connection.js  the Research OS connection state machine
app/main/claude/reader.js  Claude's session log, read and cached
app/main/claude/tree.js    records -> conversation tree, branches
app/main/claude/conversation.js  chain -> logical messages
app/main/claude/tools.js   tool events, provenance, path canonicalisation
app/main/claude/openin.js  resume this session in a terminal
app/main/claude/session.js one process, stream-json over stdio
app/main/claude/manager.js create / open / send / close — owns the 1:1 rule
app/preload.js             contextBridge
app/renderer/ConnectionPanel.tsx  the four connection states
app/renderer/              React canvas
```

The renderer runs sandboxed with context isolation and no Node integration. It
cannot touch the filesystem or spawn anything; picking a folder is a native
dialog in the main process, and a path only enters the app when the user picks
it.

**Not used, on purpose:** PTY or terminal scraping, keyboard automation,
reading Claude's conversation JSONL as an API, `--dangerously-skip-permissions`,
and any API-key-based Anthropic integration.

### Data model

```sql
project(id, name, path UNIQUE, created_at, opened_at)
chat(id, project_id, title, provider, session_id UNIQUE, cwd, x, y, created_at)
setting(key, value, updated_at)   -- app state only; never a credential
```

## Testing

```bash
npm test               # 76 acceptance tests, offline, no Claude, ~13s
npm run test:e2e       # real Claude Code sessions
npm run test:electron  # 25 checks driving the real app over DevTools protocol
npm run test:connect   # 13 checks of the real Connect flow, throwaway config dir
```

`npm test` runs against `test/fake-claude.js`, a stand-in that reproduces the
three CLI behaviours the manager depends on — including that a conversation
only exists after a turn. That is what makes it cheap to assert the awkward
cases (resume failure, restart, concurrency) on every run.

The other three are opt-in because they drive real processes and spend a little
of your Claude subscription (one short turn per chat created).
`test:auth-flow` opens a real browser tab against a throwaway
`CLAUDE_CONFIG_DIR` and cancels; your real login is never touched.

### Known limitation on this machine

`node test/e2e-phase1.js` currently reports **21 passed, 0 failed, 3
unverified**. The three unverified checks are the ones that need Claude to
*answer*:

```
Your organization has disabled Claude subscription access for Claude Code
· Use an Anthropic API key instead, or ask your admin to enable access
```

Diagnosis: this is **not** a Research OS problem. The same 403 appears with the
standalone CLI and the desktop-bundled CLI, with a scrubbed environment and an
inherited one — four for four, including a plain terminal. `claude auth status`
reports `loggedIn: true` with `subscriptionType: "pro"`, while the account
profile says `claude_max`: the stored token predates the current subscription.

Since authentication now gates chat creation, `npm run test:e2e` will report
the access failure instead of creating sessions while the account is blocked.
Session identity itself stays fully covered by `npm test`, and was verified
against the real binary before the block was diagnosed (21 passed, 0 failed).

To fix, as the admin of your own organisation:

```bash
claude auth logout
```

```bash
claude auth login
```

Then check whether `subscriptionType` becomes `max`, and whether a turn
succeeds:

```bash
claude auth status
```

## `reference/`

The previous implementation (a graph model, MCP bridge, workspace watcher,
context builder) lives under `reference/`. It is kept for its hard-won
knowledge of the Claude Code integration and is **not** part of the build.
Phase 1 is a clean rebuild, not a refactor of it.
