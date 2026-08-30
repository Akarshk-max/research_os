"use strict";
/* Joining what Claude was SEEN doing to what Claude COMMITTED.
 *
 * The distinction this file exists to make:
 *
 *     "Claude did this"   is not   "Claude recorded that it did this"
 *
 * That is not a theoretical gap. Measured, by killing real sessions at
 * controlled points: a turn interrupted AFTER a tool had fully executed and
 * returned its result over the stream left NOTHING of that tool in the session
 * log — no assistant record, no tool_use, no tool_result. The file was read.
 * Claude's history says it never happened.
 *
 * Persistence is also all-or-nothing per turn, not a partial tail: three
 * separate interruption points (before the tool, during it, after its result)
 * all committed exactly the same thing — the prompt and its attachments.
 *
 * A pure function of its inputs. No filesystem, no database, no IPC, no
 * clock. Same inputs always produce the same output, so it can be run twice
 * on one turn without inventing or duplicating anything.
 */

const { isTransientType } = require("./observation");

/* Present in both sources. Claude emitted it live AND recorded it. */
const CONFIRMED = "CONFIRMED";
/* In the session log with no live observation. Entirely normal, and the common
   case: prior history, attachments, the prompt itself, resume repair records,
   and anything another Claude Code process did. Never an error. */
const COMMITTED_ONLY = "COMMITTED-ONLY";
/* Observed live; the turn is over; it never reached the log. The operation
   really happened and may have changed the filesystem. It is missing from
   Claude's history, which is not the same as having failed. */
const OBSERVED_NONCOMMITTED = "OBSERVED-NONCOMMITTED";
/* A stream event type with no durable counterpart by design. Not a lost write. */
const TRANSIENT = "TRANSIENT";
/* Observed live, not in the log YET, and its turn is still running. The log
   lags by up to 3.5s and writes in batches, so absence proves nothing while a
   turn is open. Claiming anything else here would be a false negative. */
const UNRESOLVED = "UNRESOLVED";

const STATES = { CONFIRMED, COMMITTED_ONLY, OBSERVED_NONCOMMITTED, TRANSIENT, UNRESOLVED };

const blocksOf = (record) =>
  Array.isArray(record?.message?.content) ? record.message.content : [];
const toolUseIdsIn = (record) =>
  blocksOf(record).filter(b => b?.type === "tool_use").map(b => b.id).filter(Boolean);
const toolResultIdsIn = (record) =>
  blocksOf(record).filter(b => b?.type === "tool_result")
                  .map(b => b.tool_use_id).filter(Boolean);

/* A committed record reduced to the same shape the observation log uses, so
   the two sides can be compared without either one having to know the other's
   representation. Accepts either a raw JSONL record or an already-reduced
   index entry, because reader.js ships the reduced form over IPC. */
function committedEntry(record){
  if (!record || typeof record.uuid !== "string") return null;
  if (Array.isArray(record.toolUseIds) && !record.message)
    return { uuid: record.uuid, type: record.type ?? null,
             messageId: record.messageId ?? null,
             toolUseIds: record.toolUseIds, toolResultIds: record.toolResultIds || [] };
  return { uuid: record.uuid, type: record.type ?? null,
           messageId: record.message?.id ?? null,
           toolUseIds: toolUseIdsIn(record), toolResultIds: toolResultIdsIn(record) };
}

/* Is the turn this observation belongs to over?
 *
 * Unknown turn => treated as OPEN, never as ended. Guessing "ended" would
 * classify a live event as permanently uncommitted while its write was still
 * pending, which is the one mistake this layer must not make. */
function turnHasEnded(turns, turnId){
  if (turnId == null) return false;
  const turn = turns ? turns[turnId] : null;
  if (!turn) return false;
  return turn.status === "closed";
}

/* reconcile({ observations, committedRecords, turns })
 *
 * committedRecords MUST come from retainedNodes() — the committed tree is the
 * structural spine and is reconstructed from JSONL alone. Nothing here builds
 * a tree from the stream; the stream has no parentUuid to build one from. */
function reconcile({ observations = [], committedRecords = [], turns = {} } = {}){
  const committed = new Map();
  for (const record of committedRecords){
    const entry = committedEntry(record);
    if (entry && !committed.has(entry.uuid)) committed.set(entry.uuid, entry);
  }

  const events = [];
  const byUuid = new Map();
  const observedUuids = new Set();

  for (const obs of observations){
    if (!obs) continue;
    if (obs.uuid){
      if (observedUuids.has(obs.uuid)) continue;      // idempotent
      observedUuids.add(obs.uuid);
    }

    const match = obs.uuid ? committed.get(obs.uuid) : null;
    let state;
    if (match) state = CONFIRMED;
    else if (obs.transient ?? isTransientType(obs.type)) state = TRANSIENT;
    else if (turnHasEnded(turns, obs.turnId)) state = OBSERVED_NONCOMMITTED;
    else state = UNRESOLVED;

    const event = {
      uuid: obs.uuid ?? null,
      state,
      source: match ? "both" : "stream",
      streamType: obs.type ?? null,
      streamSubtype: obs.subtype ?? null,
      committedType: match ? match.type : null,
      messageId: obs.messageId ?? match?.messageId ?? null,
      turnId: obs.turnId ?? null,
      toolUseIds: obs.toolUseIds || [],
      toolResultIds: obs.toolResultIds || [],
      observedAt: obs.observedAt ?? null,
      at: obs.at ?? null
    };
    events.push(event);
    if (event.uuid) byUuid.set(event.uuid, event);
  }

  /* Everything the log holds that was not seen live. Emitted in the order the
     committed records were supplied, which is the tree's own order. */
  for (const [uuid, entry] of committed){
    if (observedUuids.has(uuid)) continue;
    const event = {
      uuid,
      state: COMMITTED_ONLY,
      source: "jsonl",
      streamType: null,
      streamSubtype: null,
      committedType: entry.type,
      messageId: entry.messageId,
      turnId: null,
      toolUseIds: entry.toolUseIds,
      toolResultIds: entry.toolResultIds,
      observedAt: null,
      at: null
    };
    events.push(event);
    byUuid.set(uuid, event);
  }

  return { events, byUuid, toolPairs: pairTools(events), counts: countStates(events) };
}

/* tool_use.id answers "which result belongs to this call" — a RELATIONSHIP.
 * uuid answers "is this the same event" — IDENTITY. They are different keys
 * and are deliberately not merged: a call and its result are two events with
 * two uuids that share one tool_use id, and each can be in a different state
 * (a call can commit while its result does not). */
function pairTools(events){
  const pairs = new Map();
  const need = (id) => {
    if (!pairs.has(id))
      pairs.set(id, { toolUseId: id, callUuid: null, resultUuid: null,
                      callState: null, resultState: null });
    return pairs.get(id);
  };
  for (const e of events){
    for (const id of e.toolUseIds){ const p = need(id); p.callUuid = e.uuid; p.callState = e.state; }
    for (const id of e.toolResultIds){ const p = need(id); p.resultUuid = e.uuid; p.resultState = e.state; }
  }
  return [...pairs.values()];
}

function countStates(events){
  const counts = { CONFIRMED: 0, "COMMITTED-ONLY": 0, "OBSERVED-NONCOMMITTED": 0,
                   TRANSIENT: 0, UNRESOLVED: 0 };
  for (const e of events) counts[e.state] = (counts[e.state] || 0) + 1;
  return counts;
}

/* The uuids a caller may safely treat as already present in the committed
   view. This is what lets a live tail drop the events the session log now
   carries, instead of showing each completed tool twice. */
function confirmedUuids(result){
  return new Set(result.events.filter(e => e.state === CONFIRMED).map(e => e.uuid));
}

module.exports = { reconcile, STATES, confirmedUuids, pairTools,
                   CONFIRMED, COMMITTED_ONLY, OBSERVED_NONCOMMITTED,
                   TRANSIENT, UNRESOLVED };
