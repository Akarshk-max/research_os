"use strict";
/* Fork classification: parallel tool activity vs a genuine conversational
 * alternative.
 *
 * The bug these tests exist to prevent: Claude Code writes at most ONE
 * `tool_use` per record, so an assistant message that calls two tools becomes
 * two records, and the FIRST call's result is a SIBLING of the second call:
 *
 *     assistant [tool_use A]
 *        ├── assistant [tool_use B]     (same message.id)
 *        │      └── user [tool_result B]
 *        └── user [tool_result A]       <- not on any single root->leaf path
 *
 * Reconstructing by walking one path therefore dropped result A. Across 116
 * real sessions that lost 9.2% of tool results and left 147 retained calls
 * looking permanently unanswered.
 *
 * The fixtures below reproduce the real record shapes, including the file
 * ordering observed in the corpus: call A, call B, result A, result B.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildTree, retainedNodes, branches, branchPoints,
        belongsToTurn, classifyForks, activeBranch } = require("../app/main/claude/tree");
const { toMessages, messageText } = require("../app/main/claude/conversation");
const { toolEventsFrom, fileRelations } = require("../app/main/claude/tools");

/* ------------------------------------------------------------- fixtures */
const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
let seq = 0;
/* Descending timestamps on purpose: nothing may order by them. */
const base = (over) => ({
  sessionId: SESSION, cwd: "/proj", isSidechain: false,
  timestamp: new Date(1900000000000 - (seq++ * 1000)).toISOString(), ...over
});

const prompt = (uuid, parent, text) => base({
  type: "user", uuid, parentUuid: parent, message: { role: "user", content: text }
});
const say = (uuid, parent, msgId, text) => base({
  type: "assistant", uuid, parentUuid: parent,
  message: { id: msgId, role: "assistant", content: [{ type: "text", text }] }
});
const callTool = (uuid, parent, msgId, callId, name, input) => base({
  type: "assistant", uuid, parentUuid: parent,
  message: { id: msgId, role: "assistant",
             content: [{ type: "tool_use", id: callId, name, input }] }
});
const answer = (uuid, parent, callId, { isError = false, result } = {}) => base({
  type: "user", uuid, parentUuid: parent, sourceToolAssistantUUID: parent,
  message: { role: "user", content: [
    { type: "tool_result", tool_use_id: callId, content: "…", is_error: isError }] },
  toolUseResult: result
});
const systemRec = (uuid, parent, subtype) => base({
  type: "system", uuid, parentUuid: parent, subtype, level: "error"
});
const leaf = (uuid) => ({ type: "last-prompt", sessionId: SESSION, leafUuid: uuid });

const build = (records) => { seq = 0; return buildTree(records); };
const uuidsOf = (nodes) => nodes.map(n => n.uuid);

/* ------------------------------------------------------------- Test 1 */
test("Test 1 — a linear conversation retains every record", () => {
  const tree = build([
    prompt("u1", null, "hello"),
    say("a1", "u1", "m1", "hi"),
    prompt("u2", "a1", "again"),
    say("a2", "u2", "m2", "sure"),
    leaf("a2")
  ]);

  assert.deepEqual(uuidsOf(retainedNodes(tree)), ["u1", "a1", "u2", "a2"]);
  assert.equal(branchPoints(tree).length, 0, "a linear conversation has no fork");
  assert.equal(branches(tree).filter(b => !b.active).length, 0);
});

/* ------------------------------------------------------------- Test 2 */
test("Test 2 — two parallel tool calls: both calls AND both results survive", () => {
  const records = [
    prompt("u1", null, "do two things"),
    callTool("a1", "u1", "m1", "call-A", "Read", { file_path: "/proj/a.txt" }),
    callTool("a2", "a1", "m1", "call-B", "Read", { file_path: "/proj/b.txt" }),
    /* file order observed in the corpus: both calls, then the results */
    answer("r1", "a1", "call-A", { result: { type: "text", file: { filePath: "/proj/a.txt" } } }),
    answer("r2", "a2", "call-B", { result: { type: "text", file: { filePath: "/proj/b.txt" } } }),
    say("a3", "r2", "m2", "done"),
    leaf("a3")
  ];
  const tree = build(records);

  /* The old single-path walk cannot reach r1 — that is the whole bug. */
  const singlePath = uuidsOf(activeBranch(tree));
  assert.ok(!singlePath.includes("r1"),
            "fixture must reproduce the bug: one path cannot reach the first result");

  const kept = uuidsOf(retainedNodes(tree));
  assert.deepEqual(kept, ["u1", "a1", "a2", "r1", "r2", "a3"]);

  /* and it is NOT a branch */
  assert.equal(branchPoints(tree).length, 0, "a parallel tool fork is not a branch point");
  assert.equal(branches(tree).filter(b => !b.active).length, 0);

  /* downstream: both calls answered, nothing pending */
  const events = toolEventsFrom(retainedNodes(tree).map(n => n.record));
  assert.equal(events.length, 2);
  assert.equal(events.filter(e => e.pending).length, 0, "no call may be left unanswered");
  assert.deepEqual(events.map(e => e.toolCallId).sort(), ["call-A", "call-B"]);
});

/* ------------------------------------------------------------- Test 3 */
test("Test 3 — three parallel tool calls all survive with their results", () => {
  const tree = build([
    prompt("u1", null, "do three things"),
    callTool("a1", "u1", "m1", "c1", "Read",  { file_path: "/proj/1.txt" }),
    callTool("a2", "a1", "m1", "c2", "Read",  { file_path: "/proj/2.txt" }),
    callTool("a3", "a2", "m1", "c3", "Bash",  { command: "ls" }),
    answer("r1", "a1", "c1", { result: { type: "text", file: { filePath: "/proj/1.txt" } } }),
    answer("r2", "a2", "c2", { result: { type: "text", file: { filePath: "/proj/2.txt" } } }),
    answer("r3", "a3", "c3", { result: { stdout: "a b", stderr: "", interrupted: false } }),
    say("a4", "r3", "m2", "all done"),
    leaf("a4")
  ]);

  const kept = new Set(uuidsOf(retainedNodes(tree)));
  for (const u of ["a1","a2","a3","r1","r2","r3"]) assert.ok(kept.has(u), u + " was dropped");

  const events = toolEventsFrom(retainedNodes(tree).map(n => n.record));
  assert.equal(events.length, 3);
  assert.equal(events.filter(e => e.pending).length, 0);
  assert.equal(branchPoints(tree).length, 0);
});

/* ------------------------------------------------------------- Test 4 */
test("Test 4 — a genuine alternative: the active continuation wins, the other stays discoverable", () => {
  /* Two competing continuations of one assistant turn — the shape a rewind or
     a concurrent second process produces. */
  const tree = build([
    prompt("u1", null, "start"),
    say("a1", "u1", "m1", "ok"),
    prompt("u2", "a1", "continuation A"),
    say("a2", "u2", "m2", "answer A"),
    prompt("u9", "a1", "continuation B"),
    say("a9", "u9", "m9", "answer B"),
    leaf("a2")                                   // A is live
  ]);

  const kept = uuidsOf(retainedNodes(tree));
  assert.deepEqual(kept, ["u1", "a1", "u2", "a2"], "the abandoned side is excluded");

  const points = branchPoints(tree);
  assert.equal(points.length, 1, "this IS a genuine branch point");
  assert.equal(points[0].uuid, "a1");

  const all = branches(tree);
  const abandoned = all.filter(b => !b.active);
  assert.equal(abandoned.length, 1, "the abandoned branch remains discoverable");
  assert.equal(abandoned[0].leafUuid, "a9");
  assert.equal(abandoned[0].divergesAt, "a1");
  assert.equal(all.filter(b => b.active).length, 1, "exactly one live branch");
});

/* ------------------------------------------------------------- Test 5 */
test("Test 5 — parallel tools followed by another user turn keep their order and ancestry", () => {
  const tree = build([
    prompt("u1", null, "first request"),
    callTool("a1", "u1", "m1", "c1", "Read", { file_path: "/proj/x.txt" }),
    callTool("a2", "a1", "m1", "c2", "Read", { file_path: "/proj/y.txt" }),
    answer("r1", "a1", "c1", { result: { type: "text", file: { filePath: "/proj/x.txt" } } }),
    answer("r2", "a2", "c2", { result: { type: "text", file: { filePath: "/proj/y.txt" } } }),
    say("a3", "r2", "m2", "here you go"),
    prompt("u2", "a3", "second request"),
    say("a4", "u2", "m3", "and again"),
    leaf("a4")
  ]);

  assert.deepEqual(uuidsOf(retainedNodes(tree)),
                   ["u1","a1","a2","r1","r2","a3","u2","a4"],
                   "file order is preserved and the later turn stays after the tools");

  const messages = toMessages(retainedNodes(tree));
  const humans = messages.filter(m => m.kind === "user").map(m => messageText(m));
  assert.deepEqual(humans, ["first request", "second request"]);

  /* the two tool calls belong to the FIRST assistant message, not the second */
  const first = messages.find(m => m.kind === "assistant" && m.messageId === "m1");
  assert.equal(first.blocks.filter(b => b.type === "tool_use").length, 2);
  assert.equal(branchPoints(tree).length, 0);
});

/* ------------------------------------------------------------- Test 6 */
test("Test 6 — every retained call whose result exists is paired with it", () => {
  const tree = build([
    prompt("u1", null, "go"),
    callTool("a1", "u1", "m1", "c1", "Edit", { file_path: "/proj/m.py", old_string: "a", new_string: "b" }),
    callTool("a2", "a1", "m1", "c2", "Write", { file_path: "/proj/out.csv", content: "x" }),
    answer("r1", "a1", "c1", { result: { filePath: "/proj/m.py", structuredPatch: [] } }),
    answer("r2", "a2", "c2", { result: { type: "create", filePath: "/proj/out.csv", originalFile: null } }),
    leaf("r2")
  ]);

  const records = retainedNodes(tree).map(n => n.record);
  const events = toolEventsFrom(records);

  for (const e of events)
    assert.equal(e.pending, false, e.toolCallId + " has a result on disk but was left pending");

  const rel = fileRelations(events);
  assert.equal(rel.modified.length, 1, "the Edit is recovered");
  assert.equal(rel.created.length, 1, "the Write/create is recovered");
});

/* ------------------------------------------------------------- Test 7 */
test("Test 7 — a failed tool stays structurally present but creates no provenance", () => {
  const tree = build([
    prompt("u1", null, "go"),
    callTool("a1", "u1", "m1", "c1", "Read", { file_path: "/proj/ok.txt" }),
    callTool("a2", "a1", "m1", "c2", "Write", { file_path: "/proj/bad.txt", content: "x" }),
    answer("r1", "a1", "c1", { result: { type: "text", file: { filePath: "/proj/ok.txt" } } }),
    /* a failed tool returns a STRING, not an object */
    answer("r2", "a2", "c2", { isError: true, result: "Error: permission denied" }),
    leaf("r2")
  ]);

  const events = toolEventsFrom(retainedNodes(tree).map(n => n.record));
  assert.equal(events.length, 2, "the failed call is still represented");
  const failed = events.find(e => e.toolCallId === "c2");
  assert.equal(failed.isError, true);
  assert.equal(failed.structured, null);
  assert.equal(failed.file.operation, null);

  const rel = fileRelations(events);
  assert.equal(rel.read.length, 1);
  assert.equal(rel.created.length, 0, "a failed Write must not appear as a creation");
});

/* ------------------------------------------------------------- Test 8 */
test("Test 8 — a system:api_error annotation is not a conversational branch", () => {
  /* One real continuation plus an annotation attached at the same point. */
  const tree = build([
    prompt("u1", null, "go"),
    say("a1", "u1", "m1", "working"),
    systemRec("s1", "u1", "api_error"),
    say("a2", "a1", "m2", "done"),
    leaf("a2")
  ]);

  assert.equal(branchPoints(tree).length, 0,
               "an annotation beside a continuation is not a branch");
  const kept = new Set(uuidsOf(retainedNodes(tree)));
  assert.ok(kept.has("s1"), "the annotation is retained, not pruned");
  assert.ok(kept.has("a1") && kept.has("a2"));
  assert.equal(branches(tree).filter(b => !b.active).length, 0);
});

/* --------------------------------------------------- the mixed edge case */
test("an assistant interrupted mid-tool-call keeps the work it actually did", () => {
  /* Observed once in the corpus: the assistant was issuing parallel calls when
     the user sent a new prompt. The interrupted call is OFF the active path,
     but Claude genuinely performed it, so it is preserved rather than
     silently discarded. Documented deliberately — this is a choice. */
  const tree = build([
    prompt("u1", null, "go"),
    callTool("a1", "u1", "m1", "c1", "Bash", { command: "sleep 5" }),
    callTool("a2", "a1", "m1", "c2", "Bash", { command: "ls" }),   // same message
    prompt("u2", "a1", "actually, stop"),                          // user interrupts
    say("a3", "u2", "m2", "stopped"),
    leaf("a3")
  ]);

  const kept = new Set(uuidsOf(retainedNodes(tree)));
  assert.ok(kept.has("a2"), "real agent activity is not discarded on interruption");
  assert.ok(kept.has("u2") && kept.has("a3"));
  const events = toolEventsFrom(retainedNodes(tree).map(n => n.record));
  assert.equal(events.length, 2, "both issued calls are represented");
  assert.equal(events.filter(e => e.pending).length, 2, "neither was ever answered");
});

/* ----------------------------------------------------- classification unit */
test("belongsToTurn implements exactly the three measured rules", () => {
  const node = (r) => ({ record: r });
  const parentCall = node(callTool("p", null, "m1", "c1", "Read", {}));

  assert.equal(belongsToTurn(parentCall, node(callTool("x", "p", "m1", "c2", "Read", {}))), true,
               "A: same assistant message.id");
  assert.equal(belongsToTurn(parentCall, node(answer("x", "p", "c1", {}))), true,
               "B: answers the parent's call");
  assert.equal(belongsToTurn(parentCall, node(systemRec("x", "p", "api_error"))), true,
               "C: system annotation");

  assert.equal(belongsToTurn(parentCall, node(say("x", "p", "m2", "different"))), false,
               "a different assistant message does not continue the turn");
  assert.equal(belongsToTurn(parentCall, node(answer("x", "p", "OTHER-CALL", {}))), false,
               "a result for someone else's call does not continue the turn");
  assert.equal(belongsToTurn(parentCall, node(prompt("x", "p", "new"))), false,
               "a user prompt does not continue the assistant's turn");
});

test("classifyForks separates parallel expansion from genuine alternatives", () => {
  const tree = build([
    prompt("u1", null, "go"),
    callTool("a1", "u1", "m1", "c1", "Read", { file_path: "/p/a" }),
    callTool("a2", "a1", "m1", "c2", "Read", { file_path: "/p/b" }),
    answer("r1", "a1", "c1", { result: { type: "text", file: {} } }),
    answer("r2", "a2", "c2", { result: { type: "text", file: {} } }),
    prompt("u2", "r2", "next"),
    prompt("u9", "r2", "other next"),
    say("a3", "u2", "m2", "ok"),
    leaf("a3")
  ]);

  const { parallelForks, alternativeForks, prunedRoots } = classifyForks(tree);
  assert.equal(parallelForks.length, 1, "the tool fork at a1");
  assert.equal(parallelForks[0].uuid, "a1");
  assert.equal(alternativeForks.length, 1, "the competing prompts at r2");
  assert.equal(alternativeForks[0].uuid, "r2");
  assert.deepEqual([...prunedRoots], ["u9"]);
});
