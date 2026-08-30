"use strict";
/* The LIVE side of the session: what Claude Code was seen doing.
 *
 * stream-json and the JSONL session log are two independent sources over one
 * identity space, not two stages of one pipeline. Measured, on real turns:
 *
 *   - every stream event carries `uuid`; NONE carries `parentUuid`
 *   - only `assistant` and `user` frames ever reach the session log
 *   - the log also contains records the stream never emits (the prompt itself,
 *     attachments, and repair records written at resume time)
 *   - the log lags the stream by 130ms-3.5s and commits in TURN-SIZED BATCHES:
 *     six events spanning 3.4 seconds landed in a single write
 *
 * So this log records what was observed and nothing more. It never builds a
 * tree — the stream has no parent links to build one from — and it never
 * decides whether something was persisted. That is the reconciler's job, and
 * it cannot be answered until a turn has ended.
 *
 * In memory only. Nothing here is written to the database.
 */

/* Stream event types that have NO durable counterpart by design. Measured
   across every captured turn: of the observed types, only `assistant` and
   `user` were ever found in the session log. `system` covers init,
   thinking_tokens and post_turn_summary; `result` carries cost and usage,
   which exist nowhere else. Their absence from the log is not a lost write. */
const TRANSIENT_STREAM_TYPES = new Set(["system", "rate_limit_event", "result"]);

const isTransientType = (type) => TRANSIENT_STREAM_TYPES.has(type);

/* One stream frame, reduced to what reconciliation needs.
 *
 * Deliberately NOT kept: message content, tool inputs and tool results. A
 * single Read result can be megabytes, and the live tool tail in manager.js
 * already holds what the UI needs. This is an identity record. */
function observationFrom(event, { turnId = null, observedAt = null } = {}){
  if (!event || typeof event !== "object") return null;
  const content = event.message?.content;
  const blocks = Array.isArray(content) ? content : [];
  return {
    /* the join key, and the whole reason this record exists */
    uuid: typeof event.uuid === "string" ? event.uuid : null,
    type: event.type ?? null,
    subtype: event.subtype ?? null,
    sessionId: event.session_id ?? null,
    /* groups records belonging to one logical assistant message; NOT identity */
    messageId: event.message?.id ?? null,
    /* relates a call to its result; NOT identity */
    toolUseIds: blocks.filter(b => b?.type === "tool_use").map(b => b.id).filter(Boolean),
    toolResultIds: blocks.filter(b => b?.type === "tool_result")
                         .map(b => b.tool_use_id).filter(Boolean),
    blockTypes: blocks.map(b => b?.type ?? null),
    /* Claude stamps `timestamp` on user frames only; assistant frames have none */
    at: event.timestamp ?? null,
    observedAt: observedAt || new Date().toISOString(),
    turnId,
    transient: isTransientType(event.type)
  };
}

/* Bounded, ordered, idempotent. Recording the same uuid twice is a no-op, so
   a caller that replays the stream cannot inflate the log. */
class ObservationLog {
  constructor({ limit = 2000 } = {}){
    this.limit = limit;
    this.byUuid = new Map();     // uuid -> observation
    this.anonymous = [];         // observations that arrived without a uuid
    this.turnStates = new Map(); // turnId -> { status, reason, ... }
  }

  openTurn(turnId, { at = null } = {}){
    if (turnId == null) return null;
    /* Reopening a closed turn would let a settled classification flip back to
       UNRESOLVED, so it is refused. */
    const existing = this.turnStates.get(turnId);
    if (existing) return existing;
    const turn = { id: turnId, status: "open", reason: null,
                   startedAt: at || new Date().toISOString(), endedAt: null };
    this.turnStates.set(turnId, turn);
    return turn;
  }

  /* reason: "completed" | "interrupted" | whatever the caller observed. The
     reconciler only reads `status`; the reason travels for reporting. */
  closeTurn(turnId, { reason = "completed", at = null } = {}){
    if (turnId == null) return null;
    const turn = this.turnStates.get(turnId) || this.openTurn(turnId);
    if (turn.status === "closed") return turn;
    turn.status = "closed";
    turn.reason = reason;
    turn.endedAt = at || new Date().toISOString();
    return turn;
  }

  /* Any turn still open when the process dies is interrupted, by definition. */
  closeAllTurns({ reason = "interrupted", at = null } = {}){
    const closed = [];
    for (const turn of this.turnStates.values())
      if (turn.status === "open"){ this.closeTurn(turn.id, { reason, at }); closed.push(turn.id); }
    return closed;
  }

  record(observation){
    if (!observation) return null;
    if (observation.uuid){
      const seen = this.byUuid.get(observation.uuid);
      if (seen) return seen;                      // idempotent
      this.byUuid.set(observation.uuid, observation);
      this._trim();
      return observation;
    }
    /* No uuid means it can never be joined. Kept so it is not silently lost,
       but never counted as evidence about a committed record. */
    this.anonymous.push(observation);
    if (this.anonymous.length > this.limit)
      this.anonymous.splice(0, this.anonymous.length - this.limit);
    return observation;
  }

  /* Oldest first — Map preserves insertion order, which is stream order. */
  _trim(){
    if (this.byUuid.size <= this.limit) return;
    const drop = this.byUuid.size - this.limit;
    let i = 0;
    for (const key of this.byUuid.keys()){
      if (i++ >= drop) break;
      this.byUuid.delete(key);
    }
  }

  observations(){ return [...this.byUuid.values(), ...this.anonymous]; }

  /* Plain data, so the reconciler stays pure and testable. */
  turns(){
    const out = {};
    for (const [id, t] of this.turnStates)
      out[id] = { status: t.status, reason: t.reason,
                  startedAt: t.startedAt, endedAt: t.endedAt };
    return out;
  }

  get size(){ return this.byUuid.size + this.anonymous.length; }

  clear(){ this.byUuid.clear(); this.anonymous.length = 0; this.turnStates.clear(); }
}

module.exports = { ObservationLog, observationFrom, isTransientType,
                   TRANSIENT_STREAM_TYPES };
