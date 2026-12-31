// ─── src/main/main.js ────────────────────────────────────────────────────────
// Electron main process: windows, tray, global hotkey, clipboard watcher, IPC.
//
// How the app behaves:
//   - it starts as a tray utility; the window may start hidden
//   - a global shortcut toggles the window (Win+Alt+V unless changed in
//     Settings, or taken; see hotkey.js for why it is not Ctrl+Shift+V)
//   - closing the window hides it, it never quits the app
//   - every IPC handler answers { success, data } / { success, error }
//
// The clipboard watcher (clipwatch.js) polls Windows' clipboard sequence
// number and reads the clipboard only when it changes, and skips copies that
// password managers mark as private. What else is not saved -- programs the
// user listed, keys and tokens -- is decided in privacy.js. Capture can be
// paused from the tray, and the last few minutes forgotten.
// It needs the asynchronous clipboard of Electron 44 and later.
//
// Errors go to a log file (log.js) -- the app runs with no console -- which
// the tray menu opens. The Settings window (renderer/settings.html) changes
// the shortcut, capture, start-up; the tray keeps quick toggles.
// ─────────────────────────────────────────────────────────────────────────────

const {
  app, BrowserWindow, Tray, Menu, globalShortcut, clipboard, ClipboardItem, nativeImage,
  ipcMain, shell, protocol, screen, dialog,
} = require("electron");
const path = require("path");
const fs = require("fs");

const { Vault } = require("./vault");
const { registerAssetScheme, handleAssetProtocol } = require("./assetProtocol");
// Stored type of a captured clip -- shares its rules with what the canvas shows.
const { classify } = require("./classifyText");
const { ClipboardWatcher, PRIVATE_COPY } = require("./clipwatch");
const { secretIn, programList, listedProgram, programLabel, NEVER_FROM_DEFAULT } = require("./privacy");
const { storeImage, ThumbnailBackfill } = require("./images");
const { Settings } = require("./settings");
const log = require("./log");
const hotkeys = require("./hotkey");
const { ipcHandlers, recoveryHandlers, registerIpc: registerHandlers } = require("./ipc");
const pkg = require("../../package.json");

const IS_DEV = process.argv.includes("--dev");
const FORGET_MINUTES = 10;

let win = null;
let tray = null;
let vault = null;           // opens the database, and holds its key (vault.js)
let db = null;              // null while the history is locked
let storageDir = null;
let watcher = null;
let thumbs = null;          // makes thumbnails for images stored before there were any
let settings = null;
let captureError = false; // copies cannot be read or saved right now (see log.js)
let lastSkipped = null;   // { at, why }: the newest copy left out on purpose
let settingsWin = null;
let recoveryWin = null;
let recoveryOffered = false; // its window was opened by itself, once per run
let hotkeyActive = null;     // the registered global shortcut, canonical form
let hotkeyNote = null;       // why the active shortcut is not the expected one
let hotkeySuspended = false; // unregistered while Settings records a new one
let activeWorkspaceId = null;

// A custom scheme must be registered as privileged BEFORE app ready. The
// handler lives in assetProtocol.js so test/verify-app.js tests this exact
// code rather than a copy of it.
registerAssetScheme(protocol);

// A tray utility has no one watching its console. Log what would otherwise
// vanish, and keep running: one bad clipboard read must not end capture.
process.on("uncaughtException", (err) => log.error("uncaught exception:", err));
process.on("unhandledRejection", (reason) => log.error("unhandled rejection:", reason));
app.on("render-process-gone", (_e, _wc, d) => log.error("window process gone:", d.reason, "exit code", d.exitCode));
app.on("child-process-gone", (_e, d) => log.error(d.type, "process gone:", d.reason, "exit code", d.exitCode));

// ── Startup ──────────────────────────────────────────────────────────────────
// A clipboard manager must not run twice: two watchers would both capture every
// copy and the history would double up.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showPanel());
  app.whenReady().then(start).catch((err) => {
    log.error("startup failed:", err);
    app.exit(1);
  });
}

function start() {
  const userData = app.getPath("userData");
  log.init(path.join(userData, "logs"));
  log.info(`ClipCanvas ${app.getVersion()} starting | Electron ${process.versions.electron} | ${process.platform}`);
  storageDir = path.join(userData, "storage");
  // No "hotkey" means the defaults (hotkey.js); one is saved only when chosen.
  settings = new Settings(path.join(userData, "settings.json"));

  // No File/Edit/View menu bar: the canvas and its top bar are the interface.
  // (Text fields keep Ctrl+C / Ctrl+V; Windows handles those without a menu.)
  Menu.setApplicationMenu(null);

  registerRecoveryIpc();
  vault = new Vault(path.join(userData, "clipcanvas.db"), storageDir, path.join(userData, "clipcanvas.key"));
  const opened = vault.open();
  // Locked: nothing can be shown or saved until the recovery key is given.
  if (opened) run(opened); else openRecovery();
}

/** Everything that needs the database. */
function run(database) {
  db = database;
  if (vault.isNewKey) settings.set("recoveryKeySaved", undefined);

  // Start with Windows by default, once; after that the tray checkbox
  // decides. Re-registered on every launch so the entry follows the app if
  // its folder moves. A dev run (npm run dev) leaves the entry alone either
  // way: with no setting yet it would apply "off" and delete the entry a
  // normal run had made.
  if (!IS_DEV) {
    if (settings.get("autoStart") === undefined) settings.set("autoStart", true);
    applyAutoStart(!!settings.get("autoStart"));
  }

  const ws = db.listWorkspaces();
  activeWorkspaceId = (ws.find((w) => w.is_default) || ws[0] || {}).id || null;

  handleAssetProtocol(protocol, storageDir);
  registerIpc();
  createWindow();

  chooseHotkey(settings.get("hotkey"));
  createTray();
  startClipboardWatcher();
  thumbs = new ThumbnailBackfill({
    db, storageDir, nativeImage,
    onError: (file, err) => log.warn("no thumbnail for", file + ":", err.message),
  });
  thumbs.start();
  // `npm run dev -- --settings` opens Settings straight away, for working on it.
  if (IS_DEV && process.argv.includes("--settings")) openSettings();
}

// Listening is what keeps the app running with no window open: without this,
// Electron quits.
app.on("window-all-closed", () => {});

app.on("will-quit", () => {
  log.info("quitting");
  globalShortcut.unregisterAll();
  if (watcher) watcher.stop();
  if (thumbs) thumbs.stop();
  if (db) db.close();
});

const WEB_PREFERENCES = {
  preload: path.join(__dirname, "preload.js"),
  contextIsolation: true,
  nodeIntegration: false,
  // The preload uses only contextBridge and ipcRenderer, both available in the
  // sandbox, so the windows get no Node at all.
  sandbox: true,
  spellcheck: false,
};

function createWindow() {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;

  win = new BrowserWindow({
    width: Math.min(1180, Math.round(sw * 0.8)),
    height: Math.min(780, Math.round(sh * 0.85)),
    minWidth: 760,
    minHeight: 520,
    show: false,
    frame: true,
    backgroundColor: "#0d0f12",
    title: "ClipCanvas",
    icon: appIcon(),
    webPreferences: WEB_PREFERENCES,
  });

  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  win.once("ready-to-show", () => { if (IS_DEV) showPanel(); });

  // Close hides. Only an explicit tray Quit actually exits.
  win.on("close", (e) => {
    if (!app.isQuitting) { e.preventDefault(); win.hide(); }
  });

  logRendererErrors(win.webContents, "window");
  if (IS_DEV) win.webContents.openDevTools({ mode: "detach" });
}

/** Renderer errors reach the log too. */
function logRendererErrors(webContents, label) {
  webContents.on("console-message", (e) => {
    if (e.level === "error") log.error(label + ":", e.message);
  });
}

/** The Settings window: one at a time, closed (not hidden) when dismissed. */
function openSettings() {
  if (settingsWin) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    return;
  }
  const { height: sh } = screen.getPrimaryDisplay().workAreaSize;
  settingsWin = new BrowserWindow({
    width: 580,
    height: Math.min(800, sh - 40),
    minWidth: 480,
    minHeight: 520,
    show: false,
    backgroundColor: "#0d0f12",
    title: "ClipCanvas Settings",
    icon: appIcon(),
    webPreferences: WEB_PREFERENCES,
  });
  settingsWin.loadFile(path.join(__dirname, "..", "renderer", "settings.html"));
  settingsWin.once("ready-to-show", () => settingsWin.show());
  // Closed mid-recording: the old shortcut must come back.
  settingsWin.on("closed", () => { settingsWin = null; resumeHotkey(); });
  logRendererErrors(settingsWin.webContents, "settings");
}

/**
 * The recovery key window: shows the key, converts an unencrypted history, or
 * asks for the key when the history is locked. Which one, recoveryState says.
 */
function openRecovery() {
  if (recoveryWin) {
    recoveryWin.show();
    recoveryWin.focus();
    return;
  }
  recoveryWin = new BrowserWindow({
    width: 560,
    height: 440,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    show: false,
    backgroundColor: "#0d0f12",
    title: "ClipCanvas",
    icon: appIcon(),
    webPreferences: { ...WEB_PREFERENCES, preload: path.join(__dirname, "preload-recovery.js") },
  });
  recoveryWin.loadFile(path.join(__dirname, "..", "renderer", "recovery.html"));
  recoveryWin.once("ready-to-show", () => recoveryWin.show());
  recoveryWin.on("closed", () => {
    recoveryWin = null;
    if (!db) app.quit(); // still locked: there is nothing to run
  });
  logRendererErrors(recoveryWin.webContents, "recovery");
}

function createTray() {
  tray = new Tray(appIcon());
  updateTray();
  tray.on("click", togglePanel);
}

function updateTray() {
  if (!tray) return;
  const paused = !!settings.get("capturePaused");
  tray.setToolTip(captureError ? "ClipCanvas — cannot save what you copy (see the log)"
    : paused ? "ClipCanvas — capture paused" : "ClipCanvas");
  tray.setContextMenu(Menu.buildFromTemplate([
    ...(captureError
      ? [{ label: "Capture is failing — open the log", click: () => shell.openPath(log.file) },
         { type: "separator" }]
      : []),
    // The shortcut is shown beside the item, not registered by the menu.
    { label: "Open ClipCanvas", click: showPanel,
      ...(hotkeyActive ? { accelerator: hotkeyActive, registerAccelerator: false } : {}) },
    { label: "Settings…", click: openSettings },
    { type: "separator" },
    { label: "Pause capture", type: "checkbox", checked: paused, click: (item) => setPaused(item.checked) },
    { label: `Forget the last ${FORGET_MINUTES} minutes…`, click: forgetRecent },
    { label: "Start with Windows", type: "checkbox", checked: !!settings.get("autoStart"),
      click: (item) => setAutoStart(item.checked) },
    { type: "separator" },
    { label: "Open storage folder", click: () => shell.openPath(storageDir) },
    { label: "Open log file", enabled: !!log.file, click: () => shell.openPath(log.file) },
    { type: "separator" },
    { label: "Quit", click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

function setPaused(paused) {
  settings.set("capturePaused", !!paused);
  if (watcher) watcher.setPaused(!!paused);
  updateTray();
  broadcast("capture:changed", captureState());
}

function setAutoStart(on) {
  settings.set("autoStart", !!on);
  applyAutoStart(!!on);
  updateTray();
  broadcast("settings:changed", settingsState());
}

// ── What is not saved ────────────────────────────────────────────────────────
function neverFrom() {
  return settings.get("neverFrom") || NEVER_FROM_DEFAULT;
}

function setNeverFrom(names) {
  settings.set("neverFrom", programList(names));
  broadcast("settings:changed", settingsState());
}

/** Let the user point at a program's .exe, and list it. */
async function chooseNeverFrom() {
  const r = await dialog.showOpenDialog(settingsWin, {
    title: "Never save copies from",
    defaultPath: process.env.ProgramFiles,
    filters: [{ name: "Programs", extensions: ["exe"] }],
    properties: ["openFile"],
  });
  if (!r.canceled) setNeverFrom([...neverFrom(), ...r.filePaths]);
}

function setSkipSecrets(on) {
  settings.set("skipSecrets", !!on);
  broadcast("settings:changed", settingsState());
}

/** A copy was left out on purpose: say so, or it would seem to have been lost. */
function skipped(why) {
  lastSkipped = { at: Date.now(), why };
  log.info("a copy was not saved:", why);
  broadcast("capture:changed", captureState());
}

/**
 * Delete what was copied in the last few minutes for good, after asking. The
 * time is counted from the click, not from the answer. It runs in the
 * watcher's queue, so a copy being saved at that moment is not missed.
 */
async function forgetRecent() {
  const since = Math.floor(Date.now() / 1000) - FORGET_MINUTES * 60;
  const { ids, kept } = db.copiedSince(since);
  const clips = (n) => `${n} ${n === 1 ? "clip" : "clips"}`;
  const keptText = kept ? `${clips(kept)} starred, pinned or named will be kept.` : "";
  const parent = BrowserWindow.getFocusedWindow();
  const ask = (o) => (parent ? dialog.showMessageBox(parent, o) : dialog.showMessageBox(o));

  if (!ids.length) {
    await ask({ type: "info", title: "ClipCanvas", buttons: ["OK"],
      message: `Nothing to forget from the last ${FORGET_MINUTES} minutes.`, detail: keptText });
    return;
  }
  const { response } = await ask({
    type: "warning", title: "ClipCanvas", buttons: ["Forget", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
    message: `Forget ${clips(ids.length)} copied in the last ${FORGET_MINUTES} minutes?`,
    detail: ["This deletes for good, not to Trash. It cannot be undone.", keptText].filter(Boolean).join("\n"),
  });
  if (response !== 0) return;

  const forget = async () => db.forgetSince(since);
  const forgotten = await (watcher ? watcher.serial(forget) : forget());
  if (watcher) watcher.clipsDeleted();
  log.info("forgotten:", clips(forgotten.length));
  broadcast("clips:forgotten", forgotten);
  broadcast("settings:changed", settingsState());
}

// ── Encryption ───────────────────────────────────────────────────────────────
function recoveryState() {
  return {
    mode: !db ? "unlock" : db.encrypted ? "show" : "encrypt",
    key: db ? vault.recoveryKey : null,
    saved: !!settings.get("recoveryKeySaved"),
  };
}

function recoveryKeySaved() {
  settings.set("recoveryKeySaved", true);
  broadcast("settings:changed", settingsState());
}

/** Marked private, so that neither ClipCanvas nor Windows' own history keeps it. */
async function copyRecoveryKey() {
  const text = new Blob([vault.recoveryKey], { type: "text/plain" });
  const write = () => clipboard.write([new ClipboardItem({ "text/plain": text, ...PRIVATE_COPY })]);
  if (watcher) await watcher.ownWrite(write); else await write();
}

async function saveRecoveryKey() {
  const r = await dialog.showSaveDialog(recoveryWin, {
    title: "Save the recovery key",
    defaultPath: "ClipCanvas recovery key.txt",
    filters: [{ name: "Text", extensions: ["txt"] }],
  });
  if (r.canceled) return false;
  await fs.promises.writeFile(r.filePath, [
    "ClipCanvas recovery key", "", vault.recoveryKey, "",
    "It opens your clipboard history if Windows can no longer do that by itself.",
    "Keep it private, and not only on the computer ClipCanvas runs on.", "",
  ].join("\r\n"));
  return true;
}

/** In the watcher's queue: a copy made meanwhile is saved to the new file. */
async function encryptHistory() {
  const encrypt = async () => vault.encrypt(db);
  await (watcher ? watcher.serial(encrypt) : encrypt());
  broadcast("settings:changed", settingsState());
}

function unlock(key) {
  const opened = vault.unlock(key);
  if (!opened) return false;
  log.info("the history was opened with the recovery key");
  run(opened);
  recoveryKeySaved(); // it was just typed in
  showPanel();
  recoveryWin.close();
  return true;
}

async function startNewHistory() {
  const { response } = await dialog.showMessageBox(recoveryWin, {
    type: "warning", title: "ClipCanvas", buttons: ["Start new", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
    message: "Start a new, empty history?",
    detail: "The locked one is not deleted. It stays in ClipCanvas's data folder, but only its recovery key can open it.",
  });
  if (response !== 0) return;
  run(vault.startNew());
  recoveryOffered = true;
  showPanel();
  recoveryWin.reload(); // now it shows the new key
}

/** With the first look at the canvas, not at sign-in: until the key is saved, once per run. */
function offerRecovery() {
  if (recoveryOffered || !vault.recoveryKey || (db.encrypted && settings.get("recoveryKeySaved"))) return;
  recoveryOffered = true;
  openRecovery();
}

function registerRecoveryIpc() {
  const table = recoveryHandlers({
    recoveryState, copyRecoveryKey, saveRecoveryKey, recoveryKeySaved,
    encrypt: encryptHistory, unlock, startNew: startNewHistory,
  });
  registerHandlers(ipcMain, table, (channel, err) => log.error(`IPC "${channel}":`, err));
}

// ── Global shortcut ──────────────────────────────────────────────────────────
/**
 * Make `acc` the global shortcut. The new one is registered before the old
 * one is let go, so a shortcut another app already owns leaves the old one
 * working. @returns hotkeys.check()'s result, or an error from registering.
 */
function applyHotkey(acc) {
  const c = hotkeys.check(acc);
  if (!c.ok) { resumeHotkey(); return c; }
  if (c.hotkey === hotkeyActive) { resumeHotkey(); return c; }

  let registered = false;
  try {
    registered = globalShortcut.register(c.hotkey, togglePanel);
  } catch (err) {
    log.error("global shortcut rejected:", c.hotkey, err.message);
  }
  if (!registered) {
    resumeHotkey();
    return { ok: false, error: `${hotkeys.display(c.hotkey)} is already used by another app. Pick another.` };
  }
  if (hotkeyActive && !hotkeySuspended) globalShortcut.unregister(hotkeyActive);
  hotkeySuspended = false;
  hotkeyActive = c.hotkey;
  log.info("global shortcut:", c.hotkey);
  return c;
}

/**
 * Register the saved shortcut, or the first default that is free, and keep
 * the note that explains a substitute (hotkey.choose).
 */
function chooseHotkey(saved) {
  const c = hotkeys.choose(saved || null, (acc) => applyHotkey(acc).ok);
  hotkeyNote = c.note;
  if (c.note) log.warn("global shortcut:", c.note);
}

/**
 * While Settings records a new shortcut, the current one is unregistered --
 * otherwise pressing it (to keep it, say) would toggle the window instead of
 * reaching the recorder.
 */
function suspendHotkey() {
  if (!hotkeyActive || hotkeySuspended) return;
  globalShortcut.unregister(hotkeyActive);
  hotkeySuspended = true;
}

function resumeHotkey() {
  if (!hotkeySuspended) return;
  hotkeySuspended = false;
  let ok = false;
  try { ok = globalShortcut.register(hotkeyActive, togglePanel); } catch (_) {}
  if (!ok) log.warn("could not re-register the global shortcut", hotkeyActive);
}

/** Everything the Settings window shows. */
function settingsState() {
  return {
    hotkey: hotkeyActive,                       // null: none could be registered
    hotkeySaved: settings.get("hotkey") || null, // null: using the defaults
    hotkeyDefault: hotkeys.DEFAULT_HOTKEY,
    hotkeyNote,
    autoStart: !!settings.get("autoStart"),
    dev: IS_DEV,
    capture: captureState(),
    skipSecrets: settings.get("skipSecrets") !== false,
    neverFrom: neverFrom(),
    recentPrograms: db.recentPrograms(),
    knowsPrograms: !!watcher && watcher.knowsPrograms,
    forgetMinutes: FORGET_MINUTES,
    encryption: { on: db.encrypted, possible: !!vault.recoveryKey, keySaved: !!settings.get("recoveryKeySaved") },
    storageDir,
    logFile: log.file,
    stats: db.getStorageStats(), // { clips, images, imageBytes, dbBytes }
    version: app.getVersion(),
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
  };
}

function captureState() {
  return { paused: !!settings.get("capturePaused"), error: captureError, skipped: lastSkipped };
}

/**
 * Register (or remove) the "run at login" entry. Measured quirks of
 * setLoginItemSettings on Windows: it strips backslashes from `args` and does
 * not quote `path`. So the app folder is passed with forward slashes, and
 * anything containing a space is quoted here.
 */
function applyAutoStart(enabled) {
  try {
    const quote = (s) => (/\s/.test(s) ? `"${s}"` : s);
    const args = app.isPackaged ? [] : [quote(app.getAppPath().replace(/\\/g, "/"))];
    app.setLoginItemSettings({ openAtLogin: enabled, path: quote(process.execPath), args, name: "ClipCanvas" });
  } catch (err) {
    log.error("could not update start-with-Windows:", err.message);
  }
}

/**
 * The app icon, built from logo.svg by `npm run icons`: for the tray, and for
 * the windows, which in `npm start` would otherwise show Electron's.
 */
function appIcon() {
  return nativeImage.createFromPath(path.join(__dirname, "..", "assets", "icon.ico"));
}

function showPanel() {
  if (!db) { openRecovery(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  offerRecovery();
}

function togglePanel() {
  if (win.isVisible() && win.isFocused()) win.hide();
  else showPanel();
}

// ── Clipboard watcher ────────────────────────────────────────────────────────
function startClipboardWatcher() {
  try {
    watcher = createWatcher();
  } catch (err) {
    // The app still opens -- history stays browsable -- but says capture is down.
    log.error("clipboard watcher cannot start:", err);
    captureError = true;
    updateTray();
    return;
  }
  watcher.setPaused(!!settings.get("capturePaused"));
  watcher.start();
}

function createWatcher() {
  return new ClipboardWatcher({
    clipboard,
    decodeImage: (bytes) => nativeImage.createFromBuffer(bytes),
    onText: captureText,
    onImage: captureImage,
    skips: (from) => !!listedProgram(neverFrom(), from),
    onSkipped: (from) => skipped(`${programLabel(listedProgram(neverFrom(), from))} is on your "never save from" list`),
    onHealth: (ok) => {
      captureError = !ok;
      if (ok) log.info("capture is working again");
      else log.error("capture is failing: copies cannot be read or saved");
      updateTray();
      broadcast("capture:changed", captureState());
    },
  });
}

function captureText(text, app) {
  const secret = settings.get("skipSecrets") !== false && secretIn(text);
  if (secret) { skipped(`it contains ${secret}`); return; }
  const clip = db.addTextCopy({ type: classify(text), content: text, source: app, workspace_id: activeWorkspaceId });
  if (clip) announceClip(clip);
}

/** The picture, its thumbnail and the clip row: images.js. */
async function captureImage(img, hash, png, app) {
  announceClip(await storeImage({ db, storageDir, img, hash, png, source: app, workspaceId: activeWorkspaceId }));
}

/**
 * Tell the windows a clip was added, or copied again. Only its id: the canvas
 * reloads the day it lands in, so the text itself -- possibly megabytes -- need
 * not be copied to every window on every copy. Never throws: the clip is saved
 * by now, and the watcher would take an error for a failed save and repeat it.
 */
function announceClip(clip) {
  try {
    broadcast("clip:added", { id: clip.id });
  } catch (err) {
    log.error("could not tell the windows about a new clip:", err);
  }
}

/** Send an event to every open window. */
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

// ── IPC ──────────────────────────────────────────────────────────────────────
// The channels, and what each one answers, are in ipc.js -- the same table
// test/verify-app.js registers. This is the real host behind them.
function registerIpc() {
  const table = ipcHandlers({
    db,
    workspaceId: () => activeWorkspaceId,
    setWorkspace: (id) => { activeWorkspaceId = id; },
    copyBack,
    clipsDeleted: () => { if (watcher) watcher.clipsDeleted(); },
    settingsState,
    setHotkey: (acc) => {
      const r = applyHotkey(acc);
      if (r.ok) {
        // Choosing the default is the same as not choosing: it stays unsaved,
        // so the fallbacks still apply if it is ever taken.
        settings.set("hotkey", r.hotkey === hotkeys.DEFAULT_HOTKEY ? undefined : r.hotkey);
        hotkeyNote = null;
        updateTray();
        broadcast("settings:changed", settingsState());
      }
      return { ...r, state: settingsState() };
    },
    resetHotkey: () => {
      settings.set("hotkey", undefined);
      chooseHotkey(null);
      updateTray();
      broadcast("settings:changed", settingsState());
      return { ok: !!hotkeyActive, hotkey: hotkeyActive, state: settingsState() };
    },
    suspendHotkey: (on) => (on ? suspendHotkey() : resumeHotkey()),
    setAutoStart,
    setSkipSecrets,
    setNeverFrom,
    chooseNeverFrom,
    forgetRecent,
    captureState,
    setPaused,
    openLog: () => { if (log.file) shell.openPath(log.file); },
    // Only the project's own page: the renderer never picks what gets opened.
    openHomepage: () => shell.openExternal(pkg.homepage),
    openSettings,
    openRecovery,
    openStorage: () => shell.openPath(storageDir),
    hideWindow: () => win.hide(),
  });
  registerHandlers(ipcMain, table, (channel, err) => log.error(`IPC "${channel}":`, err));
}

/**
 * Put a clip back on the clipboard. The write goes through the watcher
 * (ownWrite), so that it is not captured as a new clip -- copying back would
 * otherwise duplicate the clip every time.
 */
async function copyBack(id) {
  const clip = db.getClipById(id);
  if (!clip) throw new Error("clip not found");

  const write = async () => {
    if (clip.type === "image" && clip.asset_path) {
      let png;
      try {
        png = await fs.promises.readFile(path.join(storageDir, clip.asset_path));
      } catch (err) {
        throw new Error("image asset missing", { cause: err });
      }
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) })]);
    } else {
      await clipboard.writeText(clip.content || "");
    }
  };
  if (watcher) await watcher.ownWrite(write); else await write();
}
