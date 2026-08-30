"use strict";
/* One Claude Code process, wrapped.
 *
 * Deliberately not used: PTY, terminal emulation, screen scraping, keyboard
 * automation, reading Claude's conversation JSONL as an API, and
 * --dangerously-skip-permissions. The only channel is stream-json over stdio,
 * which is a supported, documented interface.
 *
 * This class knows nothing about chats, projects or the database. It starts a
 * process, turns the wire protocol into four events, and stops. Everything
 * about identity and persistence lives in manager.js.
 */

const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { observationFrom } = require("./observation");

/* If Research OS is itself launched from a Claude Code session, the parent
   injects CLAUDE_CODE_* and ANTHROPIC_BASE_URL into the environment. A child
   that inherits them authenticates against the parent's context instead of the
   user's own subscription and reports logged-out. Scrubbed per child; nothing
   global is touched. */
const SCRUB = /^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_SDK_|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_PREVIEW_|ANTHROPIC_BASE_URL$)/;

function cleanEnv(extra = {}){
  const env = {};
  const removed = [];
  for (const [k, v] of Object.entries(process.env)){
    if (SCRUB.test(k)) { removed.push(k); continue; }
    env[k] = v;
  }
  return { env: Object.assign(env, extra), removed };
}

/* A resume whose conversation Claude never committed to disk. Recognised so
   the manager can report it as the specific failure it is, instead of a bare
   "exited (code 1)". It is never recovered from silently. */
const MISSING_CONVERSATION = /No conversation found with session ID/i;
const isMissingConversation = (stderr) => MISSING_CONVERSATION.test(String(stderr || ""));

/* Emits: 'observation' {uuid,...}      — EVERY frame, before the switch
          'turn-start' {turnId} | 'turn-end' {turnId, reason}
          'init' {sessionId} | 'assistant' {text} | 'message' {...}
          'system' {...} | 'tool-use' {...} | 'tool-result' {...}
          'result' {...} | 'exit' {code, stderr} | 'error' {message}     */
class ClaudeProcess extends EventEmitter {
  /* mode: "new"    -> --session-id <id>  (a session Research OS names)
           "resume" -> --resume <id>      (that same session, later)
     Passing both is rejected by the CLI, which is why this is one enum and
     not two booleans. */
  constructor({ launcher, sessionId, cwd, mode, model, env }){
    super();
    if (mode !== "new" && mode !== "resume") throw new Error("mode must be 'new' or 'resume'");
    this.launcher = launcher;
    this.sessionId = sessionId;
    this.cwd = cwd;
    this.mode = mode;
    this.model = model || null;
    this.extraEnv = env || {};
    this.child = null;
    this.exited = false;
    this.busy = false;
    this.stderr = "";
    /* Set when Claude announces the session. Measured behaviour: in
       stream-json input mode this arrives only AFTER the first user message,
       not at startup — so nothing may wait for it before sending. */
    this.initInfo = null;
    /* Turn boundaries, tracked from real events rather than timers.
     *
     * Whether a stream event ever reached the session log can only be decided
     * once its turn is over: the log lags by up to 3.5s and commits in
     * batches. A turn opens when a message is sent and closes on `result` or
     * on the process exiting — never on a timeout. */
    this.turnSeq = 0;
    this.currentTurnId = null;
  }

  _startTurn(){
    this.currentTurnId = "turn-" + (++this.turnSeq);
    this.emit("turn-start", { turnId: this.currentTurnId });
    return this.currentTurnId;
  }

  _endTurn(reason){
    if (!this.currentTurnId) return;
    const turnId = this.currentTurnId;
    this.currentTurnId = null;
    this.emit("turn-end", { turnId, reason });
  }

  args(){
    const a = [
      ...this.launcher.baseArgs,
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose"
    ];
    if (this.mode === "resume") a.push("--resume", this.sessionId);
    else a.push("--session-id", this.sessionId);
    if (this.model) a.push("--model", this.model);
    /* No --permission-mode and no --allowedTools. Phase 1 establishes session
       identity and nothing else; in --print mode Claude cannot prompt, so tool
       requests are denied and reported rather than silently granted. */
    return a;
  }

  start(){
    const { env, removed } = cleanEnv(this.extraEnv);
    this.scrubbedEnv = removed;
    this.child = spawn(this.launcher.command, this.args(), {
      cwd: this.cwd, env, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, shell: !!this.launcher.useShell
    });

    let buf = "";
    this.child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0){
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        this._dispatch(ev);
      }
    });
    this.child.stderr.on("data", (d) => { this.stderr += d.toString(); });
    this.child.on("error", (err) => this.emit("error", { message: err.message }));
    this.child.on("exit", (code) => {
      this.exited = true;
      this.busy = false;
      /* A turn still open when the process dies was interrupted. Anything it
         streamed but never committed is settled by this, not by a timer. */
      this._endTurn(code === 0 ? "process-exit" : "interrupted");
      this.emit("exit", { code, stderr: this.stderr.slice(-4000) });
    });
    return this;
  }

  /* The wire protocol, turned into product events.
   *
   * The earlier version kept only `init`, assistant text and `result`, which
   * threw away everything needed to know what Claude actually did — in
   * particular the `user` frames, whose `tool_use_result` is the entire file
   * provenance signal. Measured against the session log: the stream's
   * `tool_use_result` is the same payload the JSONL stores as `toolUseResult`,
   * field for field, so provenance can be built live without ever reading
   * Claude's private store. */
  _dispatch(ev){
    /* Identity first, before any type-specific handling, so nothing can be
       dropped by the switch below without having been observed.
       `rate_limit_event` has no case here and used to vanish silently.
       Measured: EVERY stream event carries `uuid`, and none carries
       `parentUuid` — so this is identity evidence, never structure. */
    this.emit("observation", observationFrom(ev, { turnId: this.currentTurnId }));

    switch (ev.type){
      case "system":
        if (ev.subtype === "init"){
          this.initInfo = {
            sessionId: ev.session_id, model: ev.model ?? null, cwd: ev.cwd ?? null,
            tools: ev.tools ?? [], permissionMode: ev.permissionMode ?? null,
            mcpServers: ev.mcp_servers ?? [], claudeCodeVersion: ev.claude_code_version ?? null,
            apiKeySource: ev.apiKeySource ?? null
          };
          this.emit("init", this.initInfo);
        } else {
          this.emit("system", { subtype: ev.subtype ?? null, ...ev });
        }
        break;

      case "assistant": {
        const blocks = ev.message?.content || [];
        /* Kept for the turn accumulator, which needs the text as it arrives. */
        for (const b of blocks)
          if (b.type === "text" && b.text) this.emit("assistant", { text: b.text });

        /* Structured, never scraped: id, name and input come straight off the
           block. */
        for (const b of blocks)
          if (b.type === "tool_use")
            this.emit("tool-use", { toolCallId: b.id, toolName: b.name,
                                    input: b.input ?? {},
                                    /* the record's own identity, so a live tool
                                       event can be joined to the session log */
                                    uuid: ev.uuid ?? null,
                                    turnId: this.currentTurnId,
                                    messageId: ev.message?.id ?? null,
                                    parentToolUseId: ev.parent_tool_use_id ?? null });

        this.emit("message", {
          messageId: ev.message?.id ?? null,
          model: ev.message?.model ?? null,
          blocks,
          usage: ev.message?.usage ?? null,
          stopReason: ev.message?.stop_reason ?? null,
          requestId: ev.request_id ?? null
        });
        break;
      }

      case "user": {
        /* Where tool results arrive. `tool_use_result` sits at the top level of
           the frame, beside the message, exactly as `toolUseResult` does in the
           session log. */
        for (const b of ev.message?.content || []){
          if (b.type !== "tool_result") continue;
          this.emit("tool-result", {
            toolCallId: b.tool_use_id,
            /* the RESULT record's own uuid — a different event from the call,
               sharing only the tool_use id */
            uuid: ev.uuid ?? null,
            turnId: this.currentTurnId,
            isError: b.is_error === true,
            /* Left raw on purpose: on failure this is a STRING, not an object.
               Consumers must check isError before reading fields. */
            result: ev.tool_use_result,
            at: ev.timestamp ?? null
          });
        }
        break;
      }

      case "result":
        this.busy = false;
        /* The turn is conclusively over. Only now can a stream event that
           never reached the log be called uncommitted rather than pending. */
        this._endTurn("completed");
        this.emit("result", {
          text: typeof ev.result === "string" ? ev.result : "",
          isError: !!ev.is_error,
          numTurns: ev.num_turns ?? null,
          costUsd: ev.total_cost_usd ?? null,
          durationMs: ev.duration_ms ?? null,
          usage: ev.usage ?? null,
          modelUsage: ev.modelUsage ?? null,
          apiErrorStatus: ev.api_error_status ?? null,
          /* Surfaced rather than swallowed: the user needs to see that Claude
             tried something it was not permitted to do. */
          permissionDenials: ev.permission_denials ?? []
        });
        break;
    }
  }

  send(text){
    if (this.exited) throw new Error("This Claude Code process has exited.");
    this.busy = true;
    this._startTurn();
    this.child.stdin.write(JSON.stringify({
      type: "user", message: { role: "user", content: [{ type: "text", text }] }
    }) + "\n");
  }

  /* Closing stdin is how a --print session ends cleanly: Claude finishes,
     writes the conversation to disk, and exits 0. Killing skips that write,
     which is exactly what would leave a session unresumable. */
  endInput(){ try { this.child?.stdin.end(); } catch {} }

  async stop({ graceMs = 8000 } = {}){
    if (!this.child || this.exited) return "already-exited";
    return new Promise((resolve) => {
      const t = setTimeout(() => { try { this.child.kill(); } catch {} resolve("killed"); }, graceMs);
      this.child.once("exit", (c) => { clearTimeout(t); resolve("exit:" + c); });
      this.endInput();
    });
  }
}

/* ---- promise helpers -------------------------------------------------
   Every wait also resolves on the process exiting, so a failure can never
   hang the caller waiting for an event that will never arrive. */

/* Resume is validated by Claude BEFORE it reads stdin: an unknown session id
   produces stderr and a non-zero exit within a few seconds, with no turn run
   and nothing billed. There is no positive "ready" event to wait for — a
   resumed session stays silent until it is given a message — so readiness is
   the absence of an early failure. `settleMs` must therefore comfortably
   exceed the observed failure time (~4.7s locally). */
function waitForResumeReady(proc, { settleMs }){
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      proc.off("exit", onExit); proc.off("error", onErr);
    };
    const onExit = (d) => { cleanup(); reject(exitError(proc, d)); };
    const onErr  = (d) => { cleanup(); reject(new Error(d.message)); };
    const timer = setTimeout(() => { cleanup(); resolve({ settled: true }); }, settleMs);
    proc.on("exit", onExit); proc.on("error", onErr);
  });
}

function waitForResult(proc, { timeoutMs }){
  return new Promise((resolve, reject) => {
    let text = "";
    const onAssistant = (d) => { text += d.text; };
    const cleanup = () => {
      clearTimeout(timer);
      proc.off("assistant", onAssistant); proc.off("result", onResult);
      proc.off("exit", onExit); proc.off("error", onErr);
    };
    const onResult = (d) => { cleanup(); resolve({ ...d, text: (text.trim() || d.text || "") }); };
    const onExit = (d) => { cleanup(); reject(exitError(proc, d)); };
    const onErr  = (d) => { cleanup(); reject(new Error(d.message)); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Claude Code did not answer within " + Math.round(timeoutMs / 1000) + "s."));
    }, timeoutMs);
    proc.on("assistant", onAssistant); proc.on("result", onResult);
    proc.on("exit", onExit); proc.on("error", onErr);
  });
}

/* "exited (code 1)" on its own is never actionable, so the reason travels with
   the error and the missing-conversation case is named explicitly. */
function exitError(proc, d){
  const reason = String(d.stderr || "").trim().split("\n").filter(Boolean).pop() || "";
  const missing = isMissingConversation(d.stderr);
  const err = new Error(missing
    ? "Claude Code has no conversation with session id " + proc.sessionId + ". It cannot be resumed."
    : "Claude Code exited (code " + d.code + ")" + (reason ? ": " + reason : "."));
  err.code = missing ? "missing_conversation" : "claude_exit";
  err.exitCode = d.code;
  err.stderr = d.stderr;
  return err;
}

module.exports = { ClaudeProcess, waitForResumeReady, waitForResult, cleanEnv,
                   isMissingConversation, SCRUB };
