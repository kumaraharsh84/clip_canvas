// ─── src/main/preload.js ─────────────────────────────────────────────────────
// The only bridge between the renderer and the main process.
//
// contextIsolation is ON and nodeIntegration is OFF, so the renderer has no
// require, no fs and no ipcRenderer -- it gets exactly the surface below and
// nothing else. That matters more than usual here: clips hold whatever was on
// the clipboard, which routinely includes tokens and passwords, and a renderer
// that cannot reach the filesystem cannot leak them by accident.
//
// Each channel is a function of its own rather than forwarded generically. A
// generic `invoke(channel, ...)` bridge would let any script in the renderer
// reach any handler the main process ever registers, including ones added later
// with no thought to whether the renderer should be able to call them.
//
// Every handler answers with { success, data } or { success, error }; safeInvoke
// unwraps that so callers get the payload and a throw, not an envelope to check.
// ─────────────────────────────────────────────────────────────────────────────

const { contextBridge, ipcRenderer } = require("electron");

const EVENTS = ["clip:added", "clips:forgotten", "capture:changed", "settings:changed", "workspaces:changed", "updates:changed"];

async function safeInvoke(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.success) throw new Error(res.error);
  return res.data;
}

const api = {
  /** Subscribe to a main-process event. */
  on(event, handler) {
    if (!EVENTS.includes(event)) throw new Error(`Blocked IPC event: ${event}`);
    ipcRenderer.on(event, (_e, payload) => handler(payload));
  },

  workspaces: {
    get: () => safeInvoke("workspaces:get"),
    view: (id) => safeInvoke("workspaces:view", id),
    saveTo: (id) => safeInvoke("workspaces:saveTo", id),
    create: (name) => safeInvoke("workspaces:create", name),
    update: (id, patch) => safeInvoke("workspaces:update", { id, patch }),
    remove: (id) => safeInvoke("workspaces:remove", id),
  },
  clips: {
    search: (opts) => safeInvoke("clips:search", opts),
    update: (id, patch) => safeInvoke("clips:update", { id, patch }),
    remove: (ids) => safeInvoke("clips:delete", ids),
    restore: (ids) => safeInvoke("clips:restore", ids),
    move: (ids, workspaceId) => safeInvoke("clips:move", { ids, workspaceId }),
    copyBack: (id) => safeInvoke("clips:copyBack", id),
    readImage: (id) => safeInvoke("clips:readImage", id),
    copyImageText: (id) => safeInvoke("clips:copyImageText", id),
    trashSummary: () => safeInvoke("clips:trashSummary"),
    emptyTrash: () => safeInvoke("clips:emptyTrash"),
    forgetRecent: () => safeInvoke("clips:forgetRecent"),
    dayCounts: (opts) => safeInvoke("clips:dayCounts", opts),
    forDays: (opts) => safeInvoke("clips:forDays", opts),
  },
  storage: {
    openFolder: () => safeInvoke("storage:openFolder"),
  },
  capture: {
    state: () => safeInvoke("capture:getState"),
    setPaused: (paused) => safeInvoke("capture:setPaused", paused),
  },
  settings: {
    get: () => safeInvoke("settings:get"),
    setHotkey: (which, accelerator) => safeInvoke("settings:setHotkey", { which, accelerator }),
    resetHotkey: (which) => safeInvoke("settings:resetHotkey", which),
    suspendHotkeys: (on) => safeInvoke("settings:suspendHotkeys", on),
    setAutoStart: (on) => safeInvoke("settings:setAutoStart", on),
    setSkipSecrets: (on) => safeInvoke("settings:setSkipSecrets", on),
    setNeverFrom: (names) => safeInvoke("settings:setNeverFrom", names),
    chooseNeverFrom: () => safeInvoke("settings:chooseNeverFrom"),
  },
  // What each leads to comes as an "updates:changed" event.
  updates: {
    get: () => safeInvoke("updates:get"),
    setOn: (on) => safeInvoke("updates:setOn", on),
    look: () => safeInvoke("updates:look"),
    install: () => safeInvoke("updates:install"),
  },
  app: {
    welcomed: () => safeInvoke("app:welcomed"),
    openLog: () => safeInvoke("app:openLog"),
    openHomepage: () => safeInvoke("app:openHomepage"),
  },
  window: {
    openSettings: () => safeInvoke("window:openSettings"),
    openRecovery: () => safeInvoke("window:openRecovery"),
    hide: () => safeInvoke("window:hide"),
  },
};

contextBridge.exposeInMainWorld("api", api);
