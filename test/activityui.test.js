"use strict";
/* The Activity view: searches and commands, kept apart from files.
 *
 * Three categories that must never merge:
 *
 *   FILES     Claude operated on a file
 *   SEARCHES  Claude looked for something
 *   COMMANDS  Claude ran a shell command
 *
 * A matched path is not an operated file; a command that names a path is no
 * evidence the path changed. Fixtures run the REAL pipeline — reader -> tree
 * -> retainedNodes -> canonical -> provenance -> buildActivity.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildCanonicalSession } = require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom } = require("../app/main/claude/observation");

let buildActivity, buildSearchRows, buildCommandRows, describeResult;
let buildFileRows;
test.before(async () => {
  ({ buildActivity, buildSearchRows, buildCommandRows, describeResult } =
    await import("../app/renderer/activity.mjs"));
  ({ buildFileRows } = await import("../app/renderer/files.mjs"));
});

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const CHAT = { id: "ch_x", title: "Chat 6", sessionId: SESSION, cwd: CWD };
const NO_LIVE = { observations: [], turns: {}, liveEvents: [] };
const FOO = path.join(CWD, "src", "foo.js");
const BAR = path.join(CWD, "src", "bar.js");

const line = (o) => JSON.stringify(o) + "\n";
const rec = (uuid, parentUuid, type, extra = {}) =>
  ({ uuid, parentUuid, type, timestamp: "2026-01-01T00:00:00Z",
     cwd: CWD, sessionId: SESSION, ...extra });
const userText = (u, p, text) =>
  rec(u, p, "user", { message: { content: [{ type: "text", text }] } });
const call = (u, p, msgId, toolId, name, input) =>
  rec(u, p, "assistant", { message: { id: msgId, content: [{ type: "tool_use", id: toolId, name, input }] } });
const result = (u, p, toolId, structured, isError = false) =>
  rec(u, p, "user", {
    message: { content: [{ type: "tool_result", tool_use_id: toolId, is_error: isError }] },
    toolUseResult: structured });

function store(label, records){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-act-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), records.map(line).join(""));
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  const view = (observed = NO_LIVE, chat = CHAT, sid = SESSION) => {
    const s = buildCanonicalSession({ chat,
      view: reader.readSession({ sessionId: sid, cwd: "C--fixture-project",
                                 fallbackTitle: chat.title }),
      observed, status: {} });
    return { session: s, ...buildActivity(s), files: buildFileRows(s.files) };
  };
  return { root, dir, reader, view };
}

const liveTool = (toolId, name, input, over = {}) => ({
  toolCallId: toolId, toolName: name, input, uuid: over.uuid ?? null,
  calledAt: "2026-01-01T00:00:00Z", pending: over.pending ?? true,
  isError: over.isError ?? false, result: undefined, structured: over.structured ?? null,
  file: null, resultUuid: over.resultUuid ?? null, ...over
});
const observe = (uuid, toolId, name) => observationFrom(
  { type: "assistant", uuid, session_id: SESSION,
    message: { id: "m1", content: [{ type: "tool_use", id: toolId, name, input: {} }] } },
  { turnId: "t1" });

/* ------------------------------------------------------- search rendering */

test("Grep renders with its kind, pattern and scope", () => {
  const v = store("grep", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "authenticate", path: path.join(CWD, "src"), output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", numFiles: 2, filenames: [],
                               content: "12: authenticate()", numLines: 40 })
  ]).view();
  assert.equal(v.searches.length, 1);
  const s = v.searches[0];
  assert.equal(s.kindLabel, "Grep");
  assert.equal(s.pattern, "authenticate");
  assert.ok(s.scopeShort, "the searched scope is shown");
  assert.equal(s.statusLabel, "confirmed");
});

test("a content-mode Grep reports matching LINES, never '0 matches'", () => {
  /* 44 of 48 real Greps look like this: no filename list, a line count. */
  const v = store("grep-lines", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "x", path: CWD, output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", numFiles: 0, filenames: [], numLines: 40 })
  ]).view();
  const s = v.searches[0];
  assert.deepEqual(s.result, ["40 matching lines"]);
  assert.equal(s.result.join(" ").includes("0 file"), false,
               "must not claim it found no files — it never listed files at all");
  assert.deepEqual(s.matchedPaths, []);
});

test("Glob renders with its pattern and file count", () => {
  const v = store("glob", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "src/**/*.ts" }),
    result(U(3), U(2), "t1", { filenames: [FOO, BAR], numFiles: 2, totalMatches: 2 })
  ]).view();
  const s = v.searches[0];
  assert.equal(s.kindLabel, "Glob");
  assert.equal(s.pattern, "src/**/*.ts");
  assert.deepEqual(s.result, ["2 files"]);
  assert.equal(s.matchedPaths.length, 2);
});

test("matched paths stay attached to the search and keep both forms", () => {
  const v = store("matched", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "src/*.js" }),
    result(U(3), U(2), "t1", { filenames: ["src/foo.js"], numFiles: 1 })
  ]).view();
  const m = v.searches[0].matchedPaths[0];
  assert.equal(m.reportedPath, "src/foo.js", "what Claude actually said");
  assert.equal(m.path, FOO, "resolved against the session cwd");
  assert.ok(m.shortPath);
  /* and it is emphatically not a file operation */
  assert.equal(v.files.rows.length, 0);
});

test("a truncated result says so and never claims completeness", () => {
  const many = Array.from({ length: 100 }, (_, i) => path.join(CWD, "f" + i + ".js"));
  const v = store("trunc", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*" }),
    result(U(3), U(2), "t1", { filenames: many, numFiles: 100, totalMatches: 4210,
                               truncated: true, countIsComplete: false })
  ]).view();
  const s = v.searches[0];
  assert.equal(s.truncated, true);
  assert.ok(s.result.includes("result truncated"));
  assert.ok(s.result.includes("100 files"));
  assert.ok(s.result.includes("of 4210"), "the real total is shown beside what came back");
});

test("a failed search stays visible as a failed search", () => {
  const v = store("failsearch", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*" }),
    result(U(3), U(2), "t1", "Error: EUNKNOWN: unknown error, uv_spawn", true)
  ]).view();
  assert.equal(v.searches.length, 1, "not hidden");
  assert.equal(v.searches[0].statusLabel, "failed");
  assert.equal(v.searches[0].statusKind, "bad");
  assert.equal(v.files.rows.length, 0, "and not turned into a file operation");
});

test("a live search appears, then becomes committed without duplicating", () => {
  const records = [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "x", path: CWD, output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", filenames: [], numLines: 3 })
  ];
  const st = store("livesearch", records);

  const live = st.view({
    observations: [observe(U(2), "t1", "Grep")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Grep", { pattern: "x", path: CWD }, { uuid: U(2) })]
  });
  const committed = st.view({
    observations: [observe(U(2), "t1", "Grep")],
    turns: { t1: { status: "closed", reason: "completed" } },
    liveEvents: [liveTool("t1", "Grep", { pattern: "x", path: CWD },
                          { uuid: U(2), pending: false, resultUuid: U(3) })]
  });

  assert.equal(live.searches.length, 1);
  assert.equal(committed.searches.length, 1, "one search, not one per source");
  assert.equal(committed.searches[0].key, live.searches[0].key, "same identity");
  assert.equal(committed.searches[0].statusLabel, "confirmed");
});

test("searches stay isolated between sessions", () => {
  const st = store("searchiso", [
    userText(U(1), null, "A"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "a/**" }),
    result(U(3), U(2), "t1", { filenames: [FOO], numFiles: 1 })
  ]);
  fs.writeFileSync(path.join(st.dir, OTHER + ".jsonl"),
    line({ ...userText(U(1), null, "B"), sessionId: OTHER }) +
    line({ ...call(U(2), U(1), "mB", "tB", "Glob", { pattern: "b/**" }), sessionId: OTHER }) +
    line({ ...result(U(3), U(2), "tB", { filenames: [BAR], numFiles: 1 }), sessionId: OTHER }));

  const a = st.view(NO_LIVE, CHAT, SESSION);
  const b = st.view(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER);
  assert.deepEqual(a.searches.map(s => s.pattern), ["a/**"]);
  assert.deepEqual(b.searches.map(s => s.pattern), ["b/**"]);
});

/* ------------------------------------------------------ command rendering */

test("Bash renders with its command and status", () => {
  const v = store("bash", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "npm test" }),
    result(U(3), U(2), "t1", { stdout: "ok", stderr: "", interrupted: false, isImage: false })
  ]).view();
  assert.equal(v.commands.length, 1);
  const c = v.commands[0];
  assert.equal(c.tool, "Bash");
  assert.equal(c.command, "npm test");
  assert.equal(c.preview, "npm test");
  assert.equal(c.long, false);
  assert.equal(c.statusLabel, "confirmed");
  assert.equal(c.ok, true);
});

test("PowerShell renders as its own tool", () => {
  const v = store("pwsh", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "PowerShell", { command: "Get-ChildItem" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false })
  ]).view();
  assert.equal(v.commands[0].tool, "PowerShell");
  assert.equal(v.commands[0].statusLabel, "confirmed");
});

test("a failed command says failed", () => {
  const v = store("cmdfail", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "npm test" }),
    result(U(3), U(2), "t1", "exit 1", true)
  ]).view();
  assert.equal(v.commands[0].statusLabel, "failed");
  assert.equal(v.commands[0].statusKind, "bad");
  assert.equal(v.commands[0].ok, false);
});

test("a very long command is previewed but never truncated in the data", () => {
  /* Real commands reach 18,558 characters. */
  const long = "echo " + "x".repeat(18_000) + "\nsecond line";
  const rows = buildCommandRows([
    { toolUseId: "t1", toolName: "Bash", command: long, status: "APPLIED",
      state: "CONFIRMED", ok: true, at: null }
  ]);
  const c = rows[0];
  assert.equal(c.long, true);
  assert.ok(c.preview.length < 200, "the preview is bounded: " + c.preview.length);
  assert.ok(c.preview.endsWith("…"));
  assert.equal(c.command, long, "the FULL command is preserved");
  assert.equal(c.chars, long.length);
  assert.equal(c.lines, 2);
  /* the preview collapses newlines so a script stays one readable line */
  assert.equal(c.preview.includes("\n"), false);
});

test("commands stay isolated between sessions", () => {
  const st = store("cmdiso", [
    userText(U(1), null, "A"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "echo A" }),
    result(U(3), U(2), "t1", { stdout: "A", stderr: "", interrupted: false })
  ]);
  fs.writeFileSync(path.join(st.dir, OTHER + ".jsonl"),
    line({ ...userText(U(1), null, "B"), sessionId: OTHER }) +
    line({ ...call(U(2), U(1), "mB", "tB", "Bash", { command: "echo B" }), sessionId: OTHER }) +
    line({ ...result(U(3), U(2), "tB", { stdout: "B", stderr: "", interrupted: false }),
           sessionId: OTHER }));

  const a = st.view(NO_LIVE, CHAT, SESSION);
  const b = st.view(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER);
  assert.deepEqual(a.commands.map(c => c.command), ["echo A"]);
  assert.deepEqual(b.commands.map(c => c.command), ["echo B"]);
});

/* ------------------------------------------------------------ boundaries */

test("Grep creates no file provenance", () => {
  const v = store("b-grep", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "x", path: FOO, output_mode: "files_with_matches" }),
    result(U(3), U(2), "t1", { mode: "files_with_matches", filenames: [FOO, BAR], numFiles: 2 })
  ]).view();
  assert.equal(v.searches.length, 1);
  assert.equal(v.files.rows.length, 0, "searching a file is not operating on it");
  assert.equal(v.session.files.operations.length, 0);
});

test("Glob creates no file provenance", () => {
  const v = store("b-glob", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*" }),
    result(U(3), U(2), "t1", { filenames: [FOO, BAR], numFiles: 2 })
  ]).view();
  assert.equal(v.searches.length, 1);
  assert.equal(v.files.rows.length, 0);
});

test("Bash and PowerShell create no file provenance", () => {
  const v = store("b-cmd", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash",
         { command: "rm " + FOO + " && cat " + BAR + " && grep TODO src/" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false }),
    call(U(4), U(3), "m2", "t2", "PowerShell", { command: "Remove-Item " + BAR }),
    result(U(5), U(4), "t2", { stdout: "", stderr: "", interrupted: false })
  ]).view();
  assert.equal(v.commands.length, 2);
  assert.equal(v.files.rows.length, 0, "no file inferred from any command string");
  /* and a command containing the word grep is not a search */
  assert.equal(v.searches.length, 0);
});

test("a file that is searched AND edited appears in both, meaning different things", () => {
  const v = store("both", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*.js" }),
    result(U(3), U(2), "t1", { filenames: [FOO, BAR], numFiles: 2 }),
    call(U(4), U(3), "m2", "t2", "Edit", { file_path: FOO }),
    result(U(5), U(4), "t2", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] })
  ]).view();

  assert.equal(v.searches[0].matchedPaths.length, 2, "the search found two paths");
  assert.equal(v.files.rows.length, 1, "only one file was operated on");
  assert.deepEqual(v.files.rows[0].operations.map(o => o.label), ["modified"]);
  /* BAR was matched but never operated on — it must not be a file row */
  assert.equal(v.files.rows.some(r => r.path === BAR), false);
});

/* ---------------------------------------------------------------- shape */

test("an empty session yields no searches and no commands", () => {
  const v = store("empty", [userText(U(1), null, "just talking")]).view();
  assert.deepEqual(v.searches, []);
  assert.deepEqual(v.commands, []);
  assert.equal(v.counts.searches, 0);
  assert.equal(v.counts.commands, 0);
});

test("the transforms tolerate absent input", () => {
  assert.deepEqual(buildSearchRows(null), []);
  assert.deepEqual(buildSearchRows(undefined), []);
  assert.deepEqual(buildCommandRows(null), []);
  assert.deepEqual(buildActivity(null).searches, []);
  assert.deepEqual(buildActivity({}).commands, []);
});

test("counts summarise both categories", () => {
  const v = store("counts", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "a", output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", filenames: [], numLines: 1 }),
    call(U(4), U(3), "m2", "t2", "Glob", { pattern: "b" }),
    result(U(5), U(4), "t2", "boom", true),
    call(U(6), U(5), "m3", "t3", "Bash", { command: "ls" }),
    result(U(7), U(6), "t3", { stdout: "", stderr: "", interrupted: false })
  ]).view();
  assert.equal(v.counts.searches, 2);
  assert.equal(v.counts.grep, 1);
  assert.equal(v.counts.glob, 1);
  assert.equal(v.counts.searchesFailed, 1);
  assert.equal(v.counts.commands, 1);
  assert.equal(v.counts.commandsFailed, 0);
});

test("the transforms touch no filesystem", () => {
  const realFs = require("node:fs");
  const guarded = ["existsSync", "statSync", "realpathSync", "readFileSync", "readdirSync"];
  const originals = {}; let hits = 0;
  for (const k of guarded){
    originals[k] = realFs[k];
    realFs[k] = function(...a){ hits++; return originals[k].apply(this, a); };
  }
  realFs.realpathSync.native = originals.realpathSync.native;
  try {
    buildActivity({
      searches: [{ toolUseId: "t1", kind: "GLOB", tool: "Glob", pattern: "*",
                   matchedPaths: [{ path: FOO, reportedPath: "src/foo.js" }],
                   returned: 1, total: 1, truncated: false, status: "APPLIED" }],
      commands: [{ toolUseId: "t2", toolName: "Bash", command: "ls",
                   status: "APPLIED", ok: true }]
    });
  } finally { for (const k of guarded) realFs[k] = originals[k]; }
  assert.equal(hits, 0, "buildActivity made " + hits + " filesystem calls");
});

test("the same session always produces the same activity", () => {
  const session = {
    searches: [{ toolUseId: "t1", kind: "GREP", tool: "Grep", pattern: "x",
                 mode: "content", matchedPaths: [], returned: 0, total: 0,
                 truncated: false, matchLines: 3, status: "APPLIED", at: null }],
    commands: [{ toolUseId: "t2", toolName: "Bash", command: "ls",
                 status: "APPLIED", ok: true, at: null }]
  };
  assert.deepEqual(buildActivity(session), buildActivity(session));
});

test("describeResult never mixes lines and files", () => {
  assert.deepEqual(describeResult({ kind: "GREP", mode: "content", matchLines: 5,
                                    returned: 0, truncated: false }), ["5 matching lines"]);
  assert.deepEqual(describeResult({ kind: "GREP", mode: "files_with_matches",
                                    returned: 3, total: 3, truncated: false }), ["3 files"]);
  assert.deepEqual(describeResult({ kind: "GLOB", returned: 1, total: 1,
                                    truncated: false }), ["1 file"]);
});
