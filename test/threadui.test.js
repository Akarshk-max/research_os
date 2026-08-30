"use strict";
/* Legible tool evidence in the thread.
 *
 * The thread is the chronological narrative: which tool, what it was aimed at,
 * how it ended, when. It is NOT a result viewer — tool results reach 1.11 MB in
 * the real corpus and the canonical session does not carry them.
 *
 * Two rules this file exists to hold:
 *
 *   1. A command is not a path. A path is identified by its TAIL, a command by
 *      its HEAD. Shortening every argument as a path threw the command away.
 *   2. The thread's status words are the SAME words Files and Activity use.
 *      A confirmed Edit must not read "done" here and "confirmed" there.
 *
 * Fixtures run the REAL pipeline — reader -> tree -> retainedNodes ->
 * canonical -> buildThread — so these assert the whole chain.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildCanonicalSession } = require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom } = require("../app/main/claude/observation");
const { statusOf } = require("../app/main/claude/provenance");

let buildThread, buildToolRow, formatTime;
test.before(async () => {
  ({ buildThread, buildToolRow, formatTime } =
    await import("../app/renderer/thread.mjs"));
});

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const CHAT = { id: "ch_t", title: "Chat 7", sessionId: SESSION, cwd: CWD };
const NO_LIVE = { observations: [], turns: {}, liveEvents: [] };
const FOO = path.join(CWD, "src", "foo.js");
const AT = "2026-01-01T14:32:18.000Z";

const line = (o) => JSON.stringify(o) + "\n";
const rec = (uuid, parentUuid, type, extra = {}) =>
  ({ uuid, parentUuid, type, timestamp: AT, cwd: CWD, sessionId: SESSION, ...extra });
const userText = (u, p, text) =>
  rec(u, p, "user", { message: { content: [{ type: "text", text }] } });
const call = (u, p, msgId, blocks) =>
  rec(u, p, "assistant", { message: { id: msgId, content: blocks } });
const use = (toolId, name, input) => ({ type: "tool_use", id: toolId, name, input });
const result = (u, p, toolId, structured, isError = false) =>
  rec(u, p, "user", {
    message: { content: [{ type: "tool_result", tool_use_id: toolId, is_error: isError }] },
    toolUseResult: structured });

function store(label, records){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-thui-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), records.map(line).join(""));
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  const view = (observed = NO_LIVE) => {
    const s = buildCanonicalSession({ chat: CHAT,
      view: reader.readSession({ sessionId: SESSION, cwd: "C--fixture-project",
                                 fallbackTitle: CHAT.title }),
      observed, status: {} });
    const { items } = buildThread(s);
    const tools = items.flatMap(i => (i.tools || []).map(t => buildToolRow(t, { timeZone: "UTC" })));
    return { session: s, items, tools };
  };
  return { view };
}

const liveTool = (toolId, name, input, over = {}) => ({
  toolCallId: toolId, toolName: name, input, uuid: over.uuid ?? null,
  calledAt: AT, pending: over.pending ?? true, isError: over.isError ?? false,
  result: undefined, structured: over.structured ?? null, file: over.file ?? null,
  resultUuid: over.resultUuid ?? null, ...over
});
const observe = (uuid, toolId, name) => observationFrom(
  { type: "assistant", uuid, session_id: SESSION,
    message: { id: "m1", content: [{ type: "tool_use", id: toolId, name, input: {} }] } },
  { turnId: "t1" });

/* ============================ A — command presentation ================== */

test("A — a path-like Bash command keeps its BEGINNING, not its last slashes", () => {
  /* The defect: every label was shortened as a filesystem path, so this
     command lost `cd`, the directory, AND `python` off the front. */
  const cmd = 'cd "C:/Users/Someone/Downloads/project" && python -c "import json,sys; ' +
              'print(json.load(open(\'nb.ipynb\')))" && echo finished';
  const row = buildToolRow({ toolUseId: "t1", name: "Bash", state: "COMMITTED-ONLY",
                             inputSummary: { command: cmd }, resultSummary: null });

  assert.equal(row.argKind, "command");
  assert.ok(row.arg.startsWith('cd "C:/Users/Someone'),
            "the command's head survives: " + row.arg);
  assert.equal(row.arg.startsWith("…"), false, "never front-truncated");
  assert.ok(row.clipped, "a long command is still bounded");
  assert.ok(row.arg.length <= 101, "bounded to the preview budget: " + row.arg.length);
  assert.equal(row.argFull, cmd, "the canonical value is kept intact for the title");
});

test("A — a short command is shown whole", () => {
  const row = buildToolRow({ name: "Bash", inputSummary: { command: "npm test" } });
  assert.equal(row.arg, "npm test");
  assert.equal(row.clipped, false);
});

test("A — a multi-line script collapses to one readable line", () => {
  const row = buildToolRow({ name: "Bash",
    inputSummary: { command: "set -e\n\n  npm ci\n  npm test\n" } });
  assert.equal(row.arg, "set -e npm ci npm test");
  assert.equal(row.arg.includes("\n"), false, "one line in a one-line slot");
});

test("A — a PATH is still identified by its tail", () => {
  const deep = "/very/long/repository/path/that/keeps/going/src/auth/session.js";
  const row = buildToolRow({ name: "Read", inputSummary: { file_path: deep } });
  assert.equal(row.argKind, "path");
  assert.ok(row.arg.endsWith("auth/session.js"), row.arg);
  assert.ok(row.arg.startsWith("…/"), "a path keeps its tail: " + row.arg);
});

/* ============================ B/C/D/E — status ========================== */

test("B — a completed tool reads confirmed", () => {
  const v = store("done", [
    userText(U(1), null, "write it"),
    call(U(2), U(1), "m1", [use("t1", "Write", { file_path: FOO, content: "x" })]),
    result(U(3), U(2), "t1", { type: "create", filePath: FOO, content: "x" })
  ]).view();
  assert.equal(v.tools.length, 1);
  assert.equal(v.tools[0].status, "APPLIED");
  assert.equal(v.tools[0].statusLabel, "confirmed");
  assert.equal(v.tools[0].statusKind, "ok");
});

test("C — a failed tool reads failed and is NOT hidden", () => {
  const v = store("fail", [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", [use("t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" })]),
    result(U(3), U(2), "t1", "String to replace not found in file.", true)
  ]).view();
  assert.equal(v.tools.length, 1, "a failed tool still renders");
  assert.equal(v.tools[0].status, "FAILED");
  assert.equal(v.tools[0].statusLabel, "failed");
  assert.equal(v.tools[0].statusKind, "bad");
});

test("D — a live tool on an open turn reads in progress, not failed", () => {
  /* No result yet is not evidence of failure. */
  const v = store("inflight", [userText(U(1), null, "run it")]).view({
    observations: [observe(U(2), "t1", "Bash")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Bash", { command: "npm test" }, { uuid: U(2) })]
  });
  assert.equal(v.tools.length, 1);
  assert.equal(v.tools[0].status, "IN_FLIGHT");
  assert.equal(v.tools[0].statusLabel, "in progress");
  assert.notEqual(v.tools[0].statusLabel, "failed");
});

test("E — observed-but-uncommitted is never shown as confirmed", () => {
  const v = store("obs", [userText(U(1), null, "run it")]).view({
    observations: [observe(U(2), "t1", "Bash")],
    turns: { t1: { status: "closed" } },       // the turn ended without committing
    liveEvents: [liveTool("t1", "Bash", { command: "npm test" },
                          { uuid: U(2), pending: false })]
  });
  assert.equal(v.tools.length, 1);
  assert.equal(v.tools[0].state, "OBSERVED-NONCOMMITTED");
  assert.equal(v.tools[0].status, "NOT_RECORDED");
  assert.notEqual(v.tools[0].statusLabel, "confirmed");
  assert.equal(v.tools[0].statusLabel, "not in Claude's history");
  assert.equal(v.tools[0].statusKind, "warn");
});

test("the thread's status rule IS the backend's, for every combination", () => {
  /* The rule is repeated in the renderer because canonical.files/searches/
     commands classify only the tools they own — 10.8% of real tools belong to
     none of them. This makes drift impossible to land silently. */
  const states = ["CONFIRMED", "COMMITTED-ONLY", "OBSERVED-NONCOMMITTED",
                  "TRANSIENT", "UNRESOLVED"];
  let checked = 0;
  for (const state of states)
    for (const pending of [true, false])
      for (const isError of [true, false]){
        const tool = { toolUseId: "t", name: "Bash", state, pending, isError,
                       inputSummary: null, resultSummary: null };
        assert.equal(buildToolRow(tool).status, statusOf(tool),
                     "disagreed for " + state + " pending=" + pending + " isError=" + isError);
        checked++;
      }
  assert.equal(checked, 20);
});

test("the thread's status WORDS are the words Files and Activity use", async () => {
  const { statusFor } = await import("../app/renderer/files.mjs");
  for (const s of ["APPLIED", "FAILED", "IN_FLIGHT", "NOT_RECORDED"]){
    const row = buildToolRow({ name: "x", state: "COMMITTED-ONLY",
                               isError: s === "FAILED",
                               pending: s === "IN_FLIGHT",
                               ...(s === "NOT_RECORDED" ? { state: "OBSERVED-NONCOMMITTED" } : {}) });
    if (row.status !== s) continue;
    assert.equal(row.statusLabel, statusFor(s).label);
    assert.equal(row.statusKind, statusFor(s).kind);
  }
});

/* ============================ F — result summary ======================== */

test("F — lightweight result evidence is shown, and only what exists", () => {
  const v = store("summary", [
    userText(U(1), null, "run it"),
    call(U(2), U(1), "m1", [use("t1", "Bash", { command: "npm test" })]),
    result(U(3), U(2), "t1", { stdout: "ok", stderr: "warn", interrupted: false })
  ]).view();
  const r = v.tools[0];
  assert.deepEqual(r.result, ["stdout", "stderr"]);
  /* availability, never the text itself */
  assert.equal(r.result.join(" ").includes("ok"), false);
  assert.equal(r.result.join(" ").includes("warn"), false);
});

test("F — a Read reports its line count", () => {
  const v = store("lines", [
    userText(U(1), null, "read it"),
    call(U(2), U(1), "m1", [use("t1", "Read", { file_path: FOO })]),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 14 } })
  ]).view();
  assert.deepEqual(v.tools[0].result, ["14 lines"]);
});

test("F — a tool with nothing recorded claims nothing", () => {
  const row = buildToolRow({ name: "Bash", inputSummary: { command: "x" },
                             resultSummary: { kind: "none", isError: false, filePath: null,
                                              numLines: null, numFiles: null,
                                              hasStdout: false, hasStderr: false } });
  assert.deepEqual(row.result, [], "no invented evidence");
});

test("F — the raw result `kind` is never shown to a reader", () => {
  const row = buildToolRow({ name: "Bash", resultSummary: { kind: "object", isError: false,
                             filePath: null, numLines: null, numFiles: null,
                             hasStdout: true, hasStderr: false } });
  assert.equal(row.result.includes("object"), false);
  assert.deepEqual(row.result, ["stdout"]);
});

/* ============================ G — timestamps ============================ */

test("G — a tool carries a readable wall-clock time", () => {
  const row = buildToolRow({ name: "Bash", at: AT }, { timeZone: "UTC" });
  assert.equal(row.time, "14:32:18");
  assert.equal(row.at, AT, "the ISO value is kept for the title attribute");
});

test("G — a missing or unusable timestamp yields no time, not a fake one", () => {
  assert.equal(buildToolRow({ name: "x", at: null }).time, null);
  assert.equal(formatTime(null), null);
  assert.equal(formatTime("not a date"), null);
  assert.equal(formatTime(undefined), null);
});

test("G — the formatter cache is keyed by zone, not shared across zones", () => {
  /* One Intl formatter is reused because building one per card cost 74.7ms of
     an 80.7ms render on the largest real session. The cache must not hand a
     UTC formatter to a request for another zone. */
  assert.equal(formatTime(AT, { timeZone: "UTC" }), "14:32:18");
  assert.equal(formatTime(AT, { timeZone: "Asia/Kolkata" }), "20:02:18");
  assert.equal(formatTime(AT, { timeZone: "UTC" }), "14:32:18", "still correct after");
  /* repeated calls are stable */
  assert.equal(formatTime(AT, { timeZone: "Asia/Kolkata" }), "20:02:18");
  /* an unusable zone yields no time rather than throwing */
  assert.doesNotThrow(() => formatTime(AT, { timeZone: "Not/AZone" }));
  assert.equal(formatTime(AT, { timeZone: "Not/AZone" }), null);
});

test("G — thread items carry the same formatted clock", () => {
  const v = store("time", [
    userText(U(1), null, "hello"),
    call(U(2), U(1), "m1", [{ type: "text", text: "hi" }])
  ]).view();
  assert.equal(formatTime(v.items[0].at, { timeZone: "UTC" }), "14:32:18");
});

/* ============================ H — parallel tools ======================== */

test("H — three tools in one assistant message stay ONE turn", () => {
  const v = store("parallel", [
    userText(U(1), null, "do three things"),
    call(U(2), U(1), "m1", [
      use("t1", "Read", { file_path: FOO }),
      use("t2", "Grep", { pattern: "auth", path: CWD }),
      use("t3", "Bash", { command: "npm test" })
    ]),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } }),
    result(U(4), U(3), "t2", { mode: "content", numFiles: 0, filenames: [], numLines: 2 }),
    result(U(5), U(4), "t3", { stdout: "ok", stderr: "", interrupted: false })
  ]).view();

  const assistants = v.items.filter(i => i.kind === "assistant");
  assert.equal(assistants.length, 1, "one assistant turn, not three");
  assert.equal(assistants[0].tools.length, 3, "carrying all three tools");
  assert.deepEqual(v.tools.map(t => t.name), ["Read", "Grep", "Bash"],
                   "in the order the message called them");
  /* and each keeps its own status and its own kind of argument */
  assert.deepEqual(v.tools.map(t => t.argKind), ["path", "search", "command"]);
});

/* ============================ I — live -> committed ===================== */

test("I — one tool stays ONE card across live -> committed", () => {
  const records = [
    userText(U(1), null, "run it"),
    call(U(2), U(1), "m1", [use("t1", "Bash", { command: "npm test" })]),
    result(U(3), U(2), "t1", { stdout: "ok", stderr: "", interrupted: false })
  ];
  /* the same tool, still observed live, now also committed */
  const v = store("livecommit", records).view({
    observations: [observe(U(2), "t1", "Bash")],
    turns: { t1: { status: "closed" } },
    liveEvents: [liveTool("t1", "Bash", { command: "npm test" }, { uuid: U(2) })]
  });
  assert.equal(v.tools.length, 1, "keyed by tool_use.id — never two cards");
  assert.equal(v.tools[0].status, "APPLIED");
  assert.equal(v.tools[0].statusLabel, "confirmed");
});

/* ============================ J/K/L — boundaries ======================== */

test("J — Read/Edit/Write show a useful path without inventing provenance", () => {
  const v = store("filetools", [
    userText(U(1), null, "work"),
    call(U(2), U(1), "m1", [use("t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" })]),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a", "+b"] }] })
  ]).view();
  assert.equal(v.tools[0].argKind, "path");
  assert.ok(v.tools[0].arg.endsWith("foo.js"), v.tools[0].arg);
  /* the thread did not change what Files says */
  assert.equal(v.session.files.modified.length, 1);
  assert.equal(v.session.files.files.length, 1);
});

test("K — Grep/Glob show the pattern and create NO file provenance", () => {
  const v = store("searchtools", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", [use("t1", "Grep", { pattern: "authenticate", path: FOO,
                                                output_mode: "content" })]),
    result(U(3), U(2), "t1", { mode: "content", numFiles: 0, filenames: [], numLines: 4 })
  ]).view();
  assert.equal(v.tools[0].argKind, "search", "a Grep aimed at a file is still a search");
  assert.equal(v.tools[0].arg, "authenticate", "the pattern, not the scope path");
  assert.equal(v.session.files.files.length, 0, "no file entry was invented");
  assert.equal(v.session.searches.length, 1);
});

test("L — Bash/PowerShell stay commands and create NO file provenance", () => {
  const v = store("cmdtools", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", [use("t1", "PowerShell", { command: "Remove-Item " + FOO })]),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false })
  ]).view();
  assert.equal(v.tools[0].argKind, "command");
  assert.ok(v.tools[0].arg.startsWith("Remove-Item"));
  assert.equal(v.session.files.files.length, 0,
               "a command naming a file is no evidence the file changed");
  assert.equal(v.session.commands.length, 1);
});

/* ============================ M — generic tools ========================= */

test("M — unknown and MCP tools render safely", () => {
  const v = store("generic", [
    userText(U(1), null, "look it up"),
    call(U(2), U(1), "m1", [
      use("t1", "WebSearch", { query: "claude code session format" }),
      use("t2", "WebFetch", { url: "https://example.com/a/very/long/documentation/page" }),
      use("t3", "mcp__Claude_Browser__computer", { action: "screenshot" }),
      use("t4", "SendUserFile", { files: ["a.png"], status: "normal" })
    ]),
    result(U(3), U(2), "t1", { ok: true }),
    result(U(4), U(3), "t2", { ok: true }),
    result(U(5), U(4), "t3", { ok: true }),
    result(U(6), U(5), "t4", { ok: true })
  ]).view();

  assert.equal(v.tools.length, 4, "every tool renders");
  assert.deepEqual(v.tools.map(t => t.name),
    ["WebSearch", "WebFetch", "mcp__Claude_Browser__computer", "SendUserFile"]);
  assert.equal(v.tools[0].arg, "claude code session format");
  assert.ok(v.tools[1].arg.startsWith("https://example.com"), v.tools[1].arg);
  /* 5.6% of real tools expose no argument at all — they must still render */
  assert.equal(v.tools[2].arg, "", "no argument, no argument line");
  assert.equal(v.tools[2].argKind, null);
  assert.equal(v.tools[2].statusLabel, "confirmed", "and still report a status");
  assert.equal(v.tools[3].arg, "");
  /* and none of them leaked into a provenance category */
  assert.equal(v.session.files.files.length, 0);
  assert.equal(v.session.searches.length, 0);
  assert.equal(v.session.commands.length, 0);
});

test("M — a null or empty tool does not throw", () => {
  const empty = buildToolRow(null);
  assert.equal(empty.name, "tool");
  assert.equal(empty.arg, "");
  assert.equal(empty.status, "APPLIED");
  assert.deepEqual(empty.result, []);
  assert.doesNotThrow(() => buildToolRow(undefined));
  assert.doesNotThrow(() => buildToolRow({}));
});

/* ============================ N — long arguments ======================== */

test("N — a huge argument is bounded but never lost", () => {
  /* Canonical already clips each input value at 200 chars; this bounds the
     LINE without discarding what canonical kept. */
  const huge = "npm test " + "-".repeat(400);
  const row = buildToolRow({ name: "Bash", inputSummary: { command: huge } });
  assert.ok(row.arg.length <= 101, "the line stays bounded: " + row.arg.length);
  assert.ok(row.arg.startsWith("npm test"), "and still says what ran");
  assert.equal(row.argFull, huge, "the canonical value is intact for the title");
  assert.equal(row.clipped, true);
});

test("N — a very long path is bounded from the front", () => {
  const deep = "/" + Array.from({ length: 40 }, (_, i) => "dir" + i).join("/") + "/target.js";
  const row = buildToolRow({ name: "Read", inputSummary: { file_path: deep } });
  assert.ok(row.arg.length < deep.length);
  assert.ok(row.arg.endsWith("target.js"));
  assert.equal(row.argFull, deep);
});

test("N — the preview budget is configurable and honoured", () => {
  const row = buildToolRow({ name: "Bash", inputSummary: { command: "abcdefghij" } },
                           { argChars: 4 });
  assert.equal(row.arg, "abcd…");
});

/* ========================= chronology is untouched ====================== */

test("rendering does not mutate the canonical session", () => {
  /* The renderer is a projection. If presentation could alter the snapshot,
     the content hash would move and every consumer's notion of "unchanged"
     would break. */
  const s = store("immutable", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", [use("t1", "Bash", { command: "npm test" }),
                            use("t2", "Read", { file_path: FOO })]),
    result(U(3), U(2), "t1", { stdout: "ok", stderr: "", interrupted: false }),
    result(U(4), U(3), "t2", { type: "text", file: { filePath: FOO, numLines: 9 } })
  ]).view().session;

  const before = s.contentHash;
  const snapshot = JSON.stringify(s);

  const { items } = buildThread(s);
  for (const item of items) for (const t of (item.tools || [])) buildToolRow(t);
  buildThread(s);

  assert.equal(s.contentHash, before, "the hash did not move");
  assert.equal(JSON.stringify(s), snapshot, "not one field of the session changed");
});

test("presentation did not change what the thread contains", () => {
  const v = store("order", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", [{ type: "text", text: "first" }, use("t1", "Read", { file_path: FOO })]),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 1 } }),
    call(U(4), U(3), "m2", [{ type: "text", text: "second" }])
  ]).view();
  assert.deepEqual(v.items.map(i => i.kind), ["user", "assistant", "assistant"]);
  assert.deepEqual(v.items.map(i => i.text), ["go", "first", "second"]);
  assert.equal(v.items[1].tools.length, 1, "the tool stayed in the message that called it");
  assert.equal(v.items[2].tools.length, 0);
});
