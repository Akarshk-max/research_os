"use strict";
/* Reconciliation: joining what Claude was SEEN doing to what it COMMITTED.
 *
 * Every fixture here is shaped after real captured behaviour:
 *   - stream frames carry `uuid` and never carry `parentUuid`
 *   - only `assistant` and `user` frames ever reach the session log
 *   - the log also holds records the stream never emits (the prompt itself,
 *     attachments, resume repair records)
 *   - the log lags by up to 3.5s and commits in turn-sized batches, so
 *     absence during an open turn means nothing
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { reconcile, confirmedUuids, CONFIRMED, COMMITTED_ONLY,
        OBSERVED_NONCOMMITTED, TRANSIENT, UNRESOLVED } = require("../app/main/claude/reconcile");
const { ObservationLog, observationFrom, isTransientType } =
        require("../app/main/claude/observation");
const { buildTree, retainedNodes } = require("../app/main/claude/tree");

/* ---------------------------------------------------------------- helpers */

/* A stream frame as Claude actually emits it. */
const streamAssistant = (uuid, messageId, blocks = [{ type: "text", text: "hi" }]) =>
  ({ type: "assistant", uuid, session_id: "s1", message: { id: messageId, content: blocks } });
const streamUser = (uuid, blocks) =>
  ({ type: "user", uuid, session_id: "s1", timestamp: "2026-01-01T00:00:00Z",
     message: { content: blocks } });

/* A JSONL chain record. `parentUuid` exists ONLY here. */
const jsonl = (uuid, type, parentUuid, extra = {}) =>
  ({ uuid, type, parentUuid, ...extra });
const jsonlAssistant = (uuid, parentUuid, messageId, blocks = [{ type: "text", text: "hi" }]) =>
  jsonl(uuid, "assistant", parentUuid, { message: { id: messageId, content: blocks } });
const jsonlUser = (uuid, parentUuid, blocks) =>
  jsonl(uuid, "user", parentUuid, { message: { content: blocks } });

const observe = (event, turnId) => observationFrom(event, { turnId });
const stateOf = (result, uuid) => result.byUuid.get(uuid)?.state;

const OPEN = { t1: { status: "open" } };
const ENDED = { t1: { status: "closed", reason: "interrupted" } };

/* ------------------------------------------------------------------ tests */

test("Test A — an event in both sources is CONFIRMED", () => {
  const result = reconcile({
    observations: [observe(streamAssistant("A", "msg_1"), "t1")],
    committedRecords: [jsonlAssistant("A", null, "msg_1")],
    turns: ENDED
  });
  assert.equal(stateOf(result, "A"), CONFIRMED);
  assert.equal(result.byUuid.get("A").source, "both");
});

test("Test B — a record with no live observation is COMMITTED-ONLY", () => {
  const result = reconcile({
    observations: [],
    committedRecords: [jsonlAssistant("A", null, "msg_1")],
    turns: {}
  });
  assert.equal(stateOf(result, "A"), COMMITTED_ONLY);
  assert.equal(result.byUuid.get("A").source, "jsonl");
});

test("Test C — telemetry with no durable counterpart is TRANSIENT", () => {
  /* Exactly the types measured as never reaching the session log. */
  const frames = [
    { type: "system", subtype: "init", uuid: "S1", session_id: "s1" },
    { type: "system", subtype: "thinking_tokens", uuid: "S2", session_id: "s1" },
    { type: "system", subtype: "post_turn_summary", uuid: "S3", session_id: "s1" },
    { type: "rate_limit_event", uuid: "S4", session_id: "s1" },
    { type: "result", subtype: "success", uuid: "S5", total_cost_usd: 0.42 }
  ];
  const result = reconcile({
    observations: frames.map(f => observe(f, "t1")),
    committedRecords: [],
    /* Ended on purpose: a transient event must NOT become
       OBSERVED-NONCOMMITTED just because its turn finished. */
    turns: ENDED
  });
  for (const f of frames) assert.equal(stateOf(result, f.uuid), TRANSIENT, f.uuid);
  assert.equal(result.counts[OBSERVED_NONCOMMITTED], 0);
});

test("Test D — stream-only during an OPEN turn is UNRESOLVED, never uncommitted", () => {
  const result = reconcile({
    observations: [observe(streamAssistant("A", "msg_1"), "t1")],
    committedRecords: [],
    turns: OPEN
  });
  assert.equal(stateOf(result, "A"), UNRESOLVED);
  assert.equal(result.counts[OBSERVED_NONCOMMITTED], 0);
});

test("an unknown turn is treated as open, never as ended", () => {
  /* Guessing "ended" would permanently mislabel an event whose write is still
     pending. Absence of knowledge must not become a claim. */
  const result = reconcile({
    observations: [observe(streamAssistant("A", "msg_1"), "turn-does-not-exist")],
    committedRecords: [], turns: {}
  });
  assert.equal(stateOf(result, "A"), UNRESOLVED);
});

test("Test E — stream-only after the turn ENDED is OBSERVED-NONCOMMITTED", () => {
  /* The measured interruption case: the tool ran, the result came back over
     the stream, and nothing about it ever reached the session log. */
  const result = reconcile({
    observations: [
      observe(streamAssistant("A", "msg_1",
        [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }]), "t1"),
      observe(streamUser("B", [{ type: "tool_result", tool_use_id: "toolu_1" }]), "t1")
    ],
    committedRecords: [],
    turns: ENDED
  });
  assert.equal(stateOf(result, "A"), OBSERVED_NONCOMMITTED);
  assert.equal(stateOf(result, "B"), OBSERVED_NONCOMMITTED);
  /* The work really happened — this is not a failure state. */
  assert.equal(result.counts[OBSERVED_NONCOMMITTED], 2);
});

test("Test F — a tool call and its result reconcile, and stay paired", () => {
  const call = streamAssistant("A", "msg_1",
    [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }]);
  const res = streamUser("B", [{ type: "tool_result", tool_use_id: "toolu_1" }]);
  const result = reconcile({
    observations: [observe(call, "t1"), observe(res, "t1")],
    committedRecords: [
      jsonlAssistant("A", null, "msg_1", [{ type: "tool_use", id: "toolu_1", name: "Read" }]),
      jsonlUser("B", "A", [{ type: "tool_result", tool_use_id: "toolu_1" }])
    ],
    turns: ENDED
  });
  assert.equal(stateOf(result, "A"), CONFIRMED);
  assert.equal(stateOf(result, "B"), CONFIRMED);

  /* Identity and relationship are different keys: two uuids, one tool id. */
  const pair = result.toolPairs.find(p => p.toolUseId === "toolu_1");
  assert.equal(pair.callUuid, "A");
  assert.equal(pair.resultUuid, "B");
  assert.notEqual(pair.callUuid, pair.resultUuid);
  assert.equal(pair.callState, CONFIRMED);
  assert.equal(pair.resultState, CONFIRMED);
});

test("a call can commit while its result does not — the pair records both", () => {
  const result = reconcile({
    observations: [
      observe(streamAssistant("A", "msg_1",
        [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }]), "t1"),
      observe(streamUser("B", [{ type: "tool_result", tool_use_id: "toolu_1" }]), "t1")
    ],
    committedRecords: [
      jsonlAssistant("A", null, "msg_1", [{ type: "tool_use", id: "toolu_1", name: "Read" }])
    ],
    turns: ENDED
  });
  const pair = result.toolPairs.find(p => p.toolUseId === "toolu_1");
  assert.equal(pair.callState, CONFIRMED);
  assert.equal(pair.resultState, OBSERVED_NONCOMMITTED);
});

test("Test G — parallel tools survive reconciliation and stay unbranched", () => {
  /* The shape from the tree milestone: one assistant message, two tool calls,
     the first result a SIBLING of the second call. */
  const records = [
    jsonlUser("u1", null, [{ type: "text", text: "go" }]),
    jsonlAssistant("a1", "u1", "msg_1", [{ type: "tool_use", id: "t1", name: "Read" }]),
    jsonlAssistant("a2", "a1", "msg_1", [{ type: "tool_use", id: "t2", name: "Read" }]),
    jsonlUser("r2", "a2", [{ type: "tool_result", tool_use_id: "t2" }]),
    jsonlUser("r1", "a1", [{ type: "tool_result", tool_use_id: "t1" }])
  ];
  const tree = buildTree(records);
  const committedRecords = retainedNodes(tree).map(n => n.record);
  /* The tree milestone must still keep every record. */
  assert.equal(committedRecords.length, 5);

  const result = reconcile({
    observations: [
      observe(streamAssistant("a1", "msg_1", [{ type: "tool_use", id: "t1", name: "Read" }]), "t1"),
      observe(streamAssistant("a2", "msg_1", [{ type: "tool_use", id: "t2", name: "Read" }]), "t1"),
      observe(streamUser("r2", [{ type: "tool_result", tool_use_id: "t2" }]), "t1"),
      observe(streamUser("r1", [{ type: "tool_result", tool_use_id: "t1" }]), "t1")
    ],
    committedRecords, turns: ENDED
  });

  for (const u of ["a1", "a2", "r1", "r2"]) assert.equal(stateOf(result, u), CONFIRMED, u);
  assert.equal(stateOf(result, "u1"), COMMITTED_ONLY);
  /* Both parallel calls keep their pairing. */
  assert.equal(result.toolPairs.length, 2);
  for (const p of result.toolPairs){
    assert.equal(p.callState, CONFIRMED);
    assert.equal(p.resultState, CONFIRMED);
  }
});

test("Test H — uuid is identity, message.id only groups", () => {
  /* Four records, four uuids, ONE assistant message. */
  const ids = ["a1", "a2", "a3", "a4"];
  const result = reconcile({
    observations: ids.map(u => observe(streamAssistant(u, "msg_SHARED"), "t1")),
    committedRecords: ids.map(u => jsonlAssistant(u, null, "msg_SHARED")),
    turns: ENDED
  });
  /* Identity: four distinct events, each reconciled on its own. */
  assert.equal(result.events.length, 4);
  for (const u of ids) assert.equal(stateOf(result, u), CONFIRMED, u);
  /* Grouping: they all report the same message id, and it is NOT the key. */
  assert.equal(new Set(result.events.map(e => e.messageId)).size, 1);
  assert.equal(new Set(result.events.map(e => e.uuid)).size, 4);
});

test("Test I — a prompt only Claude wrote is COMMITTED-ONLY, not an error", () => {
  /* Measured: the user prompt, its attachments and resume repair records are
     written to the log and never appear on the stream. */
  const result = reconcile({
    observations: [observe(streamAssistant("a1", "msg_1"), "t1")],
    committedRecords: [
      jsonlUser("u1", null, [{ type: "text", text: "the prompt" }]),
      jsonl("att1", "attachment", "u1", { attachment: { type: "skill_listing" } }),
      jsonl("rep1", "user", "att1",
            { isMeta: true, message: { content: [{ type: "text", text: "Continue…" }] } }),
      jsonlAssistant("a1", "rep1", "msg_1")
    ],
    turns: ENDED
  });
  assert.equal(stateOf(result, "u1"), COMMITTED_ONLY);
  assert.equal(stateOf(result, "att1"), COMMITTED_ONLY);
  assert.equal(stateOf(result, "rep1"), COMMITTED_ONLY);
  assert.equal(stateOf(result, "a1"), CONFIRMED);
  assert.equal(result.counts[COMMITTED_ONLY], 3);
});

test("Test J — reconciling twice gives an identical result", () => {
  const input = {
    observations: [
      observe(streamAssistant("a1", "msg_1"), "t1"),
      observe({ type: "result", subtype: "success", uuid: "res1" }, "t1")
    ],
    committedRecords: [jsonlUser("u1", null, []), jsonlAssistant("a1", "u1", "msg_1")],
    turns: ENDED
  };
  const first = reconcile(input);
  const second = reconcile(input);
  assert.deepEqual(second.events, first.events);
  assert.deepEqual(second.counts, first.counts);
  assert.equal(first.events.length, 3);          // a1, res1, u1 — no duplicates
});

test("a repeated observation for one uuid is counted once", () => {
  const obs = observe(streamAssistant("a1", "msg_1"), "t1");
  const result = reconcile({
    observations: [obs, obs, { ...obs }],
    committedRecords: [jsonlAssistant("a1", null, "msg_1")],
    turns: ENDED
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.counts[CONFIRMED], 1);
});

test("Test K — a delayed batch moves UNRESOLVED to CONFIRMED without duplication", () => {
  /* Measured: six events spanning 3.4s committed in a SINGLE write. */
  const observations = [
    observe(streamAssistant("A", "msg_1"), "t1"),
    observe(streamAssistant("B", "msg_1"), "t1"),
    observe(streamUser("C", [{ type: "tool_result", tool_use_id: "toolu_1" }]), "t1")
  ];

  const during = reconcile({ observations, committedRecords: [], turns: OPEN });
  assert.deepEqual(["A", "B", "C"].map(u => stateOf(during, u)),
                   [UNRESOLVED, UNRESOLVED, UNRESOLVED]);

  const after = reconcile({
    observations,
    committedRecords: [jsonlAssistant("A", null, "msg_1"),
                       jsonlAssistant("B", "A", "msg_1"),
                       jsonlUser("C", "B", [{ type: "tool_result", tool_use_id: "toolu_1" }])],
    turns: { t1: { status: "closed", reason: "completed" } }
  });
  assert.deepEqual(["A", "B", "C"].map(u => stateOf(after, u)),
                   [CONFIRMED, CONFIRMED, CONFIRMED]);
  assert.equal(after.events.length, 3);                 // not six
  assert.equal(after.counts[UNRESOLVED], 0);
  assert.equal(after.counts[OBSERVED_NONCOMMITTED], 0);
});

/* -------------------------------------------------- observation log units */

test("the observation log is idempotent and bounded", () => {
  const log = new ObservationLog({ limit: 3 });
  log.openTurn("t1");
  const obs = observe(streamAssistant("A", "msg_1"), "t1");
  log.record(obs); log.record(obs); log.record({ ...obs });
  assert.equal(log.size, 1);

  for (const u of ["B", "C", "D", "E"])
    log.record(observe(streamAssistant(u, "msg_1"), "t1"));
  assert.equal(log.size, 3);                            // oldest dropped
  assert.deepEqual(log.observations().map(o => o.uuid), ["C", "D", "E"]);
});

test("a closed turn cannot be reopened", () => {
  /* Reopening would let a settled classification flip back to UNRESOLVED. */
  const log = new ObservationLog();
  log.openTurn("t1");
  log.closeTurn("t1", { reason: "completed" });
  log.openTurn("t1");
  assert.equal(log.turns()["t1"].status, "closed");
});

test("closeAllTurns settles anything still open when a process dies", () => {
  const log = new ObservationLog();
  log.openTurn("t1"); log.openTurn("t2");
  log.closeTurn("t1", { reason: "completed" });
  const closed = log.closeAllTurns({ reason: "interrupted" });
  assert.deepEqual(closed, ["t2"]);
  assert.equal(log.turns()["t1"].reason, "completed");
  assert.equal(log.turns()["t2"].reason, "interrupted");
});

test("observationFrom keeps identity and drops payloads", () => {
  const obs = observationFrom(streamAssistant("A", "msg_1",
    [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/secret" } }]),
    { turnId: "t1" });
  assert.equal(obs.uuid, "A");
  assert.equal(obs.messageId, "msg_1");
  assert.deepEqual(obs.toolUseIds, ["toolu_1"]);
  assert.equal(obs.turnId, "t1");
  /* No content, no tool input — this is an identity record. */
  assert.equal(JSON.stringify(obs).includes("/secret"), false);
  /* The stream carries no tree structure and none is invented. */
  assert.equal("parentUuid" in obs, false);
});

test("the transient set is exactly the types measured as never committing", () => {
  for (const t of ["system", "rate_limit_event", "result"])
    assert.equal(isTransientType(t), true, t);
  for (const t of ["assistant", "user"])
    assert.equal(isTransientType(t), false, t);
});

test("confirmedUuids gives the live tail what it needs to stop duplicating", () => {
  const result = reconcile({
    observations: [observe(streamAssistant("A", "msg_1"), "t1"),
                   observe(streamAssistant("B", "msg_1"), "t1")],
    committedRecords: [jsonlAssistant("A", null, "msg_1")],
    turns: OPEN
  });
  const confirmed = confirmedUuids(result);
  assert.equal(confirmed.has("A"), true);    // now in the log — drop from the tail
  assert.equal(confirmed.has("B"), false);   // still only live — keep showing it
});

test("an observation without a uuid is never joined to a committed record", () => {
  const result = reconcile({
    observations: [observationFrom({ type: "assistant", message: { id: "m" } }, { turnId: "t1" })],
    committedRecords: [jsonlAssistant("A", null, "m")],
    turns: ENDED
  });
  /* It cannot claim to be the committed record, and the record stays
     committed-only. */
  assert.equal(stateOf(result, "A"), COMMITTED_ONLY);
  assert.equal(result.counts[OBSERVED_NONCOMMITTED], 1);
});
