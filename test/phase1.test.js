"use strict";
/* Phase 1 acceptance tests: one chat node <-> one Claude Code session.
 *
 * These run against test/fake-claude.js, so they are fast, offline, and cost
 * nothing — which is what makes it reasonable to assert the awkward cases
 * (resume failure, restart, concurrency) on every run. The same workflow is
 * checked against the real binary by `node test/e2e-phase1.js`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { open } = require("../app/main/db");
const { ClaudeCodeManager, RECALL_PROMPT } = require("../app/main/claude/manager");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAKE = path.join(__dirname, "fake-claude.js");

/* One temp world per test file run: a fake Claude home, an invocation log, a
   project directory that really exists, and a database file on disk (not
   in-memory) so the restart test is a genuine reopen. */
function world(){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-p1-"));
  const claudeHome = path.join(root, "claude-home");
  const log = path.join(root, "invocations.jsonl");
  const projectDir = path.join(root, "MyResearchProject");
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  process.env.FAKE_CLAUDE_HOME = claudeHome;
  process.env.FAKE_CLAUDE_LOG = log;
  delete process.env.FAKE_CLAUDE_FAIL;

  return {
    root, claudeHome, log, projectDir,
    dbPath: path.join(root, "researchos.db"),
    launcher: { command: process.execPath, baseArgs: [FAKE], useShell: false },
    invocations(){
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
    },
    cleanup(){ try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  };
}

function boot(w){
  const db = open(w.dbPath);
  const manager = new ClaudeCodeManager({
    db, launcher: w.launcher,
    /* The stand-in exits instantly on an unknown session, so the settle window
       that distinguishes "resumed" from "died on startup" can be short. */
    timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
    /* Point the conversation check at the stand-in's store instead of the
       real ~/.claude/projects. */
    hasConversation: (sessionId) =>
      fs.existsSync(path.join(w.claudeHome, sessionId + ".json"))
  });
  return { db, manager };
}

/* ------------------------------------------------------------- Test 1 */
test("Test 1 — a project stores the real directory, and reopening it is the same project", () => {
  const w = world();
  const { db } = boot(w);
  try {
    const p = db.openProject({ path: w.projectDir });
    assert.equal(p.path, path.resolve(w.projectDir));
    assert.equal(p.name, "MyResearchProject");

    const again = db.openProject({ path: w.projectDir });
    assert.equal(again.id, p.id, "opening the same folder must not fork a second project");
    assert.equal(db.listProjects().length, 1);
  } finally { db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test 2 */
test("Test 2 — creating a chat establishes a real session in the project directory", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const { chat } = await manager.create({ projectId: project.id, title: "Chat A", x: 10, y: 20 });

    assert.match(chat.sessionId, UUID, "the session id must be a real UUID Claude accepts");
    assert.equal(chat.cwd, path.resolve(w.projectDir), "the session must run in the project directory");
    assert.equal(chat.provider, "claude-code");

    // persisted, not just returned
    assert.deepEqual(db.getChat(chat.id), chat);

    // a real session: Claude was launched with --session-id, in the project dir
    const inv = w.invocations();
    assert.equal(inv.length, 1);
    assert.equal(inv[0].mode, "new");
    assert.equal(inv[0].sessionId, chat.sessionId);
    assert.equal(path.resolve(inv[0].cwd), path.resolve(w.projectDir));

    // and the conversation was committed, which is what makes it resumable
    const stored = JSON.parse(fs.readFileSync(path.join(w.claudeHome, chat.sessionId + ".json"), "utf8"));
    assert.equal(stored.chatId, chat.id, "the session knows which chat node it belongs to");
    assert.ok(stored.turns.length >= 2);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test 3 */
test("Test 3 — five chats produce five distinct sessions", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const chats = [];
    for (const title of ["Chat A", "Chat B", "Chat C", "Chat D", "Chat E"])
      chats.push((await manager.create({ projectId: project.id, title })).chat);

    const sessions = new Set(chats.map(c => c.sessionId));
    assert.equal(sessions.size, 5, "every chat must own a different Claude session");
    assert.equal(new Set(chats.map(c => c.id)).size, 5);
    assert.equal(db.listChats(project.id).length, 5);

    // the invariant is enforced by storage, not by convention
    assert.throws(
      () => db.insertChat({ id: "ch_dupe", projectId: project.id, title: "Dupe",
                            sessionId: chats[0].sessionId, cwd: w.projectDir }),
      /UNIQUE|constraint/i,
      "two chats must not be able to share one session id");
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test 4 */
test("Test 4 — clicking a chat resumes that chat's own session", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const a = (await manager.create({ projectId: project.id, title: "Chat A" })).chat;
    const b = (await manager.create({ projectId: project.id, title: "Chat B" })).chat;

    const status = await manager.open(a.id);
    assert.equal(status.running, true);
    assert.equal(status.sessionId, a.sessionId);

    const resumes = w.invocations().filter(i => i.mode === "resume");
    assert.equal(resumes.length, 1, "opening one chat must not start any other session");
    assert.equal(resumes[0].sessionId, a.sessionId);

    // opening an already-open chat reuses the live process rather than resuming twice
    await manager.open(a.id);
    assert.equal(w.invocations().filter(i => i.mode === "resume").length, 1);

    // the resumed session is the same conversation: it answers from its memory
    const recalled = await manager.send(a.id, RECALL_PROMPT);
    assert.equal(recalled.text, a.id);
    assert.notEqual(recalled.text, b.id);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test 5 */
test("Test 5 — after a restart the same chats resume the same sessions", async () => {
  const w = world();
  const first = boot(w);
  let project, created;
  try {
    project = first.db.openProject({ path: w.projectDir });
    created = [];
    for (const title of ["Chat A", "Chat B", "Chat C"])
      created.push((await first.manager.create({ projectId: project.id, title })).chat);
    await first.manager.open(created[0].id);
  } finally {
    // close the app
    await first.manager.shutdown();
    first.db.close();
  }

  // reopen it against the same database file
  const second = boot(w);
  try {
    const projects = second.db.listProjects();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].path, path.resolve(w.projectDir));

    const chats = second.db.listChats(projects[0].id);
    assert.equal(chats.length, 3, "chat nodes must survive a restart");
    assert.deepEqual(chats.map(c => c.sessionId), created.map(c => c.sessionId),
                     "the chat -> session mapping must be unchanged");

    for (const chat of chats){
      await second.manager.open(chat.id);
      const recalled = await second.manager.send(chat.id, RECALL_PROMPT);
      assert.equal(recalled.text, chat.id, "each chat must resume its own conversation");
    }
  } finally { await second.manager.shutdown(); second.db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test 6 */
test("Test 6 — chats are isolated: opening one never touches another", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const a = (await manager.create({ projectId: project.id, title: "Chat A" })).chat;
    const b = (await manager.create({ projectId: project.id, title: "Chat B" })).chat;
    assert.notEqual(a.id, b.id);
    assert.notEqual(a.sessionId, b.sessionId);

    await manager.open(a.id);
    assert.equal(manager.status(a.id).running, true);
    assert.equal(manager.status(b.id).running, false, "opening A must not start B");

    await manager.open(b.id);
    const ra = await manager.send(a.id, RECALL_PROMPT);
    const rb = await manager.send(b.id, RECALL_PROMPT);
    assert.equal(ra.text, a.id);
    assert.equal(rb.text, b.id);

    // every resume in this run targeted the session of the chat that asked for it
    const resumes = w.invocations().filter(i => i.mode === "resume");
    assert.deepEqual(new Set(resumes.map(i => i.sessionId)), new Set([a.sessionId, b.sessionId]));
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* --------------------------------------------------- failure behaviour */
test("an unresumable session reports a clear error and is never silently replaced", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const a = (await manager.create({ projectId: project.id, title: "Chat A" })).chat;

    // the conversation disappears from Claude's side
    fs.rmSync(path.join(w.claudeHome, a.sessionId + ".json"));

    await assert.rejects(() => manager.open(a.id), (err) => {
      assert.equal(err.code, "missing_conversation");
      assert.match(err.message, /cannot be resumed/i);
      return true;
    });

    // the mapping is untouched and no replacement session was started
    assert.equal(db.getChat(a.id).sessionId, a.sessionId);
    assert.equal(manager.status(a.id).running, false);
    assert.equal(w.invocations().filter(i => i.mode === "new").length, 1,
                 "a failed resume must not create a new session");
    assert.match(manager.status(a.id).lastError, /cannot be resumed/i);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

test("a chat is not persisted when its session cannot be established", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    process.env.FAKE_CLAUDE_FAIL = "init";
    await assert.rejects(() => manager.create({ projectId: project.id, title: "Doomed" }));
    assert.equal(db.listChats(project.id).length, 0,
                 "a chat node must never exist without a real session");
  } finally {
    delete process.env.FAKE_CLAUDE_FAIL;
    await manager.shutdown(); db.close(); w.cleanup();
  }
});

test("a project directory that does not exist is refused before anything is spawned", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: path.join(w.root, "not-there") });
    await assert.rejects(() => manager.create({ projectId: project.id }), /does not exist/i);
    assert.equal(w.invocations().length, 0);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

test("two simultaneous opens of one chat start one session, not two", async () => {
  const w = world();
  const { db, manager } = boot(w);
  try {
    const project = db.openProject({ path: w.projectDir });
    const a = (await manager.create({ projectId: project.id, title: "Chat A" })).chat;

    await Promise.all([manager.open(a.id), manager.open(a.id), manager.open(a.id)]);
    assert.equal(w.invocations().filter(i => i.mode === "resume").length, 1);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});
