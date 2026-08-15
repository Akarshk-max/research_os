"use strict";
/* The only bridge between the renderer and the data layer.

   The renderer gets a fixed set of named methods and nothing else — no
   `ipcRenderer`, no channel strings, no filesystem, no `require`. Adding a
   capability means adding it here deliberately, which is what keeps §46
   (data ownership) enforceable rather than aspirational. */

const { contextBridge, ipcRenderer } = require("electron");

const call = (channel) => (arg) =>
  ipcRenderer.invoke(channel, arg).then((res) => {
    if (!res?.ok) throw new Error(res?.error || "IPC call failed");
    return res.data;
  });

contextBridge.exposeInMainWorld("ros", {
  projects: {
    list:   call("projects:list"),
    create: call("projects:create"),
    update: call("projects:update"),
    remove: call("projects:delete")
  },
  nodes: {
    list:   call("nodes:list"),
    get:    call("nodes:get"),
    create: call("nodes:create"),
    update: call("nodes:update"),
    remove: call("nodes:delete"),
    history: call("nodes:history")
  },
  edges: {
    list:       call("edges:list"),
    create:     call("edges:create"),
    remove:     call("edges:delete"),
    neighbours: call("edges:neighbours")
  },
  timeline: call("timeline:list"),
  messages: {
    list:   call("messages:list"),
    append: call("messages:append"),
    count:  call("messages:count"),
    search: call("messages:search")
  },
  chat: {
    send:  call("chat:send"),
    pin:   call("chat:pin"),
    unpin: call("chat:unpin")
  },
  claude: {
    open:      call("claude:open"),
    send:      call("claude:send"),
    close:     call("claude:close"),
    status:    call("claude:status"),
    available: call("claude:available"),
    /* Streaming events are pushed from main. The renderer receives a
       narrow, typed payload — never raw protocol frames. */
    onEvent(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("claude:event", h);
      return () => ipcRenderer.removeListener("claude:event", h);
    },
    onWorkspaceFile(cb){
      const h = (_e, payload) => cb(payload);
      ipcRenderer.on("workspace:file", h);
      return () => ipcRenderer.removeListener("workspace:file", h);
    }
  },
  selectedContext: {
    list:     call("context:selected"),
    select:   call("context:select"),
    deselect: call("context:deselect")
  },
  workspace: {
    get:    call("workspace:get"),
    reveal: call("workspace:reveal")
  },
  files: {
    list: call("files:list"),
    open: call("files:open")
  },
  context: {
    build:   call("context:build"),
    preview: call("context:preview")
  },
  ai: {
    providers: call("ai:providers"),
    setKey:    call("ai:setKey"),
    keyStatus: call("ai:keyStatus")
  },
  search:   call("search:query"),
  stats:    call("stats:get"),
  blobs: {
    put:     call("blobs:put"),
    get:     call("blobs:get"),
    attach:  call("blobs:attach"),
    detach:  call("blobs:detach"),
    forNode: call("blobs:forNode"),
    orphans: call("blobs:orphans")
  },
  app: {
    info:      call("app:info"),
    revealDb:  call("app:revealDb")
  }
});
