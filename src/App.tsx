import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Canvas, { type Camera } from "./Canvas";
import Inspector from "./Inspector";
import ChatPanel from "./ChatPanel";
import type { GraphNode, GraphEdge, NodeType, Project, ResearchEvent, RelType } from "./types";
import { NODE_META, REL_META } from "./types";

const SPAWNABLE: NodeType[] = ["chat","note","paper","file","diagram","hypothesis","experiment","finding","task"];

export default function App(){
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [events, setEvents] = useState<ResearchEvent[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [cam, setCam] = useState<Camera>({ x: 200, y: 120, z: 1 });
  const [linking, setLinking] = useState<string | null>(null);
  const [menu, setMenu] = useState<null | { wx:number; wy:number; cx:number; cy:number }>(null);
  const [inspect, setInspect] = useState<string | null>(null);
  const [openChat, setOpenChat] = useState<string | null>(null);
  const [pane, setPane] = useState<"none"|"timeline"|"search">("none");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<GraphNode[]>([]);
  const [palette, setPalette] = useState(false);
  /* Draft name for the new-project dialog; null means closed. Electron does not
     implement window.prompt() — it throws — so naming happens in-app. */
  const [naming, setNaming] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<{dbPath:string; electron:string; node:string} | null>(null);

  const project = projects.find(p => p.id === projectId) || null;

  /* ------------------------------------------------------------- boot */
  useEffect(() => { (async () => {
    try {
      setInfo(await window.ros.app.info());
      // Seeding happens in the main process — the renderer only reads. Two
      // StrictMode effect runs racing to create a default project is exactly
      // how duplicates appear.
      const ps = await window.ros.projects.list();
      setProjects(ps);
      if (ps.length) setProjectId(ps[0].id);
    } catch (e:any){ setErr(e.message); }
  })(); }, []);

  const reload = useCallback(async (pid: string) => {
    try {
      const [n, e, t] = await Promise.all([
        window.ros.nodes.list({ projectId: pid }),
        window.ros.edges.list({ projectId: pid }),
        window.ros.timeline({ projectId: pid, limit: 200 })
      ]);
      setNodes(n); setEdges(e); setEvents(t);
    } catch (ex:any){ setErr(ex.message); }
  }, []);

  useEffect(() => { if (projectId) reload(projectId); }, [projectId, reload]);

  /* The workspace watcher emits one event per file. Measured: writing 60 files
     produced 60 renderer notifications, and each one used to run a full reload
     (nodes.list is 18ms on a 1000-node project, plus edges and timeline) and a
     full re-render. Importing an existing repo therefore reloaded the graph
     hundreds of times while the user was trying to work. Coalesce the burst
     into one reload on a trailing edge. */
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const reloadSoon = useCallback(() => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = null;
      const pid = projectIdRef.current;
      if (pid) reload(pid);
    }, 300);
  }, [reload]);

  useEffect(() => () => { if (reloadTimer.current) clearTimeout(reloadTimer.current); }, []);

  /* ------------------------------------------------------- mutations */

  /* Dragging writes to local state every frame but only reaches SQLite on
     commit — otherwise a single drag is hundreds of disk writes and hundreds
     of timeline entries. */
  const onMove = useCallback((id: string, x: number, y: number, commit: boolean) => {
    setNodes(ns => ns.map(n => n.id === id ? { ...n, x, y } : n));
    if (commit) window.ros.nodes.update({ id, x, y, silent: true }).catch(e => setErr(e.message));
  }, []);

  const spawn = useCallback(async (type: NodeType, wx: number, wy: number) => {
    if (!projectId) return;
    try {
      const n = await window.ros.nodes.create({
        projectId, type, title: "", x: Math.round(wx), y: Math.round(wy),
        w: 260, h: type === "note" ? 150 : 120,
        body: {}, context: {},
        // provider/model are chat metadata, not a global app setting
        ...(type === "chat" ? { provider: "anthropic", model: "claude-opus-5" } : {})
      });
      setNodes(ns => [...ns, n]);
      setSelected(new Set([n.id]));
      if (type === "chat") setOpenChat(n.id); else setInspect(n.id);
      reload(projectId);
    } catch (e:any){ setErr(e.message); }
  }, [projectId, reload]);

  /* Create a chat that already references whatever is selected on the canvas.
     The selection can be completely heterogeneous — that is the point. */
  const chatWithSelection = useCallback(async () => {
    if (!projectId) return;
    const ctx = [...selected];
    const anchor = nodes.find(n => n.id === ctx[0]);
    try {
      const chat = await window.ros.nodes.create({
        projectId, type: "chat", title: "",
        x: Math.round((anchor?.x ?? 0) + 300), y: Math.round(anchor?.y ?? 0),
        w: 260, h: 120, body: {}, context: {}
      });
      for (const nodeId of ctx)
        await window.ros.selectedContext.select({ chatId: chat.id, nodeId }).catch(() => {});
      setSelected(new Set([chat.id]));
      setOpenChat(chat.id);
      reload(projectId);
    } catch (e: any){ setErr(e.message); }
  }, [projectId, selected, nodes, reload]);

  const connect = useCallback(async (sourceId: string, targetId: string, rel: RelType = "related_to") => {
    if (!projectId) return;
    try {
      const e = await window.ros.edges.create({ projectId, sourceId, targetId, rel });
      setEdges(es => [...es, e]);
      reload(projectId);
    } catch (ex:any){ setErr(ex.message); }
  }, [projectId, reload]);

  const removeSelected = useCallback(async () => {
    if (!selected.size || !projectId) return;
    const names = nodes.filter(n => selected.has(n.id)).map(n => n.title || n.type);
    if (!confirm(`Delete ${selected.size} node(s)?\n\n${names.join(", ")}\n\nLinks to them go too. The timeline keeps the record.`)) return;
    for (const id of selected) await window.ros.nodes.remove({ id }).catch(()=>{});
    setSelected(new Set()); setInspect(null);
    reload(projectId);
  }, [selected, nodes, projectId, reload]);

  const createProject = useCallback(async (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    try {
      const p = await window.ros.projects.create({ name: clean, context: {} });
      setProjects(await window.ros.projects.list());
      setProjectId(p.id);
      setNaming(null);
    } catch (e:any){ setErr(e.message); }
  }, []);

  /* Refetching the timeline after every patch cost an extra IPC round trip and
     a second full re-render per edit. The timeline is only on screen when its
     pane is open, so only refresh it then. Read through a ref so patchNode
     keeps a stable identity. */
  const paneRef = useRef(pane);
  paneRef.current = pane;

  const patchNode = useCallback(async (patch: Partial<GraphNode> & { id: string }) => {
    try {
      const n = await window.ros.nodes.update(patch);
      setNodes(ns => ns.map(x => x.id === n.id ? n : x));
      if (projectId && paneRef.current === "timeline")
        window.ros.timeline({ projectId, limit: 200 }).then(setEvents);
    } catch (e:any){ setErr(e.message); }
  }, [projectId]);

  /* ------------------------------------------------------- shortcuts */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /input|textarea/i.test((e.target as HTMLElement)?.tagName || "");
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k"){
        e.preventDefault(); setPalette(v => !v); return;
      }
      if (typing) return;
      if (e.key === "Escape"){ setMenu(null); setPalette(false); setLinking(null); setNaming(null); return; }
      if (e.key === "Delete" || e.key === "Backspace"){ e.preventDefault(); removeSelected(); return; }
      // spawn at viewport centre
      const centre = () => ({
        x: (window.innerWidth/2 - 260 - cam.x)/cam.z,
        y: (window.innerHeight/2 - cam.y)/cam.z
      });
      const map: Record<string, NodeType> = {
        c:"chat", n:"note", p:"paper", d:"diagram",
        h:"hypothesis", x:"experiment", f:"finding", t:"task"
      };
      const t = map[e.key.toLowerCase()];
      if (t){ const c = centre(); spawn(t, c.x, c.y); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cam, spawn, removeSelected]);

  /* ---------------------------------------------------------- search */
  useEffect(() => {
    if (!projectId || pane !== "search") return;
    const t = setTimeout(async () => {
      if (!query.trim()){ setHits([]); return; }
      try { setHits(await window.ros.search({ projectId, query })); }
      catch (e:any){ setErr(e.message); }
    }, 160);
    return () => clearTimeout(t);
  }, [query, projectId, pane]);

  const focusNode = (id: string) => {
    const n = nodes.find(x => x.id === id); if (!n) return;
    setCam({ x: window.innerWidth/2 - (n.x + n.w/2), y: window.innerHeight/2 - (n.y + n.h/2), z: 1 });
    setSelected(new Set([id])); setInspect(id);
  };

  const inspected = nodes.find(n => n.id === inspect) || null;

  /* Canvas props must keep a stable identity or the memoised node cards below
     re-render on every parent render, which defeats the point. */
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const openNode = useCallback((id: string) => {
    const n = nodesRef.current.find(x => x.id === id);
    if (n?.type === "chat"){ setOpenChat(id); setInspect(null); }
    else setInspect(id);
  }, []);

  const openMenu = useCallback((wx: number, wy: number, cx: number, cy: number) =>
    setMenu({ wx, wy, cx, cy }), []);

  return (
    <div className="app" onClick={() => menu && setMenu(null)}>
      <header className="topbar">
        <div className="brand">Research OS</div>
        <select value={projectId ?? ""} onChange={e => setProjectId(e.target.value)}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button onClick={() => setNaming("")}>+ Project</button>

        <span className="sep" />
        <span className="counts">{nodes.length} nodes · {edges.length} links</span>
        {selected.size > 0 && (
          <button onClick={chatWithSelection} title="Create a chat that references the selected nodes as context">
            Chat with {selected.size} selected
          </button>
        )}
        <span className="grow" />
        <button className={pane==="search"?"on":""} onClick={() => setPane(pane==="search"?"none":"search")}>Search</button>
        <button className={pane==="timeline"?"on":""} onClick={() => setPane(pane==="timeline"?"none":"timeline")}>Timeline</button>
        <button onClick={() => setPalette(true)} title="Ctrl/Cmd+K">⌘K</button>
      </header>

      {linking && (
        <div className="linkbar">
          Linking from <b>{nodes.find(n=>n.id===linking)?.title || "node"}</b> — click a target, or Esc to cancel
        </div>
      )}

      <div className="stage">
        <Canvas
          nodes={nodes} edges={edges} cam={cam} setCam={setCam}
          selected={selected} setSelected={setSelected}
          onMove={onMove}
          onOpen={openNode}
          onConnect={connect}
          onContextMenu={openMenu}
          linking={linking} setLinking={setLinking}
        />

        {inspected && (
          <Inspector
            node={inspected}
            edges={edges}
            nodes={nodes}
            project={project}
            onClose={() => setInspect(null)}
            onPatch={patchNode}
            onFocus={focusNode}
            onUnlink={async (id) => {
              await window.ros.edges.remove({ id });
              if (projectId) reload(projectId);
            }}
            onProjectPatch={async (ctx) => {
              if (!project) return;
              const p = await window.ros.projects.update({ id: project.id, context: ctx });
              setProjects(ps => ps.map(x => x.id === p.id ? p : x));
            }}
          />
        )}

        {openChat && nodes.find(n => n.id === openChat) && (
          <ChatPanel
            chat={nodes.find(n => n.id === openChat)!}
            project={project}
            onClose={() => setOpenChat(null)}
            allNodes={nodes}
            onPatch={patchNode}
            onGraphChanged={reloadSoon}
            onFocusNode={focusNode}
          />
        )}

        {pane !== "none" && (
          <aside className="side">
            <header>
              <span>{pane === "timeline" ? "Research timeline" : "Search"}</span>
              <button onClick={() => setPane("none")}>×</button>
            </header>
            {pane === "search" && (
              <>
                <input autoFocus className="q" placeholder="Search this project…"
                       value={query} onChange={e => setQuery(e.target.value)} />
                <div className="list">
                  {hits.map(h => (
                    <div key={h.id} className="row" onClick={() => focusNode(h.id)}>
                      <span className="g">{NODE_META[h.type]?.glyph}</span>
                      <span className="t">{h.title || NODE_META[h.type]?.label}</span>
                      <span className="k">{h.type}</span>
                    </div>
                  ))}
                  {query && !hits.length && <div className="none">Nothing matched.</div>}
                </div>
              </>
            )}
            {pane === "timeline" && (
              <div className="list">
                {events.map(ev => (
                  <div key={ev.id} className="ev" onClick={() => ev.nodeId && focusNode(ev.nodeId)}>
                    <span className="when">{new Date(ev.at).toLocaleString(undefined,
                      { month:"short", day:"numeric", hour:"2-digit", minute:"2-digit" })}</span>
                    <span className={"kind " + (ev.actor === "ai" ? "ai" : "")}>{ev.kind.replace(/_/g," ")}</span>
                    {ev.payload?.title && <span className="det">{ev.payload.title}</span>}
                    {ev.payload?.rel && <span className="det">{REL_META[ev.payload.rel as RelType]?.label ?? ev.payload.rel}</span>}
                  </div>
                ))}
                {!events.length && <div className="none">No activity yet.</div>}
              </div>
            )}
          </aside>
        )}
      </div>

      {menu && (
        <div className="menu" style={{ left: menu.cx, top: menu.cy }} onClick={e => e.stopPropagation()}>
          <div className="mh">Create here</div>
          {SPAWNABLE.map(t => (
            <button key={t} onClick={() => { spawn(t, menu.wx, menu.wy); setMenu(null); }}>
              <span className="g" style={{ color: NODE_META[t].hue }}>{NODE_META[t].glyph}</span>
              {NODE_META[t].label}
            </button>
          ))}
        </div>
      )}

      {naming !== null && (
        <div className="palette-wrap" onClick={() => setNaming(null)}>
          <form className="palette" onClick={e => e.stopPropagation()}
                onSubmit={e => { e.preventDefault(); createProject(naming); }}>
            {/* Escape is handled here, not by the global shortcut handler: that
                one bails out early while the user is typing in a field. */}
            <input autoFocus placeholder="Project name — Enter to create, Esc to cancel"
                   value={naming} onChange={e => setNaming(e.target.value)}
                   onKeyDown={e => { if (e.key === "Escape"){ e.stopPropagation(); setNaming(null); } }} />
            <div className="dlg">
              <button type="button" onClick={() => setNaming(null)}>Cancel</button>
              <button type="submit" className="go" disabled={!naming.trim()}>Create project</button>
            </div>
          </form>
        </div>
      )}

      {palette && (
        <div className="palette-wrap" onClick={() => setPalette(false)}>
          <div className="palette" onClick={e => e.stopPropagation()}>
            <input autoFocus placeholder="Create a node, or search…" value={query}
                   onChange={e => setQuery(e.target.value)} />
            <div className="pl">
              {SPAWNABLE.filter(t => !query || NODE_META[t].label.toLowerCase().includes(query.toLowerCase()))
                .map(t => (
                <button key={t} onClick={() => {
                  const c = { x: (window.innerWidth/2 - cam.x)/cam.z, y: (window.innerHeight/2 - cam.y)/cam.z };
                  spawn(t, c.x, c.y); setPalette(false); setQuery("");
                }}>
                  <span className="g" style={{ color: NODE_META[t].hue }}>{NODE_META[t].glyph}</span>
                  New {NODE_META[t].label}
                </button>
              ))}
              <button onClick={() => { setPalette(false); setPane("timeline"); }}>◷ Show timeline</button>
              <button onClick={() => { setPalette(false); setPane("search"); }}>⌕ Search project</button>
              <button onClick={() => window.ros.app.revealDb()}>⌸ Reveal database file</button>
            </div>
          </div>
        </div>
      )}

      <footer className="statusbar">
        <span>{project?.name}</span>
        <span className="grow" />
        {info && <span className="mono">electron {info.electron} · node {info.node}</span>}
        <span className="mono" title={info?.dbPath}>local · sqlite</span>
      </footer>

      {err && <div className="err" onClick={() => setErr(null)}>{err} <b>×</b></div>}
    </div>
  );
}
