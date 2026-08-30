/* Canonical searches and commands -> rows a person can read.
 *
 * A VIEW TRANSFORM, like thread.mjs and files.mjs. No state, no fetching, no
 * reinterpretation: what Claude searched for and what it ran were decided by
 * the backend. This chooses the words, and it reuses files.mjs's status
 * mapping so there is exactly one vocabulary for "how much is known".
 *
 * The distinction this file protects:
 *
 *   FILES     Claude operated on a file
 *   SEARCHES  Claude looked for something
 *   COMMANDS  Claude ran a shell command
 *
 * A matched path is not an operated file, and a command that mentions a path
 * is not evidence that the path changed. Nothing here can put an entry into
 * canonical.files — this reads canonical.searches and canonical.commands,
 * which are sibling categories, not parts of file provenance.
 *
 * Two measured facts shape the presentation:
 *
 *   - 44 of 48 real Greps ran in `content` mode and returned NO filename
 *     list, only a count of matching LINES. Reporting that as "0 matches"
 *     would be false; it found 40 lines and simply did not list files.
 *   - Real commands reach 18,558 characters. A command is previewed, never
 *     dumped, and the full text is always kept for expansion.
 */

import { statusFor, shortPath } from "./files.mjs";

/* How much of a command to show before it needs expanding. Long enough for a
   typical command to read in full; short enough that an 18KB one cannot
   flood the panel. */
const PREVIEW_CHARS = 140;

const KIND_LABEL = { GREP: "Grep", GLOB: "Glob" };

/* What a search actually found, in the units the result really used.
 *
 * Grep in `content` mode reports matching LINES and no filenames; Grep in
 * `files_with_matches` and Glob report FILES. Calling both "matches" would
 * blur a real distinction, and calling a content-mode search "0 matches"
 * would be simply wrong. */
function describeResult(search){
  const parts = [];
  if (search.kind === "GREP" && search.mode === "content"){
    if (typeof search.matchLines === "number")
      parts.push(search.matchLines + " matching line" + (search.matchLines === 1 ? "" : "s"));
    /* content mode structurally returns no filename list — say nothing about
       files rather than implying none were found */
  } else {
    const n = search.returned;
    parts.push(n + " file" + (n === 1 ? "" : "s"));
    /* an explicit total that differs is worth showing: it means the list is
       a subset of what actually matched */
    if (typeof search.total === "number" && search.total !== n)
      parts.push("of " + search.total);
  }
  if (search.truncated) parts.push("result truncated");
  return parts;
}

/** buildSearchRows(searches) -> rows for the Searches list */
export function buildSearchRows(searches){
  if (!Array.isArray(searches)) return [];
  return searches.map(s => {
    const st = statusFor(s.status);
    return {
      key: s.toolUseId,
      kind: s.kind,
      kindLabel: KIND_LABEL[s.kind] || s.tool || "search",
      pattern: s.pattern,
      /* where it looked; null means the working directory */
      scope: s.scope,
      scopeShort: s.scope ? shortPath(s.scopePath || s.scope) : null,
      glob: s.glob,
      mode: s.mode,
      /* matched paths stay attached to the SEARCH — they are never files */
      matchedPaths: (s.matchedPaths || []).map(m => ({
        key: m.path, path: m.path, shortPath: shortPath(m.path),
        reportedPath: m.reportedPath
      })),
      result: describeResult(s),
      truncated: !!s.truncated,
      status: s.status,
      statusKind: st.kind,
      statusLabel: st.label,
      statusTitle: st.title,
      state: s.state,
      at: s.at
    };
  });
}

/** buildCommandRows(commands, {previewChars}) -> rows for the Commands list */
export function buildCommandRows(commands, { previewChars = PREVIEW_CHARS } = {}){
  if (!Array.isArray(commands)) return [];
  return commands.map(c => {
    const st = statusFor(c.status);
    const full = typeof c.command === "string" ? c.command : "";
    /* A command is one logical thing even when it spans lines; the preview
       collapses whitespace so a multi-line script stays one readable line. */
    const flat = full.replace(/\s+/g, " ").trim();
    const long = flat.length > previewChars;
    return {
      key: c.toolUseId,
      tool: c.toolName,
      /* the full text is always kept — expansion is a display choice, never
         a reason to discard data */
      command: full,
      preview: long ? flat.slice(0, previewChars) + "…" : flat,
      long,
      chars: full.length,
      lines: full ? full.split("\n").length : 0,
      status: c.status,
      statusKind: st.kind,
      statusLabel: st.label,
      statusTitle: st.title,
      state: c.state,
      ok: !!c.ok,
      at: c.at
    };
  });
}

/** Both categories plus the counts a heading needs. */
export function buildActivity(session, options){
  const searches = buildSearchRows(session ? session.searches : null);
  const commands = buildCommandRows(session ? session.commands : null, options);
  return {
    searches,
    commands,
    counts: {
      searches: searches.length,
      grep: searches.filter(s => s.kind === "GREP").length,
      glob: searches.filter(s => s.kind === "GLOB").length,
      searchesFailed: searches.filter(s => s.status === "FAILED").length,
      truncated: searches.filter(s => s.truncated).length,
      commands: commands.length,
      commandsFailed: commands.filter(c => c.status === "FAILED").length
    }
  };
}

export { describeResult, PREVIEW_CHARS };
