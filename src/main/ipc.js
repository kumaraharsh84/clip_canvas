// ─── src/main/ipc.js ─────────────────────────────────────────────────────────
// Every channel the windows may call, in one table.
//
// main.js and test/verify-app.js both register THIS table, so the app and its
// end-to-end check cannot disagree about which channels exist. What differs
// between them is the host: main.js passes the real tray, shortcut and
// clipboard; the test passes stand-ins, so it never takes a shortcut or
// writes to anyone's clipboard.
//
// preload.js cannot load this file (a sandboxed preload may only require
// "electron"), so it names the channels again. test/verify-ipc.js checks that
// the two agree, and that every event main.js sends is one the preload lets
// through.
//
// Pure: no Electron here. Everything Electron-shaped comes in through `host`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {object}   host
 * @param {object}   host.db               ClipDatabase
 * @param {object}   host.workspaces       Workspaces (workspaces.js)
 * @param {object}   host.updates          Updates (updates.js)
 * @param {function} host.copyBack         (id) => put that clip on the clipboard
 * @param {function} host.readImage        async (id) => read that image's text (ocr.js), store it,
 *                                         and answer the clip
 * @param {function} host.copyImageText    (id) => put that text on the clipboard
 * @param {function} host.clipsDeleted     () => void, after clips were moved to Trash
 * @param {function} host.settingsState    () => everything the Settings window shows
 * @param {function} host.setHotkey        (which, accelerator) => { ok, hotkey?, error?, warning?, state };
 *                                         `which` is "open" or "quick"
 * @param {function} host.resetHotkey      (which) => { ok, hotkey, state }
 * @param {function} host.suspendHotkeys   (on) => void
 * @param {function} host.setAutoStart     (on) => void
 * @param {function} host.setSkipSecrets   (on) => void
 * @param {function} host.setNeverFrom     (names) => void, the whole list of programs
 * @param {function} host.chooseNeverFrom  () => void, after a file dialog
 * @param {function} host.forgetRecent     () => void, after asking
 * @param {function} host.welcomed         () => void, the first-launch page is done with
 * @param {function} host.captureState     () => { paused, error, skipped }
 * @param {function} host.setPaused        (paused) => void
 * @param {function} host.openLog          () => void
 * @param {function} host.openHomepage     () => void
 * @param {function} host.openSettings     () => void
 * @param {function} host.openRecovery     () => void, the window of recoveryHandlers
 * @param {function} host.openStorage      () => void
 * @param {function} host.hideWindow       () => void
 * @returns {Object<string, function>} channel -> handler
 */
function ipcHandlers(host) {
  const { db, workspaces, updates } = host;
  const scoped = (opts) => ({ ...opts, workspaceId: workspaces.viewing });

  return {
    "workspaces:get": () => workspaces.state(),
    "workspaces:view": (id) => workspaces.view(id),
    "workspaces:saveTo": (id) => workspaces.saveTo(id),
    "workspaces:create": (name) => workspaces.create(name),
    "workspaces:update": ({ id, patch }) => workspaces.update(id, patch),
    "workspaces:remove": (id) => workspaces.remove(id),

    // clips, of the workspace in view
    "clips:search": ({ query, everywhere }) => db.searchClips(everywhere ? { query } : scoped({ query })),
    "clips:move": ({ ids, workspaceId }) => db.moveClips(ids, workspaceId),
    "clips:update": ({ id, patch }) => db.updateClip(id, patch),
    "clips:delete": (ids) => { db.deleteClips(ids); host.clipsDeleted(); },
    "clips:restore": (ids) => db.restoreClips(ids),
    "clips:copyBack": (id) => host.copyBack(id),
    "clips:readImage": (id) => host.readImage(id),
    "clips:copyImageText": (id) => host.copyImageText(id),
    "clips:trashSummary": () => db.getTrashSummary(scoped()),
    "clips:emptyTrash": () => db.emptyTrash(scoped()),
    "clips:forgetRecent": () => host.forgetRecent(),
    "clips:dayCounts": (opts) => db.getDayCounts(scoped(opts)),
    "clips:forDays": (opts) => db.getClipsForDays(scoped(opts)),

    "updates:get": () => updates.state(),
    "updates:setOn": (on) => updates.setOn(on),
    "updates:look": () => updates.look(),
    "updates:install": () => updates.install(),

    // app
    "storage:openFolder": () => host.openStorage(),
    "window:hide": () => host.hideWindow(),
    "capture:getState": () => host.captureState(),
    "capture:setPaused": (paused) => { host.setPaused(paused); return host.captureState(); },
    "settings:get": () => host.settingsState(),
    "settings:setHotkey": ({ which, accelerator }) => host.setHotkey(which, accelerator),
    "settings:resetHotkey": (which) => host.resetHotkey(which),
    "settings:suspendHotkeys": (on) => host.suspendHotkeys(on),
    "settings:setAutoStart": (on) => { host.setAutoStart(on); return host.settingsState(); },
    "settings:setSkipSecrets": (on) => { host.setSkipSecrets(on); return host.settingsState(); },
    "settings:setNeverFrom": (names) => { host.setNeverFrom(names); return host.settingsState(); },
    "settings:chooseNeverFrom": async () => { await host.chooseNeverFrom(); return host.settingsState(); },
    "app:welcomed": () => host.welcomed(),
    "app:openLog": () => host.openLog(),
    "app:openHomepage": () => host.openHomepage(),
    "window:openSettings": () => host.openSettings(),
    "window:openRecovery": () => host.openRecovery(),
  };
}

/**
 * The channels of the recovery key window. A table of their own: they answer
 * before there is a database, while the history is locked, and only that
 * window's preload (preload-recovery.js) can call them.
 *
 * @param {object}   host
 * @param {function} host.recoveryState   () => { mode: "unlock" | "encrypt" | "show", key, saved }
 * @param {function} host.copyRecoveryKey () => put the key on the clipboard
 * @param {function} host.saveRecoveryKey () => bool, after a file dialog
 * @param {function} host.recoveryKeySaved () => void, its owner says they have it
 * @param {function} host.encrypt         () => void, convert the history
 * @param {function} host.unlock          (key) => bool
 * @param {function} host.startNew        () => void, after asking
 */
function recoveryHandlers(host) {
  return {
    "recovery:state": () => host.recoveryState(),
    "recovery:copy": () => host.copyRecoveryKey(),
    "recovery:save": () => host.saveRecoveryKey(),
    "recovery:saved": () => host.recoveryKeySaved(),
    "recovery:encrypt": async () => { await host.encrypt(); return host.recoveryState(); },
    "recovery:unlock": (key) => host.unlock(key),
    "recovery:startNew": () => host.startNew(),
  };
}

/**
 * The channels of the quick paste window (preload-quick.js).
 * @param {function} host.quick  () => QuickPaste (quickpaste.js)
 */
function quickHandlers(host) {
  return {
    "quick:list": (query) => host.quick().list(query),
    "quick:pick": (id) => host.quick().pick(id),
    "quick:close": () => host.quick().close(),
  };
}

/**
 * Register a table of handlers. Every handler answers with the envelope
 * preload.safeInvoke unwraps, and a throw becomes { success: false } rather
 * than an unhandled rejection that leaves the window waiting forever.
 * @param {function} [onError] (channel, err) => void
 */
function registerIpc(ipcMain, table, onError = () => {}) {
  for (const [channel, fn] of Object.entries(table)) {
    ipcMain.handle(channel, async (_e, ...args) => {
      try {
        return { success: true, data: await fn(...args) };
      } catch (err) {
        onError(channel, err);
        return { success: false, error: err.message || String(err) };
      }
    });
  }
}

module.exports = { ipcHandlers, recoveryHandlers, quickHandlers, registerIpc };
