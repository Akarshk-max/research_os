# Research OS — Engineering Progress Report

*Generated at the session-observability checkpoint. Every number in this document
was re-measured against the local corpus and the live test suite at the time of
writing; none are copied from earlier reports.*

---

# In One Minute

Research OS is a desktop app that makes a Claude Code session **interpretable
after the fact**. Claude Code is the execution engine and stays that way —
Research OS never runs a model, never edits your files, and never asks for an
API key. It reads what Claude Code already writes to disk and turns it into an
answerable account of what happened.

The interesting engineering is that Claude Code's session log is not a
transcript. It is an append-only **tree** of JSONL records with forks, retries
and compactions; timestamps run backwards on 4.2% of adjacent record pairs; one
assistant reply is spread across several records sharing a `message.id`; and a
message that issues several tool calls has the first result recorded *between*
the calls. Walking a single parent→child path — the obvious approach — silently
drops **26.9%** of retained records, because parallel tool calls are siblings.

There is a second problem: a live session emits `stream-json` events that carry
`uuid` but never `parentUuid`, while the JSONL carries structure but only after
a turn commits. Research OS reconciles the two on `uuid` and keeps five distinct
states, so it can say "Claude did this, but its own history has no record of it"
instead of guessing. That honesty is the product.

Today it reconstructs the conversation, the tools, and three deliberately
separate provenance categories — **files**, **searches**, **commands** — and
renders them as a chronological thread plus two index views. 307 unit tests and
97 Electron checks pass.

The next major challenge is **evidence depth**: you can currently see that
`npm test` ran and recorded output, but not what the output was. Tool results
reach 1.11 MB, so that needs an on-demand channel rather than a bigger snapshot.

---

## 1. What Research OS Is

Research OS is an Electron desktop app. A node on its canvas **is** a Claude
Code session — not a copy of one, not a wrapper around one.

```
Project folder
     │
     ├── [Chat A] ── Claude session A   (a real .jsonl on disk)
     ├── [Chat B] ── Claude session B
     └── [Chat C] ── Claude session C
```

Research OS stores only a session id and a working directory. The conversation,
titles, branches, tool activity and file provenance are **reconstructed on
demand** from the log Claude Code already maintains:

```
<claude-config>/projects/<encoded-cwd>/<session-id>.jsonl
```

Claude's files are opened read-only. Nothing is written back.

### Why it exists

When Claude Code works on a real task it may run dozens of tools. Afterwards the
scrollback is gone, and the questions that matter are unanswerable:

- Which files did it actually change, and did the change stick?
- What did it search for before deciding?
- Which commands failed?
- In what order did any of it happen?

The evidence exists — Claude Code writes it down. It is simply not in a shape a
person can interrogate.

### Why Claude Code remains the execution engine

Research OS deliberately does **not** re-implement the agent. It has no model
access, no API key path, no tool sandbox. Claude Code owns execution and owns
its own login. Research OS is an **observability and interpretation layer** over
the artifacts that execution leaves behind. That boundary is what makes the
project tractable: every fact it shows can be traced to a record Claude wrote.

---

## 2. Product Vision

For one session, a user should eventually be able to answer:

| Question | Today |
|---|---|
| What did I ask? | ✅ implemented |
| What did Claude answer? | ✅ implemented (plain text; no Markdown rendering) |
| What did Claude do? | ✅ implemented |
| What did Claude search for? | ✅ implemented |
| Which commands ran? | ✅ implemented |
| Which files were read / modified / created? | ✅ implemented |
| In what order? | ✅ implemented |
| What succeeded, what failed? | ✅ implemented |
| What is still uncertain? | ✅ implemented (explicit states) |
| What did a tool actually output? | ❌ planned |
| What branches occurred? | ⚠️ partial — listed, not visualised |
| What actually changed on disk? | ❌ planned |
| What changed in Git? | ❌ planned |

---

## 3. Current Architecture

```
                       Claude Code  (the execution engine)
                             │
              ┌──────────────┴───────────────┐
              │                              │
        stream-json                        JSONL
     (live, in-memory only)          (durable, append-only)
     carries uuid, no parent          carries the tree structure
              │                              │
              │                              ▼
              │                    ┌───────────────────┐
              │                    │  reader.js        │  parse + cache (mtime+size)
              │                    │  tree.js          │  records -> tree, branches
              │                    │  conversation.js  │  chain -> logical messages
              │                    │  tools.js         │  tool events, path canonicalisation
              │                    └─────────┬─────────┘
              │                              │
              └──────────────┬───────────────┘
                             ▼
                     ┌───────────────┐
                     │ reconcile.js  │   join on uuid -> 5 states
                     └───────┬───────┘
                             ▼
                   ┌─────────────────────┐
                   │   canonical.js      │   ONE semantic model
                   │  buildCanonicalSession
                   │  + provenance.js    │   files / searches / commands
                   └──────────┬──────────┘
                              │  IPC  chats:session  (identity-only push: session:updated)
                              ▼
                   ┌─────────────────────┐
                   │  sessionStore.mjs   │   one fetch per update, shared by all views
                   └──────────┬──────────┘
                              │
              ┌───────────────┼────────────────┐
              ▼               ▼                ▼
        thread.mjs      activity.mjs      files.mjs      ← pure view transforms
              │               │                │
           Thread         Activity           Files       ← React, presentation only
```

**Layer responsibilities**

| Layer | Does | Does not |
|---|---|---|
| `reader` | parse JSONL once, cache by mtime+size | interpret live state |
| `tree` | build the record tree, classify forks, choose the retained set | order by timestamp |
| `conversation` | group records into logical messages by `message.id` | flatten blocks to strings |
| `reconcile` | join live observations to committed records on `uuid` | invent structure from the stream |
| `canonical` | assemble one session object; project blocks; derive provenance | read files, touch IPC or the DB |
| `sessionStore` | one snapshot per chat, one listener, one revision guard | interpret anything |
| view transforms | choose words and shortening | decide what happened |

The renderer runs sandboxed: `contextIsolation: true`, `sandbox: true`,
`nodeIntegration: false`. It cannot touch the filesystem or spawn processes.

---

## 4. Claude Code Integration

Research OS never authenticates to Anthropic. It drives Claude Code's own CLI
commands and records only *whether* you connected and *which account* — never a
password, OAuth token, refresh token or API key.

```
Claude Code is authenticated   !=   Research OS is connected
```

Connecting runs Claude Code's own `auth login` if needed, then **verifies with
one short real request**, because being logged in is not the same as being
allowed to run (an organisation can disable Claude Code subscription access
while `loggedIn` still reports `true`). A connection that fails verification is
not recorded.

**Open in Claude Code** resumes the exact same session — `claude --resume
<session-id>` in the chat's own directory, or the desktop app's
`claude://resume?session=<uuid>` deep link. A new session is never created.

### Session identity

Claude Code writes a conversation to disk **only after a turn completes**, so a
freshly generated session id cannot be resumed. Everything follows from that:
creating a chat spawns Claude with `--session-id`, sends one short message,
waits, closes stdin so the conversation commits, and writes the chat row last.
`session_id` is `NOT NULL UNIQUE` — "chat A can never take chat B's session" is
a storage constraint, not a rule the code must remember.

---

## 5. stream-json + JSONL

Two sources, neither sufficient alone.

| | stream-json | JSONL |
|---|---|---|
| When | while a turn is running | after a turn commits |
| Carries `uuid` | yes, on 100% of events | yes |
| Carries `parentUuid` | **never** | yes |
| Lifetime | in-memory only | durable, append-only |
| Good for | live output, in-flight tools | conversation, tree, branches, titles |

**Live evidence** is what the process observed happening. **Committed evidence**
is what Claude durably recorded. They are not the same, and either can exist
without the other: a turn can be interrupted after a tool ran but before the
record commits.

Because the stream has no `parentUuid`, it can *never* be the source of
structure. Order always comes from the committed tree.

### The identity model

| Identifier | Means | Used for |
|---|---|---|
| `uuid` | **event identity** — one record | joining live to committed; React keys |
| `message.id` | **logical message grouping** — one API reply | merging the several records one reply occupies |
| `tool_use.id` | **the tool call** | keying the one entry per tool |
| `tool_result.tool_use_id` | **points back at its call** | attaching a result to its tool |

Getting these confused is how a UI shows one reply as a stack of fragments, or
one tool twice.

**Verified across the local corpus (154 sessions, 39,662 records, 212.9 MB):**

- Every conversation record (`assistant`, `user`, `attachment`, `system`) carries
  a `uuid`: **28,503 of them, 0 duplicates.**
- The 11,163 records without a `uuid` are all sidecar metadata — `last-prompt`,
  `ai-title`, `custom-title`, `queue-operation`, `mode` — never conversation
  nodes.
- **7,067 `tool_result` blocks, and every single one matches a `tool_use` id.**
  Zero orphan results. Only 4 calls of 7,071 (0.1%) have no recorded result.

---

## 6. Tree Reconstruction

### The problem

A Claude session log is a **tree**, not a list. Conversations fork — compaction,
rewind, retry — so a file holds branches that are no longer live beside the one
that is.

Three rules, each measured rather than assumed:

| Rule | Evidence |
|---|---|
| Order by `parentUuid`, **never** by timestamp | **1,300 of 30,748** adjacent record pairs (4.2%) have a timestamp earlier than the record before them |
| `attachment` records are part of the chain | excluding them manufactures orphans; including them gives zero |
| Walk **up** from `last-prompt.leafUuid` | walking down would have to guess which child continues the conversation |

### Why naive `parentUuid` traversal was insufficient

The obvious reconstruction — start at the active leaf and follow `parentUuid`
upward — produces a single root→leaf **path**. But when Claude issues several
tool calls in one message, their result records are **siblings**, not a chain.
A single path keeps the last sibling and silently discards the rest.

```
        assistant msg-A
        ├── tool_result t1     ← a single-path walk
        ├── tool_result t2        keeps only ONE of these
        └── tool_result t3
```

**Measured over the whole corpus: a single root→leaf walk retains 20,808
records, while the correct retained set is 28,478 — the naive walk drops 7,670
records, 26.9% of the conversation.**

### What `retainedNodes` does

The conversation is a retained **set**, not a path. `tree.js` classifies each
fork: a fork created by parallel tool activity is *retained in full*, while a
genuinely abandoned continuation (a rewind, a superseded branch) is excluded but
preserved and separately readable.

**Correctness guarantees**

- No record is duplicated (uuid-keyed).
- No parallel tool call is dropped.
- Abandoned branches never contaminate the live conversation.
- Ordering never depends on timestamps.
- The same file always produces the same reconstruction (verified: rebuilding
  the 10 largest sessions from a cold cache gives identical `contentHash`,
  identical timeline uuid order, identical tool order — 10/10).

---

## 7. Reconciliation

Live observations and committed records are joined **on `uuid`**. If the same
uuid appears in both, it is ONE event — not two.

| State | Meaning |
|---|---|
| `CONFIRMED` | observed live **and** present in Claude's log |
| `COMMITTED-ONLY` | in the log; this process never saw it live (e.g. written by another Claude Code window) |
| `OBSERVED-NONCOMMITTED` | really happened, but the turn ended without it committing |
| `TRANSIENT` | telemetry with no durable counterpart *by design* |
| `UNRESOLVED` | observed live, turn still open — not yet decided |

### Why the distinctions matter

`OBSERVED-NONCOMMITTED` is the one that earns the whole design. It means:
*Claude really did this, and Claude's own history has no record of it.* Calling
that "failed" would be false in one direction; calling it "confirmed" would be
false in the other. Research OS says exactly what it knows.

This is how the app avoids claiming that an observed operation definitely became
part of durable Claude history. The status shown to a user is derived from these
states by one rule, applied identically in every view:

```
isError                      -> FAILED        "failed"
OBSERVED-NONCOMMITTED        -> NOT_RECORDED  "not in Claude's history"
UNRESOLVED or pending        -> IN_FLIGHT     "in progress"
otherwise                    -> APPLIED       "confirmed"
```

A test asserts the renderer's copy of this rule agrees with the backend's for
all 20 combinations of its inputs, so the two cannot drift.

---

## 8. External Synchronization

Claude Code also runs outside Research OS — a terminal, the desktop app, another
window. Those writes land in the same session logs.

- `fs.watch` on the session **directory** (non-recursive) is a **latency
  optimisation only**.
- A **periodic scan** is the source of truth, because `fs.watch` is an OS hint
  that may silently drop events.
- Changes emit `session:updated` carrying **identity and revision only** — no
  content, no filesystem path — coalesced over a 120 ms window to merge bursts.
- The renderer answers by re-requesting the whole snapshot, so a local turn,
  live tool activity and an external write all travel one path.

**Currently supported:** appended records are picked up automatically; the
conversation updates without a click; no duplication, no reordering, no loss
(the snapshot is rebuilt from the tree, never patched).

**Not supported:** the log is treated as append-only. A session file that is
truncated or rewritten in place is not specially handled beyond the cache being
invalidated by mtime and size.

---

## 9. Canonical Session Model

`buildCanonicalSession()` is the single place a complete session is assembled.
It is pure: same inputs, same output, no filesystem, no IPC, no cache.

```
CanonicalSession
  ├── identity      chatId, sessionId, cwd, available
  ├── metadata      title (Claude's own), model, version, counts
  ├── timeline      logical messages in TREE order, with reconciliation state
  ├── tools         ONE entry per tool_use.id (live and committed merged)
  ├── telemetry     transient events, never conversation
  ├── branches      active leaf, abandoned branches, fork points
  ├── files         file provenance     ─┐
  ├── searches      Grep / Glob          ├─ three SIBLING categories
  ├── commands      Bash / PowerShell   ─┘
  ├── liveState     running / busy / starting
  ├── contentHash   stable hash of semantic content
  └── revision      monotonic, advances only when the hash changes
```

It is a **projection, not a copy**. Thinking blocks are reduced to their
existence and size — raw chain-of-thought never leaves the main process. Images
are reduced to a media type. Measured earlier, the naive conversation payload
reached 11 MB, of which 10.4 MB was base64 image data.

### Why `files ≠ searches ≠ commands`

This separation is the project's central honesty rule.

```
Grep("auth")  in  auth.js     does NOT prove   auth.js was read
Glob("**/*.ts")               does NOT prove   any match was opened
Bash("npm test")              does NOT prove   package.json changed
```

A search records *what Claude looked for*. A command records *what Claude ran
and its exit code* — the log never says which files a command touched. Only file
tools record a file operation. Collapsing these into "changed" would be
inventing history, so they are structurally separate arrays, and the test suite
asserts a Grep can never produce a file entry.

`revision` deserves a note: a hash is stable but unordered; a counter is ordered
but never stable. The counter advances **only when the hash changes**, giving a
value that is both stable across identical rebuilds and comparable so a late
snapshot cannot overwrite a newer one.

---

## 10. File Provenance

`canonical.files` is a **projection of `canonical.tools`**, not a second
derivation from the log. That is what makes a running Edit appear against its
file immediately, with a state that says how much is actually known.

| Source | Operation |
|---|---|
| `Read.input.file_path` | READ |
| `Edit` / `NotebookEdit` | MODIFY |
| `Write.toolUseResult.type` | **CREATE** or **MODIFY** — Claude records which |

Each operation carries a status (`APPLIED` / `FAILED` / `IN_FLIGHT` /
`NOT_RECORDED`) and evidence strength (`DIRECT` / `REPORTED`). One file appears
**once**, carrying every operation on it in order — a file read and later edited
shows both, and the read is not hidden because a later edit succeeded.

Two rules keep it from inventing history:

- **A failed tool returns a STRING, not an object.** `is_error` and the value's
  shape are both checked before any structured read, so a failed `Write` never
  becomes a file operation that never happened.
- **A failed *command* still counts as EXECUTE** — `npm test` exiting 1 really
  did run. A failed *write* changed nothing.

### What it does NOT know

This is important and deliberate:

> **"Claude emitted an Edit" does not mean the filesystem currently contains
> that change.**

Research OS reads Claude's log, never the disk. A file may have been changed
afterwards by you, by another tool, by a `git checkout`, or the edit may have
been reverted. Every status describes **Claude's record of its own action**, not
the current state of your filesystem. Filesystem truth is a planned milestone
(§18), not a current capability.

---

## 11. Search + Command Activity

| Category | Tools | Recorded |
|---|---|---|
| Searches | `Grep`, `Glob` | pattern, scope, mode, matched paths, truncation, status |
| Commands | `Bash`, `PowerShell` | full command text, exit status |

Search presentation is measured, not guessed: **44 of 48 real Greps ran in
`content` mode and returned no filename list at all**, only a count of matching
lines. Reporting that as "0 matches" would be false — it found lines and simply
did not list files. So content-mode Greps report *matching lines*, and only
file-listing modes report *files*.

Commands reach **18,558 characters** in the real corpus, so a command is
previewed with an expander, never dumped — and the full text is never discarded.

Matched paths stay attached to the **search**. They are never file entries.

---

## 12. Renderer / UI

What exists today:

- **Project picker** — open any directory; the path is what a project *is*.
- **Canvas** — draggable chat nodes. Each shows its Claude-derived title, a live
  status dot, and its session id.
- **Session inspector** — opens on a node, with four tabs.

| Tab | Shows |
|---|---|
| **Thread** | the conversation, chronologically, with tools inside the message that called them |
| **Activity** | searches and commands as two separately headed lists |
| **Files** | one row per file, with every operation and its status |
| **Branches** | abandoned branches, readable on their own |

Plus **Open in Claude Code** (desktop or terminal), Refresh, Stop, and a message
box that sends a turn to the live session.

The renderer is a pure view of the canonical session. It parses no streams,
merges no sources, and keeps no message history of its own — an earlier version
did, and showed every completed tool twice.

---

## 13. Thread Architecture

One thread item = one **logical message**, not one JSONL record.

| Record kind | Treatment |
|---|---|
| user (human) | rendered |
| assistant | rendered; records sharing a `message.id` merged into one |
| `tool_use` | rendered as a card **inside** its calling message |
| `tool_result` | **dropped** — the tool card carries its summary |
| resume-repair `meta` | rendered as a centered notice |
| attachment / system | dropped |

**Chronology is preserved.** Measured across 6,974 real assistant messages, a
text block appears *after* a `tool_use` in the same message **0 times** — so
rendering text then tools is not a reordering, it is the shape of the data.
Order across messages comes from tree order.

**Parallel tools stay grouped.** 4.5% of assistant messages carry more than one
tool (up to 8 in one message); they render as one turn with N cards, never as N
turns and never as a branch.

Each tool card shows: tool name, argument, status in the same vocabulary Files
and Activity use, a wall-clock timestamp, and lightweight result **availability**
(`14 lines`, `stdout`, `stderr`).

Argument shortening is chosen by what the argument *is* — a path keeps its tail,
a command keeps its head:

```
raw    : cd "C:/Users/Someone/Projects/app" && find . -name "*.md" | head
BEFORE : …Someone/Projects/app" && find . -name "*.md" | head     ← lost `cd`
AFTER  : cd "C:/Users/Someone/Projects/app" && find . -name "*.md" | head
```

The old shortener also showed a `Grep` as its *scope directory* rather than its
pattern, because it preferred the `path` input key over `pattern`.

### What the Thread does NOT expose

- **Full tool-result payloads.** You see `stdout`, never the output. Results
  reach **1.11 MB** (43.6 MB across 40 sessions; 58 results ≥ 100 KB) and the
  canonical session does not carry them at all.
- **Complete stdout / stderr.** Same reason.
- **Markdown.** Assistant text renders literally — `**bold**` and ``` fences
  appear as characters. Measured: 48.1% of assistant text blocks contain inline
  code, 46.5% bold, 22.8% headings, 18.8% fenced code. No Markdown renderer is
  present, and none is used for model output on purpose (see §19).
- **Thinking content.** Only a `thought` badge; reasoning never leaves the main
  process.

---

## 14. Performance

### The session store

`session:updated` is a broadcast. Previously every component that listened to it
answered by fetching the whole canonical session — the canvas fetched it to read
one string (`metadata.title`), the inspector fetched it to read everything. One
notification bought two identical IPC round-trips carrying the same payload, and
each kept its own revision guard, so the two copies could disagree.

`sessionStore.mjs` now owns one listener, one cached snapshot per chat,
in-flight de-duplication, a dirty flag (an update arriving mid-fetch refetches
exactly once), and the single revision guard.

**Measured** by instrumenting the main-process IPC handler and running an
identical Electron session twice:

| | before | after |
|---|---|---|
| `chats:session` calls over one run | 12 | 7 |
| minus the harness's own 3 direct calls | 9 | **4** |

A separate regression was caught and fixed during the thread work:
`toLocaleTimeString` builds an `Intl` formatter per call, costing **74.7 ms of
an 80.7 ms render** on the largest session. Caching one formatter per time zone
brought the full pass to **3.36 ms**.

### Remaining limitations (measured, not estimated)

Largest local session — 12.75 MB log, 5,204 records:

| | |
|---|---|
| canonical payload | **4.8 MB** |
| rebuild (warm cache) | 55 ms |
| JSON serialize | 20 ms |
| thread items mounted | **955 + 845 tool cards, no virtualization** |

`session:updated` coalesces at 120 ms, so during a live turn on a session this
size the main process spends a large fraction of its time rebuilding and
structured-cloning a 4.8 MB snapshot. This is the clearest scaling ceiling in
the system and is **not** solved.

---

## 15. Testing + Verification

Exact results at this checkpoint:

```
npm test              307 tests, 307 pass, 0 fail
npm run typecheck     clean (tsc)
npm run test:electron 97 checks, 97 pass, 0 fail
npm run build         clean (vite)
```

`npm test` is offline and needs no Claude account — it runs against
`test/fake-claude.js`, a stand-in reproducing the CLI behaviours the manager
depends on, including that a conversation exists only after a turn completes.

`npm run test:electron` drives the **real** Electron app over the DevTools
protocol, calling `window.ros.*` exactly as the UI does, against a throwaway
database and a throwaway `CLAUDE_CONFIG_DIR`.

### Invariants verified against the real corpus

154 sessions · 39,662 records · 212.9 MB:

| Invariant | Result |
|---|---|
| Duplicate uuids among conversation records | **0** of 28,503 |
| `tool_result` blocks matching a `tool_use` | **7,067 / 7,067**, zero orphans |
| Tool calls with no recorded result | 4 of 7,071 (0.1%) |
| Records a naive single-path walk would drop | **7,670 of 28,478 (26.9%)** |
| Adjacent pairs with a backwards timestamp | 1,300 of 30,748 (4.2%) |
| Cold-rebuild determinism (10 largest sessions) | **10/10** identical hash, order, tools |
| `buildToolRow` over 5,647 real tools | 0 threw, 0 over budget, 0 status disagreements |
| Sessions with a Claude-derived title | 152 of 154 |

Behavioural coverage in the suite includes tool/result pairing, tree
reconstruction invariants, live→committed transitions producing exactly one
entry, session isolation between chats, the store's one-update-one-fetch
property, and the rule that a Grep or a Bash can never create a file entry.

---

## 16. Completed Milestones

| Milestone | Status | Achieved |
|---|---|---|
| Phase 1 — session identity | **COMPLETE** | one node = one resumable Claude session, 1:1 and durable across restarts |
| Connection lifecycle | **COMPLETE** | explicit connect, real verification, no credential stored |
| Session reconstruction | **COMPLETE** | JSONL → tree → logical messages, titles, branches |
| Tree reconstruction fix | **COMPLETE** | parallel tool calls retained; 26.9% of records no longer dropped |
| Live/committed reconciliation | **COMPLETE** | five states, joined on uuid |
| Canonical session → renderer | **COMPLETE** | one model, one IPC surface, renderer became a pure view |
| Continuous thread (M7) | **COMPLETE** | one node, one session, one chronological thread |
| File provenance (9A) | **COMPLETE** | `files` projected from `tools`; honest statuses |
| Search provenance (9B) | **COMPLETE** | searches as their own category; never file entries |
| Files UI (9D-1) | **COMPLETE** | one row per file, operations in order |
| Activity UI (9D-2) | **COMPLETE** | searches + commands, separately headed |
| Naming + fetch dedup (9D-3) | **COMPLETE** | `canonical.commands`; one update → one fetch |
| Legible tool evidence (9E) | **COMPLETE** | status, timestamps, correct argument shortening, result availability |
| Branch visualisation | **PARTIAL** | branches are detected, listed and readable; no graph UI, and branch view bypasses the canonical path |
| Markdown rendering | **NOT STARTED** | |
| Tool-result inspection | **NOT STARTED** | |
| Filesystem / Git truth | **NOT STARTED** | |
| Virtualization | **NOT STARTED** | |

---

## 17. Current Limitations

Stated plainly:

1. **No tool output.** The single biggest interpretability gap.
2. **No Markdown.** Assistant text shows raw syntax.
3. **No virtualization.** ~1,800 nodes mount eagerly on the largest session.
4. **4.8 MB snapshots** re-sent on every update for large sessions.
5. **Branch rendering bypasses the canonical path** — the last place the
   renderer holds a second data model (raw `LogicalMessage[]` via a separate IPC
   call), and it renders branches without tools.
6. **No filesystem or Git truth.** Everything is Claude's record of its own
   actions.
7. **No subagent provenance.** `Task` tool calls appear as single tools; their
   internal work is not reconstructed.
8. **Not production-ready.** This is a working research prototype with strong
   test coverage — it has not been packaged, signed, cross-platform verified, or
   run by anyone other than its author.

---

## 18. Roadmap

*All items below are **planned**, not implemented.*

**Immediate**

1. **Branch rendering through the canonical path** — remove the renderer's last
   second data model; make branches a presentation concern.
2. **Tool-result inspection** — an on-demand IPC channel fetching one result by
   `tool_use.id`, with size caps and truncation. Never in the snapshot.

**Medium term**

3. **Markdown rendering** for assistant text, with a safe renderer (no raw HTML).
4. **Virtualization** of the thread, plus incremental snapshots so a 4.8 MB
   payload is not re-sent per update.
5. **Branch visualisation** — the fork graph, navigable.

**Long term**

6. **Filesystem truth** — compare Claude's claims against the disk, so "Claude
   edited it" can become "and the file still contains that change".
7. **Git evidence** — tie a session to commits, diffs and branch state.
8. **Attachments / artifacts** — images and generated files as first-class.
9. **Subagent provenance** — reconstruct `Task` sub-sessions as nested sessions.

---

## 19. Architecture Principles

These are the rules the codebase actually enforces:

1. **Never invent facts.** Every displayed fact traces to a record Claude wrote.
2. **One interpretation.** There is exactly one place a session is assembled.
   The renderer presents; it does not decide.
3. **Distinguish the four non-equivalent facts** — intent, operation, result,
   effect. Most UIs collapse them into "done".
4. **Files ≠ searches ≠ commands.** Structurally separate, not a rule to
   remember.
5. **Measure, don't assume.** Every constant traces to a corpus measurement.
6. **Order from structure, never from time.** 4.2% of timestamps are backwards.
7. **Identity is `uuid`.** The same uuid observed and committed is one event.
8. **Project, don't copy.** Thinking and image payloads never leave the main
   process.
9. **No unsafe rendering.** No `dangerouslySetInnerHTML` for model or tool
   output; tool arguments are untrusted text.
10. **Claude Code owns execution and its own credentials.**

---

## 20. How to Run

**Prerequisites**

| | |
|---|---|
| **Node.js 24+** | required — the app uses built-in `node:sqlite`, so there is no native build step (no `node-gyp`, no `electron-rebuild`) |
| **[Claude Code](https://claude.com/claude-code)** | required for chats. Sign in once with `claude`; Research OS uses that login and never asks for an API key |

```bash
npm install
```

```bash
npm run dev
```

`npm run dev` starts Vite and Electron together. For the built bundle:

```bash
npm run build && npm start
```

If `claude` is not on your `PATH`, point at it with the `RESEARCH_OS_CLAUDE_PATH`
environment variable.

**Commands**

| Command | What it does | Needs Claude? |
|---|---|---|
| `npm test` | 307 unit/acceptance tests, offline | no |
| `npm run typecheck` | TypeScript check | no |
| `npm run build` | Vite production build | no |
| `npm run test:electron` | 97 checks driving the real app over DevTools | no |
| `npm run test:e2e` | real Claude Code sessions | **yes** |
| `npm run test:connect` | the real Connect flow, throwaway config dir | **yes** |

The last two are opt-in: they drive real processes and spend a little of your
Claude subscription (one short turn per chat created). `test:connect` uses a
throwaway `CLAUDE_CONFIG_DIR`; your real login is never touched.

**Expected authentication behaviour.** The app starts **Not connected** even
when Claude Code is already signed in — linking another application to your
account is something you do on purpose. Chat creation stays disabled until the
connection is verified. If your organisation has disabled Claude Code
subscription access, `claude auth status` can report `loggedIn: true` while
turns still fail with a 403; Research OS surfaces that reason rather than
retrying.

---

## 21. Repository Structure

```
app/main/index.js              Electron: window, database, shutdown
app/main/ipc.js                the renderer's entire capability surface
app/main/db.js                 SQLite: project + chat + setting
app/main/claude/
  locate.js                    finding claude and its conversation store
  auth.js                      status / login / verify — talks to the CLI
  connection.js                the Research OS connection state machine
  reader.js                    Claude's session log, read and cached
  tree.js                      records -> tree, forks, retained set
  conversation.js              chain -> logical messages
  tools.js                     tool events, path canonicalisation
  observation.js               stream-json -> observations
  reconcile.js                 live + committed, joined on uuid
  canonical.js                 buildCanonicalSession, RevisionCounter
  provenance.js                files / searches / commands
  sessionwatch.js              external change detection
  session.js                   one process, stream-json over stdio
  manager.js                   create / open / send / close — the 1:1 rule
  openin.js                    resume this session in a terminal
app/preload.js                 contextBridge
app/renderer/
  App.tsx                      canvas, nodes, project picker
  ChatInspector.tsx            the four tabs
  ConnectionPanel.tsx          the connection states
  sessionStore.mjs             one snapshot per chat
  thread.mjs                   canonical -> thread items + tool rows
  activity.mjs                 canonical -> searches + commands
  files.mjs                    canonical -> file rows, status vocabulary
  types.ts                     the canonical contract
test/                          unit, acceptance, Electron smoke, e2e
docs/RESEARCH_OS_PROGRESS.md   this document
reference/                     the previous implementation, NOT built
```

`reference/` holds an earlier implementation (graph model, MCP bridge, workspace
watcher, context builder). It is kept for its hard-won knowledge of the Claude
Code integration and is **not part of the build**.

---

## 22. Current Status

Research OS reliably reconstructs and displays **what happened** in a Claude Code
session: the conversation, the tools, their order, their outcomes, and three
separate provenance categories — with explicit honesty about what is confirmed,
what failed, what is still running, and what Claude did without recording.

It does not yet show **what any tool produced**, does not render Markdown, does
not scale to the largest sessions without a visible cost, and knows nothing about
your filesystem or Git.

The architecture — one canonical model, pure view transforms, structural
separation of categories, and measurement over assumption — is holding up. The
next milestone is closing the evidence-depth gap without breaking the payload
discipline that keeps the app responsive.

*Working research prototype. 307 unit tests and 97 Electron checks passing.
Not production-ready.*
