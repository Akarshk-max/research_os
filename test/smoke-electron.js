"use strict";
/* Electron smoke test: drives the REAL app through the REAL preload bridge.
 *
 * Non-interactive: it never presses Connect, so no browser opens. The
 * connection flow itself is covered by test/smoke-auth-flow.js.
 *
 *   node test/smoke-electron.js
 *
 * The unit suite covers the session model and e2e-phase1 covers Claude. This
 * covers the layer neither can reach: BrowserWindow, contextBridge and IPC.
 * It attaches to the running window over the DevTools protocol and calls
 * window.ros.* exactly as the UI does — so a broken channel name or a preload
 * that failed to load shows up here rather than in a hand test.
 *
 * It uses its own database file (RESEARCH_OS_DB) and removes it afterwards, so
 * it never touches your real workspace. Requires `npm run build` first.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = 9333;
let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond){ pass++; console.log("  ok   " + label); }
  else { fail++; console.log("  FAIL " + label + (detail ? "  -> " + detail : "")); }
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function target(){
  for (let i = 0; i < 60; i++){
    try {
      const res = await fetch("http://127.0.0.1:" + PORT + "/json/list");
      const list = await res.json();
      const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(500);
  }
  throw new Error("The Electron window never exposed a DevTools target.");
}

/* A minimal CDP client: connect, Runtime.evaluate, done. */
function connect(url){
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    let id = 0;
    ws.addEventListener("open", () => resolve({
      eval(expression){
        return new Promise((res, rej) => {
          const msgId = ++id;
          pending.set(msgId, { res, rej });
          ws.send(JSON.stringify({ id: msgId, method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true } }));
        });
      },
      close(){ try { ws.close(); } catch {} }
    }));
    ws.addEventListener("error", (e) => reject(new Error("CDP connection failed: " + (e.message || "unknown"))));
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) return p.rej(new Error(msg.error.message));
      const r = msg.result;
      if (r.exceptionDetails)
        return p.rej(new Error(r.exceptionDetails.exception?.description || "evaluation threw"));
      p.res(r.result?.value);
    });
  });
}

async function main(){
  if (!fs.existsSync(path.join(__dirname, "..", "dist", "index.html"))){
    console.error("Run `npm run build` first — this drives the built renderer.");
    process.exit(2);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-smoke-"));
  const projectDir = path.join(root, "SmokeProject");
  const dbPath = path.join(root, "smoke.db");
  fs.mkdirSync(projectDir, { recursive: true });

  /* Seeded here rather than through the app: choosing a project is a native
     directory dialog, and the renderer deliberately has no way to name a path
     the user did not pick. Seeding the database keeps that property intact
     instead of adding a test-only hole in the bridge. */
  const seedDb = require("../app/main/db").open(dbPath);
  const seededProject = seedDb.openProject({ path: projectDir, name: "SmokeProject" });

  /* A chat plus a Claude session log for it, so the reconstruction APIs can be
     driven through the real bridge without needing a live Claude turn. The log
     goes in a throwaway CLAUDE_CONFIG_DIR — the real store is never touched. */
  const claudeConfig = path.join(root, "claude-config");
  const SEED_SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const { encodeCwd } = require("../app/main/claude/reader");
  const logDir = path.join(claudeConfig, "projects", encodeCwd(projectDir));
  fs.mkdirSync(logDir, { recursive: true });
  const madeFile = path.join(projectDir, "made.txt");
  const seedRecords = [
    { type: "user", uuid: "s1", parentUuid: null, sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "user", content: "Create a file called made.txt" } },
    { type: "assistant", uuid: "s2", parentUuid: "s1", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { id: "m1", role: "assistant", model: "claude-fable-5",
                 content: [{ type: "tool_use", id: "t1", name: "Write",
                             input: { file_path: madeFile, content: "hi" } }] } },
    { type: "user", uuid: "s3", parentUuid: "s2", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1",
                                           content: "ok", is_error: false }] },
      toolUseResult: { type: "create", filePath: madeFile, content: "hi",
                       structuredPatch: [], originalFile: null, userModified: false } },
    { type: "assistant", uuid: "s4", parentUuid: "s3", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Created it." }] } },
    { type: "last-prompt", sessionId: SEED_SESSION, leafUuid: "s4",
      lastPrompt: "Create a file called made.txt" },
    { type: "ai-title", sessionId: SEED_SESSION, aiTitle: "Create made.txt" }
  ];
  fs.writeFileSync(path.join(logDir, SEED_SESSION + ".jsonl"),
                   seedRecords.map(r => JSON.stringify(r)).join("\n") + "\n");
  const seededChat = seedDb.insertChat({
    id: "ch_seed", projectId: seededProject.id, title: "Chat 1",
    provider: "claude-code", sessionId: SEED_SESSION, cwd: projectDir, x: 20, y: 20 });
  seedDb.close();

  const electron = path.join(__dirname, "..", "node_modules", "electron", "dist", "electron.exe");
  const exe = fs.existsSync(electron) ? electron : require("electron");

  console.log("launching Electron…");
  const app = spawn(exe, [path.join(__dirname, ".."), "--remote-debugging-port=" + PORT], {
    env: { ...process.env, RESEARCH_OS_DB: dbPath, CLAUDE_CONFIG_DIR: claudeConfig },
    stdio: ["ignore", "pipe", "pipe"]
  });
  app.stdout.on("data", d => process.stdout.write("  [app] " + d));
  app.stderr.on("data", d => {
    const s = String(d);
    if (!/DevTools listening|Autofill|GPU|gpu_|Passthrough|dxdiag/i.test(s))
      process.stdout.write("  [app:err] " + s);
  });

  let cdp = null;
  try {
    const page = await target();
    cdp = await connect(page.webSocketDebuggerUrl);

    check("the preload bridge is exposed",
          await cdp.eval("typeof window.ros") === "object");
    check("the renderer rendered",
          /Research OS/.test(await cdp.eval("document.body.innerText") || ""));

    const claude = await cdp.eval("window.ros.claude.locate()");
    check("the renderer can see Claude Code", claude && claude.found === true, JSON.stringify(claude));

    const projects = await cdp.eval("window.ros.projects.list()");
    check("the seeded project is visible over IPC",
          Array.isArray(projects) && projects.length === 1 &&
          projects[0].path === path.resolve(projectDir),
          JSON.stringify(projects));

    /* --------------------------------------------------- connection over IPC */
    const conn = await cdp.eval("window.ros.connection.restore()");
    check("the connection state reaches the renderer", !!conn, JSON.stringify(conn));
    check("Research OS starts DISCONNECTED",
          conn?.state === "disconnected",
          "state was " + conn?.state + " — existing Claude credentials must not auto-connect");
    check("no credential crosses the bridge",
          !/accessToken|refreshToken|sk-ant|apiKey/.test(JSON.stringify(conn)));
    console.log("  claude signed in: " + conn?.claude?.authenticated +
                (conn?.claude?.account ? " (" + conn.claude.account + ")" : ""));
    if (conn?.note) console.log("  note: " + conn.note);

    const text2 = await cdp.eval("document.body.innerText");
    check("the UI says Not connected", /Not connected/i.test(text2 || ""), (text2||"").slice(0,140));
    check("and offers Connect Claude Code", /Connect Claude Code/i.test(text2 || ""));

    /* --------------------------------- the chat gate, before connecting */
    console.log("\n  attempting + Chat while disconnected…");
    const pid = JSON.stringify(seededProject.id);
    const refused = await cdp.eval(
      "window.ros.chats.create({ projectId: " + pid + ", title: 'Smoke A' })" +
      ".then(c => ({ ok: true, chat: c.chat }), e => ({ ok: false, message: e.message, code: e.code }))");
    check("creating a chat is refused while disconnected", refused?.ok === false,
          JSON.stringify(refused).slice(0, 160));
    check("and refused for the right reason", refused?.code === "not_connected", String(refused?.code));
    check("the message tells the user what to do",
          /Connect Claude Code/i.test(refused?.message || ""), refused?.message);

    const after = await cdp.eval("window.ros.chats.list({ projectId: " + pid + " })");
    check("no NEW chat node was created",
          Array.isArray(after) && after.length === 1 && after[0].id === "ch_seed",
          "only the seeded chat should remain: " + JSON.stringify(after.map(c => c.id)));

    /* ------------------------- reconstruction, through the real bridge */
    console.log("\n  reading the Claude session back through IPC…");
    const convo = await cdp.eval(
      "window.ros.chats.conversation({ chatId: 'ch_seed' })");
    check("the conversation is reconstructed over IPC", convo?.available === true,
          JSON.stringify(convo).slice(0, 160));
    check("the title comes from Claude's own ai-title",
          convo?.title === "Create made.txt" && convo?.titleSource === "ai-title",
          convo?.title + " / " + convo?.titleSource);
    check("ordering follows parentUuid, not the descending timestamps",
          convo?.messages?.[0]?.uuid === "s1", convo?.messages?.[0]?.uuid);
    check("exactly one live branch", (convo?.branches || []).filter(b => b.active).length === 1);

    check("no raw tool payload crosses the bridge",
          !JSON.stringify(convo).includes('"structured"'),
          "results must be summarised, not shipped whole");

    const activity = await cdp.eval("window.ros.chats.activity({ chatId: 'ch_seed' })");
    check("tool activity is available over IPC", (activity?.events || []).length === 1,
          JSON.stringify(activity).slice(0, 140));
    check("the tool name and call id survive",
          activity?.events?.[0]?.toolName === "Write" && !!activity?.events?.[0]?.toolCallId);

    const fileView = await cdp.eval("window.ros.chats.files({ chatId: 'ch_seed' })");
    check("file provenance is available over IPC", fileView?.available === true);
    check("Write with type=create is reported as CREATED",
          (fileView?.created || []).length === 1 &&
          fileView.created[0].path.endsWith("made.txt"),
          JSON.stringify(fileView?.created));
    check("nothing is falsely reported as modified", (fileView?.modified || []).length === 0);

    const titleOnly = await cdp.eval("window.ros.chats.titleOf({ chatId: 'ch_seed' })");
    check("the title endpoint agrees", titleOnly?.title === "Create made.txt");

    /* ---- the canonical session: the renderer's only session model ---- */
    const canon = await cdp.eval("window.ros.chats.session({ chatId: 'ch_seed' })");
    check("chats:session returns a canonical session",
          !!canon && !!canon.identity && !!canon.metadata && Array.isArray(canon.timeline),
          JSON.stringify(Object.keys(canon || {})));
    check("canonical identity names the chat and session",
          canon?.identity?.chatId === "ch_seed" && typeof canon?.identity?.sessionId === "string");
    check("canonical title comes from Claude's own session",
          canon?.metadata?.title === "Create made.txt", canon?.metadata?.title);
    check("every timeline event carries a uuid and a state",
          canon.timeline.length > 0 &&
          canon.timeline.every(e => typeof e.uuid === "string" && typeof e.state === "string"));
    check("timeline uuids are unique — no duplicated events",
          new Set(canon.timeline.map(e => e.uuid)).size === canon.timeline.length);
    check("tools are keyed once per tool_use id",
          new Set(canon.tools.map(t => t.toolUseId)).size === canon.tools.length,
          JSON.stringify(canon.tools.map(t => t.toolUseId)));
    check("file provenance survives into the canonical session",
          (canon.files?.created || []).length === 1);
    check("a revision is present and positive", canon.revision >= 1, String(canon.revision));

    /* Rebuilding unchanged state must not move the revision. */
    const again = await cdp.eval("window.ros.chats.session({ chatId: 'ch_seed' })");
    check("an unchanged session keeps its revision", again.revision === canon.revision,
          canon.revision + " -> " + again.revision);
    check("an unchanged session keeps its content hash", again.contentHash === canon.contentHash);

    /* The bridge must expose the subscription and it must be a function. */
    const subOk = await cdp.eval(
      "(() => { const off = window.ros.chats.onSessionUpdated(() => {}); " +
      "const ok = typeof off === 'function'; off(); return ok; })()");
    check("session:updated is subscribable and returns an unsubscribe", subOk === true);

    /* Context isolation must still hold. */
    const isolated = await cdp.eval(
      "({ node: typeof require, proc: typeof process, fs: !!(window.ros && window.ros.fs) })");
    check("the renderer still has no Node, process or filesystem access",
          isolated?.node === "undefined" && isolated?.proc === "undefined" && isolated?.fs === false,
          JSON.stringify(isolated));

    /* No absolute Claude config path may ride along in the payload. */
    const leak = await cdp.eval(
      "window.ros.chats.session({ chatId: 'ch_seed' }).then(s => JSON.stringify(s).includes('.claude'))");
    check("the canonical session leaks no Claude config path", leak === false);

    /* Errors must arrive as rejections carrying their classification, not as
       silently swallowed values. */
    const raised = await cdp.eval(
      "window.ros.chats.open({ chatId: 'ch_does_not_exist' }).then(() => null, e => e.message)");
    check("a failed call rejects with its reason", /No such chat/i.test(raised || ""), String(raised));

  } finally {
    cdp?.close();
    app.kill();
    await sleep(500);
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}

main().catch((err) => { console.error("\nharness error:", err); process.exit(1); });
