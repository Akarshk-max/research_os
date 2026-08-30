"use strict";
/* Tool events and file provenance, from structured fields only.
 *
 * Nothing here parses natural language. Claude records the tool name, the
 * arguments and the result as data:
 *
 *   assistant.message.content[] -> {type:"tool_use", id, name, input}
 *   user.message.content[]      -> {type:"tool_result", tool_use_id, is_error}
 *   user.toolUseResult          -> the structured payload for that result
 *
 * The one trap, and it is a real one: WHEN A TOOL FAILS, `toolUseResult` is a
 * plain STRING rather than an object. 311 such results exist in the local
 * corpus. Reading `.type` off a string yields undefined, and a naive extractor
 * then files a failed Write away as a successful modification. Every structured
 * read below is therefore guarded by `is_error` AND a shape check.
 */

const fs = require("node:fs");
const path = require("node:path");

const WIN = process.platform === "win32";

/* Claude reports absolute paths but does not normalise them: one real session
   referred to the same file by both its Windows 8.3 short form
   (`C:\Users\LONGNA~1\...`) and its long form (`C:\Users\Long Name\...`).
   realpath resolves 8.3 short names and symlinks; when the file no longer
   exists it cannot, so the resolved form is kept and the caller is told the
   difference. */
function canonicalPath(p){
  if (!p || typeof p !== "string") return null;
  let out;
  try { out = path.resolve(p); } catch { return null; }
  try { out = fs.realpathSync.native(out); }
  catch { /* deleted, or never existed: the resolved form is the best we have */ }
  return out;
}

/* Comparison key. Windows paths are case-insensitive, so two spellings of one
   file must not become two file nodes. */
const pathKey = (p) => {
  const c = canonicalPath(p);
  return c ? (WIN ? c.toLowerCase() : c) : null;
};

/* Which argument holds the path, per tool. Deliberately a lookup rather than an
   exhaustive enum: Claude adds tools, and an unknown tool should degrade to
   "no file information" instead of throwing. */
const PATH_ARG = { Read: "file_path", Write: "file_path", Edit: "file_path",
                   MultiEdit: "file_path", NotebookEdit: "notebook_path" };
const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);

function toolEventsFrom(records){
  const calls = new Map();
  for (const r of records){
    const content = r?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content)
      if (b?.type === "tool_use" && b.id)
        calls.set(b.id, { id: b.id, name: b.name || null, input: b.input || {},
                          uuid: r.uuid ?? null, at: r.timestamp ?? null,
                          sessionId: r.sessionId ?? null });
  }

  const events = [];
  const answered = new Set();
  for (const r of records){
    const content = r?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content){
      if (b?.type !== "tool_result" || !b.tool_use_id) continue;
      answered.add(b.tool_use_id);
      const call = calls.get(b.tool_use_id) || null;
      const isError = b.is_error === true;
      const raw = r.toolUseResult;
      /* Structured only when the tool succeeded AND the payload really is an
         object. Both halves matter — see the header. */
      const structured = !isError && raw && typeof raw === "object" && !Array.isArray(raw)
        ? raw : null;
      events.push(makeEvent({ r, call, toolCallId: b.tool_use_id, isError, raw, structured }));
    }
  }

  /* A call with no result: interrupted, denied, or still running. Reported so
     the activity view does not silently lose it. */
  for (const [id, call] of calls){
    if (answered.has(id)) continue;
    events.push(makeEvent({ r: {}, call, toolCallId: id, isError: false,
                            raw: undefined, structured: null, pending: true }));
  }

  return events;
}

function makeEvent({ r, call, toolCallId, isError, raw, structured, pending = false }){
  const toolName = call?.name ?? null;
  const input = call?.input ?? {};
  return {
    sessionId: r.sessionId ?? call?.sessionId ?? null,
    toolCallId,
    toolName,
    input,
    calledAt: call?.at ?? null,
    completedAt: r.timestamp ?? null,
    isError,
    pending,
    /* The payload is exposed as-is but callers must respect `structured`. */
    result: raw,
    structured,
    callUuid: call?.uuid ?? null,
    resultUuid: r.uuid ?? null,
    file: fileInfoFor(toolName, input, structured, isError),
    command: COMMAND_TOOLS.has(toolName) ? (input.command ?? null) : null
  };
}

/* READ / MODIFY / CREATE / EXECUTE, derived from structured data only.
 *
 * Write is the interesting one: the same tool both creates and overwrites, and
 * the command alone cannot say which. Claude records the answer —
 * `toolUseResult.type` is literally "create" or "update" (654 vs 22 locally) —
 * so that field decides, and a Write whose result is unreadable yields NO file
 * relation rather than a guess. */
function fileInfoFor(toolName, input, structured, isError){
  if (!toolName) return null;

  if (COMMAND_TOOLS.has(toolName)){
    const command = input.command;
    if (!command) return null;
    return { operation: "EXECUTE", command,
             /* A command's filesystem side effects are invisible here. That is
                the watcher's job, not this module's. */
             path: null, canonicalPath: null, key: null, ok: !isError };
  }

  const arg = PATH_ARG[toolName];
  if (!arg) return null;
  const raw = input[arg];
  if (!raw) return null;

  const base = { path: raw, canonicalPath: canonicalPath(raw), key: pathKey(raw), ok: !isError };

  /* A failed tool changed nothing. Recording it as a file operation would
     invent provenance that never happened. */
  if (isError) return { ...base, operation: null, reason: "tool reported an error" };

  if (toolName === "Read") return { ...base, operation: "READ" };
  if (toolName === "Edit" || toolName === "MultiEdit" || toolName === "NotebookEdit")
    return { ...base, operation: "MODIFY" };

  if (toolName === "Write"){
    if (!structured)
      return { ...base, operation: null,
               reason: "no structured result, so create and update cannot be told apart" };
    if (structured.type === "create") return { ...base, operation: "CREATE" };
    if (structured.type === "update") return { ...base, operation: "MODIFY" };
    return { ...base, operation: null, reason: "unrecognised Write result type" };
  }
  return null;
}

/* Collapse events into per-file relations. One file may appear under several
   operations — read then modified is the normal case. */
function fileRelations(events){
  const files = new Map();      // key -> { path, operations:Set, events:[] }
  const commands = [];

  for (const e of events){
    const f = e.file;
    if (!f) continue;
    if (f.operation === "EXECUTE"){
      commands.push({ command: f.command, at: e.calledAt ?? e.completedAt,
                      ok: f.ok, toolName: e.toolName, toolCallId: e.toolCallId });
      continue;
    }
    if (!f.operation || !f.key) continue;
    if (!files.has(f.key))
      files.set(f.key, { key: f.key, path: f.canonicalPath || f.path,
                         reportedPath: f.path, operations: new Set(), events: [] });
    const entry = files.get(f.key);
    entry.operations.add(f.operation);
    entry.events.push({ operation: f.operation, at: e.completedAt ?? e.calledAt,
                        toolName: e.toolName, toolCallId: e.toolCallId });
  }

  const list = [...files.values()].map(f => ({ ...f, operations: [...f.operations] }));
  const withOp = (op) => list.filter(f => f.operations.includes(op));

  return {
    files: list,
    read: withOp("READ"),
    modified: withOp("MODIFY"),
    created: withOp("CREATE"),
    executed: commands
  };
}

module.exports = { toolEventsFrom, fileRelations, fileInfoFor, canonicalPath,
                   pathKey, PATH_ARG, COMMAND_TOOLS };
