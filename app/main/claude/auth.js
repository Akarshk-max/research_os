"use strict";
/* ClaudeAuth — "can this user use Claude Code?"
 *
 * That is the only question this file answers. Which conversation belongs to
 * which chat node is session management and lives in manager.js.
 *
 * Research OS does not implement Anthropic OAuth and stores no credentials.
 * Claude Code owns its own authentication; this drives the CLI's native
 * commands and reads back the state:
 *
 *     claude auth status --json    ->  { loggedIn, authMethod, email, ... }
 *     claude auth login            ->  opens the browser, waits for callback
 *
 * Measured on the installed CLI (2.1.201), not assumed:
 *   - `auth status` exits 0 whether or not you are logged in, so the exit code
 *     is NOT a signal. `loggedIn` in the JSON is.
 *   - `auth login` does not need a TTY. It opens the browser itself, prints a
 *     fallback URL, and stays running until the browser round-trip completes.
 *   - Killing it before completion writes no credentials.
 *   - CLAUDE_CONFIG_DIR relocates the whole credential store.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { cleanEnv } = require("./session");

const STATUS_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 1_500;
const LOGIN_TIMEOUT_MS = 5 * 60_000;      // a human logging in via a browser
const VERIFY_TIMEOUT_MS = 120_000;        // one short turn

/* Claude reports "logged in" for a token the server later refuses. The
   organisation/subscription 403 is therefore an ACCESS problem, not a login
   problem, and it must be surfaced as an authentication-class failure rather
   than as a mysterious session error. */
const ACCESS_DENIED = /organization has disabled|subscription access|ask your admin|not authorized|unauthorized|403/i;
const NOT_LOGGED_IN = /not logged in|please log ?in|authentication required|invalid api key|expired/i;

function classifyError(text){
  const s = String(text || "");
  if (!s.trim()) return null;
  if (ACCESS_DENIED.test(s)) return "access_denied";
  if (NOT_LOGGED_IN.test(s)) return "not_authenticated";
  return null;
}

/* Where the CLI keeps its config. Reported so a surprising CLAUDE_CONFIG_DIR
   — inherited from whatever launched Research OS — is visible rather than
   silently changing which account is in use. */
function configDir(env){
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

/* Secondary, non-secret cross-check. `auth status` reports the subscription
   claim baked into the stored token; the profile cached beside it is what the
   server last said about the account. When they disagree the token is stale,
   which is worth telling the user because a re-login fixes it. No tokens are
   read: only the account profile block. */
/* Measured: with CLAUDE_CONFIG_DIR set, `.claude.json` lives INSIDE that
   directory; by default it sits BESIDE ~/.claude as ~/.claude.json. Both are
   tried rather than assuming one layout. */
function profilePaths(env){
  return env.CLAUDE_CONFIG_DIR
    ? [path.join(env.CLAUDE_CONFIG_DIR, ".claude.json")]
    : [path.join(os.homedir(), ".claude.json"),
       path.join(configDir(env), ".claude.json")];
}

function profileHint(env){
  try {
    const file = profilePaths(env).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
    if (!file) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const a = j.oauthAccount;
    if (!a) return null;
    return {
      email: a.emailAddress ?? null,
      organizationName: a.organizationName ?? null,
      organizationType: a.organizationType ?? null,     // e.g. "claude_max"
      organizationRole: a.organizationRole ?? null
    };
  } catch { return null; }
}

/* "claude_max" vs a token that says "pro" is the mismatch worth naming. */
function subscriptionMismatch(cliSubscription, profile){
  if (!cliSubscription || !profile?.organizationType) return null;
  const claimed = String(cliSubscription).toLowerCase();          // pro | max | ...
  const actual  = String(profile.organizationType).toLowerCase(); // claude_max | claude_pro | ...
  if (!actual.startsWith("claude_")) return null;
  const actualPlan = actual.slice("claude_".length);
  if (actualPlan === claimed) return null;
  return { tokenSays: claimed, accountSays: actualPlan };
}

function makeAuth({ launcher, emit } = {}){
  if (!launcher) throw new Error("ClaudeAuth needs a Claude Code launcher.");
  const push = emit || (() => {});

  let loginProc = null;
  let loginUrl = null;
  /* The CLI asks for a pasted code when the browser cannot hand the result
     back to it directly. It prompts on stdout and reads the answer on stdin,
     so the UI needs somewhere to type. */
  let awaitingCode = false;
  let lastAccessError = null;    // set by whoever runs a turn and is refused

  /* Same scrubbing as sessions: if Research OS was launched from a Claude Code
     session, its host plumbing (CLAUDE_CODE_MESSAGING_SOCKET / _TOKEN, and the
     rest) belongs to that host, not to us. Testing showed a spawned child
     cannot use it anyway, and inheriting it only obscures which account is
     really in play. CLAUDE_CONFIG_DIR is deliberately NOT scrubbed — it is a
     legitimate user setting — but it is reported. */
  const childEnv = (extra) => cleanEnv(extra).env;

  function runCli(args, { timeoutMs = STATUS_TIMEOUT_MS, cwd } = {}){
    return new Promise((resolve) => {
      const child = spawn(launcher.command, [...launcher.baseArgs, ...args], {
        cwd, env: childEnv(), stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true, shell: !!launcher.useShell
      });
      let out = "", err = "", done = false;
      const finish = (r) => { if (!done){ done = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ code: null, out, err, timedOut: true });
      }, timeoutMs);
      child.stdout.on("data", d => out += d);
      child.stderr.on("data", d => err += d);
      child.on("error", e => finish({ code: null, out, err: String(e.message), spawnError: true }));
      child.on("exit", code => finish({ code, out, err }));
    });
  }

  /* ------------------------------------------------------------- status */
  async function status(){
    const env = process.env;
    const dir = configDir(env);
    const res = await runCli(["auth", "status", "--json"]);

    if (res.spawnError || res.timedOut){
      return unavailable(res.timedOut
        ? "Claude Code did not respond to `auth status`."
        : "Claude Code could not be started: " + res.err, dir);
    }

    let parsed = null;
    try { parsed = JSON.parse(String(res.out).trim()); } catch {}
    if (!parsed || typeof parsed.loggedIn !== "boolean"){
      return unavailable(
        "Claude Code did not report an authentication status." +
        (res.err.trim() ? " " + res.err.trim().slice(0, 200) : ""), dir);
    }

    const profile = profileHint(env);
    const warnings = [];

    /* An API key in the environment silently changes who pays and which
       entitlement is used. Reported, never read, never stored, never removed —
       removing it would override a deliberate choice. */
    if (process.env.ANTHROPIC_API_KEY)
      warnings.push("ANTHROPIC_API_KEY is set in the environment; Claude Code may bill the API instead of using your subscription.");
    if (process.env.ANTHROPIC_AUTH_TOKEN)
      warnings.push("ANTHROPIC_AUTH_TOKEN is set in the environment and overrides normal login.");
    if (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_BASE_URL !== "https://api.anthropic.com")
      warnings.push("ANTHROPIC_BASE_URL points somewhere other than the Anthropic API.");
    if (env.CLAUDE_CONFIG_DIR)
      warnings.push("CLAUDE_CONFIG_DIR is set, so Claude Code is using " + dir + " rather than the default.");

    const mismatch = subscriptionMismatch(parsed.subscriptionType, profile);
    if (mismatch)
      warnings.push("The stored login says your plan is \"" + mismatch.tokenSays +
                    "\" but the account says \"" + mismatch.accountSays +
                    "\". The token predates the current subscription — signing out and back in re-issues it.");

    return {
      available: true,
      authenticated: !!parsed.loggedIn,
      /* Non-sensitive metadata only. No tokens, ever. */
      account: parsed.email ?? null,
      organization: parsed.orgName ?? profile?.organizationName ?? null,
      organizationRole: profile?.organizationRole ?? null,
      subscriptionType: parsed.subscriptionType ?? null,
      authMethod: parsed.authMethod ?? null,          // claude.ai | console | none
      apiProvider: parsed.apiProvider ?? null,        // firstParty | bedrock | vertex
      configDir: dir,
      subscriptionMismatch: mismatch,
      /* Logged in but refused by the server: reported here so the UI can treat
         it as an access problem rather than a broken chat. */
      accessError: lastAccessError,
      warnings,
      loggingIn: !!loginProc,
      awaitingCode,
      loginUrl
    };
  }

  function unavailable(reason, dir){
    return {
      available: false, authenticated: false, account: null, organization: null,
      organizationRole: null, subscriptionType: null, authMethod: null,
      apiProvider: null, configDir: dir, subscriptionMismatch: null,
      accessError: lastAccessError, warnings: [], error: reason,
      loggingIn: !!loginProc, loginUrl
    };
  }

  /* -------------------------------------------------------------- login */
  /* Starts the CLI's own login. The browser is opened by Claude Code, not by
     us. Resolves as soon as the flow has STARTED — completion is decided by
     waitForAuthentication re-checking status, never by this returning. */
  function login({ email } = {}){
    return new Promise((resolve, reject) => {
      if (loginProc) return resolve({ started: true, alreadyRunning: true, url: loginUrl });

      const args = [...launcher.baseArgs, "auth", "login", "--claudeai"];
      if (email) args.push("--email", email);

      const child = spawn(launcher.command, args, {
        env: childEnv(), stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true, shell: !!launcher.useShell
      });
      loginProc = child;
      loginUrl = null;
      awaitingCode = false;
      let settled = false;
      let output = "";
      let graceTimer = null;
      let expiryTimer = null;

      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        resolve(value);
      };

      const onText = (chunk) => {
        output += chunk;
        /* The CLI prints a fallback URL in case it could not open a browser.
           Captured so the UI can offer it; it is a public authorize URL and
           carries no credential of ours. */
        const m = /https?:\/\/\S+/.exec(output);
        if (m && !loginUrl){
          loginUrl = m[0].replace(/[)\].,]+$/, "");
          push("auth:login-url", { url: loginUrl });
        }
        /* "Opening browser…" is printed BEFORE the fallback URL line, so
           resolving on it alone loses the URL. Resolve at once when the URL is
           in hand, otherwise give the next line a moment to arrive. */
        if (/paste code here/i.test(output) && !awaitingCode){
          awaitingCode = true;
          push("auth:awaiting-code", { awaiting: true });
        }
        if (loginUrl) settle({ started: true, url: loginUrl });
        else if (!settled && !graceTimer && /opening browser/i.test(output))
          graceTimer = setTimeout(() => settle({ started: true, url: loginUrl }), 1500);
      };
      child.stdout.on("data", d => onText(String(d)));
      child.stderr.on("data", d => onText(String(d)));

      child.on("error", (err) => {
        loginProc = null;
        clearTimeout(graceTimer); clearTimeout(expiryTimer);
        if (!settled){ settled = true; reject(new Error("Could not start Claude Code login: " + err.message)); }
      });

      child.on("exit", (code) => {
        loginProc = null;
        awaitingCode = false;
        clearTimeout(graceTimer); clearTimeout(expiryTimer);
        push("auth:login-exit", { code, output: output.slice(-500) });
        if (!settled){
          settled = true;
          /* Exited before printing anything usable — treat as a failure to
             start rather than a silent success. */
          if (code === 0) resolve({ started: true, url: null, exitedImmediately: true });
          else reject(new Error("Claude Code login exited (code " + code + "). " +
                                output.trim().split("\n").pop()));
        }
      });

      /* Never hang forever on a login nobody completes. unref'd so this timer
         alone cannot keep the process alive. */
      expiryTimer = setTimeout(() => { if (loginProc === child) cancelLogin(); }, LOGIN_TIMEOUT_MS);
      expiryTimer.unref?.();
    });
  }

  /* ------------------------------------------------------------- verify */
  /* Being logged in is not the same as being allowed to run. `auth status`
     reports the stored login; only an actual turn discovers that the server
     refuses it — which is exactly how the organisation 403 shows up. One tiny
     one-shot turn is what makes "connected" a claim about working, not merely
     about having credentials.

     Run in a throwaway directory so the probe never reads the user's project. */
  async function verify(){
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ros-verify-"));
    try {
      const res = await runCli(
        ["--print", "--output-format", "json", "Reply with exactly: OK"],
        { timeoutMs: VERIFY_TIMEOUT_MS, cwd: dir });

      if (res.spawnError) return { ok: false, code: "unavailable", message: res.err };
      if (res.timedOut)   return { ok: false, code: "timeout",
                                   message: "Claude Code did not answer the connection check." };

      let parsed = null;
      try { parsed = JSON.parse(String(res.out).trim()); } catch {}
      if (!parsed){
        const text = (res.err || res.out || "").trim();
        return { ok: false, code: classifyError(text) || "verify_failed",
                 message: text.slice(0, 400) || "Claude Code returned nothing." };
      }
      if (parsed.is_error){
        const text = String(parsed.result || "").trim();
        const kind = classifyError(text) || (parsed.api_error_status === 403 ? "access_denied" : "verify_failed");
        if (kind === "access_denied" || kind === "not_authenticated")
          lastAccessError = { kind, message: text };
        return { ok: false, code: kind, message: text, httpStatus: parsed.api_error_status ?? null };
      }
      lastAccessError = null;
      return { ok: true, text: String(parsed.result || "").trim() };
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  /* Signing out of Claude Code entirely. Only ever called because the user
     asked for it — switching accounts needs Claude's own login to run again. */
  async function logout(){
    const res = await runCli(["auth", "logout"]);
    lastAccessError = null;
    return { ok: res.code === 0, output: String(res.out || res.err).trim().slice(0, 200) };
  }

  /* Hand the pasted code to the CLI on its own stdin. Research OS does not
     interpret it, store it, or log it — it is typed by the user and passed
     straight through to Claude Code, which is what turns it into a session. */
  function submitCode(code){
    const text = String(code || "").trim();
    if (!loginProc) throw new Error("No login is in progress.");
    if (!text) throw new Error("Enter the code from your browser.");
    loginProc.stdin.write(text + "\n");
    awaitingCode = false;
    push("auth:awaiting-code", { awaiting: false });
    return { submitted: true };
  }

  function cancelLogin(){
    if (!loginProc) return { cancelled: false };
    const running = loginProc.exitCode === null && !loginProc.killed;
    try { loginProc.kill(); } catch {}
    loginProc = null;
    loginUrl = null;
    awaitingCode = false;
    return { cancelled: running };
  }

  /* ------------------------------------------ waitForAuthentication */
  /* Opening a browser is not authentication. The only thing that decides this
     is `auth status` reporting loggedIn, so that is what is polled. */
  async function waitForAuthentication({ timeoutMs = LOGIN_TIMEOUT_MS,
                                         intervalMs = POLL_INTERVAL_MS,
                                         shouldStop } = {}){
    const deadline = Date.now() + timeoutMs;
    for (;;){
      const s = await status();
      if (s.authenticated){
        lastAccessError = null;
        push("auth:state", s);
        return s;
      }
      if (shouldStop?.()) return { ...s, cancelled: true };
      /* If the login process has gone and we are still not authenticated, the
         user abandoned or failed it. Reporting that beats polling for minutes. */
      if (!loginProc) return { ...s, loginEnded: true };
      if (Date.now() >= deadline) return { ...s, timedOut: true };
      await new Promise(r => setTimeout(r, intervalMs));
    }
  }

  /* Called by whoever actually runs a turn, so a server-side refusal shows up
     in the authentication panel instead of only inside one chat. */
  function reportTurnFailure(text){
    const kind = classifyError(text);
    if (kind === "access_denied" || kind === "not_authenticated"){
      lastAccessError = { kind, message: String(text).trim() };
      push("auth:state", null);          // the renderer re-reads status
      return kind;
    }
    return null;
  }
  function clearAccessError(){ lastAccessError = null; }

  return { status, login, submitCode, cancelLogin, waitForAuthentication, verify, logout,
           reportTurnFailure, clearAccessError, classifyError,
           get isLoggingIn(){ return !!loginProc; },
           get isAwaitingCode(){ return awaitingCode; } };
}

module.exports = { makeAuth, classifyError, configDir, subscriptionMismatch };
