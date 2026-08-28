"use strict";
/* Persistence for Phase 1. Two tables, no graph, no events, no migrations.
 *
 * The whole point of this file is one constraint:
 *
 *     chat.session_id  TEXT NOT NULL UNIQUE
 *
 * NOT NULL means a chat cannot exist without a real Claude Code session — the
 * row is only ever inserted after a session has been established. UNIQUE means
 * two chats sharing a session is a storage error, not something the
 * application has to remember not to do. Every "Chat A must never resume Chat
 * B's session" requirement reduces to that one line.
 *
 * `node:sqlite` is built into Node 24, so there is no native build step.
 */

const { DatabaseSync } = require("node:sqlite");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  -- absolute path to the user's own directory. UNIQUE so opening the same
  -- folder twice returns the same project rather than forking its chats.
  path        TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  opened_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT '',
  provider    TEXT NOT NULL DEFAULT 'claude-code',
  -- the Claude Code session UUID. Research OS names it, so the mapping never
  -- depends on parsing Claude's private session storage.
  session_id  TEXT NOT NULL UNIQUE,
  -- stored per chat rather than read from the project each time: a session's
  -- working directory is part of its identity, and resume must use the
  -- directory the session was created in even if the project later moves.
  cwd         TEXT NOT NULL,
  x           REAL NOT NULL DEFAULT 0,
  y           REAL NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS chat_project ON chat(project_id, created_at);

-- Small app-level state. Deliberately NOT a credential store: the only thing
-- kept here about Claude is whether the user connected it and to which
-- account. No password, token or key is ever written to this database.
CREATE TABLE IF NOT EXISTS setting (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
`;

function open(dbPath){
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(SCHEMA);
  return makeApi(db);
}

const now = () => Date.now();
const id = (prefix) => prefix + "_" + randomUUID().replace(/-/g, "").slice(0, 12);

function rowToProject(r){
  return r ? { id: r.id, name: r.name, path: r.path,
               createdAt: r.created_at, openedAt: r.opened_at } : null;
}

function rowToChat(r){
  return r ? { id: r.id, projectId: r.project_id, title: r.title, provider: r.provider,
               sessionId: r.session_id, cwd: r.cwd, x: r.x, y: r.y,
               createdAt: r.created_at } : null;
}

function makeApi(db){
  const q = {
    listProjects:   db.prepare(`SELECT * FROM project ORDER BY opened_at DESC`),
    getProject:     db.prepare(`SELECT * FROM project WHERE id = ?`),
    projectByPath:  db.prepare(`SELECT * FROM project WHERE path = ?`),
    insertProject:  db.prepare(`INSERT INTO project (id,name,path,created_at,opened_at)
                                VALUES (?,?,?,?,?)`),
    touchProject:   db.prepare(`UPDATE project SET opened_at = ? WHERE id = ?`),

    getSetting:     db.prepare(`SELECT value FROM setting WHERE key = ?`),
    setSetting:     db.prepare(`INSERT INTO setting (key, value, updated_at) VALUES (?,?,?)
                                ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                                               updated_at = excluded.updated_at`),
    delSetting:     db.prepare(`DELETE FROM setting WHERE key = ?`),

    listChats:      db.prepare(`SELECT * FROM chat WHERE project_id = ? ORDER BY created_at`),
    getChat:        db.prepare(`SELECT * FROM chat WHERE id = ?`),
    chatBySession:  db.prepare(`SELECT * FROM chat WHERE session_id = ?`),
    insertChat:     db.prepare(`INSERT INTO chat (id,project_id,title,provider,session_id,cwd,x,y,created_at)
                                VALUES (?,?,?,?,?,?,?,?,?)`),
    moveChat:       db.prepare(`UPDATE chat SET x = ?, y = ? WHERE id = ?`),
    renameChat:     db.prepare(`UPDATE chat SET title = ? WHERE id = ?`),
    deleteChat:     db.prepare(`DELETE FROM chat WHERE id = ?`),
    countChats:     db.prepare(`SELECT COUNT(*) AS n FROM chat WHERE project_id = ?`)
  };

  return {
    raw: db,
    close(){ try { db.close(); } catch {} },

    /* ------------------------------------------------------------ project */
    listProjects(){ return q.listProjects.all().map(rowToProject); },
    getProject(pid){ return rowToProject(q.getProject.get(pid)); },

    /* Opening a folder is idempotent: the same path is the same project. */
    openProject({ path: dir, name }){
      const abs = path.resolve(dir);
      const existing = q.projectByPath.get(abs);
      if (existing){
        q.touchProject.run(now(), existing.id);
        return rowToProject(q.getProject.get(existing.id));
      }
      const pid = id("prj");
      const t = now();
      q.insertProject.run(pid, name || path.basename(abs) || abs, abs, t, t);
      return rowToProject(q.getProject.get(pid));
    },

    /* ------------------------------------------------------------ setting */
    /* JSON in, JSON out. Callers must never put a credential in here; see the
       comment on the table. */
    getSetting(key){
      const row = q.getSetting.get(key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return null; }
    },
    setSetting(key, value){
      q.setSetting.run(key, JSON.stringify(value), now());
      return value;
    },
    clearSetting(key){ q.delSetting.run(key); },

    /* --------------------------------------------------------------- chat */
    listChats(projectId){ return q.listChats.all(projectId).map(rowToChat); },
    getChat(chatId){ return rowToChat(q.getChat.get(chatId)); },
    getChatBySession(sessionId){ return rowToChat(q.chatBySession.get(sessionId)); },
    countChats(projectId){ return q.countChats.get(projectId).n; },

    /* Called only after a session has actually been established. There is
       deliberately no way to insert a chat without a session id. */
    insertChat({ id: chatId, projectId, title, provider, sessionId, cwd, x, y }){
      if (!sessionId) throw new Error("A chat cannot be stored without a Claude Code session id.");
      q.insertChat.run(chatId, projectId, title || "", provider || "claude-code",
                       sessionId, cwd, x ?? 0, y ?? 0, now());
      return rowToChat(q.getChat.get(chatId));
    },

    moveChat({ id: chatId, x, y }){
      q.moveChat.run(x, y, chatId);
      return rowToChat(q.getChat.get(chatId));
    },
    renameChat({ id: chatId, title }){
      q.renameChat.run(title, chatId);
      return rowToChat(q.getChat.get(chatId));
    },
    /* Removes the Research OS record. Claude Code's own conversation is left
       alone — deleting a node here must not destroy the user's history. */
    deleteChat(chatId){
      const before = rowToChat(q.getChat.get(chatId));
      q.deleteChat.run(chatId);
      return before;
    }
  };
}

module.exports = { open, SCHEMA };
