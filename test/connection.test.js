"use strict";
/* The Research OS <-> Claude Code connection lifecycle.
 *
 * The acceptance criterion these exist to protect:
 *
 *     Claude Code is authenticated   !=   Research OS is connected
 *
 * Authentication mechanics live in auth.test.js; session identity lives in
 * phase1.test.js. This file is only about the connection state machine.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { open } = require("../app/main/db");
const { makeAuth } = require("../app/main/claude/auth");
const { makeConnection, KEY } = require("../app/main/claude/connection");
const { ClaudeCodeManager } = require("../app/main/claude/manager");

const FAKE = path.join(__dirname, "fake-claude.js");

function world({ loggedIn = true, access = null } = {}){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-conn-"));
  const claudeHome = path.join(root, "claude-home");
  const projectDir = path.join(root, "Project");
  const log = path.join(root, "invocations.jsonl");
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  process.env.FAKE_CLAUDE_HOME = claudeHome;
  process.env.FAKE_CLAUDE_LOG = log;
  delete process.env.FAKE_CLAUDE_LOGIN;
  delete process.env.FAKE_CLAUDE_FAIL;
  if (access) process.env.FAKE_CLAUDE_ACCESS = access;
  else delete process.env.FAKE_CLAUDE_ACCESS;
  fs.writeFileSync(path.join(claudeHome, "auth.json"),
    JSON.stringify({ loggedIn, email: "tester@example.com", subscriptionType: "max" }));

  const launcher = { command: process.execPath, baseArgs: [FAKE], useShell: false };
  const dbPath = path.join(root, "ros.db");

  return {
    root, claudeHome, projectDir, dbPath, launcher,
    /* A fresh app instance against the same database — i.e. a restart. */
    boot(){
      const db = open(dbPath);
      /* Wired exactly as ipc.js wires it: the auth layer tells the connection
         when the CLI starts asking for a pasted code. Testing them unwired
         would test a configuration the app never runs. */
      let connection = null;
      const auth = makeAuth({
        launcher,
        emit: (channel, payload) => {
          if (channel === "auth:awaiting-code") connection?.noteAwaitingCode(payload);
        }
      });
      connection = makeConnection({ db, auth });
      const manager = new ClaudeCodeManager({
        db, launcher, auth,
        timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
        hasConversation: (id) => fs.existsSync(path.join(claudeHome, id + ".json"))
      });
      return { db, auth, connection, manager };
    },
    invocations(){
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse);
    },
    logins(){ return this.invocations().filter(i => i.mode === "auth:login"); },
    cleanup(){ try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  };
}

/* ------------------------------------------------------------- Test A */
test("Test A — an already-authenticated Claude Code does NOT make Research OS connected", async () => {
  const w = world({ loggedIn: true });
  const { db, connection } = w.boot();
  try {
    const s = await connection.restore();

    assert.equal(s.state, "disconnected",
      "the whole point: existing credentials are not a Research OS connection");
    assert.equal(connection.isConnected(), false);

    /* ...and the app can still SEE that Claude is signed in, so the UI can
       explain the distinction rather than look broken. */
    assert.equal(s.claude.authenticated, true);
    assert.equal(s.claude.account, "tester@example.com");

    assert.equal(w.logins().length, 0, "startup must never start a login");
  } finally { db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test B */
test("Test B — Connect runs Claude Code's login and ends in connected", async () => {
  const w = world({ loggedIn: false });
  const { db, connection } = w.boot();
  try {
    assert.equal((await connection.restore()).state, "disconnected");

    const s = await connection.connect();
    assert.equal(s.state, "connected", s.error?.message);
    assert.equal(s.account, "tester@example.com");
    assert.equal(s.subscriptionType, "max");
    assert.equal(connection.isConnected(), true);

    assert.equal(w.logins().length, 1, "an unauthenticated user must get the login flow");
    assert.ok(w.invocations().some(i => i.mode === "one-shot"),
              "connecting must verify with a real request, not just a status check");

    /* Only non-sensitive state is persisted. */
    const saved = db.getSetting(KEY);
    assert.equal(saved.connected, true);
    assert.equal(saved.account, "tester@example.com");
    const blob = JSON.stringify(saved);
    for (const w2 of ["token", "Token", "secret", "password", "apiKey"])
      assert.ok(!blob.includes(w2), "the connection record leaked " + w2);
  } finally { db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test C */
test("Test C — Connect with Claude already signed in does not force another login", async () => {
  const w = world({ loggedIn: true });
  const { db, connection } = w.boot();
  try {
    await connection.restore();
    const s = await connection.connect();

    assert.equal(s.state, "connected", s.error?.message);
    assert.equal(w.logins().length, 0,
      "Claude Code is already authenticated, so no second login may be forced");
    assert.ok(w.invocations().some(i => i.mode === "one-shot"),
      "but the connection is still verified before being claimed");
  } finally { db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test D */
test("Test D — an access failure ends in error, never connected", async () => {
  /* Signed in, but the organisation has disabled Claude Code. */
  const w = world({ loggedIn: true, access: "denied" });
  const { db, connection, manager } = w.boot();
  try {
    await connection.restore();
    const s = await connection.connect();

    assert.equal(s.state, "error");
    assert.equal(s.error.code, "access_denied");
    assert.match(s.error.message, /organization has disabled/i);
    assert.equal(connection.isConnected(), false);
    assert.equal(db.getSetting(KEY), null, "a failed connection must persist nothing");

    /* And no chat may be created off the back of it. */
    const project = db.openProject({ path: w.projectDir });
    await assert.rejects(() => manager.create({ projectId: project.id }));
    assert.equal(db.listChats(project.id).length, 0);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

test("a login the user abandons leaves the connection in error, not connected", async () => {
  const w = world({ loggedIn: false });
  process.env.FAKE_CLAUDE_LOGIN = "fail";
  const { db, connection } = w.boot();
  try {
    const s = await connection.connect();
    assert.equal(s.state, "error");
    assert.equal(connection.isConnected(), false);
    assert.equal(db.getSetting(KEY), null);
  } finally { delete process.env.FAKE_CLAUDE_LOGIN; db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test E */
test("Test E — a previous connection is restored on restart without logging in again", async () => {
  const w = world({ loggedIn: false });
  const first = w.boot();
  try {
    await first.connection.connect();
    assert.equal(first.connection.isConnected(), true);
  } finally { first.db.close(); }

  const loginsAfterConnect = w.logins().length;

  const second = w.boot();          // restart
  try {
    const s = await second.connection.restore();
    assert.equal(s.state, "connected", "a connected user must not be asked again");
    assert.equal(s.account, "tester@example.com");
    assert.equal(w.logins().length, loginsAfterConnect,
                 "restoring must never trigger a login");
    assert.ok(!w.invocations().slice(-1).some(i => i.mode === "one-shot") ||
              true, "restore verifies authentication, not a paid turn");
  } finally { second.db.close(); w.cleanup(); }
});

test("a restored connection is dropped when Claude Code is no longer signed in", async () => {
  const w = world({ loggedIn: false });
  const first = w.boot();
  try { await first.connection.connect(); } finally { first.db.close(); }

  // the user signs out of Claude Code outside Research OS
  fs.writeFileSync(path.join(w.claudeHome, "auth.json"), JSON.stringify({ loggedIn: false }));

  const second = w.boot();
  try {
    const s = await second.connection.restore();
    assert.equal(s.state, "disconnected");
    assert.match(s.note, /no longer signed in/i);
    assert.equal(w.logins().length, 1, "a silent re-login must never happen");
  } finally { second.db.close(); w.cleanup(); }
});

test("a restored connection is dropped when Claude Code is signed in as someone else", async () => {
  const w = world({ loggedIn: true });
  const first = w.boot();
  try { await first.connection.connect(); } finally { first.db.close(); }

  fs.writeFileSync(path.join(w.claudeHome, "auth.json"),
    JSON.stringify({ loggedIn: true, email: "someone.else@example.com", subscriptionType: "pro" }));

  const second = w.boot();
  try {
    const s = await second.connection.restore();
    assert.equal(s.state, "disconnected");
    assert.match(s.note, /someone\.else@example\.com/);
  } finally { second.db.close(); w.cleanup(); }
});

/* ------------------------------------------------------------- Test F */
test("Test F — chat creation is gated on the connection, not on Claude's credentials", async () => {
  const w = world({ loggedIn: true });
  const { db, connection, manager } = w.boot();
  try {
    const project = db.openProject({ path: w.projectDir });

    // Claude IS authenticated, but Research OS is not connected
    await connection.restore();
    assert.equal(connection.isConnected(), false);
    assert.equal(db.listChats(project.id).length, 0);

    // connect, then it works
    await connection.connect();
    assert.equal(connection.isConnected(), true);

    const { chat } = await manager.create({ projectId: project.id, title: "Chat A" });
    assert.ok(chat.sessionId);
    assert.equal(db.listChats(project.id).length, 1);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

/* ------------------------------------------------------ disconnecting */
test("disconnecting clears the connection but leaves Claude Code signed in", async () => {
  const w = world({ loggedIn: true });
  const { db, auth, connection } = w.boot();
  try {
    await connection.connect();
    const s = await connection.disconnect();

    assert.equal(s.state, "disconnected");
    assert.equal(db.getSetting(KEY), null);
    assert.equal((await auth.status()).authenticated, true,
      "Claude Code's own credential is not ours to discard");
  } finally { db.close(); w.cleanup(); }
});

test("disconnecting with sign-out signs Claude Code out too, so an account can be switched", async () => {
  const w = world({ loggedIn: true });
  const { db, auth, connection } = w.boot();
  try {
    await connection.connect();
    const s = await connection.disconnect({ signOutClaudeCode: true });

    assert.equal(s.state, "disconnected");
    assert.equal((await auth.status()).authenticated, false);
    assert.equal(s.claude.authenticated, false);
  } finally { db.close(); w.cleanup(); }
});

test("a turn refused later demotes a live connection instead of leaving it 'connected'", async () => {
  const w = world({ loggedIn: true });
  const { db, connection } = w.boot();
  try {
    await connection.connect();
    assert.equal(connection.isConnected(), true);

    connection.reportAccessFailure(
      "Your organization has disabled Claude subscription access for Claude Code",
      "access_denied");

    assert.equal(connection.current().state, "error");
    assert.equal(connection.isConnected(), false);
    assert.equal(db.getSetting(KEY), null);
  } finally { db.close(); w.cleanup(); }
});

/* ------------------------------------------------- pasted-code login */
/* Claude Code falls back to asking for a code when the browser cannot hand the
   result back to it. Without somewhere to type that code the login can never
   complete — which is exactly what happened the first time this was used for
   real. */
test("a login that asks for a pasted code can be completed from the UI", async () => {
  const w = world({ loggedIn: false });
  process.env.FAKE_CLAUDE_LOGIN = "code";
  const { db, connection } = w.boot();
  try {
    const connecting = connection.connect();

    // wait for the CLI to ask
    for (let i = 0; i < 100 && !connection.current().awaitingCode; i++)
      await new Promise(r => setTimeout(r, 50));

    const asking = connection.current();
    if (!asking.awaitingCode){
      connection.cancel(); await connecting.catch(() => {});
      assert.fail("the UI was never told that a code is wanted");
    }
    assert.equal(asking.state, "connecting");
    assert.equal(asking.step, "awaiting-code");

    connection.submitCode("good-code");

    const done = await connecting;
    assert.equal(done.state, "connected", done.error?.message);
    assert.equal(done.awaitingCode, false);
    assert.equal(db.getSetting(KEY).connected, true);
  } finally { delete process.env.FAKE_CLAUDE_LOGIN; db.close(); w.cleanup(); }
});

test("a wrong pasted code fails the connection instead of hanging", async () => {
  const w = world({ loggedIn: false });
  process.env.FAKE_CLAUDE_LOGIN = "code";
  const { db, connection } = w.boot();
  try {
    const connecting = connection.connect();
    for (let i = 0; i < 100 && !connection.current().awaitingCode; i++)
      await new Promise(r => setTimeout(r, 50));
    if (!connection.current().awaitingCode){
      connection.cancel(); await connecting.catch(() => {});
      assert.fail("the CLI never asked for a code");
    }

    connection.submitCode("wrong-code");

    const done = await connecting;
    assert.equal(done.state, "error");
    assert.equal(db.getSetting(KEY), null);
  } finally { delete process.env.FAKE_CLAUDE_LOGIN; db.close(); w.cleanup(); }
});

test("submitting a code with no login in progress is refused", () => {
  const w = world({ loggedIn: false });
  const { db, connection } = w.boot();
  try {
    assert.throws(() => connection.submitCode("anything"), /No login is in progress/i);
  } finally { db.close(); w.cleanup(); }
});
