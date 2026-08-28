"use strict";
/* The Research OS <-> Claude Code connection.
 *
 * This is deliberately NOT the same question as "does Claude Code have
 * credentials on this machine":
 *
 *     Claude Code is authenticated   !=   Research OS is connected
 *
 * A user who signed into Claude Code in a terminal last week has not connected
 * it to Research OS. Research OS starts disconnected and stays that way until
 * the user presses Connect. That is a product decision, not a technical
 * limitation — the point is that linking another application to your Claude
 * account is something you do on purpose.
 *
 * What Connect actually does:
 *   1. asks Claude Code whether it is already authenticated
 *   2. if not, runs Claude Code's own `auth login` — the browser opens, the
 *      user signs in, and Claude Code stores the credential. Research OS never
 *      sees it. If Claude Code is already signed in, no second login is forced.
 *   3. VERIFIES with one short real turn, because being logged in is not the
 *      same as being allowed to run: an organisation that has disabled Claude
 *      Code subscription access still reports `loggedIn: true`.
 *   4. only then records the connection
 *
 * What is persisted: a boolean and the account it was connected as. Never a
 * password, token, refresh token or API key — those stay with Claude Code.
 */

const KEY = "claude_connection";

const DISCONNECTED = "disconnected";
const CONNECTING   = "connecting";
const CONNECTED    = "connected";
const ERROR        = "error";

function makeConnection({ db, auth, emit } = {}){
  if (!db) throw new Error("The connection layer needs a database.");
  if (!auth) throw new Error("The connection layer needs ClaudeAuth.");
  const push = emit || (() => {});

  /* In-memory truth for this app session. The database only remembers whether
     a connection was ever established, and to whom. */
  let state = {
    state: DISCONNECTED,
    step: null,                 // "logging-in" | "verifying"
    account: null,
    organization: null,
    subscriptionType: null,
    connectedAt: null,
    error: null,                // { message, code }
    loginUrl: null,
    /* The CLI is asking for a code pasted from the browser. */
    awaitingCode: false,
    note: null,                 // why a restored connection was dropped
    claude: null                // observed CLI facts, for display only
  };

  function set(patch){
    state = { ...state, ...patch };
    push("connection:state", state);
    return state;
  }

  /* Called by the auth layer when the CLI starts or stops asking for a pasted
     code, so the panel can show an input at the right moment. */
  function noteAwaitingCode({ awaiting } = {}){
    if (state.state !== CONNECTING) return state;
    return set({ awaitingCode: !!awaiting,
                 step: awaiting ? "awaiting-code" : "logging-in" });
  }

  /* Passed straight through to Claude Code's stdin. Research OS never reads,
     stores or logs the code. */
  function submitCode(code){
    const res = auth.submitCode(code);
    set({ awaitingCode: false, step: "logging-in" });
    return res;
  }

  const current = () => state;
  const isConnected = () => state.state === CONNECTED;

  /* Non-sensitive display facts about the CLI, so the UI can say "Claude Code
     is signed in as X" while still showing Not connected — which is exactly the
     distinction this module exists to make visible. */
  async function claudeFacts(){
    const s = await auth.status();
    return {
      available: s.available,
      authenticated: s.authenticated,
      account: s.account,
      organization: s.organization,
      subscriptionType: s.subscriptionType,
      configDir: s.configDir,
      subscriptionMismatch: s.subscriptionMismatch,
      warnings: s.warnings || [],
      error: s.error || null,
      raw: s
    };
  }

  /* ------------------------------------------------------------- restore */
  /* Called once at startup. A previously connected user is not asked to
     connect again — but the connection is only restored if Claude Code is
     still authenticated, and still as the SAME account. A silent login is
     never performed. */
  async function restore(){
    const saved = db.getSetting(KEY);
    const facts = await claudeFacts();

    if (!saved?.connected)
      return set({ state: DISCONNECTED, claude: facts, note: null, error: null });

    if (!facts.available)
      return set({ state: DISCONNECTED, claude: facts,
                   note: "Claude Code is not available on this machine any more." });

    if (!facts.authenticated)
      return set({ state: DISCONNECTED, claude: facts,
                   note: "Claude Code is no longer signed in. Connect again." });

    if (saved.account && facts.account && saved.account !== facts.account)
      return set({ state: DISCONNECTED, claude: facts,
                   note: "Claude Code is now signed in as " + facts.account +
                         ", not " + saved.account + ". Connect again to use it." });

    return set({
      state: CONNECTED, step: null, error: null, note: null,
      account: facts.account ?? saved.account,
      organization: facts.organization,
      subscriptionType: facts.subscriptionType ?? saved.subscriptionType,
      connectedAt: saved.connectedAt ?? null,
      claude: facts
    });
  }

  /* ------------------------------------------------------------- connect */
  async function connect(){
    if (state.state === CONNECTING) return state;
    set({ state: CONNECTING, step: "logging-in", error: null, note: null,
          loginUrl: null, awaitingCode: false });

    try {
      let facts = await claudeFacts();
      if (!facts.available)
        return fail(facts.error || "Claude Code could not be started.", "unavailable", facts);

      /* Already signed in: do not force a second login. The user initiated
         this connection, which is what makes it explicit — not the browser. */
      if (!facts.authenticated){
        const started = await auth.login({});
        set({ loginUrl: started.url ?? null });

        const result = await auth.waitForAuthentication();
        if (!result.authenticated){
          const why = result.timedOut ? "The login timed out."
                    : result.cancelled ? "The login was cancelled."
                    : "The login did not complete.";
          return fail(why, "login_incomplete", await claudeFacts());
        }
        facts = await claudeFacts();
      }

      /* Logged in is not the same as permitted. */
      set({ step: "verifying", loginUrl: null, awaitingCode: false });
      const check = await auth.verify();
      if (!check.ok)
        return fail(check.message || "Claude Code could not run a request.",
                    check.code || "verify_failed", await claudeFacts());

      db.setSetting(KEY, {
        connected: true,
        account: facts.account,
        subscriptionType: facts.subscriptionType,
        connectedAt: Date.now()
      });

      return set({
        state: CONNECTED, step: null, error: null, loginUrl: null, note: null,
        account: facts.account, organization: facts.organization,
        subscriptionType: facts.subscriptionType,
        connectedAt: Date.now(), claude: facts
      });
    } catch (err){
      return fail(err.message || String(err), err.code || "connect_failed", state.claude);
    }
  }

  /* A failed connection is NOT a connection. Nothing is persisted, and the
     real reason is carried through rather than flattened. */
  function fail(message, code, claude){
    return set({ state: ERROR, step: null, loginUrl: null, awaitingCode: false,
                 error: { message, code }, claude: claude ?? state.claude });
  }

  /* ---------------------------------------------------------- disconnect */
  /* Clears the Research OS connection. Claude Code keeps its own credential,
     because it is not ours to discard — unless the user explicitly asks to
     sign out too, which is what switching accounts requires. */
  async function disconnect({ signOutClaudeCode = false } = {}){
    auth.cancelLogin();
    db.clearSetting(KEY);
    auth.clearAccessError();
    let note = null;
    if (signOutClaudeCode){
      const out = await auth.logout();
      note = out.ok ? "Signed out of Claude Code."
                    : "Could not sign out of Claude Code: " + out.output;
    }
    return set({ state: DISCONNECTED, step: null, error: null, loginUrl: null,
                 awaitingCode: false,
                 account: null, organization: null, subscriptionType: null,
                 connectedAt: null, note, claude: await claudeFacts() });
  }

  function cancel(){
    const res = auth.cancelLogin();
    if (state.state === CONNECTING)
      set({ state: DISCONNECTED, step: null, loginUrl: null, awaitingCode: false,
            note: "Connection cancelled." });
    return res;
  }

  /* Called when a session turn is refused. A connection that can no longer run
     anything is not connected, and saying otherwise would be a lie the user
     cannot see through. */
  function reportAccessFailure(message, code){
    if (state.state !== CONNECTED) return state;
    db.clearSetting(KEY);
    return set({ state: ERROR, step: null,
                 error: { message, code: code || "access_denied" } });
  }

  return { current, isConnected, restore, connect, disconnect, cancel,
           submitCode, noteAwaitingCode,
           reportAccessFailure, claudeFacts, KEY,
           STATES: { DISCONNECTED, CONNECTING, CONNECTED, ERROR } };
}

module.exports = { makeConnection, KEY };
