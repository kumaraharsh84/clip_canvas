// ─── src/main/preload-quick.js ───────────────────────────────────────────────
// The bridge of the quick paste window: list clips, pick one, close. It has
// none of the functions of the other windows (preload.js).
//
// test/verify-ipc.js holds these channels to quickHandlers in ipc.js.
// ─────────────────────────────────────────────────────────────────────────────

const { contextBridge, ipcRenderer } = require("electron");

async function safeInvoke(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.success) throw new Error(res.error);
  return res.data;
}

contextBridge.exposeInMainWorld("api", {
  list: (query) => safeInvoke("quick:list", query),
  pick: (id) => safeInvoke("quick:pick", id),
  close: () => safeInvoke("quick:close"),
  /** Each time the window is opened. */
  onShown: (handler) => ipcRenderer.on("quick:shown", () => handler()),
});
