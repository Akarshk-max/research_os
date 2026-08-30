/* Canonical session -> a continuous, readable thread.
 *
 * A VIEW TRANSFORM, not a data model. It holds no state, fetches nothing and
 * reinterprets no Claude Code semantics: structure, order, identity and
 * reconciliation state all arrive already decided in the canonical session.
 * All this does is decide what a person should see, and where.
 *
 * Three things it fixes about rendering the raw timeline:
 *
 *   1. Tool calls live in a separate array from the conversation, so a naive
 *      view shows "Claude said X" and "a tool ran" in two unrelated places.
 *      Each tool is placed INSIDE the assistant message that called it, by
 *      tool_use.id.
 *
 *   2. A tool_result is already represented by its tool — rendering the
 *      result record as well would show the same activity twice, which is the
 *      bug the canonical model exists to prevent. Those records are dropped
 *      here, not deduplicated later.
 *
 *   3. Assistant records were already merged by message.id upstream, so a
 *      message that made three tool calls is ONE event carrying three
 *      tool_use ids and every underlying uuid in recordUuids. Nothing is
 *      re-grouped here; doing so would be a second interpretation.
 */

/* Conversation. Everything else in the timeline is structure. */
const SPOKEN = new Set(["user", "assistant", "summary"]);

/* Repair records Claude writes when resuming an interrupted session — an
   isMeta "Continue from where you left off." and its answer. Real history,
   but not something the user said, so it is never shown as a user message. */
const NOTICE_KINDS = new Set(["meta"]);

/* A stable key for React. Never an array index: the timeline grows and live
   events become committed, so an index would re-key every item after an
   insertion and destroy scroll position and focus. */
const keyFor = (item) => item.uuid || (item.kind + ":" + item.toolUseId);

/**
 * @param {object|null} session  a CanonicalSession
 * @returns {{items: Array, counts: object}}
 */
export function buildThread(session){
  if (!session || !Array.isArray(session.timeline))
    return { items: [], counts: { spoken: 0, tools: 0, notices: 0, skipped: 0 } };

  const toolsById = new Map((session.tools || []).map(t => [t.toolUseId, t]));
  const placedTools = new Set();
  const items = [];
  let skipped = 0;

  for (const e of session.timeline){
    if (NOTICE_KINDS.has(e.kind)){
      items.push({ key: keyFor(e), kind: "notice", uuid: e.uuid,
                   text: e.text || "", at: e.at, state: e.state });
      continue;
    }
    if (!SPOKEN.has(e.role)){
      /* tool-result records, attachments, system annotations. The tool card
         carries the result; the rest is structure a reader does not need. */
      skipped++;
      continue;
    }

    /* Tools this message called, in the order the message called them. */
    const tools = [];
    for (const id of (e.toolUseIds || [])){
      const t = toolsById.get(id);
      if (!t) continue;
      placedTools.add(id);
      tools.push(t);
    }

    /* An assistant turn that only called tools has no text of its own; it is
       still a real message and its tools belong to it. */
    const hasContent = !!e.text || tools.length > 0 ||
                       (e.refs || []).some(r => r.type === "image");
    if (!hasContent && e.role === "assistant"){ skipped++; continue; }

    items.push({
      key: keyFor(e),
      kind: e.role,
      uuid: e.uuid,
      /* every underlying record, so identity survives grouping */
      uuids: e.recordUuids && e.recordUuids.length ? e.recordUuids : [e.uuid],
      messageId: e.messageId ?? null,
      text: e.text || "",
      /* Descriptions only — an image ref carries no pixels and a thinking ref
         carries no reasoning. Both are deliberately not renderable content. */
      refs: (e.refs || []).filter(r => r.type === "image"),
      thinking: (e.refs || []).some(r => r.type === "thinking"),
      tools,
      state: e.state,
      live: !!e.live,
      isError: !!e.isError,
      at: e.at ?? null
    });
  }

  /* A tool observed live whose assistant record has not committed yet has
     nothing to attach to. Showing it keeps the thread honest while a turn is
     running; it moves into its message as soon as that message commits. */
  const running = (session.tools || []).filter(t => !placedTools.has(t.toolUseId));
  if (running.length)
    items.push({ key: "running-tools", kind: "assistant", uuid: null,
                 uuids: [], messageId: null, text: "", refs: [], thinking: false,
                 tools: running, state: running[0].state, live: true,
                 isError: false, at: running[0].at ?? null, pendingGroup: true });

  return {
    items,
    counts: {
      spoken: items.filter(i => i.kind !== "notice").length,
      tools: placedTools.size + running.length,
      notices: items.filter(i => i.kind === "notice").length,
      skipped
    }
  };
}

/* What a tool should say in one line. Prefers the structured file information
   the backend derived; falls back to the input summary. */
export function toolLabel(tool){
  if (!tool) return "";
  const f = tool.file;
  if (f?.command) return f.command;
  if (f?.path) return f.path;
  const i = tool.inputSummary || {};
  return i.file_path || i.path || i.command || i.pattern || i.query || i.url || "";
}

/* running -> failed -> the operation it performed -> plain "done". */
export function toolStatus(tool){
  if (!tool) return "";
  if (tool.pending) return "running";
  if (tool.isError) return "failed";
  return tool.file?.operation || "done";
}
