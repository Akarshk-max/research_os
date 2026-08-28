"use strict";
/* Tool events and file provenance.
 *
 * The regression that matters most is the failed-tool trap: when a tool fails,
 * `toolUseResult` is a plain STRING, not an object. Reading `.type` off it
 * yields undefined, and an unguarded extractor then files a failed Write away
 * as a real file operation. That is provenance invented out of nothing, and it
 * is exactly what these tests exist to prevent.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { toolEventsFrom, fileRelations, fileInfoFor,
        canonicalPath, pathKey } = require("../app/main/claude/tools");

const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const FILE = path.join(CWD, "model.py");
const OUT = path.join(CWD, "results.csv");

let n = 0;
const rec = (over) => ({ sessionId: "s1", cwd: CWD,
                         timestamp: new Date(1700000000000 + (n++ * 1000)).toISOString(), ...over });

const call = (id, name, input) => rec({
  type: "assistant", uuid: "a" + id,
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] }
});

const answer = (id, { isError = false, result } = {}) => rec({
  type: "user", uuid: "u" + id,
  message: { role: "user", content: [
    { type: "tool_result", tool_use_id: id, content: "…", is_error: isError }] },
  toolUseResult: result
});

/* ------------------------------------------------------- tool events */
test("a tool event carries name, call id, input, result and status", () => {
  const events = toolEventsFrom([
    call("c1", "Read", { file_path: FILE }),
    answer("c1", { result: { type: "text", file: { filePath: FILE, numLines: 12 } } })
  ]);

  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.toolName, "Read");
  assert.equal(e.toolCallId, "c1");
  assert.deepEqual(e.input, { file_path: FILE });
  assert.equal(e.isError, false);
  assert.equal(e.structured.file.numLines, 12);
  assert.ok(e.calledAt && e.completedAt);
  assert.equal(e.sessionId, "s1");
});

test("an unfinished tool call is reported as pending, not dropped", () => {
  const events = toolEventsFrom([call("c9", "Bash", { command: "sleep 100" })]);
  assert.equal(events.length, 1);
  assert.equal(events[0].pending, true);
  assert.equal(events[0].toolName, "Bash");
});

test("an unknown future tool degrades to no file information", () => {
  const events = toolEventsFrom([
    call("c2", "SomeToolAddedNextYear", { whatever: 1 }),
    answer("c2", { result: { ok: true } })
  ]);
  assert.equal(events[0].toolName, "SomeToolAddedNextYear");
  assert.equal(events[0].file, null, "unknown tools must not invent a file relation");
});

/* --------------------------------------------------------- provenance */
test("Read is READ, Edit is MODIFY, NotebookEdit is MODIFY", () => {
  const events = toolEventsFrom([
    call("r", "Read", { file_path: FILE }),
    answer("r", { result: { type: "text", file: { filePath: FILE } } }),
    call("e", "Edit", { file_path: FILE, old_string: "a", new_string: "b" }),
    answer("e", { result: { filePath: FILE, structuredPatch: [] } }),
    call("n", "NotebookEdit", { notebook_path: path.join(CWD, "nb.ipynb") }),
    answer("n", { result: { notebook_path: path.join(CWD, "nb.ipynb") } })
  ]);
  assert.deepEqual(events.map(e => e.file.operation), ["READ", "MODIFY", "MODIFY"]);
});

test("Write is CREATE or MODIFY according to the result, never the command", () => {
  const created = toolEventsFrom([
    call("w1", "Write", { file_path: OUT, content: "a,b" }),
    answer("w1", { result: { type: "create", filePath: OUT, originalFile: null } })
  ]);
  assert.equal(created[0].file.operation, "CREATE");

  /* Identical call, different result — the tool alone cannot tell them apart. */
  const updated = toolEventsFrom([
    call("w2", "Write", { file_path: OUT, content: "a,b" }),
    answer("w2", { result: { type: "update", filePath: OUT, originalFile: "old" } })
  ]);
  assert.equal(updated[0].file.operation, "MODIFY");
});

test("Bash and PowerShell are EXECUTE, and claim no file", () => {
  const events = toolEventsFrom([
    call("b", "Bash", { command: "npm test" }),
    answer("b", { result: { stdout: "ok", stderr: "", interrupted: false } }),
    call("p", "PowerShell", { command: "Get-Location" }),
    answer("p", { result: { stdout: "C:\\proj", stderr: "", interrupted: false } })
  ]);
  assert.deepEqual(events.map(e => e.file.operation), ["EXECUTE", "EXECUTE"]);
  assert.equal(events[0].file.command, "npm test");
  assert.equal(events[0].file.path, null,
    "a command's filesystem effects are invisible here and must not be guessed");
});

/* ------------------------------------ THE REGRESSION: failed tools */
test("a FAILED tool whose result is a string creates no file provenance", () => {
  /* Exactly the shape observed live: is_error true, toolUseResult a string. */
  const events = toolEventsFrom([
    call("bad", "Write", { file_path: OUT, content: "x" }),
    answer("bad", { isError: true, result: "Error: permission denied" })
  ]);

  const e = events[0];
  assert.equal(e.isError, true);
  assert.equal(e.structured, null, "a string result is never structured");
  assert.equal(e.file.operation, null, "a failed Write did not create or modify anything");
  assert.match(e.file.reason, /error/i);

  const rel = fileRelations(events);
  assert.deepEqual(rel.created, []);
  assert.deepEqual(rel.modified, []);
  assert.deepEqual(rel.read, []);
});

test("a failed COMMAND still counts as executed, unlike a failed file write", () => {
  /* The distinction real sessions forced: a command that exits non-zero DID
     run, and hiding it would misreport what happened. A Write that failed
     changed nothing, so it must claim nothing. */
  const events = toolEventsFrom([
    call("b", "Bash", { command: "npm test" }),
    answer("b", { isError: true, result: { stdout: "", stderr: "1 failing", interrupted: false } }),
    call("w", "Write", { file_path: OUT, content: "x" }),
    answer("w", { isError: true, result: "Error: permission denied" })
  ]);

  assert.equal(events[0].file.operation, "EXECUTE", "the command ran, even though it failed");
  assert.equal(events[0].file.ok, false, "and it is flagged as failed");
  assert.equal(events[1].file.operation, null, "the write changed nothing");

  const rel = fileRelations(events);
  assert.equal(rel.executed.length, 1);
  assert.equal(rel.executed[0].ok, false);
  assert.equal(rel.created.length, 0);
  assert.equal(rel.modified.length, 0);
});

test("a failed Read and a failed Edit are equally inert", () => {
  const events = toolEventsFrom([
    call("r", "Read", { file_path: FILE }),
    answer("r", { isError: true, result: "File does not exist." }),
    call("e", "Edit", { file_path: FILE, old_string: "a", new_string: "b" }),
    answer("e", { isError: true, result: "String not found in file." })
  ]);
  assert.deepEqual(events.map(e => e.file.operation), [null, null]);
  const rel = fileRelations(events);
  assert.equal(rel.files.length, 0);
});

test("a Write that succeeded but returned no structure is not guessed at", () => {
  /* is_error false, yet the payload is a bare string: create and update cannot
     be told apart, so nothing is claimed. */
  const events = toolEventsFrom([
    call("w", "Write", { file_path: OUT, content: "x" }),
    answer("w", { isError: false, result: "Wrote 3 lines" })
  ]);
  assert.equal(events[0].file.operation, null);
  assert.match(events[0].file.reason, /create and update/i);
  assert.deepEqual(fileRelations(events).created, []);
});

/* ------------------------------------------------------- relations */
test("file relations collapse per file and keep every operation", () => {
  const events = toolEventsFrom([
    call("r", "Read", { file_path: FILE }),
    answer("r", { result: { type: "text", file: { filePath: FILE } } }),
    call("e", "Edit", { file_path: FILE, old_string: "a", new_string: "b" }),
    answer("e", { result: { filePath: FILE, structuredPatch: [] } }),
    call("w", "Write", { file_path: OUT, content: "x" }),
    answer("w", { result: { type: "create", filePath: OUT, originalFile: null } }),
    call("b", "Bash", { command: "pytest tests/" }),
    answer("b", { result: { stdout: "", stderr: "", interrupted: false } })
  ]);
  const rel = fileRelations(events);

  assert.equal(rel.files.length, 2, "one entry per file, not per operation");
  const model = rel.files.find(f => f.path.endsWith("model.py"));
  assert.deepEqual(model.operations.sort(), ["MODIFY", "READ"],
                   "read then modified is one file with two operations");

  assert.equal(rel.read.length, 1);
  assert.equal(rel.modified.length, 1);
  assert.equal(rel.created.length, 1);
  assert.equal(rel.executed.length, 1);
  assert.equal(rel.executed[0].command, "pytest tests/");
});

/* ------------------------------------------------------------ paths */
test("paths are canonicalised before being compared", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ros-path-"));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "x");
  try {
    /* An un-normalised spelling of the same file must resolve to one key. */
    const messy = path.join(dir, ".", "sub", "..", "a.txt");
    assert.equal(pathKey(messy), pathKey(file), "the same file must have one key");

    if (process.platform === "win32")
      assert.equal(pathKey(file.toUpperCase()), pathKey(file),
                   "Windows paths are case-insensitive");

    /* A file that no longer exists still yields a stable, resolved key. */
    const gone = path.join(dir, "deleted.txt");
    assert.ok(pathKey(gone));
    assert.equal(pathKey(gone), pathKey(path.join(dir, ".", "deleted.txt")));

    assert.equal(canonicalPath(null), null);
    assert.equal(pathKey(undefined), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("two spellings of one path do not become two files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ros-path2-"));
  const file = path.join(dir, "m.py");
  fs.writeFileSync(file, "x");
  try {
    const events = toolEventsFrom([
      call("r", "Read", { file_path: file }),
      answer("r", { result: { type: "text", file: { filePath: file } } }),
      call("e", "Edit", { file_path: path.join(dir, ".", "m.py"), old_string: "a", new_string: "b" }),
      answer("e", { result: { filePath: file, structuredPatch: [] } })
    ]);
    const rel = fileRelations(events);
    assert.equal(rel.files.length, 1, "one physical file, one entry");
    assert.deepEqual(rel.files[0].operations.sort(), ["MODIFY", "READ"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("fileInfoFor refuses to classify without the evidence", () => {
  assert.equal(fileInfoFor(null, {}, null, false), null);
  assert.equal(fileInfoFor("Read", {}, null, false), null, "no path means no relation");
  assert.equal(fileInfoFor("Bash", {}, null, false), null, "no command means no relation");
});
