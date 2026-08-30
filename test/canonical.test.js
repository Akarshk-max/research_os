"use strict";
/* The canonical session: one semantic model, composed from the committed tree
   and the live observation log. These fixtures mirror real measured shapes —
   parallel tool calls as siblings, compaction as a second root, base64 images
   in user messages — because those are what broke earlier layers. */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildCanonicalSession, RevisionCounter, contentHash, projectBlocks } =
  require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom, ObservationLog } = require("../app/main/claude/observation");

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CHAT = { id: "ch_test", title: "Chat 7", sessionId: SESSION, cwd: "C:/fixture/project" };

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

/* A store laid out as Claude's, so the real reader can be used end to end. */
function store(label, records, { titleRecord = null } = {}){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-canon-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  let text = records.map(line).join("");
  if (titleRecord) text += line(titleRecord);
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), text);
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  return { root, dir, reader,
           view: (sessionId = SESSION) =>
             reader.readSession({ sessionId, cwd: "C--fixture-project", fallbackTitle: CHAT.title }) };
}

const observe = (ev, turnId) => observationFrom(ev, { turnId });
const streamAssistant = (uuid, id, content = [{ type: "text", text: "hi" }]) =>
  ({ type: "assistant", uuid, session_id: SESSION, message: { id, content } });
const streamUser = (uuid, content) =>
  ({ type: "user", uuid, session_id: SESSION, timestamp: "2026-01-01T00:00:02Z",
     message: { content } });

const OPEN   = { t1: { status: "open" } };
const CLOSED = { t1: { status: "closed", reason: "interrupted" } };
const NO_LIVE = { observations: [], turns: {}, liveEvents: [] };
const RUNNING = { running: true, starting: false, busy: false, lastError: null };

const byUuid = (s, uuid) => s.timeline.find(e => e.uuid === uuid);

/* ------------------------------------------------------------------ tests */

test("1 — a canonical session carries every section", () => {
  const s = store("basic", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1"),
    assistantText(U(4), U(3), "msg_2", "done")
  ]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: RUNNING });

  assert.equal(session.identity.chatId, "ch_test");
  assert.equal(session.identity.sessionId, SESSION);
  assert.equal(session.identity.available, true);
  assert.ok(session.metadata.title);
  assert.ok(session.metadata.counts.timeline > 0);
  assert.ok(Array.isArray(session.timeline));
  assert.ok(Array.isArray(session.tools));
  assert.ok(session.branches && "active" in session.branches);
  assert.ok(session.files && Array.isArray(session.files.read));
  assert.equal(session.liveState.running, true);
  assert.ok(typeof session.contentHash === "string");
});

test("2 — every timeline event is identified by uuid", () => {
  const s = store("uuid", [userText(U(1), null, "go"), assistantText(U(2), U(1), "m", "hi")]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  assert.ok(session.timeline.length >= 2);
  for (const e of session.timeline) assert.equal(typeof e.uuid, "string");
  assert.equal(new Set(session.timeline.map(e => e.uuid)).size, session.timeline.length);
});

test("3 — the same uuid live and committed is ONE event, CONFIRMED", () => {
  const s = store("confirmed", [userText(U(1), null, "go"), assistantText(U(2), U(1), "m", "hi")]);
  const observed = { observations: [observe(streamAssistant(U(2), "m"), "t1")],
                     turns: CLOSED, liveEvents: [] };
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed, status: {} });
  const hits = session.timeline.filter(e => e.uuid === U(2));
  assert.equal(hits.length, 1, "one event, not two");
  assert.equal(hits[0].state, "CONFIRMED");
});

test("4 — a record only in the log is COMMITTED-ONLY, once", () => {
  const s = store("committed", [userText(U(1), null, "go"), assistantText(U(2), U(1), "m", "hi")]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  assert.equal(session.timeline.filter(e => e.uuid === U(1)).length, 1);
  assert.equal(byUuid(session, U(1)).state, "COMMITTED-ONLY");
});

test("5 — observed with the turn still open is UNRESOLVED", () => {
  const s = store("unresolved", [userText(U(1), null, "go")]);
  const observed = { observations: [observe(streamAssistant(U(9), "m"), "t1")],
                     turns: OPEN, liveEvents: [] };
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed, status: {} });
  assert.equal(byUuid(session, U(9)).state, "UNRESOLVED");
  assert.equal(session.reconciliation["OBSERVED-NONCOMMITTED"], 0);
});

test("6 — observed after the turn ended is OBSERVED-NONCOMMITTED", () => {
  const s = store("noncommitted", [userText(U(1), null, "go")]);
  const observed = { observations: [observe(streamAssistant(U(9), "m"), "t1")],
                     turns: CLOSED, liveEvents: [] };
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed, status: {} });
  assert.equal(byUuid(session, U(9)).state, "OBSERVED-NONCOMMITTED");
});

test("7 — transient telemetry is TRANSIENT and never becomes conversation", () => {
  const s = store("transient", [userText(U(1), null, "go")]);
  const frames = [
    { type: "system", subtype: "init", uuid: U(5), session_id: SESSION },
    { type: "rate_limit_event", uuid: U(6), session_id: SESSION },
    { type: "result", subtype: "success", uuid: U(7), total_cost_usd: 0.4 }
  ];
  const observed = { observations: frames.map(f => observe(f, "t1")), turns: CLOSED, liveEvents: [] };
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed, status: {} });

  assert.equal(session.telemetry.length, 3);
  for (const t of session.telemetry) assert.equal(t.state, "TRANSIENT");
  /* The load-bearing assertion: telemetry must not enter the conversation. */
  for (const u of [U(5), U(6), U(7)])
    assert.equal(byUuid(session, u), undefined, u + " leaked into the timeline");
});

test("8 — a tool that is both live and committed appears exactly once", () => {
  /* This is the regression for the renderer's old [...events, ...live]. */
  const s = store("dup", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1")
  ]);
  const observed = {
    observations: [
      observe(streamAssistant(U(2), "msg_1",
        [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }]), "t1"),
      observe(streamUser(U(3), [{ type: "tool_result", tool_use_id: "toolu_1" }]), "t1")
    ],
    turns: CLOSED,
    /* the live tool tail still holds the same call */
    liveEvents: [{ toolCallId: "toolu_1", toolName: "Read", input: { file_path: "/a/b.txt" },
                   uuid: U(2), resultUuid: U(3), pending: false, isError: false,
                   structured: { filePath: "/a/b.txt" }, file: null, calledAt: null }]
  };
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed, status: {} });

  const forTool = session.tools.filter(t => t.toolUseId === "toolu_1");
  assert.equal(forTool.length, 1, "one canonical tool, not one per source");
  assert.equal(forTool[0].source, "committed", "the log wins over the live tail");
  assert.equal(forTool[0].state, "CONFIRMED");
  assert.equal(session.timeline.filter(e => e.uuid === U(2)).length, 1);
});

test("9 — parallel tools survive and create no fake branches", () => {
  /* Measured shape: one message, two calls, first result a SIBLING of the
     second call. */
  const s = store("parallel", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    assistantTool(U(3), U(2), "msg_1", "toolu_2", "Read", { file_path: "/x.txt" }),
    toolResult(U(4), U(3), "toolu_2", { filePath: "/x.txt", numLines: 1 }),
    toolResult(U(5), U(2), "toolu_1")
  ]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });

  assert.equal(session.tools.length, 2);
  for (const t of session.tools) assert.ok(t.resultUuid, "both calls keep their result");
  assert.equal(session.branches.abandoned.length, 0, "parallel tools are not branches");
  assert.equal(session.branches.forkPoints.length, 0);
});

test("10 — records sharing message.id stay separate events, grouped by that id", () => {
  const s = store("grouping", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_SHARED", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1"),
    assistantTool(U(4), U(3), "msg_SHARED", "toolu_2", "Read", { file_path: "/y.txt" })
  ]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  const shared = session.timeline.filter(e => e.messageId === "msg_SHARED");
  assert.ok(shared.length >= 1);
  /* uuid is identity; message.id only groups. */
  const uuids = new Set(shared.flatMap(e => e.recordUuids));
  assert.ok(uuids.has(U(2)) && uuids.has(U(4)), "both records are represented");
  assert.equal(new Set(shared.map(e => e.messageId)).size, 1);
});

test("11 — tool_use.id pairs the call with its result, and uuids stay distinct", () => {
  const s = store("pairing", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1")
  ]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  const t = session.tools[0];
  assert.equal(t.toolUseId, "toolu_1");
  assert.equal(t.callUuid, U(2));
  assert.equal(t.resultUuid, U(3));
  assert.notEqual(t.callUuid, t.resultUuid, "call and result are different events");
});

test("12 — Claude's title wins; the Research OS name is the fallback", () => {
  const withTitle = store("title-yes", [userText(U(1), null, "go")],
    { titleRecord: { type: "ai-title", aiTitle: "Refactor the parser", sessionId: SESSION } });
  const a = buildCanonicalSession({ chat: CHAT, view: withTitle.view(), observed: NO_LIVE, status: {} });
  assert.equal(a.metadata.title, "Refactor the parser");
  assert.equal(a.metadata.titleSource, "ai-title");

  /* No session log at all -> the database name is used, and says so. */
  const missing = store("title-no", [userText(U(1), null, "go")]);
  const view = missing.reader.readSession({ sessionId: "no-such-session", cwd: "C--fixture-project" });
  const b = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  assert.equal(b.metadata.title, "Chat 7");
  assert.equal(b.metadata.titleSource, "research-os");
  assert.equal(b.identity.available, false);
});

test("13 — file provenance survives the projection", () => {
  const s = store("files", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1", "Read", { file_path: "/a/b.txt" }),
    toolResult(U(3), U(2), "toolu_1", { type: "text", filePath: "/a/b.txt", numLines: 3 })
  ]);
  const view = s.view();
  const session = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  assert.deepEqual(session.files.read.map(f => f.path), view.files.read.map(f => f.path));
  assert.ok(session.files.read.length >= 1);
});

test("14 — huge image and thinking payloads are described, never shipped", () => {
  const bigImage = "A".repeat(400_000);
  const bigThought = "T".repeat(200_000);
  const s = store("big", [
    rec(U(1), null, "user", { message: { content: [
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: bigImage } }
    ] } }),
    rec(U(2), U(1), "assistant", { message: { id: "m", content: [
      { type: "thinking", thinking: bigThought },
      { type: "text", text: "ok" }
    ] } })
  ]);
  const view = s.view();
  const session = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  const json = JSON.stringify(session);

  assert.equal(json.includes(bigImage), false, "base64 image content must not be shipped");
  assert.equal(json.includes(bigThought), false, "raw reasoning must not be shipped");
  /* Their existence is still represented. */
  assert.ok(byUuid(session, U(1)).refs.some(r => r.type === "image" && r.present));
  const think = byUuid(session, U(2)).refs.find(r => r.type === "thinking");
  assert.ok(think && think.chars === bigThought.length);

  const rawKB = Buffer.byteLength(JSON.stringify(view.messages), "utf8") / 1024;
  const canonKB = Buffer.byteLength(json, "utf8") / 1024;
  assert.ok(rawKB > 500, "the fixture really is large: " + rawKB.toFixed(0) + "KB");
  assert.ok(canonKB < 50, "canonical stayed small: " + canonKB.toFixed(1) + "KB");
});

test("15 — identical inputs produce an identical session and hash", () => {
  const s = store("determinism", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1")
  ]);
  const build = () => buildCanonicalSession({
    chat: CHAT, view: s.view(), observed: NO_LIVE, status: RUNNING });
  const a = build(), b = build();
  assert.equal(a.contentHash, b.contentHash);
  assert.deepEqual(b, a);
});

test("16 — the same uuid in two sessions does not merge them", () => {
  /* Real corpus: 11.6% of chain records share a uuid with another file. */
  const shared = U(1);
  const s = store("collide", [userText(shared, null, "A"), assistantText(U(2), shared, "mA", "from A")]);
  const dir = path.join(s.root, "projects", "C--fixture-project");
  fs.writeFileSync(path.join(dir, OTHER + ".jsonl"),
    line({ ...userText(shared, null, "B"), sessionId: OTHER }) +
    line({ ...assistantText(U(3), shared, "mB", "from B"), sessionId: OTHER }));

  const a = buildCanonicalSession({ chat: CHAT, view: s.view(SESSION), observed: NO_LIVE, status: {} });
  const b = buildCanonicalSession({ chat: { ...CHAT, id: "ch_other", sessionId: OTHER },
                                    view: s.view(OTHER), observed: NO_LIVE, status: {} });

  assert.ok(byUuid(a, U(2)), "A keeps its own record");
  assert.equal(byUuid(a, U(3)), undefined, "A must not absorb B");
  assert.ok(byUuid(b, U(3)));
  assert.equal(byUuid(b, U(2)), undefined, "B must not absorb A");
  assert.notEqual(a.contentHash, b.contentHash);
});

test("17 — revision is stable for identical state and advances when it changes", () => {
  const counter = new RevisionCounter();
  const s = store("revision", [userText(U(1), null, "go")]);
  const build = () => buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });

  const first = build();
  const r1 = counter.next(CHAT.id, first.contentHash);
  const r2 = counter.next(CHAT.id, build().contentHash);
  assert.equal(r2, r1, "rebuilding unchanged state keeps the revision");

  /* Claude appends. */
  fs.appendFileSync(path.join(s.dir, SESSION + ".jsonl"),
    line(assistantText(U(2), U(1), "m", "answer")));
  s.reader.invalidate();
  const changed = build();
  assert.notEqual(changed.contentHash, first.contentHash);
  const r3 = counter.next(CHAT.id, changed.contentHash);
  assert.ok(r3 > r2, "a real change advances the revision");

  /* liveState alone must not move the hash: a stopped process has not changed
     what the session contains. */
  const running = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: RUNNING });
  assert.equal(running.contentHash, changed.contentHash);
});

test("18 — an external append is visible in the next canonical snapshot", () => {
  const s = store("external", [userText(U(1), null, "go")]);
  const before = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  assert.equal(before.timeline.length, 1);

  /* Claude Code, outside Research OS. */
  fs.appendFileSync(path.join(s.dir, SESSION + ".jsonl"),
    line(assistantTool(U(2), U(1), "m", "toolu_9", "Write", { file_path: "/new.txt" })) +
    line(toolResult(U(3), U(2), "toolu_9", { type: "create", filePath: "/new.txt" })));
  s.reader.invalidate();

  const after = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  assert.equal(after.timeline.length, 3);
  assert.equal(after.tools.length, 1);
  assert.equal(after.tools[0].toolUseId, "toolu_9");
  /* Nothing duplicated by rebuilding. */
  assert.equal(new Set(after.timeline.map(e => e.uuid)).size, after.timeline.length);
});

test("19 — with no live observations at all, JSONL alone rebuilds the session", () => {
  /* The restart case: everything in memory is gone. */
  const s = store("restart", [
    userText(U(1), null, "go"),
    assistantTool(U(2), U(1), "msg_1", "toolu_1"),
    toolResult(U(3), U(2), "toolu_1"),
    assistantText(U(4), U(3), "msg_2", "done")
  ]);
  const session = buildCanonicalSession({
    chat: CHAT, view: s.view(), observed: { observations: [], turns: {}, liveEvents: [] },
    status: { running: false } });

  assert.equal(session.timeline.length, 4);
  assert.equal(session.tools.length, 1);
  for (const e of session.timeline) assert.equal(e.state, "COMMITTED-ONLY");
  assert.equal(session.liveState.running, false);
  assert.equal(session.liveState.openTurnId, null);
});

test("a compacted session spans both roots", () => {
  const s = store("compact", [
    userText(U(1), null, "go"),
    assistantText(U(2), U(1), "m1", "before"),
    rec(U(3), null, "system", { subtype: "compact_boundary" }),
    rec(U(4), U(3), "user", { isCompactSummary: true, isVisibleInTranscriptOnly: true,
                              message: { content: [{ type: "text", text: "summary" }] } }),
    assistantText(U(5), U(4), "m2", "after")
  ]);
  const session = buildCanonicalSession({ chat: CHAT, view: s.view(), observed: NO_LIVE, status: {} });
  assert.equal(session.timeline.length, 5);
  assert.ok(session.timeline.some(e => e.role === "summary"));
});

test("the builder is pure — no filesystem, no cache, no shared state", () => {
  const s = store("pure", [userText(U(1), null, "go")]);
  const view = s.view();
  const a = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  /* Mutating the output must not affect the next build. */
  a.timeline.push({ uuid: "injected" });
  a.tools.push({ toolUseId: "injected" });
  const b = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  assert.equal(b.timeline.some(e => e.uuid === "injected"), false);
  assert.equal(b.tools.length, 0);
});

test("an unavailable session still yields a usable shape", () => {
  const s = store("unavailable", [userText(U(1), null, "go")]);
  const view = s.reader.readSession({ sessionId: "missing-session", cwd: "C--fixture-project" });
  const session = buildCanonicalSession({ chat: CHAT, view, observed: NO_LIVE, status: {} });
  assert.equal(session.identity.available, false);
  assert.deepEqual(session.timeline, []);
  assert.deepEqual(session.tools, []);
  assert.ok(session.identity.reason);
});

test("projectBlocks keeps text and describes everything else", () => {
  const p = projectBlocks([
    { type: "text", text: "hello " },
    { type: "text", text: "world" },
    { type: "thinking", thinking: "secret reasoning" },
    { type: "image", source: { media_type: "image/png", data: "AAAA" } },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/x" } },
    { type: "tool_result", tool_use_id: "toolu_1", is_error: false }
  ]);
  assert.equal(p.text, "hello world");
  assert.deepEqual(p.toolUseIds, ["toolu_1"]);
  assert.equal(JSON.stringify(p).includes("secret reasoning"), false);
  assert.equal(JSON.stringify(p).includes("AAAA"), false);
  assert.equal(p.refs.find(r => r.type === "image").mediaType, "image/png");
});

test("contentHash changes with content and is stable without", () => {
  assert.equal(contentHash({ a: 1 }), contentHash({ a: 1 }));
  assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }));
});
