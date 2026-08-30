/* Canonical file provenance -> rows a person can read.
 *
 * A VIEW TRANSFORM, exactly like thread.mjs. It holds no state, fetches
 * nothing, and reinterprets nothing: which files Claude touched, what it did
 * to each, and how much is actually known were all decided by the backend.
 * All this does is choose the words.
 *
 * The words matter more than usual here. The canonical model separates four
 * facts that a careless UI would collapse into "changed":
 *
 *   APPLIED       the tool ran, succeeded, and Claude recorded it
 *   FAILED        the tool itself reported an error — nothing changed
 *   IN_FLIGHT     observed live, the turn is still open, outcome unknown
 *   NOT_RECORDED  it really ran, but Claude's history has no record of it
 *
 * NOT_RECORDED is the one to get right. It is not a failure: the operation
 * happened and may well have changed the file. What is missing is Claude's
 * durable record of it. Labelling that "failed" would be a lie in one
 * direction; labelling it "confirmed" would be a lie in the other.
 *
 * And what is NOT here, deliberately:
 *   - Grep/Glob matches. A searched path is not an operated file.
 *   - Bash/PowerShell. A command may have touched files; the log never says
 *     which, so no file entry is invented from one.
 * Neither exclusion needs code — canonical.files simply does not contain them.
 * The tests assert that it stays that way.
 */

/* The verb, from the operation the backend established. `null` means the
   result never said which kind of write it was — in flight, or unreadable —
   so the tool's own name is used rather than a guess. */
const OPERATION_LABEL = {
  READ: "read",
  MODIFY: "modified",
  CREATE: "created"
};

/* How much is known. `kind` drives styling; `label` is what a person reads. */
const STATUS = {
  APPLIED:      { kind: "ok",      label: "confirmed",
                  title: "Claude ran this and recorded it in the session history" },
  FAILED:       { kind: "bad",     label: "failed",
                  title: "The tool reported an error — nothing was changed" },
  IN_FLIGHT:    { kind: "pending", label: "in progress",
                  title: "Observed live; the turn has not finished" },
  NOT_RECORDED: { kind: "warn",    label: "not in Claude's history",
                  title: "Claude performed this, but it never reached the session log" }
};

const operationLabel = (op, tool) =>
  OPERATION_LABEL[op] || (tool ? tool.toLowerCase() : "touched");

const statusFor = (status) =>
  STATUS[status] || { kind: "", label: String(status || "unknown").toLowerCase(), title: "" };

/* Long absolute paths are unreadable in a narrow panel; the tail identifies
   the file. The full path stays available for the title attribute. */
function shortPath(p){
  if (!p) return "";
  if (p.length < 48) return p;
  const parts = String(p).split(/[\\/]/);
  return parts.length <= 3 ? p : "…/" + parts.slice(-3).join("/");
}

/**
 * buildFileRows(provenance) -> { rows, counts }
 *
 * `provenance` is canonical.files — the projection of canonical.tools, which
 * is the only thing that decides what Claude did to a file.
 *
 * File-centric: one row per file, with every operation on it in the order it
 * happened. A file read and later edited appears ONCE with both operations —
 * never twice, and the read is never hidden because a later edit succeeded.
 */
export function buildFileRows(provenance){
  if (!provenance || !Array.isArray(provenance.files))
    return { rows: [], counts: { files: 0, operations: 0, applied: 0, failed: 0,
                                 inFlight: 0, notRecorded: 0 } };

  const rows = provenance.files.map(file => {
    const operations = (file.operations || []).map(op => {
      const s = statusFor(op.status);
      return {
        key: op.toolUseId,
        operation: op.operation,
        label: operationLabel(op.operation, op.tool),
        tool: op.tool,
        status: op.status,
        statusKind: s.kind,
        statusLabel: s.label,
        statusTitle: s.title,
        /* kept for the title attribute; never rendered as a bare identifier */
        state: op.state,
        at: op.at
      };
    });

    /* What the file's row header says at a glance. Every distinct completed
       operation is named — a file both read and modified says so. */
    const applied = operations.filter(o => o.status === "APPLIED");
    const summary = [...new Set(applied.map(o => o.label))];

    return {
      key: file.key,
      path: file.path,
      reportedPath: file.reportedPath,
      shortPath: shortPath(file.path),
      operations,
      runs: collapseRuns(operations),
      summary,
      /* true when nothing on this file actually completed — it was attempted,
         is running, or never reached the log. The row must not read as work
         that was done. */
      unsettled: applied.length === 0
    };
  });

  return { rows, counts: provenance.counts || {} };
}

/* Consecutive operations that say exactly the same thing, collapsed.
 *
 * Real sessions edit one file repeatedly: a single file in the corpus carries
 * 21 operations — five reads, six edits, three reads, five edits. Listing
 * those as 21 near-identical lines is faithful but unreadable, and the point
 * of this view is interpretability.
 *
 * Only ADJACENT operations with the same verb, status and tool merge, so
 * order survives and a failure in the middle of a run always breaks it — a
 * failed edit can never hide inside a run of successful ones. The count is
 * shown, and `operations` keeps every individual entry for anything that
 * needs them. */
function collapseRuns(operations){
  const runs = [];
  for (const op of operations){
    const last = runs[runs.length - 1];
    if (last && last.label === op.label && last.status === op.status &&
        last.tool === op.tool){
      last.count++;
      last.keys.push(op.key);
      last.lastAt = op.at;
      continue;
    }
    runs.push({ key: op.key, keys: [op.key], count: 1,
                label: op.label, tool: op.tool,
                status: op.status, statusKind: op.statusKind,
                statusLabel: op.statusLabel, statusTitle: op.statusTitle,
                state: op.state, at: op.at, lastAt: op.at });
  }
  return runs;
}

export { operationLabel, statusFor, shortPath, collapseRuns, STATUS };
