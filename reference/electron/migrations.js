"use strict";
/* Ordered schema migrations.
 *
 * The rule: `schema.sql` is the canonical v1 schema and nothing else. Every
 * change after v1 is an entry in MIGRATIONS. `CREATE TABLE IF NOT EXISTS`
 * alone cannot upgrade an existing database — an added column is silently
 * skipped — which is why this file exists.
 *
 * Each migration:
 *   - runs inside a transaction
 *   - bumps PRAGMA user_version only after it succeeds
 *   - is a no-op when already applied (we compare against user_version)
 *
 * Existing Phase 1 databases report user_version = 0 but already contain the
 * v1 tables. v1 is written to be idempotent so those databases pass through it
 * untouched and land on v2 with their data intact.
 */

const fs = require("node:fs");
const path = require("node:path");

const MIGRATIONS = [
  {
    version: 1,
    name: "phase1-baseline",
    up(db){
      // Idempotent by construction (CREATE TABLE IF NOT EXISTS throughout), so
      // this is safe on both a fresh file and an existing Phase 1 database.
      //
      // Connection pragmas are stripped: journal_mode and synchronous cannot be
      // set inside a transaction, and they are connection settings rather than
      // schema anyway — open() owns them now.
      const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8")
        .split("\n")
        .filter(line => !/^\s*PRAGMA\s/i.test(line))
        .join("\n");
      db.exec(sql);
    }
  },

  {
    version: 2,
    name: "remediation-provenance-messages-blobs",
    up(db){
      /* ---- event: monotonic sequence + survive project deletion ----------
         Two changes to one table, so one rebuild:
           1. `seq INTEGER PRIMARY KEY AUTOINCREMENT` gives a total order that
              millisecond timestamps cannot. AUTOINCREMENT also guarantees ids
              are never reused, which matters if this ever becomes a sync
              cursor.
           2. The FK to project is dropped. `ON DELETE CASCADE` there meant
              deleting a project destroyed its own history — the exact thing
              the event table exists to prevent. project_id is kept as a plain
              value, the same way node_id and edge_id already are.            */
      db.exec(`
        CREATE TABLE event_v2 (
          seq         INTEGER PRIMARY KEY AUTOINCREMENT,
          id          TEXT NOT NULL UNIQUE,
          project_id  TEXT NOT NULL,   -- deliberately NOT a foreign key
          node_id     TEXT,
          edge_id     TEXT,
          kind        TEXT NOT NULL,
          actor       TEXT NOT NULL DEFAULT 'user',
          payload     TEXT NOT NULL DEFAULT '{}',
          at          INTEGER NOT NULL
        );
      `);
      // Preserve original insertion order when backfilling seq.
      db.exec(`
        INSERT INTO event_v2 (id, project_id, node_id, edge_id, kind, actor, payload, at)
        SELECT id, project_id, node_id, edge_id, kind, actor, payload, at
        FROM event ORDER BY at ASC, rowid ASC;
      `);
      db.exec(`DROP TABLE event;`);
      db.exec(`ALTER TABLE event_v2 RENAME TO event;`);
      db.exec(`CREATE INDEX event_seq  ON event(project_id, seq DESC);`);
      db.exec(`CREATE INDEX event_time ON event(project_id, at DESC);`);
      db.exec(`CREATE INDEX event_node ON event(node_id, seq DESC);`);

      /* ---- node: chat provider/model + an explicit home for a summary ----
         `summary` is its own column rather than another key inside `context`
         precisely so an AI-written summary can never be mistaken for the
         context the researcher wrote by hand. messages ≠ context ≠ summary. */
      db.exec(`ALTER TABLE node ADD COLUMN provider TEXT;`);
      db.exec(`ALTER TABLE node ADD COLUMN model    TEXT;`);
      db.exec(`ALTER TABLE node ADD COLUMN summary  TEXT;`);

      /* ---- messages get their own table ---------------------------------
         Not a JSON array on the node: that breaks pagination, per-message
         search, per-message provenance, and append-without-rewrite. `seq` is
         per-chat and unique, so ordering never depends on timestamps.       */
      db.exec(`
        CREATE TABLE message (
          id          TEXT PRIMARY KEY,
          node_id     TEXT NOT NULL REFERENCES node(id) ON DELETE CASCADE,
          seq         INTEGER NOT NULL,
          role        TEXT NOT NULL,          -- system|user|assistant|tool, open-ended
          content     TEXT NOT NULL DEFAULT '',
          metadata    TEXT NOT NULL DEFAULT '{}',  -- citations, tool calls, provider echo
          created_at  INTEGER NOT NULL,
          UNIQUE(node_id, seq)
        );
      `);
      db.exec(`CREATE INDEX message_node ON message(node_id, seq);`);

      /* ---- node <-> blob association ------------------------------------
         Blobs are content-addressed, so one PDF attached to a paper, a chat
         and a note is stored once and referenced three times. `role` is free
         text so new kinds (attachment|source|preview|diagram|pdf|...) need no
         schema change. Deleting a node drops its associations, never the
         bytes — another node may still reference them.                      */
      db.exec(`
        CREATE TABLE node_blob (
          node_id     TEXT NOT NULL REFERENCES node(id) ON DELETE CASCADE,
          blob_id     TEXT NOT NULL REFERENCES blob(id),
          role        TEXT NOT NULL DEFAULT 'attachment',
          filename    TEXT,
          created_at  INTEGER NOT NULL,
          PRIMARY KEY (node_id, blob_id, role)
        );
      `);
      db.exec(`CREATE INDEX node_blob_blob ON node_blob(blob_id);`);

      /* ---- FTS: remember what was indexed --------------------------------
         fts5 'delete' on a contentless table only removes terms if it is given
         the ORIGINAL column values. The previous code passed empty strings, so
         nothing was removed and every title a node ever had stayed searchable
         forever. Storing the last indexed values makes a correct delete
         possible.                                                            */
      db.exec(`ALTER TABLE node_fts_map ADD COLUMN last_title   TEXT NOT NULL DEFAULT '';`);
      db.exec(`ALTER TABLE node_fts_map ADD COLUMN last_body    TEXT NOT NULL DEFAULT '';`);
      db.exec(`ALTER TABLE node_fts_map ADD COLUMN last_context TEXT NOT NULL DEFAULT '';`);

      // Existing indexes already contain stale terms and we cannot know the
      // original values, so rebuild from the node table.
      db.exec(`INSERT INTO node_fts(node_fts) VALUES('delete-all');`);
      db.exec(`DELETE FROM node_fts_map;`);
      const nodes = db.prepare(`SELECT id, title, body, context FROM node`).all();
      const insMap = db.prepare(
        `INSERT INTO node_fts_map(node_id, last_title, last_body, last_context)
         VALUES (?,?,?,?)`);
      const insFts = db.prepare(
        `INSERT INTO node_fts(rowid, title, body_text, context_text) VALUES (?,?,?,?)`);
      for (const n of nodes){
        const bodyText = [n.title, n.body, n.context].join(" ");
        const info = insMap.run(n.id, n.title, bodyText, n.context);
        insFts.run(Number(info.lastInsertRowid), n.title, bodyText, n.context);
      }
    }
  },

  {
    version: 3,
    name: "phase2a-settings",
    up(db){
      /* Local settings, main-process only. The AI API key lives here encrypted
         via Electron safeStorage (OS keychain / DPAPI) and is NEVER returned
         across the IPC bridge — the renderer can only ask whether one is
         configured. */
      db.exec(`
        CREATE TABLE setting (
          key         TEXT PRIMARY KEY,
          value       TEXT,
          encrypted   INTEGER NOT NULL DEFAULT 0,
          updated_at  INTEGER NOT NULL
        );
      `);

      /* Messages are searchable in their own right — a research conversation
         is where most of the text lives. Separate index from node_fts so chat
         search and node search can be ranked independently. */
      db.exec(`
        CREATE VIRTUAL TABLE message_fts USING fts5(
          content, content='', tokenize='porter unicode61'
        );
      `);
      db.exec(`
        CREATE TABLE message_fts_map (
          rowid       INTEGER PRIMARY KEY,
          message_id  TEXT NOT NULL UNIQUE,
          node_id     TEXT NOT NULL,
          last_content TEXT NOT NULL DEFAULT ''
        );
      `);
      db.exec(`CREATE INDEX message_fts_node ON message_fts_map(node_id);`);

      const msgs = db.prepare(`SELECT id, node_id, content FROM message`).all();
      const insMap = db.prepare(
        `INSERT INTO message_fts_map(message_id, node_id, last_content) VALUES (?,?,?)`);
      const insFts = db.prepare(`INSERT INTO message_fts(rowid, content) VALUES (?,?)`);
      for (const m of msgs){
        const info = insMap.run(m.id, m.node_id, m.content);
        insFts.run(Number(info.lastInsertRowid), m.content);
      }
    }
  },

  {
    version: 4,
    name: "phase2b-workspace-and-claude-sessions",
    up(db){
      /* Every project owns a filesystem workspace. Claude Code sessions for a
         project run with this as cwd, which is what makes "a chat in project A
         cannot touch project B's files" enforceable rather than aspirational. */
      db.exec(`ALTER TABLE project ADD COLUMN workspace_path TEXT;`);

      /* Research OS generates and owns the Claude session UUID, so the mapping
         never depends on parsing Claude's private session storage. A column
         rather than a JSON key because we look sessions up by it. */
      db.exec(`ALTER TABLE node ADD COLUMN claude_session_id TEXT;`);
      db.exec(`CREATE INDEX node_claude_session ON node(claude_session_id);`);

      /* File nodes are identified by their path within a project workspace.
         Unique per project so a watcher event can find-or-create without ever
         producing a duplicate node for the same logical file. */
      db.exec(`ALTER TABLE node ADD COLUMN rel_path TEXT;`);
      db.exec(`CREATE UNIQUE INDEX node_project_relpath
               ON node(project_id, rel_path) WHERE rel_path IS NOT NULL;`);
    }
  }
];

function currentVersion(db){
  return db.prepare(`PRAGMA user_version`).get().user_version;
}

/* Applies every migration above the database's current version, in order. */
function migrate(db, { log = () => {} } = {}){
  const applied = [];
  let from = currentVersion(db);

  for (const m of MIGRATIONS){
    if (m.version <= from) continue;

    // A table rebuild has to happen with foreign keys off, and that pragma
    // cannot be toggled inside a transaction — hence off, transact, on.
    db.exec(`PRAGMA foreign_keys = OFF`);
    db.exec("BEGIN IMMEDIATE");
    try {
      m.up(db);
      // PRAGMA takes no bind parameters; the value is an integer literal we control.
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec("COMMIT");
      applied.push(m.version);
      log(`migrated to v${m.version} (${m.name})`);
    } catch (err){
      try { db.exec("ROLLBACK"); } catch {}
      db.exec(`PRAGMA foreign_keys = ON`);
      throw new Error(`Migration v${m.version} (${m.name}) failed: ${err.message}`);
    }
    db.exec(`PRAGMA foreign_keys = ON`);
  }

  return { from, to: currentVersion(db), applied };
}

module.exports = { migrate, currentVersion, LATEST: MIGRATIONS[MIGRATIONS.length - 1].version };
