import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GraphNode, Project, ChatMessage, ContextPackage, SelectedContextNode } from "./types";
import { NODE_META } from "./types";
import ContextInspector from "./ContextInspector";
import { DraftInput } from "./DraftField";

/* The chat is a view onto a persistent research object. Claude Code is the
   worker behind it: Research OS owns the session id, the workspace and the
   message record; Claude owns the reasoning. Nothing here holds conversation
   state that isn't already in SQLite. */

const PAGE = 30;

interface Props {
  chat: GraphNode;
  project: Project | null;
  allNodes: GraphNode[];
  onClose(): void;
  onPatch(p: Partial<GraphNode> & { id: string }): void;
  onGraphChanged(): void;
  onFocusNode(id: string): void;
}

type Denial = { tool: string; input?: any };

export default function ChatPanel(p: Props){
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [denials, setDenials] = useState<Denial[]>([]);
  const [tools, setTools] = useState<string[]>([]);
  const [selected, setSelected] = useState<SelectedContextNode[]>([]);
  const [picking, setPicking] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [pkg, setPkg] = useState<ContextPackage | null>(null);
  const [workspace, setWorkspace] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const scroll = () => requestAnimationFrame(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  });

  const loadMessages = useCallback(async () => {
    const [count, latest] = await Promise.all([
      window.ros.messages.count({ nodeId: p.chat.id }),
      window.ros.messages.list({ nodeId: p.chat.id, limit: PAGE, beforeSeq: Number.MAX_SAFE_INTEGER })
    ]);
    setTotal(count); setMessages(latest); scroll();
  }, [p.chat.id]);

  const loadContext = useCallback(async () => {
    try {
      setSelected(await window.ros.selectedContext.list({ chatId: p.chat.id }));
      setPkg(await window.ros.context.build({ chatNodeId: p.chat.id }));
    } catch (e: any){ setError(e.message); }
  }, [p.chat.id]);

  /* Open (or resume) the Claude Code session for this chat. */
  useEffect(() => {
    let cancelled = false;
    setError(null); setDenials([]); setStreaming(""); setTools([]);
    loadMessages(); loadContext();

    (async () => {
      try {
        const avail = await window.ros.claude.available();
        if (!avail.available){
          setError("Claude Code was not found on this machine. Install it, or set RESEARCH_OS_CLAUDE_PATH.");
          return;
        }
        const w = await window.ros.workspace.get({ projectId: p.chat.projectId });
        if (!cancelled) setWorkspace(w.path);
        const st = await window.ros.claude.open({ chatId: p.chat.id });
        if (!cancelled) setStatus(st);
      } catch (e: any){ if (!cancelled) setError(e.message); }
    })();

    return () => { cancelled = true; };
  }, [p.chat.id, p.chat.projectId, loadMessages, loadContext]);

  /* Streamed events from the Claude Code process. */
  useEffect(() => {
    const off = window.ros.claude.onEvent((ev: any) => {
      if (ev.chatId !== p.chat.id) return;
      switch (ev.type){
        case "delta":   setStreaming(s => s + ev.text); scroll(); break;
        case "tool-use": setTools(t => [...t, ev.name]); break;
        case "permission-denied":
          setDenials(d => [...d, { tool: ev.tool, input: ev.input }]); break;
        case "assistant":
          setStreaming(""); setMessages(m => [...m, ev.message]);
          setTotal(t => t + 1); scroll(); break;
        case "result":
          setBusy(false); setStreaming(""); setTools([]);
          if (ev.isError) setError("Claude Code reported an error for that turn.");
          loadContext(); break;
        case "error":  setBusy(false); setError(ev.message || "Claude Code error."); break;
        case "session-restarted":
          /* Recovered automatically: the stored session had no conversation on
             disk yet. Keep the chat usable and say so rather than erroring. */
          setError(null);
          setStatus((s: any) => s ? { ...s, running: true } : s);
          break;
        case "exit":
          setBusy(false);
          setStatus((s: any) => s ? { ...s, running: false } : s);
          if (ev.code !== 0)
            setError(ev.reason
              ? `Claude Code stopped: ${ev.reason}`
              : `Claude Code exited (code ${ev.code}).`);
          break;
      }
    });
    const offFile = window.ros.claude.onWorkspaceFile((ev: any) => {
      if (ev.projectId === p.chat.projectId) p.onGraphChanged();
    });
    return () => { off(); offFile(); };
  }, [p.chat.id, p.chat.projectId, loadContext]);

  const send = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft(""); setBusy(true); setError(null); setDenials([]);
    // optimistic user turn; the authoritative row arrives from main
    setMessages(m => [...m, { id: "pending", nodeId: p.chat.id,
      seq: (m.at(-1)?.seq ?? 0) + 1, role: "user", content: text,
      metadata: {}, createdAt: Date.now() }]);
    scroll();
    try {
      const res = await window.ros.claude.send({ chatId: p.chat.id, text });
      setMessages(m => [...m.filter(x => x.id !== "pending"), res.userMessage]);
      setStatus(res.status);
    } catch (e: any){
      setBusy(false); setError(e.message);
      loadMessages();   // reconcile from the database rather than guess
    }
  };

  const loadOlder = async () => {
    if (!messages.length) return;
    const el = logRef.current; const h = el?.scrollHeight ?? 0;
    const older = await window.ros.messages.list({
      nodeId: p.chat.id, limit: PAGE, beforeSeq: messages[0].seq });
    if (older.length){
      setMessages(m => [...older, ...m]);
      requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - h; });
    }
  };

  const addContext = async (nodeId: string) => {
    try { await window.ros.selectedContext.select({ chatId: p.chat.id, nodeId });
          await loadContext(); p.onGraphChanged(); }
    catch (e: any){ setError(e.message); }
  };
  const removeContext = async (nodeId: string) => {
    await window.ros.selectedContext.deselect({ chatId: p.chat.id, nodeId });
    await loadContext(); p.onGraphChanged();
  };

  const meta = NODE_META.chat;
  /* This scans every node in the project. Unmemoised it re-ran on each render —
     including every streamed token — which is a 1000-element filter per token
     on a large graph. The picker only needs it when it is open. */
  const candidates = useMemo(() => {
    if (!picking) return [];
    const selectedIds = new Set(selected.map(s => s.id));
    return p.allNodes.filter(n => n.id !== p.chat.id && !selectedIds.has(n.id));
  }, [picking, selected, p.allNodes, p.chat.id]);

  return (
    <aside className="chatpanel">
      <header>
        <span className="g" style={{ color: meta.hue }}>{meta.glyph}</span>
        <div className="titles">
          <DraftInput key={p.chat.id + ":title"} className="ctitle"
                      value={p.chat.title} placeholder="Untitled chat"
                      onCommit={v => p.onPatch({ id: p.chat.id, title: v })} />
          <div className="sub">
            {p.project?.name ?? "—"} ·{" "}
            <span className={status?.running ? "live" : "dead"}>
              {status?.running ? "Claude Code live" : "not running"}
            </span>
            {workspace && <> · <span title={workspace}>workspace</span></>}
          </div>
        </div>
        <button onClick={() => setShowContext(v => !v)} className={showContext ? "on" : ""}
                title="Show exactly what Claude can see">Context</button>
        <button onClick={p.onClose}>×</button>
      </header>

      {/* Selected context — references to nodes, resolved live */}
      <div className="selctx">
        <div className="row">
          <span className="lbl">Context</span>
          <button className="mini" onClick={() => setPicking(v => !v)}>+ add</button>
          {workspace && (
            <button className="mini" title={workspace}
                    onClick={() => window.ros.workspace.reveal({ projectId: p.chat.projectId })}>
              open workspace
            </button>
          )}
        </div>
        <div className="chips">
          {selected.map(s => (
            <span key={s.id} className="chip" title={s.description || "no description yet"}>
              <button className="nav" onClick={() => p.onFocusNode(s.id)}>
                <span style={{ color: NODE_META[s.type]?.hue }}>{NODE_META[s.type]?.glyph}</span>
                {s.title || s.type}
              </button>
              <button className="x" onClick={() => removeContext(s.id)}>×</button>
            </span>
          ))}
          {!selected.length && <span className="none">nothing selected — Claude sees project + chat context only</span>}
        </div>
        {picking && (
          <div className="picker">
            {candidates.map(n => (
              <button key={n.id} onClick={() => { addContext(n.id); setPicking(false); }}>
                <span style={{ color: NODE_META[n.type]?.hue }}>{NODE_META[n.type]?.glyph}</span>
                {n.title || `(untitled ${n.type})`}
                <span className="ty">{n.type}</span>
              </button>
            ))}
            {!candidates.length && <div className="none">no other nodes in this project</div>}
          </div>
        )}
      </div>

      {showContext && pkg && <ContextInspector pkg={pkg} onClose={() => setShowContext(false)} />}

      <div className="clog" ref={logRef}
           onScroll={e => { if ((e.target as HTMLDivElement).scrollTop < 40) loadOlder(); }}>
        {messages.length < total && (
          <button className="older" onClick={loadOlder}>
            load {total - messages.length} earlier message(s)
          </button>
        )}
        {!total && !streaming && (
          <p className="hint">
            Claude Code runs in this project's workspace and can query Research OS
            for context through the local MCP bridge. Files it creates become nodes
            on your canvas automatically.
          </p>
        )}
        {messages.map(m => (
          <div key={m.id + ":" + m.seq} className={"cmsg " + m.role}>
            <div className="body">{m.content}</div>
            {m.role === "assistant" && m.metadata?.usage && (
              <div className="mmeta">
                {m.metadata.usage.output_tokens ?? m.metadata.usage.outputTokens ?? "?"} out
                {m.metadata.latencyMs ? ` · ${(Number(m.metadata.latencyMs)/1000).toFixed(1)}s` : ""}
                {m.metadata.costUsd ? ` · $${Number(m.metadata.costUsd).toFixed(4)}` : ""}
              </div>
            )}
          </div>
        ))}
        {streaming && <div className="cmsg assistant"><div className="body">{streaming}</div></div>}
        {busy && !streaming && (
          <div className="cmsg assistant pending">
            {tools.length ? `using ${tools[tools.length - 1].replace(/^mcp__researchos__/, "")}…` : "thinking…"}
          </div>
        )}

        {denials.map((d, i) => (
          <div key={i} className="denial">
            <b>Claude was blocked from using {d.tool}</b>
            <div className="hint">
              Filesystem and shell actions stay under Claude Code's permission model.
              Nothing was changed.
            </div>
          </div>
        ))}

        {error && <div className="cerr">{error}<div className="hint">Your message was saved.</div></div>}
      </div>

      <div className="composer">
        <textarea rows={2} value={draft} placeholder="Ask Claude about this research…  (Enter to send)"
                  onChange={e => setDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey){ e.preventDefault(); send(); } }} />
        <button className="primary" onClick={send} disabled={busy || !draft.trim()}>
          {busy ? "…" : "Send"}
        </button>
      </div>
    </aside>
  );
}
