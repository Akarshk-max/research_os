"use strict";
/* External JSONL synchronisation — detection only.
 *
 * Every fixture is written by the test itself, so nothing here depends on
 * Claude Code being installed or on OS notification timing. The fs.watch path
 * is exercised through onFsEvent(), which is the same entry point the real
 * watcher callback uses.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { makeSessionWatch, sessionIdFromFilename } = require("../app/main/claude/sessionwatch");
const { makeReader } = require("../app/main/claude/reader");
const { buildTree, retainedNodes } = require("../app/main/claude/tree");
const { reconcile } = require("../app/main/claude/reconcile");
const { observationFrom } = require("../app/main/claude/observation");

/* ------------------------------------------------------------- fixtures */

const uuid = (n) => "0000000" + n + "-0000-4000-8000-00000000000" + n;
const SESSION_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const SESSION_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const SESSION_C = "cccccccc-3333-4333-8333-cccccccccccc";

function tempDir(label){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ros-watch-" + label + "-"));
  return dir;
}

/* A session store laid out exactly as Claude's: <root>/projects/<encoded>/ */
function makeStore(label){
  const root = tempDir(label);
  const projects = path.join(root, "projects");
  const dir = path.join(projects, "C--fixture-project");
  fs.mkdirSync(dir, { recursive: true });
  return { root, projects, dir, file: (id) => path.join(dir, id + ".jsonl") };
}

const line = (o) => JSON.stringify(o) + "\n";
const userRec = (u, parent, text = "hello") =>
  line({ uuid: u, parentUuid: parent, type: "user", timestamp: "2026-01-01T00:00:00Z",
         cwd: "C:/fixture/project", sessionId: SESSION_A,
         message: { content: [{ type: "text", text }] } });
const assistantRec = (u, parent, msgId, blocks = [{ type: "text", text: "hi" }]) =>
  line({ uuid: u, parentUuid: parent, type: "assistant", timestamp: "2026-01-01T00:00:01Z",
         cwd: "C:/fixture/project", sessionId: SESSION_A,
         message: { id: msgId, content: blocks } });
/* Metadata records carry no uuid and take no place in the chain. */
const metaRec = (type) => line({ type, sessionId: SESSION_A, aiTitle: "T", lastPrompt: "p" });

/* mtime resolution is coarse enough that two writes in the same millisecond
   can share it; the size changes too, so the predicate still fires — but tests
   that rewrite identical-length content bump mtime explicitly. */
function touch(file, msAhead = 1000){
  const t = new Date(Date.now() + msAhead);
  fs.utimesSync(file, t, t);
}

const settle = (ms) => new Promise(r => setTimeout(r, ms));

/* Wait for a condition rather than for a duration. The coalescing timers are
   short, and `node --test` runs files concurrently, so a fixed sleep can be
   starved by unrelated load — that is a flaky test, not a real failure. */
async function waitFor(predicate, { timeoutMs = 4000, label = "condition" } = {}){
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline){
    if (predicate()) return true;
    await settle(5);
  }
  throw new Error("timed out waiting for " + label);
}

/* ------------------------------------------------------------------ tests */

test("Test A — one relevant change produces one logical notification", async () => {
  const store = makeStore("a");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();                                   // startup scan finds it
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, SESSION_A);
  assert.equal(seen[0].kind, "new");

  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(2), uuid(1), "msg_1"));
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await waitFor(() => seen.length >= 2, { label: "the appended record" });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].kind, "changed");
  w.stop();
});

test("Test B — many fs.watch notifications for one write coalesce to one", async () => {
  /* Measured: 7 notifications for 6 writes, duplicates 1-20ms apart. */
  const store = makeStore("b");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 40, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();
  seen.length = 0;

  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(2), uuid(1), "msg_1"));
  for (let i = 0; i < 6; i++) w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await waitFor(() => seen.length >= 1, { label: "the coalesced change" });
  await settle(120);                       // give any duplicate a chance to appear
  assert.equal(seen.length, 1, "six notifications, one logical change");
  w.stop();
});

test("Test C — a metadata-only write changes the file but adds no chain records", async () => {
  /* Measured: 3 of 6 writes in a real turn carried no chain record at all.
     The DETECTOR must still report the file changed — it does not parse. The
     semantic decision belongs downstream, and this test pins that boundary. */
  const store = makeStore("c");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();
  const before = retainedNodes(buildTree(readRecords(store.file(SESSION_A)))).length;
  seen.length = 0;

  fs.appendFileSync(store.file(SESSION_A), metaRec("ai-title"));
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await waitFor(() => seen.length >= 1, { label: "the metadata write" });

  assert.equal(seen.length, 1, "the file did change, and detection says so");
  const after = retainedNodes(buildTree(readRecords(store.file(SESSION_A)))).length;
  assert.equal(after, before, "but no chain record was added");
  w.stop();
});

test("Test D — a new session file is detected and its id extracted", async () => {
  const store = makeStore("d");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();
  seen.length = 0;

  /* A session created entirely outside Research OS. */
  fs.writeFileSync(store.file(SESSION_C), userRec(uuid(9), null));
  w.onFsEvent(store.dir, "rename", SESSION_C + ".jsonl");
  await waitFor(() => seen.length >= 1, { label: "the new session" });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, SESSION_C);
  assert.equal(seen[0].kind, "new");
  w.stop();
});

test("sidecar files and directories are never reported", async () => {
  const store = makeStore("sidecar");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  /* Exactly what really sits alongside sessions. */
  fs.mkdirSync(path.join(store.dir, "memory"), { recursive: true });
  fs.mkdirSync(path.join(store.dir, SESSION_A, "tool-results"), { recursive: true });
  fs.writeFileSync(path.join(store.dir, "MEMORY.md"), "notes");
  fs.writeFileSync(path.join(store.dir, "not-a-session.jsonl"), "{}\n");
  w.start();
  assert.deepEqual(seen, []);

  w.onFsEvent(store.dir, "change", "MEMORY.md");
  w.onFsEvent(store.dir, "change", "not-a-session.jsonl");
  w.onFsEvent(store.dir, "change", "memory");
  await settle(200);
  assert.deepEqual(seen, []);
  assert.equal(sessionIdFromFilename("MEMORY.md"), null);
  assert.equal(sessionIdFromFilename(SESSION_A + ".jsonl"), SESSION_A);
  w.stop();
});

test("Test E — two sessions changing concurrently stay independent", async () => {
  const store = makeStore("e");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  fs.writeFileSync(store.file(SESSION_B), userRec(uuid(2), null));
  w.start();
  seen.length = 0;

  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(3), uuid(1), "msg_A"));
  fs.appendFileSync(store.file(SESSION_B), assistantRec(uuid(4), uuid(2), "msg_B"));
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  w.onFsEvent(store.dir, "change", SESSION_B + ".jsonl");
  await waitFor(() => seen.length >= 2, { label: "both sessions" });

  assert.equal(seen.length, 2);
  const ids = seen.map(c => c.sessionId).sort();
  assert.deepEqual(ids, [SESSION_A, SESSION_B].sort());
  /* Each change names its own file — never just a uuid. */
  for (const c of seen) assert.equal(path.basename(c.file), c.sessionId + ".jsonl");
  w.stop();
});

test("Test F — the same uuid in two session files does not merge them", () => {
  /* Measured: 2,888 of 24,840 real chain records share a uuid with a record in
     another file, because a fork copies history verbatim. */
  const store = makeStore("f");
  const shared = uuid(1);
  fs.writeFileSync(store.file(SESSION_A), userRec(shared, null) + assistantRec(uuid(2), shared, "m1"));
  fs.writeFileSync(store.file(SESSION_B), userRec(shared, null) + assistantRec(uuid(3), shared, "m2"));

  const a = retainedNodes(buildTree(readRecords(store.file(SESSION_A))));
  const b = retainedNodes(buildTree(readRecords(store.file(SESSION_B))));
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);

  /* Reconciling each file separately keeps them separate. */
  const ra = reconcile({ observations: [], committedRecords: a.map(n => n.record), turns: {} });
  const rb = reconcile({ observations: [], committedRecords: b.map(n => n.record), turns: {} });
  assert.equal(ra.events.length, 2);
  assert.equal(rb.events.length, 2);
  /* The shared uuid exists in both, and each keeps its own second record. */
  assert.equal(ra.byUuid.has(shared), true);
  assert.equal(rb.byUuid.has(shared), true);
  assert.equal(ra.byUuid.has(uuid(2)), true);
  assert.equal(ra.byUuid.has(uuid(3)), false, "session A must not absorb session B");
  assert.equal(rb.byUuid.has(uuid(3)), true);
  assert.equal(rb.byUuid.has(uuid(2)), false, "session B must not absorb session A");
});

test("Test G — an incomplete trailing line does not crash detection or reading", async () => {
  const store = makeStore("g");
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();
  seen.length = 0;

  /* A half-written record, exactly as a torn append would look. */
  fs.appendFileSync(store.file(SESSION_A), '{"uuid":"0000000');
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await waitFor(() => seen.length >= 1, { label: "the torn-line change" });
  assert.equal(seen.length, 1, "the change is still reported");

  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: store.root } });
  const view = reader.readSession({ sessionId: SESSION_A, cwd: "C--fixture-project" });
  assert.equal(view.available, true);
  assert.equal(view.counts.unparsableLines, 1, "the torn line is counted, not fatal");
  assert.equal(view.counts.chainRecords, 1, "the complete record is still there");

  /* Completing the line later works, and the data was never modified. */
  fs.appendFileSync(store.file(SESSION_A), '2-0000-4000-8000-000000000002","parentUuid":null,"type":"user","message":{"content":[]}}\n');
  reader.invalidate();
  const after = reader.readSession({ sessionId: SESSION_A, cwd: "C--fixture-project" });
  assert.equal(after.counts.unparsableLines, 0);
  assert.equal(after.counts.chainRecords, 2);
  w.stop();
});

test("Test H — a compacted file with two roots still reconstructs", () => {
  /* Measured: compaction APPENDS a `system` record with parentUuid:null — a
     second root mid-file — followed by an isCompactSummary user record. */
  const store = makeStore("h");
  fs.writeFileSync(store.file(SESSION_A),
    userRec(uuid(1), null) +
    assistantRec(uuid(2), uuid(1), "msg_1") +
    line({ uuid: uuid(3), parentUuid: null, type: "system", subtype: "compact_boundary",
           sessionId: SESSION_A }) +
    line({ uuid: uuid(4), parentUuid: uuid(3), type: "user", isCompactSummary: true,
           isVisibleInTranscriptOnly: true, sessionId: SESSION_A,
           message: { content: [{ type: "text", text: "summary" }] } }) +
    assistantRec(uuid(5), uuid(4), "msg_2"));

  const tree = buildTree(readRecords(store.file(SESSION_A)));
  assert.equal(tree.roots.length, 2, "compaction creates a second root");
  const retained = retainedNodes(tree);
  assert.equal(retained.length, 5, "nothing is lost across the compaction boundary");
  const r = reconcile({ observations: [], committedRecords: retained.map(n => n.record), turns: {} });
  assert.equal(r.counts["COMMITTED-ONLY"], 5);
});

test("Test I — a change missed by fs.watch is found by a later scan", async () => {
  const store = makeStore("i");
  const seen = [];
  /* A watcher that never delivers anything — exactly what a dropped OS
     notification looks like. This is the case the scans exist for, and it is
     the reason fs.watch must never be the source of truth. */
  const deadWatch = () => ({ close(){}, on(){} });
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9, watch: deadWatch });
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  w.start();
  seen.length = 0;

  /* The write happens and NO notification is delivered — the lossy case. */
  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(2), uuid(1), "msg_1"));
  await settle(200);
  assert.equal(seen.length, 0, "no event was delivered, so nothing was reported yet");

  const changes = w.scan();
  assert.equal(changes.length, 1, "the recovery scan finds it regardless");
  assert.equal(changes[0].sessionId, SESSION_A);
  assert.equal(changes[0].kind, "changed");
  w.stop();
});

test("Test J — startup discovers existing files with no events at all", () => {
  const store = makeStore("j");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  fs.writeFileSync(store.file(SESSION_B), userRec(uuid(2), null));
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start();
  assert.equal(seen.length, 2, "everything Claude wrote while we were closed");
  assert.deepEqual(seen.map(c => c.kind), ["new", "new"]);
  w.stop();
});

test("Test K — repeated scans are idempotent", () => {
  const store = makeStore("k");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start();
  assert.equal(seen.length, 1);
  assert.deepEqual(w.scan(), []);
  assert.deepEqual(w.scan(), []);
  assert.deepEqual(w.scan(), []);
  assert.equal(seen.length, 1, "an unchanged file is never re-reported");
  w.stop();
});

test("Test L — start/stop/start does not duplicate watchers or emissions", async () => {
  const store = makeStore("l");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start(); w.start(); w.start();
  assert.equal(w.watchedDirectories.length, 1, "repeated start must not double-watch");
  assert.equal(seen.length, 1, "the startup scan reported once");

  w.stop(); w.stop();                        // repeated stop is safe
  assert.equal(w.started, false);
  assert.equal(w.watchedDirectories.length, 0, "no leaked handles");

  seen.length = 0;
  w.start();
  assert.equal(w.watchedDirectories.length, 1);
  assert.equal(seen.length, 0, "restart re-scans but the file is unchanged");

  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(2), uuid(1), "msg_1"));
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await waitFor(() => seen.length >= 1, { label: "the post-restart change" });
  await settle(120);
  assert.equal(seen.length, 1, "exactly one listener is attached, not three");
  w.stop();
});

test("events arriving after stop() are ignored", async () => {
  const store = makeStore("afterstop");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start(); seen.length = 0; w.stop();
  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(2), uuid(1), "msg_1"));
  w.onFsEvent(store.dir, "change", SESSION_A + ".jsonl");
  await settle(200);
  assert.deepEqual(seen, []);
});

test("Test M — the watch target comes from trusted state, never a caller path", () => {
  /* directories() is the ONLY way a path enters. It is supplied by main-process
     code, and the module exposes no method that accepts a path to watch. */
  const store = makeStore("m");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  const seen = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => seen.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start();
  seen.length = 0;

  /* A hostile path supplied through the event surface is rejected: the
     directory is the trusted one, and the filename is reduced to a basename
     that must match <uuid>.jsonl. */
  const outside = tempDir("m-outside");
  fs.writeFileSync(path.join(outside, SESSION_B + ".jsonl"), userRec(uuid(2), null));
  w.onFsEvent(store.dir, "change", "../../../" + SESSION_B + ".jsonl");
  w.onFsEvent(store.dir, "change", path.join(outside, SESSION_B + ".jsonl"));

  const traversed = w.trackedFiles.filter(f => !f.startsWith(store.dir));
  assert.deepEqual(traversed, [], "nothing outside the trusted directory is tracked");
  /* No API accepts a path. */
  assert.equal(typeof w.watchPath, "undefined");
  assert.equal(typeof w.addDirectory, "undefined");
  w.stop();

  makeSessionWatch.length;                    // module needs a directories fn
  assert.throws(() => makeSessionWatch({ directories: "C:/anything" }),
                /directories\(\) function/);
});

test("Test N — a detected change drives invalidate → rebuild → reconcile, once", async () => {
  const store = makeStore("n");
  const reader = makeReader({ env: { CLAUDE_CONFIG_DIR: store.root } });
  const cwd = "C--fixture-project";

  fs.writeFileSync(store.file(SESSION_A),
    userRec(uuid(1), null) + assistantRec(uuid(2), uuid(1), "msg_1"));

  /* Research OS observed only the assistant record live. */
  const observations = [observationFrom(
    { type: "assistant", uuid: uuid(2), session_id: SESSION_A, message: { id: "msg_1", content: [] } },
    { turnId: "turn-1" })];
  const turns = { "turn-1": { status: "closed", reason: "completed" } };

  const rebuild = () => {
    const view = reader.readSession({ sessionId: SESSION_A, cwd });
    return reconcile({ observations, turns, committedRecords: view.committedIndex });
  };

  const before = rebuild();
  assert.equal(before.events.length, 2);
  assert.equal(before.counts.CONFIRMED, 1);
  assert.equal(before.counts["COMMITTED-ONLY"], 1);

  /* Claude Code appends externally. */
  fs.appendFileSync(store.file(SESSION_A), assistantRec(uuid(3), uuid(2), "msg_2"));
  touch(store.file(SESSION_A));

  const changes = [];
  const w = makeSessionWatch({ directories: () => [store.dir], emit: c => changes.push(c),
                               coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start();
  assert.equal(changes.length, 1);

  /* The seam: the detector invalidates, the reader rebuilds, nothing else. */
  reader.invalidate(changes[0].file);
  const after = rebuild();
  assert.equal(after.events.length, 3, "the appended record appears exactly once");
  assert.equal(after.counts["COMMITTED-ONLY"], 2);
  assert.equal(after.counts.CONFIRMED, 1);

  /* Reacting twice to the same change must not duplicate anything. */
  reader.invalidate(changes[0].file);
  const again = rebuild();
  assert.deepEqual(again.events, after.events);
  w.stop();
});

test("a stat failure does not crash the detector or drop the session", () => {
  const store = makeStore("stat");
  fs.writeFileSync(store.file(SESSION_A), userRec(uuid(1), null));
  const seen = [];
  let fail = false;
  const w = makeSessionWatch({
    directories: () => [store.dir], emit: c => seen.push(c),
    coalesceMs: 20, scanIntervalMs: 1e9,
    fsImpl: { readdirSync: fs.readdirSync,
              statSync: (p) => { if (fail) throw new Error("EBUSY"); return fs.statSync(p); } }
  });
  w.start();
  assert.equal(seen.length, 1);

  fail = true;
  const during = w.scan();                    // must not throw
  assert.equal(during.length, 1);
  assert.equal(during[0].kind, "removed", "unreadable is reported, never invented as new");

  fail = false;
  const recovered = w.scan();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].sessionId, SESSION_A, "the session comes back on the next scan");
  w.stop();
});

test("an unreadable directory is skipped rather than fatal", () => {
  const seen = [];
  const w = makeSessionWatch({ directories: () => ["C:/does/not/exist/at/all"],
                               emit: c => seen.push(c), coalesceMs: 20, scanIntervalMs: 1e9 });
  w.start();
  assert.deepEqual(seen, []);
  assert.deepEqual(w.scan(), []);
  w.stop();
});

/* --------------------------------------------------------------- helpers */

function readRecords(file){
  return fs.readFileSync(file, "utf8").split("\n").filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
