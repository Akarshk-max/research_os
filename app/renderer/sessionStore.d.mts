/* Types for sessionStore.mjs.
 *
 * Plain ESM so `node --test` can count fetches without a DOM, with the types
 * kept here so the TSX side stays fully checked. */

import type { CanonicalSession, SessionUpdate } from "./types";

export interface SessionStore {
  /** Watch one chat. Delivers the cached snapshot at once when it is fresh,
   *  otherwise fetches. Returns an unsubscribe. */
  subscribe(
    chatId: string,
    onSession: (session: CanonicalSession) => void,
    onError?: (err: unknown) => void
  ): () => void;
  /** Fetch now, or join the fetch already in flight. */
  refresh(chatId: string): Promise<CanonicalSession | null>;
  /** The cached snapshot, or null. Never fetches. */
  get(chatId: string): CanonicalSession | null;
  /** Drop the `session:updated` listener and every cached snapshot. */
  dispose(): void;
}

export function createSessionStore(options: {
  fetchSession: (chatId: string) => Promise<CanonicalSession>;
  onUpdated: (cb: (update: SessionUpdate) => void) => () => void;
}): SessionStore;
