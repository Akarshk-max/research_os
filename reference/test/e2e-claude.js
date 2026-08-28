/* Phase 2B acceptance test — drives a REAL authenticated Claude Code session.
 *
 * Not part of `npm test`: it needs `claude auth login` and spends a few turns
 * of the user's subscription. Run deliberately:
 *
 *     node test/e2e-claude.js
 */
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { open, close, api, describeNode } = require("../electron/db.js");
const { Orchestrator } = require("../electron/claude/orchestrator.js");
const { locateClaude } = require("../electron/claude/session.js");

let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++;
  console.log((c ? "  PASS  " : "> FAIL  ") + n + (c || !d ? "" : "\n           " + d)); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2b-e2e-"));
const dbFile = path.join(root, "research.db");
const home = path.join(root, "home");
fs.mkdirSync(home, { recursive: true });

(async () => {
  const exe = locateClaude();
  if (!exe){ console.log("SKIP: Claude Code not found."); process.exit(0); }

  open(dbFile);

  /* --- a project with real research context ------------------------- */
  const project = api.createProject({ name: "Knowledge Tracing", context: {
    objective: { value: "Test whether objective-level pooling improves AUC." },
    openQuestions: { value: "Does objective-ID leakage explain the run-4 regression?" }
  }});

  /* --- heterogeneous nodes, each with a description ------------------ */
  const paper = api.createNode({ projectId: project.id, type: "paper", title: "DKT 2015",
    context: { description: { value: "PAPER_MARKER_ALPHA: RNN over exercise sequences." } } });
  const finding = api.createNode({ projectId: project.id, type: "finding", title: "Split leakage",
    context: { description: { value: "FINDING_MARKER_BETA: the split leaked objective ids." } } });
  const hyp = api.createNode({ projectId: project.id, type: "hypothesis", title: "Pooling helps",
    status: "open",
    context: { description: { value: "HYP_MARKER_GAMMA: pooling within an objective beats flat." } } });
  const unrelated = api.createNode({ projectId: project.id, type: "note", title: "Unrelated",
    context: { description: { value: "UNRELATED_MARKER_OMEGA: dataloader refactor notes." } } });

  const chat = api.createNode({ projectId: project.id, type: "chat",
    title: "Objective-ID leakage investigation", model: process.env.E2E_MODEL || "sonnet",
    context: { description: { value: "CHAT_MARKER_DELTA: diagnosing the AUC regression." } } });

  for (const n of [paper, finding, hyp])
    api.selectContext({ chatId: chat.id, nodeId: n.id });

  const events = [];
  const orch = new Orchestrator({
    api, describeNode, dbPath: dbFile, homeDir: home,
    configDir: path.join(root, "cfg"),
    emit: (ch, payload) => events.push({ ch, ...payload })
  });

  /* --- open a real session ------------------------------------------ */
  const status = await orch.open(chat.id);
  ok("Claude Code session opens", status.running === true, JSON.stringify(status));
  ok("session id is owned by Research OS",
     api.getNode(chat.id).claudeSessionId === status.claudeSessionId &&
     !!status.claudeSessionId);
  ok("session runs in the project workspace",
     status.workspace && fs.existsSync(status.workspace), String(status.workspace));

  const waitForResult = (timeout = 240000) => new Promise((res, rej) => {
    const before = events.filter(e => e.type === "result").length;
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (events.filter(e => e.type === "result").length > before){ clearInterval(iv); res(); }
      else if (Date.now() - t0 > timeout){ clearInterval(iv); rej(new Error("timed out")); }
    }, 300);
  });

  /* --- turn 1: make Claude use the MCP bridge ----------------------- */
  console.log("\n-- turn 1: MCP context retrieval --");
  await orch.send(chat.id,
    "Use the research_get_selected_context tool, then list the exact description text of each " +
    "selected node verbatim. Do not create any files yet.");
  try { await waitForResult(); } catch (e){ ok("turn 1 completed", false, e.message); }

  const msgs1 = api.listMessages({ nodeId: chat.id, limit: 50 });
  const reply1 = msgs1.filter(m => m.role === "assistant").map(m => m.content).join("\n");
  const toolUses = events.filter(e => e.type === "tool-use").map(e => e.name);

  ok("user turn persisted", msgs1.some(m => m.role === "user"));
  ok("assistant turn persisted", msgs1.some(m => m.role === "assistant"));
  ok("Claude called the Research OS MCP server",
     toolUses.some(n => String(n).includes("researchos")), JSON.stringify(toolUses));
  ok("Claude received the selected-context descriptions",
     reply1.includes("PAPER_MARKER_ALPHA") && reply1.includes("FINDING_MARKER_BETA") &&
     reply1.includes("HYP_MARKER_GAMMA"), reply1.slice(0, 300));
  ok("unselected node did NOT reach Claude",
     !reply1.includes("UNRELATED_MARKER_OMEGA"));
  ok("assistant message records the session",
     msgs1.find(m => m.role === "assistant")?.metadata?.claudeSessionId === status.claudeSessionId);

  /* --- turn 2: file creation, watcher, provenance ------------------- */
  console.log("\n-- turn 2: file creation and provenance --");
  const beforeNodes = api.listNodes(project.id).length;
  await orch.send(chat.id,
    "Create two files in the current directory: experiment.py containing a single line " +
    "'# leakage experiment', and analysis.md containing '# Analysis'. Then reply DONE.");
  try { await waitForResult(); } catch (e){ ok("turn 2 completed", false, e.message); }
  await new Promise(r => setTimeout(r, 2500));   // let the watcher debounce settle

  const py = api.findNodeByRelPath({ projectId: project.id, relPath: "experiment.py" });
  const md = api.findNodeByRelPath({ projectId: project.id, relPath: "analysis.md" });
  ok("experiment.py exists on disk",
     fs.existsSync(path.join(status.workspace, "experiment.py")));
  ok("file node created for experiment.py", !!py, py ? py.id : "(none)");
  ok("markdown became a note node", !!md && md.type === "note");
  ok("file node carries a description",
     !!describeNode(py) && describeNode(py).includes("experiment.py"), describeNode(py) || "");

  const created = api.listEdges(project.id).filter(e => e.rel === "created");
  ok("created files link back to the chat",
     created.length >= 1 && created.every(e => e.sourceId === chat.id),
     `${created.length} created edges`);

  const fileEvents = api.timeline({ projectId: project.id, limit: 400 })
                        .filter(e => e.kind === "file_created");
  ok("file creation recorded in the timeline", fileEvents.length >= 1);
  ok("provenance names the chat and Claude session",
     fileEvents[0]?.payload.chatId === chat.id &&
     fileEvents[0]?.payload.claudeSessionId === status.claudeSessionId,
     JSON.stringify(fileEvents[0]?.payload));
  ok("nodes were added, not duplicated",
     api.listNodes(project.id).length > beforeNodes);

  /* --- lifecycle: close, reopen, resume ----------------------------- */
  console.log("\n-- turn 3: close, reopen, resume --");
  const closed = await orch.close(chat.id);
  ok("session closes cleanly", closed.closed === true, JSON.stringify(closed));

  const reopened = await orch.open(chat.id);
  ok("session reopens", reopened.running === true);
  ok("same session id is resumed",
     reopened.claudeSessionId === status.claudeSessionId);

  await orch.send(chat.id,
    "What is the exact marker string from the hypothesis I selected as context? Reply with only that string.");
  try { await waitForResult(); } catch (e){ ok("turn 3 completed", false, e.message); }
  const finalMsgs = api.listMessages({ nodeId: chat.id, limit: 100 });
  const lastReply = finalMsgs.filter(m => m.role === "assistant").at(-1)?.content ?? "";
  ok("resumed session still reaches Research OS context",
     lastReply.includes("HYP_MARKER_GAMMA"), lastReply.slice(0, 200));
  ok("conversation accumulated across the restart", finalMsgs.length >= 6,
     `${finalMsgs.length} messages`);

  /* --- isolation ---------------------------------------------------- */
  const all = JSON.stringify(finalMsgs);
  ok("no unselected/unrelated marker ever appeared",
     !all.includes("UNRELATED_MARKER_OMEGA"));

  await orch.shutdown();
  close();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error("E2E ERROR:", err); process.exit(1); });
