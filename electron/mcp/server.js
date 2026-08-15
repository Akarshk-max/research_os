#!/usr/bin/env node
"use strict";
/* Research OS MCP server.
 *
 * Spawned by Claude Code as a stdio child, NOT by the renderer. It opens the
 * Research OS database READ-ONLY and answers scoped questions about one
 * project and one chat.
 *
 * Two invariants make this safe to hand to an agent:
 *
 *   1. Every tool is hard-scoped to the project id in the environment. There
 *      is no tool that takes an arbitrary project id, so a chat in project A
 *      cannot reach project B even if the model asks for it.
 *   2. There is no SQL passthrough. Tools are explicit operations over the
 *      data layer; the model cannot compose its own queries.
 *
 * Read-only in this phase. Write tools are deliberately absent rather than
 * present-and-guarded, so there is nothing to bypass.
 */

const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const fs = require("node:fs");

const DB_PATH    = process.env.ROS_DB_PATH;
const PROJECT_ID = process.env.ROS_PROJECT_ID;
const CHAT_ID    = process.env.ROS_CHAT_ID || null;
const WORKSPACE  = process.env.ROS_WORKSPACE || null;
const LOG        = process.env.ROS_MCP_LOG || null;

const log = (m) => { if (LOG) { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} } };

if (!DB_PATH || !PROJECT_ID){
  log("FATAL missing ROS_DB_PATH or ROS_PROJECT_ID");
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH, { readOnly: true });
const P = (s, f) => { try { return JSON.parse(s); } catch { return f; } };

/* Mirrors describeNode() in the data layer: description -> summary -> first
   non-empty context field. Duplicated deliberately — this process must not
   import the writable data layer. */
function describe(ctxJson, summary){
  const ctx = P(ctxJson, {});
  const d = ctx?.description?.value;
  if (typeof d === "string" && d.trim()) return d.trim();
  if (typeof summary === "string" && summary.trim()) return summary.trim();
  for (const [, f] of Object.entries(ctx))
    if (f && typeof f.value === "string" && f.value.trim()) return f.value.trim();
  return null;
}

const shape = (r) => ({
  source: `node:${r.id}`,
  nodeId: r.id, type: r.type, title: r.title || `(untitled ${r.type})`,
  status: r.status ?? null,
  description: describe(r.context, r.summary),
  updatedAt: r.updated_at
});

/* Every query below carries `AND project_id = ?`. That is the boundary. */
const TOOLS = {
  research_get_project: {
    description: "Get the current Research OS project: name, status and workspace path.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      const r = db.prepare(`SELECT * FROM project WHERE id = ?`).get(PROJECT_ID);
      if (!r) return { error: "project not found" };
      return { source: `project:${r.id}`, projectId: r.id, name: r.name,
               status: r.status, workspacePath: r.workspace_path ?? null };
    }
  },

  research_get_project_context: {
    description: "Get the project's structured context — objective, research question, open questions, next steps. Use this to understand what the project is about before answering.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      const r = db.prepare(`SELECT * FROM project WHERE id = ?`).get(PROJECT_ID);
      if (!r) return { error: "project not found" };
      const ctx = P(r.context, {});
      return { source: `project:${r.id}`, name: r.name,
        fields: Object.entries(ctx)
          .filter(([, f]) => f && typeof f.value === "string" && f.value.trim())
          .map(([key, f]) => ({ key, value: f.value.trim(), source: `project:${r.id}`,
                                updatedBy: f.updatedBy ?? "user" })) };
    }
  },

  research_get_chat: {
    description: "Get the current chat node: title, description and session metadata.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      if (!CHAT_ID) return { error: "no chat bound to this session" };
      const r = db.prepare(`SELECT * FROM node WHERE id = ? AND project_id = ?`)
                  .get(CHAT_ID, PROJECT_ID);
      return r ? shape(r) : { error: "chat not found in this project" };
    }
  },

  research_get_chat_context: {
    description: "Get this chat's own context — purpose, current question, findings, decisions, open questions. This is what THIS investigation is about, as distinct from the project as a whole.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      if (!CHAT_ID) return { error: "no chat bound to this session" };
      const r = db.prepare(`SELECT * FROM node WHERE id = ? AND project_id = ?`)
                  .get(CHAT_ID, PROJECT_ID);
      if (!r) return { error: "chat not found in this project" };
      const ctx = P(r.context, {});
      return { source: `node:${r.id}`, title: r.title,
        description: describe(r.context, r.summary),
        fields: Object.entries(ctx)
          .filter(([, f]) => f && typeof f.value === "string" && f.value.trim())
          .map(([key, f]) => ({ key, value: f.value.trim(), source: `node:${r.id}` })) };
    }
  },

  research_get_selected_context: {
    description: "Get the nodes the user explicitly selected as context for this chat, with each node's CURRENT description. This is the primary tool: the user chose these objects because they are relevant. Call it early.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      if (!CHAT_ID) return { error: "no chat bound to this session" };
      const rows = db.prepare(
        `SELECT n.* FROM edge e JOIN node n ON n.id = e.target_id
         WHERE e.source_id = ? AND e.rel = 'selected_context' AND n.project_id = ?
         ORDER BY e.created_at`
      ).all(CHAT_ID, PROJECT_ID);
      return { chatId: CHAT_ID, projectId: PROJECT_ID,
               context: rows.map(shape), count: rows.length };
    }
  },

  research_get_node: {
    description: "Get one node in this project by id, including its description and context fields.",
    schema: { type: "object", properties: { nodeId: { type: "string" } },
              required: ["nodeId"], additionalProperties: false },
    run({ nodeId }){
      const r = db.prepare(`SELECT * FROM node WHERE id = ? AND project_id = ?`)
                  .get(nodeId, PROJECT_ID);
      if (!r) return { error: "node not found in this project" };
      const ctx = P(r.context, {});
      return { ...shape(r), relPath: r.rel_path ?? null,
        fields: Object.entries(ctx)
          .filter(([, f]) => f && typeof f.value === "string" && f.value.trim())
          .map(([key, f]) => ({ key, value: f.value.trim() })) };
    }
  },

  research_search_nodes: {
    description: "Full-text search over nodes in this project (titles, descriptions, context).",
    schema: { type: "object",
              properties: { query: { type: "string" }, limit: { type: "number" } },
              required: ["query"], additionalProperties: false },
    run({ query, limit = 20 }){
      if (!query?.trim()) return { results: [] };
      const safe = query.replace(/"/g, '""');
      try {
        const rows = db.prepare(
          `SELECT n.* FROM node_fts f
           JOIN node_fts_map m ON m.rowid = f.rowid
           JOIN node n ON n.id = m.node_id
           WHERE node_fts MATCH ? AND n.project_id = ?
           ORDER BY bm25(node_fts) LIMIT ?`
        ).all(`"${safe}"*`, PROJECT_ID, Math.min(limit, 50));
        return { query, results: rows.map(shape) };
      } catch { return { query, results: [] }; }
    }
  },

  research_get_connected_nodes: {
    description: "Get nodes directly linked to a node in the research graph, with the relationship type and direction.",
    schema: { type: "object", properties: { nodeId: { type: "string" } },
              required: ["nodeId"], additionalProperties: false },
    run({ nodeId }){
      const owner = db.prepare(`SELECT id FROM node WHERE id=? AND project_id=?`)
                      .get(nodeId, PROJECT_ID);
      if (!owner) return { error: "node not found in this project" };
      const rows = db.prepare(
        `SELECT n.*, e.rel, e.metadata, 'out' AS dir FROM edge e
           JOIN node n ON n.id = e.target_id
           WHERE e.source_id = ? AND n.project_id = ?
         UNION ALL
         SELECT n.*, e.rel, e.metadata, 'in' AS dir FROM edge e
           JOIN node n ON n.id = e.source_id
           WHERE e.target_id = ? AND n.project_id = ?`
      ).all(nodeId, PROJECT_ID, nodeId, PROJECT_ID);
      return { nodeId, connected: rows.map(r => ({
        ...shape(r), relation: { rel: r.rel, direction: r.dir,
                                 reason: P(r.metadata, {}).reason ?? null } })) };
    }
  },

  research_get_node_history: {
    description: "Get the recorded history of a node — what changed, when, and by whom (user or ai).",
    schema: { type: "object",
              properties: { nodeId: { type: "string" }, limit: { type: "number" } },
              required: ["nodeId"], additionalProperties: false },
    run({ nodeId, limit = 30 }){
      const owner = db.prepare(`SELECT id FROM node WHERE id=? AND project_id=?`)
                      .get(nodeId, PROJECT_ID);
      if (!owner) return { error: "node not found in this project" };
      const rows = db.prepare(
        `SELECT seq, kind, actor, payload, at FROM event
         WHERE node_id = ? AND project_id = ? ORDER BY seq DESC LIMIT ?`
      ).all(nodeId, PROJECT_ID, Math.min(limit, 100));
      return { nodeId, history: rows.map(r => ({
        seq: r.seq, kind: r.kind, actor: r.actor, at: r.at,
        payload: P(r.payload, {}) })) };
    }
  },

  research_list_project_files: {
    description: "List files Research OS knows about in this project's workspace, with their descriptions.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run(){
      const rows = db.prepare(
        `SELECT * FROM node WHERE project_id = ? AND rel_path IS NOT NULL
         ORDER BY rel_path`).all(PROJECT_ID);
      return { workspace: WORKSPACE,
               files: rows.map(r => ({ ...shape(r), relPath: r.rel_path })) };
    }
  }
};

/* ------------------------------------------------------------ JSON-RPC ---- */
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let buf = "";

process.stdin.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0){
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});

function handle(msg){
  const { method, id, params } = msg;
  log(`RECV ${method}${id !== undefined ? " id=" + id : ""}`);

  if (method === "initialize"){
    return send({ jsonrpc: "2.0", id, result: {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "researchos", version: "1.0.0" } } });
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list"){
    return send({ jsonrpc: "2.0", id, result: { tools:
      Object.entries(TOOLS).map(([name, t]) => ({
        name, description: t.description, inputSchema: t.schema })) } });
  }
  if (method === "tools/call"){
    const t = TOOLS[params?.name];
    if (!t) return send({ jsonrpc: "2.0", id,
      error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
    let payload;
    try { payload = t.run(params.arguments || {}); }
    catch (err){ payload = { error: err.message }; }
    log(`TOOL ${params.name} -> ${JSON.stringify(payload).slice(0, 160)}`);
    return send({ jsonrpc: "2.0", id, result: {
      content: [{ type: "text", text: JSON.stringify(payload, null, 1) }] } });
  }
  if (method === "resources/list") return send({ jsonrpc:"2.0", id, result: { resources: [] } });
  if (method === "prompts/list")   return send({ jsonrpc:"2.0", id, result: { prompts: [] } });
  if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} });
}

process.stdin.on("end", () => { try { db.close(); } catch {} process.exit(0); });
log(`READY project=${PROJECT_ID} chat=${CHAT_ID}`);
