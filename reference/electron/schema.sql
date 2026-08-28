-- Research OS — persistent research state.
--
-- Four ideas carry the whole product:
--   node   : every research object, one table, discriminated by `type`
--   edge   : typed, directional relationships between them
--   event  : append-only log. Never updated, never deleted.
--   blob   : bytes (images, PDFs, ink masks) kept out of the node rows
--
-- The timeline (§22), versioning (§29), provenance (§39) and
-- "what did I do last week" (§40) are all queries over `event`. They are not
-- separate features and must not be built as such.

PRAGMA journal_mode = WAL;      -- survives a crash mid-write
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS project (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'active',
  -- structured project context (§2). JSON, not prose: every field carries its
  -- own source ids and timestamps so provenance survives (§39).
  context     TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,          -- chat|note|paper|file|diagram|hypothesis|experiment|finding|task
  title       TEXT NOT NULL DEFAULT '',
  -- type-specific payload. A discriminated union, validated in the renderer.
  body        TEXT NOT NULL DEFAULT '{}',
  -- local context (§5). Same shape rules as project.context.
  context     TEXT NOT NULL DEFAULT '{}',
  x           REAL NOT NULL DEFAULT 0,
  y           REAL NOT NULL DEFAULT 0,
  w           REAL NOT NULL DEFAULT 280,
  h           REAL NOT NULL DEFAULT 180,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  pinned      INTEGER NOT NULL DEFAULT 0,   -- §20 pinned context
  tags        TEXT NOT NULL DEFAULT '[]',
  status      TEXT,                          -- hypothesis: open|supported|rejected
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS node_project  ON node(project_id);
CREATE INDEX IF NOT EXISTS node_type     ON node(project_id, type);
CREATE INDEX IF NOT EXISTS node_updated  ON node(project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS edge (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  source_id   TEXT NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL REFERENCES node(id) ON DELETE CASCADE,
  rel         TEXT NOT NULL,
  metadata    TEXT NOT NULL DEFAULT '{}',   -- {reason, summary} — §10 provenance
  created_at  INTEGER NOT NULL
);

-- Neighbour lookup is the hot path: the context engine walks 1-hop and 2-hop
-- from the current node on every AI call, so both directions need an index.
CREATE INDEX IF NOT EXISTS edge_source ON edge(source_id);
CREATE INDEX IF NOT EXISTS edge_target ON edge(target_id);
CREATE UNIQUE INDEX IF NOT EXISTS edge_unique ON edge(source_id, target_id, rel);

-- Append-only. There is deliberately no UPDATE or DELETE path for this table.
CREATE TABLE IF NOT EXISTS event (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  node_id     TEXT,                     -- intentionally not FK: events outlive
  edge_id     TEXT,                     -- the objects they describe
  kind        TEXT NOT NULL,
  actor       TEXT NOT NULL DEFAULT 'user',   -- user|ai  (§30 transparency)
  payload     TEXT NOT NULL DEFAULT '{}',     -- {before, after, reason}
  at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS event_time ON event(project_id, at DESC);
CREATE INDEX IF NOT EXISTS event_node ON event(node_id, at DESC);

-- Bytes live here so node rows stay small and listable. Content-addressed, so
-- the same PDF attached twice is stored once.
CREATE TABLE IF NOT EXISTS blob (
  id          TEXT PRIMARY KEY,        -- sha256 of bytes
  project_id  TEXT,
  kind        TEXT NOT NULL,           -- image|pdf|svg|mask
  mime        TEXT NOT NULL,
  bytes       BLOB NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Global search (§24). Keyword now; semantic ranking layers on top later
-- without changing the callers.
CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
  title, body_text, context_text,
  content='', tokenize='porter unicode61'
);

-- fts5 external-content tables need explicit row mapping; we keep a side table
-- rather than content= so rebuilds stay simple.
CREATE TABLE IF NOT EXISTS node_fts_map (
  rowid      INTEGER PRIMARY KEY,
  node_id    TEXT NOT NULL UNIQUE
);
