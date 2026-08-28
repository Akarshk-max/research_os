/* Phase 2A — persistent chat nodes + context engine. */
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { open, close, api, currentVersion, LATEST } = require("../electron/db.js");
const context = require("../electron/context.js");
const chatService = require("../electron/chat.js");
const providers = require("../electron/ai/provider.js");

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  cond ? pass++ : fail++;
  console.log((cond ? "  PASS  " : "> FAIL  ") + name + (cond || !detail ? "" : "\n           " + detail));
};
const files = [];
const fresh = (tag) => {
  const f = path.join(os.tmpdir(), `p2a-${tag}-${Date.now()}-${Math.random().toString(36).slice(2,6)}.db`);
  files.push(f); open(f); return f;
};
const scrub = (p) => { for (const s of ["", "-wal", "-shm"]) { try { fs.rmSync(p + s, { force: true }); } catch {} } };

/* A scripted provider so the AI path is exercised without a network call. */
let scripted = { mode: "ok", reply: "A grounded answer.", seen: null };
providers.register({
  id: "test", label: "Test", defaultModel: "test-model", models: [{ id: "test-model", label: "Test" }],
  async generate({ system, messages, model }){
    scripted.seen = { system, messages, model };
    if (scripted.mode === "throw"){
      const e = new Error("simulated rate limit"); e.kind = "rate_limit"; e.retryable = true; throw e;
    }
    return { text: scripted.reply, provider: "test", model, stopReason: "end_turn",
             usage: { inputTokens: 10, outputTokens: 5 } };
  }
});

(async () => {
/* ===================== migration ===================== */
console.log("\n-- migration --");
{
  fresh("mig");
  // assert against LATEST rather than a literal, so adding a migration is not
  // mistaken for a regression
  ok("schema is at the latest version", currentVersion() === LATEST, `v${currentVersion()} vs LATEST=${LATEST}`);
  close();
}

/* ===================== chat lifecycle ===================== */
console.log("\n-- chat lifecycle --");
{
  const f = fresh("life");
  const p = api.createProject({ name: "KT", context: { objective: { value: "objective pooling" } } });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat A",
                                provider: "test", model: "test-model" });
  ok("chat is a node of type chat", chat.type === "chat");
  ok("chat belongs to the project automatically", chat.projectId === p.id);
  ok("provider/model persist", api.getNode(chat.id).provider === "test");

  for (let i = 1; i <= 100; i++)
    api.appendMessage({ nodeId: chat.id, role: i % 2 ? "user" : "assistant", content: "msg " + i });

  // "close" and "reopen" — a fresh handle, as a restart would give
  close(); open(f);
  ok("100 messages survive close/reopen", api.messageCount(chat.id) === 100);
  const all = api.listMessages({ nodeId: chat.id, limit: 500 });
  ok("ordering is preserved exactly", all.every((m, i) => m.seq === i + 1 && m.content === "msg " + (i + 1)));

  const newest = api.listMessages({ nodeId: chat.id, limit: 20, beforeSeq: Number.MAX_SAFE_INTEGER });
  ok("windowed load returns the newest 20 in order",
     newest.length === 20 && newest[0].seq === 81 && newest[19].seq === 100);
  const older = api.listMessages({ nodeId: chat.id, limit: 20, beforeSeq: newest[0].seq });
  ok("scroll-up pagination returns the previous window",
     older.length === 20 && older[0].seq === 61 && older[19].seq === 80);
  close();
}

/* ===================== context builder ===================== */
console.log("\n-- context builder --");
{
  const f = fresh("ctx");
  const p = api.createProject({ name: "KT", context: {
    objective: { value: "objective-level pooling" },
    openQuestions: { value: "does leakage explain run 4?" },
    blank: { value: "   " }                       // must be dropped
  }});
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat A",
    provider: "test", model: "test-model",
    context: { purpose: { value: "diagnose the AUC regression" } } });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "DKT 2015",
    context: { method: { value: "RNN over exercise sequence" } } });
  const hyp = api.createNode({ projectId: p.id, type: "hypothesis", title: "Pooling helps",
    status: "rejected" });
  const unrelated = api.createNode({ projectId: p.id, type: "note", title: "Unrelated note" });

  api.createEdge({ projectId: p.id, sourceId: chat.id, targetId: paper.id, rel: "references",
                   metadata: { reason: "method section" } });
  api.createEdge({ projectId: p.id, sourceId: hyp.id, targetId: chat.id, rel: "tested_by" });
  api.pinToChat({ chatId: chat.id, nodeId: hyp.id });

  api.appendMessage({ nodeId: chat.id, role: "user", content: "why did it regress?" });
  api.appendMessage({ nodeId: chat.id, role: "assistant", content: "possibly leakage" });

  const pkg = context.build(api, { chatNodeId: chat.id });

  ok("project context included", pkg.projectContext.some(f => f.key === "objective"));
  ok("empty context fields are dropped", !pkg.projectContext.some(f => f.key === "blank"));
  ok("chat context included", pkg.chatContext.some(f => f.value.includes("AUC regression")));
  ok("project context is NOT copied into chat context",
     !pkg.chatContext.some(f => f.key === "objective"));
  ok("connected node included with its relation",
     pkg.connectedNodes.some(n => n.id === paper.id && n.relation.rel === "references"));
  ok("edge reason carried into context",
     pkg.connectedNodes.find(n => n.id === paper.id)?.relation.reason === "method section");
  ok("inbound edges are followed too",
     pkg.connectedNodes.some(n => n.id === hyp.id) || pkg.pinnedNodes.some(n => n.id === hyp.id));
  ok("pinned node returned separately", pkg.pinnedNodes.some(n => n.id === hyp.id));
  ok("pinned node not duplicated into connectedNodes",
     !pkg.connectedNodes.some(n => n.relation.rel === "pinned_context"));
  ok("recent messages included", pkg.recentMessages.length === 2);
  ok("unlinked node in the same project is EXCLUDED",
     !pkg.connectedNodes.some(n => n.id === unrelated.id) &&
     !pkg.pinnedNodes.some(n => n.id === unrelated.id));

  // provenance
  ok("every context field carries a source",
     [...pkg.projectContext, ...pkg.chatContext].every(f => /^(project|node):/.test(f.source)));
  ok("every node carries a source", [...pkg.connectedNodes, ...pkg.pinnedNodes]
     .every(n => n.source.startsWith("node:")));
  ok("every message carries a source", pkg.recentMessages.every(m => m.source.startsWith("message:")));
  ok("exclusions are reported", pkg.excluded.some(x => x.count > 0));

  // prompt adapter
  const prompt = context.toPrompt(pkg);
  ok("prompt carries project + chat + graph",
     prompt.system.includes("objective-level pooling") &&
     prompt.system.includes("AUC regression") &&
     prompt.system.includes("DKT 2015"));
  ok("prompt does NOT contain the unlinked note", !prompt.system.includes("Unrelated note"));
  ok("prompt messages are only user/assistant turns",
     prompt.messages.every(m => m.role === "user" || m.role === "assistant"));
  close();
}

/* ===================== project isolation ===================== */
console.log("\n-- project isolation --");
{
  const f = fresh("iso");
  const A = api.createProject({ name: "Project A", context: { objective: { value: "AAA-secret" } } });
  const B = api.createProject({ name: "Project B", context: { objective: { value: "BBB-secret" } } });
  const chatA = api.createNode({ projectId: A.id, type: "chat", title: "Chat in A" });
  const noteB = api.createNode({ projectId: B.id, type: "note", title: "Note in B",
                                 context: { idea: { value: "BBB-idea" } } });

  const pkg = context.build(api, { chatNodeId: chatA.id });
  const blob = JSON.stringify(pkg);
  ok("chat in A sees A's project context", blob.includes("AAA-secret"));
  ok("chat in A never sees B's project context", !blob.includes("BBB-secret"));
  ok("chat in A never sees B's nodes", !blob.includes("BBB-idea") && !blob.includes("Note in B"));
  ok("other projects are reported as excluded",
     pkg.excluded.some(x => x.reason.includes("different project") && x.count === 1));

  let threw = false;
  try { context.build(api, { projectId: B.id, chatNodeId: chatA.id }); } catch { threw = true; }
  ok("requesting a chat under the wrong project is rejected", threw);

  let crossPin = false;
  try { api.pinToChat({ chatId: chatA.id, nodeId: noteB.id }); } catch { crossPin = true; }
  ok("cross-project pinning is rejected", crossPin);
  close();
}

/* ===================== AI request flow ===================== */
console.log("\n-- ai request flow --");
{
  const f = fresh("ai");
  const p = api.createProject({ name: "Flow", context: { objective: { value: "flow-objective" } } });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat",
                                provider: "test", model: "test-model" });

  scripted.mode = "ok"; scripted.reply = "Grounded reply.";
  const res = await chatService.send({ api, chatNodeId: chat.id, text: "first question" });
  ok("send succeeds", res.ok === true);
  ok("user message persisted", res.userMessage.role === "user" && res.userMessage.seq === 1);
  ok("assistant message persisted", res.assistantMessage.role === "assistant" &&
     res.assistantMessage.content === "Grounded reply.");
  ok("both rows are in the database", api.messageCount(chat.id) === 2);
  ok("provider saw the project context", scripted.seen.system.includes("flow-objective"));
  ok("provider saw the user turn",
     scripted.seen.messages.at(-1).content === "first question");

  const stored = api.listMessages({ nodeId: chat.id, limit: 10 });
  const meta = stored[1].metadata;
  ok("assistant metadata records model + usage",
     meta.model === "test-model" && meta.usage.outputTokens === 5 && typeof meta.latencyMs === "number");
  ok("assistant metadata records which context fed it",
     Array.isArray(meta.contextSources) && meta.contextSources.some(s => s.startsWith("project:")));
  ok("assistant turn is attributed to the ai actor",
     api.timeline({ projectId: p.id }).some(e => e.kind === "message_appended" && e.actor === "ai"));

  /* failure: the user's turn must survive, and no fake reply may appear */
  scripted.mode = "throw";
  const before = api.messageCount(chat.id);
  const failed = await chatService.send({ api, chatNodeId: chat.id, text: "doomed question" });
  ok("failure is reported, not thrown", failed.ok === false && failed.error.kind === "rate_limit");
  ok("user message survives an AI failure",
     api.messageCount(chat.id) === before + 1 &&
     api.listMessages({ nodeId: chat.id, limit: 99 }).at(-1).content === "doomed question");
  ok("no assistant message is fabricated on failure",
     api.listMessages({ nodeId: chat.id, limit: 99 }).at(-1).role === "user");
  ok("failure surfaces retryability", failed.error.retryable === true);

  /* the context package must never be written back as chat context */
  ok("chat context is untouched by sending",
     Object.keys(api.getNode(chat.id).context).length === 0);
  ok("project context is untouched by sending",
     api.listProjects().find(x => x.id === p.id).context.objective.value === "flow-objective");
  scripted.mode = "ok";
  close();
}

/* ===================== persistence across restart ===================== */
console.log("\n-- restart persistence --");
{
  const f = fresh("restart");
  const p = api.createProject({ name: "Persist" });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Durable chat",
                                provider: "test", model: "test-model",
                                context: { purpose: { value: "survive a restart" } } });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "Attached paper" });
  api.pinToChat({ chatId: chat.id, nodeId: paper.id });
  await chatService.send({ api, chatNodeId: chat.id, text: "before restart" });

  close(); open(f);   // simulate quitting and relaunching Electron

  ok("chat node survives", api.getNode(chat.id)?.title === "Durable chat");
  ok("chat context survives", api.getNode(chat.id).context.purpose.value === "survive a restart");
  ok("messages survive", api.messageCount(chat.id) === 2);
  ok("provider/model survive", api.getNode(chat.id).provider === "test");
  const pkg = context.build(api, { chatNodeId: chat.id });
  ok("pinned relationship survives", pkg.pinnedNodes.some(n => n.id === paper.id));
  ok("context rebuilds after restart", pkg.recentMessages.length === 2);
  close();
}

/* ===================== message search ===================== */
console.log("\n-- message search --");
{
  const f = fresh("msearch");
  const p = api.createProject({ name: "S" });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Chat" });
  api.appendMessage({ nodeId: chat.id, role: "user", content: "what about zebracrossing pooling" });
  api.appendMessage({ nodeId: chat.id, role: "assistant", content: "unrelated content here" });
  ok("messages are searchable",
     api.searchMessages({ projectId: p.id, query: "zebracrossing" }).length === 1);
  ok("message search is project-scoped", (() => {
    const other = api.createProject({ name: "Other" });
    return api.searchMessages({ projectId: other.id, query: "zebracrossing" }).length === 0;
  })());
  api.deleteNode(chat.id);
  ok("deleting a chat removes its messages from the index",
     api.searchMessages({ projectId: p.id, query: "zebracrossing" }).length === 0);
  close();
}

console.log(`\n${pass} passed, ${fail} failed\n`);
for (const f of files) scrub(f);
process.exit(fail ? 1 : 0);
})();
