/* Shared vocabulary between the data layer and the UI.
   Node types and relationship types are open-ended by design (§26, §44): the
   UI must never switch exhaustively on them in a way that breaks when a new
   kind is added. */

export type NodeType =
  | "chat" | "note" | "paper" | "file" | "diagram"
  | "hypothesis" | "experiment" | "finding" | "task";

export type RelType =
  | "references" | "worked_on" | "derived_from" | "supports" | "contradicts"
  | "depends_on" | "related_to" | "created_from" | "tested_by" | "explains"
  | "extends" | "promoted_from"
  // Per-chat pinning is a graph edge, not a node flag: Paper B may be pinned
  // into Chat A and irrelevant to Chat C.
  | "pinned_context"
  // Phase 2B: the user's explicit choice of which nodes matter to a chat, and
  // what Claude Code produced while that chat was running.
  | "selected_context" | "created" | "modified";

/* A context field keeps its provenance alongside its value. An opaque
   AI-written string here would destroy §39, so the shape forbids it. */
export interface StoredContextField {
  value: string;
  sourceNodeIds?: string[];
  updatedAt?: number;
  updatedBy?: "user" | "ai";
}
export type StructuredContext = Record<string, StoredContextField>;

export interface Project {
  id: string;
  name: string;
  status: string;
  context: StructuredContext;
  createdAt: number;
  updatedAt: number;
}

export interface GraphNode {
  id: string;
  projectId: string;
  type: NodeType;
  title: string;
  body: Record<string, unknown>;
  context: StructuredContext;
  x: number; y: number; w: number; h: number;
  collapsed: boolean;
  pinned: boolean;
  tags: string[];
  status: string | null;
  /* Chat metadata. Lives on the node so the graph stays provider-independent:
     a chat records which provider/model produced it without the app being
     built around either. `summary` is deliberately its own field, never a key
     inside `context` — an AI-written recap must not be mistakable for the
     context the researcher wrote. */
  provider: string | null;
  model: string | null;
  summary: string | null;
  /* Set on chat nodes: Research OS generates and owns this id so a session can
     be resumed without ever parsing Claude's private session storage. */
  claudeSessionId: string | null;
  /* Set on file nodes: path relative to the project workspace, and the unique
     key the watcher uses to find-or-create rather than duplicate. */
  relPath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface GraphEdge {
  id: string;
  projectId: string;
  sourceId: string;
  targetId: string;
  rel: RelType;
  metadata: { reason?: string; summary?: string; at?: number };
  createdAt: number;
}

export interface ResearchEvent {
  id: string;
  projectId: string;
  nodeId: string | null;
  edgeId: string | null;
  kind: string;
  actor: "user" | "ai";
  payload: Record<string, any>;
  at: number;
}

/* Per-type presentation. Keeping this as data rather than branching code is
   what makes adding a node type a one-line change (§26). */
export const NODE_META: Record<NodeType, { label: string; glyph: string; hue: string }> = {
  chat:       { label: "Chat",       glyph: "◍", hue: "var(--t-chat)" },
  note:       { label: "Note",       glyph: "✎", hue: "var(--t-note)" },
  paper:      { label: "Paper",      glyph: "▤", hue: "var(--t-paper)" },
  file:       { label: "File",       glyph: "⌘", hue: "var(--t-file)" },
  diagram:    { label: "Diagram",    glyph: "◈", hue: "var(--t-diagram)" },
  hypothesis: { label: "Hypothesis", glyph: "◇", hue: "var(--t-hypothesis)" },
  experiment: { label: "Experiment", glyph: "⚗", hue: "var(--t-experiment)" },
  finding:    { label: "Finding",    glyph: "★", hue: "var(--t-finding)" },
  task:       { label: "Task",       glyph: "☑", hue: "var(--t-task)" }
};

export const REL_META: Record<RelType, { label: string; dashed?: boolean }> = {
  references:    { label: "references" },
  worked_on:     { label: "worked on" },
  derived_from:  { label: "derived from" },
  supports:      { label: "supports" },
  contradicts:   { label: "contradicts", dashed: true },
  depends_on:    { label: "depends on" },
  related_to:    { label: "related to", dashed: true },
  created_from:  { label: "created from" },
  tested_by:     { label: "tested by" },
  explains:      { label: "explains" },
  extends:       { label: "extends" },
  promoted_from: { label: "promoted from" },
  pinned_context: { label: "pinned", dashed: true },
  selected_context: { label: "context", dashed: true },
  created: { label: "created" },
  modified: { label: "modified", dashed: true }
};

/* ------------------------------------------------------------ chat + context */

export interface ChatMessage {
  id: string;
  nodeId: string;
  seq: number;
  role: "user" | "assistant" | "system" | "tool" | string;
  content: string;
  metadata: Record<string, any>;
  createdAt: number;
}

/* Every entry carries `source` so the UI can show provenance and a future
   answer can cite what it used. */
export interface ContextField {
  key: string; value: string; source: string;
  updatedAt?: number | null; updatedBy?: string;
}

export interface ContextNode {
  source: string; id: string; type: NodeType; title: string;
  status: string | null; summary: string | null;
  context: ContextField[];
  relation?: { rel: RelType; direction: "in" | "out"; source: string; reason: string | null };
}

export interface ContextPackage {
  builtAt: number;
  project: { source: string; id: string; name: string; status: string } | null;
  projectContext: ContextField[];
  chat: { source: string; id: string; title: string;
          provider: string | null; model: string | null; summary: string | null };
  chatContext: ContextField[];
  pinnedNodes: ContextNode[];
  connectedNodes: ContextNode[];
  recentMessages: { source: string; seq: number; role: string; content: string; createdAt: number }[];
  excluded: { reason: string; detail: string; count: number }[];
  stats: {
    messageTotal: number; messagesIncluded: number;
    connectedTotal: number; connectedIncluded: number; pinned: number;
    projectContextFields: number; chatContextFields: number;
  };
}

export interface ChatSendResult {
  ok: boolean;
  userMessage: ChatMessage;
  assistantMessage?: ChatMessage;
  error?: { message: string; kind: string; retryable: boolean };
  contextStats: ContextPackage["stats"];
}

/* A node selected as context, with its CURRENT description resolved at read
   time — never a stored copy. */
export interface SelectedContextNode extends GraphNode {
  description: string | null;
}

export interface ClaudeStatus {
  exists: boolean;
  chatId?: string;
  claudeSessionId?: string | null;
  running?: boolean;
  busy?: boolean;
  workspace?: string | null;
  executable?: string | null;
}

export interface AIProviderInfo {
  id: string; label: string; defaultModel: string | null;
  models: { id: string; label: string }[];
  status?: { provider: string; configured: boolean; storedInApp: boolean;
             encryptedAtRest: boolean; fromEnvironment: boolean };
}

/* The preload bridge, typed. */
declare global {
  interface Window {
    ros: {
      projects: {
        list(): Promise<Project[]>;
        create(a: { name: string; context?: StructuredContext }): Promise<Project>;
        update(a: { id: string; name?: string; status?: string; context?: StructuredContext }): Promise<Project>;
      };
      nodes: {
        list(a: { projectId: string }): Promise<GraphNode[]>;
        get(a: { id: string }): Promise<GraphNode | null>;
        create(a: Partial<GraphNode> & { projectId: string; type: NodeType }): Promise<GraphNode>;
        update(a: Partial<GraphNode> & { id: string; silent?: boolean }): Promise<GraphNode>;
        remove(a: { id: string }): Promise<GraphNode | null>;
      };
      edges: {
        list(a: { projectId: string }): Promise<GraphEdge[]>;
        create(a: { projectId: string; sourceId: string; targetId: string;
                    rel: RelType; metadata?: object }): Promise<GraphEdge>;
        remove(a: { id: string }): Promise<GraphEdge | null>;
        neighbours(a: { nodeId: string }): Promise<(GraphEdge & { dir: "in" | "out"; otherId: string })[]>;
      };
      timeline(a: { projectId: string; limit?: number; since?: number; afterSeq?: number }): Promise<ResearchEvent[]>;
      messages: {
        list(a: { nodeId: string; limit?: number; afterSeq?: number; beforeSeq?: number }): Promise<ChatMessage[]>;
        append(a: { nodeId: string; role: string; content?: string; metadata?: object }): Promise<ChatMessage>;
        count(a: { nodeId: string }): Promise<number>;
        search(a: { projectId: string; query: string; limit?: number }): Promise<any[]>;
      };
      chat: {
        send(a: { chatNodeId: string; text: string; providerId?: string; model?: string }): Promise<ChatSendResult>;
        pin(a: { chatId: string; nodeId: string }): Promise<GraphEdge>;
        unpin(a: { chatId: string; nodeId: string }): Promise<GraphEdge | null>;
      };
      context: {
        build(a: { chatNodeId: string; projectId?: string }): Promise<ContextPackage>;
        preview(a: { chatNodeId: string }): Promise<{ package: ContextPackage; prompt: { system: string; messages: any[] } }>;
      };
      claude: {
        open(a: { chatId: string }): Promise<ClaudeStatus>;
        send(a: { chatId: string; text: string }): Promise<{ userMessage: ChatMessage; status: ClaudeStatus }>;
        close(a: { chatId: string }): Promise<{ closed: boolean; how?: string }>;
        status(a: { chatId: string }): Promise<ClaudeStatus>;
        available(): Promise<{ available: boolean; executable: string | null }>;
        onEvent(cb: (ev: any) => void): () => void;
        onWorkspaceFile(cb: (ev: any) => void): () => void;
      };
      selectedContext: {
        list(a: { chatId: string }): Promise<SelectedContextNode[]>;
        select(a: { chatId: string; nodeId: string; reason?: string }): Promise<GraphEdge>;
        deselect(a: { chatId: string; nodeId: string }): Promise<GraphEdge | null>;
      };
      workspace: {
        get(a: { projectId: string }): Promise<{ path: string }>;
        reveal(a: { projectId: string }): Promise<boolean>;
      };
      files: {
        list(a: { projectId: string }): Promise<GraphNode[]>;
        open(a: { nodeId: string }): Promise<boolean>;
      };
      ai: {
        providers(): Promise<AIProviderInfo[]>;
        setKey(a: { provider: string; apiKey: string | null }): Promise<{ configured: boolean; encrypted: boolean }>;
        keyStatus(a: { provider: string }): Promise<AIProviderInfo["status"]>;
      };
      search(a: { projectId: string; query: string; limit?: number }): Promise<(GraphNode & { score: number })[]>;
      stats(a: { projectId: string }): Promise<{ nodes: number; edges: number; events: number; blobBytes: number }>;
      blobs: {
        put(a: { projectId: string; kind: string; mime: string; bytes: Uint8Array }): Promise<{ id: string; size: number; deduped: boolean }>;
        get(a: { id: string }): Promise<{ id: string; mime: string; kind: string; size: number; dataUrl: string } | null>;
      };
      app: {
        info(): Promise<{ dbPath: string; version: string; electron: string; node: string }>;
        revealDb(): Promise<boolean>;
      };
    };
  }
}
