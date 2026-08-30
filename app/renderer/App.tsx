import { useCallback, useEffect, useMemo, useState } from "react";
import type { Chat, ChatStatus, ClaudeLocation, Project } from "./types";
import ConnectionPanel, { useConnection } from "./ConnectionPanel";
import ChatInspector from "./ChatInspector";
import { createSessionStore } from "./sessionStore.mjs";

/* Phase 1 UI. It exists to exercise the session model, not to be designed:
   pick a folder, drop chat nodes on a canvas, click one to resume its session.
   The session id is shown on every node because in this phase it *is* the
   thing being validated. */

export default function App(){
  const [claude, setClaude] = useState<ClaudeLocation | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [chats, setChats] = useState<Chat[]>([]);
  const [status, setStatus] = useState<Record<string, ChatStatus>>({});
  /* Claude's own name for each session, read from the canonical session.
     Research OS's database title ("Chat 3") is only the fallback for a
     session that has not named itself yet. There is no second title
     generator — this is the same value the inspector shows. */
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string | null>(null);
  /* One store for the whole window. Both the canvas (which wants a title) and
     the inspector (which wants everything) read the same snapshot, so a
     `session:updated` costs one fetch rather than one per listener.
     Deliberately never disposed: its lifetime is the window's, not this
     component's, and StrictMode unmounts and remounts once in development —
     disposing there would leave the memoized store permanently dead. Its one
     listener goes away with the page. */
  const sessions = useMemo(() => createSessionStore({
    fetchSession: (chatId) => window.ros.chats.session({ chatId }),
    onUpdated: (cb) => window.ros.chats.onSessionUpdated(cb)
  }), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* The Claude Code connection is its own concern and its own state. It gates
     chat creation but never touches the chat <-> session mapping. */
  const conn = useConnection();

  useEffect(() => {
    window.ros.claude.locate().then(setClaude).catch(() => {});
    window.ros.projects.list().then(setProjects).catch(() => {});
    /* Session state is pushed from the main process — a session that exits on
       its own must not need a click to be noticed. */
    const offStatus = window.ros.chats.onStatus((s) =>
      setStatus(prev => ({ ...prev, [s.chatId]: s })));
    return () => { offStatus(); };
  }, []);

  /* A session that renames itself — or is renamed by Claude Code running
     outside Research OS — updates the node without a click. The canvas
     subscribes per chat and reads one field; the store does the fetching, and
     the inspector shares whatever it fetched. */
  useEffect(() => {
    const offs = chats.map(c => sessions.subscribe(c.id, (cs) =>
      setTitles(prev => prev[c.id] === cs.metadata.title
        ? prev : { ...prev, [c.id]: cs.metadata.title })));
    return () => { for (const off of offs) off(); };
  }, [chats, sessions]);


  const run = useCallback(async <T,>(label: string, fn: () => Promise<T>) => {
    setBusy(label); setError(null);
    try { return await fn(); }
    catch (err: any){ setError(err?.message || String(err)); return undefined; }
    finally { setBusy(null); }
  }, []);

  const loadChats = useCallback(async (p: Project) => {
    const list = await window.ros.chats.list({ projectId: p.id });
    setChats(list);
    const entries = await Promise.all(
      list.map(c => window.ros.chats.status({ chatId: c.id })));
    setStatus(Object.fromEntries(entries.map(s => [s.chatId, s])));
    /* Titles come from the canonical session, the same object the inspector
       consumes, so a node and its panel can never disagree about a name. The
       subscription above fetches them; the database title stands in until it
       arrives. */
    setTitles(prev => Object.fromEntries(
      list.map(c => [c.id, prev[c.id] || c.title])));
  }, []);

  const openProject = useCallback(async (p: Project) => {
    const fresh = await window.ros.projects.open({ id: p.id });
    setProject(fresh);
    setSelected(null);
    await loadChats(fresh);
  }, [loadChats]);

  /* ------------------------------------------------------- project picker */
  if (!project){
    return (
      <div className="picker">
        <h1>Research OS</h1>
        <p className="sub">Phase 1 — one chat node, one Claude Code session.</p>

        <ConnectionPanel conn={conn} />

        <button className="primary" onClick={() => run("choose", async () => {
          const p = await window.ros.projects.choose();
          if (p){ setProjects(await window.ros.projects.list()); await openProject(p); }
        })}>Open a project folder…</button>

        {projects.length > 0 && (
          <div className="recent">
            <h2>Recent</h2>
            {projects.map(p => (
              <button key={p.id} className="row" onClick={() => run("open", () => openProject(p))}>
                <strong>{p.name}</strong><span className="path">{p.path}</span>
              </button>
            ))}
          </div>
        )}
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  /* --------------------------------------------------------------- canvas */
  const selectedChat = chats.find(c => c.id === selected) || null;

  return (
    <div className="app">
      <header>
        <button className="link" onClick={() => { setProject(null); setChats([]); }}>← Projects</button>
        <div className="title">
          <strong>{project.name}</strong>
          <span className="path" title={project.path}>{project.path}</span>
        </div>
        <span className="auth-line" title={conn.state?.account || ""}>
          <span className={"dot" + (conn.connected ? " running" : "")} />
          {conn.connected ? "Connected" : "Not connected"}
        </span>
        {!conn.connected && (
          <button onClick={() => conn.connect()} disabled={conn.busy}>
            {conn.busy ? "Connecting…" : "Connect Claude Code"}
          </button>
        )}
        <button
          className="primary"
          disabled={busy === "create" || !claude?.found || !conn.connected}
          title={!claude?.found ? "Claude Code was not found"
               : !conn.connected ? "Connect Claude Code before creating a chat" : ""}
          onClick={() => run("create", async () => {
            /* Placed on a loose grid; position is cosmetic, the session is not. */
            const n = chats.length;
            const res = await window.ros.chats.create({
              projectId: project.id,
              x: 40 + (n % 4) * 260,
              y: 40 + Math.floor(n / 4) * 150
            });
            if (res){ await loadChats(project); setSelected(res.chat.id); }
          })}
        >{busy === "create" ? "Starting a session…" : "+ Chat"}</button>
      </header>

      {error && <p className="error bar">{error}</p>}

      <div className="canvas" onMouseDown={() => setSelected(null)}>
        {chats.map(chat => (
          <ChatNode
            key={chat.id}
            chat={chat}
            title={titles[chat.id]}
            status={status[chat.id]}
            selected={chat.id === selected}
            onSelect={() => setSelected(chat.id)}
            onOpen={() => run("open:" + chat.id, async () => {
              const s = await window.ros.chats.open({ chatId: chat.id });
              setStatus(prev => ({ ...prev, [chat.id]: s }));
            })}
            onMoved={(x, y) => {
              setChats(prev => prev.map(c => c.id === chat.id ? { ...c, x, y } : c));
              window.ros.chats.move({ id: chat.id, x, y }).catch(() => {});
            }}
          />
        ))}
        {chats.length === 0 && <p className="empty">No chats yet. Use “+ Chat”.</p>}
      </div>

      {selectedChat && (
        <ChatInspector
          chat={selectedChat}
          sessions={sessions}
          status={status[selectedChat.id]}
          onClose={() => setSelected(null)}
          onChanged={() => loadChats(project)}
        />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- node */
function ChatNode({ chat, title, status, selected, onSelect, onOpen, onMoved }: {
  chat: Chat; title?: string; status?: ChatStatus; selected: boolean;
  onSelect(): void; onOpen(): void; onMoved(x: number, y: number): void;
}){
  const [pos, setPos] = useState({ x: chat.x, y: chat.y });
  useEffect(() => setPos({ x: chat.x, y: chat.y }), [chat.x, chat.y]);

  /* Drag on the node body; the click that ends a drag must not also open a
     session, so movement is tracked and a real drag suppresses the click. */
  const onMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    onSelect();
    const start = { mx: e.clientX, my: e.clientY, x: pos.x, y: pos.y };
    let moved = false;
    const move = (ev: MouseEvent) => {
      const dx = ev.clientX - start.mx, dy = ev.clientY - start.my;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      setPos({ x: start.x + dx, y: start.y + dy });
    };
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      const next = { x: start.x + (ev.clientX - start.mx), y: start.y + (ev.clientY - start.my) };
      if (moved) onMoved(next.x, next.y);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const state = status?.starting ? "starting"
              : status?.running ? (status.busy ? "busy" : "running")
              : status?.lastError ? "error" : "stopped";

  return (
    <div
      className={"node" + (selected ? " selected" : "") + " " + state}
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={onMouseDown}
      onDoubleClick={onOpen}
    >
      <div className="node-head">
        <span className={"dot " + state} />
        <span className="provider">Claude Code</span>
      </div>
      <div className="node-title">{title || chat.title || "Untitled"}</div>
      <div className="node-session" title={chat.sessionId}>{chat.sessionId.slice(0, 8)}…</div>
      <button className="node-open" onMouseDown={e => e.stopPropagation()} onClick={onOpen}
              disabled={state === "starting"}>
        {state === "starting" ? "Opening…"
          : state === "running" || state === "busy" ? "Session open"
          : "Open session"}
      </button>
    </div>
  );
}
