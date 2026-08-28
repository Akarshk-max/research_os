"use strict";
/* Phase 1 against the REAL Claude Code binary.
 *
 *   node test/e2e-phase1.js
 *
 * Kept out of `npm test` because it drives real sessions and spends a little
 * of your Claude subscription: three chats are created (one short turn each)
 * and three are resumed and asked one question. Everything runs in a temporary
 * project directory.
 *
 * Note: Claude keeps its own conversations under ~/.claude/projects. This test
 * does not delete them — that is the user's data, not ours.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const { open } = require("../app/main/db");
const { locateClaude, conversationOnDisk } = require("../app/main/claude/locate");
const { ClaudeCodeManager, RECALL_PROMPT } = require("../app/main/claude/manager");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let pass = 0, fail = 0, skipped = 0;
function check(label, cond, detail){
  if (cond){ pass++; console.log("  ok   " + label); }
  else { fail++; console.log("  FAIL " + label + (detail ? "  -> " + detail : "")); }
}

/* Some checks need Claude to actually answer. If the account cannot run turns
   — an expired login, or an organisation that has disabled Claude Code
   subscription access — those checks are reported as UNVERIFIED rather than
   passed or failed. Session identity is still checked in full, because
   creating and resuming a session does not depend on the model replying. */
function skip(label, why){
  skipped++;
  console.log("  SKIP " + label + "  -> " + why);
}

const looksBlocked = (msg) =>
  /disabled|not authenticated|log ?in|unauthor|invalid api key|403|credit balance|quota/i
    .test(String(msg || ""));

const step = (s) => console.log("\n" + s);

async function main(){
  const launcher = locateClaude();
  if (!launcher){
    console.error("Claude Code was not found. Install it, or set RESEARCH_OS_CLAUDE_PATH.");
    process.exit(2);
  }
  console.log("Claude Code: " + launcher.command + "  (" + launcher.source + ")");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-e2e-"));
  const projectDir = path.join(root, "MyResearchProject");
  fs.mkdirSync(projectDir, { recursive: true });
  const dbPath = path.join(root, "researchos.db");

  const boot = () => {
    const db = open(dbPath);
    return { db, manager: new ClaudeCodeManager({ db, launcher }) };
  };

  /* ---------------------------------------------------------- session 1 */
  step("Test 1 — project");
  let first = boot();
  const project = first.db.openProject({ path: projectDir });
  check("project path is the real directory", project.path === path.resolve(projectDir), project.path);

  step("Tests 2 & 3 — create three chats, each a real Claude Code session");
  const created = [];
  let turnsBlocked = null;
  for (const title of ["Chat A", "Chat B", "Chat C"]){
    const t0 = Date.now();
    const { chat, conversationOnDisk: onDisk, initTurn } =
      await first.manager.create({ projectId: project.id, title });
    created.push(chat);
    console.log("  created " + title + " -> " + chat.sessionId + "  (" + (Date.now() - t0) + "ms)");
    check(title + ": session id is a UUID", UUID.test(chat.sessionId), chat.sessionId);
    check(title + ": working directory is the project", chat.cwd === path.resolve(projectDir), chat.cwd);
    check(title + ": conversation committed to disk", onDisk === true, String(onDisk));
    if (!initTurn.ok && looksBlocked(initTurn.error)) turnsBlocked = initTurn.error;
    else check(title + ": the first turn answered", initTurn.ok, initTurn.error);
  }
  if (turnsBlocked){
    console.log("\n  !! Claude Code cannot run turns on this machine:");
    console.log("     " + turnsBlocked);
    console.log("     Sessions are still created and resumed; only the replies are blocked.");
  }
  const ids = new Set(created.map(c => c.sessionId));
  check("three chats own three different sessions", ids.size === 3, [...ids].join(", "));

  step("Restart — closing Research OS");
  await first.manager.shutdown();
  first.db.close();
  first = null;

  /* ---------------------------------------------------------- session 2 */
  step("Test 5 — reopening Research OS against the same database");
  const second = boot();
  const projects = second.db.listProjects();
  check("the project survived the restart", projects.length === 1 && projects[0].path === path.resolve(projectDir));
  const chats = second.db.listChats(projects[0].id);
  check("all three chat nodes survived", chats.length === 3, "found " + chats.length);
  check("the chat -> session mapping is unchanged",
        chats.map(c => c.sessionId).join() === created.map(c => c.sessionId).join());

  step("Tests 4 & 6 — each node resumes its own session, and only its own");
  for (const chat of chats){
    const status = await second.manager.open(chat.id);
    check(chat.title + ": resumed", status.running === true && status.sessionId === chat.sessionId);

    if (turnsBlocked){
      skip(chat.title + ": recalls its own chat id", "Claude cannot answer on this account");
      continue;
    }
    const answer = await second.manager.send(chat.id, RECALL_PROMPT);
    const said = (answer.text || "").trim();
    check(chat.title + ": the resumed session remembers it is " + chat.id,
          said.includes(chat.id), "answered: " + said.slice(0, 120));

    const others = chats.filter(c => c.id !== chat.id);
    check(chat.title + ": did not answer with another chat's id",
          !others.some(o => said.includes(o.id)), said.slice(0, 120));
  }
  check("every session is still mapped to exactly one chat",
        new Set(chats.map(c => c.sessionId)).size === chats.length);

  step("Failure path — a session Claude does not have is reported, not replaced");
  const ghostSession = randomUUID();
  second.db.insertChat({ id: "ch_ghost", projectId: projects[0].id, title: "Ghost",
                         sessionId: ghostSession, cwd: projectDir });
  check("the ghost session really is unknown to Claude", conversationOnDisk(ghostSession) === false);
  let raised = null;
  try { await second.manager.open("ch_ghost"); } catch (err){ raised = err; }
  check("opening it raises a clear error", !!raised && raised.code === "missing_conversation",
        raised ? raised.message : "no error was raised");
  check("no replacement session was created",
        second.db.getChat("ch_ghost").sessionId === ghostSession);

  await second.manager.shutdown();
  second.db.close();
  fs.rmSync(root, { recursive: true, force: true });

  console.log("\n" + pass + " passed, " + fail + " failed, " + skipped + " unverified");
  process.exit(fail ? 1 : 0);
}

main().catch((err) => { console.error("\nharness error:", err); process.exit(1); });
