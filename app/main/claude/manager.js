"use strict";
/* ClaudeCodeManager — the one place that owns the invariant:
 *
 *     ONE Research OS chat  <->  ONE Claude Code session
 *
 * Two operations matter and they are deliberately asymmetric.
 *
 * create() must MATERIALISE a session. Claude Code writes a conversation to
 * disk only once a turn completes, so a session id that was merely generated
 * can never be resumed. This is the specific bug in the previous
 * implementation: it persisted an id at open time, before any turn, and then
 * needed a silent restart-and-replay to cover for the resume failures that
 * caused. Here, creation runs one real turn and writes the chat row only after
 * Claude has committed a conversation for that id. The chat record therefore
 * cannot precede a real session, and no recovery path is needed because the
 * failure it existed for is gone.
 *
 * Note what "succeeded" means: the session must EXIST and be resumable. The
 * first turn erroring — a blocked account, an expired login — is reported
 * alongside the chat rather than treated as a failure to create it, because
 * the session is real either way and the user needs to see both facts.
 *
 * open() must RESUME and nothing else. If the session cannot be resumed the
 * error is raised. A replacement session is never created silently — that
 * would break the 1:1 mapping the user cannot see being broken.
 */

const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const { ClaudeProcess, waitForResumeReady, waitForResult } = require("./session");
const { fileInfoFor } = require("./tools");
const { ObservationLog } = require("./observation");
const { conversationOnDisk } = require("./locate");
const { classifyError } = require("./auth");

/* The turn that makes the session real. It also writes the chat's identity
   into the conversation, which is what lets a resume be *verified* rather than
   assumed: ask a resumed session which chat it belongs to and it answers from
   its own history. */
function identityPrompt({ chatId, title, cwd }){
  return [
    "You are the Claude Code session bound to a Research OS chat node.",
    "  Research OS chat id: " + chatId,
    "  Chat title: " + (title || "(untitled)"),
    "  Working directory: " + cwd,
    "Remember the chat id for the rest of this session.",
    "Reply with exactly this and nothing else: RESEARCH_OS_READY " + chatId
  ].join("\n");
}

/* Used by the tests to prove a resumed session is the same conversation. */
const RECALL_PROMPT =
  "Which Research OS chat id were you bound to at the start of this session? " +
  "Reply with only that id and nothing else.";

/* settleMs: how long a resumed process must survive before it is considered
   live. See waitForResumeReady — an unknown session id dies in ~5s, so this
   has to be comfortably longer than that. */
const DEFAULT_TIMEOUTS = { turnMs: 180_000, settleMs: 8_000, stopMs: 8_000 };
const LIVE_EVENT_LIMIT = 500;

class ClaudeCodeManager {
  constructor({ db, launcher, emit, timeouts, model, hasConversation, auth } = {}){
    if (!db) throw new Error("ClaudeCodeManager needs a database.");
    if (!launcher) throw new Error("Claude Code was not found. Install it, or set RESEARCH_OS_CLAUDE_PATH.");
    this.db = db;
    this.launcher = launcher;
    /* "does Claude hold a conversation for this session id" — injectable so
       the tests can ask about their own stand-in store. true | false | null,
       where null means the store could not be read. */
    this.hasConversation = hasConversation || conversationOnDisk;
    /* Optional ClaudeAuth. Sessions do not perform authentication; they only
       report a server-side refusal so it surfaces in the authentication panel
       instead of only inside one chat. */
    this.auth = auth || null;
    this.model = model || null;
    this.emit = emit || (() => {});
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...(timeouts || {}) };
    this.live = new Map();      // chatId -> ClaudeProcess
    /* Live tool activity for the chat currently running, kept in memory only.
       The session log is the durable record; this exists so the UI can show
       what is happening before the turn finishes. Bounded so a long session
       cannot grow without limit. */
    this.liveEvents = new Map(); // chatId -> [{toolCallId, toolName, input, ...}]
    /* The LIVE side of reconciliation: every stream frame reduced to its
       identity, keyed by uuid, plus the turn it belonged to. Separate from
       liveEvents, which is the tool tail the UI renders and covers only tool
       activity. In memory only, bounded, never written to the database. */
    this.observations = new Map(); // chatId -> ObservationLog
    this.starting = new Set();  // chatIds whose resume is being confirmed
    this.errors = new Map();    // chatId -> last error message
    this.queues = new Map();    // chatId -> promise chain
  }

  /* Operations on one chat run one at a time. Without this, a double-click
     spawns two resume processes for the same session id. */
  _serial(chatId, fn){
    const prev = this.queues.get(chatId) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(chatId, next.catch(() => {}));
    return next;
  }

  /* ------------------------------------------------------------- status */
  status(chatId){
    const chat = this.db.getChat(chatId);
    if (!chat) return { exists: false, chatId };
    const proc = this.live.get(chatId);
    return {
      exists: true,
      chatId: chat.id,
      title: chat.title,
      provider: chat.provider,
      sessionId: chat.sessionId,
      cwd: chat.cwd,
      running: !!proc && !proc.exited,
      /* A resume has no positive "ready" event to wait for, so confirming one
         takes a few seconds. Reported so the UI can say "opening" rather than
         look inert. */
      starting: this.starting.has(chatId),
      busy: !!proc?.busy,
      lastError: this.errors.get(chatId) || null
    };
  }

  _push(chatId){ this.emit("chat:status", this.status(chatId)); }

  /* ------------------------------------------------------------- create */
  /* Returns the persisted chat. Throws if no session could be established —
     in which case nothing is written and no half-real node appears. */
  async create({ projectId, title, x = 0, y = 0 }){
    const project = this.db.getProject(projectId);
    if (!project) throw new Error("No such project: " + projectId);
    assertDirectory(project.path);

    /* Ids are generated up front but persisted last. Claude requires a UUID
       for --session-id, so the session id is a UUID while the chat id stays a
       readable Research OS id — they are different namespaces on purpose. */
    const chatId = "ch_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const sessionId = randomUUID();
    const cwd = project.path;
    const chatTitle = title || "Chat " + (this.db.countChats(projectId) + 1);

    const proc = new ClaudeProcess({
      launcher: this.launcher, sessionId, cwd, mode: "new", model: this.model
    });
    proc.start();

    let result;
    try {
      /* The message goes first. Claude announces the session only once it has
         input to work on, so waiting for `init` before sending would wait
         forever. */
      proc.send(identityPrompt({ chatId, title: chatTitle, cwd }));
      result = await waitForResult(proc, { timeoutMs: this.timeouts.turnMs });

      /* Research OS owns this id. If Claude reports a different one our whole
         mapping is a fiction, so fail loudly rather than store the wrong id. */
      const announced = proc.initInfo?.sessionId;
      if (!announced)
        throw new Error("Claude Code never announced a session id.");
      if (announced !== sessionId)
        throw new Error("Claude Code started session " + announced +
                        " instead of the requested " + sessionId + ".");

      /* Ending stdin lets Claude finish and commit the conversation. Without
         waiting for the exit we would write the chat row while the session was
         still only in memory. */
      await proc.stop({ graceMs: this.timeouts.stopMs });
    } catch (err){
      await proc.stop({ graceMs: 2000 }).catch(() => {});
      throw err;
    }

    /* The real test of "this session exists": Claude has committed a
       conversation for it, so `--resume` will find one. `null` means we cannot
       see Claude's store (a custom layout) — unknown is not the same as absent
       and must not fail a creation that otherwise succeeded. */
    /* An authentication or access failure must leave NOTHING behind: no chat
       node, no persisted session id. The Claude-side conversation may exist,
       but a node the user can never talk to is worse than no node, and the
       fix is to authenticate rather than to retry. */
    if (result.isError){
      const kind = this.auth ? this.auth.reportTurnFailure(result.text)
                             : classifyError(result.text);
      if (kind){
        const err = new Error(
          (kind === "access_denied"
            ? "Claude Code is authenticated but not permitted to run: "
            : "Claude Code is not authenticated: ") +
          (result.text || "").trim());
        err.code = kind;
        throw err;                      // nothing was written
      }
    }

    const onDisk = this.hasConversation(sessionId);
    if (onDisk === false)
      throw new Error("Claude Code did not commit a conversation for session " +
                      sessionId + ", so it could not be resumed. No chat was created." +
                      (result.isError && result.text ? " Claude reported: " + result.text : ""));

    const chat = this.db.insertChat({
      id: chatId, projectId, title: chatTitle, provider: "claude-code",
      sessionId, cwd, x, y
    });

    const initTurn = result.isError
      ? { ok: false, error: (result.text || "The first turn failed.").trim() }
      : { ok: true, text: result.text };
    if (!initTurn.ok) this.errors.set(chatId, initTurn.error);

    this._push(chatId);
    return { chat, conversationOnDisk: onDisk, initTurn };
  }

  /* --------------------------------------------------------------- open */
  /* Resume the chat's own session. Never creates a new one. */
  open(chatId){
    return this._serial(chatId, () => this._resume(chatId));
  }

  /* The body of open(), without the queue. send() calls this directly because
     it is already inside the queue — going back through open() would wait on
     the operation it is part of. */
  async _resume(chatId){
    const chat = this.db.getChat(chatId);
    if (!chat) throw new Error("No such chat: " + chatId);

    const existing = this.live.get(chatId);
    if (existing && !existing.exited) return this.status(chatId);

    assertDirectory(chat.cwd, "The working directory for this chat no longer exists: " + chat.cwd);

    /* Cheap pre-flight: if Claude has no conversation for this id, resuming
       will fail in about five seconds anyway. Checking first turns the common
       failure into an instant, specific error instead of a wait. `null` means
       we cannot see the store, in which case only the spawn can tell us. */
    if (this.hasConversation(chat.sessionId) === false){
      const err = new Error("Claude Code has no conversation with session id " +
                            chat.sessionId + ". It cannot be resumed.");
      err.code = "missing_conversation";
      this.errors.set(chatId, err.message);
      this._push(chatId);
      throw err;
    }

    const proc = new ClaudeProcess({
      launcher: this.launcher, sessionId: chat.sessionId, cwd: chat.cwd,
      mode: "resume", model: this.model
    });
    proc.start();
    this.starting.add(chatId);
    this._push(chatId);

    try {
      await waitForResumeReady(proc, { settleMs: this.timeouts.settleMs });
    } catch (err){
      this.starting.delete(chatId);
      await proc.stop({ graceMs: 2000 }).catch(() => {});
      this.errors.set(chatId, err.message);
      this._push(chatId);
      throw err;         // no replacement session, by design
    }

    this.starting.delete(chatId);
    this.errors.delete(chatId);
    this.live.set(chatId, proc);
    this._wireActivity(chatId, proc);
    proc.on("exit", () => {
      if (this.live.get(chatId) === proc) this.live.delete(chatId);
      this._push(chatId);
    });
    this._push(chatId);
    return this.status(chatId);
  }

  /* --------------------------------------------------------------- send */
  /* Minimal by design: one turn in, the reply text out. Messages are not
     persisted in Phase 1 — this exists so a human or a test can confirm that
     a resumed session really is the same conversation. */
  send(chatId, text){
    return this._serial(chatId, async () => {
      let proc = this.live.get(chatId);
      if (!proc || proc.exited){
        await this._resume(chatId);
        proc = this.live.get(chatId);
      }
      proc.send(text);
      this._push(chatId);
      try {
        const result = await waitForResult(proc, { timeoutMs: this.timeouts.turnMs });
        /* A resumed session announces itself on its first turn. This is the
           moment the 1:1 mapping is confirmed against Claude rather than
           assumed from our own records. */
        const chat = this.db.getChat(chatId);
        const announced = proc.initInfo?.sessionId;
        if (announced && chat && announced !== chat.sessionId)
          throw new Error("This chat is talking to session " + announced +
                          " but owns " + chat.sessionId + ".");
        if (result.isError && this.auth) this.auth.reportTurnFailure(result.text);
        this._push(chatId);
        return { text: result.text, isError: result.isError, costUsd: result.costUsd };
      } catch (err){
        this.errors.set(chatId, err.message);
        this._push(chatId);
        throw err;
      }
    });
  }

  /* --------------------------------------------------------- live activity */
  /* Structured tool events straight off the stream. Nothing is parsed out of
     prose, and nothing is persisted — reopening the chat reads the session log
     instead, which is authoritative. */
  _wireActivity(chatId, proc){
    const list = () => {
      if (!this.liveEvents.has(chatId)) this.liveEvents.set(chatId, []);
      return this.liveEvents.get(chatId);
    };

    /* Identity evidence for the whole stream, not just tools. This is what
       lifts the old limitation that only tool calls could ever be related to
       committed history. */
    const log = this.observationLog(chatId);
    proc.on("observation", (obs) => log.record(obs));
    proc.on("turn-start", ({ turnId }) => log.openTurn(turnId));
    proc.on("turn-end", ({ turnId, reason }) => log.closeTurn(turnId, { reason }));

    proc.on("tool-use", (d) => {
      const events = list();
      events.push({ toolCallId: d.toolCallId, toolName: d.toolName, input: d.input,
                    /* the call record's identity — carried so the live tail can
                       be joined to the session log by uuid, not by tool id */
                    uuid: d.uuid ?? null, turnId: d.turnId ?? null,
                    messageId: d.messageId ?? null,
                    calledAt: new Date().toISOString(), isError: false, pending: true,
                    result: undefined, structured: null });
      if (events.length > LIVE_EVENT_LIMIT) events.splice(0, events.length - LIVE_EVENT_LIMIT);
      this.emit("chat:activity", { chatId, event: events[events.length - 1] });
    });

    proc.on("tool-result", (d) => {
      const events = list();
      const call = [...events].reverse().find(e => e.toolCallId === d.toolCallId);
      if (!call) return;
      call.pending = false;
      call.isError = d.isError;
      call.result = d.result;
      /* The result is a SEPARATE event with its own uuid; it shares only the
         tool_use id with the call. Both are kept, because either can commit
         without the other. */
      call.resultUuid = d.uuid ?? null;
      /* A failed tool returns a STRING here, so the shape is checked before it
         is treated as structured data. */
      call.structured = !d.isError && d.result && typeof d.result === "object" &&
                        !Array.isArray(d.result) ? d.result : null;
      call.completedAt = d.at || new Date().toISOString();
      call.file = fileInfoFor(call.toolName, call.input, call.structured, call.isError);
      this.emit("chat:activity", { chatId, event: call });
    });
  }

  /* What the running session has done so far, for the live tail in the UI. */
  activity(chatId){
    return (this.liveEvents.get(chatId) || []).slice();
  }

  /* The live observation log for a chat, created on first use. Survives a
     process being replaced by a resume, because observations belong to the
     chat's session, not to one child process. */
  observationLog(chatId){
    if (!this.observations.has(chatId))
      this.observations.set(chatId, new ObservationLog());
    return this.observations.get(chatId);
  }

  /* The inputs the reconciler needs from the live side. Deliberately returns
     data, not a reconciled result: reconcile() is pure and the committed side
     comes from the reader, which the manager does not own. */
  observed(chatId){
    const log = this.observations.get(chatId);
    const liveEvents = this.activity(chatId);
    if (!log) return { observations: [], turns: {}, liveEvents };
    return { observations: log.observations(), turns: log.turns(), liveEvents };
  }

  /* Drop the in-memory live state for a chat that no longer exists. The
     session log is Claude's and is left untouched. */
  forget(chatId){
    this.observations.delete(chatId);
    this.liveEvents.delete(chatId);
    this.errors.delete(chatId);
    this.queues.delete(chatId);
  }

  /* -------------------------------------------------------------- close */
  async close(chatId){
    const proc = this.live.get(chatId);
    if (!proc) return { closed: false };
    const how = await proc.stop({ graceMs: this.timeouts.stopMs });
    this.live.delete(chatId);
    this._push(chatId);
    return { closed: true, how };
  }

  async shutdown(){
    await Promise.all([...this.live.keys()].map(id => this.close(id).catch(() => {})));
  }
}

function assertDirectory(dir, message){
  let st;
  try { st = fs.statSync(dir); }
  catch { throw new Error(message || ("Directory does not exist: " + dir)); }
  if (!st.isDirectory()) throw new Error(message || ("Not a directory: " + dir));
}

module.exports = { ClaudeCodeManager, identityPrompt, RECALL_PROMPT, DEFAULT_TIMEOUTS };
