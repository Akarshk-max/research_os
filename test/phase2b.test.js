/* Phase 2B — workspace, selected context, MCP server, watcher, provenance.
   The MCP server is exercised as a real spawned process over real JSON-RPC. */
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { open, close, api, describeNode, currentVersion, LATEST } = require("../electron/db.js");
const ws = require("../electron/workspace.js");
const ft = require("../electron/filetypes.js");
const { WorkspaceWatcher } = require("../electron/watcher.js");
const { cleanEnv, writeMcpConfig, locateClaude, MCP_TOOL_NAMES } = require("../electron/claude/session.js");

let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++;
  console.log((c ? "  PASS  " : "> FAIL  ") + n + (c || !d ? "" : "\n           " + d)); };
const tmps = [];
const mkTmp = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `p2b-${tag}-`)); tmps.push(d); return d; };
const dbs = [];
const fresh = (tag) => { const f = path.join(mkTmp(tag), "r.db"); dbs.push(f); open(f); return f; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* Minimal MCP client: spawn the server, speak JSON-RPC, assert on responses. */
function mcpClient(env){
  const child = spawn(process.execPath, [path.join(__dirname, "../electron/mcp/server.js")],
                      { env: { ...process.env, ...env }, stdio: ["pipe","pipe","pipe"] });
  let buf = ""; const waiters = new Map();
  child.stdout.on("data", d => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf("\n")) >= 0){
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && waiters.has(m.id)){ waiters.get(m.id)(m); waiters.delete(m.id); }
    }
  });
  let id = 0;
  const call = (method, params) => new Promise((res, rej) => {
    const myId = ++id;
    waiters.set(myId, res);
    setTimeout(() => { if (waiters.has(myId)){ waiters.delete(myId); rej(new Error("mcp timeout " + method)); } }, 8000);
    child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id: myId, method, params }) + "\n");
  });
  const tool = async (name, args = {}) => {
    const r = await call("tools/call", { name, arguments: args });
    if (r.error) return { __error: r.error };
    return JSON.parse(r.result.content[0].text);
  };
  return { child, call, tool, close: () => { try { child.stdin.end(); child.kill(); } catch {} } };
}

(async () => {

/* ===================== workspace ===================== */
console.log("\n-- project workspace --");
{
  fresh("wsdb");
  ok("schema migrated to latest", currentVersion() === LATEST, `v${currentVersion()}`);

  const root = mkTmp("root");
  const p = api.createProject({ name: "Knowledge Tracing" });
  const dir = ws.ensureWorkspace({ project: p, root });
  api.updateProject({ id: p.id, workspacePath: dir });

  ok("workspace directory created", fs.existsSync(dir), dir);
  ok("workspace path persists on the project",
     api.listProjects().find(x => x.id === p.id).workspacePath === dir);
  ok("workspace name is derived from the project", path.basename(dir).startsWith("knowledge-tracing"));

  const b = api.createProject({ name: "Other" });
  const dirB = ws.ensureWorkspace({ project: b, root });
  ok("projects get distinct workspaces", dir !== dirB);

  // containment
  ok("path inside workspace is accepted", ws.isInside(dir, path.join(dir, "sub", "a.py")) !== false);
  ok("traversal outside workspace is rejected",
     ws.isInside(dir, path.join(dir, "..", "escape.py")) === false);
  ok("other project's workspace is rejected", ws.isInside(dir, path.join(dirB, "x.py")) === false);
  ok("relPath is workspace-relative and posix",
     ws.toRelPath(dir, path.join(dir, "src", "model.py")) === "src/model.py");
  ok("relPath is null for an escaping path",
     ws.toRelPath(dir, path.join(dirB, "model.py")) === null);
  close();
}

/* ===================== descriptions ===================== */
console.log("\n-- node descriptions (canonical context) --");
{
  fresh("desc");
  const p = api.createProject({ name: "D" });
  const withDesc = api.createNode({ projectId: p.id, type: "paper", title: "Paper A",
    context: { description: { value: "2025 paper proposing two-stage pooling." },
               method: { value: "RNN" } } });
  const withSummary = api.createNode({ projectId: p.id, type: "chat", title: "Chat",
    summary: "AI-written recap" });
  const withOther = api.createNode({ projectId: p.id, type: "hypothesis", title: "H",
    context: { statement: { value: "Pooling leaks objective ids." } } });
  const empty = api.createNode({ projectId: p.id, type: "note", title: "Bare" });

  ok("description field wins", describeNode(withDesc).startsWith("2025 paper"));
  ok("summary is the fallback", describeNode(withSummary) === "AI-written recap");
  ok("first non-empty context field is the last resort",
     describeNode(withOther) === "Pooling leaks objective ids.");
  ok("no description returns null, not a placeholder", describeNode(empty) === null);
  close();
}

/* ===================== selected context ===================== */
console.log("\n-- selected context (references, not copies) --");
{
  fresh("sel");
  const p = api.createProject({ name: "S", context: { objective: { value: "pooling" } } });
  const chat  = api.createNode({ projectId: p.id, type: "chat", title: "Investigation" });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "Paper A",
    context: { description: { value: "ORIGINAL paper description" } } });
  const img   = api.createNode({ projectId: p.id, type: "diagram", title: "Arch diagram",
    context: { description: { value: "encoder to decoder flow" } } });
  const nb    = api.createNode({ projectId: p.id, type: "experiment", title: "exp.ipynb",
    context: { description: { value: "mean vs attention pooling" } } });
  const other = api.createNode({ projectId: p.id, type: "chat", title: "Prior chat",
    context: { description: { value: "earlier leakage investigation" } } });
  const unrelated = api.createNode({ projectId: p.id, type: "note", title: "Unrelated" });

  for (const n of [paper, img, nb, other]) api.selectContext({ chatId: chat.id, nodeId: n.id });

  const sel = api.selectedContext(chat.id);
  ok("heterogeneous nodes can all be selected", sel.length === 4,
     sel.map(s => s.type).join(","));
  ok("selection covers paper/diagram/experiment/chat",
     new Set(sel.map(s => s.type)).size === 4);
  ok("selection is stored as edges, not a new table",
     api.listEdges(p.id).filter(e => e.rel === "selected_context").length === 4);
  ok("each selected node carries its description",
     sel.every(s => typeof s.description === "string" && s.description.length));
  ok("unselected node is not returned", !sel.some(s => s.id === unrelated.id));

  /* the anti-drift guarantee */
  api.updateNode({ id: paper.id,
    context: { description: { value: "UPDATED paper description" } } });
  const after = api.selectedContext(chat.id);
  ok("updating the source node updates retrieved context",
     after.find(s => s.id === paper.id).description === "UPDATED paper description");
  ok("stale copy is never retained",
     !JSON.stringify(after).includes("ORIGINAL paper description"));
  ok("the relationship itself survives the edit",
     api.listEdges(p.id).filter(e => e.rel === "selected_context").length === 4);

  api.deselectContext({ chatId: chat.id, nodeId: img.id });
  ok("context can be removed", api.selectedContext(chat.id).length === 3);

  const B = api.createProject({ name: "B" });
  const bNode = api.createNode({ projectId: B.id, type: "note", title: "B note" });
  let crossed = false;
  try { api.selectContext({ chatId: chat.id, nodeId: bNode.id }); } catch { crossed = true; }
  ok("cross-project selection is rejected", crossed);
  close();
}

/* ===================== MCP server (real process) ===================== */
console.log("\n-- MCP server (spawned, real JSON-RPC) --");
{
  const dbFile = fresh("mcp");
  const p = api.createProject({ name: "KT",
    context: { objective: { value: "MCP_OBJECTIVE_MARKER" } } });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Leakage chat",
    context: { description: { value: "CHAT_DESC_MARKER" },
               purpose: { value: "diagnose regression" } } });
  const paper = api.createNode({ projectId: p.id, type: "paper", title: "Paper A",
    context: { description: { value: "PAPER_DESC_MARKER" } } });
  const nb = api.createNode({ projectId: p.id, type: "experiment", title: "exp.ipynb",
    context: { description: { value: "NOTEBOOK_DESC_MARKER" } } });
  api.selectContext({ chatId: chat.id, nodeId: paper.id });
  api.selectContext({ chatId: chat.id, nodeId: nb.id });
  api.createEdge({ projectId: p.id, sourceId: chat.id, targetId: paper.id, rel: "references" });

  const OTHER = api.createProject({ name: "Secret",
    context: { objective: { value: "OTHER_PROJECT_SECRET" } } });
  const otherNode = api.createNode({ projectId: OTHER.id, type: "note", title: "Secret note",
    context: { description: { value: "OTHER_PROJECT_SECRET_NODE" } } });
  close();   // release the writer; server opens read-only

  const cli = mcpClient({ ROS_DB_PATH: dbFile, ROS_PROJECT_ID: p.id, ROS_CHAT_ID: chat.id });
  try {
    const init = await cli.call("initialize", { protocolVersion: "2024-11-05" });
    ok("MCP server initializes", init.result?.serverInfo?.name === "researchos");

    const list = await cli.call("tools/list");
    const names = (list.result?.tools || []).map(t => t.name);
    ok("MCP exposes the research tools", names.includes("research_get_selected_context"),
       names.join(","));
    ok("tool count matches the declared allowlist", names.length === MCP_TOOL_NAMES.length,
       `${names.length} tools vs ${MCP_TOOL_NAMES.length} allowlisted`);

    const proj = await cli.tool("research_get_project_context");
    ok("project context retrievable",
       JSON.stringify(proj).includes("MCP_OBJECTIVE_MARKER"));
    ok("project context carries provenance",
       proj.fields.every(f => f.source.startsWith("project:")));

    const cc = await cli.tool("research_get_chat_context");
    ok("chat context retrievable", cc.description === "CHAT_DESC_MARKER");

    const sc = await cli.tool("research_get_selected_context");
    ok("selected context returns current descriptions",
       sc.context.some(c => c.description === "PAPER_DESC_MARKER") &&
       sc.context.some(c => c.description === "NOTEBOOK_DESC_MARKER"), JSON.stringify(sc).slice(0,200));
    ok("selected context is heterogeneous",
       new Set(sc.context.map(c => c.type)).size === 2);
    ok("every selected item carries a source",
       sc.context.every(c => c.source.startsWith("node:")));

    const conn = await cli.tool("research_get_connected_nodes", { nodeId: chat.id });
    ok("connected nodes retrievable with relation",
       conn.connected.some(c => c.relation?.rel === "references"));

    const search = await cli.tool("research_search_nodes", { query: "PAPER_DESC_MARKER" });
    ok("search works and is scoped", search.results.length >= 1);

    /* --- boundary enforcement --- */
    const leak = await cli.tool("research_get_node", { nodeId: otherNode.id });
    ok("cannot read a node from another project", !!leak.error,
       JSON.stringify(leak).slice(0, 120));
    const leak2 = await cli.tool("research_search_nodes", { query: "OTHER_PROJECT_SECRET_NODE" });
    ok("search cannot reach another project", leak2.results.length === 0);
    const leak3 = await cli.tool("research_get_connected_nodes", { nodeId: otherNode.id });
    ok("traversal cannot reach another project", !!leak3.error);
    // Scan only returned DATA. The search tool echoes the caller's query
    // string, so scanning whole responses matches our own input, not a leak.
    const returnedData = JSON.stringify({
      projectFields: proj.fields, chatDesc: cc.description, chatFields: cc.fields,
      selected: sc.context, connected: conn.connected,
      searchResults: search.results, leakResults: leak2.results
    });
    ok("no other-project data appears in any returned data",
       !returnedData.includes("OTHER_PROJECT_SECRET"),
       returnedData.slice(0, 200));
    ok("other-project reads return an error rather than data",
       !!leak.error && !leak.description && !!leak3.error);

    const bogus = await cli.tool("select * from node");
    ok("arbitrary SQL is not a tool", !!bogus.__error);
    ok("no write tools are exposed",
       !names.some(n => /create|update|delete|write|attach/i.test(n)), names.join(","));
  } finally { cli.close(); }
}

/* ===================== watcher ===================== */
console.log("\n-- workspace watcher → file nodes --");
{
  fresh("watch");
  const root = mkTmp("wroot");
  const p = api.createProject({ name: "W" });
  const dir = ws.ensureWorkspace({ project: p, root });
  api.updateProject({ id: p.id, workspacePath: dir });
  const chat = api.createNode({ projectId: p.id, type: "chat", title: "Pooling investigation",
                                claudeSessionId: "sess-abc" });

  const w = new WorkspaceWatcher({ api, projectId: p.id, workspace: dir, describeNode });
  w.setActiveChat({ id: chat.id, title: chat.title, sessionId: "sess-abc" });
  w.start();

  fs.writeFileSync(path.join(dir, "experiment.py"), "print('v1')\n");
  fs.writeFileSync(path.join(dir, "analysis.md"), "# notes\n");
  fs.writeFileSync(path.join(dir, "notebook.ipynb"), '{"cells":[]}');
  await sleep(1400);

  const py = api.findNodeByRelPath({ projectId: p.id, relPath: "experiment.py" });
  const md = api.findNodeByRelPath({ projectId: p.id, relPath: "analysis.md" });
  const nb = api.findNodeByRelPath({ projectId: p.id, relPath: "notebook.ipynb" });
  ok("python file becomes a node", !!py && py.type === "file");
  ok("markdown becomes a note node", !!md && md.type === "note");
  ok("notebook becomes an experiment node", !!nb && nb.type === "experiment");
  ok("file node records its path and hash",
     py?.body?.path === "experiment.py" && typeof py?.body?.sha256 === "string");
  ok("file node gets a conservative description",
     describeNode(py)?.includes("experiment.py") && describeNode(py)?.includes("not yet reviewed"),
     describeNode(py));
  ok("description does not invent semantic content",
     !/implements|trains|computes/i.test(describeNode(py) || ""));

  const created = api.listEdges(p.id).filter(e => e.rel === "created");
  ok("created files link to the originating chat", created.length === 3,
     `${created.length} created edges`);
  ok("edges point chat → file", created.every(e => e.sourceId === chat.id));

  const evs = api.timeline({ projectId: p.id, limit: 200 });
  const fc = evs.find(e => e.kind === "file_created");
  ok("file creation is recorded as an event", !!fc);
  ok("provenance names the chat and session",
     fc?.payload.chatId === chat.id && fc?.payload.claudeSessionId === "sess-abc");
  ok("provenance states its attribution basis",
     fc?.payload.attribution === "active_chat_session");

  /* modification must update, never duplicate */
  const beforeCount = api.listNodes(p.id).length;
  fs.writeFileSync(path.join(dir, "experiment.py"), "print('v2 changed')\n");
  await sleep(1400);
  const py2 = api.findNodeByRelPath({ projectId: p.id, relPath: "experiment.py" });
  ok("modifying a file does NOT create a duplicate node",
     api.listNodes(p.id).length === beforeCount, `${api.listNodes(p.id).length} vs ${beforeCount}`);
  ok("same node id is reused", py2.id === py.id);
  ok("hash is updated on modification", py2.body.sha256 !== py.body.sha256);
  ok("modification is recorded",
     api.timeline({ projectId: p.id, limit: 200 }).some(e => e.kind === "file_modified"));

  /* noise must be ignored */
  fs.mkdirSync(path.join(dir, "__pycache__"), { recursive: true });
  fs.writeFileSync(path.join(dir, "__pycache__", "x.pyc"), "junk");
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref");
  await sleep(1200);
  ok("build/vcs noise is ignored",
     !api.listNodes(p.id).some(n => (n.relPath || "").includes("pycache") ||
                                     (n.relPath || "").includes(".git")));

  /* unknown attribution must not be fabricated */
  w.setActiveChat(null);
  fs.writeFileSync(path.join(dir, "manual.txt"), "typed by hand");
  await sleep(1400);
  const man = api.findNodeByRelPath({ projectId: p.id, relPath: "manual.txt" });
  const manEv = api.timeline({ projectId: p.id, limit: 300 })
                   .find(e => e.kind === "file_created" && e.nodeId === man?.id);
  ok("file created with no active chat still becomes a node", !!man);
  ok("provenance is honest when origin is unknown",
     manEv?.payload.attribution === "workspace_only" && !manEv?.payload.chatId,
     JSON.stringify(manEv?.payload));

  w.stop();
  close();
}

/* ===================== environment sanitisation ===================== */
console.log("\n-- environment sanitisation --");
{
  const before = { ...process.env };
  process.env.CLAUDE_CODE_TEST_MARKER = "1";
  process.env.ANTHROPIC_BASE_URL = "http://should-be-scrubbed";
  process.env.CLAUDECODE = "1";
  process.env.SAFE_VAR_KEEP = "keep-me";
  const { env, removed } = cleanEnv();
  ok("CLAUDE_CODE_* is scrubbed", !("CLAUDE_CODE_TEST_MARKER" in env));
  ok("ANTHROPIC_BASE_URL is scrubbed", !("ANTHROPIC_BASE_URL" in env));
  ok("CLAUDECODE is scrubbed", !("CLAUDECODE" in env));
  ok("unrelated variables survive", env.SAFE_VAR_KEEP === "keep-me");
  ok("scrubbed names are reported", removed.includes("ANTHROPIC_BASE_URL"));
  ok("process env is not modified globally", process.env.ANTHROPIC_BASE_URL === "http://should-be-scrubbed");
  delete process.env.CLAUDE_CODE_TEST_MARKER;
  if (before.ANTHROPIC_BASE_URL === undefined) delete process.env.ANTHROPIC_BASE_URL;
  if (before.CLAUDECODE === undefined) delete process.env.CLAUDECODE;
  delete process.env.SAFE_VAR_KEEP;
}

/* ===================== claude wiring (no model call) ===================== */
console.log("\n-- claude code wiring --");
{
  const exe = locateClaude();
  ok("claude executable is discoverable", !!exe && fs.existsSync(exe), String(exe));

  const d = mkTmp("cfg");
  const cfgPath = writeMcpConfig({ dir: d, dbPath: "/x/r.db", projectId: "prj_1",
                                   chatId: "nd_1", workspace: d });
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  ok("mcp config names the researchos server", !!cfg.mcpServers.researchos);
  ok("mcp config binds project and chat by env",
     cfg.mcpServers.researchos.env.ROS_PROJECT_ID === "prj_1" &&
     cfg.mcpServers.researchos.env.ROS_CHAT_ID === "nd_1");
  ok("mcp server name is identifier-safe (mcp__<name>__<tool>)",
     MCP_TOOL_NAMES.every(n => n.startsWith("mcp__researchos__")));
  const sessionSrc = fs.readFileSync(path.join(__dirname, "../electron/claude/session.js"), "utf8");
  // Look for actual USE (a pushed CLI argument), not a comment mentioning it.
  const usesDangerous = /args\.push\([^)]*dangerously-skip-permissions/.test(sessionSrc) ||
                        /"--dangerously-skip-permissions"/.test(sessionSrc.replace(/\/\*[\s\S]*?\*\//g, ""));
  ok("dangerous permission bypass is never passed to claude", !usesDangerous);
  ok("permission mode is explicit and configurable",
     sessionSrc.includes('"--permission-mode"'));
}

/* ===================== filetype mapping ===================== */
console.log("\n-- file type mapping --");
{
  ok(".py maps to file", ft.nodeTypeForPath("a/b/model.py") === "file");
  ok(".ipynb maps to experiment", ft.nodeTypeForPath("exp.ipynb") === "experiment");
  ok(".md maps to note", ft.nodeTypeForPath("README.md") === "note");
  ok(".pdf maps to paper", ft.nodeTypeForPath("paper.pdf") === "paper");
  ok(".png maps to diagram", ft.nodeTypeForPath("fig.png") === "diagram");
  ok("unknown extension is still representable", ft.nodeTypeForPath("weird.qqq") === "file");
  ok("node_modules ignored", ft.shouldIgnore("node_modules/x/y.js"));
  ok("dotfiles ignored", ft.shouldIgnore(".env"));
  ok("normal source not ignored", !ft.shouldIgnore("src/model.py"));
}

/* ---------------------------------------------------------------------------
   Regressions for the two bugs that made the real ChatPanel unusable while
   every Node-based test passed. Both are environment differences between
   `node script.js` and Electron, which is exactly why the suite missed them.
--------------------------------------------------------------------------- */
{
  const { isMissingConversation } = require("../electron/claude/session.js");

  /* 1. MCP under Electron. process.execPath is electron.exe there, and
        `electron.exe server.js` opens a GUI instead of running the script, so
        the MCP server never speaks JSON-RPC and Claude gets no Research OS
        tools. ELECTRON_RUN_AS_NODE makes it behave as Node. */
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "p2b-mcpenv-")); tmps.push(d);
  const cfgFile = writeMcpConfig({ dir: d, dbPath: "/x/r.db", projectId: "prj_env",
                                   chatId: "nd_env", workspace: "/x/ws" });
  const server = JSON.parse(fs.readFileSync(cfgFile, "utf8")).mcpServers.researchos;
  ok("mcp server runs the Electron binary in node mode",
     server.env.ELECTRON_RUN_AS_NODE === "1", JSON.stringify(server.env));
  ok("mcp server still points at the real server script",
     /mcp[\\/]+server\.js$/.test(server.args[0]), server.args[0]);
  ok("mcp server stays scoped to one project", server.env.ROS_PROJECT_ID === "prj_env");
  ok("mcp server stays scoped to one chat", server.env.ROS_CHAT_ID === "nd_env");

  /* 2. Resuming a session id that Claude Code never committed to disk. It
        exits 1 with this exact message; recognising it is what lets the
        orchestrator restart the same id instead of leaving a dead chat. */
  ok("a missing conversation is recognised from stderr",
     isMissingConversation("No conversation found with session ID: 1234\n"));
  ok("recognition is case-insensitive",
     isMissingConversation("no conversation found with session id: abc"));
  ok("an unrelated failure is not treated as a missing conversation",
     !isMissingConversation("Error: ENOENT: no such file or directory"));
  ok("empty stderr is not treated as a missing conversation",
     !isMissingConversation("") && !isMissingConversation(null));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
for (const d of tmps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
process.exit(fail ? 1 : 0);
})();
