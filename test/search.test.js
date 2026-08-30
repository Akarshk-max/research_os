"use strict";
/* Search provenance as a category of its own.
 *
 * The rule this file exists to hold:
 *
 *     a searched path  is not  an operated file
 *     a matched name   is not  a file Claude read
 *
 * Measured over 149 real sessions: 44 of 48 Greps ran in `content` mode and
 * returned no filename list at all, while a single Glob returned 100 names.
 * Folding those into canonical.files would add up to 138 paths to a session
 * that actually touched three.
 *
 * Fixtures run the REAL pipeline — reader -> tree -> retainedNodes ->
 * canonical -> provenance.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { searchProvenance, searchInfoFor, fileProvenance,
        APPLIED, FAILED, IN_FLIGHT, NOT_RECORDED } = require("../app/main/claude/provenance");
const { buildCanonicalSession } = require("../app/main/claude/canonical");
const { makeReader } = require("../app/main/claude/reader");
const { observationFrom } = require("../app/main/claude/observation");

/* ------------------------------------------------------------- fixtures */

const U = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const OTHER   = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const CWD = process.platform === "win32" ? "C:\\proj" : "/proj";
const CHAT = { id: "ch_s", title: "Chat 3", sessionId: SESSION, cwd: CWD };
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-search-" + label + "-"));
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

/* ------------------------------------------------------------------ tests */

test("A — Grep content mode: a search with no filenames, and no file operation", () => {
  /* 44 of 48 real Greps look exactly like this. */
  const s = store("grep-content", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "authenticate", path: path.join(CWD, "src"), output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", numFiles: 2, filenames: [],
                               content: "12:  authenticate()", numLines: 3 })
  ]).session();

  assert.equal(s.searches.length, 1);
  assert.equal(s.searches[0].kind, "GREP");
  assert.equal(s.searches[0].mode, "content");
  assert.deepEqual(s.searches[0].matchedPaths, [], "no filenames were structurally provided");
  assert.equal(s.searches[0].matchLines, 3);
  assert.equal(s.searches[0].status, APPLIED);
  /* the load-bearing assertion */
  assert.equal(s.files.files.length, 0, "a search created no file entry");
  assert.equal(s.files.operations.length, 0);
});

test("B — Grep files_with_matches: matched paths belong to the SEARCH", () => {
  const s = store("grep-files", [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "TODO", path: CWD, output_mode: "files_with_matches" }),
    result(U(3), U(2), "t1", { mode: "files_with_matches", numFiles: 2,
                               filenames: [FOO, BAR] })
  ]).session();

  const q = s.searches[0];
  assert.equal(q.matchedPaths.length, 2);
  assert.deepEqual(q.matchedPaths.map(m => m.path), [FOO, BAR]);
  assert.equal(q.returned, 2);
  assert.equal(q.total, 2);
  /* and none of them became a file Claude operated on */
  assert.equal(s.files.files.length, 0);
  assert.equal(s.files.read.length, 0);
  assert.equal(s.files.modified.length, 0);
  assert.equal(s.files.created.length, 0);
});

test("C — a Grep aimed at one file is a SCOPE, never a READ", () => {
  /* 32 of 48 real Greps target a specific file this way. */
  const s = store("grep-file", [
    userText(U(1), null, "search that file"),
    call(U(2), U(1), "m1", "t1", "Grep",
         { pattern: "export", path: FOO, output_mode: "content" }),
    result(U(3), U(2), "t1", { mode: "content", numFiles: 1, filenames: [],
                               content: "3:export function", numLines: 1 })
  ]).session();

  const q = s.searches[0];
  assert.equal(q.scope, FOO, "the searched path is preserved");
  assert.equal(q.scopePath, FOO);
  /* "Claude searched foo.js" is not "Claude read foo.js" */
  assert.equal(s.files.files.length, 0);
  assert.equal(s.files.read.length, 0);
});

test("D — Glob captures pattern, matches and identity", () => {
  const s = store("glob", [
    userText(U(1), null, "find them"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*.js" }),
    result(U(3), U(2), "t1", { filenames: [FOO, BAR], numFiles: 2,
                               totalMatches: 2, truncated: false, countIsComplete: true })
  ]).session();

  const q = s.searches[0];
  assert.equal(q.kind, "GLOB");
  assert.equal(q.pattern, "**/*.js");
  assert.equal(q.returned, 2);
  assert.equal(q.total, 2);
  assert.equal(q.truncated, false);
  /* identity traces to the canonical tool, never to pattern+timestamp */
  assert.equal(q.toolUseId, "t1");
  assert.equal(q.callUuid, U(2));
  assert.equal(q.resultUuid, U(3));
  assert.equal(s.files.files.length, 0);
});

test("E — relative Glob names resolve against the session cwd, purely", () => {
  /* Measured: 113 of 213 real Glob entries are relative, and they resolve
     against the record's working directory. */
  const s = store("glob-rel", [
    userText(U(1), null, "find them"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "src/*.js" }),
    result(U(3), U(2), "t1", { filenames: ["src/foo.js", "src/bar.js"], numFiles: 2 })
  ]).session();

  const m = s.searches[0].matchedPaths;
  assert.deepEqual(m.map(x => x.reportedPath), ["src/foo.js", "src/bar.js"]);
  assert.deepEqual(m.map(x => x.path), [FOO, BAR], "resolved against cwd");
  /* both forms are kept — the reported form is what Claude actually said */
  assert.notEqual(m[0].reportedPath, m[0].path);
});

test("F — absolute Glob names are preserved unchanged", () => {
  const s = store("glob-abs", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*.js" }),
    result(U(3), U(2), "t1", { filenames: [FOO], numFiles: 1 })
  ]).session();
  const m = s.searches[0].matchedPaths[0];
  assert.equal(m.reportedPath, FOO);
  assert.equal(m.path, FOO);
});

test("G — a truncated result never claims to be complete", () => {
  const many = Array.from({ length: 100 }, (_, i) => path.join(CWD, "f" + i + ".js"));
  const s = store("truncated", [
    userText(U(1), null, "find everything"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*" }),
    result(U(3), U(2), "t1", { filenames: many, numFiles: 100,
                               truncated: true, countIsComplete: false })
  ]).session();

  const q = s.searches[0];
  assert.equal(q.truncated, true);
  assert.equal(q.returned, 100, "what actually came back");
  /* returned and total are separate: 100 returned with truncation does NOT
     mean exactly 100 matched */
  assert.equal(q.returned, q.matchedPaths.length);
  assert.equal(s.files.files.length, 0, "100 names, still zero file operations");
});

test("countIsComplete:false alone marks the result truncated", () => {
  const info = searchInfoFor("Glob", { pattern: "*" },
    { filenames: ["a.js"], numFiles: 1, countIsComplete: false }, false);
  assert.equal(info.truncated, true);
});

test("H — a failed search is FAILED and creates no file operation", () => {
  /* The one real failure in the corpus was a spawn error. */
  const s = store("failed", [
    userText(U(1), null, "find"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "**/*" }),
    result(U(3), U(2), "t1", "Error: EUNKNOWN: unknown error, uv_spawn", true)
  ]).session();

  assert.equal(s.searches.length, 1);
  assert.equal(s.searches[0].status, FAILED);
  assert.deepEqual(s.searches[0].matchedPaths, []);
  assert.equal(s.files.files.length, 0);
  assert.equal(s.files.operations.length, 0);
});

test("I — a live search appears before it commits", () => {
  const s = store("live", [userText(U(1), null, "search")]).session({
    observations: [observe(U(2), "t1", "Grep")],
    turns: { t1: { status: "open" } },
    liveEvents: [liveTool("t1", "Grep", { pattern: "x", path: CWD }, { uuid: U(2) })]
  });
  assert.equal(s.searches.length, 1);
  assert.equal(s.searches[0].status, IN_FLIGHT);
  assert.equal(s.searches[0].state, "UNRESOLVED");
  assert.equal(s.searches[0].source, "live");
  assert.equal(s.files.files.length, 0);
});

test("J — live then committed is ONE search that transitions", () => {
  const records = [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "x", path: CWD, output_mode: "files_with_matches" }),
    result(U(3), U(2), "t1", { mode: "files_with_matches", filenames: [FOO], numFiles: 1 })
  ];
  const s = store("transition", records).session({
    observations: [observe(U(2), "t1", "Grep")],
    turns: { t1: { status: "closed", reason: "completed" } },
    liveEvents: [liveTool("t1", "Grep", { pattern: "x", path: CWD },
                          { uuid: U(2), pending: false, resultUuid: U(3) })]
  });
  assert.equal(s.searches.length, 1, "one search, not one per source");
  assert.equal(s.searches[0].status, APPLIED);
  assert.equal(s.searches[0].state, "CONFIRMED");
  assert.equal(s.searches[0].source, "committed", "the log wins over the live tail");
  assert.equal(s.searches[0].matchedPaths.length, 1);
});

test("K — a search observed on an interrupted turn is NOT_RECORDED", () => {
  const s = store("noncommitted", [userText(U(1), null, "search")]).session({
    observations: [observe(U(2), "t1", "Grep")],
    turns: { t1: { status: "closed", reason: "interrupted" } },
    liveEvents: [liveTool("t1", "Grep", { pattern: "x" }, { uuid: U(2), pending: false })]
  });
  assert.equal(s.searches.length, 1, "not silently discarded");
  assert.equal(s.searches[0].status, NOT_RECORDED);
  assert.equal(s.searches[0].state, "OBSERVED-NONCOMMITTED");
  assert.equal(s.files.files.length, 0, "and still not a file operation");
});

test("L — a search in BOTH the stream and the log is counted once", () => {
  const records = [
    userText(U(1), null, "search"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "*.js" }),
    result(U(3), U(2), "t1", { filenames: [FOO], numFiles: 1 })
  ];
  const s = store("dup", records).session({
    observations: [observe(U(2), "t1", "Glob")],
    turns: { t1: { status: "closed" } },
    liveEvents: [liveTool("t1", "Glob", { pattern: "*.js" }, { uuid: U(2), pending: false })]
  });
  assert.equal(s.searches.length, 1);
  assert.equal(s.files.searchCounts.searches, 1);
});

test("M — adding searches leaves file provenance untouched", () => {
  const withoutSearch = [
    userText(U(1), null, "go"),
    call(U(2), U(1), "m1", "t1", "Read", { file_path: FOO }),
    result(U(3), U(2), "t1", { type: "text", file: { filePath: FOO, numLines: 3 } })
  ];
  const a = store("files-only", withoutSearch).session();

  const withSearch = [
    ...withoutSearch,
    call(U(4), U(3), "m2", "t2", "Glob", { pattern: "**/*.js" }),
    result(U(5), U(4), "t2", { filenames: [FOO, BAR], numFiles: 2 })
  ];
  const b = store("files-plus-search", withSearch).session();

  assert.equal(b.searches.length, 1, "the search was added");
  /* and the file side is byte-identical */
  assert.deepEqual(b.files.files, a.files.files);
  assert.deepEqual(b.files.operations, a.files.operations);
  assert.deepEqual(b.files.read.map(f => f.path), a.files.read.map(f => f.path));
  assert.deepEqual(b.files.modified, a.files.modified);
  assert.deepEqual(b.files.created, a.files.created);
  assert.equal(b.files.counts.files, a.files.counts.files);
});

test("N — a Bash command containing grep stays a command", () => {
  const s = store("bash-grep", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "Bash",
         { command: "grep -rn TODO src/ && find . -name '*.js' && ls -la" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false, isImage: false })
  ]).session();
  assert.equal(s.searches.length, 0, "command strings are never parsed into searches");
  assert.equal(s.files.executed.length, 1);
  assert.equal(s.files.files.length, 0);
});

test("O — a PowerShell command containing Select-String stays a command", () => {
  const s = store("pwsh-search", [
    userText(U(1), null, "run"),
    call(U(2), U(1), "m1", "t1", "PowerShell",
         { command: "Select-String -Pattern TODO -Path src\\*.js; Get-ChildItem -Recurse" }),
    result(U(3), U(2), "t1", { stdout: "", stderr: "", interrupted: false })
  ]).session();
  assert.equal(s.searches.length, 0);
  assert.equal(s.files.executed.length, 1);
  assert.equal(s.files.executed[0].toolName, "PowerShell");
});

test("P — the same tools always produce the same searches", () => {
  const tools = [{
    toolUseId: "t1", name: "Glob", state: "CONFIRMED", isError: false, source: "committed",
    at: "2026-01-01T00:00:00Z",
    search: searchInfoFor("Glob", { pattern: "*.js" },
                          { filenames: ["a.js", "b.js"], numFiles: 2 }, false)
  }];
  const a = searchProvenance(tools, { cwd: CWD });
  const b = searchProvenance(tools, { cwd: CWD });
  assert.deepEqual(b, a);
  assert.equal(a.searches.length, 1);
  assert.equal(a.counts.returnedPaths, 2);
});

test("Q — searches in two sessions stay isolated", () => {
  const st = store("isolation", [
    userText(U(1), null, "A"),
    call(U(2), U(1), "m1", "t1", "Glob", { pattern: "a/**" }),
    result(U(3), U(2), "t1", { filenames: [FOO], numFiles: 1 })
  ]);
  fs.writeFileSync(path.join(st.dir, OTHER + ".jsonl"),
    line({ ...userText(U(1), null, "B"), sessionId: OTHER }) +
    line({ ...call(U(2), U(1), "mB", "tB", "Glob", { pattern: "b/**" }), sessionId: OTHER }) +
    line({ ...result(U(3), U(2), "tB", { filenames: [BAR], numFiles: 1 }), sessionId: OTHER }));

  const a = st.session(NO_LIVE, CHAT, SESSION);
  const b = st.session(NO_LIVE, { ...CHAT, id: "ch_b", sessionId: OTHER }, OTHER);
  assert.equal(a.searches.length, 1);
  assert.equal(b.searches.length, 1);
  assert.equal(a.searches[0].pattern, "a/**");
  assert.equal(b.searches[0].pattern, "b/**");
  assert.deepEqual(a.searches[0].matchedPaths.map(m => m.path), [FOO]);
  assert.deepEqual(b.searches[0].matchedPaths.map(m => m.path), [BAR]);
});

test("R — parallel searches remain independent", () => {
  /* The measured shape: one message, two calls, the first result a SIBLING of
     the second call. 22.1% of real tool calls sit off the active path. */
  const s = store("parallel", [
    userText(U(1), null, "both"),
    call(U(2), U(1), "m1", "t1", "Grep", { pattern: "alpha", path: CWD, output_mode: "files_with_matches" }),
    call(U(3), U(2), "m1", "t2", "Glob", { pattern: "**/*.ts" }),
    result(U(4), U(3), "t2", { filenames: [BAR], numFiles: 1 }),
    result(U(5), U(2), "t1", { mode: "files_with_matches", filenames: [FOO], numFiles: 1 })
  ]).session();

  assert.equal(s.searches.length, 2);
  const byId = new Map(s.searches.map(q => [q.toolUseId, q]));
  assert.equal(byId.get("t1").kind, "GREP");
  assert.equal(byId.get("t2").kind, "GLOB");
  assert.deepEqual(byId.get("t1").matchedPaths.map(m => m.path), [FOO]);
  assert.deepEqual(byId.get("t2").matchedPaths.map(m => m.path), [BAR]);
  assert.equal(s.files.files.length, 0);
});

test("S — a search on an abandoned branch does not leak into the session", () => {
  const s = store("branch", [
    userText(U(1), null, "go"),
    call(U(2), U(1), "mA", "tA", "Glob", { pattern: "abandoned/**" }),
    result(U(3), U(2), "tA", { filenames: [FOO], numFiles: 1 }),
    call(U(4), U(1), "mB", "tB", "Glob", { pattern: "live/**" }),
    result(U(5), U(4), "tB", { filenames: [BAR], numFiles: 1 }),
    { type: "last-prompt", sessionId: SESSION, leafUuid: U(5), lastPrompt: "go" }
  ]).session();

  const patterns = s.searches.map(q => q.pattern);
  assert.equal(patterns.includes("live/**"), true, "the live branch's search is present");
  assert.equal(patterns.includes("abandoned/**"), false,
               "the abandoned branch's search is not claimed");
});

test("search projection touches no filesystem", () => {
  const realFs = require("node:fs");
  const guarded = ["existsSync", "statSync", "realpathSync", "readFileSync", "readdirSync"];
  const originals = {};
  let hits = 0;
  for (const k of guarded){
    originals[k] = realFs[k];
    realFs[k] = function(...a){ hits++; return originals[k].apply(this, a); };
  }
  realFs.realpathSync.native = originals.realpathSync.native;
  try {
    searchProvenance([{
      toolUseId: "t1", name: "Glob", state: "CONFIRMED", isError: false,
      search: searchInfoFor("Glob", { pattern: "*" },
                            { filenames: ["rel/a.js", "/abs/b.js"], numFiles: 2 }, false)
    }], { cwd: CWD });
  } finally { for (const k of guarded) realFs[k] = originals[k]; }
  assert.equal(hits, 0, "searchProvenance made " + hits + " filesystem calls");
});

test("searchInfoFor returns null for every non-search tool", () => {
  for (const n of ["Read", "Edit", "Write", "NotebookEdit", "Bash", "PowerShell", "WebFetch"])
    assert.equal(searchInfoFor(n, { file_path: FOO, command: "grep x" }, {}, false), null, n);
  assert.notEqual(searchInfoFor("Grep", { pattern: "x" }, {}, false), null);
  assert.notEqual(searchInfoFor("Glob", { pattern: "x" }, {}, false), null);
});

test("a search tool never reaches fileProvenance even with a path-like input", () => {
  const p = fileProvenance([{
    toolUseId: "t1", name: "Grep", state: "CONFIRMED", isError: false,
    filePath: FOO, inputSummary: { path: FOO }, file: null, source: "committed",
    search: searchInfoFor("Grep", { pattern: "x", path: FOO }, { mode: "content" }, false)
  }]);
  assert.deepEqual(p.files, []);
  assert.deepEqual(p.operations, []);
});

test("an empty or missing tool list yields empty searches", () => {
  assert.deepEqual(searchProvenance([]).searches, []);
  assert.deepEqual(searchProvenance().searches, []);
  assert.deepEqual(searchProvenance([null, {}, { toolUseId: "t", name: "Read" }]).searches, []);
});
