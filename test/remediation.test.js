/* Regression tests for the Phase 1 remediation.
   Each block maps to an audit finding; the name states the requirement. */
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { open, close, api, ensureDefaultProject, currentVersion, LATEST } = require("../electron/db.js");
const { migrate } = require("../electron/migrations.js");

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  cond ? pass++ : fail++;
  console.log((cond ? "  PASS  " : "> FAIL  ") + name + (cond || !detail ? "" : "\n           " + detail));
};
const tmp = (tag) => path.join(os.tmpdir(), `rem-${tag}-${Date.now()}-${Math.random().toString(36).slice(2,7)}.db`);
const scrub = (p) => { for (const s of ["", "-wal", "-shm"]) { try { fs.rmSync(p + s, { force: true }); } catch {} } };

const files = [];
const fresh = (tag) => { const f = tmp(tag); files.push(f); open(f); return f; };

/* ===================== 1. MIGRATIONS ===================== */
console.log("\n-- migrations --");
{
  const f = fresh("mig");
  ok("fresh database is at the latest version", currentVersion() === LATEST,
     `user_version=${currentVersion()} expected ${LATEST}`);

  const names = new Set(
    require("node:sqlite") &&
    new DatabaseSync(f, { readOnly: true }).prepare(
      `SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
  ok("v2 tables exist", names.has("message") && names.has("node_blob"),
     [...names].join(","));
  close();
}

{
  // Build a genuine v1 database (schema.sql only, user_version left at 0),
  // put data in it, then migrate — this is the existing-Phase-1 upgrade path.
  const f = tmp("v1"); files.push(f);
  const raw = new DatabaseSync(f);
  raw.exec(fs.readFileSync(path.join(__dirname, "../electron/schema.sql"), "utf8"));
  const t = Date.now();
  raw.prepare(`INSERT INTO project (id,name,status,context,created_at,updated_at)
               VALUES ('prj_old','Legacy','active','{"objective":{"value":"old"}}',?,?)`).run(t, t);
  raw.prepare(`INSERT INTO node (id,project_id,type,title,body,context,x,y,w,h,collapsed,pinned,tags,status,created_at,updated_at)
               VALUES ('nd_old','prj_old','hypothesis','Legacy hypothesis','{}','{"statement":{"value":"legacy"}}',1,2,3,4,0,0,'[]','open',?,?)`).run(t, t);
  raw.prepare(`INSERT INTO node (id,project_id,type,title,body,context,x,y,w,h,collapsed,pinned,tags,status,created_at,updated_at)
               VALUES ('nd_old2','prj_old','file','legacy.py','{}','{}',1,2,3,4,0,0,'[]',NULL,?,?)`).run(t, t);
  raw.prepare(`INSERT INTO edge (id,project_id,source_id,target_id,rel,metadata,created_at)
               VALUES ('eg_old','prj_old','nd_old','nd_old2','worked_on','{"reason":"legacy edit"}',?)`).run(t);
  raw.prepare(`INSERT INTO event (id,project_id,node_id,edge_id,kind,actor,payload,at)
               VALUES ('evt_old','prj_old','nd_old',NULL,'node_created','user','{}',?)`).run(t);
  const v1Version = raw.prepare(`PRAGMA user_version`).get().user_version;
  raw.close();
  ok("hand-built v1 db reports version 0", v1Version === 0);

  open(f);
  ok("migrated v1 -> latest", currentVersion() === LATEST, `got ${currentVersion()}`);
  ok("v1 project survived", api.listProjects().some(p => p.id === "prj_old"));
  ok("v1 nodes survived", api.listNodes("prj_old").length === 2);
  ok("v1 node context survived",
     api.getNode("nd_old").context.statement.value === "legacy");
  ok("v1 edge survived", api.listEdges("prj_old").length === 1);
  const evs = api.timeline({ projectId: "prj_old" });
  ok("v1 event survived and gained a seq",
     evs.some(e => e.id === "evt_old") && evs.every(e => typeof e.seq === "number"),
     JSON.stringify(evs.map(e => [e.id, e.seq])));
  ok("migrated node has new columns", api.getNode("nd_old").provider === null &&
     "summary" in api.getNode("nd_old"));

  // idempotency
  const before = currentVersion();
  close(); open(f);
  ok("re-running migrations is a no-op", currentVersion() === before &&
     api.listNodes("prj_old").length === 2);
  close();
}

/* ===================== 2. TRANSACTIONS ===================== */
console.log("\n-- transactions --");
{
  const f = fresh("tx");
  const db = open(f); // re-open returns handle
  const p = api.createProject({ name: "Atomic" });

  // Fail the event insert; the node must not survive.
  const real = db.prepare.bind(db);
  let armed = false;
  db.prepare = (sql) => {
    if (armed && /INSERT INTO event/.test(sql)) throw new Error("simulated failure");
    return real(sql);
  };
  armed = true;
  let threw = false;
  try { api.createNode({ projectId: p.id, type: "note", title: "should not exist" }); }
  catch { threw = true; }
  armed = false; db.prepare = real;

  const nodes = api.listNodes(p.id);
  ok("createNode rolls back fully on event failure",
     threw && nodes.length === 0, `threw=${threw} nodes=${nodes.length}`);
  ok("no orphaned FTS row after rollback",
     api.search({ projectId: p.id, query: "should" }).length === 0);

  // edge failure
  const a = api.createNode({ projectId: p.id, type: "chat", title: "A" });
  const b = api.createNode({ projectId: p.id, type: "file", title: "B" });
  armed = true;
  db.prepare = (sql) => {
    if (armed && /INSERT INTO event/.test(sql)) throw new Error("simulated failure");
    return real(sql);
  };
  let threw2 = false;
  try { api.createEdge({ projectId: p.id, sourceId: a.id, targetId: b.id, rel: "worked_on" }); }
  catch { threw2 = true; }
  armed = false; db.prepare = real;
  ok("createEdge rolls back fully on event failure",
     threw2 && api.listEdges(p.id).length === 0);
  close();
}

/* ===================== 3. NODE CONTEXT HISTORY ===================== */
console.log("\n-- node context history --");
{
  const f = fresh("hist");
  const p = api.createProject({ name: "Hist" });
  const h = api.createNode({ projectId: p.id, type: "hypothesis", title: "Pooling",
                             status: "open",
                             context: { statement: { value: "pooling looks promising" } } });
  api.updateNode({ id: h.id, context: { statement: { value: "pooling is neutral" } } });
  api.updateNode({ id: h.id, status: "rejected",
                   context: { statement: { value: "pooling rejected" } },
                   reason: "run 4 showed a regression" });

  const hist = api.nodeHistory({ nodeId: h.id }).filter(e => e.kind === "node_updated");
  ok("context change #1 recorded with before/after",
     hist[0].payload.before.context.statement.value === "pooling looks promising" &&
     hist[0].payload.after.context.statement.value === "pooling is neutral",
     JSON.stringify(hist[0]?.payload));
  ok("context change #2 recorded with before/after",
     hist[1].payload.before.context.statement.value === "pooling is neutral" &&
     hist[1].payload.after.context.statement.value === "pooling rejected");
  ok("status transition captured",
     hist[1].payload.before.status === "open" && hist[1].payload.after.status === "rejected");
  ok("reason for the change captured", hist[1].payload.reason === "run 4 showed a regression");

  // full replay: reconstruct state at each point
  const created = api.nodeHistory({ nodeId: h.id }).find(e => e.kind === "node_created");
  const states = [created.payload.after, ...hist.map(e => e.payload.after)];
  ok("state is reconstructable at every point in time",
     states.length === 3 &&
     states[0].context.statement.value === "pooling looks promising" &&
     states[2].context.statement.value === "pooling rejected",
     JSON.stringify(states.map(s => s.context.statement.value)));

  // moves must stay out of the history
  const before = api.nodeHistory({ nodeId: h.id }).length;
  api.updateNode({ id: h.id, x: 500, y: 500, silent: true });
  ok("silent moves add no history", api.nodeHistory({ nodeId: h.id }).length === before);
  close();
}

/* ===================== 4. PROJECT DELETION PRESERVES HISTORY ===================== */
console.log("\n-- project deletion --");
{
  const f = fresh("del");
  const p = api.createProject({ name: "Doomed" });
  const a = api.createNode({ projectId: p.id, type: "chat", title: "Chat A" });
  const b = api.createNode({ projectId: p.id, type: "file", title: "model.py" });
  api.createEdge({ projectId: p.id, sourceId: a.id, targetId: b.id, rel: "worked_on",
                   metadata: { reason: "implemented pooling" } });
  const beforeCount = api.timeline({ projectId: p.id }).length;

  api.deleteProject(p.id);

  ok("project row is gone", !api.listProjects().some(x => x.id === p.id));
  const after = api.timeline({ projectId: p.id });
  ok("events survive project deletion", after.length >= beforeCount,
     `before=${beforeCount} after=${after.length}`);
  ok("event.project_id is preserved", after.every(e => e.projectId === p.id));
  ok("the worked_on relationship is still reconstructable",
     after.some(e => e.kind === "edge_created" && e.payload.rel === "worked_on" &&
                     e.payload.metadata.reason === "implemented pooling"));
  ok("nodes and edges are gone", api.listNodes(p.id).length === 0 && api.listEdges(p.id).length === 0);
  close();
}

/* ===================== 5. FTS ===================== */
console.log("\n-- full-text search --");
{
  const f = fresh("fts");
  const p = api.createProject({ name: "FTS" });
  const n = api.createNode({ projectId: p.id, type: "note", title: "alphaunique" });

  ok("T1 new node is findable", api.search({ projectId: p.id, query: "alphaunique" }).length === 1);

  api.updateNode({ id: n.id, title: "betaunique" });
  ok("T2 old title no longer matches after rename",
     api.search({ projectId: p.id, query: "alphaunique" }).length === 0);
  ok("T2 new title matches after rename",
     api.search({ projectId: p.id, query: "betaunique" }).length === 1);

  api.deleteNode(n.id);
  ok("T3 deleted node is not findable",
     api.search({ projectId: p.id, query: "betaunique" }).length === 0);

  const db = open(f);
  const ftsRows = db.prepare(`SELECT COUNT(*) c FROM node_fts`).get().c;
  const mapRows = db.prepare(`SELECT COUNT(*) c FROM node_fts_map`).get().c;
  ok("T4 FTS bookkeeping is consistent", ftsRows === mapRows,
     `fts=${ftsRows} map=${mapRows}`);

  // context is searchable too
  const c = api.createNode({ projectId: p.id, type: "hypothesis", title: "H",
                             context: { statement: { value: "zebracrossing pooling" } } });
  ok("context text is indexed", api.search({ projectId: p.id, query: "zebracrossing" }).length === 1);
  api.updateNode({ id: c.id, context: { statement: { value: "replaced entirely" } } });
  ok("stale context terms are dropped",
     api.search({ projectId: p.id, query: "zebracrossing" }).length === 0);
  close();
}

/* ===================== 6. MESSAGES ===================== */
console.log("\n-- chat messages --");
{
  const f = fresh("msg");
  const p = api.createProject({ name: "Chat" });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat A",
                                provider: "anthropic", model: "claude-opus-5" });
  ok("provider/model persist on the node",
     api.getNode(chat.id).provider === "anthropic" && api.getNode(chat.id).model === "claude-opus-5");
  ok("summary has its own field, distinct from context",
     api.getNode(chat.id).summary === null && "summary" in api.getNode(chat.id));
  api.updateNode({ id: chat.id, summary: "AI-written recap", actor: "ai" });
  ok("summary is settable and does not touch context",
     api.getNode(chat.id).summary === "AI-written recap" &&
     Object.keys(api.getNode(chat.id).context).length === 0);

  for (let i = 1; i <= 25; i++)
    api.appendMessage({ nodeId: chat.id, role: i % 2 ? "user" : "assistant", content: "m" + i });

  const all = api.listMessages({ nodeId: chat.id, limit: 100 });
  ok("messages ordered deterministically by seq",
     all.length === 25 && all.every((m, i) => m.seq === i + 1),
     all.slice(0, 3).map(m => m.seq).join(","));
  ok("message count is queryable without loading them", api.messageCount(chat.id) === 25);

  const page1 = api.listMessages({ nodeId: chat.id, limit: 10 });
  const page2 = api.listMessages({ nodeId: chat.id, limit: 10, afterSeq: page1[page1.length - 1].seq });
  ok("forward pagination works",
     page1.length === 10 && page2.length === 10 && page2[0].seq === 11);

  const tail = api.listMessages({ nodeId: chat.id, limit: 5, beforeSeq: 26 });
  ok("backward paging returns the newest window in order",
     tail.length === 5 && tail[0].seq === 21 && tail[4].seq === 25,
     tail.map(m => m.seq).join(","));

  ok("appending a message is recorded in the timeline",
     api.timeline({ projectId: p.id }).some(e => e.kind === "message_appended"));
  ok("assistant messages are attributed to the ai actor",
     api.timeline({ projectId: p.id }).some(e => e.kind === "message_appended" && e.actor === "ai"));

  api.deleteNode(chat.id);
  ok("messages cascade with their chat", api.messageCount(chat.id) === 0);
  close();
}

/* ===================== 7. EVENT SEQUENCE ===================== */
console.log("\n-- event ordering --");
{
  const f = fresh("seq");
  const p = api.createProject({ name: "Seq" });
  for (let i = 0; i < 60; i++) api.createNode({ projectId: p.id, type: "task", title: "t" + i });

  const db = open(f);
  const rows = db.prepare(`SELECT seq, at FROM event WHERE project_id=? ORDER BY seq`).all(p.id);
  let monotonic = true;
  for (let i = 1; i < rows.length; i++) if (rows[i].seq <= rows[i - 1].seq) monotonic = false;
  ok("seq is strictly monotonic", monotonic);

  const sameMs = db.prepare(
    `SELECT COUNT(*) c FROM (SELECT at FROM event WHERE project_id=? GROUP BY at HAVING COUNT(*)>1)`
  ).get(p.id).c;
  ok("test actually exercised same-millisecond collisions", sameMs > 0, `${sameMs} colliding timestamps`);

  const t1 = api.timeline({ projectId: p.id, limit: 20 }).map(e => e.seq);
  const t2 = api.timeline({ projectId: p.id, limit: 20 }).map(e => e.seq);
  ok("timeline ordering is deterministic across calls", JSON.stringify(t1) === JSON.stringify(t2));
  ok("timeline is newest-first by seq", t1.every((s, i) => i === 0 || s < t1[i - 1]));

  const cursor = api.timeline({ projectId: p.id, afterSeq: 0, limit: 5 });
  ok("seq works as a forward change-log cursor",
     cursor.length === 5 && cursor[0].seq < cursor[4].seq);
  close();
}

/* ===================== 8. NODE <-> BLOB ===================== */
console.log("\n-- blob association --");
{
  const f = fresh("blob");
  const p = api.createProject({ name: "Blobs" });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "Paper A" });
  const chat  = api.createNode({ projectId: p.id, type: "chat",  title: "Chat B" });
  const note  = api.createNode({ projectId: p.id, type: "note",  title: "Note C" });

  const pdf = Buffer.from("%PDF-1.7 pretend pdf bytes");
  const b1 = api.putBlob({ projectId: p.id, kind: "pdf", mime: "application/pdf", bytes: pdf });
  const b2 = api.putBlob({ projectId: p.id, kind: "pdf", mime: "application/pdf", bytes: pdf });
  ok("2 identical uploads store one blob", b1.id === b2.id && b2.deduped === true);

  api.attachBlob({ nodeId: paper.id, blobId: b1.id, role: "pdf", filename: "paper-a.pdf" });
  api.attachBlob({ nodeId: chat.id,  blobId: b1.id, role: "attachment" });
  api.attachBlob({ nodeId: note.id,  blobId: b1.id, role: "source" });

  const db = open(f);
  ok("one blob referenced by three nodes", api.blobRefCount(b1.id) === 3);
  ok("bytes stored exactly once", db.prepare(`SELECT COUNT(*) c FROM blob`).get().c === 1);
  ok("roles are per-association",
     api.nodeBlobs(paper.id)[0].role === "pdf" && api.nodeBlobs(note.id)[0].role === "source");
  ok("association carries filename", api.nodeBlobs(paper.id)[0].filename === "paper-a.pdf");

  api.detachBlob({ nodeId: chat.id, blobId: b1.id, role: "attachment" });
  ok("detaching one node leaves the blob intact",
     api.blobRefCount(b1.id) === 2 && api.getBlob(b1.id) !== null);

  api.deleteNode(note.id);
  ok("deleting a node drops its association only",
     api.blobRefCount(b1.id) === 1 && api.getBlob(b1.id) !== null);

  ok("no orphans while referenced", api.orphanBlobs().length === 0);
  api.deleteNode(paper.id);
  ok("orphaned blobs are identifiable but not auto-deleted",
     api.orphanBlobs().some(b => b.id === b1.id) && api.getBlob(b1.id) !== null);

  ok("attaching to a missing node is rejected",
     (() => { try { api.attachBlob({ nodeId: "nope", blobId: b1.id }); return false; }
              catch { return true; } })());
  close();
}

/* ===================== 9. CASCADED EDGE PROVENANCE ===================== */
console.log("\n-- cascaded edge provenance --");
{
  const f = fresh("casc");
  const p = api.createProject({ name: "Cascade" });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat A" });
  const file = api.createNode({ projectId: p.id, type: "file", title: "model.py" });
  api.createEdge({ projectId: p.id, sourceId: chat.id, targetId: file.id, rel: "worked_on",
                   metadata: { reason: "implemented attention pooling" } });

  api.deleteNode(chat.id);
  const evs = api.timeline({ projectId: p.id });
  const del = evs.find(e => e.kind === "edge_deleted");
  ok("cascaded edge deletion is logged", !!del);
  ok("cascade records its cause", del?.payload.cause === "node_deleted");
  ok("cascade preserves the relationship's reason",
     del?.payload.metadata.reason === "implemented attention pooling");
  ok("'Chat A modified model.py' survives deleting Chat A",
     evs.some(e => e.kind === "edge_created" && e.payload.rel === "worked_on") &&
     evs.some(e => e.kind === "node_deleted" && e.payload.title === "Chat A"));
  close();
}

/* ===================== 10. FULL LIFECYCLE (audit §28) ===================== */
console.log("\n-- full lifecycle --");
{
  const f = fresh("life");
  const p = api.createProject({ name: "Knowledge Tracing",
    context: { objective: { value: "objective-level pooling" } } });
  const chatA = api.createNode({ projectId: p.id, type: "chat", title: "Chat A",
                                 provider: "anthropic", model: "claude-opus-5" });
  api.appendMessage({ nodeId: chatA.id, role: "user", content: "does pooling help?" });
  api.appendMessage({ nodeId: chatA.id, role: "assistant", content: "depends on leakage" });
  const note  = api.createNode({ projectId: p.id, type: "note", title: "Try hierarchical pooling" });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "DKT 2015" });
  const hyp   = api.createNode({ projectId: p.id, type: "hypothesis", title: "Pooling improves AUC",
                                 status: "open" });
  const exp   = api.createNode({ projectId: p.id, type: "experiment", title: "Run 4" });
  const file  = api.createNode({ projectId: p.id, type: "file", title: "model.py" });

  api.createEdge({ projectId: p.id, sourceId: paper.id, targetId: hyp.id, rel: "supports" });
  api.createEdge({ projectId: p.id, sourceId: hyp.id,   targetId: exp.id, rel: "tested_by" });
  api.createEdge({ projectId: p.id, sourceId: chatA.id, targetId: file.id, rel: "worked_on",
                   metadata: { reason: "attention pooling", summary: "added attn agg" } });
  api.createEdge({ projectId: p.id, sourceId: note.id,  targetId: hyp.id, rel: "related_to" });

  const chatB = api.createNode({ projectId: p.id, type: "chat", title: "Chat B" });
  api.createEdge({ projectId: p.id, sourceId: chatB.id, targetId: chatA.id, rel: "extends" });

  api.updateProject({ id: p.id,
    context: { objective: { value: "objective-level pooling" },
               establishedFindings: { value: "pooling did not improve AUC" } },
    reason: "run 4 result" });

  api.updateNode({ id: hyp.id, status: "rejected",
                   context: { statement: { value: "rejected after run 4" } } });

  api.deleteNode(chatA.id);

  // One month later:
  const tl = api.timeline({ projectId: p.id, limit: 500 });
  ok("Chat A's existence survives its deletion",
     tl.some(e => e.kind === "node_created" && e.payload.title === "Chat A"));
  ok("Chat A -> model.py provenance survives",
     tl.some(e => e.kind === "edge_created" && e.payload.rel === "worked_on" &&
                  e.payload.metadata.reason === "attention pooling"));
  ok("Chat B -> Chat A link removal is recorded",
     tl.some(e => e.kind === "edge_deleted" && e.payload.rel === "extends"));
  ok("hypothesis rejection is reconstructable",
     tl.some(e => e.kind === "node_updated" &&
                  e.payload.before?.status === "open" && e.payload.after?.status === "rejected"));
  ok("project context change and its reason survive",
     tl.some(e => e.kind === "project_updated" &&
                  e.payload.after.context.establishedFindings.value === "pooling did not improve AUC" &&
                  e.payload.reason === "run 4 result"));
  ok("surviving graph is intact",
     api.listNodes(p.id).length === 6 && api.listEdges(p.id).length === 3,
     `${api.listNodes(p.id).length} nodes / ${api.listEdges(p.id).length} edges`);
  ok("timeline is fully ordered", tl.every((e, i) => i === 0 || e.seq < tl[i - 1].seq));
  close();
}

console.log(`\n${pass} passed, ${fail} failed\n`);
for (const f of files) scrub(f);
process.exit(fail ? 1 : 0);
