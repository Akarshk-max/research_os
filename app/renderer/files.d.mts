/* Types for the pure view transform in files.mjs.
 *
 * Plain ESM so it can be exercised by `node --test` without a DOM, with the
 * types kept here so the TSX side stays fully checked. */

import type { CanonicalSession, FileStatus, EventState } from "./types";

/** canonical.files — the file-provenance projection of canonical.tools. */
export type FileProvenanceView = CanonicalSession["files"];

export interface FileRowOperation {
  /** the tool call this came from — stable React identity */
  key: string;
  operation: "READ" | "MODIFY" | "CREATE" | null;
  /** "read" | "modified" | "created", or the tool name when undetermined */
  label: string;
  tool: string | null;
  status: FileStatus;
  /** drives styling only */
  statusKind: "ok" | "bad" | "pending" | "warn" | "";
  /** what a person reads */
  statusLabel: string;
  /** the longer explanation, for a title attribute */
  statusTitle: string;
  state: EventState | null;
  at: string | null;
}

/** Adjacent operations that say the same thing, merged for readability.
    A differing status always starts a new run, so a failure never hides. */
export interface FileRun extends FileRowOperation {
  count: number;
  keys: string[];
  lastAt: string | null;
}

export interface FileRow {
  key: string;
  path: string;
  reportedPath: string;
  shortPath: string;
  operations: FileRowOperation[];
  /** what the UI renders; `operations` keeps every individual entry */
  runs: FileRun[];
  /** distinct labels of the operations that actually completed */
  summary: string[];
  /** nothing on this file completed: attempted, running, or never recorded */
  unsettled: boolean;
}

export function buildFileRows(provenance: FileProvenanceView | null | undefined):
  { rows: FileRow[]; counts: Record<string, number> };

export function operationLabel(op: string | null, tool: string | null): string;
export function statusFor(status: string | null):
  { kind: string; label: string; title: string };
export function shortPath(p: string): string;
export function collapseRuns(operations: FileRowOperation[]): FileRun[];
export const STATUS: Record<string, { kind: string; label: string; title: string }>;
