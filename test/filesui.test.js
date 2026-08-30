"use strict";
/* The Files view: canonical provenance rendered honestly.
 *
 * The failure this guards against is a UI that flattens four different facts
 * into "changed":
 *
 *   APPLIED       ran, succeeded, and Claude recorded it
 *   FAILED        the tool errored — nothing changed
 *   IN_FLIGHT     observed live, turn still open
 *   NOT_RECORDED  it really ran; Claude's history has no record
 *
 * Fixtures run the REAL pipeline — reader -> tree -> retainedNodes ->
 * canonical -> provenance -> buildFileRows — so these assert the whole chain.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildCanonicalSession } = require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom } = require("../app/main/claude/observation");

let buildFileRows, statusFor, operationLabel;
test.before(async () => {
  ({ buildFileRows, statusFor, operationLabel } =
    await import("../app/renderer/files.mjs"));
});

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const CHAT = { id: "ch_f", title: "Chat 5", sessionId: SESSION, cwd: CWD };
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-filesui-" + label + "-"));
  const dir = path.join(root, "projects", "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SESSION + ".jsonl"), records.map(line).join(""));
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: root } });
  const rows = (observed = NO_LIVE, chat = CHAT, sid = SESSION) => {
    const s = buildCanonicalSession({ chat,
      view: reader.readSession({ sessionId: sid, cwd: "C--fixture-project",
                                 fallbackTitle: chat.title }),
      observed, status: {} });
    return { session: s, ...buildFileRows(s.files) };
  };
  return { root, dir, reader, rows };
}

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

const rowFor = (r, p) => r.rows.find(x => x.path === p);

/* ------------------------------------------------------------------ tests */

test("A — a READ renders as read/confirmed", () => {
  const r = store("read", [
    userText(U(1), null, "read it"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } })
  ]).rows();
  assert.equal(r.rows.length, 1);
  const row = rowFor(r, FOO);
  assert.equal(row.operations.length, 1);
  assert.equal(row.operations[0].label, "read");
  assert.equal(row.operations[0].statusLabel, "confirmed");
  assert.equal(row.operations[0].statusKind, "ok");
  assert.equal(row.unsettled, false);
  assert.deepEqual(row.summary, ["read"]);
});

test("B — a MODIFY renders as modified/confirmed", () => {
  const r = store("modify", [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" }),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a", "+b"] }] })
  ]).rows();
  const row = rowFor(r, FOO);
  assert.equal(row.operations[0].label, "modified");
  assert.equal(row.operations[0].statusLabel, "confirmed");
  assert.equal(row.operations[0].tool, "Edit");
});

test("C — a CREATE renders as created/confirmed", () => {
  const r = store("create", [
    userText(U(1), null, "make it"),
    call(U(2), U(1), "m1", "t1", "Write", { file_path: FOO, content: "x" }),
    result(U(3), U(2), "t1", { type: "create", filePath: FOO, content: "x" })
  ]).rows();
  const row = rowFor(r, FOO);
  assert.equal(row.operations[0].label, "created");
  assert.equal(row.operations[0].statusLabel, "confirmed");
});

test("D — one file with several operations is ONE row, in order", () => {
  const r = store("multi", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } }),
    call(U(4), U(3), "m2", "t2", "Edit", { file_path: FOO }),
    result(U(5), U(4), "t2", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] }),
    call(U(6), U(5), "m3", "t3", "Edit", { file_path: FOO }),
    result(U(7), U(6), "t3", { filePath: FOO, structuredPatch: [{ lines: ["-b"] }] })
  ]).rows();

  assert.equal(r.rows.length, 1, "one file identity, not three");
  const row = rowFor(r, FOO);
  assert.equal(row.operations.length, 3, "all three operations kept");
  assert.deepEqual(row.operations.map(o => o.label), ["read", "modified", "modified"]);
  /* the earlier read is not hidden because a later edit succeeded */
  assert.deepEqual(row.summary, ["read", "modified"]);
  assert.equal(new Set(row.operations.map(o => o.key)).size, 3, "distinct identities");
});

test("E — a failed operation says failed, and is not counted as work done", () => {
  const r = store("failed", [
    userText(U(1), null, "edit it"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO, old_string: "a", new_string: "b" }),
    result(U(3), U(2), "t1", "String to replace not found in file.", true)
  ]).rows();
  const row = rowFor(r, FOO);
  assert.equal(row.operations[0].statusLabel, "failed");
  assert.equal(row.operations[0].statusKind, "bad");
  assert.equal(row.unsettled, true, "the file must not read as modified");
  assert.deepEqual(row.summary, []);
  assert.equal(r.session.files.modified.length, 0);
});

test("F — a live operation says in progress", () => {
  const r = store("inflight", [userText(U(1), null, "edit")]).rows({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO }, { uuid: U(2) })]
  });
  const row = rowFor(r, FOO);
  assert.ok(row, "the file appears while the edit is running");
  assert.equal(row.operations[0].statusLabel, "in progress");
  assert.equal(row.operations[0].statusKind, "pending");
  assert.equal(row.unsettled, true);
  assert.equal(r.session.files.modified.length, 0, "not yet claimed as modified");
});

test("G — NOT_RECORDED is neither success nor failure", () => {
  const r = store("noncommitted", [userText(U(1), null, "edit")]).rows({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "closed", reason: "interrupted" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO }, { uuid: U(2), pending: false })]
  });
  const op = rowFor(r, FOO).operations[0];
  assert.equal(op.status, "NOT_RECORDED");
  assert.equal(op.statusLabel, "not in Claude's history");
  assert.notEqual(op.statusLabel, "failed", "it is NOT a failure — the work happened");
  assert.notEqual(op.statusLabel, "confirmed", "and it is NOT confirmed either");
  assert.match(op.statusTitle, /never reached the session log/);
  assert.equal(rowFor(r, FOO).unsettled, true);
});

test("H — live then committed updates the same row, no duplicate", () => {
  const records = [
    userText(U(1), null, "edit"),
    call(U(2), U(1), "m1", "t1", "Edit", { file_path: FOO }),
    result(U(3), U(2), "t1", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] })
  ];
  const st = store("transition", records);

  const live = st.rows({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO }, { uuid: U(2) })]
  });
  /* the live snapshot is taken against the same log, so the committed record
     already exists — what matters is that it never becomes two rows */
  const committed = st.rows({
    observations: [observe(U(2), "t1", "Edit")],
    turns: { t1: { status: "closed", reason: "completed" } },
    liveEvents: [liveTool("t1", "Edit", { file_path: FOO },
                          { uuid: U(2), pending: false, resultUuid: U(3) })]
  });

  assert.equal(live.rows.length, 1);
  assert.equal(committed.rows.length, 1, "one row, not one per source");
  assert.equal(rowFor(committed, FOO).operations.length, 1, "one operation");
  assert.equal(rowFor(committed, FOO).operations[0].statusLabel, "confirmed");
  assert.equal(rowFor(committed, FOO).operations[0].key,
               rowFor(live, FOO).operations[0].key, "same operation identity");
});

test("I — Grep and Glob matches never appear in the Files view", () => {
  const r = store("search", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "TODO", path: CWD, output_mode: "files_with_matches" }),
    result(U(3), U(2), "t1", { mode: "files_with_matches", numFiles: 2,
                               filenames: [FOO, BAR] }),
    call(U(4), U(3), "m2", "t2", "Glob", { pattern: "**/*.js" }),
    result(U(5), U(4), "t2", { filenames: [FOO], numFiles: 1 })
  ]).rows();

  assert.equal(r.rows.length, 0, "a searched path is not an operated file");
  assert.equal(rowFor(r, FOO), undefined);
  assert.equal(rowFor(r, BAR), undefined);
  /* the searches themselves are still in the canonical session */
  assert.equal(r.session.searches.length, 2);
});

test("a file that is BOTH searched and operated on appears once, for the operation", () => {
  const r = store("search-and-edit", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*.js" }),
    result(U(3), U(2), "t1", { filenames: [FOO, BAR], numFiles: 2 }),
    call(U(4), U(3), "m2", "t2", "Edit", { file_path: FOO }),
    result(U(5), U(4), "t2", { filePath: FOO, structuredPatch: [{ lines: ["-a"] }] })
  ]).rows();

  assert.equal(r.rows.length, 1, "only the edited file");
  assert.equal(rowFor(r, FOO).operations.length, 1, "the Glob match added nothing");
  assert.deepEqual(rowFor(r, FOO).operations.map(o => o.label), ["modified"]);
  assert.equal(rowFor(r, BAR), undefined, "matched but never operated on");
});

test("J — Bash and PowerShell never create file entries", () => {
  const r = store("commands", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash",
         { command: "rm " + FOO + " && cat " + BAR + " && npm run build" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false, isImage: false }),
    call(U(4), U(3), "m2", "t2", "PowerShell", { command: "Remove-Item " + BAR }),
    result(U(5), U(4), "t2", { stdout: "", stderr: "", interrupted: false })
  ]).rows();

  assert.equal(r.rows.length, 0, "no file inferred from any command string");
  assert.equal(r.session.files.executed.length, 2, "the commands themselves are recorded");
});

test("K — two sessions touching the same path stay isolated", () => {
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

  const a = st.rows(NO_LIVE, CHAT, SESSION);
  const b = st.rows(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER);

  assert.deepEqual(rowFor(a, FOO).operations.map(o => o.label), ["modified"]);
  assert.deepEqual(rowFor(b, FOO).operations.map(o => o.label), ["read"]);
  assert.equal(a.rows.length, 1);
  assert.equal(b.rows.length, 1);
});

test("L — an empty session yields no rows and no counts", () => {
  const r = store("empty", [userText(U(1), null, "just talking")]).rows();
  assert.deepEqual(r.rows, []);
  assert.equal(r.session.files.executed.length, 0);
  /* the transform tolerates absent provenance entirely */
  assert.deepEqual(buildFileRows(null).rows, []);
  assert.deepEqual(buildFileRows(undefined).rows, []);
  assert.deepEqual(buildFileRows({}).rows, []);
});

test("identical consecutive operations collapse, but a failure always breaks the run", () => {
  /* A real corpus file carries 21 operations — five reads, six edits, three
     reads, five edits. Listing 21 near-identical lines is faithful but
     unreadable; merging ADJACENT identical ones keeps order and truth. */
  const op = (id, tool, operation, status) =>
    ({ toolUseId: id, tool, operation, status, state: "CONFIRMED", at: null });
  const { rows } = buildFileRows({
    files: [{ key: "k", path: FOO, reportedPath: FOO, operations: [
      op("a", "Read", "READ", "APPLIED"),
      op("b", "Read", "READ", "APPLIED"),
      op("c", "Read", "READ", "APPLIED"),
      op("d", "Edit", "MODIFY", "APPLIED"),
      op("e", "Edit", "MODIFY", "FAILED"),
      op("f", "Edit", "MODIFY", "APPLIED")
    ] }], counts: {} });

  const runs = rows[0].runs;
  assert.deepEqual(runs.map(r => r.label + " x" + r.count + " " + r.statusLabel),
    ["read x3 confirmed", "modified x1 confirmed",
     "modified x1 failed", "modified x1 confirmed"]);
  assert.equal(runs.length, 4, "the failure split the run of edits");
  /* nothing is lost: every individual operation is still there */
  assert.equal(rows[0].operations.length, 6);
  assert.deepEqual(runs[0].keys, ["a", "b", "c"]);
});

test("a Write whose result was unreadable names the tool rather than guessing", () => {
  const { rows } = buildFileRows({
    files: [{ key: "k", path: FOO, reportedPath: FOO,
              operations: [{ toolUseId: "t1", tool: "Write", operation: null,
                             status: "IN_FLIGHT", state: "UNRESOLVED", at: null }] }],
    counts: {}
  });
  assert.equal(rows[0].operations[0].label, "write",
               "no create-vs-modify guess is made");
  assert.equal(rows[0].operations[0].statusLabel, "in progress");
  assert.equal(rows[0].unsettled, true);
});

test("presentation labels never collapse the four statuses", () => {
  const labels = ["APPLIED", "FAILED", "IN_FLIGHT", "NOT_RECORDED"].map(s => statusFor(s).label);
  assert.equal(new Set(labels).size, 4, "each status reads differently");
  assert.deepEqual(labels,
    ["confirmed", "failed", "in progress", "not in Claude's history"]);
  assert.equal(operationLabel("READ", "Read"), "read");
  assert.equal(operationLabel("MODIFY", "Edit"), "modified");
  assert.equal(operationLabel("CREATE", "Write"), "created");
});

test("rows carry no raw identifiers for display", () => {
  const r = store("identifiers", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 1 } })
  ]).rows();
  const row = rowFor(r, FOO);
  /* the tool call id is the React key, deliberately — but no uuid is exposed
     as something to render */
  assert.equal(row.operations[0].key, "t1");
  assert.equal("callUuid" in row.operations[0], false);
  assert.equal("resultUuid" in row.operations[0], false);
});

test("the transform touches no filesystem", () => {
  const realFs = require("node:fs");
  const guarded = ["existsSync", "statSync", "realpathSync", "readFileSync", "readdirSync"];
  const originals = {}; let hits = 0;
  for (const k of guarded){
    originals[k] = realFs[k];
    realFs[k] = function(...a){ hits++; return originals[k].apply(this, a); };
  }
  realFs.realpathSync.native = originals.realpathSync.native;
  try {
    buildFileRows({ files: [{ key: "k", path: FOO, reportedPath: FOO,
      operations: [{ toolUseId: "t1", tool: "Read", operation: "READ",
                     status: "APPLIED", state: "CONFIRMED", at: null }] }], counts: {} });
  } finally { for (const k of guarded) realFs[k] = originals[k]; }
  assert.equal(hits, 0, "buildFileRows made " + hits + " filesystem calls");
});

test("the same provenance always produces the same rows", () => {
  const provenance = { files: [{ key: "k", path: FOO, reportedPath: FOO,
    operations: [{ toolUseId: "t1", tool: "Read", operation: "READ",
                   status: "APPLIED", state: "CONFIRMED", at: "2026-01-01T00:00:00Z" }] }],
    counts: { files: 1 } };
  assert.deepEqual(buildFileRows(provenance), buildFileRows(provenance));
});
