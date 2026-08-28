"use strict";
/* Ties a Chat Node to a live Claude Code session.
 *
 * Responsibilities, deliberately in one place:
 *   - resolve the project workspace and keep the session inside it
 *   - own the session UUID (Research OS generates it; we never parse Claude's
 *     private session storage to discover one)
 *   - write the per-chat MCP config so the server is bound to exactly one
 *     project and one chat
 *   - persist user and assistant turns into the existing message table
 *   - tell the workspace watcher which chat is active, so file provenance can
 *     be attributed honestly
 *
 * Streaming reaches the renderer through a callback, not by this module
 * importing Electron — that keeps it testable in plain Node.
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { ClaudeSession, locateClaude, writeMcpConfig,
        MCP_TOOL_NAMES, WORKSPACE_TOOL_NAMES, isMissingConversation } = require("./session");
const { ensureWorkspace, defaultRoot } = require("../workspace");
const { WorkspaceWatcher } = require("../watcher");

class Orchestrator {
  constructor({ api, describeNode, dbPath, homeDir, emit, configDir }){
    this.api = api;
    this.describeNode = describeNode;
    this.dbPath = dbPath;
    this.homeDir = homeDir;
    this.emit = emit || (() => {});          // (channel, payload) -> renderer
    this.configDir = configDir;
    this.sessions = new Map();               // chatId -> ClaudeSession
    this.watchers = new Map();               // projectId -> WorkspaceWatcher
    this.buffers = new Map();                // chatId -> accumulating assistant text
    this.inFlight = new Map();               // chatId -> text awaiting a reply
    this.recovering = new Set();             // chatIds mid resume-recovery
  }

  /* --------------------------------------------------------- workspace */
  workspaceFor(projectId){
    const project = this.api.listProjects().find(p => p.id === projectId);
    if (!project) throw new Error("No such project: " + projectId);
    const dir = ensureWorkspace({ project, root: defaultRoot(this.homeDir) });
    if (project.workspacePath !== dir)
      this.api.updateProject({ id: project.id, workspacePath: dir });
    return dir;
  }

  watcherFor(projectId){
    if (this.watchers.has(projectId)) return this.watchers.get(projectId);
    const workspace = this.workspaceFor(projectId);
    const w = new WorkspaceWatcher({ api: this.api, projectId, workspace,
                                     describeNode: this.describeNode });
    w.on("file-created",  (p) => this.emit("workspace:file", { kind: "created", projectId, ...p }));
    w.on("file-modified", (p) => this.emit("workspace:file", { kind: "modified", projectId, ...p }));
    w.on("file-deleted",  (p) => this.emit("workspace:file", { kind: "deleted", projectId, ...p }));
    w.on("error", (e) => this.emit("workspace:error", { projectId, ...e }));
    w.start();
    this.watchers.set(projectId, w);
    return w;
  }

  /* ------------------------------------------------------------ session */
  status(chatId){
    const chat = this.api.getNode(chatId);
    if (!chat) return { exists: false };
    const live = this.sessions.get(chatId);
    return {
      exists: true,
      chatId,
      claudeSessionId: chat.claudeSessionId,
      running: !!live && !live.exited,
      busy: !!live?.busy,
      workspace: live?.cwd ?? null,
      executable: locateClaude()
    };
  }

  /* Start a session, resuming when this chat already has an id.
     `forceNew` starts that same id from scratch — used when a resume turns out
     to reference a conversation Claude Code never committed to disk. */
  async open(chatId, { forceNew = false } = {}){
    const existing = this.sessions.get(chatId);
    if (existing && !existing.exited) return this.status(chatId);

    const chat = this.api.getNode(chatId);
    if (!chat) throw new Error("No such chat: " + chatId);
    if (chat.type !== "chat") throw new Error("Not a chat node: " + chatId);

    const claudePath = locateClaude();
    if (!claudePath)
      throw new Error("Claude Code was not found. Install it, or set RESEARCH_OS_CLAUDE_PATH.");

    const workspace = this.workspaceFor(chat.projectId);

    /* Research OS owns the session id. Reuse the stored one so reopening a
       chat continues the same conversation rather than starting a new one. */
    const resume = !forceNew && !!chat.claudeSessionId;
    const sessionId = chat.claudeSessionId || randomUUID();
    if (!chat.claudeSessionId) this.api.updateNode({ id: chatId, claudeSessionId: sessionId });

    const cfgDir = path.join(this.configDir, "claude", chatId);
    const mcpConfigPath = writeMcpConfig({
      dir: cfgDir, dbPath: this.dbPath, projectId: chat.projectId,
      chatId, workspace
    });

    const session = new ClaudeSession({
      claudePath, sessionId, cwd: workspace, mcpConfigPath,
      /* An explicit allowlist: the read-only Research OS MCP tools plus the
         workspace file tools. Both halves are required — listing only the MCP
         tools left Claude unable to write anything, and listing none left the
         MCP tools denied. Bash is intentionally excluded, so shell attempts
         surface as denials in the chat instead of running unseen. */
      allowedTools: [...MCP_TOOL_NAMES, ...WORKSPACE_TOOL_NAMES],
      permissionMode: "acceptEdits",
      resume,
      model: chat.model || undefined
    });

    this._wire(session, chat);
    session.start();
    this.sessions.set(chatId, session);

    // provenance for anything the session writes
    this.watcherFor(chat.projectId).setActiveChat({
      id: chatId, title: chat.title || "Untitled chat", sessionId
    });

    this.api.recordFileEvent({
      projectId: chat.projectId, nodeId: chatId,
      kind: resume ? "claude_session_resumed" : "claude_session_started",
      actor: "user", payload: { claudeSessionId: sessionId, workspace, forceNew }
    });

    return this.status(chatId);
  }

  /* A resume that references a conversation Claude Code never wrote to disk.
     Start the same id fresh and replay whatever the user was waiting on, so
     the failure is invisible rather than a dead chat. */
  async _recoverFromMissingConversation(chat){
    const chatId = chat.id;
    if (this.recovering.has(chatId)) return false;
    this.recovering.add(chatId);
    try {
      this.api.recordFileEvent({
        projectId: chat.projectId, nodeId: chatId, kind: "claude_session_restarted",
        actor: "system", payload: {
          claudeSessionId: chat.claudeSessionId,
          reason: "no conversation on disk for this session id; started it fresh"
        }
      });
      await this.open(chatId, { forceNew: true });
      const pending = this.inFlight.get(chatId);
      const session = this.sessions.get(chatId);
      if (pending && session && !session.exited) session.send(pending);
      this.emit("claude:event", { chatId, type: "session-restarted",
        claudeSessionId: chat.claudeSessionId, replayed: !!pending });
      return true;
    } catch (err){
      this.emit("claude:event", { chatId, type: "error",
        message: "Could not restart the Claude Code session: " + err.message });
      return false;
    } finally {
      this.recovering.delete(chatId);
    }
  }

  _wire(session, chat){
    const chatId = chat.id;
    const push = (type, data) => this.emit("claude:event", { chatId, type, ...data });

    session.on("system", (d) => push("system", d));

    session.on("assistant-delta", (d) => {
      this.buffers.set(chatId, (this.buffers.get(chatId) || "") + d.text);
      push("delta", { text: d.text });
    });

    session.on("tool-use", (d) => push("tool-use", { name: d.name }));

    session.on("permission-denied", (d) => {
      /* Surfaced, never silently swallowed: the user needs to see that Claude
         tried to do something it was not allowed to do. */
      this.api.recordFileEvent({
        projectId: chat.projectId, nodeId: chatId, kind: "permission_denied",
        actor: "ai", payload: { tool: d.tool, input: d.input } });
      push("permission-denied", d);
    });

    session.on("result", (d) => {
      /* A resumed session that fails without running a single turn is the
         signature of a conversation Claude Code never wrote to disk. It
         reports this as a result BEFORE exiting, so recognise it here, keep
         the pending turn, and stay quiet — the exit handler restarts it. */
      if (session.resumed && d.isError && (d.numTurns === 0 || d.numTurns == null)){
        session.likelyMissingConversation = true;
        this.buffers.delete(chatId);
        return;
      }

      const text = (this.buffers.get(chatId) || "") || d.text || "";
      this.buffers.delete(chatId);
      this.inFlight.delete(chatId);          // the turn was answered
      if (text.trim() && !d.isError){
        const msg = this.api.appendMessage({
          nodeId: chatId, role: "assistant", content: text, actor: "ai",
          metadata: {
            provider: "claude-code", model: chat.model || null,
            claudeSessionId: session.sessionId,
            usage: d.usage, costUsd: d.costUsd, latencyMs: d.durationMs,
            denials: d.denials?.length || 0
          }
        });
        push("assistant", { message: msg });
      }
      /* Carry the failure text through. Dropping it turns every failed turn
         into an unexplained blank, which is the failure mode this whole
         error path exists to avoid. */
      push("result", { isError: d.isError, message: d.isError ? (d.text || "").trim() : "",
                       usage: d.usage, costUsd: d.costUsd,
                       durationMs: d.durationMs, denials: d.denials });
    });

    session.on("error", (d) => push("error", d));

    session.on("exit", (d) => {
      this.sessions.delete(chatId);

      /* The one exit worth handling rather than reporting: a resume whose
         conversation was never committed to disk. Restart the same id and
         replay the pending turn. */
      if (session.resumed &&
          (isMissingConversation(d.stderr) || session.likelyMissingConversation)){
        this._recoverFromMissingConversation(chat);
        return;
      }

      /* Otherwise carry the real reason out. "exited (code 1)" on its own is
         never enough to act on — stderr is what says why. */
      push("exit", { ...d, reason: (d.stderr || "").trim().split("\n")[0] || null });
    });
  }

  /* Persist the user's turn BEFORE the model sees it, so a crash or a denial
     never loses what the researcher typed. */
  async send(chatId, text){
    let session = this.sessions.get(chatId);
    if (!session || session.exited){ await this.open(chatId); session = this.sessions.get(chatId); }
    const chat = this.api.getNode(chatId);

    const userMessage = this.api.appendMessage({
      nodeId: chatId, role: "user", content: text, actor: "user" });

    // keep provenance attribution pointing at the chat that is actually running
    this.watcherFor(chat.projectId).setActiveChat({
      id: chatId, title: chat.title || "Untitled chat",
      sessionId: session.sessionId });

    /* Held until a result arrives, so a session restart can replay it instead
       of dropping what the researcher typed. */
    this.inFlight.set(chatId, text);
    session.send(text);
    return { userMessage, status: this.status(chatId) };
  }

  async close(chatId){
    const session = this.sessions.get(chatId);
    if (!session) return { closed: false };
    const how = await session.stop();
    this.sessions.delete(chatId);
    const chat = this.api.getNode(chatId);
    if (chat) this.watcherFor(chat.projectId).setActiveChat(null);
    return { closed: true, how };
  }

  async shutdown(){
    for (const id of [...this.sessions.keys()]) await this.close(id);
    for (const w of this.watchers.values()) w.stop();
    this.watchers.clear();
  }
}

module.exports = { Orchestrator };
