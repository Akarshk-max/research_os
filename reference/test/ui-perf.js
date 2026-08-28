/* Interaction-correctness and performance regression tests.
 *
 * These drive a REAL running Research OS window over the Chrome DevTools
 * Protocol, because the bugs they guard against — dropped keystrokes, focus
 * loss, per-frame database writes — only exist in a live renderer. They are
 * not part of `npm test` for that reason.
 *
 *   1. build a fixture:  node test/ui-perf.js --seed <dir> <nodeCount>
 *   2. launch against it:
 *        electron . --remote-debugging-port=9223 --user-data-dir=<dir> \
 *                   --disable-backgrounding-occluded-windows \
 *                   --disable-renderer-backgrounding
 *   3. run:              node test/ui-perf.js <port>
 *
 * The backgrounding flags matter: an occluded Electron window stops
 * requestAnimationFrame entirely, and every frame measurement becomes noise.
 */
const path = require("node:path");
const fs = require("node:fs");

/* ------------------------------------------------------------- fixture */
if (process.argv[2] === "--seed"){
  const dir = process.argv[3];
  const N = parseInt(process.argv[4] || "1000", 10);
  const { open, close, api } = require("../electron/db.js");
  fs.mkdirSync(dir, { recursive: true });
  open(path.join(dir, "research.db"));
  const project = api.createProject({ name: `Perf Fixture ${N}`,
    context: { objective: { value: "Synthetic graph for performance measurement." } } });
  const TYPES = ["note","chat","file","paper","diagram","hypothesis","experiment","task","finding"];
  const COLS = Math.ceil(Math.sqrt(N));
  const ids = [];
  for (let i = 0; i < N; i++){
    const type = TYPES[i % TYPES.length];
    ids.push(api.createNode({
      projectId: project.id, type, title: `${type}-${i}`,
      x: (i % COLS) * 320, y: Math.floor(i / COLS) * 220,
      w: 260, h: type === "note" ? 150 : 120,
      body: { summary: `Synthetic ${type} number ${i}.` },
      context: { description: { value: `Fixture node ${i}.` } },
      ...(type === "file" ? { relPath: `fixture/file-${i}.py` } : {})
    }).id);
  }
  for (let i = 0; i < N; i += 4)
    if (ids[i] && ids[(i+1) % N] && ids[i] !== ids[(i+1) % N])
      api.createEdge({ projectId: project.id, sourceId: ids[i], targetId: ids[(i+1) % N], rel: "related_to" });
  close();
  console.log(`seeded ${N} nodes into ${dir}`);
  process.exit(0);
}

/* ---------------------------------------------------------------- CDP */
const PORT = process.argv[2] || 9223;
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  cond ? pass++ : fail++;
  console.log((cond ? "  PASS  " : "> FAIL  ") + name + (cond || !detail ? "" : "\n           " + detail));
};

async function attach(port){
  const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
  const page = list.find(t => t.type === "page");
  if (!page) throw new Error("no page target on port " + port);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const errors = [];
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)){
      const { res, rej } = pending.get(m.id); pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    } else if (m.method === "Runtime.exceptionThrown"){
      errors.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || "").split("\n")[0]);
    }
  });
  await new Promise(r => ws.addEventListener("open", r));
  await send("Runtime.enable"); await send("Page.enable");
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("EVAL: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const click = async (x, y, n = 1) => {
    for (let i = 1; i <= n; i++){
      await send("Input.dispatchMouseEvent", { type:"mousePressed", x, y, button:"left", clickCount:i, buttons:1 });
      await send("Input.dispatchMouseEvent", { type:"mouseReleased", x, y, button:"left", clickCount:i, buttons:0 });
    }
  };
  const type = async (text) => {
    for (const ch of text){
      await send("Input.dispatchKeyEvent", { type:"keyDown", text:ch, key:ch });
      await send("Input.dispatchKeyEvent", { type:"keyUp", key:ch });
    }
  };
  const waitFor = async (sel, ms = 20000) => {
    const t0 = Date.now();
    for (;;){
      if (await ev(`!!document.querySelector(${JSON.stringify(sel)})`)) return true;
      if (Date.now() - t0 > ms) return false;
      await wait(200);
    }
  };
  const boxOf = async (sel, i = 0) => {
    const b = await ev(`(()=>{const e=document.querySelectorAll(${JSON.stringify(sel)})[${i}];
      if(!e) return null; const r=e.getBoundingClientRect();
      return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),top:Math.round(r.y+14)});})()`);
    return b ? JSON.parse(b) : null;
  };
  return { send, ev, wait, click, type, waitFor, boxOf, errors, close: () => ws.close() };
}

/* Drags a card that sits comfortably inside the viewport, and reports the same
   element's position before and after so the assertion cannot drift onto a
   different node. Moves leftward, so the pointer never leaves the window. */
const DRAG = (steps, dxPer) => `
(async () => {
  const cards = [...document.querySelectorAll('.node')];
  const el = cards.find(e => {
    const r = e.getBoundingClientRect();
    return r.x > 260 && r.y > 120 && r.right < innerWidth - 260 && r.bottom < innerHeight - 120;
  }) || cards[0];
  const title = (el.querySelector('.ttl')||{}).textContent || '';
  const r = el.getBoundingClientRect();
  const x = Math.round(r.x + r.width/2), y = Math.round(r.y + 14);
  const hit = document.elementFromPoint(x, y);
  const before = el.style.left;
  const mk = (t, X, Y) => new PointerEvent(t, { clientX:X, clientY:Y, bubbles:true,
    cancelable:true, pointerId:1, isPrimary:true, button:0, buttons: t==='pointerup'?0:1 });
  hit.dispatchEvent(mk('pointerdown', x, y));
  for (let i = 0; i < ${steps}; i++){
    await new Promise(res => requestAnimationFrame(res));
    window.dispatchEvent(mk('pointermove', x - i*${dxPer}, y));
  }
  window.dispatchEvent(mk('pointerup', x - ${steps*dxPer}, y));
  await new Promise(res => setTimeout(res, 700));
  return JSON.stringify({ title: title, hit: hit.tagName, before: before,
                          after: el.style.left, mounted: document.body.contains(el) });
})()`;

(async () => {
  const c = await attach(PORT);
  const fresh = async () => {
    await c.send("Page.reload", { ignoreCache: true });
    await c.wait(2500);
    await c.send("Page.bringToFront");
    await c.waitFor(".node");
    await c.wait(500);
  };

  const projectOf = `(async()=>{const ps=await window.ros.projects.list();
    return (ps.find(x=>/Perf Fixture/.test(x.name))||ps[0]).id;})()`;
  const countEvents = async (kind) => c.ev(`(async()=>{const pid=await ${projectOf};
    const t=await window.ros.timeline({projectId:pid,limit:2000});
    return t.filter(e=>e.kind===${JSON.stringify(kind)}).length;})()`);

  await fresh();
  const graph = await c.ev(`(async()=>{const pid=await ${projectOf};
    const ns=await window.ros.nodes.list({projectId:pid});
    const es=await window.ros.edges.list({projectId:pid});
    return JSON.stringify({nodes:ns.length,edges:es.length});})()`);
  console.log("\nfixture: " + graph + "\n");

  /* ---- 1. viewport culling still limits what is mounted ------------- */
  const counts = JSON.parse(await c.ev(`JSON.stringify({
    dom: document.querySelectorAll('.node').length,
    total: (await window.ros.nodes.list({projectId: await ${projectOf}})).length })`)
    .catch(() => `{"dom":0,"total":0}`));
  const domNodes = await c.ev(`document.querySelectorAll('.node').length`);
  const totalNodes = await c.ev(`(async()=>(await window.ros.nodes.list({projectId:await ${projectOf}})).length)()`);
  ok("viewport culling mounts a fraction of the graph",
     domNodes > 0 && domNodes < totalNodes / 2, `${domNodes} of ${totalNodes} mounted`);

  /* ---- 2. dragging does not write to the database per frame --------- */
  const beforeDrag = await countEvents("node_updated");
  const dragged = JSON.parse(await c.ev(DRAG(60, 4)));
  await c.wait(900);
  const afterDrag = await countEvents("node_updated");
  /* Layout moves are written with silent:true, so they persist without adding
     timeline noise. Zero events for a drag is the intended behaviour — the
     guarantee being tested is that a drag never produces one event per frame. */
  ok("dragging 60 frames writes no timeline events",
     afterDrag - beforeDrag === 0, `${afterDrag - beforeDrag} node_updated events for 60 pointermoves`);
  ok("drag moves the card it started on",
     dragged.after !== dragged.before, JSON.stringify(dragged));

  const persistedDrag = JSON.parse(await c.ev(`(async()=>{const pid=await ${projectOf};
    const ns=await window.ros.nodes.list({projectId:pid});
    const n=ns.find(z=>z.title===${JSON.stringify(dragged.title)});
    return JSON.stringify({db:n?n.x:null, dom:${JSON.stringify(dragged.after)}});})()`));
  ok("the dragged position reached SQLite",
     persistedDrag.db !== null && persistedDrag.dom === persistedDrag.db + "px",
     JSON.stringify(persistedDrag));


  /* ---- 3. input focus ---------------------------------------------- */
  /* Deliberately a note, not a chat: double-clicking a chat opens the
     ChatPanel and starts a real Claude Code session, which these tests have
     no business doing. */
  await fresh();
  const nb = JSON.parse(await c.ev(`(()=>{
    const el=[...document.querySelectorAll('.node')].find(e=>/\\bNote\\b/.test(e.textContent));
    if(!el) return null; const r=el.getBoundingClientRect();
    return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2),top:Math.round(r.y+14)});})()`)
    || "null");
  ok("a note node is on screen to edit", !!nb);
  await c.click(nb.x, nb.top, 2);
  await c.wait(1200);
  ok("double-click on a note opens the inspector",
     await c.ev(`!!document.querySelector('.inspector')`),
     await c.ev(`document.querySelector('.chatpanel')?'chat panel opened instead':'nothing opened'`));

  const ta = await c.boxOf(".inspector textarea");
  ok("inspector renders its context fields", !!ta);
  if (ta){
    await c.click(ta.x, ta.y);
    await c.wait(250);
    ok("clicking a textarea focuses it",
       await c.ev(`document.activeElement===document.querySelectorAll('.inspector textarea')[0]`),
       await c.ev(`document.activeElement?.tagName`));

    /* ---- 4. typing keeps every character ------------------------- */
    const SAMPLE = "objective id leakage explains the run four regression";
    const before = await c.ev(`document.querySelectorAll('.inspector textarea')[0].value`);
    const evBefore = await countEvents("node_updated");
    await c.type(SAMPLE);
    await c.wait(1200);
    const after = await c.ev(`document.querySelectorAll('.inspector textarea')[0].value`);
    ok("fast typing loses no characters",
       after === before + SAMPLE, JSON.stringify({ expected: before + SAMPLE, got: after }));
    ok("the field keeps focus while typing",
       await c.ev(`document.activeElement===document.querySelectorAll('.inspector textarea')[0]`));

    const evAfter = await countEvents("node_updated");
    ok("typing a sentence is one event, not one per character",
       evAfter - evBefore <= 3, `${evAfter - evBefore} node_updated events for ${SAMPLE.length} characters`);

    ok("typing does not touch the canvas DOM",
       await c.ev(`(async()=>{
          let m=0; const mo=new MutationObserver(x=>m+=x.length);
          mo.observe(document.querySelector('.canvas'),{subtree:true,childList:true,attributes:true});
          const t=document.querySelectorAll('.inspector textarea')[0]; t.focus();
          await new Promise(r=>setTimeout(r,800));
          mo.disconnect(); return m;})()`) === 0);

    /* ---- 5. moving between fields flushes, never loses -------------- */
    const t2 = await c.boxOf(".inspector textarea", 1);
    if (t2){
      await c.click(t2.x, t2.y);
      await c.wait(150);
      await c.type("second field");
      await c.wait(1000);
      const both = JSON.parse(await c.ev(`(()=>{const ts=document.querySelectorAll('.inspector textarea');
        return JSON.stringify({a:ts[0].value,b:ts[1].value});})()`));
      ok("switching fields preserves the first field", both.a.endsWith(SAMPLE), both.a.slice(-60));
      ok("the second field received its own text", both.b.endsWith("second field"), both.b);

      const saved = JSON.parse(await c.ev(`(async()=>{const pid=await ${projectOf};
        const ns=await window.ros.nodes.list({projectId:pid});
        const el=document.querySelector('.inspector');
        const n=ns.find(x=>x.title===document.querySelector('.inspector input.title').value);
        return JSON.stringify(n?Object.entries(n.context).map(([k,v])=>[k,String(v.value).slice(-20)]):[]);})()`));
      ok("edits reached SQLite", JSON.stringify(saved).includes("second field"), JSON.stringify(saved));
    }
  }

  /* ---- 6. a fresh note can be typed into immediately ---------------- */
  await fresh();
  await c.ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',bubbles:true}))`);
  await c.wait(1200);
  ok("pressing n creates a note and opens its inspector",
     await c.ev(`!!document.querySelector('.inspector')`));
  const nta = await c.boxOf(".inspector textarea");
  if (nta){
    await c.click(nta.x, nta.y);
    await c.wait(200);
    await c.type("immediately typed");
    await c.wait(900);
    ok("a brand new note accepts typing straight away",
       (await c.ev(`document.querySelectorAll('.inspector textarea')[0].value`)) === "immediately typed",
       await c.ev(`document.querySelectorAll('.inspector textarea')[0].value`));
  }

  ok("no uncaught renderer errors during the run",
     c.errors.length === 0, c.errors.slice(0, 3).join(" | "));

  console.log(`\n${pass} passed, ${fail} failed\n`);
  c.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("UI-PERF FAILED:", e.message); process.exit(1); });
