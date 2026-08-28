"use strict";
const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const path = require("node:path");
const { open, close, ensureDefaultProject, api, currentVersion } = require("./db");
const contextBuilder = require("./context");
const chatService = require("./chat");
const providers = require("./ai/provider");
const { makeProvider: makeAnthropic } = require("./ai/anthropic");
const { makeSecrets } = require("./secrets");
const { Orchestrator } = require("./claude/orchestrator");
const { locateClaude } = require("./claude/session");
const { describeNode } = require("./db");

let orchestrator = null;

let secrets = null;

const isDev = !app.isPackaged;
let win = null;

function dbPath(){
  // userData, not the install dir — survives app updates and works unpackaged.
  return path.join(app.getPath("userData"), "research.db");
}

function createWindow(){
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: "#0E1A1D",
    show: false,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,     // renderer never sees Node
      nodeIntegration: false,
      sandbox: false              // preload needs require(); the renderer stays sandboxed by contextIsolation
    }
  });

  win.once("ready-to-show", () => win.show());

  if (isDev) win.loadURL("http://localhost:5273");
  else win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

/* ---------------------------------------------------------------- IPC
   One handler per data-layer call. Errors are returned as values rather than
   thrown across the bridge, so a failed query surfaces in the UI instead of
   becoming an unhandled rejection in the renderer. */
function handle(channel, fn){
  ipcMain.handle(channel, async (_ev, arg) => {
    try { return { ok: true, data: await fn(arg) }; }
    catch (err){
      console.error(`[ipc:${channel}]`, err);
      return { ok: false, error: err.message || String(err) };
    }
  });
}

handle("projects:list",   ()      => api.listProjects());
handle("projects:create", (a)     => api.createProject(a));
handle("projects:update", (a)     => api.updateProject(a));

handle("nodes:list",      (a)     => api.listNodes(a.projectId));
handle("nodes:get",       (a)     => api.getNode(a.id));
handle("nodes:create",    (a)     => api.createNode(a));
handle("nodes:update",    (a)     => api.updateNode(a));
handle("nodes:delete",    (a)     => api.deleteNode(a.id));

handle("edges:list",      (a)     => api.listEdges(a.projectId));
handle("edges:create",    (a)     => api.createEdge(a));
handle("edges:delete",    (a)     => api.deleteEdge(a.id));
handle("edges:neighbours",(a)     => api.neighbours(a.nodeId));

handle("timeline:list",   (a)     => api.timeline(a));
handle("nodes:history",   (a)     => api.nodeHistory(a));
handle("projects:delete", (a)     => api.deleteProject(a.id));

handle("messages:list",   (a)     => api.listMessages(a));
handle("messages:append", (a)     => api.appendMessage(a));
handle("messages:count",  (a)     => api.messageCount(a.nodeId));
handle("messages:search", (a)     => api.searchMessages(a));

/* Context is built on demand and returned structured. The same call backs the
   transparency panel, so what the user inspects is literally what is sent. */
handle("context:build",   (a)     => contextBuilder.build(api, a));
handle("context:preview", (a)     => {
  const pkg = contextBuilder.build(api, a);
  return { package: pkg, prompt: contextBuilder.toPrompt(pkg) };
});

handle("chat:send",       (a)     => chatService.send({ api, ...a }));

/* --- Claude Code as the AI worker (Phase 2B) --------------------------
   These supersede the API-provider send path for chat nodes. */
handle("claude:open",     (a)     => orchestrator.open(a.chatId));
handle("claude:send",     (a)     => orchestrator.send(a.chatId, a.text));
handle("claude:close",    (a)     => orchestrator.close(a.chatId));
handle("claude:status",   (a)     => orchestrator.status(a.chatId));
handle("claude:available",()      => {
  const exe = locateClaude();
  return { available: !!exe, executable: exe };
});

/* Selected context: references to nodes, resolved to their CURRENT
   descriptions at build time. */
handle("context:select",   (a)    => api.selectContext(a));
handle("context:deselect", (a)    => api.deselectContext(a));
handle("context:selected", (a)    => api.selectedContext(a.chatId));

handle("workspace:get",    (a)    => ({ path: orchestrator.workspaceFor(a.projectId) }));
handle("workspace:reveal", (a)    => {
  const { shell } = require("electron");
  shell.openPath(orchestrator.workspaceFor(a.projectId));
  return true;
});
handle("files:list",       (a)    => api.listFileNodes(a.projectId));
handle("files:open",       (a)    => {
  const { shell } = require("electron");
  const node = api.getNode(a.nodeId);
  if (!node?.relPath) throw new Error("Not a file node.");
  const wsPath = orchestrator.workspaceFor(node.projectId);
  const abs = require("node:path").join(wsPath, node.relPath);
  // never open something that resolved outside the project workspace
  const { isInside } = require("./workspace");
  if (!isInside(wsPath, abs)) throw new Error("Refusing to open a path outside the workspace.");
  shell.openPath(abs);
  return true;
});
handle("chat:pin",        (a)     => api.pinToChat(a));
handle("chat:unpin",      (a)     => api.unpinFromChat(a));

/* Providers are listed, never their keys. `configured` is all the renderer
   learns about a secret. */
handle("ai:providers",    async () => {
  const list = providers.list();
  for (const p of list) p.status = await secrets.status(p.id);
  return list;
});
handle("ai:setKey",       (a)     => secrets.set(a.provider, a.apiKey));
handle("ai:keyStatus",    (a)     => secrets.status(a.provider));

handle("blobs:attach",    (a)     => api.attachBlob(a));
handle("blobs:detach",    (a)     => api.detachBlob(a));
handle("blobs:forNode",   (a)     => api.nodeBlobs(a.nodeId));
handle("blobs:orphans",   ()      => api.orphanBlobs());
handle("search:query",    (a)     => api.search(a));
handle("stats:get",       (a)     => api.stats(a.projectId));

handle("blobs:put",       (a)     => api.putBlob(a));
handle("blobs:get",       (a)     => api.getBlob(a.id));

handle("app:info",        ()      => ({
  dbPath: dbPath(), version: app.getVersion(), schemaVersion: currentVersion(),
  electron: process.versions.electron, node: process.versions.node
}));

/* Reveal where research data actually lives — §46 data ownership. */
handle("app:revealDb", async () => {
  const { shell } = require("electron");
  shell.showItemInFolder(dbPath());
  return true;
});

app.whenReady().then(() => {
  try {
    const db = open(dbPath());
    ensureDefaultProject();
    const { safeStorage } = require("electron");
    secrets = makeSecrets({ db, safeStorage });

    /* Claude Code orchestration. Streaming reaches the renderer through
       webContents.send; the orchestrator itself never imports Electron. */
    orchestrator = new Orchestrator({
      api, describeNode, dbPath: dbPath(),
      homeDir: app.getPath("home"),
      configDir: app.getPath("userData"),
      emit: (channel, payload) => {
        if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
      }
    });
    providers.register(makeAnthropic({ getApiKey: () => secrets.get("anthropic") }));
  } catch (err){
    dialog.showErrorBox("Database failed to open",
      `${err.message}\n\nPath: ${dbPath()}`);
    app.quit();
    return;
  }
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

// WAL checkpoint + handle release; without this Windows keeps a lock on the db
app.on("will-quit", async () => {
  try { await orchestrator?.shutdown(); } catch {}
  close();
});
