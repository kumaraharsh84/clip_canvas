// ─── test/stand-in.js ────────────────────────────────────────────────────────
// Stands in for main.js behind the app's own IPC table, for the checks that
// open its real windows.
// ─────────────────────────────────────────────────────────────────────────────

const { BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const os = require("os");
const hotkeys = require("../src/main/hotkey");
const { Shortcut } = require("../src/main/shortcut");
const { Workspaces } = require("../src/main/workspaces");
const { Updates } = require("../src/main/updates");
const { EventEmitter } = require("events");
const { programList } = require("../src/main/privacy");
const { ipcHandlers, registerIpc } = require("../src/main/ipc");

/**
 * The app's channels, answered from `db`, with stand-ins for everything that
 * would reach outside this process: no shortcut is taken, nothing is written
 * to the clipboard, and Empty trash only counts.
 *
 * @param {object}  o
 * @param {object}  o.db
 * @param {string}  o.storageDir
 * @param {number}  [o.saveTo]   the workspace copies go to, and the first one in view
 * @returns {object} `calls`, what was asked of it; `reading`, the text to find in a
 *   picture, or an Error; `asked` and `answer`, the last question and the button to
 *   press; `welcome`, whether this is the first launch; `updater`, electron-updater's
 *   stand-in, whose `newer` is the version it finds; `hold()`, to keep reading a picture
 *   or downloading a version going until the function it returns is called
 */
function standIn({ db, storageDir, saveTo }) {
  const updater = Object.assign(new EventEmitter(), {
    newer: null,
    checkForUpdates: async () => ({ isUpdateAvailable: !!updater.newer, updateInfo: { version: updater.newer } }),
    downloadUpdate: async () => {
      updater.emit("download-progress", { percent: 62.5 });
      await host.held;
    },
    quitAndInstall: () => { host.calls.push("restart"); },
  });
  const host = { calls: [], reading: "", asked: null, answer: 0, welcome: false, updater, held: null };
  host.hold = () => { let go; host.held = new Promise((r) => { go = r; }); return go; };
  const { calls } = host;
  const tell = (event, state) => { for (const w of BrowserWindow.getAllWindows()) w.webContents.send(event, state); };
  const view = Object.create(db);
  view.emptyTrash = (o) => db.getTrashSummary(o);
  const kept = { saveTo };
  const settings = { get: (k) => kept[k], set: (k, v) => { kept[k] = v; } };
  host.workspaces = new Workspaces({
    db, settings,
    ask: async (question) => { host.asked = question; return { response: host.answer }; },
    onChanged: (state) => tell("workspaces:changed", state),
  });
  const updates = new Updates({
    updater: () => updater, settings, quitting() {}, onChanged: (state) => tell("updates:changed", state),
  });

  // The Settings window. The shortcuts are the app's own (shortcut.js) but for
  // registering them: this harness must not take one from the desktop.
  const shortcut = (key, defaults, does) => new Shortcut({
    globalShortcut: { register: () => true, unregister() {} },
    settings, key, defaults, does, run() {},
  });
  const shortcuts = {
    open: shortcut("hotkey", hotkeys.DEFAULT_HOTKEYS, "opens ClipCanvas"),
    quick: shortcut("quickHotkey", hotkeys.QUICK_HOTKEYS, "opens quick paste"),
  };
  shortcuts.open.others = [shortcuts.quick];
  shortcuts.quick.others = [shortcuts.open];
  for (const s of Object.values(shortcuts)) s.start();
  let autoStart = true;
  let paused = false;
  let skipSecrets = true;
  let neverFrom = ["KeePass.exe"];
  const settingsState = () => ({
    shortcuts: { open: shortcuts.open.state(), quick: shortcuts.quick.state() }, autoStart, dev: false, welcome: host.welcome,
    capture: { paused, error: false, skipped: null },
    skipSecrets, neverFrom, recentPrograms: ["chrome.exe", "keepass.exe"], knowsPrograms: true, forgetMinutes: 10,
    encryption: { on: true, possible: true, keySaved: false },
    storageDir, logFile: path.join(os.tmpdir(), "clipcanvas.log"),
    stats: { clips: 1200, dbBytes: 5.2e6, imageBytes: 1.24e8, images: 90 },
    version: "0.0.0-verify", versions: process.versions,
  });

  const table = ipcHandlers({
    db: view,
    workspaces: host.workspaces,
    updates,
    copyBack() {},
    // Windows' recognition itself: verify-ocr.js.
    readImage: async (id) => {
      calls.push("read " + id);
      await host.held;
      if (host.reading instanceof Error) throw host.reading;
      return db.updateClip(id, { image_text: host.reading });
    },
    copyImageText: (id) => { calls.push("copy text " + id); },
    clipsDeleted() {},
    settingsState,
    setHotkey: (which, acc) => {
      calls.push(acc);
      return { ...shortcuts[which].set(acc), state: settingsState() };
    },
    resetHotkey: (which) => {
      calls.push("reset");
      return { ...shortcuts[which].reset(), state: settingsState() };
    },
    suspendHotkeys: (on) => { calls.push(on ? "suspend" : "resume"); },
    setAutoStart: (on) => { autoStart = !!on; },
    setSkipSecrets: (on) => { skipSecrets = on; },
    setNeverFrom: (names) => { neverFrom = programList(names); },
    chooseNeverFrom: () => { neverFrom = programList([...neverFrom, "C:\\Tools\\Vault.exe"]); },
    // Not db.forgetSince: beside a copied database are the real picture files.
    forgetRecent: () => { calls.push("forget"); },
    welcomed: () => { calls.push("welcomed"); },
    captureState: () => ({ paused, error: false, skipped: null }),
    setPaused: (p) => { paused = !!p; },
    openLog() {},
    openHomepage() {},
    openSettings() {},
    openRecovery: () => { calls.push("recovery"); },
    openStorage() {},
    hideWindow() {},
  });
  registerIpc(ipcMain, table, (channel, err) => console.error(`[verify] IPC "${channel}":`, err.message));
  return host;
}

module.exports = { standIn };
