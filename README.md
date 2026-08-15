# Research OS

A visual, AI-native research workspace. Chats, notes, papers, files, diagrams,
hypotheses, experiments and findings form one interconnected, context-aware
research memory.

**Status: Phase 2B complete.** Claude Code runs as the AI worker *inside*
Research OS: sessions launch in the project workspace, query the graph over a
local MCP bridge, and the files they produce become nodes with provenance.

No API key. Claude Code authenticates with your Claude subscription.

## Getting started

**Prerequisites**

| | |
|---|---|
| **Node.js 24.18+** | Required. The app uses the built-in `node:sqlite` module, so there is **no native build step** — no `node-gyp`, no `electron-rebuild`. On older Node this will not run. |
| **npm 10+** | Ships with Node. |
| **[Claude Code](https://claude.com/claude-code)** | Optional for the UI, required for the AI features. Sign in once with `claude` — Research OS uses your existing subscription and never asks for an API key. |

```bash
git clone https://github.com/<your-username>/research-os.git
cd research-os
npm install
npm run dev
```

The Electron window opens against the Vite dev server on `:5273` with hot
reload. First launch creates an empty project and a SQLite database under your
OS application-data directory (see [Where your data lives](#where-your-data-lives)).

**Running the tests**

```bash
npm test                  # 233 tests, no network and no Claude Code needed
```

Two suites are kept out of `npm test` because they drive real processes and
spend a little of your Claude subscription. Run them deliberately:

```bash
node test/e2e-claude.js   # 23 acceptance tests against a real Claude Code session
node test/e2e-resume.js   # 19 tests for session resume and recovery
```

There is also a UI performance suite that attaches to a running window over the
DevTools protocol; see the comments at the top of `test/ui-perf.js`.

**Platform note.** Development and testing have been done on Windows 11. The
code paths are cross-platform and nothing is Windows-specific by design, but
macOS and Linux are currently unverified — reports welcome.

## Running it

```bash
npm run dev      # Vite + Electron together
```

Separately, if you want them in different terminals:

```bash
npx vite                # renderer on :5273
npx electron .          # desktop shell
```

Other targets:

| Command | What it does |
|---|---|
| `npm run build` | Production renderer bundle into `dist/` |
| `npm start` | Electron against the built bundle |
| `node scripts/inline-preview.mjs` | Single-file `preview.html` for UI review in a browser |

## Where your data lives

One SQLite file, on your machine, in Electron's `userData` directory:

```
%APPDATA%/research-os/research.db      (Windows)
~/Library/Application Support/research-os/research.db   (macOS)
```

Nothing is uploaded. There is no server. `⌘K → Reveal database file` opens it
in your file manager.

**Backing up:** the database runs in WAL mode, so recent writes live in
`research.db-wal`, not in `research.db`. Copying `research.db` alone can yield
an almost-empty file. Copy **all three** (`research.db`, `-wal`, `-shm`), or
close the app first — a clean shutdown checkpoints the WAL into the main file.

## Architecture

```
electron/main.js      Electron main. Owns the DB, exposes IPC. Seeds on boot.
electron/preload.js   The only bridge. contextIsolation on, no Node in renderer.
electron/db.js        Data layer. All SQL lives here.
electron/schema.sql   Canonical v1 schema.
electron/migrations.js Ordered migrations keyed on PRAGMA user_version.
electron/context.js   ContextBuilder — structured, provenance-tagged, per request.
electron/chat.js      Chat orchestration: persist -> context -> provider -> persist.
electron/secrets.js   API keys, encrypted via safeStorage. Never crosses IPC.
electron/ai/          Provider abstraction + Anthropic implementation (dormant).
electron/claude/      Claude Code session + orchestrator (the active AI path).
electron/mcp/server.js  Read-only, project-scoped MCP server Claude Code queries.
electron/workspace.js Project workspace resolution and containment.
electron/watcher.js   Workspace watcher -> file nodes + provenance.
electron/filetypes.js Extension -> node type, as data.

src/App.tsx           Shell: projects, panes, shortcuts, command palette.
src/Canvas.tsx        Infinite canvas. Pan/zoom, drag, marquee, linking, culling.
src/Inspector.tsx     Node detail + context editing (§25).
src/ChatPanel.tsx     Persistent chat view with windowed message loading.
src/ContextInspector.tsx  "What exactly is the AI seeing?" — inclusions and exclusions.
src/types.ts          Shared vocabulary. Node/rel types are data, not branches.
src/devBridge.ts      Dev-only in-memory stand-in when window.ros is absent.
```

### The four tables

Everything derives from these. They are not four features.

| Table | Holds | Powers |
|---|---|---|
| `project` | Name, status, structured project context | §2 project memory |
| `node` | Every research object, discriminated by `type` | §26 the graph |
| `edge` | Typed, directional, with `reason`/`summary` metadata | §10, §11, §13 |
| `event` | **Append-only.** Every mutation, with actor and before/after | §22, §29, §39, §40 |
| `blob` | Bytes, content-addressed by sha256 | Images, PDFs, ink masks |

The timeline, version history, provenance and "what did I do last week" are all
queries over `event`. Build one, get four. **`event` is never updated or
deleted** — there is deliberately no code path that does so.

### Design decisions worth keeping

**Blobs are separate from nodes.** A 20MB PDF must not be loaded to render a
card title. This is what makes 1000 nodes viable.

**Context is structured, not prose.** Each field is
`{value, sourceNodeIds, updatedAt, updatedBy}`. An opaque AI-written string
would destroy provenance (§39), so the shape forbids it.

**Node types are data.** `NODE_META` and `CONTEXT_FIELDS` are lookup tables.
Adding a node type is a one-line change, not a UI refactor (§26, §44).

**Seeding happens in main, not the renderer.** Two React StrictMode effect runs
racing to "create a default project if none exists" produces duplicates. Main
runs once. *(This was a real bug, found by inspecting the DB after first boot.)*

**Dragging is local until you drop.** Node position updates local state every
frame but writes to SQLite once, on commit, with `silent: true` so the timeline
isn't flooded with hundreds of "node moved" entries per drag.

**The canvas culls.** Only nodes intersecting the viewport (plus a margin) are
mounted. Cost tracks screen area, not graph size. The badge in the corner shows
`drawn / total` so regressions are visible rather than silent.

**`node:sqlite`, not `better-sqlite3`.** Electron 43 ships Node 24, which has
SQLite built in. No native module, no node-gyp, no electron-rebuild, no Windows
build tools. *Caveat: `node:sqlite` is flagged experimental in Node — it works,
but the API could shift in a future major version. Swapping to
`better-sqlite3` would be contained to `electron/db.js`.*

## What Phase 1 does and does not do

**Works now:** multiple projects · nine node types · typed edges with labels ·
infinite canvas with pan/zoom/drag/marquee · click-to-link · node inspector with
per-type context fields · project context inherited by the whole project ·
pinning · append-only timeline · full-text search · command palette ·
keyboard spawn shortcuts · viewport culling.

**Not yet:** no AI calls. Phase 1 is the substrate the context engine will read
from. The Inspector's context fields are exactly what Phase 2 will send to the
model — what you type there is what it gets.

The existing `bench.html` (photo → ink extraction → diagram) is untouched and
still runs standalone. It becomes a node type in Phase 5; its `extractInk` and
`sanitizeSvg` are the pieces that port over.

## Roadmap

| Phase | Scope |
|---|---|
| 1 ✅ | Projects, nodes, edges, persistence, canvas, contexts, timeline, search |
| 2A ✅ | Chat nodes, messages, ContextBuilder, provider abstraction, context transparency |
| 2B | Claude Code integration: workspaces, sessions, MCP bridge, selected context, file nodes, provenance |
| 2C | Promote-to-knowledge, AI-proposed findings/edges, @-references |
| 3 | Papers, PDFs, file nodes, file↔chat provenance |
| 4 | Graph filtering, minimap, auto-layout, grouping, focus mode |
| 5 | Diagram integration — port the ink pipeline in as a node type |
| 6 | Retrieval, semantic search, summaries, finding extraction, recap |
| 7 | Hypothesis/experiment tracking, evidence graphs, contradiction detection |

## Testing

The data layer has a standalone suite covering CRUD, edge constraints,
bidirectional neighbour lookup, the silent-vs-logged update split, FTS
indexing and reindexing, blob dedup, cascade deletes, and event retention.
It runs under plain Node — no Electron needed.


## Phase 2B: how Claude Code is wired in

```
Chat node --owns--> Claude session id (Research OS generates it)
     |
     +-- spawns: claude --print --input-format stream-json
     |                  --output-format stream-json --session-id <uuid>
     |                  --mcp-config <per-chat> --strict-mcp-config
     |           cwd = the project workspace
     |
     +-- MCP bridge (stdio, read-only, scoped to ONE project + ONE chat)
     |       research_get_selected_context   <- the primary tool
     |       research_get_project_context / chat_context / node / search / ...
     |
     +-- workspace watcher -> file nodes -> `created`/`modified` edges + events
```

**A node's description is its canonical context.** Selecting a paper, a
notebook and a prior chat as context for a new chat stores *references*
(`selected_context` edges); their descriptions are resolved at read time. Edit
the paper later and the next turn sees the new text — nothing is copied, so
nothing drifts.

**Two things that make file writes work**, both found by running the real thing
rather than reading docs:

1. The workspace path must be **canonical**. A Windows 8.3 short name does not
   match the long form Claude Code derives from its cwd, and every write is
   denied with a path-pattern error.
2. `--allowedTools` must list **both** the MCP tools and the workspace file
   tools. Listing only the MCP tools leaves Claude unable to write; listing
   none leaves the MCP tools denied. `Bash` is deliberately excluded, so shell
   attempts surface as denials in the chat.

`--dangerously-skip-permissions` is never used.

## Testing

```bash
npm test                  # 225 tests, no network, no Claude Code needed
node test/e2e-claude.js   # 23 acceptance tests against a REAL Claude Code session
```

The e2e suite is separate because it needs `claude auth login` and spends a few
turns of your subscription. It pins `model: "sonnet"` (override with
`E2E_MODEL`) because Claude Code's default model may be out of credits on your
plan — the orchestrator surfaces that as a readable error rather than a blank.
