"use strict";
/* Reconstructing what Claude Code actually produced.
 *
 * Fixtures are synthetic but shaped exactly like the real records measured in
 * the investigation — including the awkward parts: a forked tree, timestamps
 * that run backwards, one assistant reply split across records, attachments in
 * the middle of the chain, and a failed tool whose result is a string.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildTree, activeBranch, branches, branchPoints } = require("../app/main/claude/tree");
const { toMessages, dialogueOnly, messageText } = require("../app/main/claude/conversation");
const { makeReader, encodeCwd } = require("../app/main/claude/reader");

/* ------------------------------------------------------------ fixtures */
const SESSION = "11111111-2222-3333-4444-555555555555";
const CWD = process.platform === "win32" ? "C:\\proj\\demo" : "/proj/demo";

let seq = 0;
const uuid = (tag) => "u-" + tag;
/* Deliberately DESCENDING, so anything that sorts by time gets it wrong. */
const stamp = () => new Date(1900000000000 - (seq++ * 1000)).toISOString();

const base = (over) => ({
  sessionId: SESSION, cwd: CWD, version: "2.1.201", gitBranch: "main",
  entrypoint: "sdk-cli", userType: "external", isSidechain: false,
  timestamp: stamp(), ...over
});

const userText = (id, parent, text) => base({
  type: "user", uuid: uuid(id), parentUuid: parent, promptId: "p-" + id,
  message: { role: "user", content: text }
});

const assistantBlocks = (id, parent, messageId, blocks) => base({
  type: "assistant", uuid: uuid(id), parentUuid: parent, requestId: "r-" + id,
  message: { id: messageId, role: "assistant", model: "claude-fable-5", content: blocks }
});

const toolResult = (id, parent, toolCallId, { isError = false, result } = {}) => base({
  type: "user", uuid: uuid(id), parentUuid: parent, promptId: "p-" + id,
  sourceToolAssistantUUID: parent,
  message: { role: "user", content: [
    { type: "tool_result", tool_use_id: toolCallId, content: "…", is_error: isError }] },
  toolUseResult: result
});

const attachment = (id, parent, type) => base({
  type: "attachment", uuid: uuid(id), parentUuid: parent, attachment: { type }
});

const FILE_A = path.join(CWD, "model.py");
const FILE_B = path.join(CWD, "results.csv");

/* A session with: two human turns, a split assistant message, an attachment in
   the chain, three tool calls, and a fork. */
function records(){
  seq = 0;
  return [
    userText("1", null, "Refactor the model"),
    attachment("2", uuid("1"), "task_reminder"),
    assistantBlocks("3", uuid("2"), "msg-A", [{ type: "thinking", thinking: "hmm" }]),
    /* SAME message id: one logical reply continuing across records. */
    assistantBlocks("4", uuid("3"), "msg-A", [{ type: "text", text: "Reading it." }]),
    assistantBlocks("5", uuid("4"), "msg-A", [
      { type: "tool_use", id: "call-read", name: "Read", input: { file_path: FILE_A } }]),
    toolResult("6", uuid("5"), "call-read",
      { result: { type: "text", file: { filePath: FILE_A, content: "x", numLines: 1 } } }),
    assistantBlocks("7", uuid("6"), "msg-B", [
      { type: "tool_use", id: "call-edit", name: "Edit",
        input: { file_path: FILE_A, old_string: "a", new_string: "b" } }]),
    toolResult("8", uuid("7"), "call-edit",
      { result: { filePath: FILE_A, oldString: "a", newString: "b", structuredPatch: [] } }),
    assistantBlocks("9", uuid("8"), "msg-C", [{ type: "text", text: "Done." }]),

    /* ---- the fork: two different continuations of the same parent ---- */
    userText("10", uuid("9"), "Actually, export results too"),
    assistantBlocks("11", uuid("10"), "msg-D", [
      { type: "tool_use", id: "call-write", name: "Write",
        input: { file_path: FILE_B, content: "a,b" } }]),
    toolResult("12", uuid("11"), "call-write",
      { result: { type: "create", filePath: FILE_B, content: "a,b",
                  structuredPatch: [], originalFile: null, userModified: false } }),
    assistantBlocks("13", uuid("12"), "msg-E", [{ type: "text", text: "Exported." }]),

    /* abandoned sibling of u-10 */
    userText("90", uuid("9"), "No, undo that"),
    assistantBlocks("91", uuid("90"), "msg-X", [{ type: "text", text: "Reverted." }]),

    /* sidecars */
    { type: "last-prompt", sessionId: SESSION, leafUuid: uuid("13"),
      lastPrompt: "Actually, export results too" },
    { type: "ai-title", sessionId: SESSION, aiTitle: "Refactor model and export results" }
  ];
}

function world(recs = records()){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-reader-"));
  const env = { CLAUDE_CONFIG_DIR: root };
  const dir = path.join(root, "projects", encodeCwd(CWD));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SESSION + ".jsonl");
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join("\n") + "\n");
  return {
    root, env, file,
    reader: makeReader({ env }),
    rewrite(next){ fs.writeFileSync(file, next.map(r => JSON.stringify(r)).join("\n") + "\n"); },
    cleanup(){ try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  };
}

/* --------------------------------------------------------------- tree */
test("the conversation tree is rebuilt from parentUuid, not from timestamps", () => {
  const recs = records();
  /* Every timestamp in the fixture descends, so a time sort would invert the
     whole conversation. */
  const times = recs.filter(r => r.timestamp).map(r => Date.parse(r.timestamp));
  assert.ok(times[0] > times[times.length - 1], "fixture must have descending timestamps");

  const tree = buildTree(recs);
  const branch = activeBranch(tree);
  const order = branch.map(n => n.uuid);

  assert.equal(order[0], uuid("1"), "the branch must start at the root");
  assert.deepEqual(order, [1,2,3,4,5,6,7,8,9,10,11,12,13].map(n => uuid(String(n))));
  assert.equal(tree.orphans.length, 0);
});

test("attachment records are part of the chain", () => {
  const tree = buildTree(records());
  const branch = activeBranch(tree);
  assert.ok(branch.some(n => n.type === "attachment"),
            "excluding attachments would break the parent links");

  /* Removing them must break the chain — proving they are load-bearing. */
  const without = records().filter(r => r.type !== "attachment");
  const broken = buildTree(without);
  assert.ok(broken.orphans.length > 0, "without attachments the chain has holes");
});

test("the active branch comes from last-prompt.leafUuid", () => {
  const tree = buildTree(records());
  assert.equal(tree.activeLeafUuid, uuid("13"));
  assert.equal(tree.leafSource, "last-prompt");
});

test("a stale leafUuid falls back to the last record instead of failing", () => {
  const recs = records().map(r =>
    r.type === "last-prompt" ? { ...r, leafUuid: "u-does-not-exist" } : r);
  const tree = buildTree(recs);
  assert.equal(tree.leafSource, "last-record");
  assert.ok(activeBranch(tree).length > 0);
});

test("abandoned branches are preserved, not discarded", () => {
  const tree = buildTree(records());
  const all = branches(tree);

  assert.equal(all.length, 2, "one live branch and one abandoned");
  const [live, dead] = all;
  assert.equal(live.active, true);
  assert.equal(live.leafUuid, uuid("13"));
  assert.equal(dead.active, false);
  assert.equal(dead.leafUuid, uuid("91"));
  assert.equal(dead.divergesAt, uuid("9"), "the fork point is reported");

  const points = branchPoints(tree);
  assert.equal(points.length, 1);
  assert.equal(points[0].uuid, uuid("9"));
  assert.equal(points[0].childUuids.length, 2);
});

/* ------------------------------------------------------- logical messages */
test("records belonging to one assistant message become ONE message", () => {
  const tree = buildTree(records());
  const messages = toMessages(activeBranch(tree));
  const msgA = messages.filter(m => m.kind === "assistant" && m.messageId === "msg-A");

  assert.equal(msgA.length, 1, "three records with one message.id are one reply");
  assert.equal(msgA[0].recordUuids.length, 3);
  const kinds = msgA[0].blocks.map(b => b.type);
  assert.deepEqual(kinds, ["thinking", "text", "tool_use"], "block structure is preserved");
  assert.equal(messageText(msgA[0]), "Reading it.");
  assert.ok(!messageText(msgA[0]).includes("hmm"), "thinking is not shown as the answer");
});

test("tool results are not mistaken for human turns", () => {
  const messages = toMessages(activeBranch(buildTree(records())));
  const humans = messages.filter(m => m.kind === "user");
  assert.deepEqual(humans.map(m => messageText(m)),
                   ["Refactor the model", "Actually, export results too"]);
  assert.ok(messages.some(m => m.kind === "tool-result"));
  assert.equal(dialogueOnly(messages).filter(m => m.kind === "tool-result").length, 0);
});

test("attachments are classified, and machinery is marked as not user-facing", () => {
  const messages = toMessages(activeBranch(buildTree(records())));
  const att = messages.find(m => m.kind === "attachment");
  assert.equal(att.attachmentType, "task_reminder");
  assert.equal(att.userFacing, false);
});

/* -------------------------------------------------------------- titles */
test("title resolution: custom beats ai beats prompt beats fallback", () => {
  const w = world();
  try {
    const withAi = w.reader.resolveTitle(records(), "Chat 1");
    assert.deepEqual(withAi, { title: "Refactor model and export results", source: "ai-title" });

    /* ai-title is appended repeatedly; the last one is current. */
    const twoAi = [...records(),
      { type: "ai-title", sessionId: SESSION, aiTitle: "A later, better title" }];
    assert.equal(w.reader.resolveTitle(twoAi, "Chat 1").title, "A later, better title");

    const withCustom = [...twoAi,
      { type: "custom-title", sessionId: SESSION, customTitle: "My own name" }];
    assert.deepEqual(w.reader.resolveTitle(withCustom, "Chat 1"),
                     { title: "My own name", source: "custom-title" });

    const promptOnly = records().filter(r => r.type !== "ai-title");
    const p = w.reader.resolveTitle(promptOnly, "Chat 1");
    assert.equal(p.source, "last-prompt");
    assert.equal(p.title, "Actually, export results too");

    const nothing = records().filter(r => r.type !== "ai-title" && r.type !== "last-prompt");
    assert.deepEqual(w.reader.resolveTitle(nothing, "Chat 7"),
                     { title: "Chat 7", source: "fallback" });
  } finally { w.cleanup(); }
});

test("a long prompt fallback is shortened", () => {
  const w = world();
  try {
    const long = "x".repeat(200);
    const t = w.reader.resolveTitle(
      [{ type: "last-prompt", sessionId: SESSION, lastPrompt: long }], "Chat 1");
    assert.equal(t.source, "last-prompt");
    assert.ok(t.title.length <= 60);
    assert.ok(t.title.endsWith("…"));
  } finally { w.cleanup(); }
});

/* -------------------------------------------------------------- reader */
test("the reader locates a session by session id AND working directory", () => {
  const w = world();
  try {
    const found = w.reader.sessionFile(SESSION, CWD);
    assert.equal(found.found, true);
    assert.equal(found.file, w.file);

    assert.equal(found.relocated, undefined, "found exactly where it was expected");

    /* Asked with the wrong directory, the file is still located by id — a
       session id is a UUID, and the desktop app can move the file between
       project folders — but the mismatch is REPORTED rather than passed off as
       a normal hit. Resume itself stays cwd-scoped and uses the chat's own
       stored cwd, not this lookup. */
    const elsewhere = w.reader.sessionFile(SESSION,
      process.platform === "win32" ? "C:\\other" : "/other");
    assert.equal(elsewhere.found, true);
    assert.equal(elsewhere.relocated, true, "the mismatch must be visible");
    assert.notEqual(elsewhere.file, elsewhere.expectedFile);

    /* An id that exists nowhere is still a clean miss. */
    const missing = w.reader.sessionFile("00000000-0000-0000-0000-000000000000", CWD);
    assert.equal(missing.found, false);
  } finally { w.cleanup(); }
});

test("a session the desktop app relocated is still found", () => {
  /* Opening a session in the desktop app re-serialises it into the folder for
     the canonical spelling of the same directory, which differs when the cwd
     was given in Windows 8.3 short form. The reader must follow it rather than
     report the chat as having no session. */
  const w = world();
  try {
    const canonical = path.join(w.root, "projects", encodeCwd(CWD) + "-CANONICAL");
    fs.mkdirSync(canonical, { recursive: true });
    fs.renameSync(w.file, path.join(canonical, SESSION + ".jsonl"));

    const loc = w.reader.sessionFile(SESSION, CWD);
    assert.equal(loc.found, true, "the session must still be found");
    assert.equal(loc.relocated, true, "and the move must be reported, not hidden");
    assert.ok(loc.expectedFile.endsWith(SESSION + ".jsonl"));

    const view = w.reader.readSession({ sessionId: SESSION, cwd: CWD });
    assert.equal(view.available, true);
    assert.equal(view.title, "Refactor model and export results");
  } finally { w.cleanup(); }
});

test("readSession assembles the whole view", () => {
  const w = world();
  try {
    const view = w.reader.readSession({ sessionId: SESSION, cwd: CWD, fallbackTitle: "Chat 1" });
    assert.equal(view.available, true);
    assert.equal(view.title, "Refactor model and export results");
    assert.equal(view.sessionId, SESSION);
    assert.equal(view.cwd, CWD);
    assert.equal(view.activeLeafUuid, uuid("13"));
    assert.equal(view.branches.length, 2);
    assert.equal(view.counts.unparsableLines, 0);
    assert.ok(view.messages.length > 0);
    assert.ok(view.toolEvents.length >= 3);
    assert.deepEqual(view.entrypoint, ["sdk-cli"]);
  } finally { w.cleanup(); }
});

test("a missing session log is reported, not thrown", () => {
  const w = world();
  try {
    const view = w.reader.readSession({ sessionId: "no-such-session", cwd: CWD,
                                        fallbackTitle: "Chat 4" });
    assert.equal(view.available, false);
    assert.equal(view.title, "Chat 4");
    assert.deepEqual(view.messages, []);
    assert.ok(view.reason);
  } finally { w.cleanup(); }
});

test("a partially written final line does not break the read", () => {
  const w = world();
  try {
    fs.appendFileSync(w.file, '{"type":"assistant","uuid":"u-tr');   // truncated
    const view = w.reader.readSession({ sessionId: SESSION, cwd: CWD });
    assert.equal(view.available, true);
    assert.equal(view.counts.unparsableLines, 1);
    assert.ok(view.messages.length > 0);
  } finally { w.cleanup(); }
});

test("the cache is invalidated when Claude appends to the session", () => {
  const w = world();
  try {
    const first = w.reader.readSession({ sessionId: SESSION, cwd: CWD });
    assert.equal(first.title, "Refactor model and export results");
    assert.equal(w.reader.cacheSize, 1);

    const again = w.reader.readSession({ sessionId: SESSION, cwd: CWD });
    assert.equal(again, first, "an unchanged file is served from cache");

    w.rewrite([...records(),
      { type: "custom-title", sessionId: SESSION, customTitle: "Renamed by the user" }]);
    const third = w.reader.readSession({ sessionId: SESSION, cwd: CWD });
    assert.notEqual(third, first, "a changed file must be re-read");
    assert.equal(third.title, "Renamed by the user");
  } finally { w.cleanup(); }
});

test("any branch can be read, including an abandoned one", () => {
  const w = world();
  try {
    const dead = w.reader.readBranch({ sessionId: SESSION, cwd: CWD, leafUuid: uuid("91") });
    assert.equal(dead.available, true);
    assert.equal(dead.active, false);
    const texts = dead.messages.filter(m => m.kind === "user").map(m => messageText(m));
    assert.ok(texts.includes("No, undo that"));
    assert.ok(!texts.includes("Actually, export results too"),
              "the abandoned branch must not contain the live branch's turns");
  } finally { w.cleanup(); }
});
