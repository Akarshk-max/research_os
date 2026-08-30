/* One canonical session per chat, fetched once however many views want it.
 *
 * The problem this solves: `session:updated` is a broadcast, and every
 * component that listened to it answered by fetching the whole canonical
 * session. App listened to read one string — `metadata.title` — and the
 * inspector listened to read everything. One notification therefore produced
 * two identical IPC round-trips carrying the same payload, and the two copies
 * could disagree, because each kept its own revision guard.
 *
 * So the fetch moves out of the components. This owns:
 *
 *   - ONE `session:updated` listener, installed on first use
 *   - one cached snapshot per chat, shared by every subscriber
 *   - in-flight de-duplication, so concurrent asks share a single fetch
 *   - a `dirty` flag, so an update arriving mid-fetch refetches exactly once
 *   - one revision guard, so a slow snapshot can never overwrite a newer one
 *
 * It is pure in the sense that matters: nothing here touches `window`. The
 * fetch and the subscription are injected, so a test can count fetches and
 * drive updates without a DOM.
 */

/** createSessionStore({ fetchSession, onUpdated }) */
export function createSessionStore({ fetchSession, onUpdated } = {}){
  /* chatId -> { session, revision, listeners, errorListeners, inFlight,
                 dirty, stale } */
  const entries = new Map();
  let off = null;
  let disposed = false;

  const entryFor = (chatId) => {
    let e = entries.get(chatId);
    if (!e){
      e = { session: null, revision: 0, listeners: new Set(),
            errorListeners: new Set(), inFlight: null, dirty: false, stale: true };
      entries.set(chatId, e);
    }
    return e;
  };

  /* Installed lazily and exactly once: a store nobody subscribed to should
     not hold a listener in the main process. */
  function install(){
    if (off || disposed || typeof onUpdated !== "function") return;
    off = onUpdated((u) => {
      if (!u || !u.chatId) return;
      const e = entries.get(u.chatId);
      if (!e) return;
      /* Same guard the inspector used to keep for itself: a notification
         announcing a revision we have already passed says nothing new. */
      if (typeof u.revision === "number" && u.revision && u.revision < e.revision) return;
      /* Nobody is looking at this chat. Remember that what we hold is out of
         date rather than paying for a snapshot no one will read. */
      if (e.listeners.size === 0){ e.stale = true; return; }
      fetch(u.chatId, true);
    });
  }

  function accept(chatId, session){
    const e = entries.get(chatId);
    if (!e || !session) return;
    /* The one revision guard. An older snapshot is dropped, never applied. */
    if (e.session && typeof session.revision === "number"
        && session.revision < e.revision) return;
    e.session = session;
    if (typeof session.revision === "number") e.revision = session.revision;
    e.stale = false;
    for (const fn of Array.from(e.listeners)) fn(session);
  }

  function fail(chatId, err){
    const e = entries.get(chatId);
    if (!e) return;
    for (const fn of Array.from(e.errorListeners)) fn(err);
  }

  /* `changed` is the whole distinction between the two reasons to fetch.
   *
   *   changed: false — "I need this session" (a view opened). A fetch already
   *            running will answer it, so join and do NOT fetch again.
   *   changed: true  — "this session is different now" (an update, or a turn
   *            we just sent). A fetch already running started before the
   *            change, so its answer is already out of date: mark dirty and
   *            refetch exactly once when it lands, however many changes
   *            arrived while it was open.
   *
   * Collapsing these was the first bug this store had: two views subscribing
   * to one chat each asked, the second ask marked the first fetch dirty, and
   * the store made a second round-trip to replace an answer that was fine.
   */
  function fetch(chatId, changed){
    if (disposed) return Promise.resolve(null);
    const e = entryFor(chatId);
    if (e.inFlight){
      if (changed) e.dirty = true;
      return e.inFlight;
    }
    e.dirty = false;
    const p = Promise.resolve()
      .then(() => fetchSession(chatId))
      .then(s => { accept(chatId, s); return s || null; })
      .catch(err => { fail(chatId, err); return null; })
      .then(v => {
        e.inFlight = null;
        if (e.dirty && e.listeners.size) return fetch(chatId, true);
        e.dirty = false;
        return v;
      });
    e.inFlight = p;
    return p;
  }

  /** subscribe(chatId, onSession, onError?) -> unsubscribe */
  function subscribe(chatId, onSession, onError){
    if (!chatId || typeof onSession !== "function") return () => {};
    install();
    const e = entryFor(chatId);
    e.listeners.add(onSession);
    if (typeof onError === "function") e.errorListeners.add(onError);

    /* A snapshot we already hold is delivered immediately — a second view
       opening on a chat costs nothing. It is refetched only if an update
       arrived while nobody was watching. */
    if (e.session && !e.stale) onSession(e.session);
    else fetch(chatId, false);         // joins a running fetch rather than adding one

    let live = true;
    return () => {
      if (!live) return;
      live = false;
      e.listeners.delete(onSession);
      if (typeof onError === "function") e.errorListeners.delete(onError);
    };
  }

  return {
    subscribe,
    /* Public refresh means "something changed that I know about" — the
       inspector calls it after sending a turn — so it forces a re-read rather
       than settling for an answer computed before the change. */
    refresh: (chatId) => fetch(chatId, true),
    /** the cached snapshot, or null — never a fetch */
    get: (chatId) => { const e = entries.get(chatId); return e ? e.session : null; },
    dispose(){
      disposed = true;
      if (off){ try { off(); } catch { /* already gone */ } off = null; }
      entries.clear();
    }
  };
}
