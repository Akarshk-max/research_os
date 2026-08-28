/* The renderer's view of the world. Deliberately small: a project is a
   directory, a chat is a Claude Code session on the canvas. */

export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  openedAt: number;
}

export interface Chat {
  id: string;
  projectId: string;
  title: string;
  provider: string;
  /* The Claude Code session this node *is*. Not a display detail — it is the
     node's identity, which is why it is shown in the UI. */
  sessionId: string;
  cwd: string;
  x: number;
  y: number;
  createdAt: number;
}

export interface ChatStatus {
  exists: boolean;
  chatId: string;
  title?: string;
  provider?: string;
  sessionId?: string;
  cwd?: string;
  running?: boolean;
  /* A resume in progress: spawned, not yet confirmed. */
  starting?: boolean;
  busy?: boolean;
  lastError?: string | null;
}

/* Authentication answers "can this user use Claude Code?". It carries account
   metadata only — never a token, and never anything Research OS stores. */
export interface AuthState {
  available: boolean;
  authenticated: boolean;
  account: string | null;
  organization: string | null;
  organizationRole: string | null;
  subscriptionType: string | null;
  authMethod: string | null;
  apiProvider: string | null;
  configDir: string;
  subscriptionMismatch: { tokenSays: string; accountSays: string } | null;
  /* Logged in, but the server refuses to run turns (e.g. an organisation that
     has disabled Claude Code subscription access). */
  accessError: { kind: string; message: string } | null;
  warnings: string[];
  error?: string;
  loggingIn?: boolean;
  loginUrl?: string | null;
  timedOut?: boolean;
  loginEnded?: boolean;
  cancelled?: boolean;
}

/* Research OS's own connection to Claude Code. Distinct from AuthState:
   Claude Code holding credentials does not make Research OS connected. */
export interface ConnectionState {
  state: "disconnected" | "connecting" | "connected" | "error";
  step: "logging-in" | "awaiting-code" | "verifying" | null;
  account: string | null;
  organization: string | null;
  subscriptionType: string | null;
  connectedAt: number | null;
  error: { message: string; code: string } | null;
  loginUrl: string | null;
  /* Claude Code is asking for a code pasted from the browser. */
  awaitingCode: boolean;
  /* Why a previously restored connection was dropped, or a cancellation. */
  note: string | null;
  /* Observed facts about the CLI, for display only. */
  claude: {
    available: boolean;
    authenticated: boolean;
    account: string | null;
    subscriptionType: string | null;
    configDir: string;
    subscriptionMismatch: { tokenSays: string; accountSays: string } | null;
    warnings: string[];
    error: string | null;
  } | null;
}

/* ---- Claude Code's own session data, reconstructed ----------------------
   These mirror what Claude records. Research OS stores none of it: the chat row
   holds a session id and a working directory, and everything here is read back
   from Claude's session log on demand. */

export interface ContentBlock {
  type: "text" | "thinking" | "tool_use" | "tool_result" | "image" | string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, any>;
  tool_use_id?: string;
  is_error?: boolean;
}

/* One LOGICAL message. An assistant reply routinely spans several JSONL
   records sharing a message.id; they are grouped here into one. */
export interface LogicalMessage {
  kind: "user" | "assistant" | "tool-result" | "attachment" | "system" |
        "compact-summary" | "meta" | "other";
  uuid: string;
  parentUuid: string | null;
  recordUuids: string[];
  blocks: ContentBlock[];
  messageId?: string;
  model?: string | null;
  startedAt: string | null;
  endedAt: string | null;
  attachmentType?: string;
  userFacing?: boolean;
  subtype?: string | null;
}

export interface ToolEvent {
  sessionId: string | null;
  toolCallId: string;
  toolName: string | null;
  input: Record<string, any>;
  calledAt: string | null;
  completedAt: string | null;
  isError: boolean;
  pending?: boolean;
  /* Payloads never cross the bridge; only their shape and small fields do. */
  resultKind?: string;
  resultSummary?: Record<string, any> | null;
  file: {
    operation: "READ" | "MODIFY" | "CREATE" | "EXECUTE" | null;
    path: string | null;
    canonicalPath: string | null;
    command?: string | null;
    ok: boolean;
    reason?: string;
  } | null;
}

export interface BranchInfo {
  leafUuid: string;
  active: boolean;
  length: number;
  divergesAt: string | null;
  uuids: string[];
}

export interface FileRelations {
  available?: boolean;
  files?: { key: string; path: string; operations: string[] }[];
  read?: { path: string; operations: string[] }[];
  modified?: { path: string; operations: string[] }[];
  created?: { path: string; operations: string[] }[];
  executed?: { command: string; at: string | null; ok: boolean; toolName: string | null }[];
}

export interface ConversationView {
  available?: boolean;
  reason?: string;
  sessionId: string;
  cwd: string;
  title: string;
  titleSource?: string;
  activeLeafUuid?: string | null;
  leafSource?: string;
  branches?: BranchInfo[];
  branchPoints?: { uuid: string; childUuids: string[] }[];
  messages: LogicalMessage[];
  toolEvents: ToolEvent[];
  counts?: Record<string, number>;
  startedAt?: string | null;
  updatedAt?: string | null;
  entrypoint?: string[];
  /* readBranch() returns these */
  active?: boolean;
  leafUuid?: string;
}

export interface ClaudeLocation {
  found: boolean;
  command: string | null;
  source: string | null;
}

declare global {
  interface Window {
    ros: {
      claude: { locate(): Promise<ClaudeLocation> };
      auth: {
        status(): Promise<AuthState>;
        login(a: { email?: string }): Promise<{ started: boolean; url: string | null }>;
        wait(): Promise<AuthState>;
        cancel(): Promise<{ cancelled: boolean }>;
        onEvent(cb: (payload: unknown) => void): () => void;
      };
      connection: {
        get(): Promise<ConnectionState>;
        restore(): Promise<ConnectionState>;
        connect(): Promise<ConnectionState>;
        disconnect(a?: { signOutClaudeCode?: boolean }): Promise<ConnectionState>;
        cancel(): Promise<{ cancelled: boolean }>;
        submitCode(a: { code: string }): Promise<{ submitted: boolean }>;
        onChange(cb: (s: ConnectionState) => void): () => void;
      };
      projects: {
        list(): Promise<Project[]>;
        get(a: { id: string }): Promise<Project | null>;
        choose(): Promise<Project | null>;
        open(a: { id: string }): Promise<Project>;
        reveal(a: { id: string }): Promise<boolean>;
      };
      chats: {
        list(a: { projectId: string }): Promise<Chat[]>;
        create(a: { projectId: string; title?: string; x?: number; y?: number }):
          Promise<{ chat: Chat; conversationOnDisk: boolean | null }>;
        open(a: { chatId: string }): Promise<ChatStatus>;
        close(a: { chatId: string }): Promise<{ closed: boolean }>;
        send(a: { chatId: string; text: string }): Promise<{ text: string; isError: boolean }>;
        move(a: { id: string; x: number; y: number }): Promise<Chat>;
        rename(a: { id: string; title: string }): Promise<Chat>;
        remove(a: { id: string }): Promise<Chat | null>;
        status(a: { chatId: string }): Promise<ChatStatus>;
        conversation(a: { chatId: string; leafUuid?: string }): Promise<ConversationView>;
        titleOf(a: { chatId: string }): Promise<{ title: string; source: string; available: boolean }>;
        activity(a: { chatId: string }): Promise<{ available: boolean; events: ToolEvent[]; live: ToolEvent[] }>;
        files(a: { chatId: string }): Promise<FileRelations>;
        openInClaudeCode(a: { chatId: string; target?: "desktop" | "terminal" }):
          Promise<{ opened: boolean; how?: string; command: string; uri?: string; reason?: string }>;
        onActivity(cb: (ev: { chatId: string; event: ToolEvent }) => void): () => void;
        onStatus(cb: (s: ChatStatus) => void): () => void;
      };
    };
  }
}
