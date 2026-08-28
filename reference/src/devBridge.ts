/* Dev-only stand-in for the preload bridge.
 *
 * Installs itself ONLY when window.ros is absent — i.e. the renderer is open
 * in a plain browser rather than inside Electron. In the real app the preload
 * script always wins and this file does nothing.
 *
 * Purpose is UI iteration: layout and interaction can be checked without
 * restarting Electron. It is deliberately in-memory and lossy — it is not a
 * second implementation of the data layer, and nothing here should grow
 * behaviour that the SQLite layer doesn't have.
 */
import type { GraphNode, GraphEdge, Project, ResearchEvent } from "./types";

export function installDevBridge(){
  if (typeof window === "undefined" || (window as any).ros) return false;

  let projects: Project[] = [];
  let nodes: GraphNode[] = [];
  let edges: GraphEdge[] = [];
  let events: ResearchEvent[] = [];
  let msgs: any[] = [];
  const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 12)}`;
  const now = () => Date.now();

  const log = (e: Partial<ResearchEvent>) => {
    events.unshift({
      id: uid("evt"), projectId: e.projectId!, nodeId: e.nodeId ?? null,
      edgeId: e.edgeId ?? null, kind: e.kind!, actor: e.actor ?? "user",
      payload: e.payload ?? {}, at: now()
    });
  };

  const p0: Project = {
    id: uid("prj"), name: "Preview Project", status: "active",
    context: {}, createdAt: now(), updatedAt: now()
  };
  projects.push(p0);

  (window as any).ros = {
    projects: {
      list: async () => projects,
      create: async ({ name, context }: any) => {
        const p: Project = { id: uid("prj"), name, status: "active",
                             context: context ?? {}, createdAt: now(), updatedAt: now() };
        projects.push(p); log({ projectId: p.id, kind: "project_created", payload: { name } });
        return p;
      },
      update: async ({ id, name, status, context }: any) => {
        const p = projects.find(x => x.id === id)!;
        Object.assign(p, { name: name ?? p.name, status: status ?? p.status,
                           context: context ?? p.context, updatedAt: now() });
        log({ projectId: id, kind: "project_updated", payload: {} });
        return p;
      }
    },
    nodes: {
      list: async ({ projectId }: any) => nodes.filter(n => n.projectId === projectId),
      get:  async ({ id }: any) => nodes.find(n => n.id === id) ?? null,
      create: async (a: any) => {
        const n: GraphNode = {
          id: uid("nd"), projectId: a.projectId, type: a.type, title: a.title ?? "",
          body: a.body ?? {}, context: a.context ?? {},
          x: a.x ?? 0, y: a.y ?? 0, w: a.w ?? 260, h: a.h ?? 120,
          collapsed: false, pinned: false, tags: [], status: a.status ?? null,
          provider: a.provider ?? null, model: a.model ?? null, summary: a.summary ?? null,
          claudeSessionId: a.claudeSessionId ?? null, relPath: a.relPath ?? null,
          createdAt: now(), updatedAt: now()
        };
        nodes.push(n);
        log({ projectId: n.projectId, nodeId: n.id, kind: "node_created",
              payload: { type: n.type, title: n.title } });
        return n;
      },
      update: async (patch: any) => {
        const n = nodes.find(x => x.id === patch.id)!;
        const semantic = ["title","body","context","status","pinned"].some(k => patch[k] !== undefined);
        Object.assign(n, patch, { updatedAt: now() });
        if (!patch.silent)
          log({ projectId: n.projectId, nodeId: n.id,
                kind: semantic ? "node_updated" : "node_moved",
                payload: { title: n.title } });
        return { ...n };
      },
      remove: async ({ id }: any) => {
        const n = nodes.find(x => x.id === id) ?? null;
        if (n) log({ projectId: n.projectId, nodeId: id, kind: "node_deleted",
                     payload: { type: n.type, title: n.title } });
        nodes = nodes.filter(x => x.id !== id);
        edges = edges.filter(e => e.sourceId !== id && e.targetId !== id);
        return n;
      }
    },
    edges: {
      list: async ({ projectId }: any) => edges.filter(e => e.projectId === projectId),
      create: async (a: any) => {
        if (a.sourceId === a.targetId) throw new Error("A node cannot link to itself.");
        if (edges.some(e => e.sourceId === a.sourceId && e.targetId === a.targetId && e.rel === a.rel))
          throw new Error("That link already exists.");
        const e: GraphEdge = { id: uid("eg"), projectId: a.projectId, sourceId: a.sourceId,
                               targetId: a.targetId, rel: a.rel, metadata: a.metadata ?? {},
                               createdAt: now() };
        edges.push(e);
        log({ projectId: e.projectId, nodeId: e.sourceId, edgeId: e.id,
              kind: "edge_created", payload: { rel: e.rel } });
        return e;
      },
      remove: async ({ id }: any) => {
        const e = edges.find(x => x.id === id) ?? null;
        if (e) log({ projectId: e.projectId, edgeId: id, kind: "edge_deleted", payload: { rel: e.rel } });
        edges = edges.filter(x => x.id !== id);
        return e;
      },
      neighbours: async ({ nodeId }: any) => edges
        .filter(e => e.sourceId === nodeId || e.targetId === nodeId)
        .map(e => ({ ...e, dir: e.sourceId === nodeId ? "out" : "in",
                     otherId: e.sourceId === nodeId ? e.targetId : e.sourceId }))
    },
    timeline: async ({ projectId, limit = 200 }: any) =>
      events.filter(e => e.projectId === projectId).slice(0, limit),
    search: async ({ projectId, query }: any) => {
      const q = query.toLowerCase();
      return nodes.filter(n => n.projectId === projectId &&
        (n.title.toLowerCase().includes(q) ||
         JSON.stringify(n.context).toLowerCase().includes(q)))
        .map(n => ({ ...n, score: 0 }));
    },
    stats: async ({ projectId }: any) => ({
      nodes: nodes.filter(n => n.projectId === projectId).length,
      edges: edges.filter(e => e.projectId === projectId).length,
      events: events.filter(e => e.projectId === projectId).length,
      blobBytes: 0
    }),
    messages: {
      list: async ({ nodeId, limit = 200, beforeSeq }: any) => {
        const all = msgs.filter(m => m.nodeId === nodeId).sort((a, b) => a.seq - b.seq);
        if (beforeSeq !== undefined) return all.filter(m => m.seq < beforeSeq).slice(-limit);
        return all.slice(0, limit);
      },
      append: async ({ nodeId, role, content = "", metadata = {} }: any) => {
        const seq = msgs.filter(m => m.nodeId === nodeId).length + 1;
        const m = { id: uid("msg"), nodeId, seq, role, content, metadata, createdAt: now() };
        msgs.push(m); return m;
      },
      count: async ({ nodeId }: any) => msgs.filter(m => m.nodeId === nodeId).length,
      search: async () => []
    },
    chat: {
      send: async ({ chatNodeId, text }: any) => {
        const seq = msgs.filter(m => m.nodeId === chatNodeId).length + 1;
        const userMessage = { id: uid("msg"), nodeId: chatNodeId, seq, role: "user",
                              content: text, metadata: {}, createdAt: now() };
        msgs.push(userMessage);
        // The preview build has no provider. Report it through the same failure
        // path the real app uses, so the UI is exercised honestly rather than
        // faking a reply.
        return { ok: false, userMessage,
                 error: { message: "Preview build has no AI provider — run the desktop app.",
                          kind: "no_key", retryable: false },
                 contextStats: { messageTotal: seq, messagesIncluded: 0, connectedTotal: 0,
                                 connectedIncluded: 0, pinned: 0,
                                 projectContextFields: 0, chatContextFields: 0 } };
      },
      pin: async () => { throw new Error("Not available in preview."); },
      unpin: async () => null
    },
    context: {
      build: async ({ chatNodeId }: any) => {
        const chat = nodes.find(n => n.id === chatNodeId)!;
        const proj = projects.find(p => p.id === chat.projectId)!;
        const fields = (ctx: any, source: string) => Object.entries(ctx || {})
          .filter(([, f]: any) => f && typeof f.value === "string" && f.value.trim())
          .map(([key, f]: any) => ({ key, value: f.value, source }));
        const linked = edges
          .filter(e => e.sourceId === chatNodeId || e.targetId === chatNodeId)
          .map(e => {
            const oid = e.sourceId === chatNodeId ? e.targetId : e.sourceId;
            const other = nodes.find(n => n.id === oid);
            if (!other) return null;
            return { source: "node:" + other.id, id: other.id, type: other.type,
                     title: other.title, status: other.status, summary: null,
                     context: fields(other.context, "node:" + other.id),
                     relation: { rel: e.rel, direction: e.sourceId === chatNodeId ? "out" : "in",
                                 source: "edge:" + e.id, reason: null } };
          }).filter(Boolean) as any[];
        const recent = msgs.filter(m => m.nodeId === chatNodeId)
          .map(m => ({ source: "message:" + m.id, seq: m.seq, role: m.role,
                       content: m.content, createdAt: m.createdAt }));
        const pinned = linked.filter(n => n.relation.rel === "pinned_context");
        const connected = linked.filter(n => n.relation.rel !== "pinned_context");
        const sameProject = nodes.filter(n => n.projectId === proj.id).length;
        return {
          builtAt: now(),
          project: { source: "project:" + proj.id, id: proj.id, name: proj.name, status: proj.status },
          projectContext: fields(proj.context, "project:" + proj.id),
          chat: { source: "node:" + chat.id, id: chat.id, title: chat.title,
                  provider: (chat as any).provider ?? null,
                  model: (chat as any).model ?? null, summary: null },
          chatContext: fields(chat.context, "node:" + chat.id),
          pinnedNodes: pinned, connectedNodes: connected, recentMessages: recent,
          excluded: [
            { reason: "not linked to this chat",
              detail: Math.max(0, sameProject - linked.length - 1) + " other node(s) in this project",
              count: Math.max(0, sameProject - linked.length - 1) },
            { reason: "belongs to a different project",
              detail: projects.filter(p => p.id !== proj.id).map(p => p.name).join(", ") || "none",
              count: projects.filter(p => p.id !== proj.id).length }
          ],
          stats: { messageTotal: recent.length, messagesIncluded: recent.length,
                   connectedTotal: connected.length, connectedIncluded: connected.length,
                   pinned: pinned.length,
                   projectContextFields: fields(proj.context, "").length,
                   chatContextFields: fields(chat.context, "").length }
        };
      },
      preview: async () => { throw new Error("Not available in preview."); }
    },
    ai: {
      providers: async () => [{ id: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5",
        models: [{ id: "claude-opus-5", label: "Claude Opus 5" }],
        status: { provider: "anthropic", configured: false, storedInApp: false,
                  encryptedAtRest: false, fromEnvironment: false } }],
      setKey: async () => ({ configured: false, encrypted: false }),
      keyStatus: async () => ({ provider: "anthropic", configured: false, storedInApp: false,
                                encryptedAtRest: false, fromEnvironment: false })
    },
    claude: {
      /* The preview build has no Claude Code process. Report that through the
         same shape the real app uses rather than faking a session. */
      open: async () => ({ exists: true, running: false, claudeSessionId: null,
                           workspace: null, executable: null }),
      send: async () => { throw new Error("Preview build has no Claude Code — run the desktop app."); },
      close: async () => ({ closed: false }),
      status: async () => ({ exists: true, running: false }),
      available: async () => ({ available: false, executable: null }),
      onEvent: () => () => {},
      onWorkspaceFile: () => () => {}
    },
    selectedContext: {
      list: async ({ chatId }: any) => edges
        .filter(e => e.sourceId === chatId && e.rel === "selected_context")
        .map(e => nodes.find(n => n.id === e.targetId))
        .filter(Boolean)
        .map((n: any) => ({ ...n, description:
          n.context?.description?.value ?? n.summary ??
          (Object.values(n.context || {})[0] as any)?.value ?? null })),
      select: async ({ chatId, nodeId }: any) => {
        const e: GraphEdge = { id: uid("eg"), projectId: nodes.find(n => n.id === chatId)!.projectId,
          sourceId: chatId, targetId: nodeId, rel: "selected_context" as any,
          metadata: {}, createdAt: now() };
        edges.push(e); return e;
      },
      deselect: async ({ chatId, nodeId }: any) => {
        const e = edges.find(x => x.sourceId === chatId && x.targetId === nodeId &&
                                  x.rel === ("selected_context" as any)) ?? null;
        edges = edges.filter(x => x !== e); return e;
      }
    },
    workspace: {
      get: async () => ({ path: "(preview: no workspace)" }),
      reveal: async () => false
    },
    files: { list: async () => [], open: async () => false },
    blobs: { put: async () => ({ id: "dev", size: 0, deduped: false }), get: async () => null },
    app: {
      info: async () => ({ dbPath: "(in-memory preview)", version: "dev",
                           electron: "—", node: "—" }),
      revealDb: async () => { alert("Only available in the desktop app."); return false; }
    }
  };
  return true;
}
