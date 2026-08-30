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

import { statusFor, shortPath } from "./files.mjs";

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

/* ------------------------------------------------------- the tool card
 *
 * What a person needs from one line of tool activity: which tool, what it was
 * aimed at, how it ended, and when. Everything below is presentation over
 * fields the canonical tool already carries. Nothing here decides what Claude
 * did — it decides how to say it.
 */

/* How much of an argument the compact thread line shows. Activity is the
   DETAIL view and keeps its own longer budget with an expander; the thread is
   the narrative, so a tool stays one line and expansion lives in Activity. */
const ARG_CHARS = 100;

/* The same rule the backend applies in provenance.statusOf, over fields the
   canonical tool already carries.
 *
 * It is repeated here rather than joined from canonical.files / searches /
 * commands because those three cover only the tools they classify: measured
 * over 25 real sessions, 10.8% of tool calls (WebSearch, WebFetch, Task,
 * ToolSearch, MCP tools…) belong to none of them and would otherwise have no
 * status at all. test/threadui.test.js asserts this agrees with the backend's
 * statusOf for every combination of the inputs, so the two cannot drift. */
function toolStatusOf(tool){
  if (!tool) return "APPLIED";
  if (tool.isError) return "FAILED";
  if (tool.state === "OBSERVED-NONCOMMITTED") return "NOT_RECORDED";
  if (tool.state === "UNRESOLVED" || tool.pending) return "IN_FLIGHT";
  return "APPLIED";
}

/* Which end of an argument identifies it.
 *
 * A path is identified by its TAIL — .../src/auth.js. A command is identified
 * by its HEAD — `npm test …`. The panel used to run every label through one
 * path-shortener, so a command like
 *
 *     cd "C:/proj" && python -c "…"
 *
 * was split on "/" and reduced to its last three segments, throwing away the
 * command itself. Bash is 54.6% of all real tool calls, so that was the most
 * frequently wrong line in the UI.
 *
 * The kind is read from WHICH KEY the canonical inputSummary actually carries,
 * never from a hardcoded list of tool names — a new tool needs no change here.
 * `pattern` is checked before `path` because Grep carries both and it is a
 * search, not a file. */
const ARG_KINDS = [
  ["pattern",       "search"],
  ["command",       "command"],
  ["file_path",     "path"],
  ["notebook_path", "path"],
  ["path",          "path"],
  ["url",           "head"],
  ["query",         "search"],
  ["description",   "head"]
];

/* Keep the beginning; collapse whitespace so a multi-line script stays one
   readable line. */
function clipHead(text, chars){
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > chars ? flat.slice(0, chars) + "…" : flat;
}

/* Building an Intl formatter is expensive and `toLocaleTimeString` builds one
   per call. Measured on the largest real session — 845 tool cards — formatting
   cost 74.7ms of an 80.7ms render; reusing one formatter takes it to 2.4ms.
   The cache is keyed by time zone and holds no session state, so the function
   stays pure: same input, same output. */
const FORMATTERS = new Map();
function formatterFor(timeZone){
  const key = timeZone || "";
  let f = FORMATTERS.get(key);
  if (f === undefined){
    try {
      f = new Intl.DateTimeFormat([], {
        hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit",
        ...(timeZone ? { timeZone } : {})
      });
    } catch { f = null; }          // an unusable zone yields no time, not a throw
    FORMATTERS.set(key, f);
  }
  return f;
}

/** Local wall-clock time, the only clock a desktop user has. */
export function formatTime(iso, { timeZone } = {}){
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const f = formatterFor(timeZone);
  if (!f) return null;
  try { return f.format(d); } catch { return null; }
}

/**
 * buildToolRow(tool) -> one readable line of tool activity.
 *
 * The result fields are AVAILABILITY, never content: "stdout" means Claude
 * recorded output, not that this is the output. Tool result payloads reach
 * 1.11 MB in the real corpus and are deliberately not carried by the canonical
 * session at all.
 */
export function buildToolRow(tool, { argChars = ARG_CHARS, timeZone } = {}){
  const status = toolStatusOf(tool);
  const st = statusFor(status);
  const input = (tool && tool.inputSummary) || {};

  let argKind = null, full = null;
  for (const [key, kind] of ARG_KINDS){
    const v = input[key];
    if (typeof v === "string" && v){ argKind = kind; full = v; break; }
  }
  /* For a file tool the backend already resolved an absolute path; prefer it
     over the raw input so the thread and Files name the same file. */
  if (argKind === "path" && tool?.file?.path) full = tool.file.path;
  /* 5.6% of real tools expose no argument at all (SendUserFile, MCP tools,
     AskUserQuestion). They still render — just without an argument line. */
  if (!argKind){
    const fallback = toolLabel(tool);
    if (fallback){ argKind = "head"; full = fallback; }
  }

  const arg = full == null ? ""
            : argKind === "path"   ? shortPath(full)
            : argKind === "search" ? clipHead(full, argChars)
            : clipHead(full, argChars);

  const r = (tool && tool.resultSummary) || null;
  const result = [];
  if (r){
    /* Only fields the summary actually established. `kind` is omitted on
       purpose: "object" tells a reader nothing. */
    if (typeof r.numLines === "number")
      result.push(r.numLines + " line" + (r.numLines === 1 ? "" : "s"));
    if (typeof r.numFiles === "number")
      result.push(r.numFiles + " file" + (r.numFiles === 1 ? "" : "s"));
    if (r.hasStdout) result.push("stdout");
    if (r.hasStderr) result.push("stderr");
  }

  return {
    key: tool?.toolUseId ?? null,
    name: tool?.name || "tool",
    argKind,
    /* what is shown */
    arg,
    /* the complete canonical value, for the title attribute — already clipped
       to 200 chars upstream, so this can never be a payload */
    argFull: full || "",
    clipped: !!full && arg !== full,
    status,
    statusKind: st.kind,
    statusLabel: st.label,
    statusTitle: st.title,
    /* availability of recorded output — never the output itself */
    result,
    state: tool?.state ?? null,
    pending: !!tool?.pending,
    isError: !!tool?.isError,
    at: tool?.at ?? null,
    time: formatTime(tool?.at ?? null, { timeZone })
  };
}
