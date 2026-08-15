/* Regression test for the "Claude Code exited (code 1)" chat crash.
 *
 * The bug: Research OS persisted `claude_session_id` the moment a chat was
 * first opened, but Claude Code only writes a conversation to disk once a turn
 * completes. Open a chat, close it without sending anything, reopen — every
 * later launch took the `--resume` branch and exited 1 with
 * "No conversation found with session ID: …". The chat was permanently dead,
 * including for a message as simple as "hey".
 *
 * Drives REAL Claude Code, so it is not part of `npm test`:
 *     node test/e2e-resume.js
 *
 * Everything happens in a temp directory. No user file is read or written.
 */
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { open, close, api, describeNode } = require("../electron/db.js");
const { Orchestrator } = require("../electron/claude/orchestrator.js");
const { locateClaude, isMissingConversation } = require("../electron/claude/session.js");

let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++;
  console.log((c ? "  PASS  " : "> FAIL  ") + n + (c || !d ? "" : "\n           " + d)); };

const MODEL = process.env.E2E_MODEL || "claude-opus-5";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-resume-e2e-"));
const dbFile = path.join(root, "research.db");
const home = path.join(root, "home");
fs.mkdirSync(home, { recursive: true });

(async () => {
  /* ---- pure unit checks, no Claude needed ------------------------- */
  ok("missing-conversation stderr is recognised",
     isMissingConversation("No conversation found with session ID: abc\n"));
  ok("unrelated stderr is not mistaken for it",
     !isMissingConversation("Error: something else entirely"));
  ok("empty stderr is not mistaken for it", !isMissingConversation(""));

  const exe = locateClaude();
  if (!exe){ console.log("\nSKIP: Claude Code not found; ran unit checks only.");
             console.log(`\n${pass} passed, ${fail} failed\n`); process.exit(fail ? 1 : 0); }

  open(dbFile);
  const project = api.createProject({ name: "Resume Regression", context: {
    objective: { value: "Verify a chat survives being opened before its first message." } } });
  const marker = api.createNode({ projectId: project.id, type: "finding", title: "Marker",
    context: { description: { value: "RESUME_MARKER_ZETA: the fixture finding." } } });
  const chat = api.createNode({ projectId: project.id, type: "chat", title: "Regression chat",
    model: MODEL, context: { description: { value: "Chat used by the resume regression test." } } });
  api.selectContext({ chatId: chat.id, nodeId: marker.id });

  const events = [];
  const orch = new Orchestrator({
    api, describeNode, dbPath: dbFile, homeDir: home,
    configDir: path.join(root, "cfg"),
    emit: (ch, payload) => events.push({ ch, ...payload })
  });

  const waitForResult = (timeout = 240000) => new Promise((res, rej) => {
    const before = events.filter(e => e.type === "result").length;
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (events.filter(e => e.type === "result").length > before){ clearInterval(iv); res(); }
      else if (Date.now() - t0 > timeout){ clearInterval(iv); rej(new Error("timed out")); }
    }, 300);
  });

  /* ---- reproduce the exact broken state --------------------------- */
  console.log("\n-- reproducing: open a chat, send nothing, close it --");
  const first = await orch.open(chat.id);
  ok("first open starts a session", first.running === true);
  const sessionId = api.getNode(chat.id).claudeSessionId;
  ok("session id is persisted immediately", !!sessionId, String(sessionId));
  await orch.close(chat.id);
  ok("closed without ever sending a message", true);

  /* Claude Code has written nothing for this id — this is precisely the state
     that used to make every later launch exit 1. */

  console.log("\n-- the failing case: reopen and send \"hey\" --");
  await orch.send(chat.id, "hey");
  try { await waitForResult(); } catch (e){ ok("turn completed", false, e.message); }

  const msgs = api.listMessages({ nodeId: chat.id, limit: 50 });
  const assistant = msgs.filter(m => m.role === "assistant");
  ok("\"hey\" produced an assistant reply", assistant.length >= 1,
     JSON.stringify(msgs.map(m => m.role + ":" + m.content.slice(0, 40))));
  ok("the user's message was kept", msgs.some(m => m.role === "user" && m.content === "hey"));
  ok("no dead-end exit was surfaced to the UI",
     !events.some(e => e.type === "exit" && e.code === 1 && !e.recovered),
     JSON.stringify(events.filter(e => e.type === "exit")));
  ok("the chat kept its original session id",
     api.getNode(chat.id).claudeSessionId === sessionId);

  const restarted = events.filter(e => e.type === "session-restarted");
  ok("the stale resume was recovered rather than reported",
     restarted.length >= 1, JSON.stringify(restarted));
  ok("recovery replayed the pending message", restarted[0]?.replayed === true);
  ok("recovery is recorded in the timeline",
     api.timeline({ projectId: project.id, limit: 200 })
        .some(e => e.kind === "claude_session_restarted"));

  /* ---- second message on the same session ------------------------- */
  console.log("\n-- second message --");
  await orch.send(chat.id, "Reply with exactly: SECOND");
  try { await waitForResult(); } catch (e){ ok("second turn completed", false, e.message); }
  const after2 = api.listMessages({ nodeId: chat.id, limit: 50 });
  ok("a second message also gets a reply",
     after2.filter(m => m.role === "assistant").length >= 2,
     `${after2.filter(m => m.role === "assistant").length} assistant messages`);

  /* ---- MCP still reachable ---------------------------------------- */
  console.log("\n-- MCP context --");
  await orch.send(chat.id,
    "Use research_get_selected_context and quote the description of each selected node verbatim.");
  try { await waitForResult(); } catch (e){ ok("MCP turn completed", false, e.message); }
  const all = api.listMessages({ nodeId: chat.id, limit: 80 })
                 .filter(m => m.role === "assistant").map(m => m.content).join("\n");
  ok("Claude reached Research OS context over MCP", all.includes("RESUME_MARKER_ZETA"),
     all.slice(-300));

  /* ---- close, reopen: a real resume must still work --------------- */
  console.log("\n-- close, reopen, genuine resume --");
  await orch.close(chat.id);
  const reopened = await orch.open(chat.id);
  ok("reopen succeeds", reopened.running === true);
  ok("same session id after reopen", reopened.claudeSessionId === sessionId);
  await orch.send(chat.id, "What was the exact marker string I asked about? Reply with only that string.");
  try { await waitForResult(); } catch (e){ ok("resumed turn completed", false, e.message); }
  const last = api.listMessages({ nodeId: chat.id, limit: 100 })
                  .filter(m => m.role === "assistant").at(-1)?.content ?? "";
  ok("a genuinely committed session still resumes", last.includes("RESUME_MARKER_ZETA"),
     last.slice(0, 200));

  ok("messages survived every restart",
     api.listMessages({ nodeId: chat.id, limit: 100 }).length >= 8,
     `${api.listMessages({ nodeId: chat.id, limit: 100 }).length} messages`);

  await orch.shutdown();
  close();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error("E2E ERROR:", err); process.exit(1); });
