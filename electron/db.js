"use strict";
/* Data layer. Runs in the Electron main process; the renderer never touches
   SQLite directly and never gets a file path — everything crosses via IPC.

   node:sqlite is built into Electron 43's Node 24, so there is no native
   module to compile and nothing to rebuild per Electron version. */

const { DatabaseSync } = require("node:sqlite");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { migrate, currentVersion, LATEST } = require("./migrations");

let db = null;

function open(dbPath, opts = {}){
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  // Schema is owned by migrations.js, not by an unconditional schema.sql run.
  migrate(db, opts);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

const now = () => Date.now();
const id  = (p) => p + "_" + randomUUID().replace(/-/g, "");
const J   = (v) => JSON.stringify(v ?? {});
const P   = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

/* ------------------------------------------------------------ transactions
   Compound mutations must be all-or-nothing: a node that exists with no
   creation event is a research object with no provenance, which is worse than
   no node at all.

   Nesting uses SAVEPOINTs so an inner helper can be transactional on its own
   and still compose. Boundaries are deliberately shallow and explicit — each
   public api.* method opens at most one. */
let txDepth = 0;
function tx(fn){
  const savepoint = txDepth > 0 ? `sp${txDepth}` : null;
  db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
  txDepth++;
  try {
    const result = fn();
    txDepth--;
    db.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
    return result;
  } catch (err){
    txDepth--;
    try {
      if (savepoint){ db.exec(`ROLLBACK TO ${savepoint}`); db.exec(`RELEASE ${savepoint}`); }
      else db.exec("ROLLBACK");
    } catch { /* rollback of an already-aborted tx is not itself an error */ }
    throw err;
  }
}

/* Rows cross IPC as plain objects with parsed JSON — the renderer should never
   be parsing storage encodings. */
function rowToNode(r){
  if (!r) return null;
  return {
    id: r.id, projectId: r.project_id, type: r.type, title: r.title,
    body: P(r.body, {}), context: P(r.context, {}),
    x: r.x, y: r.y, w: r.w, h: r.h,
    collapsed: !!r.collapsed, pinned: !!r.pinned,
    tags: P(r.tags, []), status: r.status,
    provider: r.provider ?? null, model: r.model ?? null, summary: r.summary ?? null,
    claudeSessionId: r.claude_session_id ?? null, relPath: r.rel_path ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at
  };
}

/* The slice of a node that counts as "research state" for history purposes.
   `body` is excluded on purpose: for a diagram node it can hold an ink mask or
   an SVG, and copying that into an event on every edit would bloat the log
   without telling you anything about the research. We record that body changed
   instead. Everything a researcher reasons about — title, status, context,
   provider/model, summary — is captured in full. */
/* A node's DESCRIPTION is its canonical short-form context (Phase 2B rule).
   One resolution order for every node type, so selecting a paper, a notebook,
   a chat or a hypothesis as context all work identically and no second
   description system is needed:

     context.description  ->  summary  ->  first non-empty context field

   Returns null rather than a placeholder when nothing has been written; the
   caller decides how to present "no description yet". */
function describeNode(n){
  if (!n) return null;
  const d = n.context?.description?.value;
  if (typeof d === "string" && d.trim()) return d.trim();
  if (typeof n.summary === "string" && n.summary.trim()) return n.summary.trim();
  for (const [, f] of Object.entries(n.context || {}))
    if (f && typeof f.value === "string" && f.value.trim()) return f.value.trim();
  return null;
}

function researchState(n){
  if (!n) return null;
  return {
    title: n.title, status: n.status, context: n.context,
    provider: n.provider, model: n.model, summary: n.summary
  };
}
const rowToEdge = (r) => r && ({
  id: r.id, projectId: r.project_id, sourceId: r.source_id, targetId: r.target_id,
  rel: r.rel, metadata: P(r.metadata, {}), createdAt: r.created_at
});
const rowToEvent = (r) => r && ({
  seq: r.seq, id: r.id, projectId: r.project_id, nodeId: r.node_id, edgeId: r.edge_id,
  kind: r.kind, actor: r.actor, payload: P(r.payload, {}), at: r.at
});
const rowToMessage = (r) => r && ({
  id: r.id, nodeId: r.node_id, seq: r.seq, role: r.role, content: r.content,
  metadata: P(r.metadata, {}), createdAt: r.created_at
});
const rowToProject = (r) => r && ({
  id: r.id, name: r.name, status: r.status, workspacePath: r.workspace_path ?? null,
  context: P(r.context, {}), createdAt: r.created_at, updatedAt: r.updated_at
});

/* ---------------------------------------------------------------- events
   Every mutation records one. This is the timeline, the audit trail, and the
   provenance record — one write path, so nothing can change without a trace. */
function logEvent({ projectId, nodeId = null, edgeId = null, kind, actor = "user", payload = {} }){
  db.prepare(
    `INSERT INTO event (id, project_id, node_id, edge_id, kind, actor, payload, at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(id("evt"), projectId, nodeId, edgeId, kind, actor, J(payload), now());
}

/* ------------------------------------------------------------------ FTS
   node_fts is a contentless fts5 table, which means its 'delete' command only
   removes terms when handed the ORIGINAL column values. Passing placeholders
   silently removes nothing, so every value a node ever held stays searchable.
   node_fts_map therefore stores the last indexed values purely so the delete
   can be issued correctly. */
function indexNode(n){
  const title = n.title ?? "";
  const bodyText = [title, JSON.stringify(n.body ?? {}), JSON.stringify(n.context ?? {})].join(" ");
  const ctxText = JSON.stringify(n.context ?? {});

  const existing = db.prepare(
    `SELECT rowid, last_title, last_body, last_context FROM node_fts_map WHERE node_id = ?`
  ).get(n.id);

  if (existing){
    db.prepare(`INSERT INTO node_fts(node_fts, rowid, title, body_text, context_text)
                VALUES('delete', ?, ?, ?, ?)`)
      .run(existing.rowid, existing.last_title, existing.last_body, existing.last_context);
    db.prepare(`INSERT INTO node_fts(rowid, title, body_text, context_text) VALUES (?,?,?,?)`)
      .run(existing.rowid, title, bodyText, ctxText);
    db.prepare(`UPDATE node_fts_map SET last_title=?, last_body=?, last_context=? WHERE rowid=?`)
      .run(title, bodyText, ctxText, existing.rowid);
  } else {
    const info = db.prepare(
      `INSERT INTO node_fts_map(node_id, last_title, last_body, last_context) VALUES (?,?,?,?)`
    ).run(n.id, title, bodyText, ctxText);
    db.prepare(`INSERT INTO node_fts(rowid, title, body_text, context_text) VALUES (?,?,?,?)`)
      .run(Number(info.lastInsertRowid), title, bodyText, ctxText);
  }
}

/* Removing a node has to remove its FTS row too, not just the map entry —
   otherwise the index grows without bound. */
function unindexNode(nodeId){
  const existing = db.prepare(
    `SELECT rowid, last_title, last_body, last_context FROM node_fts_map WHERE node_id = ?`
  ).get(nodeId);
  if (!existing) return;
  db.prepare(`INSERT INTO node_fts(node_fts, rowid, title, body_text, context_text)
              VALUES('delete', ?, ?, ?, ?)`)
    .run(existing.rowid, existing.last_title, existing.last_body, existing.last_context);
  db.prepare(`DELETE FROM node_fts_map WHERE rowid = ?`).run(existing.rowid);
}

function indexMessage(m){
  const info = db.prepare(
    `INSERT INTO message_fts_map(message_id, node_id, last_content) VALUES (?,?,?)`
  ).run(m.id, m.nodeId, m.content);
  db.prepare(`INSERT INTO message_fts(rowid, content) VALUES (?,?)`)
    .run(Number(info.lastInsertRowid), m.content);
}

/* Messages cascade with their chat node, so their index rows must go too. */
function unindexMessages(nodeId){
  const rows = db.prepare(
    `SELECT rowid, last_content FROM message_fts_map WHERE node_id = ?`).all(nodeId);
  for (const r of rows){
    db.prepare(`INSERT INTO message_fts(message_fts, rowid, content) VALUES('delete', ?, ?)`)
      .run(r.rowid, r.last_content);
  }
  db.prepare(`DELETE FROM message_fts_map WHERE node_id = ?`).run(nodeId);
}

/* --------------------------------------------------------------- projects */
const api = {
  listProjects(){
    return db.prepare(`SELECT * FROM project ORDER BY updated_at DESC`).all().map(rowToProject);
  },

  createProject({ name, context = {}, workspacePath = null }){
    return tx(() => {
      const p = { id: id("prj"), name, status: "active", context, workspacePath,
                  createdAt: now(), updatedAt: now() };
      db.prepare(`INSERT INTO project (id,name,status,context,workspace_path,created_at,updated_at)
                  VALUES (?,?,?,?,?,?,?)`)
        .run(p.id, p.name, p.status, J(p.context), p.workspacePath, p.createdAt, p.updatedAt);
      logEvent({ projectId: p.id, kind: "project_created", payload: { name } });
      return p;
    });
  },

  /* Projects can be removed, but their history cannot: `event` has no foreign
     key to project precisely so the record of what was done survives. */
  deleteProject(projectId){
    return tx(() => {
      const p = rowToProject(db.prepare(`SELECT * FROM project WHERE id=?`).get(projectId));
      if (!p) return null;
      for (const n of api.listNodes(projectId)){ unindexNode(n.id); unindexMessages(n.id); }
      logEvent({ projectId, kind: "project_deleted", payload: { name: p.name } });
      db.prepare(`DELETE FROM project WHERE id=?`).run(projectId);
      return p;
    });
  },

  updateProject({ id: pid, name, status, context, workspacePath, actor = "user", reason }){
    return tx(() => {
      const before = rowToProject(db.prepare(`SELECT * FROM project WHERE id=?`).get(pid));
      if (!before) throw new Error("No such project: " + pid);
      const next = {
        name: name ?? before.name,
        status: status ?? before.status,
        context: context ?? before.context,
        workspacePath: workspacePath ?? before.workspacePath
      };
      db.prepare(`UPDATE project SET name=?, status=?, context=?, workspace_path=?,
                  updated_at=? WHERE id=?`)
        .run(next.name, next.status, J(next.context), next.workspacePath, now(), pid);
      // §21: project context evolves — keep the prior value, don't overwrite history
      logEvent({ projectId: pid, kind: "project_updated", actor,
                 payload: { before: { name: before.name, status: before.status, context: before.context },
                            after:  next, reason } });
      return rowToProject(db.prepare(`SELECT * FROM project WHERE id=?`).get(pid));
    });
  },

  /* ------------------------------------------------------------- nodes */
  listNodes(projectId){
    return db.prepare(`SELECT * FROM node WHERE project_id=? ORDER BY created_at`)
             .all(projectId).map(rowToNode);
  },

  getNode(nodeId){
    return rowToNode(db.prepare(`SELECT * FROM node WHERE id=?`).get(nodeId));
  },

  createNode(n){
    return tx(() => {
      const row = {
        id: id("nd"), projectId: n.projectId, type: n.type, title: n.title ?? "",
        body: n.body ?? {}, context: n.context ?? {},
        x: n.x ?? 0, y: n.y ?? 0, w: n.w ?? 280, h: n.h ?? 180,
        collapsed: false, pinned: false, tags: n.tags ?? [], status: n.status ?? null,
        provider: n.provider ?? null, model: n.model ?? null, summary: n.summary ?? null,
        claudeSessionId: n.claudeSessionId ?? null, relPath: n.relPath ?? null,
        createdAt: now(), updatedAt: now()
      };
      db.prepare(`INSERT INTO node
        (id,project_id,type,title,body,context,x,y,w,h,collapsed,pinned,tags,status,
         provider,model,summary,claude_session_id,rel_path,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?)`)
        .run(row.id, row.projectId, row.type, row.title, J(row.body), J(row.context),
             row.x, row.y, row.w, row.h, J(row.tags), row.status,
             row.provider, row.model, row.summary, row.claudeSessionId, row.relPath,
             row.createdAt, row.updatedAt);
      indexNode(row);
      logEvent({ projectId: row.projectId, nodeId: row.id, kind: "node_created",
                 actor: n.actor ?? "user",
                 payload: { type: row.type, title: row.title, after: researchState(row) } });
      return row;
    });
  },

  /* Position updates are high-frequency (every drag frame) and must not spam
     the event log — the caller passes silent:true while dragging and commits
     one event on drop. */
  updateNode(patch){
    return tx(() => {
      const before = api.getNode(patch.id);
      if (!before) throw new Error("No such node: " + patch.id);
      const f = (k, d) => patch[k] !== undefined ? patch[k] : d;
      const next = {
        title: f("title", before.title), body: f("body", before.body),
        context: f("context", before.context),
        x: f("x", before.x), y: f("y", before.y), w: f("w", before.w), h: f("h", before.h),
        collapsed: f("collapsed", before.collapsed), pinned: f("pinned", before.pinned),
        tags: f("tags", before.tags), status: f("status", before.status),
        provider: f("provider", before.provider), model: f("model", before.model),
        summary: f("summary", before.summary),
        claudeSessionId: f("claudeSessionId", before.claudeSessionId),
        relPath: f("relPath", before.relPath)
      };
      db.prepare(`UPDATE node SET title=?,body=?,context=?,x=?,y=?,w=?,h=?,
                  collapsed=?,pinned=?,tags=?,status=?,provider=?,model=?,summary=?,
                  claude_session_id=?,rel_path=?,updated_at=? WHERE id=?`)
        .run(next.title, J(next.body), J(next.context), next.x, next.y, next.w, next.h,
             next.collapsed ? 1 : 0, next.pinned ? 1 : 0, J(next.tags), next.status,
             next.provider, next.model, next.summary,
             next.claudeSessionId, next.relPath, now(), patch.id);

      const updated = api.getNode(patch.id);
      if (!patch.silent){
        indexNode(updated);
        const SEMANTIC = ["title","body","context","status","pinned","provider","model",
                          "summary","claudeSessionId","relPath"];
        const semantic = SEMANTIC.some(k => patch[k] !== undefined);
        logEvent({
          projectId: before.projectId, nodeId: patch.id,
          kind: semantic ? "node_updated" : "node_moved",
          actor: patch.actor ?? "user",
          // Full before/after of the research state, so "what did this
          // hypothesis say last Tuesday" is answerable by replaying events.
          payload: semantic
            ? { before: researchState(before), after: researchState(updated),
                bodyChanged: patch.body !== undefined, reason: patch.reason }
            : {}
        });
      }
      return updated;
    });
  },

  deleteNode(nodeId){
    return tx(() => {
      const n = api.getNode(nodeId);
      if (!n) return null;

      /* Edges vanish by cascade, which used to happen silently. Record each
         one first, with the cause, so "Chat A modified model.py" survives the
         deletion of Chat A. */
      const doomed = db.prepare(
        `SELECT * FROM edge WHERE source_id=? OR target_id=?`).all(nodeId, nodeId).map(rowToEdge);
      for (const e of doomed){
        logEvent({ projectId: e.projectId, nodeId: e.sourceId, edgeId: e.id,
                   kind: "edge_deleted",
                   payload: { rel: e.rel, sourceId: e.sourceId, targetId: e.targetId,
                              metadata: e.metadata, cause: "node_deleted", causeNodeId: nodeId } });
      }

      // Keep the record of what existed — the node goes, its history does not.
      logEvent({ projectId: n.projectId, nodeId, kind: "node_deleted",
                 payload: { type: n.type, title: n.title, before: researchState(n),
                            edgesRemoved: doomed.length } });

      unindexNode(nodeId);
      unindexMessages(nodeId);
      db.prepare(`DELETE FROM node WHERE id=?`).run(nodeId);
      return n;
    });
  },

  /* ------------------------------------------------------------- edges */
  listEdges(projectId){
    return db.prepare(`SELECT * FROM edge WHERE project_id=?`).all(projectId).map(rowToEdge);
  },

  createEdge({ projectId, sourceId, targetId, rel, metadata = {}, actor = "user" }){
    if (sourceId === targetId) throw new Error("A node cannot link to itself.");
    return tx(() => {
      const e = { id: id("eg"), projectId, sourceId, targetId, rel, metadata, createdAt: now() };
      try {
        db.prepare(`INSERT INTO edge (id,project_id,source_id,target_id,rel,metadata,created_at)
                    VALUES (?,?,?,?,?,?,?)`)
          .run(e.id, projectId, sourceId, targetId, rel, J(metadata), e.createdAt);
      } catch (err){
        if (String(err.message).includes("UNIQUE")) throw new Error("That link already exists.");
        throw err;
      }
      logEvent({ projectId, nodeId: sourceId, edgeId: e.id, kind: "edge_created", actor,
                 payload: { rel, sourceId, targetId, metadata } });
      return e;
    });
  },

  deleteEdge(edgeId){
    return tx(() => {
      const e = rowToEdge(db.prepare(`SELECT * FROM edge WHERE id=?`).get(edgeId));
      if (!e) return null;
      logEvent({ projectId: e.projectId, nodeId: e.sourceId, edgeId, kind: "edge_deleted",
                 payload: { rel: e.rel, sourceId: e.sourceId, targetId: e.targetId,
                            metadata: e.metadata, cause: "explicit" } });
      db.prepare(`DELETE FROM edge WHERE id=?`).run(edgeId);
      return e;
    });
  },

  /* Neighbours in both directions — the context engine's primary query. */
  neighbours(nodeId){
    const rows = db.prepare(
      `SELECT e.*, 'out' AS dir FROM edge e WHERE e.source_id = ?
       UNION ALL
       SELECT e.*, 'in'  AS dir FROM edge e WHERE e.target_id = ?`
    ).all(nodeId, nodeId);
    return rows.map(r => ({
      ...rowToEdge(r),
      dir: r.dir,
      otherId: r.dir === "out" ? r.target_id : r.source_id
    }));
  },

  /* ------------------------------------------------------------ events */
  /* Ordered by `seq`, not `at`. Timestamps collide inside a millisecond and
     give a non-deterministic order; seq is assigned atomically by SQLite and
     is never reused, so it is also a usable change-log cursor later. */
  timeline({ projectId, limit = 200, since = 0, afterSeq }){
    const rows = afterSeq !== undefined
      ? db.prepare(`SELECT * FROM event WHERE project_id=? AND seq > ?
                    ORDER BY seq ASC LIMIT ?`).all(projectId, afterSeq, limit)
      : db.prepare(`SELECT * FROM event WHERE project_id=? AND at >= ?
                    ORDER BY seq DESC LIMIT ?`).all(projectId, since, limit);
    return rows.map(rowToEvent);
  },

  /* Every recorded change to one node, oldest first — the raw material for
     "what did this hypothesis say last Tuesday". */
  nodeHistory({ nodeId, limit = 200 }){
    return db.prepare(`SELECT * FROM event WHERE node_id=? ORDER BY seq ASC LIMIT ?`)
             .all(nodeId, limit).map(rowToEvent);
  },

  /* ------------------------------------------------------------ search */
  search({ projectId, query, limit = 40 }){
    if (!query || !query.trim()) return [];
    // fts5 MATCH throws on unbalanced quotes / bare operators from a live
    // search box, so the query is quoted as a phrase-prefix rather than
    // passed through raw.
    const safe = query.replace(/"/g, '""');
    let rows;
    try {
      rows = db.prepare(
        `SELECT n.*, bm25(node_fts) AS score
         FROM node_fts f
         JOIN node_fts_map m ON m.rowid = f.rowid
         JOIN node n ON n.id = m.node_id
         WHERE node_fts MATCH ? AND n.project_id = ?
         ORDER BY score LIMIT ?`
      ).all(`"${safe}"*`, projectId, limit);
    } catch { return []; }
    return rows.map(r => ({ ...rowToNode(r), score: r.score }));
  },

  /* ---------------------------------------------------------- messages
     Messages live in their own table, not in node.body. A JSON array cannot
     be paginated, searched per-message, appended to without rewriting the
     whole row, or carry per-message provenance. `seq` is per-chat so ordering
     never depends on timestamps. */
  appendMessage({ nodeId, role, content = "", metadata = {}, actor }){
    return tx(() => {
      const node = api.getNode(nodeId);
      if (!node) throw new Error("No such node: " + nodeId);
      const next = (db.prepare(`SELECT COALESCE(MAX(seq),0) m FROM message WHERE node_id=?`)
                      .get(nodeId).m) + 1;
      const m = { id: id("msg"), nodeId, seq: next, role, content, metadata, createdAt: now() };
      db.prepare(`INSERT INTO message (id,node_id,seq,role,content,metadata,created_at)
                  VALUES (?,?,?,?,?,?,?)`)
        .run(m.id, nodeId, next, role, content, J(metadata), m.createdAt);
      indexMessage(m);
      logEvent({ projectId: node.projectId, nodeId, kind: "message_appended",
                 actor: actor ?? (role === "assistant" ? "ai" : "user"),
                 payload: { role, seq: next, chars: content.length } });
      return m;
    });
  },

  /* Ascending by seq. `afterSeq`/`beforeSeq` give forward paging for display
     and backward paging for building a token window from the newest end. */
  listMessages({ nodeId, limit = 200, afterSeq, beforeSeq }){
    if (beforeSeq !== undefined){
      const rows = db.prepare(
        `SELECT * FROM message WHERE node_id=? AND seq < ? ORDER BY seq DESC LIMIT ?`
      ).all(nodeId, beforeSeq, limit).map(rowToMessage);
      return rows.reverse();
    }
    return db.prepare(
      `SELECT * FROM message WHERE node_id=? AND seq > ? ORDER BY seq ASC LIMIT ?`
    ).all(nodeId, afterSeq ?? 0, limit).map(rowToMessage);
  },

  messageCount(nodeId){
    return db.prepare(`SELECT COUNT(*) c FROM message WHERE node_id=?`).get(nodeId).c;
  },

  /* Conversations hold most of a project's text, so they get their own index
     rather than being folded into node_fts — chat hits and node hits are
     ranked separately and mean different things. */
  searchMessages({ projectId, query, limit = 40 }){
    if (!query || !query.trim()) return [];
    const safe = query.replace(/"/g, '""');
    let rows;
    try {
      rows = db.prepare(
        `SELECT m.id, m.node_id, m.seq, m.role, m.content, m.created_at,
                n.title AS chat_title, bm25(message_fts) AS score
         FROM message_fts f
         JOIN message_fts_map fm ON fm.rowid = f.rowid
         JOIN message m ON m.id = fm.message_id
         JOIN node n ON n.id = m.node_id
         WHERE message_fts MATCH ? AND n.project_id = ?
         ORDER BY score LIMIT ?`
      ).all(`"${safe}"*`, projectId, limit);
    } catch { return []; }
    return rows.map(r => ({
      id: r.id, nodeId: r.node_id, seq: r.seq, role: r.role,
      content: r.content, createdAt: r.created_at, chatTitle: r.chat_title, score: r.score
    }));
  },

  /* --------------------------------------------------------- file nodes
     A file node is keyed by (project, relPath) so the watcher can always
     find-or-create. This is what makes a modification update the existing
     node instead of producing a duplicate. */
  findNodeByRelPath({ projectId, relPath }){
    return rowToNode(db.prepare(
      `SELECT * FROM node WHERE project_id = ? AND rel_path = ?`).get(projectId, relPath));
  },

  listFileNodes(projectId){
    return db.prepare(
      `SELECT * FROM node WHERE project_id = ? AND rel_path IS NOT NULL ORDER BY rel_path`
    ).all(projectId).map(rowToNode);
  },

  /* Filesystem provenance. Separate from node_updated so the timeline can
     distinguish "the researcher edited this description" from "Claude Code
     wrote to this file". */
  recordFileEvent({ projectId, nodeId, kind, payload = {}, actor = "ai" }){
    return tx(() => { logEvent({ projectId, nodeId, kind, actor, payload }); return true; });
  },

  /* ------------------------------------------------- selected context (§2B)
     The user picks arbitrary, heterogeneous nodes as context for a chat. We
     store a REFERENCE, never a copy: the node's description is resolved at
     build time, so editing Paper A later changes what future turns see. A
     copied description would drift silently, which is the failure this whole
     mechanism exists to prevent. */
  selectContext({ chatId, nodeId, actor = "user", reason }){
    const chat = api.getNode(chatId);
    if (!chat) throw new Error("No such chat: " + chatId);
    const target = api.getNode(nodeId);
    if (!target) throw new Error("No such node: " + nodeId);
    if (target.projectId !== chat.projectId)
      throw new Error("Cannot select context from a different project.");
    if (target.id === chat.id) throw new Error("A chat cannot be its own context.");
    return api.createEdge({ projectId: chat.projectId, sourceId: chatId,
                            targetId: nodeId, rel: "selected_context",
                            metadata: reason ? { reason } : {}, actor });
  },

  deselectContext({ chatId, nodeId }){
    const e = db.prepare(
      `SELECT id FROM edge WHERE source_id=? AND target_id=? AND rel='selected_context'`
    ).get(chatId, nodeId);
    return e ? api.deleteEdge(e.id) : null;
  },

  /* Resolved on demand — this is the anti-drift guarantee. */
  selectedContext(chatId){
    const rows = db.prepare(
      `SELECT n.* FROM edge e JOIN node n ON n.id = e.target_id
       WHERE e.source_id = ? AND e.rel = 'selected_context'
       ORDER BY e.created_at`
    ).all(chatId).map(rowToNode);
    return rows.map(n => ({ ...n, description: describeNode(n) }));
  },

  /* ------------------------------------------------------- pinned context
     Pinning is per-chat, so it cannot be the node-level `pinned` boolean —
     Paper B may be pinned into Chat A and irrelevant to Chat C. It is a normal
     graph edge with a reserved relationship, which means it needs no new table
     and shows up in the graph like any other link. */
  pinToChat({ chatId, nodeId, actor = "user" }){
    const chat = api.getNode(chatId);
    if (!chat) throw new Error("No such chat: " + chatId);
    const target = api.getNode(nodeId);
    if (!target) throw new Error("No such node: " + nodeId);
    if (target.projectId !== chat.projectId)
      throw new Error("Cannot pin a node from a different project.");
    return api.createEdge({ projectId: chat.projectId, sourceId: chatId,
                            targetId: nodeId, rel: "pinned_context", actor });
  },

  unpinFromChat({ chatId, nodeId }){
    const e = db.prepare(
      `SELECT id FROM edge WHERE source_id=? AND target_id=? AND rel='pinned_context'`
    ).get(chatId, nodeId);
    return e ? api.deleteEdge(e.id) : null;
  },

  /* ------------------------------------------------------------- blobs */
  putBlob({ projectId, kind, mime, bytes }){
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const hash = createHash("sha256").update(buf).digest("hex");
    const existing = db.prepare(`SELECT id, size FROM blob WHERE id=?`).get(hash);
    if (existing) return { id: hash, size: existing.size, deduped: true };
    db.prepare(`INSERT INTO blob (id,project_id,kind,mime,bytes,size,created_at)
                VALUES (?,?,?,?,?,?,?)`)
      .run(hash, projectId, kind, mime, buf, buf.length, now());
    return { id: hash, size: buf.length, deduped: false };
  },

  getBlob(blobId){
    const r = db.prepare(`SELECT id,mime,kind,bytes,size FROM blob WHERE id=?`).get(blobId);
    if (!r) return null;
    return { id: r.id, mime: r.mime, kind: r.kind, size: r.size,
             dataUrl: `data:${r.mime};base64,${Buffer.from(r.bytes).toString("base64")}` };
  },

  /* -------------------------------------------------- node <-> blob links
     Bytes are content-addressed and stored once; this table records who
     references them. Detaching one node never removes the bytes — another
     node may still point at them. */
  attachBlob({ nodeId, blobId, role = "attachment", filename = null, actor = "user" }){
    return tx(() => {
      const node = api.getNode(nodeId);
      if (!node) throw new Error("No such node: " + nodeId);
      if (!db.prepare(`SELECT 1 FROM blob WHERE id=?`).get(blobId))
        throw new Error("No such blob: " + blobId);
      db.prepare(`INSERT OR IGNORE INTO node_blob (node_id,blob_id,role,filename,created_at)
                  VALUES (?,?,?,?,?)`).run(nodeId, blobId, role, filename, now());
      logEvent({ projectId: node.projectId, nodeId, kind: "blob_attached", actor,
                 payload: { blobId, role, filename } });
      return { nodeId, blobId, role, filename };
    });
  },

  detachBlob({ nodeId, blobId, role = "attachment", actor = "user" }){
    return tx(() => {
      const node = api.getNode(nodeId);
      const info = db.prepare(`DELETE FROM node_blob WHERE node_id=? AND blob_id=? AND role=?`)
                     .run(nodeId, blobId, role);
      if (info.changes && node)
        logEvent({ projectId: node.projectId, nodeId, kind: "blob_detached", actor,
                   payload: { blobId, role } });
      return info.changes > 0;
    });
  },

  nodeBlobs(nodeId){
    return db.prepare(
      `SELECT nb.blob_id, nb.role, nb.filename, nb.created_at, b.mime, b.kind, b.size
       FROM node_blob nb JOIN blob b ON b.id = nb.blob_id
       WHERE nb.node_id = ? ORDER BY nb.created_at`
    ).all(nodeId).map(r => ({
      blobId: r.blob_id, role: r.role, filename: r.filename,
      createdAt: r.created_at, mime: r.mime, kind: r.kind, size: r.size
    }));
  },

  blobRefCount(blobId){
    return db.prepare(`SELECT COUNT(*) c FROM node_blob WHERE blob_id=?`).get(blobId).c;
  },

  /* Reported, never auto-deleted. Reclaiming bytes is a decision for the user,
     not a side effect of deleting a node. */
  orphanBlobs(){
    return db.prepare(
      `SELECT b.id, b.kind, b.mime, b.size FROM blob b
       LEFT JOIN node_blob nb ON nb.blob_id = b.id
       WHERE nb.blob_id IS NULL`
    ).all().map(r => ({ id: r.id, kind: r.kind, mime: r.mime, size: r.size }));
  },

  stats(projectId){
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    return {
      nodes:  one(`SELECT COUNT(*) c FROM node WHERE project_id=?`, projectId).c,
      edges:  one(`SELECT COUNT(*) c FROM edge WHERE project_id=?`, projectId).c,
      events: one(`SELECT COUNT(*) c FROM event WHERE project_id=?`, projectId).c,
      blobBytes: one(`SELECT COALESCE(SUM(size),0) s FROM blob`).s
    };
  }
};

/* Seeding belongs in main, not the renderer. Two renderer effects racing to
   "create a project if none exists" is exactly how you get duplicates — and
   React StrictMode guarantees that race in development. Main runs once. */
function ensureDefaultProject(){
  const n = db.prepare(`SELECT COUNT(*) c FROM project`).get().c;
  if (n > 0) return null;
  const blank = (v = "") => ({ value: v, updatedAt: now(), updatedBy: "user" });
  return api.createProject({
    name: "First Project",
    context: {
      objective: blank(), researchQuestion: blank(), currentApproach: blank(),
      establishedFindings: blank(), activeHypotheses: blank(),
      openQuestions: blank(), nextSteps: blank()
    }
  });
}

/* Must be called on app quit. In WAL mode an unclosed handle leaves -wal/-shm
   files behind and, on Windows, holds a lock on the database file itself. */
function close(){
  if (!db) return;
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  try { db.close(); } catch {}
  db = null;
}

module.exports = { open, close, ensureDefaultProject, api, logEvent, tx,
                   currentVersion: () => currentVersion(db), LATEST,
                   describeNode,
                   _internal: { rowToNode, researchState, indexNode, unindexNode } };
