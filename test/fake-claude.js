"use strict";
/* A stand-in for the Claude Code binary.
 *
 * It exists so the session-identity rules can be tested exhaustively and
 * deterministically without spending the user's subscription: five chats,
 * restarts, resume failures and isolation all run in milliseconds.
 *
 * It reproduces the three behaviours the manager actually depends on:
 *   1. stream-json in and out, one `system/init` then assistant + result
 *   2. `--session-id` starts a session, `--resume` continues one
 *   3. a conversation exists on disk only after a turn completes — so a
 *      session that never ran a turn cannot be resumed, exactly as the real
 *      CLI behaves
 *
 * It is NOT a Claude simulator. `node test/e2e-phase1.js` is what proves the
 * integration against the real thing.
 *
 * Env:
 *   FAKE_CLAUDE_HOME   directory for conversations (required)
 *   FAKE_CLAUDE_LOG    jsonl file recording every invocation (optional)
 *   FAKE_CLAUDE_FAIL   "init" -> exit 1 before init; "turn" -> error result
 *   FAKE_CLAUDE_DELAY  ms to wait before init, for timeout tests
 */

const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const home = process.env.FAKE_CLAUDE_HOME;
if (!home){ process.stderr.write("FAKE_CLAUDE_HOME is not set\n"); process.exit(2); }
fs.mkdirSync(home, { recursive: true });

/* ---------------------------------------------------------------- auth
   Mirrors the measured behaviour of the installed CLI:
     - `auth status --json` exits 0 in BOTH states; only `loggedIn` says which
     - `auth login` needs no TTY, opens a browser, prints a fallback URL, and
       stays running until the round-trip completes
     - the resulting state persists in the config store, so a later process
       sees it
   Env: FAKE_CLAUDE_AUTH=out            start logged out
        FAKE_CLAUDE_LOGIN=fail|hang     how a login behaves
        FAKE_CLAUDE_LOGIN_MS=<n>        how long a login takes
        FAKE_CLAUDE_ACCESS=denied       logged in, but the server refuses turns */
const AUTH_FILE = path.join(home, "auth.json");
const ACCESS_DENIED_TEXT =
  "Your organization has disabled Claude subscription access for Claude Code " +
  "· Use an Anthropic API key instead, or ask your admin to enable access";

function readAuth(){
  try { return JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")); } catch {}
  return { loggedIn: process.env.FAKE_CLAUDE_AUTH !== "out" };
}
function writeAuth(state){ fs.writeFileSync(AUTH_FILE, JSON.stringify(state, null, 2)); }

function authStatusPayload(){
  const a = readAuth();
  if (!a.loggedIn) return { loggedIn: false, authMethod: "none", apiProvider: "firstParty" };
  return {
    loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
    email: a.email || "tester@example.com",
    orgId: "org-fake", orgName: a.orgName || "tester@example.com's Organization",
    subscriptionType: a.subscriptionType || "max"
  };
}

if (argv[0] === "auth"){
  const sub = argv[1];
  if (process.env.FAKE_CLAUDE_LOG)
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG,
      JSON.stringify({ at: Date.now(), mode: "auth:" + sub, argv }) + "\n");
  if (sub === "status"){
    process.stdout.write(JSON.stringify(authStatusPayload(), null, 2) + "\n");
    process.exit(0);                       // exit 0 in both states, as measured
  }
  if (sub === "logout"){
    writeAuth({ loggedIn: false });
    process.stdout.write("Logged out\n");
    process.exit(0);
  }
  if (sub === "login"){
    process.stdout.write("Opening browser to sign in…\n");
    process.stdout.write("If the browser didn't open, visit: " +
      "https://claude.com/oauth/authorize?fake=1&state=abcdef\n");
    const mode = process.env.FAKE_CLAUDE_LOGIN || "ok";
    /* Genuinely stays alive, so cancellation is really exercised. */
    if (mode === "hang"){ setInterval(() => {}, 1000); return; }

    /* The real CLI prints this prompt and then reads the code from stdin when
       the browser cannot hand the result back to it. A host with nowhere to
       type the code can never finish such a login, which is why the fake
       reproduces it. */
    if (mode === "code"){
      process.stdout.write("Paste code here if prompted > ");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d.toString();
        const i = buf.indexOf("\n");
        if (i < 0) return;
        const code = buf.slice(0, i).trim();
        if (code === (process.env.FAKE_CLAUDE_CODE || "good-code")){
          writeAuth({ loggedIn: true, email: "tester@example.com", subscriptionType: "max" });
          process.stdout.write("Logged in\n");
          process.exit(0);
        }
        process.stderr.write("Invalid code\n");
        process.exit(1);
      });
      return;
    }
    setTimeout(() => {
      if (mode === "fail"){
        process.stderr.write("Login failed: the browser flow was not completed\n");
        process.exit(1);
      }
      writeAuth({ loggedIn: true, email: "tester@example.com", subscriptionType: "max" });
      process.stdout.write("Logged in\n");
      process.exit(0);
    }, Number(process.env.FAKE_CLAUDE_LOGIN_MS || 300));
    return;
  }
  process.stderr.write("unknown auth subcommand: " + sub + "\n");
  process.exit(2);
}

/* One-shot `--print --output-format json "<prompt>"`: a single JSON object,
   no session, no stream. This is the shape the connection check parses. */
if (argv.includes("--print") && !argv.includes("--session-id") && !argv.includes("--resume")){
  if (process.env.FAKE_CLAUDE_LOG)
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG,
      JSON.stringify({ at: Date.now(), mode: "one-shot", argv }) + "\n");
  const denied = !readAuth().loggedIn || process.env.FAKE_CLAUDE_ACCESS === "denied";
  const body = denied
    ? { type: "result", subtype: "error_during_execution", is_error: true,
        api_error_status: readAuth().loggedIn ? 403 : 401,
        result: readAuth().loggedIn ? ACCESS_DENIED_TEXT : "Not logged in · Please run /login" }
    : { type: "result", subtype: "success", is_error: false, result: "OK" };
  process.stdout.write(JSON.stringify(body) + "\n");
  process.exit(denied ? 1 : 0);
}

const resumeId = flag("--resume");
const newId = flag("--session-id");
const sessionId = resumeId || newId;
const mode = resumeId ? "resume" : "new";
const file = path.join(home, sessionId + ".json");

if (process.env.FAKE_CLAUDE_LOG){
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
    at: Date.now(), mode, sessionId, cwd: process.cwd(), argv
  }) + "\n");
}

if (!sessionId){
  process.stderr.write("Either --session-id or --resume is required\n");
  process.exit(2);
}
if (resumeId && newId){
  process.stderr.write("--resume and --session-id cannot be combined\n");
  process.exit(2);
}

/* The one failure mode the manager must never paper over. */
if (mode === "resume" && !fs.existsSync(file)){
  process.stderr.write("No conversation found with session ID: " + sessionId + "\n");
  process.exit(1);
}
if (mode === "new" && fs.existsSync(file)){
  process.stderr.write("Session ID " + sessionId + " is already in use\n");
  process.exit(1);
}

if (process.env.FAKE_CLAUDE_FAIL === "init"){
  process.stderr.write("fake failure: could not start\n");
  process.exit(1);
}

const store = fs.existsSync(file)
  ? JSON.parse(fs.readFileSync(file, "utf8"))
  : { sessionId, cwd: process.cwd(), chatId: null, turns: [] };

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

function reply(text){
  /* The identity turn: remember the chat id the host bound this session to. */
  const bind = /Research OS chat id:\s*(\S+)/.exec(text);
  if (bind){
    store.chatId = bind[1];
    return "RESEARCH_OS_READY " + store.chatId;
  }
  /* The recall turn: answer from this conversation's own memory. Answering
     from anywhere else would make the isolation tests meaningless. */
  if (/Which Research OS chat id/i.test(text)) return store.chatId || "UNKNOWN";
  return "echo: " + text;
}

/* A scripted tool sequence, shaped exactly like the real stream: an assistant
   frame carrying tool_use, then a user frame carrying tool_result WITH
   tool_use_result beside it. The failing case returns a STRING result, which is
   what the real CLI does and what the host must not misread. */
function emitToolSequence(){
  const write = {
    id: "call-write", name: "Write",
    input: { file_path: path.join(process.cwd(), "made.txt"), content: "hi" }
  };
  const bad = {
    id: "call-bad", name: "Edit",
    input: { file_path: path.join(process.cwd(), "missing.txt"),
             old_string: "a", new_string: "b" }
  };

  emit({ type: "assistant", message: { role: "assistant", id: "m-tools",
         content: [{ type: "tool_use", id: write.id, name: write.name, input: write.input }] } });
  emit({ type: "user", message: { role: "user", content: [
           { type: "tool_result", tool_use_id: write.id, content: "ok", is_error: false }] },
         tool_use_result: { type: "create", filePath: write.input.file_path,
                            content: "hi", structuredPatch: [], originalFile: null,
                            userModified: false } });

  emit({ type: "assistant", message: { role: "assistant", id: "m-tools2",
         content: [{ type: "tool_use", id: bad.id, name: bad.name, input: bad.input }] } });
  emit({ type: "user", message: { role: "user", content: [
           { type: "tool_result", tool_use_id: bad.id, content: "no", is_error: true }] },
         tool_use_result: "Error: file not found" });
}

function turn(text){
  store.turns.push({ role: "user", text });
  if (/USE_TOOLS/.test(text)) emitToolSequence();

  /* Logged out, or logged in but refused by the server. Measured on the real
     CLI: such a turn STILL commits the conversation, so the session exists and
     resumes even though it produced nothing. The fake must do the same or the
     host would be tested against a fiction. */
  const denied = !readAuth().loggedIn || process.env.FAKE_CLAUDE_ACCESS === "denied";
  const failed = denied || process.env.FAKE_CLAUDE_FAIL === "turn";
  const answer = denied ? ACCESS_DENIED_TEXT
               : process.env.FAKE_CLAUDE_FAIL === "turn" ? "fake turn failure"
               : reply(text);
  store.turns.push({ role: "assistant", text: answer });

  emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: answer }] } });
  emit({ type: "result", subtype: denied ? "error_during_execution" : "success",
         result: answer, is_error: failed,
         ...(denied ? { api_error_status: 403 } : {}),
         num_turns: store.turns.length / 2, total_cost_usd: 0, duration_ms: 1 });

  /* Committed only now, after the turn — this is what makes a never-used
     session unresumable, which is the behaviour the manager is built around. */
  fs.writeFileSync(file, JSON.stringify(store, null, 2));
}

/* Measured behaviour of the real CLI in stream-json input mode: `init` is
   announced only once the first user message arrives, not at startup. A host
   that waits for it before sending would deadlock, so the stand-in must have
   the same timing or the tests would validate a fiction. */
let announced = false;
function announce(){
  if (announced) return;
  announced = true;
  emit({ type: "system", subtype: "init", session_id: sessionId,
         model: flag("--model") || "fake-model", cwd: process.cwd() });
}

const delay = Number(process.env.FAKE_CLAUDE_DELAY || 0);
setTimeout(() => {
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0){
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      const text = (ev.message?.content || []).map(c => c.text || "").join("");
      announce();
      turn(text);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}, delay);
