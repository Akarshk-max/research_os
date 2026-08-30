"use strict";
/* File provenance as a projection of the canonical tools.
 *
 * The bug this fixes: canonical.tools merged live and committed activity while
 * canonical.files was derived from committed events alone, so a running Edit
 * acted on a file that was missing from Files until it committed. One set of
 * facts, two answers.
 *
 * Fixtures run the REAL pipeline — reader -> tree -> retainedNodes ->
 * canonical -> provenance — so these assert the whole chain rather than a
 * hand-made shape.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { fileProvenance, groupKey, APPLIED, FAILED, IN_FLIGHT, NOT_RECORDED,
        DIRECT } = require("../app/main/claude/provenance");
const { buildCanonicalSession } = require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom } = require("../app/main/claude/observation");

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CHAT = { id: "ch_p", title: "Chat 9", sessionId: SESSION, cwd: "C:/fixture/project" };
const NO_LIVE = { observations: [], turns: {}, liveEvents: [] };
const FOO = "/proj/src/foo.js";
const BAR = "/proj/src/bar.js";

const line = (o) => JSON.stringify(o) + "\n";
const rec = (uuid, parentUuid, type, extra = {}) =>
  ({ uuid, parentUuid, type, timestamp: "2026-01-01T00:00:00Z",
     cwd: "C:/fixture/project", sessionId: SESSION, ...extra });
const userText = (u, p, text) =>
  rec(u, p, "user", { message: { content: [{ type: "text", text }] } });
const call = (u, p, msgId, toolId, name, input) =>
  rec(u, p, "assistant", { message: { id: msgId, content: [{ type: "tool_use", id: toolId, name, input }] } });
const result = (u, p, toolId, structured, isError = false) =>
  rec(u, p, "user", {
    message: { content: [{ type: "tool_result", tool_use_id: toolId, is_error: isError }] },
    toolUseResult: structured });

function store(label, records){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-prov-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), records.map(line).join(""));
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  const session = (observed = NO_LIVE, chat = CHAT, sid = SESSION) =>
    buildCanonicalSession({ chat,
      view: reader.readSession({ sessionId: sid, cwd: "C--fixture-project",
                                 fallbackTitle: chat.title }),
      observed, status: {} });
  return { root, dir, reader, session };
}

/* the live tool tail, exactly as manager.js builds it */
const liveTool = (toolId, name, input, over = {}) => ({
  toolCallId: toolId, toolName: name, input, uuid: over.uuid ?? null,
  calledAt: "2026-01-01T00:00:00Z", pending: over.pending ?? true,
  isError: over.isError ?? false, result: undefined, structured: null,
  file: over.file ?? null, resultUuid: over.resultUuid ?? null, ...over
});
const observe = (uuid, toolId, name) => observationFrom(
  { type: "assistant", uuid, session_id: SESSION,
    message: { id: "m1", content: [{ type: "tool_use", id: toolId, name, input: {} }] } },
  { turnId: "t1" });

const opsFor = (s, p) => {
  const f = s.files.files.find(x => x.key === groupKey(p));
  return f ? f.operations : [];
};

/* ------------------------------------------------------------------ tests */

test("A — Read produces a DIRECT READ operation", () => {
  const s = store("read", [
    userText(U(1), null, "read it"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } })
  ]).session();
  const ops = opsFor(s, FOO);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].operation, "READ");
  assert.equal(ops[0].evidence, DIRECT);
  assert.equal(ops[0].status, APPLIED);
  assert.equal(ops[0].toolUseId, "t1");
  assert.equal(s.files.read.length, 1);
});

test("B — a successful Edit is MODIFY + APPLIED", () => {
  const s = store("edit", [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" }),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a", "+b"] }] })
  ]).session();
  const ops = opsFor(s, FOO);
  assert.equal(ops[0].operation, "MODIFY");
  assert.equal(ops[0].status, APPLIED);
  assert.equal(s.files.modified.length, 1);
});

test("C — a failed Edit is FAILED and never counted as modified", () => {
  /* Measured: a failed tool's toolUseResult is a STRING, not an object. */
  const s = store("edit-fail", [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" }),
    result(U(3), U(2), "t1", "String to replace not found in file.", true)
  ]).session();
  const ops = opsFor(s, FOO);
  assert.equal(ops.length, 1, "the attempt is still recorded");
  assert.equal(ops[0].status, FAILED);
  assert.notEqual(ops[0].status, APPLIED);
  assert.equal(s.files.modified.length, 0, "a failed edit modified nothing");
});

test("D — Write with result type=create is CREATE", () => {
  const s = store("write-create", [
    userText(U(1), null, "make it"),
    call(U(2), U(1), "m1", "t1", "Write", { file_path: FOO, content: "x" }),
    result(U(3), U(2), "t1", { type: "create", filePath: FOO, content: "x" })
  ]).session();
  assert.equal(opsFor(s, FOO)[0].operation, "CREATE");
  assert.equal(s.files.created.length, 1);
  assert.equal(s.files.modified.length, 0);
});

test("E — Write with result type=update is MODIFY", () => {
  const s = store("write-update", [
    userText(U(1), null, "overwrite it"),
    call(U(2), U(1), "m1", "t1", "Write", { file_path: FOO, content: "x" }),
    result(U(3), U(2), "t1", { type: "update", filePath: FOO, content: "x" })
  ]).session();
  assert.equal(opsFor(s, FOO)[0].operation, "MODIFY");
  assert.equal(s.files.modified.length, 1);
  assert.equal(s.files.created.length, 0);
});

test("a Write whose result cannot be read yields no operation, not a guess", () => {
  const tools = [{ toolUseId: "t1", name: "Write", state: "UNRESOLVED", pending: true,
                   isError: false, filePath: FOO, file: null, source: "live" }];
  const p = fileProvenance(tools);
  assert.equal(p.files.length, 1, "the file is still surfaced");
  assert.equal(p.operations[0].operation, null, "create vs update is undetermined");
  assert.equal(p.operations[0].status, IN_FLIGHT);
  assert.equal(p.created.length, 0);
  assert.equal(p.modified.length, 0);
});

test("F — a live Edit reaches canonical.files before it commits", () => {
  /* The bug: this file used to be invisible until the operation committed. */
  const s = store("live-edit", [userText(U(1), null, "edit it")]).session({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO }, { uuid: U(2) })]
  });
  const ops = opsFor(s, FOO);
  assert.equal(ops.length, 1, "the file appears while the edit is running");
  assert.equal(ops[0].status, IN_FLIGHT);
  assert.equal(ops[0].state, "UNRESOLVED");
  assert.equal(ops[0].operation, "MODIFY");
  /* But it is NOT yet claimed as modified. */
  assert.equal(s.files.modified.length, 0);
  /* Tools and Files now agree that this file is involved. */
  assert.equal(s.tools.length, 1);
  assert.equal(s.tools[0].toolUseId, ops[0].toolUseId);
});

test("G — live then committed is ONE operation that transitions", () => {
  const records = [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" }),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a", "+b"] }] })
  ];
  const st = store("transition", records);

  /* the live tail still holds the same call after it committed */
  const s = st.session({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "closed", reason: "completed" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO },
                          { uuid: U(2), pending: false, resultUuid: U(3) })]
  });
  const ops = opsFor(s, FOO);
  assert.equal(ops.length, 1, "one operation, not one per source");
  assert.equal(ops[0].status, APPLIED);
  assert.equal(ops[0].state, "CONFIRMED");
  assert.equal(ops[0].source, "committed", "the log wins over the live tail");
  assert.equal(s.files.files.length, 1);
});

test("H — an open live operation is IN_FLIGHT / UNRESOLVED", () => {
  const s = store("inflight", [userText(U(1), null, "go")]).session({
    observations: [observe(U(2), "t1", "Read")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Read", { file_path: FOO }, { uuid: U(2) })]
  });
  const ops = opsFor(s, FOO);
  assert.equal(ops[0].status, IN_FLIGHT);
  assert.equal(ops[0].state, "UNRESOLVED");
  assert.equal(s.files.read.length, 0, "not yet a completed read");
});

test("I — an interrupted turn is NOT_RECORDED, never a claimed change", () => {
  /* Measured: an interrupted turn commits nothing, yet the tool really ran. */
  const s = store("noncommitted", [userText(U(1), null, "go")]).session({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "closed", reason: "interrupted" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO },
                          { uuid: U(2), pending: false })]
  });
  const ops = opsFor(s, FOO);
  assert.equal(ops[0].status, NOT_RECORDED);
  assert.equal(ops[0].state, "OBSERVED-NONCOMMITTED");
  assert.equal(s.files.modified.length, 0,
               "the edit happened, but Claude's history has no record of it");
});

test("J — parallel file tools all survive", () => {
  /* Measured shape: one message, two calls, the first result a SIBLING of the
     second call. 22.1% of real tool calls sit off the single active path. */
  const s = store("parallel", [
    userText(U(1), null, "do both"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    call(U(3), U(2), "m1", "t2", "Read", { file_path: BAR }),
    result(U(4), U(3), "t2", { type: "text", file: { filePath: BAR, numLines: 1 } }),
    result(U(5), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 2 } })
  ]).session();
  assert.equal(s.files.files.length, 2);
  assert.equal(s.files.read.length, 2);
  assert.equal(opsFor(s, FOO).length, 1);
  assert.equal(opsFor(s, BAR).length, 1);
});

test("K — a tool in BOTH the stream and the log makes one operation", () => {
  const records = [
    userText(U(1), null, "read it"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } })
  ];
  const s = store("dup", records).session({
    observations: [observe(U(2), "t1", "Read")],
    turns: { t1: { status: "closed" } },
    liveEvents: [liveTool("t1", "Read", { file_path: FOO },
                          { uuid: U(2), pending: false })]
  });
  assert.equal(s.files.operations.length, 1);
  assert.equal(s.files.files.length, 1);
  assert.equal(opsFor(s, FOO).length, 1);
});

test("L — many operations on one file aggregate under one entry", () => {
  const s = store("aggregate", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } }),
    call(U(4), U(3), "m2", "t2", "Edit", { file_path: FOO }),
    result(U(5), U(4), "t2", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] }),
    call(U(6), U(5), "m3", "t3", "Read", { file_path: FOO }),
    result(U(7), U(6), "t3", { type: "text", file: { filePath: FOO, numLines: 4 } })
  ]).session();
  assert.equal(s.files.files.length, 1, "one file identity");
  const ops = opsFor(s, FOO);
  assert.equal(ops.length, 3, "three distinct operations, not collapsed");
  assert.deepEqual(ops.map(o => o.operation), ["READ", "MODIFY", "READ"]);
  assert.equal(new Set(ops.map(o => o.toolUseId)).size, 3);
  /* it is both read and modified */
  assert.equal(s.files.read.length, 1);
  assert.equal(s.files.modified.length, 1);
});

test("M — Bash never becomes a file operation", () => {
  const s = store("bash", [
    userText(U(1), null, "run it"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "rm /proj/src/foo.js && cat /proj/src/bar.js" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false, isImage: false })
  ]).session();
  assert.equal(s.files.files.length, 0, "no file was inferred from the command");
  assert.equal(s.files.operations.length, 0);
  assert.equal(s.commands.length, 1, "the command itself is recorded");
  assert.equal(s.commands[0].ok, true);
  assert.equal(s.commands[0].status, APPLIED);
  /* the paths inside the command string must not appear anywhere as files */
  assert.equal(JSON.stringify(s.files.files), "[]");
});

test("N — PowerShell never becomes a file operation", () => {
  const s = store("pwsh", [
    userText(U(1), null, "run it"),
    call(U(2), U(1), "m1", "t1", "PowerShell", { command: "Remove-Item C:/proj/foo.js" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false })
  ]).session();
  assert.equal(s.files.files.length, 0);
  assert.equal(s.commands.length, 1);
  assert.equal(s.commands[0].toolName, "PowerShell");
});

test("a failed command is recorded as failed, still not a file operation", () => {
  const s = store("bash-fail", [
    userText(U(1), null, "run it"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "npm test" }),
    result(U(3), U(2), "t1", "exit 1", true)
  ]).session();
  assert.equal(s.commands.length, 1);
  assert.equal(s.commands[0].ok, false);
  assert.equal(s.commands[0].status, FAILED);
  assert.equal(s.files.files.length, 0);
});

test("O — Grep and Glob produce no file operations in this milestone", () => {
  /* Their results DO list filenames (311 across the corpus), but a discovered
     path is not a file operation. Classifying them as READ would overclaim, so
     they are deferred to the next provenance milestone. */
  const s = store("grep", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "foo", path: "/proj/src" }),
    result(U(3), U(2), "t1", { mode: "files_with_matches", numFiles: 2,
                               filenames: [FOO, BAR] }),
    call(U(4), U(3), "m2", "t2", "Glob", { pattern: "**/*.js" }),
    result(U(5), U(4), "t2", { filenames: [FOO], numFiles: 1 })
  ]).session();
  assert.equal(s.files.files.length, 0, "no file entries invented from search results");
  assert.equal(s.files.read.length, 0, "and certainly not classified as reads");
  assert.equal(s.files.modified.length, 0);
  /* The tools themselves are still present in the session. */
  assert.equal(s.tools.length, 2);
});

test("P — the same path in two sessions stays separate", () => {
  const st = store("isolation", [
    userText(U(1), null, "A"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO }),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] })
  ]);
  fs.writeFileSync(path.join(st.dir, OTHER + ".jsonl"),
    line({ ...userText(U(1), null, "B"), sessionId: OTHER }) +
    line({ ...call(U(2), U(1), "mB", "tB", "Read", { file_path: FOO }), sessionId: OTHER }) +
    line({ ...result(U(3), U(2), "tB", { type: "text", file: { filePath: FOO, numLines: 1 } }),
           sessionId: OTHER }));

  const a = st.session(NO_LIVE, CHAT, SESSION);
  const b = st.session(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER);

  assert.equal(a.files.files.length, 1);
  assert.equal(b.files.files.length, 1);
  assert.deepEqual(opsFor(a, FOO).map(o => o.tool), ["Edit"]);
  assert.deepEqual(opsFor(b, FOO).map(o => o.tool), ["Read"]);
  assert.equal(a.files.modified.length, 1);
  assert.equal(a.files.read.length, 0);
  assert.equal(b.files.read.length, 1);
  assert.equal(b.files.modified.length, 0);
});

test("Q — an abandoned branch's file work stays out of provenance", () => {
  /* Two competing continuations of one prompt; only one is live. */
  const s = store("branch", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "mA", "tA", "Edit", { file_path: FOO }),
    result(U(3), U(2), "tA", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] }),
    call(U(4), U(1), "mB", "tB", "Edit", { file_path: BAR }),
    result(U(5), U(4), "tB", { filePath: BAR, structuredPatch: [{ lines: ["-b"] }] }),
    { type: "last-prompt", sessionId: SESSION, leafUuid: U(5), lastPrompt: "go" }
  ]).session();
  const paths = s.files.files.map(f => f.key);
  assert.equal(paths.includes(groupKey(BAR)), true, "the live branch's file is present");
  assert.equal(paths.includes(groupKey(FOO)), false,
               "the abandoned branch's file is not claimed");
});

test("R — provenance touches no filesystem", () => {
  /* The projection is pure; realpath costs ~337x the string work and must not
     run on every canonical build. */
  const realFs = require("node:fs");
  const guarded = ["existsSync", "statSync", "realpathSync", "readFileSync"];
  const originals = {};
  let hits = 0;
  for (const k of guarded){
    originals[k] = realFs[k];
    realFs[k] = function(...a){ hits++; return originals[k].apply(this, a); };
  }
  realFs.realpathSync.native = originals.realpathSync.native;
  try {
    fileProvenance([
      { toolUseId: "t1", name: "Edit", state: "CONFIRMED", isError: false,
        filePath: FOO, file: null, source: "committed" },
      { toolUseId: "t2", name: "Bash", state: "CONFIRMED", isError: false,
        inputSummary: { command: "ls" }, file: null, source: "committed" }
    ]);
  } finally {
    for (const k of guarded) realFs[k] = originals[k];
  }
  assert.equal(hits, 0, "fileProvenance made " + hits + " filesystem calls");
});

test("S — the same tools always produce the same provenance", () => {
  const tools = [
    { toolUseId: "t1", name: "Read", state: "CONFIRMED", isError: false,
      filePath: FOO, file: null, source: "committed", at: "2026-01-01T00:00:01Z" },
    { toolUseId: "t2", name: "Edit", state: "CONFIRMED", isError: false,
      filePath: FOO, file: null, source: "committed", at: "2026-01-01T00:00:02Z" }
  ];
  const a = fileProvenance(tools);
  const b = fileProvenance(tools);
  assert.deepEqual(b, a);
  assert.equal(a.files.length, 1);
  assert.deepEqual(a.files[0].operations.map(o => o.tool), ["Read", "Edit"]);
});

test("NotebookEdit maps its notebook_path to a MODIFY", () => {
  const NB = "/proj/nb.ipynb";
  const s = store("notebook", [
    userText(U(1), null, "edit the notebook"),
    call(U(2), U(1), "m1", "t1", "NotebookEdit", { notebook_path: NB, new_source: "x" }),
    result(U(3), U(2), "t1", { notebook_path: NB, edit_mode: "replace", error: "" })
  ]).session();
  const ops = opsFor(s, NB);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].operation, "MODIFY");
  assert.equal(ops[0].status, APPLIED);
});

test("two spellings of one file group together when the reader resolved them", () => {
  /* Measured: a pure key splits 3 of 991 real files; the reader's canonical
     key rejoins them without any new filesystem access. */
  const shared = "C:\\real\\foo.js";
  const p = fileProvenance([
    { toolUseId: "t1", name: "Read", state: "CONFIRMED", isError: false,
      filePath: "C:\\SHORT~1\\foo.js", source: "committed",
      file: { path: "C:\\SHORT~1\\foo.js", canonicalPath: shared, key: shared.toLowerCase(),
              operation: "READ" } },
    { toolUseId: "t2", name: "Edit", state: "CONFIRMED", isError: false,
      filePath: "C:\\real\\foo.js", source: "committed",
      file: { path: "C:\\real\\foo.js", canonicalPath: shared, key: shared.toLowerCase(),
              operation: "MODIFY" } }
  ]);
  assert.equal(p.files.length, 1, "one file, two spellings");
  assert.equal(p.files[0].operations.length, 2);
});

test("summary sets are derived, never independently maintained", () => {
  const s = store("derived", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Write", { file_path: FOO, content: "x" }),
    result(U(3), U(2), "t1", { type: "create", filePath: FOO })
  ]).session();
  const applied = s.files.operations.filter(o => o.status === APPLIED);
  assert.equal(s.files.created.length,
               applied.filter(o => o.operation === "CREATE").length ? 1 : 0);
  assert.equal(s.files.counts.files, s.files.files.length);
  assert.equal(s.files.counts.operations, s.files.operations.length);
});

test("commands are a top-level category, not part of file provenance", () => {
  /* `files.executed` read as though a command were a kind of file
     provenance. It is not: the log records the command and its exit code,
     never which files it touched. */
  const s = store("naming", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash", { command: "npm test" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false })
  ]).session();

  assert.ok(Array.isArray(s.commands), "canonical.commands exists");
  assert.equal(s.commands.length, 1);
  assert.equal(s.commands[0].toolName, "Bash");
  assert.equal(s.files.executed, undefined, "canonical.files.executed is gone");
  /* files carries file provenance and nothing else */
  assert.deepEqual(Object.keys(s.files).sort(),
    ["counts", "created", "files", "modified", "operations", "read", "searchCounts"]);
});

test("the three categories are siblings", () => {
  const s = store("siblings", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 1 } }),
    call(U(4), U(3), "m2", "t2", "Glob", { pattern: "*" }),
    result(U(5), U(4), "t2", { filenames: [BAR], numFiles: 1 }),
    call(U(6), U(5), "m3", "t3", "PowerShell", { command: "Get-ChildItem" }),
    result(U(7), U(6), "t3", { stdout: "", stderr: "", interrupted: false })
  ]).session();

  assert.equal(s.files.files.length, 1, "one operated file");
  assert.equal(s.searches.length, 1, "one search");
  assert.equal(s.commands.length, 1, "one command");
  assert.equal(s.commands[0].toolName, "PowerShell");
  /* none of them leaked into another */
  assert.equal(s.files.operations.every(o => o.tool === "Read"), true);
});

test("an empty session yields empty provenance rather than throwing", () => {
  assert.deepEqual(fileProvenance([]).files, []);
  assert.deepEqual(fileProvenance().files, []);
  assert.deepEqual(fileProvenance([null, {}, { name: "Read" }]).files, []);
});
