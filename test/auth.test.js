"use strict";
/* Authentication tests — "can this user use Claude Code?"
 *
 * Session identity is tested separately in phase1.test.js. These run against
 * test/fake-claude.js, which reproduces the measured CLI behaviour: `auth
 * status` exits 0 in both states, `auth login` needs no TTY and prints a
 * fallback URL, and a refused turn still commits its conversation.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { makeAuth, classifyError, subscriptionMismatch } = require("../app/main/claude/auth");
const { ClaudeCodeManager } = require("../app/main/claude/manager");
const { open } = require("../app/main/db");

const FAKE = path.join(__dirname, "fake-claude.js");

function world({ loggedIn = true, access = null } = {}){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-auth-"));
  const claudeHome = path.join(root, "claude-home");
  const projectDir = path.join(root, "Project");
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  process.env.FAKE_CLAUDE_HOME = claudeHome;
  delete process.env.FAKE_CLAUDE_LOG;
  delete process.env.FAKE_CLAUDE_LOGIN;
  delete process.env.FAKE_CLAUDE_FAIL;
  if (access) process.env.FAKE_CLAUDE_ACCESS = access;
  else delete process.env.FAKE_CLAUDE_ACCESS;
  fs.writeFileSync(path.join(claudeHome, "auth.json"),
    JSON.stringify({ loggedIn, email: "tester@example.com", subscriptionType: "max" }));

  return {
    root, claudeHome, projectDir,
    dbPath: path.join(root, "ros.db"),
    launcher: { command: process.execPath, baseArgs: [FAKE], useShell: false },
    auth(){ return makeAuth({ launcher: this.launcher }); },
    cleanup(){ try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  };
}

/* ------------------------------------------------------------- Test A */
test("Test A — already authenticated: status reports it, no login is started", async () => {
  const w = world({ loggedIn: true });
  const auth = w.auth();
  try {
    const s = await auth.status();
    assert.equal(s.available, true);
    assert.equal(s.authenticated, true);
    assert.equal(s.account, "tester@example.com");
    assert.equal(s.subscriptionType, "max");
    assert.equal(s.authMethod, "claude.ai");
    assert.equal(auth.isLoggingIn, false, "checking status must never start a login");
  } finally { w.cleanup(); }
});

test("no token is ever returned by status()", async () => {
  const w = world({ loggedIn: true });
  try {
    const s = await w.auth().status();
    const blob = JSON.stringify(s);
    for (const word of ["accessToken", "refreshToken", "apiKey", "sk-ant"])
      assert.ok(!blob.includes(word), "status() leaked " + word);
  } finally { w.cleanup(); }
});

/* ------------------------------------------------------------- Test B */
test("Test B — unauthenticated: login starts the browser flow and completion is detected", async () => {
  const w = world({ loggedIn: false });
  const auth = w.auth();
  try {
    const before = await auth.status();
    assert.equal(before.authenticated, false);
    assert.equal(before.authMethod, "none");

    const started = await auth.login();
    assert.equal(started.started, true);
    assert.match(started.url, /^https:\/\/claude\.com\//,
                 "the fallback URL must be surfaced for when the browser does not open");

    /* Opening a browser is not authentication — status is re-checked. */
    const after = await auth.waitForAuthentication({ timeoutMs: 15_000, intervalMs: 200 });
    assert.equal(after.authenticated, true);
    assert.equal(after.account, "tester@example.com");
  } finally { w.cleanup(); }
});

test("a login the user never completes is reported, not waited on forever", async () => {
  const w = world({ loggedIn: false });
  process.env.FAKE_CLAUDE_LOGIN = "fail";
  const auth = w.auth();
  try {
    await auth.login().catch(() => {});
    const res = await auth.waitForAuthentication({ timeoutMs: 15_000, intervalMs: 200 });
    assert.equal(res.authenticated, false);
    assert.equal(res.loginEnded, true, "a dead login process must end the wait");
  } finally { delete process.env.FAKE_CLAUDE_LOGIN; w.cleanup(); }
});

test("a login in progress can be cancelled", async () => {
  const w = world({ loggedIn: false });
  process.env.FAKE_CLAUDE_LOGIN = "hang";
  const auth = w.auth();
  try {
    await auth.login();
    assert.equal(auth.isLoggingIn, true);
    assert.deepEqual(auth.cancelLogin(), { cancelled: true });
    assert.equal(auth.isLoggingIn, false);
    assert.equal((await auth.status()).authenticated, false,
                 "a cancelled login must not leave the user 'authenticated'");
  } finally { delete process.env.FAKE_CLAUDE_LOGIN; w.cleanup(); }
});

/* ------------------------------------------------------------- Test C */
test("Test C — authentication persists across a restart of Research OS", async () => {
  const w = world({ loggedIn: false });
  try {
    const first = w.auth();
    await first.login();
    await first.waitForAuthentication({ timeoutMs: 15_000, intervalMs: 200 });

    /* A brand new auth layer, as after quitting and reopening the app. */
    const second = w.auth();
    const s = await second.status();
    assert.equal(s.authenticated, true, "the user must not be asked to log in again");
    assert.equal(second.isLoggingIn, false, "restart must not trigger a login");
  } finally { w.cleanup(); }
});

/* ------------------------------------------------------------- Test D */
test("Test D — unauthenticated: creating a chat fails and persists nothing", async () => {
  const w = world({ loggedIn: false });
  const db = open(w.dbPath);
  const auth = w.auth();
  const manager = new ClaudeCodeManager({
    db, launcher: w.launcher, auth,
    timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
    hasConversation: (id) => fs.existsSync(path.join(w.claudeHome, id + ".json"))
  });
  try {
    const project = db.openProject({ path: w.projectDir });
    await assert.rejects(() => manager.create({ projectId: project.id, title: "Nope" }),
      (err) => {
        assert.equal(err.code, "access_denied");
        return true;
      });

    assert.equal(db.listChats(project.id).length, 0, "no chat node may be created");
    assert.equal(db.countChats(project.id), 0, "no session id may be persisted");
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test E */
test("Test E — the organisation 403 is classified as an access problem", async () => {
  /* Logged in, but the server refuses — the exact situation on this machine. */
  const w = world({ loggedIn: true, access: "denied" });
  const db = open(w.dbPath);
  const auth = w.auth();
  const manager = new ClaudeCodeManager({
    db, launcher: w.launcher, auth,
    timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
    hasConversation: (id) => fs.existsSync(path.join(w.claudeHome, id + ".json"))
  });
  try {
    const project = db.openProject({ path: w.projectDir });

    // `auth status` alone still says "logged in" — that is why the turn matters
    assert.equal((await auth.status()).authenticated, true);

    await assert.rejects(() => manager.create({ projectId: project.id }), (err) => {
      assert.equal(err.code, "access_denied");
      assert.match(err.message, /organization has disabled/i);
      return true;
    });

    assert.equal(db.listChats(project.id).length, 0,
                 "an access failure must not leave a chat node behind");

    /* And it is now visible on the authentication layer, not buried in a chat. */
    const s = await auth.status();
    assert.equal(s.accessError?.kind, "access_denied");
    assert.match(s.accessError.message, /organization has disabled/i);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------- classification units */
test("error classification separates access refusal from a missing login", () => {
  assert.equal(classifyError(
    "Your organization has disabled Claude subscription access for Claude Code"),
    "access_denied");
  assert.equal(classifyError("Not logged in. Please log in."), "not_authenticated");
  assert.equal(classifyError("Rate limit exceeded, try again later"), null,
               "an ordinary failure must not be reported as an auth problem");
  assert.equal(classifyError(""), null);
});

test("a stale subscription claim is reported as a mismatch", () => {
  assert.deepEqual(
    subscriptionMismatch("pro", { organizationType: "claude_max" }),
    { tokenSays: "pro", accountSays: "max" });
  assert.equal(subscriptionMismatch("max", { organizationType: "claude_max" }), null);
  assert.equal(subscriptionMismatch("pro", null), null);
});

test("an unusable Claude Code reports unavailable rather than 'not authenticated'", async () => {
  const w = world();
  try {
    const auth = makeAuth({ launcher: { command: process.execPath,
                                        baseArgs: [path.join(w.root, "missing.js")],
                                        useShell: false } });
    const s = await auth.status();
    assert.equal(s.available, false);
    assert.equal(s.authenticated, false);
    assert.ok(s.error, "the reason must be reported");
  } finally { w.cleanup(); }
});
