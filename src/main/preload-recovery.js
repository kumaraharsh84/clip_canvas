// ─── src/main/preload-recovery.js ────────────────────────────────────────────
// The bridge of the recovery key window, and of no other: the windows that show
// clips have no function that gives them the key (preload.js).
//
// test/verify-ipc.js holds these channels to recoveryHandlers in ipc.js.
// ─────────────────────────────────────────────────────────────────────────────

const { contextBridge, ipcRenderer } = require("electron");

async function safeInvoke(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.success) throw new Error(res.error);
  return res.data;
}

contextBridge.exposeInMainWorld("api", {
  state: () => safeInvoke("recovery:state"),
  copy: () => safeInvoke("recovery:copy"),
  save: () => safeInvoke("recovery:save"),
  saved: () => safeInvoke("recovery:saved"),
  encrypt: () => safeInvoke("recovery:encrypt"),
  unlock: (key) => safeInvoke("recovery:unlock", key),
  startNew: () => safeInvoke("recovery:startNew"),
});
