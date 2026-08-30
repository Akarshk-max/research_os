/* Types for the pure view transform in activity.mjs.
 *
 * Plain ESM so it can be exercised by `node --test` without a DOM, with the
 * types kept here so the TSX side stays fully checked. */

import type { CanonicalSession, FileStatus, EventState } from "./types";

export interface MatchedPathRow {
  key: string;
  /** resolved against the session cwd, without touching the disk */
  path: string;
  shortPath: string;
  /** exactly as Claude reported it — often relative */
  reportedPath: string;
}

export interface SearchRow {
  /** the tool call this came from — stable React identity */
  key: string;
  kind: "GREP" | "GLOB";
  kindLabel: string;
  pattern: string | null;
  /** where it looked; null means the working directory */
  scope: string | null;
  scopeShort: string | null;
  glob: string | null;
  mode: string | null;
  /** matched paths belong to the SEARCH — they are never file operations */
  matchedPaths: MatchedPathRow[];
  /** e.g. ["40 matching lines"] or ["18 files", "of 213", "result truncated"] */
  result: string[];
  truncated: boolean;
  status: FileStatus;
  statusKind: string;
  statusLabel: string;
  statusTitle: string;
  state: EventState | null;
  at: string | null;
}

export interface CommandRow {
  key: string;
  tool: string | null;
  /** the complete command — never truncated in the data */
  command: string;
  /** whitespace-collapsed, clipped for display */
  preview: string;
  /** true when the preview is shorter than the command */
  long: boolean;
  chars: number;
  lines: number;
  status: FileStatus;
  statusKind: string;
  statusLabel: string;
  statusTitle: string;
  state: EventState | null;
  ok: boolean;
  at: string | null;
}

export interface Activity {
  searches: SearchRow[];
  commands: CommandRow[];
  counts: Record<string, number>;
}

export function buildActivity(
  session: CanonicalSession | null | undefined,
  options?: { previewChars?: number }): Activity;

export function buildSearchRows(
  searches: CanonicalSession["searches"] | null | undefined): SearchRow[];

export function buildCommandRows(
  commands: CanonicalSession["commands"] | null | undefined,
  options?: { previewChars?: number }): CommandRow[];

export function describeResult(search: CanonicalSession["searches"][number]): string[];
export const PREVIEW_CHARS: number;
