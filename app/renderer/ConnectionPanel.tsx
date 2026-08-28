import { useCallback, useEffect, useState } from "react";
import type { ConnectionState } from "./types";

/* The Research OS <-> Claude Code connection, in four states.
 *
 *   Not connected   + [Connect Claude Code]
 *   Connecting…       complete authentication in your browser
 *   ● Connected       account and plan
 *   Connection failed + reason + [Try Again]
 *
 * Claude Code already holding credentials does NOT make this Connected. When
 * that is the case it is shown as a dim line under "Not connected", so the
 * distinction is visible rather than merely implied.
 */

export function useConnection(){
  const [state, setState] = useState<ConnectionState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    /* restore() decides the state at startup: connected only for a user who
       connected before AND whose Claude Code is still signed in as the same
       account. Never a silent login. */
    window.ros.connection.restore().then(setState).catch(() => {});
    return window.ros.connection.onChange(setState);
  }, []);

  const connect = useCallback(async () => {
    setBusy(true);
    try { setState(await window.ros.connection.connect()); }
    finally { setBusy(false); }
  }, []);

  const disconnect = useCallback(async (signOutClaudeCode = false) => {
    setBusy(true);
    try { setState(await window.ros.connection.disconnect({ signOutClaudeCode })); }
    finally { setBusy(false); }
  }, []);

  /* The code the user pastes from the browser. It goes straight to Claude
     Code's stdin; Research OS neither keeps nor inspects it. */
  const submitCode = useCallback(async (code: string) => {
    await window.ros.connection.submitCode({ code });
  }, []);

  const cancel = useCallback(async () => {
    await window.ros.connection.cancel().catch(() => {});
    setState(await window.ros.connection.get());
    setBusy(false);
  }, []);

  return {
    state, busy, connect, disconnect, cancel, submitCode,
    connected: state?.state === "connected"
  };
}

export default function ConnectionPanel({ conn }: { conn: ReturnType<typeof useConnection> }){
  const { state, connect, disconnect, cancel, submitCode } = conn;
  const [code, setCode] = useState("");

  if (!state) return (
    <div className="auth"><div className="auth-line">Checking Claude Code…</div></div>
  );

  const head = <div className="auth-line"><strong>Claude Code</strong></div>;

  if (state.state === "connecting") return (
    <div className="auth">
      {head}
      <div className="auth-line">
        {state.step === "verifying" ? "Verifying access…" : "Connecting…"}
      </div>
      <p className="dim">
        {state.step === "verifying"
          ? "Checking that Claude Code can actually run a request."
          : "Complete authentication in your browser."}
      </p>
      {state.loginUrl && (
        <p className="dim wrap">If the browser did not open, visit:<br /><code>{state.loginUrl}</code></p>
      )}

      {/* Claude Code falls back to a pasted code when the browser cannot hand
          the result back to it. Without somewhere to type it, the login can
          never finish. */}
      {state.awaitingCode && (
        <form className="code-row" onSubmit={(e) => {
          e.preventDefault();
          const value = code.trim();
          if (!value) return;
          setCode("");
          submitCode(value);
        }}>
          <label className="dim">Paste the code from your browser:</label>
          <input value={code} onChange={e => setCode(e.target.value)}
                 placeholder="code from claude.ai" autoFocus spellCheck={false} />
          <button className="primary" type="submit" disabled={!code.trim()}>Submit</button>
        </form>
      )}

      <button onClick={cancel}>Cancel</button>
    </div>
  );

  if (state.state === "connected") return (
    <div className="auth">
      {head}
      <div className="auth-line"><span className="dot running" /> Connected</div>
      {state.account && <p className="dim">Account: {state.account}</p>}
      {state.subscriptionType && <p className="dim">Plan: {state.subscriptionType}</p>}
      {state.claude?.subscriptionMismatch && (
        <p className="warn wrap">
          The stored login says “{state.claude.subscriptionMismatch.tokenSays}” but the
          account says “{state.claude.subscriptionMismatch.accountSays}”. Disconnect and
          sign out of Claude Code, then connect again to refresh it.
        </p>
      )}
      <div className="panel-actions">
        <button onClick={() => disconnect(false)}>Disconnect</button>
        {/* Switching accounts needs Claude Code's own login to run again, which
            only happens once it has been signed out. */}
        <button onClick={() => disconnect(true)}>Disconnect &amp; sign out of Claude Code</button>
      </div>
    </div>
  );

  if (state.state === "error") return (
    <div className="auth">
      {head}
      <div className="auth-line warn">Connection failed</div>
      <p className="error wrap">{state.error?.message}</p>
      {state.error?.code === "access_denied" && (
        <p className="dim wrap">
          Claude Code signed in successfully, but the account is not permitted to
          use it. This is an Anthropic account setting, not something Research OS
          can change.
        </p>
      )}
      <button className="primary" onClick={connect}>Try Again</button>
    </div>
  );

  /* disconnected */
  return (
    <div className="auth">
      {head}
      <div className="auth-line"><span className="dot" /> Not connected</div>
      {state.claude?.authenticated && (
        <p className="dim wrap">
          Claude Code is signed in{state.claude.account ? " as " + state.claude.account : ""},
          but it is not connected to Research OS yet.
        </p>
      )}
      {state.note && <p className="dim wrap">{state.note}</p>}
      {state.claude && !state.claude.available && (
        <p className="warn wrap">{state.claude.error}</p>
      )}
      <button className="primary" onClick={connect}
              disabled={state.claude ? !state.claude.available : false}>
        Connect Claude Code
      </button>
    </div>
  );
}
