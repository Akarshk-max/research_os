"use strict";
/* The canonical session: ONE semantic model of a Claude Code session.
 *
 * Before this module there were three partial answers to "what is in this
 * session" — the reader's committed view, the manager's live state, and the
 * renderer's own `live[]` array — and they could disagree. The visible symptom
 * was a completed tool rendering twice. The cause was that nothing joined
 * them on identity.
 *
 * This composes what already exists. It does not read files, touch Electron,
 * the database or IPC, spawn anything, or keep a cache. Same inputs, same
 * output, every time:
 *
 *     reader.buildView()      the committed side (JSONL -> tree -> retained)
 *   + manager.observed()      the live side (stream identity + turn state)
 *   + manager.status()        process state
 *   -> reconcile()            joined on uuid
 *   -> CanonicalSession
 *
 * Two rules it exists to enforce:
 *
 *   1. Conversation ORDER comes from the committed tree, never from
 *      observation arrival order. The stream carries no parentUuid and can
 *      never be the source of structure.
 *
 *   2. An event is its `uuid`. If the same uuid is both observed and
 *      committed it is ONE canonical event, not two.
 *
 * It is also a PROJECTION, not a copy of the log. Measured over 143 real
 * sessions, the old conversation payload reached 11MB, of which 10.4MB was
 * base64 image blocks; thinking blocks contributed another 1MB elsewhere.
 * Those are described here, never shipped.
 */

const { reconcile, CONFIRMED, COMMITTED_ONLY, OBSERVED_NONCOMMITTED,
        TRANSIENT, UNRESOLVED } = require("./reconcile");
const { fileProvenance, searchProvenance, searchInfoFor } = require("./provenance");
const { PATH_ARG } = require("./tools");

/* How much of a tool's input is worth carrying. A command or a path
   identifies the call; the rest is the tool's business. */
const INPUT_CHARS = 200;
const TEXT_CHARS = 20_000;      // a single message; far beyond any real turn

/* Blocks are described, not shipped.
 *
 * `thinking` is deliberately reduced to its existence and size: it is the
 * model's private reasoning, and neither the renderer nor a person reading
 * over their shoulder should be handed raw chain-of-thought. `image` is
 * reduced because base64 payloads were 95% of the worst measured payload. */
function projectBlocks(blocks){
  const out = { text: "", refs: [], toolUseIds: [] };
  for (const b of (blocks || [])){
    if (!b || typeof b !== "object") continue;
    switch (b.type){
      case "text":
        if (typeof b.text === "string") out.text += b.text;
        break;
      case "thinking":
        out.refs.push({ type: "thinking", present: true,
                        chars: typeof b.thinking === "string" ? b.thinking.length : null });
        break;
      case "image":
        out.refs.push({ type: "image", present: true,
                        mediaType: b.source?.media_type ?? null });
        break;
      case "tool_use":
        if (b.id) out.toolUseIds.push(b.id);
        out.refs.push({ type: "tool_use", id: b.id ?? null, name: b.name ?? null });
        break;
      case "tool_result":
        /* The payload lives in the tools[] entry, keyed by tool_use.id. */
        out.refs.push({ type: "tool_result", toolUseId: b.tool_use_id ?? null,
                        isError: b.is_error === true });
        break;
      default:
        out.refs.push({ type: b.type ?? "unknown" });
    }
  }
  out.text = out.text.trim();
  if (out.text.length > TEXT_CHARS)
    out.text = out.text.slice(0, TEXT_CHARS) + "\n… (truncated)";
  return out;
}

/* Small, structural, and safe to render. Never the whole file a Read
   returned. */
function summariseInput(name, input){
  if (!input || typeof input !== "object") return null;
  const clip = (v) => typeof v === "string"
    ? (v.length > INPUT_CHARS ? v.slice(0, INPUT_CHARS) + "…" : v) : null;
  const out = {};
  for (const key of ["file_path", "path", "command", "pattern", "query", "url", "notebook_path"]){
    const v = clip(input[key]);
    if (v) out[key] = v;
  }
  if (typeof input.description === "string") out.description = clip(input.description);
  return Object.keys(out).length ? out : null;
}

/* The path a tool declared, straight from its input. A tool still in flight
   has no classified `file` yet, and provenance must not have to wait for one
   just to know which file is being worked on. No filesystem access. */
function declaredPath(name, input){
  const arg = PATH_ARG[name];
  if (!arg || !input || typeof input !== "object") return null;
  const v = input[arg];
  return typeof v === "string" && v ? v : null;
}

function summariseResult(event){
  const s = event.structured;
  return {
    kind: event.result === undefined ? "none"
        : typeof event.result === "string" ? "text"
        : Array.isArray(event.result) ? "array" : typeof event.result,
    isError: !!event.isError,
    filePath: s ? (s.filePath ?? s.file?.filePath ?? null) : null,
    numLines: s ? (s.numLines ?? s.file?.numLines ?? null) : null,
    numFiles: s ? (s.numFiles ?? null) : null,
    hasStdout: !!(s && typeof s.stdout === "string" && s.stdout.length),
    hasStderr: !!(s && typeof s.stderr === "string" && s.stderr.length)
  };
}

/* A stable content hash. NOT a timestamp and NOT a counter: rebuilding from
   identical state must produce an identical value, which is what lets a
   caller tell "nothing changed" from "changed". Ordering is the revision
   counter's job — see RevisionCounter. */
function contentHash(value){
  const json = JSON.stringify(value);
  /* FNV-1a, 64-bit via two 32-bit lanes. Sufficient to detect change; this is
     a cache key, not a security primitive. */
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < json.length; i++){
    const c = json.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c) >>> 0; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/* The state of an event, from the reconciliation index. A committed record we
   never observed live is COMMITTED-ONLY by definition. */
const stateOf = (byUuid, uuid, fallback) => byUuid.get(uuid)?.state ?? fallback;

function buildCanonicalSession({ chat, view, observed, status, revision = 0 } = {}){
  const chatId = chat?.id ?? null;
  const sessionId = chat?.sessionId ?? view?.sessionId ?? null;
  const available = view?.available !== false;

  const observations = observed?.observations || [];
  const turns = observed?.turns || {};
  const liveTools = observed?.liveEvents || [];

  /* The join. committedIndex is the retained tree; nothing else may define
     structure. */
  const rec = reconcile({ observations, turns,
                          committedRecords: view?.committedIndex || [] });
  const byUuid = rec.byUuid;

  /* ------------------------------------------------------------- timeline
     Committed messages in TREE order, decorated with reconciliation state.
     Live-only conversational events are appended after them — they are the
     in-flight tail and have no place in the tree yet. */
  const timeline = [];
  const placed = new Set();

  for (const m of (view?.messages || [])){
    const p = projectBlocks(m.blocks);
    const uuid = m.uuid;
    if (uuid) placed.add(uuid);
    for (const u of (m.recordUuids || [])) placed.add(u);
    timeline.push({
      uuid,
      kind: m.kind,
      role: m.kind === "assistant" ? "assistant"
          : m.kind === "user" ? "user"
          : m.kind === "compact-summary" ? "summary"
          : m.kind === "tool-result" ? "tool-result"
          : m.kind,
      messageId: m.messageId ?? null,
      text: p.text,
      refs: p.refs,
      toolUseIds: p.toolUseIds,
      state: stateOf(byUuid, uuid, COMMITTED_ONLY),
      at: m.startedAt ?? null,
      endedAt: m.endedAt ?? null,
      recordUuids: m.recordUuids || (uuid ? [uuid] : []),
      isError: !!m.isError,
      attachmentType: m.attachmentType ?? null,
      subtype: m.subtype ?? null
    });
  }

  /* Observed but not yet in the tree. Transient telemetry is excluded here on
     purpose: it must never become a conversation message. */
  const telemetry = [];
  for (const obs of observations){
    if (!obs.uuid || placed.has(obs.uuid)) continue;
    const state = stateOf(byUuid, obs.uuid, UNRESOLVED);
    if (state === CONFIRMED) continue;            // already in the tree above
    if (state === TRANSIENT){
      telemetry.push({ uuid: obs.uuid, type: obs.type, subtype: obs.subtype ?? null,
                       state, at: obs.observedAt ?? obs.at ?? null,
                       turnId: obs.turnId ?? null });
      continue;
    }
    timeline.push({
      uuid: obs.uuid,
      kind: obs.type === "assistant" ? "assistant" : obs.type === "user" ? "tool-result" : obs.type,
      role: obs.type === "assistant" ? "assistant" : obs.type === "user" ? "tool-result" : obs.type,
      messageId: obs.messageId ?? null,
      text: "",
      refs: [],
      toolUseIds: obs.toolUseIds || [],
      state,
      at: obs.at ?? obs.observedAt ?? null,
      endedAt: null,
      recordUuids: [obs.uuid],
      isError: false,
      attachmentType: null,
      subtype: obs.subtype ?? null,
      live: true
    });
  }

  /* ---------------------------------------------------------------- tools
     One entry per tool_use.id. THIS is where the double-render died: a tool
     that exists both live and committed is keyed the same way, so the
     committed record simply replaces the live one instead of joining it. */
  const tools = new Map();

  for (const e of liveTools){
    if (!e.toolCallId) continue;
    tools.set(e.toolCallId, {
      toolUseId: e.toolCallId,
      callUuid: e.uuid ?? null,
      resultUuid: e.resultUuid ?? null,
      name: e.toolName ?? null,
      inputSummary: summariseInput(e.toolName, e.input),
      resultSummary: e.pending ? null : summariseResult(e),
      state: e.uuid ? stateOf(byUuid, e.uuid, UNRESOLVED) : UNRESOLVED,
      pending: !!e.pending,
      isError: !!e.isError,
      at: e.calledAt ?? null,
      completedAt: e.completedAt ?? null,
      file: e.file ?? null,
      filePath: e.file?.path ?? declaredPath(e.toolName, e.input),
      /* null for everything that is not Grep/Glob */
      search: searchInfoFor(e.toolName, e.input, e.structured, e.isError),
      source: "live"
    });
  }

  for (const e of (view?.toolEvents || [])){
    if (!e.toolCallId) continue;
    /* Committed wins outright — same key, one entry. */
    tools.set(e.toolCallId, {
      toolUseId: e.toolCallId,
      callUuid: e.callUuid ?? null,
      resultUuid: e.resultUuid ?? null,
      name: e.toolName ?? null,
      inputSummary: summariseInput(e.toolName, e.input),
      resultSummary: summariseResult(e),
      state: e.callUuid ? stateOf(byUuid, e.callUuid, COMMITTED_ONLY) : COMMITTED_ONLY,
      pending: !!e.pending,
      isError: !!e.isError,
      at: e.calledAt ?? null,
      completedAt: e.completedAt ?? null,
      file: e.file ?? null,
      filePath: e.file?.path ?? declaredPath(e.toolName, e.input),
      search: searchInfoFor(e.toolName, e.input, e.structured, e.isError),
      source: "committed"
    });
  }

  const toolList = [...tools.values()];

  /* One interpretation, two questions. Both are regroupings of the SAME tool
     list, so live and committed activity can never disagree — and a searched
     path can never be mistaken for an operated file. */
  const provenance = fileProvenance(toolList);
  const searching = searchProvenance(toolList, { cwd: chat?.cwd ?? view?.cwd ?? null });

  /* ------------------------------------------------------------- metadata
     Claude's own title wins; the Research OS name is only a fallback for a
     session that has not named itself yet. */
  const title = (available && view?.title) ? view.title : (chat?.title || "Untitled");
  const titleSource = (available && view?.title) ? (view.titleSource || "session")
                                                 : "research-os";

  const openTurnId = Object.keys(turns).find(id => turns[id]?.status === "open") ?? null;

  const session = {
    identity: {
      chatId, sessionId,
      cwd: chat?.cwd ?? view?.cwd ?? null,
      available,
      reason: available ? null : (view?.reason ?? null)
    },
    metadata: {
      title, titleSource,
      model: view?.model || [],
      version: view?.version || [],
      gitBranch: view?.gitBranch || [],
      startedAt: view?.startedAt ?? null,
      updatedAt: view?.updatedAt ?? null,
      counts: {
        ...(view?.counts || {}),
        timeline: timeline.length,
        tools: toolList.length,
        telemetry: telemetry.length
      }
    },
    timeline,
    tools: toolList,
    telemetry,
    branches: {
      active: (view?.branches || []).find(b => b.active)?.leafUuid ?? null,
      abandoned: (view?.branches || []).filter(b => !b.active)
        .map(b => ({ leafUuid: b.leafUuid, length: b.length, divergesAt: b.divergesAt })),
      forkPoints: (view?.branchPoints || []).map(f => f.uuid)
    },
    /* Three categories, deliberately siblings rather than nested:
         files    — Claude operated on a file
         searches — Claude looked for something
         commands — Claude ran a shell command
       Commands used to sit under `files.executed`, which read as though a
       command were a kind of file provenance. It is not: the log records the
       command and its exit code, never which files it touched. */
    searches: searching.searches,
    commands: provenance.commands,
    /* Projected from the tools above, NOT re-derived from the log. This is
       what makes a running Edit appear against its file immediately, with the
       reconciliation state that says how much is actually known. */
    files: {
      files: provenance.files,
      operations: provenance.operations,
      read: provenance.read,
      modified: provenance.modified,
      created: provenance.created,
      counts: provenance.counts,
      searchCounts: searching.counts
    },
    liveState: {
      running: !!status?.running,
      starting: !!status?.starting,
      busy: !!status?.busy,
      openTurnId,
      lastError: status?.lastError ?? null
    },
    reconciliation: rec.counts
  };

  /* The hash covers the semantic content only. liveState is excluded: a
     session whose process merely stopped has not changed what it contains. */
  session.contentHash = contentHash({
    identity: session.identity, metadata: session.metadata,
    timeline: session.timeline, tools: session.tools,
    telemetry: session.telemetry, branches: session.branches,
    files: session.files, searches: session.searches,
    commands: session.commands
  });
  session.revision = revision;
  return session;
}

/* Monotonic ordering, kept OUT of the pure builder.
 *
 * The requirements pull in two directions: a revision must be stable when the
 * state is unchanged, and it must be comparable so a late-arriving snapshot
 * cannot overwrite a newer one. A hash is stable but unordered; a counter is
 * ordered but never stable. So the counter advances only when the hash
 * changes — stable AND monotonic. */
class RevisionCounter {
  constructor(){ this.byChat = new Map(); }
  next(chatId, hash){
    const prev = this.byChat.get(chatId);
    if (prev && prev.hash === hash) return prev.revision;
    const revision = (prev ? prev.revision : 0) + 1;
    this.byChat.set(chatId, { hash, revision });
    return revision;
  }
  current(chatId){ return this.byChat.get(chatId)?.revision ?? 0; }
  forget(chatId){ this.byChat.delete(chatId); }
}

module.exports = { buildCanonicalSession, RevisionCounter, contentHash,
                   projectBlocks, summariseInput, summariseResult,
                   CONFIRMED, COMMITTED_ONLY, OBSERVED_NONCOMMITTED,
                   TRANSIENT, UNRESOLVED };
