"use strict";
/* Claude Code session management.
 *
 * Every mechanism here was verified empirically in the integration spike:
 * caller-owned session UUIDs, stream-json in/out, multi-turn on one process,
 * resume after exit, and a local stdio MCP server the model actually calls.
 *
 * Explicitly NOT used: PTY, terminal emulation, screen scraping, keyboard
 * automation, reading Claude's private session JSONL as an API, and
 * --dangerously-skip-permissions.
 */

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");

/* ---- executable discovery -------------------------------------------
   Claude Code ships as a native binary, not an npm package, so `which` is
   the primary route with the documented install location as fallback.
   Configurable rather than hard-coded to one machine's path. */
function locateClaude(explicit){
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.RESEARCH_OS_CLAUDE_PATH) candidates.push(process.env.RESEARCH_OS_CLAUDE_PATH);

  const home = os.homedir();
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  candidates.push(path.join(home, ".local", "bin", exe));

  for (const c of candidates){
    try { if (c && fs.existsSync(c)) return c; } catch {}
  }
  // fall back to PATH resolution
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["claude"],
                          { encoding: "utf8" });
  if (probe.status === 0){
    const first = String(probe.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  }
  return null;
}

/* ---- environment sanitisation ---------------------------------------
   If Research OS is itself launched from a Claude Code session, the parent
   injects CLAUDE_CODE_* and ANTHROPIC_BASE_URL. Inheriting those makes the
   child authenticate against the wrong context — the spike reproduced this
   exactly (`loggedIn:false` until they were stripped). Scrubbed per-child
   only; nothing global is modified. */
const SCRUB = /^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_SDK_|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_PREVIEW_|ANTHROPIC_BASE_URL$)/;

function cleanEnv(extra = {}){
  const out = {};
  const removed = [];
  for (const [k, v] of Object.entries(process.env)){
    if (SCRUB.test(k)) { removed.push(k); continue; }
    out[k] = v;
  }
  return { env: Object.assign(out, extra), removed };
}

/* ---- one live session ------------------------------------------------
   Emits: 'assistant-delta' | 'assistant' | 'tool-use' | 'result' |
          'permission-denied' | 'error' | 'exit' | 'system' */
class ClaudeSession extends EventEmitter {
  constructor({ claudePath, sessionId, cwd, mcpConfigPath, allowedTools,
                permissionMode, resume, model, logPath }){
    super();
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.child = null;
    this.busy = false;
    this.exited = false;
    this.stderr = "";
    this.resumed = !!resume;
    this.opts = { claudePath, mcpConfigPath, allowedTools, permissionMode, resume, model, logPath };
  }

  start(){
    const o = this.opts;
    const args = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      "--verbose"
    ];
    // resume replaces --session-id; passing both is rejected
    if (o.resume) args.push("--resume", this.sessionId);
    else args.push("--session-id", this.sessionId);

    if (o.mcpConfigPath) args.push("--mcp-config", o.mcpConfigPath, "--strict-mcp-config");
    if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(" "));
    if (o.permissionMode) args.push("--permission-mode", o.permissionMode);
    if (o.model) args.push("--model", o.model);

    const { env, removed } = cleanEnv();
    this.scrubbedEnv = removed;

    this.child = spawn(o.claudePath, args, {
      cwd: this.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true
    });

    let buf = "";
    this.child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0){
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        this._dispatch(ev);
      }
    });
    this.child.stderr.on("data", (d) => { this.stderr += d.toString(); });
    this.child.on("exit", (code) => {
      this.exited = true; this.busy = false;
      this.emit("exit", { code, stderr: this.stderr.slice(-2000) });
    });
    this.child.on("error", (err) => this.emit("error", { message: err.message, kind: "spawn" }));
    return this;
  }

  /* Translate the wire protocol into product-level events. The renderer must
     never see raw protocol noise. */
  _dispatch(ev){
    switch (ev.type){
      case "system":
        if (ev.subtype === "init") this.emit("system", { sessionId: ev.session_id, tools: ev.tools });
        break;
      case "stream_event": {
        const d = ev.event?.delta;
        if (d?.type === "text_delta" && d.text) this.emit("assistant-delta", { text: d.text });
        break;
      }
      case "assistant": {
        for (const b of ev.message?.content || []){
          if (b.type === "text" && b.text) this.emit("assistant", { text: b.text });
          if (b.type === "tool_use") this.emit("tool-use", { name: b.name, input: b.input });
        }
        break;
      }
      case "result": {
        this.busy = false;
        for (const d of ev.permission_denials || [])
          this.emit("permission-denied", {
            tool: d.tool_name, input: d.tool_input, toolUseId: d.tool_use_id });
        this.emit("result", {
          text: typeof ev.result === "string" ? ev.result : "",
          isError: !!ev.is_error,
          usage: ev.usage ?? null,
          costUsd: ev.total_cost_usd ?? null,
          durationMs: ev.duration_ms ?? null,
          numTurns: ev.num_turns ?? null,
          denials: ev.permission_denials || []
        });
        break;
      }
    }
  }

  send(text){
    if (this.exited) throw new Error("Claude Code session has exited.");
    this.busy = true;
    this.child.stdin.write(JSON.stringify({
      type: "user", message: { role: "user", content: [{ type: "text", text }] }
    }) + "\n");
  }

  async stop(){
    if (!this.child || this.exited) return "already-exited";
    return new Promise((resolve) => {
      const t = setTimeout(() => { try { this.child.kill(); } catch {} resolve("killed"); }, 6000);
      this.child.once("exit", (c) => { clearTimeout(t); resolve("exit:" + c); });
      try { this.child.stdin.end(); } catch {}
    });
  }
}

/* Claude Code writes a conversation to disk only after a turn completes. A
   session id that was issued but never used therefore cannot be resumed:
   `--resume <id>` exits 1 with this on stderr. Research OS persists the id at
   open time, so a chat that was opened and closed without sending anything
   would resume-fail forever. Detecting it is what lets the orchestrator start
   that same id cleanly instead of surfacing a dead end. */
const MISSING_CONVERSATION = /No conversation found with session ID/i;
const isMissingConversation = (stderr) => MISSING_CONVERSATION.test(String(stderr || ""));

/* MCP config written per chat, so each session's server is bound to exactly
   one project and one chat by environment. */
function writeMcpConfig({ dir, dbPath, projectId, chatId, workspace, logPath }){
  const serverPath = path.join(__dirname, "..", "mcp", "server.js");
  const cfg = { mcpServers: { researchos: {
    type: "stdio",
    command: process.execPath,
    args: [serverPath],
    env: {
      /* In Electron, process.execPath is electron.exe, and `electron.exe
         server.js` starts a GUI app rather than running the script — the MCP
         server then never speaks JSON-RPC on stdio and Claude sees no Research
         OS tools at all. This flag makes the Electron binary behave as plain
         Node. Ignored by a real node.exe, which is what the tests run under,
         and why they never caught this. */
      ELECTRON_RUN_AS_NODE: "1",
      ROS_DB_PATH: dbPath,
      ROS_PROJECT_ID: projectId,
      ...(chatId ? { ROS_CHAT_ID: chatId } : {}),
      ...(workspace ? { ROS_WORKSPACE: workspace } : {}),
      ...(logPath ? { ROS_MCP_LOG: logPath } : {})
    }
  }}};
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "mcp-config.json");
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

/* The Research OS MCP tools are read-only and project-scoped, so allowing them
   without a prompt is safe and keeps the model from stalling on its own
   context lookups. Filesystem and shell actions are NOT included — those stay
   under Claude Code's permission model. */
/* Built-in tools auto-approved inside the project workspace. Read/write/search
   is the work a research agent is here to do, and the workspace is the
   boundary that makes it safe.
   `Bash` is deliberately absent: arbitrary shell is the one capability worth
   an explicit prompt, and denials are surfaced in the chat rather than
   bypassed. Nothing here uses --dangerously-skip-permissions. */
const WORKSPACE_TOOL_NAMES = [
  "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"
];

const MCP_TOOL_NAMES = [
  "research_get_project", "research_get_project_context", "research_get_chat",
  "research_get_chat_context", "research_get_selected_context", "research_get_node",
  "research_search_nodes", "research_get_connected_nodes", "research_get_node_history",
  "research_list_project_files"
].map(n => `mcp__researchos__${n}`);

module.exports = { ClaudeSession, locateClaude, cleanEnv, writeMcpConfig,
                   MCP_TOOL_NAMES, WORKSPACE_TOOL_NAMES, SCRUB,
                   isMissingConversation };
