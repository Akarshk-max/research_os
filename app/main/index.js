"use strict";
/* Electron entry point. Window, database, IPC, shutdown — nothing else.
 *
 * The renderer runs sandboxed with context isolation and no Node integration.
 * Everything it can do goes through the narrow bridge in ipc.js.
 */

const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const { open } = require("./db");
const { register } = require("./ipc");

/* An explicit flag, not `!app.isPackaged`: both `npm run dev` and `npm start`
   run unpackaged, and only the first has a Vite server to load from. */
const isDev = process.argv.includes("--dev");
let db = null;
let manager = null;
let sessionWatch = null;
let win = null;

/* userData, not the install directory: it survives updates and works
   unpackaged. A new filename, because this is a new data model and must not
   collide with the previous implementation's research.db.

   RESEARCH_OS_DB points the app at a different file. It exists so the Electron
   smoke test can drive the real app without touching real research data. */
function dbPath(){
  return process.env.RESEARCH_OS_DB
      || path.join(app.getPath("userData"), "researchos-p1.db");
}

function createWindow(){
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 800, minHeight: 520,
    backgroundColor: "#12171a",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload.js"),
      contextIsolation: true,   // the renderer never shares a context with Node
      nodeIntegration: false,
      sandbox: true             // the preload only needs ipcRenderer, so it can be sandboxed
    }
  });
  win.once("ready-to-show", () => win.show());
  if (isDev) win.loadURL("http://localhost:5273");
  else win.loadFile(path.join(__dirname, "..", "..", "dist", "index.html"));
  return win;
}

app.whenReady().then(() => {
  db = open(dbPath());
  createWindow();
  ({ manager, sessionWatch } = register({ db, window: win }));

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

/* Claude Code sessions are child processes. Letting them outlive the app would
   leave orphans holding the project directory, so quitting waits for them to
   stop. The conversations are already on disk; nothing is lost. */
let quitting = false;
app.on("before-quit", (e) => {
  if (quitting || !manager) return;
  e.preventDefault();
  quitting = true;
  try { sessionWatch?.stop(); } catch {}
  manager.shutdown()
    .catch((err) => console.error("[shutdown]", err))
    .finally(() => { try { db?.close(); } catch {} app.quit(); });
});
