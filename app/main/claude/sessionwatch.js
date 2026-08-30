"use strict";
/* SessionChangeDetector — "a session file may have changed", and nothing else.
 *
 * This module does not parse JSONL, build trees, reconcile events, or know
 * what a conversation is. It reports a file and a session id; the reader and
 * the reconciler interpret it. Keeping that line sharp is the point: a
 * detector that also parsed would need its own cache, and there would then be
 * two answers to "what is in this session".
 *
 * Three mechanisms, deliberately layered, because the measurements say no one
 * of them is sufficient:
 *
 *   1. fs.watch on the DIRECTORY, non-recursive.
 *      Measured: one write produced 7 notifications for 6 writes, and 16 for
 *      11 across two concurrent sessions — a duplicated SUPERSET. It also
 *      reported `rename` when a brand-new session file appeared, which is the
 *      only signal that finds a session created outside Research OS. On
 *      Windows `filename` was supplied on every event. Non-recursive is a
 *      choice, not a default: it excludes the `<session-uuid>/tool-results/`
 *      and `memory/` sidecars for free.
 *
 *   2. A startup scan, because while Research OS is closed no notification is
 *      delivered at all, and Claude may have worked the whole time.
 *
 *   3. A periodic scan, because fs.watch is an OS hint that may silently drop
 *      events. The scans — not the watcher — are what make this correct.
 *
 * So: fs.watch is a latency optimisation. The scan is the source of truth for
 * "did this change", and the JSONL itself remains the source of truth for
 * "what is in it".
 */

const fs = require("node:fs");
const path = require("node:path");

/* A session file is <uuid>.jsonl. Anything else in the directory — MEMORY.md,
   the memory/ folder, the per-session tool-results/ folder — is not one. */
const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const sessionIdFromFilename = (name) => {
  const m = SESSION_FILE.exec(String(name || ""));
  return m ? m[1] : null;
};

/* Duplicate notifications for ONE write arrived 1.1ms and 19.5ms apart, so a
   100ms trailing window covers them with margin.
   This window exists ONLY to coalesce duplicates. It is emphatically NOT a
   "Claude has stopped writing" signal: writes inside a single turn were
   separated by 990ms, 5.3s, 17ms, 3.3s and 1.5s, so no quiescence window can
   mean a turn ended. Turn completion comes from the process (`result`, or
   exit) and is owned by the observation layer. */
const DEFAULT_COALESCE_MS = 100;

/* Recovery, not latency. fs.watch supplies the fast path; this only has to
   catch what the OS dropped, so it is deliberately infrequent. */
const DEFAULT_SCAN_INTERVAL_MS = 30_000;

/* directories: a function returning absolute session directories to watch.
   It is a FUNCTION so paths are re-derived from trusted backend state on every
   scan — chats appear and the store can relocate. The renderer never supplies
   a path; this module has no IPC surface at all. */
function makeSessionWatch({
  directories,
  emit = () => {},
  coalesceMs = DEFAULT_COALESCE_MS,
  scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS,
  watch = fs.watch,
  fsImpl = fs
} = {}){
  if (typeof directories !== "function")
    throw new Error("sessionwatch needs a directories() function returning trusted paths.");

  /* file -> { sessionId, size, mtimeMs, dir }. size+mtime are CHANGE
     PREDICATES only. Semantic identity stays (file, chain-record uuid) and is
     resolved downstream — never here, and never globally across files: 11.6%
     of chain records share a uuid with a record in another file. */
  const known = new Map();
  const watchers = new Map();   // dir -> FSWatcher
  const pending = new Map();    // file -> timer
  let scanTimer = null;
  let started = false;

  const listDir = (dir) => {
    try { return fsImpl.readdirSync(dir); }
    catch { return null; }        // not created yet, or unreadable — try later
  };

  const statOf = (file) => {
    try {
      const st = fsImpl.statSync(file);
      return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    } catch { return null; }      // mid-write, locked, or gone — retry later
  };

  /* The whole change decision. Returns the emitted change, or null. */
  function check(file, dir){
    const sessionId = sessionIdFromFilename(path.basename(file));
    if (!sessionId) return null;

    const st = statOf(file);
    const prev = known.get(file);

    if (!st){
      /* Unreadable or removed. The file is dropped from tracking so a
         recreated file is seen fresh, but nothing downstream is deleted and
         the session is NOT called corrupted on the strength of one failed
         stat. */
      if (prev){ known.delete(file); return { sessionId, file, dir: prev.dir, kind: "removed" }; }
      return null;
    }

    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return null;

    known.set(file, { sessionId, dir, size: st.size, mtimeMs: st.mtimeMs });
    return { sessionId, file, dir,
             size: st.size, mtimeMs: st.mtimeMs,
             /* "new" means new TO THIS DETECTOR — a session created outside
                Research OS, or one seen for the first time at startup. */
             kind: prev ? "changed" : "new",
             previousSize: prev ? prev.size : null };
  }

  const fire = (change) => { if (change) { try { emit(change); } catch { /* a
    listener must never take the detector down */ } } };

  /* One pass over every trusted directory. Idempotent: a file whose size and
     mtime are unchanged produces nothing, so scanning twice emits once. */
  function scan(){
    const changes = [];
    let dirs;
    try { dirs = directories() || []; } catch { return changes; }
    const live = new Set();

    for (const dir of dirs){
      const names = listDir(dir);
      if (!names) continue;
      for (const name of names){
        if (!sessionIdFromFilename(name)) continue;   // skips sidecars entirely
        const file = path.join(dir, name);
        live.add(file);
        const change = check(file, dir);
        if (change) changes.push(change);
      }
    }

    /* A tracked file whose directory no longer lists it. */
    for (const file of [...known.keys()]){
      if (live.has(file)) continue;
      const prev = known.get(file);
      if (!dirs.includes(prev.dir)) continue;   // directory no longer watched
      known.delete(file);
      changes.push({ sessionId: prev.sessionId, file, dir: prev.dir, kind: "removed" });
    }

    for (const c of changes) fire(c);
    return changes;
  }

  /* fs.watch delivers duplicates, so the check is deferred by a short trailing
     window and re-armed by every further notification for the same file. */
  function schedule(file, dir){
    const existing = pending.get(file);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pending.delete(file);
      fire(check(file, dir));
    }, coalesceMs);
    if (timer.unref) timer.unref();
    pending.set(file, timer);
  }

  /* Exposed so the fs.watch path can be exercised deterministically in tests
     without depending on OS notification timing. */
  function onFsEvent(dir, eventType, filename){
    if (!started) return;
    /* Some platforms omit the filename. Rather than guess, re-scan the
       directory — the scan is idempotent, so this is always safe. */
    if (!filename){ scan(); return; }
    const name = path.basename(String(filename));
    if (!sessionIdFromFilename(name)) return;      // sidecar or unrelated file
    schedule(path.join(dir, name), dir);
  }

  function watchDirectories(){
    let dirs;
    try { dirs = directories() || []; } catch { return; }
    for (const dir of dirs){
      if (watchers.has(dir)) continue;             // repeated start must not double-watch
      try {
        /* Non-recursive on purpose: sidecar directories generate no events. */
        const w = watch(dir, { persistent: false, recursive: false },
                        (eventType, filename) => onFsEvent(dir, eventType, filename));
        w.on?.("error", () => { try { w.close(); } catch {} watchers.delete(dir); });
        watchers.set(dir, w);
      } catch { /* directory not present yet; a later scan will pick it up */ }
    }
    /* Stop watching directories no longer in the trusted set. */
    for (const [dir, w] of [...watchers]){
      if (dirs.includes(dir)) continue;
      try { w.close(); } catch {}
      watchers.delete(dir);
    }
  }

  function start(){
    if (started) return api;                       // idempotent
    started = true;
    /* Mandatory: Research OS may have been closed while Claude worked, and no
       notification exists for that period. */
    scan();
    watchDirectories();
    scanTimer = setInterval(() => { watchDirectories(); scan(); }, scanIntervalMs);
    if (scanTimer.unref) scanTimer.unref();
    return api;
  }

  function stop(){
    if (!started) return api;                      // repeated stop is safe
    started = false;
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = null;
    for (const t of pending.values()) clearTimeout(t);
    pending.clear();
    for (const w of watchers.values()){ try { w.close(); } catch {} }
    watchers.clear();
    return api;
  }

  const api = {
    start, stop, scan, onFsEvent,
    /* Forget a session's tracking state — used when a chat is deleted. Does
       not touch the file. */
    forget(file){ known.delete(file); const t = pending.get(file);
                  if (t){ clearTimeout(t); pending.delete(file); } },
    get started(){ return started; },
    get watchedDirectories(){ return [...watchers.keys()]; },
    get trackedFiles(){ return [...known.keys()]; },
    snapshot(){ return new Map([...known].map(([f, v]) => [f, { ...v }])); }
  };
  return api;
}

module.exports = { makeSessionWatch, sessionIdFromFilename,
                   DEFAULT_COALESCE_MS, DEFAULT_SCAN_INTERVAL_MS };
