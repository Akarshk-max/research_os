/* Types for the pure view transform in thread.mjs.
 *
 * The transform is plain ESM so it can be exercised directly by `node --test`
 * without a renderer or a DOM; these declarations give the TSX side real
 * types without loosening the compiler for the whole renderer. */

import type { CanonicalSession, CanonicalTool, BlockRef, EventState } from "./types";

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
