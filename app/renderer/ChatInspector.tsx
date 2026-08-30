import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Chat, ChatStatus, CanonicalSession, CanonicalTool,
              LogicalMessage } from "./types";

/* The provenance shape the canonical session ships. Rendering it richly is a
   later milestone; this panel still shows the same three lists. */
type SessionFiles = CanonicalSession["files"];
import { buildThread, toolLabel, toolStatus } from "./thread.mjs";
import type { ThreadItem } from "./thread.mjs";
import { buildFileRows } from "./files.mjs";

/* One node, one Claude Code session, one continuous thread.
 *
 * This panel owns no session state. It holds a snapshot, a draft, a tab and a
 * scroll position — everything else is read from the canonical session the
 * backend derives from Claude's JSONL and live stream. It never parses a
 * stream, never merges two sources, and never keeps its own message history:
 * an earlier version did, and showed every completed tool twice.
 *
 * Updates arrive as an identity-only notification and are answered by
 * re-requesting the whole snapshot, so a local turn, live tool activity and an
 * external Claude Code write all travel one path.
 */

type Tab = "thread" | "branches" | "files";

export default function ChatInspector({ chat, status, onClose, onChanged }: {
  chat: Chat; status?: ChatStatus; onClose(): void; onChanged(): void;
}){
  const [tab, setTab] = useState<Tab>("thread");
  const [session, setSession] = useState<CanonicalSession | null>(null);
  const [branchLeaf, setBranchLeaf] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  /* Snapshots can overtake each other: an external change can trigger a second
     request while the first is in flight. The revision is monotonic per chat,
     so an older snapshot is dropped rather than overwriting newer state. */
  const revision = useRef(0);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const s = await window.ros.chats.session({ chatId: chat.id });
      setSession(prev => {
        if (prev && s.revision < revision.current) return prev;   // stale
        revision.current = s.revision;
        return s;
      });
    } catch (e: any){ setErr(e?.message || String(e)); }
  }, [chat.id]);

  /* Switching chats resets everything: no history may leak between nodes. */
  useEffect(() => {
    revision.current = 0;
    setBranchLeaf(null);
    setSession(null);
    setTab("thread");
    load();
  }, [load]);

  /* Exactly one listener, torn down on unmount and on chat change. */
  useEffect(() => window.ros.chats.onSessionUpdated((u) => {
    if (u.chatId !== chat.id) return;
    if (u.revision && u.revision < revision.current) return;
    load();
  }), [chat.id, load]);

  const send = async () => {
    if (!text.trim()) return;
    setSending(true); setErr(null);
    try {
      await window.ros.chats.send({ chatId: chat.id, text });
      setText("");
      /* The backend also pushes session:updated; this just avoids waiting on
         the coalescing window. */
      await load();
    } catch (e: any){ setErr(e?.message || String(e)); }
    finally { setSending(false); }
  };

  const openInClaude = async (target: "desktop" | "terminal") => {
    setErr(null);
    try {
      const r = await window.ros.chats.openInClaudeCode({ chatId: chat.id, target });
      if (!r.opened) setErr((r.reason || "Could not open it.") + "  " + r.command);
    } catch (e: any){ setErr(e?.message || String(e)); }
  };

  const meta = session?.metadata;
  const live = session?.liveState;
  const unavailable = session && session.identity.available === false;

  /* One derived state name, from liveState — never inferred from whether a
     message happens to exist. */
  const state = live?.starting || status?.starting ? "starting"
              : live?.busy ? "busy"
              : live?.running ? "running"
              : live?.lastError || status?.lastError ? "error"
              : "idle";
  const stateLabel = { starting: "opening…", busy: "Claude is working…",
                       running: "session open", error: "error", idle: "not running" }[state];

  return (
    <aside className="panel thread-panel" onMouseDown={e => e.stopPropagation()}>
      <div className="panel-head">
        <div className="head-title">
          <strong>{meta?.title || chat.title}</strong>
          <span className="dim head-sub">
            <span className={"dot " + (state === "idle" ? "" : state)} /> {stateLabel}
            {meta?.titleSource === "research-os" && " · unnamed session"}
            {session ? " · rev " + session.revision : ""}
          </span>
        </div>
        <button className="link" onClick={onClose}>close</button>
      </div>

      <div className="panel-actions">
        <button onClick={() => openInClaude("desktop")}>Open in Claude Code</button>
        <button onClick={() => openInClaude("terminal")} title="Resume in a terminal">terminal</button>
        <button onClick={load}>Refresh</button>
        <button onClick={() => window.ros.chats.close({ chatId: chat.id }).catch(() => {})}>
          Stop
        </button>
        <button className="danger" onClick={async () => {
          await window.ros.chats.remove({ id: chat.id }); onClose(); onChanged();
        }}>Delete node</button>
      </div>

      {err && <p className="error wrap">{err}</p>}
      {unavailable && (
        <p className="warn wrap">
          No Claude Code session log for this chat yet. {session?.identity.reason}
        </p>
      )}

      <nav className="tabs">
        {(["thread", "branches", "files"] as Tab[]).map(t => (
          <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t}
            {t === "branches" && session?.branches.abandoned.length
              ? " (" + session.branches.abandoned.length + ")" : ""}
          </button>
        ))}
      </nav>

      {tab === "thread" &&
        <Thread session={session} chatId={chat.id} branchLeaf={branchLeaf}
                onClearBranch={() => setBranchLeaf(null)} busy={state === "busy"} />}
      {tab === "branches" &&
        <Branches session={session}
                  onPick={(leaf) => { setBranchLeaf(leaf); setTab("thread"); }} />}
      {tab === "files" && <Files files={session?.files || null} />}

      <div className="send">
        <textarea value={text} placeholder="Message this Claude Code session…  (Ctrl+Enter to send)"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); }} />
        <button className="primary" disabled={sending || !text.trim()} onClick={send}>
          {sending ? "Waiting…" : "Send"}
        </button>
      </div>
    </aside>
  );
}

/* ---------------------------------------------------------------- thread */
function Thread({ session, chatId, branchLeaf, onClearBranch, busy }: {
  session: CanonicalSession | null; chatId: string;
  branchLeaf: string | null; onClearBranch(): void; busy: boolean;
}){
  const box = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  const [newBelow, setNewBelow] = useState(false);

  /* An abandoned branch is a different question from "what is this session",
     so it is fetched explicitly and never merged into canonical state. */
  const [branch, setBranch] = useState<LogicalMessage[] | null>(null);
  useEffect(() => {
    if (!branchLeaf){ setBranch(null); return; }
    let alive = true;
    window.ros.chats.conversation({ chatId, leafUuid: branchLeaf })
      .then(b => { if (alive) setBranch(b.messages || []); })
      .catch(() => {});
    return () => { alive = false; };
  }, [branchLeaf, chatId]);

  const { items } = buildThread(session);
  const last = items.length ? items[items.length - 1].key : "";

  const scrollToBottom = () => {
    const el = box.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setNewBelow(false);
  };

  /* Follow new activity only if the reader is already at the bottom. Someone
     who scrolled up to read history is never yanked back down; they get a
     marker instead. */
  useLayoutEffect(() => {
    if (!box.current) return;
    if (atBottom.current) scrollToBottom();
    else if (items.length) setNewBelow(true);
  }, [last, items.length]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    atBottom.current = near;
    if (near) setNewBelow(false);
  };

  if (branch){
    const shown = branch.filter(m => m.kind === "user" || m.kind === "assistant" ||
                                     m.kind === "compact-summary");
    return (
      <div className="thread-wrap">
        <p className="dim branch-note">
          Showing an abandoned branch. <button className="link" onClick={onClearBranch}>
            back to the session</button>
        </p>
        <div className="thread" ref={box}>
          {shown.map(m => (
            <div key={m.uuid} className={"turn " + m.kind}>
              <div className="turn-role">{m.kind}</div>
              <div className="turn-text">
                {(m.blocks || []).filter(b => b.type === "text").map(b => b.text).join("").trim()}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!session) return <div className="thread-wrap"><p className="dim">Loading…</p></div>;
  if (!items.length)
    return (
      <div className="thread-wrap">
        <p className="dim">
          No conversation yet. Send a message to start this Claude Code session.
        </p>
      </div>
    );

  return (
    <div className="thread-wrap">
      <div className="thread" ref={box} onScroll={onScroll}>
        {items.map((item, i) => (
          /* A tool call and the answer that follows it are two API messages,
             so they stay two events — but repeating the "Claude" header
             between them makes one turn read as two. The header is shown only
             when the speaker actually changes. */
          <Turn key={item.key} item={item}
                continued={i > 0 && items[i - 1].kind === item.kind
                           && item.kind === "assistant"} />
        ))}
        {busy && <div className="turn assistant working"><span className="dim">Claude is working…</span></div>}
      </div>
      {newBelow && (
        <button className="new-below" onClick={scrollToBottom}>new activity ↓</button>
      )}
    </div>
  );
}

/* One logical message: its text, then the tools it called, in order. */
function Turn({ item, continued = false }: { item: ThreadItem; continued?: boolean }){
  const role = item.kind === "user" ? "You"
             : item.kind === "assistant" ? "Claude"
             : item.kind === "summary" ? "Summary of earlier conversation"
             : item.kind === "notice" ? "" : item.kind;

  if (item.kind === "notice")
    return <div className="turn notice"><span className="dim">— {item.text || "session resumed"} —</span></div>;

  /* Badges, not prose: they say what kind of turn this is without repeating
     the speaker on a continuation. */
  const badges: string[] = [];
  if (item.thinking) badges.push("thought");
  if (item.refs.length) badges.push(item.refs.length + " image" + (item.refs.length > 1 ? "s" : ""));
  if (item.state === "UNRESOLVED") badges.push("live");
  if (item.state === "OBSERVED-NONCOMMITTED") badges.push("not in history");

  const label = continued ? "" : role;
  const showRole = !!label || badges.length > 0;

  return (
    <div className={"turn " + item.kind + (item.isError ? " bad" : "")
                    + (continued ? " continued" : "")}>
      {showRole && (
        <div className="turn-role"
             title={badges.includes("not in history")
               ? "Claude did this, but it never reached its session history" : undefined}>
          {label}
          {badges.map((b, i) => (
            <span key={b} className="dim">{(label || i > 0) ? " · " : ""}{b}</span>
          ))}
        </div>
      )}
      {item.text && <div className="turn-text">{item.text}</div>}
      {item.tools.map((t: CanonicalTool) => <ToolCard key={t.toolUseId} tool={t} />)}
    </div>
  );
}

/* Deliberately small: name, what it did, and what it touched. No command
   output, no file contents, no payloads. */
function ToolCard({ tool }: { tool: CanonicalTool }){
  const label = toolLabel(tool);
  const st = toolStatus(tool);
  const r = tool.resultSummary;
  return (
    <div className={"tool" + (tool.isError ? " bad" : "") + (tool.pending ? " pending" : "")}>
      <span className="tool-name">{tool.name || "tool"}</span>
      <span className="tool-status">{st}</span>
      {label && <span className="tool-arg wrap">{short(label)}</span>}
      {r?.numLines != null && <span className="dim">{r.numLines} lines</span>}
      {r?.hasStdout && <span className="dim">output</span>}
    </div>
  );
}

/* ----------------------------------------------------------- branches */
function Branches({ session, onPick }:
  { session: CanonicalSession | null; onPick(leaf: string): void }){
  if (!session) return <p className="dim">Loading…</p>;
  const { active, abandoned, forkPoints } = session.branches;
  if (!active && !abandoned.length) return <p className="dim">No branches.</p>;
  return (
    <div className="section">
      <p className="dim">
        Claude's session log is a tree. {abandoned.length + (active ? 1 : 0)} branch
        {abandoned.length === 0 ? "" : "es"}, {forkPoints.length} fork
        point{forkPoints.length === 1 ? "" : "s"}.
      </p>
      {abandoned.map(b => (
        <div key={b.leafUuid} className="branch">
          <button className="link" onClick={() => onPick(b.leafUuid)}>○ abandoned branch</button>
          <span className="dim"> · {b.length} records
            {b.divergesAt ? " · forked at " + b.divergesAt.slice(0, 8) + "…" : ""}</span>
        </div>
      ))}
      {!abandoned.length && <p className="dim">Only the live branch.</p>}
    </div>
  );
}

/* -------------------------------------------------------------- files
   File-centric, because that is how the canonical model is shaped: one entry
   per file, carrying every operation on it in the order they happened.

   The status beside each operation is the point of this view. "Claude edited
   auth.js" and "Claude tried to edit auth.js" and "Claude edited auth.js but
   its history has no record" are three different facts, and the backend
   already tells them apart — this just refuses to flatten them. */
function Files({ files }: { files: SessionFiles | null }){
  if (!files) return <p className="dim">Loading…</p>;
  const { rows, counts } = buildFileRows(files);
  const commands = files.executed || [];

  if (!rows.length && !commands.length)
    return (
      <p className="dim">
        No file operations recorded for this session.
        {" "}Searches and commands, if any, are not shown here.
      </p>
    );

  return (
    <div className="section">
      {rows.length > 0 && (
        <>
          <div className="files-head">
            FILES ({rows.length})
            {counts.failed ? <span className="dim"> · {counts.failed} failed</span> : null}
            {counts.inFlight ? <span className="dim"> · {counts.inFlight} in progress</span> : null}
            {counts.notRecorded
              ? <span className="dim"> · {counts.notRecorded} not in history</span> : null}
          </div>
          {rows.map(row => (
            <div key={row.key} className={"prov" + (row.unsettled ? " unsettled" : "")}>
              <div className="prov-path mono wrap" title={row.path}>{row.shortPath}</div>
              {row.runs.map(op => (
                <div key={op.key} className="prov-op">
                  <span className="prov-verb">
                    {op.label}{op.count > 1 ? " ×" + op.count : ""}
                  </span>
                  <span className={"prov-status " + op.statusKind} title={op.statusTitle}>
                    {op.statusLabel}
                  </span>
                  {op.tool && <span className="dim">{op.tool}</span>}
                </div>
              ))}
            </div>
          ))}
        </>
      )}

      {commands.length > 0 && (
        <div>
          <div className="files-head">EXECUTED ({commands.length})</div>
          {commands.map(c =>
            /* Commands stay a separate list. A command may well have changed
               files, but the log never says which, so none is inferred. */
            <div key={c.toolUseId} className={"mono wrap file" + (c.ok ? "" : " bad")}>
              {(c.command || "(command not recorded)").slice(0, 110)}
            </div>)}
        </div>
      )}
    </div>
  );
}

/* Long absolute paths are unreadable in a narrow panel; the tail identifies
   the file. */
function short(p: string){
  if (!p) return "";
  if (p.length < 60) return p;
  const parts = p.split(/[\\/]/);
  return parts.length <= 3 ? p : "…" + parts.slice(-3).join("/");
}
