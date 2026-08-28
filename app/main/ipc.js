"use strict";
/* The renderer's entire capability surface.
 *
 * The renderer gets no filesystem access, no child processes and no Node: it
 * can call these named operations and nothing else. Picking a directory is a
 * main-process dialog, spawning Claude Code is a main-process manager, and the
 * renderer only ever sees plain data.
 *
 * Errors are returned as values rather than thrown across the bridge, so a
 * failure shows up in the UI instead of becoming an unhandled rejection in a
 * context that cannot report it.
 */

const { ipcMain, dialog, shell } = require("electron");
const path = require("node:path");
const { locateClaude } = require("./claude/locate");
const { ClaudeCodeManager } = require("./claude/manager");
const { makeAuth } = require("./claude/auth");
const { makeConnection } = require("./claude/connection");
const { makeReader } = require("./claude/reader");
const { openInTerminal, desktopResumeUri } = require("./claude/openin");

function register({ db, window, launcher }){
  const found = launcher || locateClaude();

  /* The manager is only constructed if Claude Code is actually installed. The
     UI can still browse projects and chats without it; only the operations
     that need a session fail, and they say why. */
  const send = (channel, payload) => {
    if (!window || window.isDestroyed()) return;
    window.webContents.send(channel, payload);
  };

  /* The auth layer tells the connection when the CLI starts asking for a
     pasted code, so the panel can offer an input at that moment. */
  let connection = null;
  const auth = found ? makeAuth({
    launcher: found,
    emit: (channel, payload) => {
      if (channel === "auth:awaiting-code") connection?.noteAwaitingCode(payload);
      send(channel, payload);
    }
  }) : null;

  /* The connection is Research OS's own state, separate from whether Claude
     Code happens to hold credentials. It starts disconnected every time the
     app is installed, and is only restored for a user who connected before. */
  connection = found ? makeConnection({ db, auth, emit: send }) : null;

  const manager = found
    ? new ClaudeCodeManager({ db, launcher: found, emit: send, auth })
    : null;

  /* Claude's session log, read on demand. Research OS keeps no second copy of
     the conversation: the chat row holds only a session id and a cwd. */
  const reader = makeReader({});

  const needManager = () => {
    if (!manager) throw new Error(
      "Claude Code was not found. Install it and sign in, or set RESEARCH_OS_CLAUDE_PATH.");
    return manager;
  };

  const needAuth = () => {
    if (!auth) throw new Error(
      "Claude Code was not found. Install it, or set RESEARCH_OS_CLAUDE_PATH.");
    return auth;
  };

  const needConnection = () => {
    if (!connection) throw new Error(
      "Claude Code was not found. Install it, or set RESEARCH_OS_CLAUDE_PATH.");
    return connection;
  };

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_ev, arg) => {
      try { return { ok: true, data: await fn(arg || {}) }; }
      catch (err){
        console.error("[ipc:" + channel + "]", err);
        return { ok: false, error: err.message || String(err), code: err.code || null };
      }
    });
  };

  /* ------------------------------------------------------------- claude */
  handle("claude:locate", () => ({
    found: !!found,
    command: found?.command ?? null,
    source: found?.source ?? null
  }));

  /* --------------------------------------------------------------- auth
     Authentication answers "can this user use Claude Code?" and nothing else.
     Research OS never performs OAuth and never stores a credential; these
     channels drive Claude Code's own commands and read back the state. */
  handle("auth:status", () => needAuth().status());

  /* Starts the CLI's login and returns as soon as the browser flow has begun.
     Completion is decided by auth:wait re-checking status — never by this. */
  handle("auth:login", ({ email } = {}) => needAuth().login({ email }));

  handle("auth:wait", () => needAuth().waitForAuthentication());

  handle("auth:cancel", () => needAuth().cancelLogin());

  /* --------------------------------------------------------- connection
     "Is Research OS connected to Claude Code?" — a different question from
     "does Claude Code have credentials?", and the one the UI reports. */
  handle("connection:get",        () => needConnection().current());
  handle("connection:restore",    () => needConnection().restore());
  handle("connection:connect",    () => needConnection().connect());
  handle("connection:disconnect", ({ signOutClaudeCode } = {}) =>
    needConnection().disconnect({ signOutClaudeCode: !!signOutClaudeCode }));
  handle("connection:cancel",     () => needConnection().cancel());

  /* The code the user pastes from the browser. Written straight to Claude
     Code's stdin; never stored, never logged. */
  handle("connection:submit-code", ({ code }) => needConnection().submitCode(code));

  /* ----------------------------------------------------------- projects */
  handle("projects:list", () => db.listProjects());
  handle("projects:get",  ({ id }) => db.getProject(id));

  /* The only way a directory enters the app. The renderer never names a path
     it was not handed by the user through this dialog. */
  handle("projects:choose", async () => {
    const res = await dialog.showOpenDialog(window, {
      title: "Open a project folder",
      properties: ["openDirectory", "createDirectory"]
    });
    if (res.canceled || !res.filePaths.length) return null;
    return db.openProject({ path: res.filePaths[0], name: path.basename(res.filePaths[0]) });
  });

  handle("projects:open", ({ id }) => {
    const p = db.getProject(id);
    if (!p) throw new Error("No such project: " + id);
    return db.openProject({ path: p.path, name: p.name });   // refreshes opened_at
  });

  handle("projects:reveal", ({ id }) => {
    const p = db.getProject(id);
    if (!p) throw new Error("No such project: " + id);
    shell.openPath(p.path);
    return true;
  });

  /* -------------------------------------------------------------- chats */
  handle("chats:list",   ({ projectId }) => db.listChats(projectId));
  handle("chats:status", ({ chatId }) => manager ? manager.status(chatId)
                                                 : { exists: !!db.getChat(chatId), running: false });

  /* Creating a chat is a real operation: it returns only once a Claude Code
     session exists. A rejection means nothing was persisted.

     Authentication is checked BEFORE anything is spawned, so an unauthenticated
     user gets a clear answer instead of a session that cannot talk. */
  handle("chats:create", async ({ projectId, title, x, y }) => {
    const conn = needConnection();
    if (!conn.isConnected()){
      const err = new Error("Connect Claude Code before creating a chat.");
      err.code = "not_connected";
      throw err;
    }
    try {
      return await needManager().create({ projectId, title, x, y });
    } catch (err){
      /* An access refusal means the connection no longer works. Demote it
         rather than leaving the UI claiming Connected. */
      if (err.code === "access_denied" || err.code === "not_authenticated")
        conn.reportAccessFailure(err.message, err.code);
      throw err;
    }
  });

  handle("chats:open",  ({ chatId }) => needManager().open(chatId));
  handle("chats:close", ({ chatId }) => needManager().close(chatId));
  handle("chats:send",  ({ chatId, text }) => needManager().send(chatId, text));
  handle("chats:move",  ({ id, x, y }) => db.moveChat({ id, x, y }));
  handle("chats:rename",({ id, title }) => db.renameChat({ id, title }));

  /* Removes the Research OS node only. Claude Code keeps its conversation, so
     this is not a destructive action against the user's history. */
  /* --------------------------------------------------- session inspection
     All four read Claude's own session log through the main process. The
     renderer never touches the filesystem and never sees the config directory,
     credentials, or raw file contents it did not ask for. */
  const chatOr404 = (chatId) => {
    const chat = db.getChat(chatId);
    if (!chat) throw new Error("No such chat: " + chatId);
    return chat;
  };

  handle("chats:conversation", ({ chatId, leafUuid }) => {
    const chat = chatOr404(chatId);
    if (leafUuid)
      return reader.readBranch({ sessionId: chat.sessionId, cwd: chat.cwd, leafUuid });
    const view = reader.readSession({
      sessionId: chat.sessionId, cwd: chat.cwd, fallbackTitle: chat.title });
    /* Tool results can be megabytes of file content. The conversation view
       ships structure and text, never the payloads. */
    return { ...view, toolEvents: view.toolEvents.map(stripResult) };
  });

  handle("chats:title", ({ chatId }) => {
    const chat = chatOr404(chatId);
    return reader.readTitle({ sessionId: chat.sessionId, cwd: chat.cwd,
                              fallbackTitle: chat.title });
  });

  /* Historical activity from the session log, plus whatever the running
     process has done since. */
  handle("chats:activity", ({ chatId }) => {
    const chat = chatOr404(chatId);
    const view = reader.readSession({ sessionId: chat.sessionId, cwd: chat.cwd });
    const live = manager ? manager.activity(chatId) : [];
    const known = new Set(view.toolEvents.map(e => e.toolCallId));
    return {
      available: view.available !== false,
      events: view.toolEvents.map(stripResult),
      live: live.filter(e => !known.has(e.toolCallId)).map(stripResult)
    };
  });

  handle("chats:files", ({ chatId }) => {
    const chat = chatOr404(chatId);
    const view = reader.readSession({ sessionId: chat.sessionId, cwd: chat.cwd });
    return { available: view.available !== false, ...view.files };
  });

  /* Open in Claude Code: the SAME session, resumed. Two targets, and the
     desktop app is the default because it is the nicer place to land.

       desktop  — claude://resume?session=<uuid>, handed to the OS handler
       terminal — claude --resume, in a real console (interactive Claude Code
                  needs a TTY, so it cannot be piped into this window)

     A new session is never created by either. */
  handle("chats:openInClaudeCode", async ({ chatId, target = "desktop" }) => {
    const chat = chatOr404(chatId);

    if (target === "desktop"){
      const uri = desktopResumeUri(chat.sessionId);
      await shell.openExternal(uri);
      return { opened: true, how: "claude-desktop", uri,
               sessionId: chat.sessionId, command: uri };
    }

    if (!found) throw new Error("Claude Code was not found.");
    return openInTerminal({ claudePath: found.command, sessionId: chat.sessionId,
                            cwd: chat.cwd });
  });

  handle("chats:delete", async ({ id }) => {
    if (manager) await manager.close(id).catch(() => {});
    return db.deleteChat(id);
  });

  return { manager, connection, reader };
}

/* Structure and status without the payload: a Read result carries the whole
   file, and the renderer has no use for it. */
function stripResult(event){
  const { result, structured, ...rest } = event;
  return {
    ...rest,
    resultKind: result === undefined ? "none"
              : typeof result === "string" ? "text"
              : Array.isArray(result) ? "array" : typeof result,
    /* Only the small, structural fields survive. */
    resultSummary: structured ? {
      type: structured.type ?? null,
      filePath: structured.filePath ?? structured.file?.filePath ?? null,
      numLines: structured.numLines ?? structured.file?.numLines ?? null,
      numFiles: structured.numFiles ?? null,
      hasStdout: typeof structured.stdout === "string" && structured.stdout.length > 0,
      hasStderr: typeof structured.stderr === "string" && structured.stderr.length > 0
    } : null
  };
}

module.exports = { register, stripResult };
