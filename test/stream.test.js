"use strict";
/* The live half: stream-json.
 *
 * The previous implementation kept only init / assistant-text / result and
 * dropped the `user` frames entirely — which is where `tool_use_result` lives,
 * and therefore where all file provenance lives. These tests hold that fixed.
 *
 * Measured against the session log during the investigation: the stream's
 * `tool_use_result` is the same payload the log stores as `toolUseResult`, so
 * provenance can be built live without reading Claude's private store.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ClaudeProcess, waitForResult } = require("../app/main/claude/session");
const { ClaudeCodeManager } = require("../app/main/claude/manager");
const { open } = require("../app/main/db");
const { fileRelations } = require("../app/main/claude/tools");

const FAKE = path.join(__dirname, "fake-claude.js");

function world(){
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-stream-"));
  const claudeHome = path.join(root, "claude-home");
  const projectDir = path.join(root, "Project");
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.FAKE_CLAUDE_HOME = claudeHome;
  delete process.env.FAKE_CLAUDE_LOG;
  delete process.env.FAKE_CLAUDE_ACCESS;
  fs.writeFileSync(path.join(claudeHome, "auth.json"),
    JSON.stringify({ loggedIn: true, email: "t@example.com", subscriptionType: "max" }));
  return {
    root, claudeHome, projectDir,
    dbPath: path.join(root, "ros.db"),
    launcher: { command: process.execPath, baseArgs: [FAKE], useShell: false },
    cleanup(){ try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }
  };
}

test("the stream parser surfaces tool calls and tool results", async () => {
  const w = world();
  const proc = new ClaudeProcess({
    launcher: w.launcher, sessionId: "11111111-1111-1111-1111-111111111111",
    cwd: w.projectDir, mode: "new"
  });
  const toolUses = [], toolResults = [], messages = [];
  proc.on("tool-use", d => toolUses.push(d));
  proc.on("tool-result", d => toolResults.push(d));
  proc.on("message", d => messages.push(d));
  proc.start();

  try {
    proc.send("please USE_TOOLS now");
    await waitForResult(proc, { timeoutMs: 10_000 });

    assert.equal(toolUses.length, 2, "both tool calls must be reported");
    assert.equal(toolUses[0].toolName, "Write");
    assert.ok(toolUses[0].toolCallId, "the tool call id is carried through");
    assert.ok(toolUses[0].input.file_path, "arguments are structured, not scraped from text");

    assert.equal(toolResults.length, 2, "the user frames must not be dropped");
    assert.equal(toolResults[0].isError, false);
    assert.equal(toolResults[0].result.type, "create",
                 "the stream carries the same structured payload as the session log");
    assert.equal(toolResults[1].isError, true);
    assert.equal(typeof toolResults[1].result, "string",
                 "a failed tool returns a string — the trap this must expose");

    assert.ok(messages.some(m => m.messageId === "m-tools"));
  } finally { await proc.stop({ graceMs: 2000 }); w.cleanup(); }
});

test("the result frame keeps usage, cost and permission denials", async () => {
  const w = world();
  const proc = new ClaudeProcess({
    launcher: w.launcher, sessionId: "22222222-2222-2222-2222-222222222222",
    cwd: w.projectDir, mode: "new"
  });
  proc.start();
  try {
    proc.send("hello");
    const result = await waitForResult(proc, { timeoutMs: 10_000 });
    assert.equal(result.isError, false);
    assert.ok("permissionDenials" in result, "denials must be surfaced, not swallowed");
    assert.ok("usage" in result);
  } finally { await proc.stop({ graceMs: 2000 }); w.cleanup(); }
});

test("live activity builds file provenance without reading the session log", async () => {
  const w = world();
  const db = open(w.dbPath);
  const manager = new ClaudeCodeManager({
    db, launcher: w.launcher,
    timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
    hasConversation: (id) => fs.existsSync(path.join(w.claudeHome, id + ".json"))
  });
  try {
    const project = db.openProject({ path: w.projectDir });
    const { chat } = await manager.create({ projectId: project.id, title: "Chat A" });

    await manager.open(chat.id);
    await manager.send(chat.id, "go on, USE_TOOLS");

    const events = manager.activity(chat.id);
    assert.equal(events.length, 2, "both tool events are captured live");

    const write = events.find(e => e.toolName === "Write");
    assert.equal(write.isError, false);
    assert.equal(write.file.operation, "CREATE",
                 "create vs update comes from the result, live as well as historically");

    const failed = events.find(e => e.toolName === "Edit");
    assert.equal(failed.isError, true);
    assert.equal(failed.structured, null);
    assert.equal(failed.file.operation, null, "a failed tool invents no provenance");

    const rel = fileRelations(events);
    assert.equal(rel.created.length, 1);
    assert.equal(rel.modified.length, 0, "the failed Edit must not appear as a modification");
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});

test("nothing about the conversation is written to the Research OS database", async () => {
  const w = world();
  const db = open(w.dbPath);
  const manager = new ClaudeCodeManager({
    db, launcher: w.launcher,
    timeouts: { turnMs: 10_000, settleMs: 400, stopMs: 3_000 },
    hasConversation: (id) => fs.existsSync(path.join(w.claudeHome, id + ".json"))
  });
  try {
    const project = db.openProject({ path: w.projectDir });
    const { chat } = await manager.create({ projectId: project.id, title: "Chat A" });
    await manager.open(chat.id);
    await manager.send(chat.id, "USE_TOOLS please");

    /* Claude's session remains the source of truth: the chat row holds an id
       and a directory, and there is no message or tool table to drift. */
    const tables = db.raw.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.deepEqual(tables.sort().filter(t => !t.startsWith("sqlite_")),
                     ["chat", "project", "setting"]);

    const row = db.getChat(chat.id);
    assert.deepEqual(Object.keys(row).sort(),
      ["createdAt","cwd","id","projectId","provider","sessionId","title","x","y"]);
  } finally { await manager.shutdown(); db.close(); w.cleanup(); }
});
