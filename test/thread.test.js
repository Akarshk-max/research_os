"use strict";
/* The continuous thread: canonical session -> what a person sees.
 *
 * buildThread is a pure view transform with no React and no DOM, so it is
 * tested directly. The fixtures are built by running the REAL backend
 * pipeline (reader -> tree -> retainedNodes -> canonical) over JSONL written
 * here, so these assert the whole chain, not a hand-made shape.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { makeReader } = require("../app/main/claude/reader");
const { buildCanonicalSession, RevisionCounter } = require("../app/main/claude/canonical");
const { observationFrom } = require("../app/main/claude/observation");

let buildThread, toolLabel, toolStatus;
test.before(async () => {
  ({ buildThread, toolLabel, toolStatus } =
    await import("../app/renderer/thread.mjs"));
});

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CHAT = { id: "ch_t", title: "Chat 4", sessionId: SESSION, cwd: "C:/fixture/project" };
const NO_LIVE = { observations: [], turns: {}, liveEvents: [] };

const line = (o) => JSON.stringify(o) + "\n";
const rec = (uuid, parentUuid, type, extra = {}) =>
  ({ uuid, parentUuid, type, timestamp: "2026-01-01T00:00:00Z",
     cwd: "C:/fixture/project", sessionId: SESSION, ...extra });
const userText = (u, p, text) =>
  rec(u, p, "user", { message: { content: [{ type: "text", text }] } });
const assistantText = (u, p, id, text) =>
  rec(u, p, "assistant", { message: { id, content: [{ type: "text", text }] } });
const assistantTool = (u, p, id, toolId, name = "Read", input = { file_path: "/a/b.txt" }) =>
  rec(u, p, "assistant", { message: { id, content: [{ type: "tool_use", id: toolId, name, input }] } });
const toolResult = (u, p, toolId, structured = { filePath: "/a/b.txt", numLines: 3 }) =>
  rec(u, p, "user", { message: { content: [{ type: "tool_result", tool_use_id: toolId }] },
                      toolUseResult: structured });

function store(label, records, extra = ""){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-thread-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), records.map(line).join("") + extra);
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  const session = (observed = NO_LIVE, chat = CHAT, sid = SESSION) =>
    buildCanonicalSession({ chat,
      view: reader.readSession({ sessionId: sid, cwd: "C--fixture-project",
                                 fallbackTitle: chat.title }),
      observed, status: {} });
  return { root, dir, reader, session };
}

const kinds = (t) => t.items.map(i => i.kind);
const texts = (t) => t.items.map(i => i.text);

/* ------------------------------------------------------------------ tests */

test("1 — several turns render as ONE continuous thread", () => {
  const s = store("history", [
    userText(U(1), null, "first question"),
    assistantText(U(2), U(1), "m1", "first answer"),
    userText(U(3), U(2), "second question"),
    assistantText(U(4), U(3), "m2", "second answer"),
    userText(U(5), U(4), "third question"),
    assistantText(U(6), U(5), "m3", "third answer")
  ]);
  const t = buildThread(s.session());
  assert.equal(t.items.length, 6, "every turn is present in one list");
  assert.deepEqual(kinds(t),
    ["user", "assistant", "user", "assistant", "user", "assistant"]);
  assert.deepEqual(texts(t), ["first question", "first answer", "second question",
                              "second answer", "third question", "third answer"]);
});

test("2 — order follows the canonical timeline, not arrival or timestamps", () => {
  const s = store("order", [
    userText(U(1), null, "a"),
    assistantText(U(2), U(1), "m1", "b"),
    userText(U(3), U(2), "c")
  ]);
  const session = s.session();
  const t = buildThread(session);
  const timelineUuids = session.timeline.filter(e =>
    ["user", "assistant", "summary"].includes(e.role)).map(e => e.uuid);
  assert.deepEqual(t.items.map(i => i.uuid), timelineUuids);
});

test("3 — records sharing a messageId are ONE assistant message", () => {
  /* Measured shape: one assistant message written as several records, with a
     tool result recorded between them. */
  const s = store("grouping", [
    userText(U(1), null, "go"),
    assistantText(U(2), U(1), "msg_SHARED", "I will read it."),
    assistantTool(U(3), U(2), "msg_SHARED", "toolu_1"),
    toolResult(U(4), U(3), "toolu_1"),
    assistantTool(U(5), U(4), "msg_SHARED", "toolu_2", "Read", { file_path: "/c.txt" })
  ]);
  const t = buildThread(s.session());
  const assistants = t.items.filter(i => i.kind === "assistant");
  assert.equal(assistants.length, 1, "one logical message, not three bubbles");
  assert.equal(assistants[0].messageId, "msg_SHARED");
  /* Identity is preserved underneath the grouping. */
  for (const u of [U(2), U(3), U(5)])
    assert.ok(assistants[0].uuids.includes(u), "record " + u + " kept its identity");
  assert.equal(assistants[0].tools.length, 2, "both calls belong to that message");
});

test("4 — a tool renders inside the message that called it", () => {
  const s = store("placement", [
    userText(U(1), null, "read it"),
    assistantTool(U(2), U(1), "m1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1"),
    assistantText(U(4), U(3), "m2", "It has 3 lines.")
  ]);
  const t = buildThread(s.session());
  assert.deepEqual(kinds(t), ["user", "assistant", "assistant"]);
  assert.equal(t.items[1].tools.length, 1, "the calling message owns the tool");
  assert.equal(t.items[1].tools[0].toolUseId, "toolu_1");
  assert.equal(t.items[2].tools.length, 0, "the later message does not");
  /* The tool_result record is represented by the tool, never rendered twice. */
  assert.equal(t.items.some(i => i.uuid === U(3)), false);
  assert.equal(t.counts.skipped >= 1, true);
});

test("5 — a live tool appears exactly once", () => {
  const s = store("live", [userText(U(1), null, "go")]);
  const observed = {
    observations: [observationFrom(
      { type: "assistant", uuid: U(2), session_id: SESSION,
        message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }] } },
      { turnId: "t1" })],
    turns: { t1: { status: "open" } },
    liveEvents: [{ toolCallId: "toolu_1", toolName: "Read", input: { file_path: "/a.txt" },
                   uuid: U(2), pending: true, isError: false, structured: null, file: null }]
  };
  const t = buildThread(s.session(observed));
  const all = t.items.flatMap(i => i.tools);
  assert.equal(all.length, 1, "one entry while running");
  assert.equal(all[0].toolUseId, "toolu_1");
  assert.equal(all[0].pending, true);
  assert.equal(toolStatus(all[0]), "running");
});

test("6 — live -> committed updates the same item, it does not duplicate", () => {
  const records = [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "m1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1")
  ];
  const s = store("transition", records);
  /* The live tail still holds the same call after it committed. */
  const observed = {
    observations: [observationFrom(
      { type: "assistant", uuid: U(2), session_id: SESSION,
        message: { id: "m1", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }] } },
      { turnId: "t1" })],
    turns: { t1: { status: "closed", reason: "completed" } },
    liveEvents: [{ toolCallId: "toolu_1", toolName: "Read", input: {}, uuid: U(2),
                   pending: false, isError: false, structured: null, file: null }]
  };
  const t = buildThread(s.session(observed));
  const all = t.items.flatMap(i => i.tools);
  assert.equal(all.length, 1, "still one entry after committing");
  assert.equal(all[0].source, "committed");
  assert.equal(all[0].state, "CONFIRMED");
  assert.equal(all[0].pending, false);
  /* And the assistant message is not duplicated either. */
  assert.equal(t.items.filter(i => i.uuid === U(2)).length, 1);
});

test("7 — an external append shows up in the rebuilt thread", () => {
  const s = store("external", [userText(U(1), null, "go")]);
  const before = buildThread(s.session());
  assert.equal(before.items.length, 1);

  fs.appendFileSync(path.join(s.dir, SESSION + ".jsonl"),
    line(assistantTool(U(2), U(1), "m1", "toolu_9", "Write", { file_path: "/new.txt" })) +
    line(toolResult(U(3), U(2), "toolu_9", { type: "create", filePath: "/new.txt" })));
  s.reader.invalidate();

  const after = buildThread(s.session());
  assert.equal(after.items.length, 2);
  assert.equal(after.items[1].tools.length, 1);
  /* Nothing from the first render is duplicated. */
  assert.equal(new Set(after.items.map(i => i.key)).size, after.items.length);
});

test("8 — a stale snapshot cannot overwrite a newer one", () => {
  /* The guard the panel applies, exercised on real revisions. */
  const counter = new RevisionCounter();
  const s = store("stale", [userText(U(1), null, "go")]);
  const first = s.session();
  first.revision = counter.next(CHAT.id, first.contentHash);

  fs.appendFileSync(path.join(s.dir, SESSION + ".jsonl"),
    line(assistantText(U(2), U(1), "m1", "answer")));
  s.reader.invalidate();
  const second = s.session();
  second.revision = counter.next(CHAT.id, second.contentHash);

  assert.ok(second.revision > first.revision);

  /* The panel's rule: keep the newer one. */
  const applied = (current, incoming) =>
    current && incoming.revision < current.revision ? current : incoming;
  assert.equal(applied(second, first).revision, second.revision, "older is rejected");
  assert.equal(buildThread(applied(second, first)).items.length, 2);
});

test("9 — two chats keep separate threads even when uuids collide", () => {
  /* 11.6% of real chain records share a uuid with a record in another file. */
  const shared = U(1);
  const s = store("switching", [userText(shared, null, "from A"),
                                assistantText(U(2), shared, "mA", "answer A")]);
  fs.writeFileSync(path.join(s.dir, OTHER + ".jsonl"),
    line({ ...userText(shared, null, "from B"), sessionId: OTHER }) +
    line({ ...assistantText(U(3), shared, "mB", "answer B"), sessionId: OTHER }));

  const a = buildThread(s.session(NO_LIVE, CHAT, SESSION));
  const b = buildThread(s.session(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER));

  assert.deepEqual(texts(a), ["from A", "answer A"]);
  assert.deepEqual(texts(b), ["from B", "answer B"]);
  /* Switching back yields exactly A again. */
  const againA = buildThread(s.session(NO_LIVE, CHAT, SESSION));
  assert.deepEqual(texts(againA), texts(a));
});

test("10 — with no live state at all, JSONL alone rebuilds the same thread", () => {
  const records = [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "m1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1"),
    assistantText(U(4), U(3), "m2", "done")
  ];
  const s = store("restart", records);
  const withLive = buildThread(s.session({
    observations: [observationFrom(
      { type: "assistant", uuid: U(2), session_id: SESSION, message: { id: "m1", content: [] } },
      { turnId: "t1" })],
    turns: { t1: { status: "closed" } },
    liveEvents: [] }));
  const restarted = buildThread(s.session(NO_LIVE));

  assert.deepEqual(kinds(restarted), kinds(withLive));
  assert.deepEqual(texts(restarted), texts(withLive));
  assert.deepEqual(restarted.items.map(i => i.key), withLive.items.map(i => i.key));
});

test("11 — the canonical title is what the header would show", () => {
  const named = store("title", [userText(U(1), null, "go")],
    line({ type: "ai-title", aiTitle: "Investigate the parser", sessionId: SESSION }));
  assert.equal(named.session().metadata.title, "Investigate the parser");

  const s = store("title-fallback", [userText(U(1), null, "go")]);
  const missing = buildCanonicalSession({ chat: CHAT,
    view: s.reader.readSession({ sessionId: "nope", cwd: "C--fixture-project" }),
    observed: NO_LIVE, status: {} });
  assert.equal(missing.metadata.title, "Chat 4");
  assert.equal(missing.metadata.titleSource, "research-os");
});

test("12 — transient telemetry never becomes a message", () => {
  const s = store("telemetry", [userText(U(1), null, "go")]);
  const frames = [
    { type: "system", subtype: "init", uuid: U(5), session_id: SESSION },
    { type: "rate_limit_event", uuid: U(6), session_id: SESSION },
    { type: "system", subtype: "post_turn_summary", uuid: U(7), session_id: SESSION },
    { type: "result", subtype: "success", uuid: U(8), total_cost_usd: 1 }
  ];
  const session = s.session({ observations: frames.map(f => observationFrom(f, { turnId: "t1" })),
                              turns: { t1: { status: "closed" } }, liveEvents: [] });
  assert.equal(session.telemetry.length, 4);
  const t = buildThread(session);
  assert.deepEqual(kinds(t), ["user"]);
  for (const u of [U(5), U(6), U(7), U(8)])
    assert.equal(t.items.some(i => i.uuid === u), false, u + " leaked into the thread");
});

test("13 — no base64 image or raw reasoning reaches the thread", () => {
  const bigImage = "A".repeat(300_000);
  const bigThought = "T".repeat(150_000);
  const s = store("payload", [
    rec(U(1), null, "user", { message: { content: [
      { type: "text", text: "look at this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: bigImage } }] } }),
    rec(U(2), U(1), "assistant", { message: { id: "m1", content: [
      { type: "thinking", thinking: bigThought },
      { type: "text", text: "I see it." }] } })
  ]);
  const t = buildThread(s.session());
  const json = JSON.stringify(t);
  assert.equal(json.includes(bigImage), false, "no base64 in the thread");
  assert.equal(json.includes(bigThought), false, "no raw reasoning in the thread");
  /* Their existence is still visible to the reader. */
  assert.equal(t.items[0].refs.length, 1);
  assert.equal(t.items[0].refs[0].type, "image");
  assert.equal(t.items[1].thinking, true);
  assert.ok(Buffer.byteLength(json, "utf8") < 20_000);
});

test("16 — identity is the event uuid, never an array position", () => {
  const s = store("identity", [
    userText(U(1), null, "one"),
    assistantText(U(2), U(1), "m1", "two"),
    userText(U(3), U(2), "three")
  ]);
  const before = buildThread(s.session());
  const keysBefore = before.items.map(i => i.key);
  assert.deepEqual(keysBefore, [U(1), U(2), U(3)], "keys are uuids");

  /* Appending must not re-key anything that already existed. */
  fs.appendFileSync(path.join(s.dir, SESSION + ".jsonl"),
    line(assistantText(U(4), U(3), "m2", "four")));
  s.reader.invalidate();
  const after = buildThread(s.session());
  assert.deepEqual(after.items.map(i => i.key).slice(0, 3), keysBefore);
  assert.equal(new Set(after.items.map(i => i.key)).size, after.items.length);
});

test("a resume repair record renders as a notice, not as the user speaking", () => {
  const s = store("repair", [
    userText(U(1), null, "go"),
    rec(U(2), U(1), "user", { isMeta: true,
      message: { content: [{ type: "text", text: "Continue from where you left off." }] } }),
    assistantText(U(3), U(2), "m1", "Continuing.")
  ]);
  const t = buildThread(s.session());
  const notice = t.items.find(i => i.kind === "notice");
  assert.ok(notice, "the repair record is shown as a notice");
  assert.equal(t.items.filter(i => i.kind === "user").length, 1,
               "it is not counted as something the user said");
});

test("an assistant turn that only ran tools is still a message", () => {
  const s = store("toolonly", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "m1", "toolu_1")
  ]);
  const t = buildThread(s.session());
  const a = t.items.find(i => i.kind === "assistant");
  assert.ok(a, "the tool-only turn is present");
  assert.equal(a.text, "");
  assert.equal(a.tools.length, 1);
});

test("an empty or missing session yields an empty thread rather than throwing", () => {
  assert.deepEqual(buildThread(null).items, []);
  assert.deepEqual(buildThread(undefined).items, []);
  assert.deepEqual(buildThread({}).items, []);
  assert.deepEqual(buildThread({ timeline: [], tools: [] }).items, []);
});

test("toolLabel and toolStatus read the structured data, not raw payloads", () => {
  assert.equal(toolLabel({ file: { path: "/a/b.txt" } }), "/a/b.txt");
  assert.equal(toolLabel({ file: { command: "npm test" } }), "npm test");
  assert.equal(toolLabel({ inputSummary: { file_path: "/c.txt" } }), "/c.txt");
  assert.equal(toolLabel(null), "");
  assert.equal(toolStatus({ pending: true }), "running");
  assert.equal(toolStatus({ isError: true }), "failed");
  assert.equal(toolStatus({ file: { operation: "CREATE" } }), "CREATE");
});
