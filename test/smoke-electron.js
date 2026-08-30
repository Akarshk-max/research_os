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
    /* A search and a command, so the Activity tab has something real to
       render — and so the boundary against Files stays under test. */
    { type: "assistant", uuid: "s5", parentUuid: "s4", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:04.000Z",
      message: { id: "m3", role: "assistant", content: [{ type: "tool_use", id: "t2",
                 name: "Glob", input: { pattern: "**/*.txt" } }] } },
    { type: "user", uuid: "s6", parentUuid: "s5", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:05.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2",
                                           content: "ok", is_error: false }] },
      toolUseResult: { filenames: [madeFile, path.join(projectDir, "other.txt")],
                       numFiles: 2, totalMatches: 2, truncated: false } },
    { type: "assistant", uuid: "s7", parentUuid: "s6", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:06.000Z",
      message: { id: "m4", role: "assistant", content: [{ type: "tool_use", id: "t3",
                 name: "Bash", input: { command: "rm -f " + madeFile + " && echo done" } }] } },
    { type: "user", uuid: "s8", parentUuid: "s7", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:07.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3",
                                           content: "done", is_error: false }] },
      toolUseResult: { stdout: "done", stderr: "", interrupted: false, isImage: false } },
    /* A file read, a search, and a failure — so the Thread is exercised with
       every kind of argument it has to present: a path, a pattern, a command,
       and a tool that is none of those. */
    { type: "assistant", uuid: "s9", parentUuid: "s8", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:08.000Z",
      /* TWO tool calls in ONE assistant message — the parallel case must stay
         one turn carrying two tools, never two assistant turns. */
      message: { id: "m5", role: "assistant", content: [
                 { type: "tool_use", id: "t4", name: "Read", input: { file_path: madeFile } },
                 { type: "tool_use", id: "t5", name: "Grep",
                   input: { pattern: "authenticate", path: projectDir,
                            output_mode: "content" } }] } },
    { type: "user", uuid: "s10", parentUuid: "s9", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:09.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t4",
                                           content: "ok", is_error: false }] },
      toolUseResult: { type: "text", file: { filePath: madeFile, numLines: 14 } } },
    { type: "user", uuid: "s11", parentUuid: "s10", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:11.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t5",
                                           content: "ok", is_error: false }] },
      toolUseResult: { mode: "content", numFiles: 0, filenames: [], numLines: 7 } },
    /* Deliberately a tool that is neither a file, a search nor a command: it
       proves the generic card renders AND that a failure is visible, without
       touching file provenance. */
    { type: "assistant", uuid: "s12", parentUuid: "s11", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:12.000Z",
      message: { id: "m7", role: "assistant", content: [{ type: "tool_use", id: "t6",
                 name: "WebFetch", input: { url: "https://example.invalid/docs" } }] } },
    { type: "user", uuid: "s13", parentUuid: "s12", sessionId: SEED_SESSION, cwd: projectDir,
      timestamp: "2026-01-01T00:00:13.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t6",
                                           content: "error", is_error: true }] },
      toolUseResult: "Error: could not resolve host" },
    { type: "last-prompt", sessionId: SEED_SESSION, leafUuid: "s13",
      lastPrompt: "Create a file called made.txt" },
    { type: "ai-title", sessionId: SEED_SESSION, aiTitle: "Create made.txt" }
  ];
  fs.writeFileSync(path.join(logDir, SEED_SESSION + ".jsonl"),
                   seedRecords.map(r => JSON.stringify(r)).join("\n") + "\n");
  const seededChat = seedDb.insertChat({
    id: "ch_seed", projectId: seededProject.id, title: "Chat 1",
    provider: "claude-code", sessionId: SEED_SESSION, cwd: projectDir, x: 20, y: 20 });

  /* A second node, so the canvas is exercised with more than one session. One
     store serves both: each node shows its OWN Claude title, and opening one
     panel must not show the other's thread. */
  const SECOND_SESSION = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(path.join(logDir, SECOND_SESSION + ".jsonl"),
    [{ type: "user", uuid: "q1", parentUuid: null, sessionId: SECOND_SESSION,
       cwd: projectDir, timestamp: "2026-01-02T00:00:00.000Z",
       message: { role: "user", content: "Count the tests" } },
     { type: "assistant", uuid: "q2", parentUuid: "q1", sessionId: SECOND_SESSION,
       cwd: projectDir, timestamp: "2026-01-02T00:00:01.000Z",
       message: { id: "n1", role: "assistant",
                  content: [{ type: "text", text: "There are twelve." }] } },
     { type: "ai-title", sessionId: SECOND_SESSION, aiTitle: "Count the tests" }
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
  seedDb.insertChat({
    id: "ch_second", projectId: seededProject.id, title: "Chat 2",
    provider: "claude-code", sessionId: SECOND_SESSION, cwd: projectDir, x: 300, y: 20 });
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
          Array.isArray(after) &&
          JSON.stringify(after.map(c => c.id)) === JSON.stringify(["ch_seed", "ch_second"]),
          "only the seeded chats should remain: " + JSON.stringify(after.map(c => c.id)));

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
    /* the seed runs six tools: Write, Glob, Bash, Read, Grep and a failed WebFetch */
    check("tool activity is available over IPC", (activity?.events || []).length === 6,
          "events=" + (activity?.events || []).length);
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
    /* Commands are a sibling of files, not a kind of file provenance: the log
       records the command and its exit code, never which files it touched. */
    check("canonical.commands is a top-level category",
          Array.isArray(canon.commands), JSON.stringify(Object.keys(canon || {})));
    check("canonical.files.executed is gone",
          canon.files?.executed === undefined,
          JSON.stringify(Object.keys(canon.files || {})));
    check("every command names its tool and carries a status",
          canon.commands.every(c => typeof c.toolName === "string" &&
                                    typeof c.status === "string"),
          JSON.stringify(canon.commands.map(c => c.toolName)));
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

    /* ---- the continuous thread, driven through the real DOM ---- */
    /* A tiny poller in the page: React renders asynchronously, so every DOM
       assertion waits for the element rather than for a fixed delay. */
    const PAGE_HELPERS = `
      window.__wait = (sel, ms = 8000) => new Promise((res, rej) => {
        const t0 = Date.now();
        const tick = () => {
          const el = document.querySelector(sel);
          if (el) return res(el);
          if (Date.now() - t0 > ms) return rej(new Error("timeout waiting for " + sel));
          setTimeout(tick, 50);
        };
        tick();
      });
      window.__click = (el) => el.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      window.__down = (el) => el.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
      true;`;
    await cdp.eval(PAGE_HELPERS);

    const opened = await cdp.eval(`(async () => {
      const row = await window.__wait(".recent .row");
      window.__click(row);
      const node = await window.__wait(".node");
      window.__down(node);
      await window.__wait(".thread-panel");
      await window.__wait(".turn");
      return true;
    })()`);
    check("the chat node opens a thread panel", opened === true);

    const thread = await cdp.eval(`(() => {
      const turns = [...document.querySelectorAll(".thread .turn")];
      const box = document.querySelector(".thread");
      return {
        turns: turns.length,
        kinds: turns.map(t => t.className.replace("turn", "").trim()),
        texts: turns.map(t => (t.querySelector(".turn-text") || {}).textContent || ""),
        tools: document.querySelectorAll(".thread .tool").length,
        toolNames: [...document.querySelectorAll(".thread .tool-name")].map(e => e.textContent),
        title: (document.querySelector(".panel-head strong") || {}).textContent,
        overflowY: box ? getComputedStyle(box).overflowY : null,
        scrollable: box ? box.scrollHeight >= box.clientHeight : false,
        html: document.querySelector(".thread").innerHTML.length
      };
    })()`);

    check("the whole session renders as one thread", thread.turns >= 2,
          "turns=" + thread.turns + " kinds=" + JSON.stringify(thread.kinds));
    check("the user's message is in the thread",
          thread.texts.some(t => /Create a file called made.txt/.test(t)),
          JSON.stringify(thread.texts));
    check("the assistant's reply is in the same thread",
          thread.texts.some(t => /Created it\./.test(t)), JSON.stringify(thread.texts));
    check("each tool appears exactly once", thread.tools === 6, "tools=" + thread.tools);
    check("the thread shows every tool the session called",
          JSON.stringify(thread.toolNames) ===
            JSON.stringify(["Write", "Glob", "Bash", "Read", "Grep", "WebFetch"]),
          JSON.stringify(thread.toolNames));
    check("Claude's own title is the panel header", thread.title === "Create made.txt",
          thread.title);
    check("the thread is a real scroll container", thread.overflowY === "auto",
          String(thread.overflowY));

    /* Tools must be rendered INSIDE the message that called them, not in a
       separate list — that placement is the point of the milestone. */
    const placement = await cdp.eval(`(() => {
      const tool = document.querySelector(".thread .tool");
      const turn = tool ? tool.closest(".turn") : null;
      return { insideTurn: !!turn, turnIsAssistant: turn ? turn.classList.contains("assistant") : false,
               strayTools: document.querySelectorAll(".tool:not(.turn .tool)").length };
    })()`);
    check("the tool renders inside its assistant message",
          placement.insideTurn && placement.turnIsAssistant, JSON.stringify(placement));
    check("no tool is rendered outside a message", placement.strayTools === 0);

    /* ---- legible tool evidence in the thread ---- */

    const cards = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll(".thread .tool")].map(el => ({
        name: (el.querySelector(".tool-name") || {}).textContent || "",
        status: (el.querySelector(".prov-status") || {}).textContent || "",
        statusClass: (el.querySelector(".prov-status") || {}).className || "",
        time: (el.querySelector(".tool-time") || {}).textContent || "",
        arg: (el.querySelector(".tool-arg") || {}).textContent || "",
        argClass: (el.querySelector(".tool-arg") || {}).className || "",
        argTitle: (el.querySelector(".tool-arg") || {}).title || "",
        result: [...el.querySelectorAll(".tool-result span")].map(x => x.textContent),
        turnTools: el.closest(".turn")
          ? el.closest(".turn").querySelectorAll(".tool").length : 0
      }));
      return { rows, turnTimes: [...document.querySelectorAll(".turn-time")].map(e => e.textContent) };
    })()`);
    const card = (n) => cards.rows.find(r => r.name === n) || {};

    /* the defect this milestone exists to fix: a command is not a path */
    const bash = card("Bash");
    check("a command keeps its beginning, not its last path segments",
          bash.arg.startsWith("rm -f "), "arg=" + JSON.stringify(bash.arg));
    check("the command is not front-truncated",
          !bash.arg.startsWith("…"), bash.arg);
    check("a command is presented as a command",
          /command/.test(bash.argClass), bash.argClass);

    check("a file tool shows a readable path",
          /made\.txt$/.test(card("Read").arg), card("Read").arg);
    check("a search tool shows its pattern, not its scope path",
          card("Grep").arg === "authenticate", card("Grep").arg);
    check("a tool with no specialised renderer still shows its argument",
          card("WebFetch").arg.startsWith("https://example.invalid"), card("WebFetch").arg);

    /* status, in the SAME words Files and Activity use */
    check("every tool reports a status",
          cards.rows.every(r => r.status.length > 0),
          JSON.stringify(cards.rows.map(r => r.name + ":" + r.status)));
    check("a completed tool reads confirmed", card("Read").status === "confirmed",
          card("Read").status);
    check("a failed tool reads failed", card("WebFetch").status === "failed",
          card("WebFetch").status);
    check("the failure carries its styling class",
          /prov-status bad/.test(card("WebFetch").statusClass), card("WebFetch").statusClass);

    /* lightweight result evidence — availability, never the output */
    check("a Read reports its recorded line count",
          card("Read").result.includes("14 lines"), JSON.stringify(card("Read").result));
    check("a command reports that output was recorded",
          card("Bash").result.includes("stdout"), JSON.stringify(card("Bash").result));
    check("no tool output text is rendered",
          !/done/.test(card("Bash").result.join(" ")),
          JSON.stringify(card("Bash").result));

    /* timestamps */
    check("each tool shows a wall-clock time",
          cards.rows.every(r => /^\d{2}:\d{2}:\d{2}$/.test(r.time)),
          JSON.stringify(cards.rows.map(r => r.time)));
    check("turns show a wall-clock time too",
          cards.turnTimes.length > 0 &&
          cards.turnTimes.every(t => /^\d{2}:\d{2}:\d{2}$/.test(t)),
          JSON.stringify(cards.turnTimes));

    /* parallel tools stay one turn */
    check("two tools called by one message stay in ONE turn",
          card("Read").turnTools === 2 && card("Grep").turnTools === 2,
          "Read=" + card("Read").turnTools + " Grep=" + card("Grep").turnTools);
    check("and each keeps its own status and argument",
          card("Read").arg !== card("Grep").arg &&
          card("Read").status === "confirmed" && card("Grep").status === "confirmed");

    /* React identity: every rendered turn must be keyed by a session uuid, so
       closing and reopening reproduces exactly the same thread. */
    const reopened = await cdp.eval(`(async () => {
      const before = document.querySelectorAll(".thread .turn").length;
      const beforeText = document.querySelector(".thread").textContent;
      window.__click([...document.querySelectorAll(".panel-head .link")]
        .find(b => b.textContent === "close"));
      await new Promise(r => setTimeout(r, 200));
      const gone = !document.querySelector(".thread-panel");
      window.__down(document.querySelector(".node"));
      await window.__wait(".turn");
      await new Promise(r => setTimeout(r, 300));
      const panels = document.querySelectorAll(".thread-panel").length;
      return { before, after: document.querySelectorAll(".thread .turn").length,
               gone, panels, sameText: beforeText === document.querySelector(".thread").textContent };
    })()`);
    check("closing the panel unmounts it", reopened.gone === true);
    check("reopening shows exactly one panel", reopened.panels === 1,
          "panels=" + reopened.panels);
    check("reopening reproduces the same thread, not a doubled one",
          reopened.after === reopened.before && reopened.sameText,
          reopened.before + " -> " + reopened.after);

    /* Auto-scroll affordance: scrolled away from the bottom, the reader is not
       dragged back down.
       The tolerance is deliberate. The thread is a real overflowing container
       now, and Chrome's scroll anchoring nudges scrollTop by a pixel or two as
       the tool cards settle. What must never happen is a jump to the BOTTOM,
       so that is what this asserts — against a container that actually
       scrolls, which before this seed grew it never did. */
    const scrolling = await cdp.eval(`(async () => {
      const box = document.querySelector(".thread");
      box.scrollTop = 0;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      const bottom = box.scrollHeight - box.clientHeight;
      return { hasPill: !!document.querySelector(".new-below"),
               scrollTop: box.scrollTop, bottom,
               scrolls: bottom > 20,
               nearTop: box.scrollTop < 20,
               atBottom: bottom > 0 && box.scrollTop >= bottom - 2 };
    })()`);
    check("the thread really is scrollable, so this is not a vacuous check",
          scrolling.scrolls === true, JSON.stringify(scrolling));
    check("a reader scrolled up is not forced back to the bottom",
          scrolling.nearTop === true && scrolling.atBottom === false,
          JSON.stringify(scrolling));

    /* Stale-snapshot protection, exercised against the live bridge. */
    const stale = await cdp.eval(`(async () => {
      const a = await window.ros.chats.session({ chatId: "ch_seed" });
      const b = await window.ros.chats.session({ chatId: "ch_seed" });
      return { same: a.revision === b.revision, monotonic: b.revision >= a.revision,
               hashStable: a.contentHash === b.contentHash };
    })()`);
    check("repeat snapshots keep one revision and hash",
          stale.same && stale.hashStable && stale.monotonic, JSON.stringify(stale));

    /* ---- the Files tab renders provenance, not bare paths ---- */
    const filesTab = await cdp.eval(`(async () => {
      const tab = [...document.querySelectorAll(".tabs button")]
        .find(b => b.textContent.trim().startsWith("files"));
      window.__click(tab);
      await window.__wait(".prov");
      const rows = [...document.querySelectorAll(".prov")];
      return {
        rows: rows.length,
        paths: rows.map(r => (r.querySelector(".prov-path") || {}).textContent || ""),
        ops: rows.map(r => [...r.querySelectorAll(".prov-op")].map(o => ({
          verb: (o.querySelector(".prov-verb") || {}).textContent,
          status: (o.querySelector(".prov-status") || {}).textContent,
          kind: (o.querySelector(".prov-status") || {}).className
        }))),
        executed: document.querySelectorAll(".files-head").length,
        text: document.querySelector(".section").textContent
      };
    })()`);

    check("the Files tab renders a provenance row", filesTab.rows === 1,
          "rows=" + filesTab.rows);
    check("the row names the file the seed session wrote",
          /made\.txt/.test(filesTab.paths.join(" ")), JSON.stringify(filesTab.paths));
    check("the operation is shown, not just the path",
          filesTab.ops[0]?.[0]?.verb === "created", JSON.stringify(filesTab.ops[0]));
    check("the status is shown alongside it",
          filesTab.ops[0]?.[0]?.status === "confirmed", JSON.stringify(filesTab.ops[0]));
    check("the status carries its styling class",
          /prov-status ok/.test(filesTab.ops[0]?.[0]?.kind || ""),
          filesTab.ops[0]?.[0]?.kind);
    check("the Files view shows no raw uuid", !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(filesTab.text));

    /* ---- the Activity tab: searches and commands, apart from Files ---- */
    const act = await cdp.eval(`(async () => {
      const tab = [...document.querySelectorAll(".tabs button")]
        .find(b => b.textContent.trim().indexOf("activity") === 0);
      window.__click(tab);
      await window.__wait(".act-card");
      const toggle = [...document.querySelectorAll(".act-toggle")]
        .find(b => /matched path/.test(b.textContent));
      if (toggle) window.__click(toggle);
      await new Promise(r => setTimeout(r, 150));
      const cards = [...document.querySelectorAll(".act-card")];
      return {
        cards: cards.length,
        heads: [...document.querySelectorAll(".files-head")].map(h => h.textContent),
        kinds: cards.map(c => (c.querySelector(".act-kind") || {}).textContent),
        statuses: cards.map(c => (c.querySelector(".prov-status") || {}).textContent),
        pattern: (document.querySelector(".act-pattern") || {}).textContent,
        command: (document.querySelector(".act-command") || {}).textContent,
        matches: document.querySelectorAll(".act-matches .file").length,
        text: (document.querySelector(".section") || {}).textContent || ""
      };
    })()`);

    check("the Activity tab renders the searches and the command", act.cards === 3,
          "cards=" + act.cards);
    check("both categories are headed separately",
          act.heads.some(h => /SEARCHES/.test(h)) && act.heads.some(h => /COMMANDS/.test(h)),
          JSON.stringify(act.heads));
    check("the search shows its kind and the command its tool",
          JSON.stringify(act.kinds) === JSON.stringify(["Glob", "Grep", "Bash"]),
          JSON.stringify(act.kinds));
    check("the search pattern is shown", act.pattern === "**/*.txt", act.pattern);
    check("the command is shown", /rm -f/.test(act.command || ""),
          (act.command || "").slice(0, 60));
    check("both report a status", act.statuses.every(s => s === "confirmed"),
          JSON.stringify(act.statuses));
    check("matched paths are listed under the SEARCH", act.matches === 2,
          "matches=" + act.matches);
    check("the Activity view shows no raw uuid",
          !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(act.text));

    /* The boundary: the Glob matched made.txt AND other.txt, and the Bash
       command names made.txt — but only the Write actually operated on a
       file, so Files must show exactly one row and never other.txt. */
    const boundary = await cdp.eval(`(async () => {
      const tab = [...document.querySelectorAll(".tabs button")]
        .find(b => b.textContent.trim().indexOf("files") === 0);
      window.__click(tab);
      await window.__wait(".prov");
      const t = (document.querySelector(".section") || {}).textContent || "";
      return { rows: document.querySelectorAll(".prov").length,
               mentionsOther: /other\.txt/.test(t),
               mentionsCommand: /rm -f/.test(t),
               hasExecutedHeading: /EXECUTED/.test(t) };
    })()`);
    check("Files shows only the file that was operated on", boundary.rows === 1,
          "rows=" + boundary.rows);
    check("a Glob-matched-only file never becomes a file entry",
          boundary.mentionsOther === false);
    check("a command naming a file never becomes a file entry",
          boundary.mentionsCommand === false);
    check("commands no longer live in the Files tab",
          boundary.hasExecutedHeading === false);

    /* ---- two nodes, one session store ---- */

    /* Each node carries its OWN Claude-derived title. Both titles come from
       the same shared store the panel reads, so a node and its panel cannot
       disagree, and a second node costs no second listener. */
    const canvas = await cdp.eval(`(async () => {
      await window.__wait(".node .node-title");
      const titles = [...document.querySelectorAll(".node .node-title")]
        .map(n => n.textContent.trim());
      return { count: document.querySelectorAll(".node").length, titles };
    })()`);
    check("both chat nodes are on the canvas", canvas.count === 2,
          "nodes=" + canvas.count);
    check("each node shows its own session's title",
          JSON.stringify(canvas.titles) ===
            JSON.stringify(["Create made.txt", "Count the tests"]),
          JSON.stringify(canvas.titles));

    /* Opening the other node must show the other thread — the store is keyed
       by chat, and no history may leak between panels. */
    const switched = await cdp.eval(`(async () => {
      window.__down([...document.querySelectorAll(".node")][1]);
      await window.__wait(".thread-panel");
      for (let i = 0; i < 60; i++){
        const t = (document.querySelector(".thread") || {}).textContent || "";
        if (/twelve/.test(t)) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const text = (document.querySelector(".thread") || {}).textContent || "";
      const head = (document.querySelector(".panel-head") || {}).textContent || "";
      return { showsSecond: /twelve/.test(text),
               leaksFirst: /made\.txt/.test(text),
               title: /Count the tests/.test(head) };
    })()`);
    check("selecting the other node shows the other session's thread",
          switched.showsSecond === true);
    check("no thread content leaks between panels",
          switched.leaksFirst === false);
    check("the panel head follows the selected session",
          switched.title === true);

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
