"use strict";
/* The real connection flow, driven through the real app.
 *
 *   node test/smoke-auth-flow.js
 *
 * Runs Electron against a THROWAWAY CLAUDE_CONFIG_DIR, so the app genuinely
 * sees an unauthenticated Claude Code and your real credentials are never
 * touched, read or modified. It then presses Connect through the bridge and
 * verifies the browser hand-off, then cancels.
 *
 * A browser tab will open. Close it — the login is cancelled and nothing is
 * written. The one step this cannot verify on its own is a human completing
 * the sign-in; that is verified by `auth status` flipping to logged in, which
 * is covered offline in auth.test.js (Test B) and by the manual run.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = 9334;
let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond){ pass++; console.log("  ok   " + label); }
  else { fail++; console.log("  FAIL " + label + (detail ? "  -> " + detail : "")); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function target(){
  for (let i = 0; i < 60; i++){
    try {
      const list = await (await fetch("http://127.0.0.1:" + PORT + "/json/list")).json();
      const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(500);
  }
  throw new Error("The Electron window never exposed a DevTools target.");
}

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
    ws.addEventListener("error", () => reject(new Error("CDP connection failed")));
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) return p.rej(new Error(msg.error.message));
      if (msg.result.exceptionDetails)
        return p.rej(new Error(msg.result.exceptionDetails.exception?.description || "threw"));
      p.res(msg.result.result?.value);
    });
  });
}

async function main(){
  if (!fs.existsSync(path.join(__dirname, "..", "dist", "index.html"))){
    console.error("Run `npm run build` first.");
    process.exit(2);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ros-authflow-"));
  const claudeConfig = path.join(root, "claude-config");
  fs.mkdirSync(claudeConfig, { recursive: true });

  const electron = path.join(__dirname, "..", "node_modules", "electron", "dist", "electron.exe");
  const exe = fs.existsSync(electron) ? electron : require("electron");

  console.log("launching Electron with a throwaway CLAUDE_CONFIG_DIR…");
  console.log("  " + claudeConfig + "\n");
  const app = spawn(exe, [path.join(__dirname, ".."), "--remote-debugging-port=" + PORT], {
    env: { ...process.env,
           RESEARCH_OS_DB: path.join(root, "authflow.db"),
           CLAUDE_CONFIG_DIR: claudeConfig },
    stdio: ["ignore", "pipe", "pipe"]
  });
  app.stderr.on("data", d => {
    const s = String(d);
    if (!/DevTools listening|Autofill|GPU|gpu_|cache_util_win|Passthrough/i.test(s))
      process.stdout.write("  [app:err] " + s);
  });

  let cdp = null;
  try {
    cdp = await connect((await target()).webSocketDebuggerUrl);

    /* ---- Test A, in the real app: disconnected at startup ---- */
    const before = await cdp.eval("window.ros.connection.restore()");
    check("Research OS starts disconnected", before?.state === "disconnected", before?.state);
    check("it can see Claude Code", before?.claude?.available === true,
          JSON.stringify(before?.claude?.error));
    check("the config dir in use is reported",
          before?.claude?.configDir === claudeConfig, before?.claude?.configDir);

    const text = await cdp.eval("document.body.innerText");
    check("the UI shows Not connected", /Not connected/i.test(text || ""), (text||"").slice(0,140));
    check("and offers Connect Claude Code", /Connect Claude Code/i.test(text || ""));

    /* ---- Test B: press Connect for real ---- */
    console.log("\n  pressing Connect (a browser tab will open)…");
    /* Not awaited: connect() only resolves once the whole flow finishes, and
       nobody is going to complete the sign-in here. */
    await cdp.eval("window.__connect = window.ros.connection.connect(); 'started'");
    await sleep(4000);

    const during = await cdp.eval("window.ros.connection.get()");
    check("the connection enters 'connecting'", during?.state === "connecting", during?.state);
    check("its step is the login", during?.step === "logging-in", String(during?.step));
    check("a fallback URL is captured for when the browser does not open",
          typeof during?.loginUrl === "string" && /^https?:\/\//.test(during.loginUrl),
          during?.loginUrl ? during.loginUrl.slice(0, 60) + "…" : String(during?.loginUrl));
    check("it does NOT claim to be connected yet", during?.state !== "connected",
          "opening a browser is not a connection");

    const textDuring = await cdp.eval("document.body.innerText");
    check("the UI says Connecting", /Connecting/i.test(textDuring || ""), (textDuring||"").slice(0,140));

    /* ---- cancel: nothing written, nothing claimed ---- */
    console.log("  cancelling — no credential will be written.");
    await cdp.eval("window.ros.connection.cancel()");
    await sleep(500);

    const after = await cdp.eval("window.ros.connection.get()");
    check("cancelling returns to disconnected", after?.state === "disconnected", after?.state);
    check("no credentials were written to the throwaway config dir",
          !fs.existsSync(path.join(claudeConfig, ".credentials.json")));

    /* ---- Test F: the chat gate ---- */
    const refused = await cdp.eval(
      "window.ros.chats.create({ projectId: 'prj_nope' })" +
      ".then(() => ({ok:true}), e => ({ ok:false, code: e.code, message: e.message }))");
    check("chat creation is refused while disconnected", refused?.code === "not_connected",
          String(refused?.code) + " " + (refused?.message || ""));

  } finally {
    cdp?.close();
    app.kill();
    await sleep(600);
    fs.rmSync(root, { recursive: true, force: true });
    console.log("\nthrowaway config dir removed. Your real login was never touched.");
  }

  console.log(pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}

main().catch(err => { console.error("\nharness error:", err); process.exit(1); });
