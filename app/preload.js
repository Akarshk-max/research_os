"use strict";
/* The bridge. Every entry here is a named operation the main process
   implements; nothing hands the renderer a capability, only a request.
   `invoke` returns {ok,data} | {ok:false,error}, which unwrap() turns into a
   value or a thrown Error so the renderer can use plain try/catch. */

const { contextBridge, ipcRenderer } = require("electron");

async function unwrap(channel, arg){
  const res = await ipcRenderer.invoke(channel, arg);
  if (res && res.ok) return res.data;
  /* Rejected with a plain object rather than an Error on purpose: contextBridge
     serialises an Error down to message and stack, so a custom `code` set on it
     never reaches the renderer. The classification is the point — the UI has to
     be able to tell "not authenticated" from "access denied" from an ordinary
     failure — so it travels as data. `message` is still present, which is what
     every caller reads. */
  throw { name: "ClaudeCodeError",
          message: res?.error || "The request failed.",
          code: res?.code || null };
}

const call = (channel) => (arg) => unwrap(channel, arg);

contextBridge.exposeInMainWorld("ros", {
  claude: {
    locate: call("claude:locate")
  },
  auth: {
    status: call("auth:status"),
    /* Starts Claude Code's own browser login. Returns when the flow has
       started, not when it has succeeded. */
    login:  call("auth:login"),
    /* Resolves when `claude auth status` reports logged in, or the login ends. */
    wait:   call("auth:wait"),
    cancel: call("auth:cancel"),
    onEvent(cb){
      const h = (_e, payload) => cb(payload);
      for (const ch of ["auth:state", "auth:login-url", "auth:login-exit"])
        ipcRenderer.on(ch, h);
      return () => {
        for (const ch of ["auth:state", "auth:login-url", "auth:login-exit"])
          ipcRenderer.removeListener(ch, h);
      };
    }
  },
  /* Research OS's own connection to Claude Code. Credentials stay with Claude
     Code; this is the lifecycle only. */
  connection: {
    get:        call("connection:get"),
    restore:    call("connection:restore"),
    connect:    call("connection:connect"),
    disconnect: call("connection:disconnect"),
    cancel:     call("connection:cancel"),
    submitCode: call("connection:submit-code"),
    onChange(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("connection:state", h);
      return () => ipcRenderer.removeListener("connection:state", h);
    }
  },
  projects: {
    list:   call("projects:list"),
    get:    call("projects:get"),
    choose: call("projects:choose"),
    open:   call("projects:open"),
    reveal: call("projects:reveal")
  },
  chats: {
    list:   call("chats:list"),
    create: call("chats:create"),
    open:   call("chats:open"),
    close:  call("chats:close"),
    send:   call("chats:send"),
    move:   call("chats:move"),
    rename: call("chats:rename"),
    remove: call("chats:delete"),
    status: call("chats:status"),
    /* Claude's own session data, read in the main process. The renderer gets
       structured results only — never file contents, never a path into the
       Claude config directory. */
    conversation: call("chats:conversation"),
    titleOf:      call("chats:title"),
    activity:     call("chats:activity"),
    files:        call("chats:files"),
    openInClaudeCode: call("chats:openInClaudeCode"),
    /* Live tool activity while a turn runs. */
    onActivity(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("chat:activity", h);
      return () => ipcRenderer.removeListener("chat:activity", h);
    },
    /* The complete canonical session: identity, metadata, ordered timeline,
       tools, branches, files and live state, already reconciled. This is the
       renderer's only session model — it never reconstructs one itself. */
    session: call("chats:session"),
    /* "This session may have changed", with a revision and a cause and no
       content. The receiver answers by requesting a fresh snapshot, so every
       update path goes through one construction. */
    onSessionUpdated(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("session:updated", h);
      return () => ipcRenderer.removeListener("session:updated", h);
    },
    /* A session created outside Research OS that no chat node owns yet.
       Identity only; adoption is a separate feature. */
    onExternalSession(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("session:external", h);
      return () => ipcRenderer.removeListener("session:external", h);
    },
    /* Session state changes in the main process (a session exits, a turn
       starts) are pushed rather than polled. Returns an unsubscribe. */
    onStatus(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("chat:status", h);
      return () => ipcRenderer.removeListener("chat:status", h);
    }
  }
});
