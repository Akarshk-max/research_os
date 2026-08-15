import { useCallback, useEffect, useRef, useState } from "react";

/* Local edit state for fields whose canonical value lives in SQLite.
 *
 * Why this exists, measured rather than assumed: the context textareas used to
 * be controlled directly by `node.context[k].value`, which only updates after
 * `nodes.update` completes an IPC round trip (1.9ms avg, 8.5ms p95) plus a
 * timeline refetch (3.3ms). React re-renders with the OLD value in that window,
 * so anything typed during it is overwritten. Typing "0123456789" with no
 * pauses landed "0245789" — three characters destroyed. With 20ms between
 * keystrokes nothing was lost, which is exactly the signature of a round-trip
 * race rather than a focus or event-handling bug.
 *
 * So: the field owns its value while the user is editing it, and the database
 * is updated on a trailing debounce, on blur, and on unmount. The remote value
 * is adopted only when the field is NOT dirty, so a background write can never
 * yank text out from under someone mid-sentence.
 */

export const DRAFT_DELAY_MS = 400;

export function useDraft(
  remote: string,
  commit: (value: string) => void,
  delay: number = DRAFT_DELAY_MS
){
  const [local, setLocal] = useState(remote);

  const dirty   = useRef(false);
  const pending = useRef(remote);
  const timer   = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* commit changes identity on most parent renders; calling the latest one
     through a ref keeps `flush` stable and keeps the unmount flush correct. */
  const commitRef = useRef(commit);
  commitRef.current = commit;

  const flush = useCallback(() => {
    if (timer.current){ clearTimeout(timer.current); timer.current = null; }
    if (!dirty.current) return;
    dirty.current = false;
    commitRef.current(pending.current);
  }, []);

  const onChange = useCallback((value: string) => {
    dirty.current = true;
    pending.current = value;
    setLocal(value);                       // immediate, no round trip
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, delay);
  }, [delay, flush]);

  /* Adopt an external change only when the user is not mid-edit. */
  useEffect(() => {
    if (!dirty.current && remote !== pending.current){
      pending.current = remote;
      setLocal(remote);
    }
  }, [remote]);

  /* Closing the inspector, switching nodes or quitting must not lose the
     last few hundred milliseconds of typing. */
  useEffect(() => () => flush(), [flush]);

  return { value: local, onChange, onBlur: flush, flush };
}
