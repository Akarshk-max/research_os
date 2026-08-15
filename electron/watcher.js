"use strict";
/* Project workspace watcher → file nodes + provenance.
 *
 * The spike confirmed fs.watch(recursive) works on Windows and that one write
 * emits several events (`rename` then `change`). So this debounces, then
 * reconciles against the filesystem and the graph rather than trusting the
 * event stream: an event says "look at this path", never "create a node".
 *
 * That reconciliation is what guarantees a modified file updates its existing
 * node instead of spawning a duplicate.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { nodeTypeForPath, shouldIgnore, initialDescription, kindLabel } = require("./filetypes");
const { toRelPath } = require("./workspace");

const DEBOUNCE_MS = 400;
const MAX_HASH_BYTES = 8 * 1024 * 1024;   // don't hash a 2GB checkpoint

function hashFile(p){
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    if (st.size > MAX_HASH_BYTES) return { size: st.size, sha256: null, truncated: true };
    const buf = fs.readFileSync(p);
    return { size: st.size, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  } catch { return null; }
}

class WorkspaceWatcher extends EventEmitter {
  constructor({ api, projectId, workspace, describeNode }){
    super();
    this.api = api;
    this.projectId = projectId;
    this.workspace = workspace;
    this.describeNode = describeNode;
    this.watcher = null;
    this.pending = new Map();       // relPath -> timer
    /* Which chat is currently running a Claude session in this workspace.
       Provenance is only as strong as what we actually know, so this is the
       honest basis for "created while chat X was active" — see attribute(). */
    this.activeChat = null;
  }

  setActiveChat(chat){ this.activeChat = chat; }   // {id, title, sessionId} | null

  start(){
    if (this.watcher) return this;
    fs.mkdirSync(this.workspace, { recursive: true });
    try {
      this.watcher = fs.watch(this.workspace, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join("/");
        if (shouldIgnore(rel)) return;
        this._schedule(rel);
      });
      this.watcher.on("error", (err) => this.emit("error", { message: err.message }));
    } catch (err){
      this.emit("error", { message: `Could not watch workspace: ${err.message}` });
    }
    return this;
  }

  _schedule(rel){
    clearTimeout(this.pending.get(rel));
    this.pending.set(rel, setTimeout(() => {
      this.pending.delete(rel);
      try { this._reconcile(rel); }
      catch (err){ this.emit("error", { message: err.message, relPath: rel }); }
    }, DEBOUNCE_MS));
  }

  /* Look at what is actually on disk now and make the graph agree. */
  _reconcile(rel){
    const abs = path.join(this.workspace, rel);
    const inside = toRelPath(this.workspace, abs);
    if (inside === null) return;                       // escaped the workspace

    const existing = this.api.findNodeByRelPath({ projectId: this.projectId, relPath: rel });

    if (!fs.existsSync(abs)){
      // Deletion: keep the node, record the event. A file that existed is part
      // of the research record even once it is gone.
      if (existing){
        this.api.recordFileEvent({
          projectId: this.projectId, nodeId: existing.id, kind: "file_deleted",
          payload: this.attribute({ relPath: rel }) });
        this.emit("file-deleted", { node: existing, relPath: rel });
      }
      return;
    }

    let st; try { st = fs.statSync(abs); } catch { return; }
    if (st.isDirectory()) return;

    const meta = hashFile(abs);
    if (existing){
      if (existing.body?.sha256 && meta?.sha256 && existing.body.sha256 === meta.sha256) return;
      const updated = this.api.updateNode({
        id: existing.id,
        body: { ...existing.body, path: rel, size: meta?.size ?? null,
                sha256: meta?.sha256 ?? null, mtime: st.mtimeMs },
        actor: "ai",
        reason: this.activeChat ? `modified during chat "${this.activeChat.title}"` : "modified in workspace"
      });
      this.api.recordFileEvent({
        projectId: this.projectId, nodeId: existing.id, kind: "file_modified",
        payload: this.attribute({ relPath: rel, sha256: meta?.sha256 ?? null,
                                  previousSha256: existing.body?.sha256 ?? null }) });
      this.linkToChat(existing.id, "modified");
      this.emit("file-modified", { node: updated, relPath: rel });
      return;
    }

    // New file → new node, with a conservative factual description.
    const node = this.api.createNode({
      projectId: this.projectId,
      type: nodeTypeForPath(rel),
      title: path.basename(rel),
      relPath: rel,
      body: { path: rel, size: meta?.size ?? null, sha256: meta?.sha256 ?? null,
              mtime: st.mtimeMs, kind: kindLabel(rel) },
      context: { description: {
        value: initialDescription({ relPath: rel, chatTitle: this.activeChat?.title }),
        updatedAt: Date.now(), updatedBy: "ai" } },
      x: 0, y: 0, w: 240, h: 110,
      actor: "ai"
    });
    this.api.recordFileEvent({
      projectId: this.projectId, nodeId: node.id, kind: "file_created",
      payload: this.attribute({ relPath: rel, sha256: meta?.sha256 ?? null }) });
    this.linkToChat(node.id, "created");
    this.emit("file-created", { node, relPath: rel });
  }

  /* Never claim more than we know. If no session was running we say the file
     appeared in the workspace and stop there — an invented chat attribution
     would corrupt the provenance record. */
  attribute(extra = {}){
    if (!this.activeChat)
      return { ...extra, attribution: "workspace_only",
               note: "no Claude session was active; origin unknown" };
    return { ...extra, attribution: "active_chat_session",
             chatId: this.activeChat.id, chatTitle: this.activeChat.title,
             claudeSessionId: this.activeChat.sessionId ?? null };
  }

  linkToChat(nodeId, rel){
    if (!this.activeChat) return null;
    try {
      return this.api.createEdge({
        projectId: this.projectId, sourceId: this.activeChat.id, targetId: nodeId,
        rel, actor: "ai",
        metadata: { claudeSessionId: this.activeChat.sessionId ?? null,
                    reason: `${rel} by Claude Code during this chat` }
      });
    } catch (err){
      if (/already exists/i.test(err.message)) return null;   // modified twice
      throw err;
    }
  }

  stop(){
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
    try { this.watcher?.close(); } catch {}
    this.watcher = null;
  }
}

module.exports = { WorkspaceWatcher, hashFile };
