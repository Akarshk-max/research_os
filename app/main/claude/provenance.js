"use strict";
/* File provenance, projected from the canonical tools.
 *
 * There is exactly one interpretation of what Claude did: the canonical tool
 * list, which already carries reconciliation state, live/committed source and
 * the structured tool result. This module re-reads none of that from JSONL or
 * the stream — it only regroups it by file.
 *
 * That direction matters. `canonical.files` used to be derived from the
 * COMMITTED events alone while `canonical.tools` merged live and committed, so
 * a running Edit appeared in Tools acting on a file that was absent from Files
 * until it committed. Same data, two answers. Now there is one.
 *
 * What the evidence supports, and nothing beyond it:
 *
 *   DIRECT    a file tool named the path. Read, Write, Edit, MultiEdit,
 *             NotebookEdit. 2,068 such calls in the local corpus.
 *   REPORTED  a path appeared in a tool's RESULT rather than its input —
 *             Grep and Glob `filenames`. Claude learned the file exists; that
 *             is not a file operation. Not emitted yet; see the note below.
 *   UNPROVEN  a command ran that may have touched files. Bash and PowerShell
 *             are 47% of all calls and 84.7% of their command strings look
 *             path-shaped, yet the log records only the command and its exit
 *             code. They stay commands and never become file operations.
 *
 * And the four things that are NOT the same fact:
 *
 *   INTENT     a tool named a path
 *   OPERATION  the tool ran
 *   RESULT     it succeeded or failed
 *   EFFECT     the filesystem actually changed  <- NOT established here
 *
 * Pure: no filesystem, no clock, no IPC, no database. Same tools in, same
 * provenance out.
 */

const nodePath = require("node:path");
const { PATH_ARG, COMMAND_TOOLS } = require("./tools");

/* Search tools. They are NOT file tools: a searched path is not an operated
   file, and a matched filename is not a file Claude opened. Measured over 149
   sessions — 48 Grep, 13 Glob — 44 of the 48 Greps ran in `content` mode and
   returned NO filename list at all. Keeping these out of `files` is the whole
   point of the separation. */
const SEARCH_TOOLS = { Grep: "GREP", Glob: "GLOB" };

/* What each file tool does when it succeeds. Write is absent on purpose: the
   same tool both creates and overwrites, and only its RESULT says which. */
const INTENT = {
  Read: "READ",
  Edit: "MODIFY", MultiEdit: "MODIFY", NotebookEdit: "MODIFY"
};

const DIRECT = "DIRECT";
const REPORTED = "REPORTED";

/* Where an operation stands. Derived from the reconciliation state and the
   tool result — never from whether a file happens to exist. */
const APPLIED = "APPLIED";              // ran, succeeded, and Claude recorded it
const FAILED = "FAILED";                // the tool itself reported an error
const IN_FLIGHT = "IN_FLIGHT";          // observed live, turn still open
const NOT_RECORDED = "NOT_RECORDED";    // it really ran; Claude's history lacks it

const WIN = process.platform === "win32";

/* Grouping key. Deliberately pure — path.resolve and a case fold, with NO
   realpath, because provenance is rebuilt on every canonical snapshot and
   realpath costs ~337x the string work.
   Measured: across 149 sessions this splits 3 of 991 files versus the
   realpath key. Those 3 are recovered below by merging on the canonical key
   that the reader already computed, so nothing is lost and no new filesystem
   access is introduced. */
function resolvePath(p){
  if (!p || typeof p !== "string") return null;
  try { return nodePath.resolve(p); } catch { return null; }
}

function groupKey(p){
  const out = resolvePath(p);
  return out ? (WIN ? out.toLowerCase() : out) : null;
}

/* The path a tool targeted. `file.path` is present once the reader or the
   manager has classified the event; a tool still in flight has neither, so the
   declared argument is used directly. Both are the path Claude reported. */
function targetPath(tool){
  if (tool.file && tool.file.path) return tool.file.path;
  if (tool.filePath) return tool.filePath;
  const arg = PATH_ARG[tool.name];
  if (arg && tool.inputSummary && typeof tool.inputSummary[arg] === "string")
    return tool.inputSummary[arg];
  return null;
}

function statusOf(tool){
  if (tool.isError) return FAILED;
  if (tool.state === "OBSERVED-NONCOMMITTED") return NOT_RECORDED;
  if (tool.state === "UNRESOLVED" || tool.pending) return IN_FLIGHT;
  return APPLIED;
}

/* The operation, from the RESULT where the result is what decides.
 *
 * A failed tool changed nothing, so it carries its intent but is never counted
 * as a completed operation. A Write whose result is unreadable yields no
 * operation at all rather than a guess: `type` is "create" (677) or "update"
 * (23) in the corpus, and the tool name alone cannot tell them apart. */
function operationOf(tool){
  const name = tool.name;
  if (!name) return null;

  if (name === "Write"){
    /* The reader already read `toolUseResult.type`; trust that classification. */
    const op = tool.file && tool.file.operation;
    if (op === "CREATE" || op === "MODIFY") return op;
    /* In flight, or a result we could not read: genuinely undetermined. */
    return null;
  }
  return INTENT[name] || null;
}

/* One search, reduced from a tool's input and its structured result.
 *
 * Nothing here parses free text. Grep's `content` mode embeds paths in its
 * output only sometimes and in a format that varies (measured: 17 of 110
 * sampled lines carried a `path:line:` prefix, 81 carried a bare line number),
 * so when the result gives no `filenames` array the answer is an empty list
 * rather than a guess.
 *
 * Returns null for anything that is not a search tool. */
function searchInfoFor(name, input, structured, isError){
  const kind = SEARCH_TOOLS[name];
  if (!kind) return null;
  const i = input && typeof input === "object" ? input : {};
  const s = structured && typeof structured === "object" && !Array.isArray(structured)
    ? structured : null;

  const filenames = s && Array.isArray(s.filenames)
    ? s.filenames.filter(x => typeof x === "string" && x) : [];

  /* An explicit total when Claude gives one; otherwise only what came back,
     with truncation stated. `returned` and `total` are deliberately separate:
     100 returned with truncated=true does not mean 100 matches existed. */
  const total = typeof s?.totalMatches === "number" ? s.totalMatches
              : typeof s?.totalFiles === "number" ? s.totalFiles
              : typeof s?.numFiles === "number" ? s.numFiles
              : null;

  return {
    kind,
    pattern: typeof i.pattern === "string" ? i.pattern : null,
    /* where the search looked — a scope, never an operated file */
    scope: typeof i.path === "string" && i.path ? i.path : null,
    glob: typeof i.glob === "string" ? i.glob : null,
    mode: s && typeof s.mode === "string" ? s.mode
        : typeof i.output_mode === "string" ? i.output_mode : null,
    filenames,
    total,
    /* matching lines a content-mode Grep returned; not files */
    matchLines: typeof s?.numLines === "number" ? s.numLines : null,
    truncated: s?.truncated === true || s?.countIsComplete === false,
    failed: !!isError
  };
}

/**
 * fileProvenance(tools) -> { files, operations, read, modified, created,
 *                            executed, counts }
 *
 * @param tools canonical tool entries (canonical.tools)
 */
function fileProvenance(tools = []){
  const groups = new Map();     // groupKey -> file entry
  const operations = [];
  const executed = [];

  for (const tool of tools){
    if (!tool || !tool.toolUseId) continue;

    /* Commands keep their own record. A command's filesystem effects are
       invisible in the log, and inventing them here is exactly the mistake
       this module exists to avoid. */
    if (COMMAND_TOOLS.has(tool.name) || tool.file?.operation === "EXECUTE"){
      executed.push({
        toolUseId: tool.toolUseId,
        callUuid: tool.callUuid ?? null,
        toolName: tool.name ?? null,
        command: tool.file?.command ?? tool.inputSummary?.command ?? null,
        status: statusOf(tool),
        state: tool.state ?? null,
        ok: !tool.isError,
        at: tool.at ?? tool.completedAt ?? null
      });
      continue;
    }

    /* A search names paths, but naming is not operating. Grep and Glob are
       handled by searchProvenance and must never reach a FileOperation —
       `Grep(path: foo.js)` means "Claude searched foo.js", not "read it". */
    if (SEARCH_TOOLS[tool.name] || tool.search) continue;

    const path = targetPath(tool);
    if (!path) continue;               // no file evidence
    const key = groupKey(path);
    if (!key) continue;

    const op = {
      toolUseId: tool.toolUseId,
      callUuid: tool.callUuid ?? null,
      resultUuid: tool.resultUuid ?? null,
      tool: tool.name ?? null,
      /* null when the result has not said which kind of write this was. */
      operation: operationOf(tool),
      evidence: DIRECT,
      status: statusOf(tool),
      state: tool.state ?? null,
      source: tool.source ?? null,
      at: tool.at ?? tool.completedAt ?? null
    };

    if (!groups.has(key))
      /* `path` is the absolute form, resolved without touching the disk;
         `reportedPath` is exactly what Claude wrote, kept because the two
         differ and the difference is sometimes the interesting part. */
      groups.set(key, { key, path: resolvePath(path) || path, reportedPath: path,
                        canonicalPath: null, canonicalKey: null, operations: [] });
    const entry = groups.get(key);
    /* Carried through only when an upstream layer already resolved it. */
    if (tool.file?.canonicalPath && !entry.canonicalPath){
      entry.canonicalPath = tool.file.canonicalPath;
      /* The reader already resolved this one for real; prefer it. */
      entry.path = tool.file.canonicalPath;
    }
    if (tool.file?.key && !entry.canonicalKey) entry.canonicalKey = tool.file.key;
    entry.operations.push(op);
    operations.push(op);
  }

  const files = mergeByCanonicalKey([...groups.values()]);

  /* One tool_use.id, one operation — asserted rather than assumed, because a
     tool present in both the stream and the log must not become two. */
  const seen = new Set();
  for (const f of files)
    for (const o of f.operations){
      if (seen.has(o.toolUseId))
        throw new Error("provenance: duplicate operation for " + o.toolUseId);
      seen.add(o.toolUseId);
    }

  /* Summary sets are DERIVED, never maintained alongside. A file is only
     listed under an operation it actually completed. */
  const withApplied = (operation) =>
    files.filter(f => f.operations.some(o => o.operation === operation && o.status === APPLIED));

  return {
    files,
    operations,
    read: withApplied("READ"),
    modified: withApplied("MODIFY"),
    created: withApplied("CREATE"),
    executed,
    counts: {
      files: files.length,
      operations: operations.length,
      commands: executed.length,
      applied: operations.filter(o => o.status === APPLIED).length,
      failed: operations.filter(o => o.status === FAILED).length,
      inFlight: operations.filter(o => o.status === IN_FLIGHT).length,
      notRecorded: operations.filter(o => o.status === NOT_RECORDED).length
    }
  };
}

/* Two spellings of one file — an 8.3 short name beside its long form — group
   apart under the pure key. Where the reader already resolved them to the same
   real path, they are rejoined here. No filesystem access: this only uses a
   key that was computed upstream. */
function mergeByCanonicalKey(list){
  const byCanonical = new Map();
  const out = [];
  for (const entry of list){
    if (!entry.canonicalKey){ out.push(entry); continue; }
    const existing = byCanonical.get(entry.canonicalKey);
    if (!existing){ byCanonical.set(entry.canonicalKey, entry); out.push(entry); continue; }
    existing.operations.push(...entry.operations);
    if (!existing.canonicalPath) existing.canonicalPath = entry.canonicalPath;
  }
  /* Stable order: first appearance, and operations in the order they ran. */
  for (const e of out)
    e.operations.sort((a, b) => (a.at || "").localeCompare(b.at || ""));
  return out;
}

/* searchProvenance(tools, { cwd }) -> { searches, counts }
 *
 * The companion to fileProvenance, and deliberately a SEPARATE list.
 *
 *     a searched path  is not  an operated file
 *     a matched name   is not  a file Claude read
 *
 * Collapsing the two would let a single Glob add 100 filenames to a session
 * that actually touched three — measured worst case 138 new paths in one
 * session, which is noise, not provenance.
 *
 * Pure: relative names are resolved with path.resolve against the session cwd,
 * never with the filesystem.
 */
function searchProvenance(tools = [], { cwd = null } = {}){
  const searches = [];

  for (const tool of tools){
    if (!tool || !tool.toolUseId) continue;
    /* A Bash command containing the word `grep` is a command, not a search.
       Command strings are never parsed. */
    if (COMMAND_TOOLS.has(tool.name)) continue;
    const info = tool.search || null;
    if (!info) continue;

    const resolve = (p) => {
      if (typeof p !== "string" || !p) return null;
      try {
        return nodePath.isAbsolute(p) ? nodePath.resolve(p)
             : cwd ? nodePath.resolve(cwd, p) : nodePath.resolve(p);
      } catch { return null; }
    };

    /* Each matched name keeps BOTH forms: Claude reports Glob results as a
       mix — measured 100 absolute against 113 relative — and the relative ones
       are relative to the session's working directory. */
    const matchedPaths = info.filenames.map(raw => ({
      reportedPath: raw,
      path: resolve(raw) || raw
    }));

    searches.push({
      toolUseId: tool.toolUseId,
      callUuid: tool.callUuid ?? null,
      resultUuid: tool.resultUuid ?? null,
      kind: info.kind,
      tool: tool.name ?? null,
      pattern: info.pattern,
      /* the scope searched — a directory, a file, or null for the cwd */
      scope: info.scope,
      scopePath: info.scope ? resolve(info.scope) : null,
      glob: info.glob,
      mode: info.mode,
      matchedPaths,
      /* what came back vs what exists: never conflated */
      returned: matchedPaths.length,
      total: info.total,
      truncated: !!info.truncated,
      matchLines: info.matchLines,
      status: statusOf(tool),
      state: tool.state ?? null,
      source: tool.source ?? null,
      at: tool.at ?? tool.completedAt ?? null
    });
  }

  /* One tool_use.id, one search — a search present in both the stream and the
     log must not become two. */
  const seen = new Set();
  for (const s of searches){
    if (seen.has(s.toolUseId))
      throw new Error("provenance: duplicate search for " + s.toolUseId);
    seen.add(s.toolUseId);
  }

  return {
    searches,
    counts: {
      searches: searches.length,
      grep: searches.filter(s => s.kind === "GREP").length,
      glob: searches.filter(s => s.kind === "GLOB").length,
      failed: searches.filter(s => s.status === FAILED).length,
      truncated: searches.filter(s => s.truncated).length,
      returnedPaths: searches.reduce((n, s) => n + s.returned, 0)
    }
  };
}

module.exports = { fileProvenance, searchProvenance, searchInfoFor, SEARCH_TOOLS,
                   groupKey, operationOf, statusOf, targetPath,
                   INTENT, DIRECT, REPORTED,
                   APPLIED, FAILED, IN_FLIGHT, NOT_RECORDED };
