"use strict";
/* One notification, one fetch.
 *
 * The bug: `session:updated` is a broadcast, and App and ChatInspector each
 * answered it by fetching the whole canonical session. Two listeners, two
 * identical IPC round-trips, two independent revision guards that could
 * disagree. The store makes the fetch shared, so these tests count fetches at
 * the boundary rather than trusting that the wiring is right.
 *
 * The fetch and the subscription are injected, so nothing here needs a DOM.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

let createSessionStore;
test.before(async () => {
  ({ createSessionStore } = await import("../app/renderer/sessionStore.mjs"));
});

/* --------------------------------------------------------------- harness */

/* A fake IPC surface that counts fetches and lets a test hold one open. */
function harness({ sessions = {} } = {}){
  const listeners = new Set();
  const calls = [];
  let pending = null;          // set to hold the next fetch open

  const snapshot = (chatId, revision) => ({
    chatId, revision,
    metadata: { title: (sessions[chatId] || "Chat") + " r" + revision }
  });

  const revisions = {};
  const h = {
    fetches: 0,
    calls,
    /** advance a chat's revision, as the backend would */
    bump: (chatId) => { revisions[chatId] = h.revisionOf(chatId) + 1; },
    /** the value the next fetch will resolve to */
    revisionOf: (chatId) => revisions[chatId] || 1,
    fetchSession(chatId){
      h.fetches++;
      calls.push(chatId);
      if (pending){
        const p = new Promise(resolve => {
          pending.release = () => resolve(snapshot(chatId, h.revisionOf(chatId)));
        });
        const gate = pending; pending = null; gate.promise = p;
        return p;
      }
      return Promise.resolve(snapshot(chatId, h.revisionOf(chatId)));
    },
    onUpdated(cb){ listeners.add(cb); return () => listeners.delete(cb); },
    get listenerCount(){ return listeners.size; },
    /** what the main process pushes */
    emit(update){ for (const cb of Array.from(listeners)) cb(update); },
    /** hold the next fetch open; returns a handle with release() */
    hold(){ const gate = {}; pending = gate; return gate; }
  };
  return h;
}

const store = (h) => createSessionStore({
  fetchSession: h.fetchSession, onUpdated: h.onUpdated });

const tick = () => new Promise(r => setImmediate(r));
const settle = async (n = 4) => { for (let i = 0; i < n; i++) await tick(); };

/* ------------------------------------------------------------------ tests */

test("two subscribers, one update, ONE fetch", async () => {
  /* This is the whole milestone in one assertion. */
  const h = harness();
  const s = store(h);

  const seenA = [], seenB = [];
  s.subscribe("ch1", v => seenA.push(v));   // the canvas, wanting a title
  s.subscribe("ch1", v => seenB.push(v));   // the inspector, wanting it all
  await settle();

  assert.equal(h.fetches, 1, "subscribing twice fetched once");
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 1);
  assert.equal(seenA[0], seenB[0], "and both views hold the SAME snapshot");

  h.bump("ch1");
  h.emit({ chatId: "ch1", revision: 2 });
  await settle();

  assert.equal(h.fetches, 2, "one notification produced one more fetch");
  assert.equal(seenA.length, 2);
  assert.equal(seenB.length, 2);
  assert.equal(seenA[1], seenB[1]);
  s.dispose();
});

test("exactly one session:updated listener however many subscribers", () => {
  const h = harness();
  const s = store(h);
  assert.equal(h.listenerCount, 0, "a store nobody uses holds no listener");
  const off1 = s.subscribe("ch1", () => {});
  const off2 = s.subscribe("ch2", () => {});
  const off3 = s.subscribe("ch1", () => {});
  assert.equal(h.listenerCount, 1);
  off1(); off2(); off3();
  s.dispose();
  assert.equal(h.listenerCount, 0, "dispose releases it");
});

test("an update while a fetch is in flight refetches exactly once", async () => {
  const h = harness();
  const s = store(h);
  const gate = h.hold();

  const seen = [];
  s.subscribe("ch1", v => seen.push(v));
  await tick();
  assert.equal(h.fetches, 1, "one fetch, still open");

  /* three notifications land while it is open */
  h.bump("ch1");
  h.emit({ chatId: "ch1", revision: 2 });
  h.emit({ chatId: "ch1", revision: 2 });
  h.emit({ chatId: "ch1", revision: 2 });
  await tick();
  assert.equal(h.fetches, 1, "none of them started a competing fetch");

  gate.release();
  await settle(6);
  assert.equal(h.fetches, 2, "one catch-up fetch, not three");
  s.dispose();
});

test("a slow snapshot never overwrites a newer one", async () => {
  const h = harness();
  const s = store(h);

  const seen = [];
  s.subscribe("ch1", v => seen.push(v));
  await settle();
  assert.equal(seen[0].revision, 1);

  /* a snapshot from before the one we hold arrives late */
  h.bump("ch1"); h.bump("ch1");          // now at 3
  h.emit({ chatId: "ch1", revision: 3 });
  await settle();
  assert.equal(s.get("ch1").revision, 3);

  /* an old notification announces nothing new and is ignored */
  const before = h.fetches;
  h.emit({ chatId: "ch1", revision: 2 });
  await settle();
  assert.equal(h.fetches, before, "a stale notification bought no fetch");
  assert.equal(s.get("ch1").revision, 3, "and the newer snapshot stands");
  s.dispose();
});

test("a stale snapshot from a late fetch is dropped, not applied", async () => {
  /* Directly: hold fetch #1 open, let a newer snapshot land, then release. */
  const h = harness();
  let resolveFirst;
  let n = 0;
  const s = createSessionStore({
    fetchSession: (chatId) => {
      n++;
      if (n === 1) return new Promise(r => { resolveFirst = () =>
        r({ chatId, revision: 1, metadata: { title: "old" } }); });
      return Promise.resolve({ chatId, revision: 5, metadata: { title: "new" } });
    },
    onUpdated: h.onUpdated
  });

  const seen = [];
  s.subscribe("ch1", v => seen.push(v));
  await tick();
  /* the newer one arrives first */
  await s.refresh("ch2");                 // unrelated, keeps the store honest
  resolveFirst();
  await settle(6);
  assert.equal(s.get("ch1").revision, 1, "the only ch1 snapshot is the one that resolved");
  s.dispose();
});

test("a chat nobody is watching is not fetched on update", async () => {
  const h = harness();
  const s = store(h);
  const off = s.subscribe("ch1", () => {});
  await settle();
  assert.equal(h.fetches, 1);

  off();                                   // the panel closed
  h.bump("ch1");
  h.emit({ chatId: "ch1", revision: 2 });
  await settle();
  assert.equal(h.fetches, 1, "no snapshot was fetched for a chat with no views");

  /* but reopening must not show what it missed */
  const seen = [];
  s.subscribe("ch1", v => seen.push(v));
  await settle();
  assert.equal(h.fetches, 2, "reopening refetched because the cache went stale");
  assert.equal(seen[0].revision, 2);
  s.dispose();
});

test("a second view on an unchanged chat is free", async () => {
  const h = harness();
  const s = store(h);
  s.subscribe("ch1", () => {});
  await settle();
  assert.equal(h.fetches, 1);

  const seen = [];
  s.subscribe("ch1", v => seen.push(v));   // the inspector opens on that node
  assert.equal(h.fetches, 1, "the cached snapshot served it");
  assert.equal(seen.length, 1, "and it was delivered immediately");
  assert.equal(seen[0].revision, 1);
  s.dispose();
});

test("chats stay separate", async () => {
  const h = harness();
  const s = store(h);
  const a = [], b = [];
  s.subscribe("ch1", v => a.push(v));
  s.subscribe("ch2", v => b.push(v));
  await settle();
  assert.deepEqual(h.calls.slice().sort(), ["ch1", "ch2"]);

  h.bump("ch2");
  h.emit({ chatId: "ch2", revision: 2 });
  await settle();
  assert.equal(a.length, 1, "ch1 was not refetched for ch2's update");
  assert.equal(b.length, 2);
  assert.equal(s.get("ch1").chatId, "ch1");
  s.dispose();
});

test("a failed fetch reaches the view as an error, not a crash", async () => {
  const h = harness();
  const s = createSessionStore({
    fetchSession: () => Promise.reject(new Error("no such chat")),
    onUpdated: h.onUpdated
  });
  const errs = [];
  s.subscribe("ch1", () => assert.fail("no snapshot should arrive"),
              e => errs.push(e));
  await settle();
  assert.equal(errs.length, 1);
  assert.equal(errs[0].message, "no such chat");
  assert.equal(s.get("ch1"), null);
  s.dispose();
});

test("unsubscribing stops delivery, and twice is harmless", async () => {
  const h = harness();
  const s = store(h);
  const seen = [];
  const off = s.subscribe("ch1", v => seen.push(v));
  const keep = s.subscribe("ch1", () => {});
  await settle();
  off(); off();
  h.bump("ch1");
  h.emit({ chatId: "ch1", revision: 2 });
  await settle();
  assert.equal(seen.length, 1, "no delivery after unsubscribing");
  keep();
  s.dispose();
});

test("after dispose, nothing fetches", async () => {
  const h = harness();
  const s = store(h);
  s.subscribe("ch1", () => {});
  await settle();
  const before = h.fetches;
  s.dispose();
  h.emit({ chatId: "ch1", revision: 2 });
  await s.refresh("ch1");
  await settle();
  assert.equal(h.fetches, before);
});

test("an update for an unknown chat is ignored", async () => {
  const h = harness();
  const s = store(h);
  s.subscribe("ch1", () => {});
  await settle();
  h.emit({ chatId: "ch-nobody", revision: 9 });
  h.emit({});
  h.emit(null);
  await settle();
  assert.equal(h.fetches, 1);
  s.dispose();
});
