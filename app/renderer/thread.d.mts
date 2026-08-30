/* Types for the pure view transform in thread.mjs.
 *
 * The transform is plain ESM so it can be exercised directly by `node --test`
 * without a renderer or a DOM; these declarations give the TSX side real
 * types without loosening the compiler for the whole renderer. */

import type { CanonicalSession, CanonicalTool, BlockRef, EventState,
              FileStatus } from "./types";

/** One logical message in the thread, with the tools it called attached. */
export interface ThreadItem {
  /** Stable React identity — an event uuid, never an array index. */
  key: string;
  kind: "user" | "assistant" | "summary" | "notice";
  uuid: string | null;
  /** Every underlying record uuid, so identity survives grouping. */
  uuids: string[];
  messageId: string | null;
  text: string;
  /** Image descriptions only; never pixel data. */
  refs: BlockRef[];
  /** Whether the model thought here — never the reasoning itself. */
  thinking: boolean;
  tools: CanonicalTool[];
  state: EventState;
  live: boolean;
  isError: boolean;
  at: string | null;
  /** Tools observed live whose assistant record has not committed yet. */
  pendingGroup?: boolean;
}

export interface ThreadCounts {
  spoken: number;
  tools: number;
  notices: number;
  /** Structural records intentionally not rendered. */
  skipped: number;
}

export function buildThread(session: CanonicalSession | null):
  { items: ThreadItem[]; counts: ThreadCounts };

export function toolLabel(tool: CanonicalTool | null | undefined): string;
export function toolStatus(tool: CanonicalTool | null | undefined): string;

/** Which end of the argument identifies it — decided by the input key the
 *  canonical tool carries, never by the tool's name. */
export type ToolArgKind = "path" | "command" | "search" | "head";

/** One readable line of tool activity. Presentation only. */
export interface ToolRow {
  key: string | null;
  name: string;
  argKind: ToolArgKind | null;
  /** what is shown — head-clipped, or tail-shortened for a path */
  arg: string;
  /** the complete canonical value (already 200-char clipped upstream) */
  argFull: string;
  clipped: boolean;
  /** the same vocabulary Files and Activity use */
  status: FileStatus;
  statusKind: string;
  statusLabel: string;
  statusTitle: string;
  /** AVAILABILITY of recorded output — e.g. ["14 lines", "stdout"]. Never the
   *  output itself. */
  result: string[];
  state: EventState | null;
  pending: boolean;
  isError: boolean;
  at: string | null;
  /** local wall-clock, "14:32:18" */
  time: string | null;
}

export function buildToolRow(
  tool: CanonicalTool | null | undefined,
  options?: { argChars?: number; timeZone?: string }): ToolRow;

export function formatTime(
  iso: string | null | undefined,
  options?: { timeZone?: string }): string | null;
