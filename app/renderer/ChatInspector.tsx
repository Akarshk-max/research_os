import { useCallback, useEffect, useState } from "react";
import type { Chat, ChatStatus, ConversationView, ToolEvent, FileRelations } from "./types";

/* Proof that the reconstruction works.
 *
 * Everything shown here is Claude Code's own session data, read back and
 * rebuilt: the title Claude chose, the conversation along the live branch, the
 * branches that were abandoned, the tools it ran and the files it touched.
 * Nothing on this screen is a Research OS approximation.
 *
 * Deliberately plain — the canvas visualisation comes later.
 */

type Tab = "conversation" | "branches" | "activity" | "files";

export default function ChatInspector({ chat, status, onClose, onChanged }: {
  chat: Chat; status?: ChatStatus; onClose(): void; onChanged(): void;
}){
  const [tab, setTab] = useState<Tab>("conversation");
  const [view, setView] = useState<ConversationView | null>(null);
  const [files, setFiles] = useState<FileRelations | null>(null);
  const [live, setLive] = useState<ToolEvent[]>([]);
  const [branchLeaf, setBranchLeaf] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    setErr(null);
    try {
      const [v, f] = await Promise.all([
        window.ros.chats.conversation({ chatId: chat.id }),
        window.ros.chats.files({ chatId: chat.id })
      ]);
      setView(v); setFiles(f);
    } catch (e: any){ setErr(e?.message || String(e)); }
  }, [chat.id]);

  useEffect(() => { setBranchLeaf(null); setLive([]); load(); }, [load]);

  /* Live tool activity while a turn runs; the session log is re-read when the
     turn finishes, and it is authoritative. */
  useEffect(() => window.ros.chats.onActivity((ev) => {
    if (ev.chatId !== chat.id) return;
    setLive(prev => {
      const next = prev.filter(e => e.toolCallId !== ev.event.toolCallId);
      return [...next, ev.event];
    });
  }), [chat.id]);

  const send = async () => {
    if (!text.trim()) return;
    setSending(true); setErr(null);
    try {
      await window.ros.chats.send({ chatId: chat.id, text });
      setText("");
      await load();                       // the session log has grown
    } catch (e: any){ setErr(e?.message || String(e)); }
    finally { setSending(false); }
  };

  /* The desktop app is the default: it is the nicer interface, and its
     `claude://resume` handler imports this exact session id. The terminal
     remains available for anyone who prefers the CLI. */
  const openInClaude = async (target: "desktop" | "terminal") => {
    setErr(null);
    try {
      const r = await window.ros.chats.openInClaudeCode({ chatId: chat.id, target });
      if (!r.opened) setErr((r.reason || "Could not open it.") + "  " + r.command);
    } catch (e: any){ setErr(e?.message || String(e)); }
  };

  const unavailable = view && view.available === false;

  return (
    <aside className="panel wide" onMouseDown={e => e.stopPropagation()}>
      <div className="panel-head">
        <strong>{view?.title || chat.title}</strong>
        <button className="link" onClick={onClose}>close</button>
      </div>

      <dl className="ident">
        <dt>Session</dt><dd className="mono">{chat.sessionId}</dd>
        <dt>Directory</dt><dd className="mono wrap">{chat.cwd}</dd>
        <dt>Title from</dt>
        <dd>{view?.titleSource || "—"}{view?.leafSource ? " · leaf from " + view.leafSource : ""}</dd>
        <dt>State</dt>
        <dd>{status?.starting ? "opening…"
           : status?.running ? (status.busy ? "working…" : "session open")
           : "not running"}</dd>
      </dl>

      <div className="panel-actions">
        <button className="primary" onClick={() => openInClaude("desktop")}>
          Open in Claude Code
        </button>
        <button onClick={() => openInClaude("terminal")} title="Resume in a terminal instead">
          in terminal
        </button>
        <button onClick={load}>Refresh</button>
        <button onClick={() => window.ros.chats.close({ chatId: chat.id }).catch(() => {})}>
          Stop session
        </button>
        <button className="danger" onClick={async () => {
          await window.ros.chats.remove({ id: chat.id }); onClose(); onChanged();
        }}>Delete node</button>
      </div>

      {err && <p className="error wrap">{err}</p>}
      {unavailable && (
        <p className="warn wrap">
          No Claude Code session log for this chat yet. {view?.reason}
        </p>
      )}

      <nav className="tabs">
        {(["conversation", "branches", "activity", "files"] as Tab[]).map(t => (
          <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>
            {t}
            {t === "branches" && view?.branches?.length ? " (" + view.branches.length + ")" : ""}
            {t === "activity" && view?.toolEvents?.length ? " (" + view.toolEvents.length + ")" : ""}
          </button>
        ))}
      </nav>

      {tab === "conversation" && <Conversation view={view} branchLeaf={branchLeaf} chatId={chat.id} />}
      {tab === "branches" && <Branches view={view} onPick={(leaf) => { setBranchLeaf(leaf); setTab("conversation"); }} />}
      {tab === "activity" && <Activity events={view?.toolEvents || []} live={live} />}
      {tab === "files" && <Files files={files} />}

      <div className="send">
        <textarea value={text} placeholder="Send a message to this session…"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); }} />
        <button className="primary" disabled={sending || !text.trim()} onClick={send}>
          {sending ? "Waiting…" : "Send"}
        </button>
      </div>
    </aside>
  );
}

/* ------------------------------------------------------- conversation */
function Conversation({ view, branchLeaf, chatId }:
  { view: ConversationView | null; branchLeaf: string | null; chatId: string }){
  const [messages, setMessages] = useState(view?.messages || []);
  const [label, setLabel] = useState<string | null>(null);

  useEffect(() => {
    if (!branchLeaf){ setMessages(view?.messages || []); setLabel(null); return; }
    window.ros.chats.conversation({ chatId, leafUuid: branchLeaf })
      .then(b => { setMessages(b.messages || []); setLabel(b.active ? "live branch" : "abandoned branch"); })
      .catch(() => {});
  }, [branchLeaf, view, chatId]);

  const shown = messages.filter(m => m.kind === "user" || m.kind === "assistant" ||
                                     m.kind === "compact-summary");
  if (!shown.length) return <p className="dim">No conversation yet.</p>;

  return (
    <div className="section">
      {label && <p className="dim">Showing the {label}.</p>}
      {shown.map(m => {
        const text = (m.blocks || [])
          .filter(b => b.type === "text").map(b => b.text).join("").trim();
        const tools = (m.blocks || []).filter(b => b.type === "tool_use");
        const thinking = (m.blocks || []).some(b => b.type === "thinking");
        return (
          <div key={m.uuid} className={"msg " + m.kind}>
            <div className="msg-role">
              {m.kind === "user" ? "User" : m.kind === "assistant" ? "Assistant" : m.kind}
              {m.recordUuids && m.recordUuids.length > 1 &&
                <span className="dim"> · {m.recordUuids.length} records</span>}
              {thinking && <span className="dim"> · thought</span>}
            </div>
            {text && <div className="msg-text">{text}</div>}
            {tools.map(t => (
              <div key={t.id} className="msg-tool">→ {t.name}
                {t.input?.file_path ? " " + short(t.input.file_path) : ""}
                {t.input?.command ? " " + String(t.input.command).slice(0, 70) : ""}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/* ----------------------------------------------------------- branches */
function Branches({ view, onPick }:
  { view: ConversationView | null; onPick(leaf: string): void }){
  const list = view?.branches || [];
  if (!list.length) return <p className="dim">No branches.</p>;
  return (
    <div className="section">
      <p className="dim">
        Claude's session log is a tree. {list.length} branch{list.length === 1 ? "" : "es"},
        {" "}{view?.branchPoints?.length || 0} fork point{view?.branchPoints?.length === 1 ? "" : "s"}.
      </p>
      {list.map(b => (
        <div key={b.leafUuid} className={"branch" + (b.active ? " active" : "")}>
          <button className="link" onClick={() => onPick(b.leafUuid)}>
            {b.active ? "● live branch" : "○ abandoned branch"}
          </button>
          <span className="dim"> · {b.length} records
            {b.divergesAt ? " · forked at " + b.divergesAt.slice(0, 8) + "…" : ""}</span>
        </div>
      ))}
    </div>
  );
}

/* ----------------------------------------------------------- activity */
function Activity({ events, live }: { events: ToolEvent[]; live: ToolEvent[] }){
  const all = [...events, ...live];
  if (!all.length) return <p className="dim">No tool activity recorded.</p>;
  return (
    <div className="section">
      {all.map((e, i) => (
        <div key={e.toolCallId + ":" + i} className={"act" + (e.isError ? " bad" : "")}>
          <span className="act-op">{e.file?.operation || (e.pending ? "…" : "")}</span>
          <span className="act-tool">{e.toolName}</span>
          <span className="act-arg wrap">
            {e.file?.command ? e.file.command.slice(0, 90)
              : e.file?.path ? short(e.file.path)
              : ""}
          </span>
          {e.isError && <span className="error"> failed</span>}
          {e.pending && <span className="dim"> running…</span>}
        </div>
      ))}
    </div>
  );
}

/* -------------------------------------------------------------- files */
function Files({ files }: { files: FileRelations | null }){
  if (!files) return <p className="dim">Loading…</p>;
  const group = (label: string, list: { path: string }[]) =>
    list.length ? (
      <div key={label}>
        <div className="files-head">{label}</div>
        {list.map(f => <div key={f.path} className="mono wrap file">{short(f.path)}</div>)}
      </div>
    ) : null;

  const any = files.read?.length || files.modified?.length ||
              files.created?.length || files.executed?.length;
  if (!any) return <p className="dim">No files or commands recorded.</p>;

  return (
    <div className="section">
      {group("READ", files.read || [])}
      {group("MODIFIED", files.modified || [])}
      {group("CREATED", files.created || [])}
      {files.executed?.length ? (
        <div>
          <div className="files-head">EXECUTED</div>
          {files.executed.map((c, i) =>
            <div key={i} className={"mono wrap file" + (c.ok ? "" : " bad")}>
              {c.command.slice(0, 110)}
            </div>)}
        </div>
      ) : null}
    </div>
  );
}

/* Long absolute paths are unreadable in a narrow panel; the tail is the part
   that identifies the file. */
function short(p: string){
  if (!p) return "";
  const parts = p.split(/[\\/]/);
  return parts.length <= 3 ? p : "…" + parts.slice(-3).join("/");
}
