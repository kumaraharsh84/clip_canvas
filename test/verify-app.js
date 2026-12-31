// ─── test/verify-app.js ───────────────────────────────────────────────────
// End-to-end check of the app: db.js -> IPC -> preload.js -> index.html ->
// renderer.js -> the Time Canvas, driven headlessly: it opens on today, a
// whole year loads its days, a new copy moves nothing outside today, search
// reveals a clip in a day that was not loaded, and hours and clips render.
//
// The app's own IPC table (src/main/ipc.js) is registered over a stand-in
// host, so the tray, hotkey and clipboard watcher never start, and the REAL
// renderer is loaded and inspected. The clip-asset:// handler is the app's own
// (src/main/assetProtocol.js), not a copy, so image loading is really tested.
//
// Usage:
//   npx electron test/verify-app.js [--db=PATH] [--synthetic] [--shots=DIR] [--keep-open]
//
// It runs against a copy of your own database when there is one, and
// otherwise -- a fresh clone, CI, or --synthetic -- against a database of
// synthetic clips that test/seed-db.js builds in the temp folder.
//
// --shots=DIR writes today.png, overview.png, month.png, hour.png, clip.png,
// settings.png and recovery-*.png. The window renders
// OFFSCREEN: a hidden normal window stops producing compositor frames, and
// capturePage then returns a stale one -- the start-up view, no matter where
// the camera has flown.
//
// SAFETY: a real database is only ever COPIED. Nothing here writes to
// %APPDATA%/clipcanvas/clipcanvas.db.
// ─────────────────────────────────────────────────────────────────────────────

const { app, BrowserWindow, ipcMain, protocol, globalShortcut, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");

const { ClipDatabase } = require("../src/main/db");
const { registerAssetScheme, handleAssetProtocol } = require("../src/main/assetProtocol");
const hotkeys = require("../src/main/hotkey");
const { Shortcut } = require("../src/main/shortcut");
const { ipcHandlers, recoveryHandlers, registerIpc: registerHandlers } = require("../src/main/ipc");
const { newSecret, databaseKey, recoveryKey } = require("../src/main/dbkey");
const { liveCopy } = require("./live-copy");
const { seedDatabase } = require("./seed-db");
const { imageHash } = require("../src/main/clipwatch");
const { programList } = require("../src/main/privacy");
const { THUMB_WIDTH, thumbPathFor, storeImage, ThumbnailBackfill } = require("../src/main/images");

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.split("=").slice(1).join("=") : d;
};
const KEEP_OPEN = argv.includes("--keep-open");
const SHOTS = flag("shots", null);
// --no-osr renders in a normal hidden window (GPU canvas) to compare timings.
// Screenshots need OSR; see the note in the header.
const OSR = !KEEP_OPEN && !argv.includes("--no-osr");

app.name = "clipcanvas";
// Its own browser profile: the running app holds the real one, and this
// harness has no business in it. (The database is found through appData.)
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-verify-profile-"));
app.setPath("userData", PROFILE);
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

registerAssetScheme(protocol);

const LIVE_DB = path.join(app.getPath("appData"), "clipcanvas", "clipcanvas.db");
const LIVE_STORE = path.join(app.getPath("appData"), "clipcanvas", "storage");
const SRC_DB = flag("db", LIVE_DB);
const SYNTHETIC = argv.includes("--synthetic") || !fs.existsSync(SRC_DB);

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const info = (s) => console.log("       " + s);

const settingsCalls = [];
let reading = ""; // what readImage finds in a picture

/**
 * The app's channels, answered from `db`, with stand-ins for everything that
 * would reach outside this process: no shortcut is taken, nothing is written
 * to the clipboard, and Empty trash only counts.
 */
function registerIpc(db, workspaceId, storageDir) {
  const view = Object.create(db);
  view.listWorkspaces = () => {
    const all = db.listWorkspaces();
    return all.filter((w) => w.id === workspaceId).concat(all.filter((w) => w.id !== workspaceId));
  };
  view.emptyTrash = (o) => db.getTrashSummary(o);

  // The Settings window. The shortcuts are the app's own (shortcut.js) but for
  // registering them: this harness must not take one from the desktop.
  const chosen = {};
  const shortcut = (key, defaults, does) => new Shortcut({
    globalShortcut: { register: () => true, unregister() {} },
    settings: { get: (k) => chosen[k], set: (k, v) => { chosen[k] = v; } }, key, defaults, does, run() {},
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
    shortcuts: { open: shortcuts.open.state(), quick: shortcuts.quick.state() }, autoStart, dev: false,
    capture: { paused, error: false, skipped: null },
    skipSecrets, neverFrom, recentPrograms: ["chrome.exe", "keepass.exe"], knowsPrograms: true, forgetMinutes: 10,
    encryption: { on: true, possible: true, keySaved: false },
    storageDir, logFile: path.join(os.tmpdir(), "clipcanvas.log"),
    stats: { clips: 1200, dbBytes: 5.2e6, imageBytes: 1.24e8, images: 90 },
    version: "0.0.0-verify", versions: process.versions,
  });

  const table = ipcHandlers({
    db: view,
    workspaceId: () => workspaceId,
    setWorkspace() {},
    copyBack() {},
    // Windows' recognition itself: verify-ocr.js.
    readImage: async (id) => {
      settingsCalls.push("read " + id);
      await new Promise((r) => setTimeout(r, 250));
      if (reading instanceof Error) throw reading;
      return db.updateClip(id, { image_text: reading });
    },
    copyImageText: (id) => { settingsCalls.push("copy text " + id); },
    clipsDeleted() {},
    settingsState,
    setHotkey: (which, acc) => {
      settingsCalls.push(acc);
      return { ...shortcuts[which].set(acc), state: settingsState() };
    },
    resetHotkey: (which) => {
      settingsCalls.push("reset");
      return { ...shortcuts[which].reset(), state: settingsState() };
    },
    suspendHotkeys: (on) => { settingsCalls.push(on ? "suspend" : "resume"); },
    setAutoStart: (on) => { autoStart = !!on; },
    setSkipSecrets: (on) => { skipSecrets = on; },
    setNeverFrom: (names) => { neverFrom = programList(names); },
    chooseNeverFrom: () => { neverFrom = programList([...neverFrom, "C:\\Tools\\Vault.exe"]); },
    // Not db.forgetSince: beside a copied database are the real picture files.
    forgetRecent: () => { settingsCalls.push("forget"); },
    captureState: () => ({ paused, error: false, skipped: null }),
    setPaused: (p) => { paused = !!p; },
    openLog() {},
    openHomepage() {},
    openSettings() {},
    openRecovery: () => { settingsCalls.push("recovery"); },
    openStorage() {},
    hideWindow() {},
  });
  registerHandlers(ipcMain, table, (channel, err) => console.error(`[verify] IPC "${channel}":`, err.message));
}

// ── Probes (run inside the real renderer) ────────────────────────────────────
const WAIT_MOUNT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let w = 0; w < 25000; w += 100) {
    const tc = window.__tc;
    if (tc && tc.getTree().count > 0 && document.querySelector("canvas.time-canvas-2d")) break;
    await sleep(100);
  }
  const tc = window.__tc;
  if (!tc || !tc.getTree().count) return { error: "Time Canvas never got its counts" };
  await tc.whenIdle();
  await sleep(600);
  return { ok: true };
})()`;

// The app opens on today: today's cell fills the view.
const TODAY = `(() => {
  const tc = window.__tc, vp = tc.viewport, now = new Date();
  const d = tc.dayNode(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const v = vp.worldBounds();
  const cover = Math.min(d.w * vp.scale / vp.width, d.h * vp.scale / vp.height);
  const inView = d.x >= v.x0 - 1 && d.x + d.w <= v.x1 + 1 && d.y >= v.y0 - 1 && d.y + d.h <= v.y1 + 1;
  return { label: d.labelLong, count: d.count, loaded: d.loaded, cover, inView,
           marked: tc.renderer.todayKey === d.key };
})()`;

// Fit everything with clips: a year view, whose days load their clips.
const OVERVIEW = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  tc.fitAll(false);
  await tc.whenIdle();
  await sleep(1500); // let textures paint in over their per-frame budget
  tc.invalidate();
  await sleep(200);
  const canvas = document.querySelector("canvas.time-canvas-2d");
  const st = tc.stats();
  let painted = null, tainted = false;
  try {
    const ctx = canvas.getContext("2d");
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let non = 0, n = 0;
    for (let i = 0; i < d.length; i += 4 * 97) { n++; if (d[i] !== 11 || d[i+1] !== 15 || d[i+2] !== 20) non++; }
    painted = non / n;
  } catch (e) { tainted = true; }
  const root = tc.getTree();
  let daysWithClips = 0;
  for (const d of root.dayIndex.values()) if (d.count) daysWithClips++;
  return {
    canvas: [canvas.width, canvas.height],
    status: document.getElementById("status").textContent,
    hud: document.getElementById("hud").textContent,
    workspaces: Array.from(document.getElementById("workspace").options).map((o) => o.textContent),
    workspaceShown: !document.getElementById("workspace").parentElement.hidden,
    boardShown: !document.getElementById("board").parentElement.hidden,
    boards: document.getElementById("board").options.length - 1,
    legend: document.querySelectorAll("#legend .chip").length,
    timeline: !!document.querySelector("#timeline canvas.timeline-strip"),
    info: document.getElementById("info-title").textContent,
    domNodes: document.getElementsByTagName("*").length,
    logo: (document.querySelector("#topbar .brand img") || {}).naturalWidth || 0,
    emptyShown: !document.getElementById("empty").hidden,
    painted, tainted,
    total: root.count, daysWithClips, years: root.years,
    loaded: st.loaded, error: st.error,
    frame: st.frame,
    texturesMade: st.textures.made,
  };
})()`;

// Where every day cell and every loaded card is, by key.
const SNAPSHOT = `(() => {
  const tc = window.__tc, out = { days: {}, cards: {} };
  const r = (n) => [n.x, n.y, n.w, n.h].map((v) => Math.round(v * 1000) / 1000).join(",");
  for (const d of tc.getTree().dayIndex.values()) {
    out.days[d.dayId] = r(d);
    (function walk(n) { if (n.clip) { out.cards[n.key] = { r: r(n), day: d.dayId }; return; } n.children.forEach(walk); })(d);
  }
  return out;
})()`;

const WAIT_COUNT = (n) => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  for (let w = 0; w < 8000 && tc.getTree().count < ${n}; w += 100) await sleep(100);
  await tc.whenIdle();
  await sleep(300);
  return tc.getTree().count;
})()`;

const REVEAL = (clip) => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  const clip = ${JSON.stringify(clip)};
  const leaf = await tc.reveal(clip);
  await sleep(800);
  await tc.whenIdle();
  const d = leaf && leaf.parent && leaf.parent.parent;
  const v = tc.viewport.worldBounds();
  const onScreen = leaf && leaf.x < v.x1 && leaf.x + leaf.w > v.x0 && leaf.y < v.y1 && leaf.y + leaf.h > v.y0;
  const inDay = leaf && d && leaf.x >= d.x && leaf.y >= d.y && leaf.x + leaf.w <= d.x + d.w + 1e-6 && leaf.y + leaf.h <= d.y + d.h + 1e-6;
  return { found: !!leaf, selected: tc.renderer.selectedKey, onScreen: !!onScreen, inDay: !!inDay,
           details: !document.getElementById("details").hidden,
           day: d ? d.dayId : null, zoom: tc.viewport.scale };
})()`;

// Frame one month: the wall-calendar view.
const MONTH = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  let best = null;
  for (const y of tc.getTree().children) for (const m of y.children) if (!best || m.count > best.count) best = m;
  tc.viewport.fitTo({ x0: best.x, y0: best.y, x1: best.x + best.w, y1: best.y + best.h }, 12);
  tc.invalidate();
  await tc.whenIdle();
  await sleep(1200);
  return { label: best.labelLong, count: best.count, frame: tc.stats().frame };
})()`;

// Frame the busiest hour that has images in it, and wait for thumbnails.
const HOUR = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  let best = null, bs = -1;
  (function walk(n) {
    if (n.depth === 3) {
      const imgs = n.children.filter((c) => c.clip.type === "image").length;
      const kinds = new Set(n.children.map((c) => c.cat.id)).size;
      const score = (imgs ? 10 : 0) + kinds * 2 + Math.min(12, n.children.length);
      if (score > bs) { bs = score; best = n; }
      return;
    }
    n.children.forEach(walk);
  })(tc.getTree());
  tc.viewport.fitTo({ x0: best.x, y0: best.y, x1: best.x + best.w, y1: best.y + best.h }, 12);
  tc.invalidate();
  for (let w = 0; w < 6000; w += 200) {
    await sleep(200);
    const s = tc.images.stats();
    if (s.pending === 0 && s.queued === 0 && (s.entries > 0 || s.failed > 0)) break;
  }
  // Wait for a frame that has drawn them. Decoding finishing is not the same
  // as a frame having landed -- hidden windows throttle animation frames.
  for (let w = 0; w < 4000; w += 100) {
    const f = tc.stats().frame;
    if (f && f.thumbs > 0 && f.thumbPending === 0) break;
    tc.invalidate();
    await sleep(100);
  }
  const images = best.children.filter((c) => c.clip.type === "image").length;
  return { label: best.labelLong, clips: best.children.length, images,
           imageCache: tc.images.stats(), frame: tc.stats().frame };
})()`;

// Warm-frame cost at the current view: draw N times directly, count calls.
const PERF = `(() => {
  const tc = window.__tc;
  const r = tc.renderer, tree = tc.getTree(), vp = tc.viewport;
  const ctx = r.ctx;
  const counts = { fillText: 0, fillRect: 0, fill: 0, drawImage: 0, font: 0 };
  const orig = {};
  for (const k of ["fillText", "fillRect", "fill", "drawImage"]) {
    orig[k] = ctx[k];
    ctx[k] = function () { counts[k]++; return orig[k].apply(this, arguments); };
  }
  const times = [];
  for (let i = 0; i < 12; i++) {
    const t0 = performance.now();
    r.draw(tree, vp);
    // No pixel readback here: repeated getImageData makes Chromium log a
    // willReadFrequently advisory, which this harness would count as a console
    // error of its own making. Under OSR the canvas rasterises in software, so
    // these timings include raster; under --no-osr they are recording cost.
    times.push(performance.now() - t0);
  }
  for (const k in orig) ctx[k] = orig[k];
  times.sort((a, b) => a - b);
  const per = (k) => Math.round(counts[k] / 12);
  return {
    first: times[times.length - 1].toFixed(1), median: times[6].toFixed(1), best: times[0].toFixed(1),
    perFrame: { fillText: per("fillText"), fillRect: per("fillRect"), fill: per("fill"), drawImage: per("drawImage") },
    lines: r.stats.linesDrawn, cards: r.stats.cards,
  };
})()`;

// Frame one medium text clip so its body is real glyphs.
const CLIP = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tc = window.__tc;
  let target = null;
  (function walk(n) {
    if (target) return;
    if (n.clip) {
      const len = (n.clip.content || "").length;
      if (n.clip.type === "code" && len > 600 && len < 4000) target = n;
      return;
    }
    n.children.forEach(walk);
  })(tc.getTree());
  if (!target) return { error: "no medium code clip" };
  tc.viewport.fitTo({ x0: target.x, y0: target.y, x1: target.x + target.w, y1: target.y + target.h }, 16);
  tc.invalidate();
  await sleep(900);
  const d = tc.describe(target);
  return { category: d.category, when: d.when, chars: d.chars, lines: d.lines, frame: tc.stats().frame };
})()`;

// Drive the Settings window as a user would: read it, record a shortcut,
// try a reserved one, cancel one.
const SETTINGS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let w = 0; w < 5000 && !document.querySelector("#open-keys kbd"); w += 100) await sleep(100);
  const caps = () => [...document.querySelectorAll("#open-keys kbd")].map((k) => k.textContent).join(" + ");
  const msg = () => ({ text: document.getElementById("open-msg").textContent, cls: document.getElementById("open-msg").className });
  const press = (code, key, mods = {}) =>
    document.dispatchEvent(new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true, ...mods }));
  const out = {
    shown: caps(),
    version: document.getElementById("version").textContent,
    stats: document.getElementById("stats").textContent,
    autostart: document.getElementById("autostart").checked,
    capture: document.getElementById("capture").checked,
    logo: (document.querySelector(".about-logo") || {}).naturalWidth || 0,
  };

  document.getElementById("open-keys").click();
  await sleep(150);
  out.recording = document.getElementById("open-keys").classList.contains("recording");
  press("ControlLeft", "Control", { ctrlKey: true });
  press("AltLeft", "Alt", { ctrlKey: true, altKey: true });
  out.held = document.getElementById("open-keys").textContent;
  press("KeyK", "k", { ctrlKey: true, altKey: true });
  await sleep(300);
  out.saved = { caps: caps(), msg: msg(), reset: !document.getElementById("open-reset").hidden };

  document.getElementById("open-keys").click();
  await sleep(150);
  press("KeyC", "c", { ctrlKey: true });
  await sleep(300);
  out.reserved = { caps: caps(), msg: msg() };

  document.getElementById("open-keys").click();
  await sleep(150);
  press("Escape", "Escape");
  await sleep(250);
  out.cancelled = { caps: caps(), recording: document.getElementById("open-keys").classList.contains("recording") };

  document.getElementById("open-reset").click();
  await sleep(250);
  out.reset = { caps: caps(), resetShown: !document.getElementById("open-reset").hidden, msg: msg() };

  const chips = () => [...document.querySelectorAll("#never .chip")].map((c) => c.firstChild.textContent).join();
  const recent = document.getElementById("never-recent");
  const secrets = document.getElementById("skip-secrets");
  out.never = { first: chips(), offered: [...recent.options].map((o) => o.value).join(), secrets: secrets.checked };
  recent.value = "chrome.exe";
  recent.dispatchEvent(new Event("change"));
  await sleep(150);
  out.never.added = chips();
  document.getElementById("never-choose").click();
  await sleep(150);
  out.never.chosen = chips();
  document.querySelector("#never .remove").click();
  await sleep(150);
  out.never.removed = chips();
  secrets.click();
  await sleep(150);
  out.never.secretsOff = !secrets.checked;
  const quick = () => [...document.querySelectorAll("#quick-keys kbd")].map((k) => k.textContent).join(" + ");
  out.quick = { shown: quick() };
  document.getElementById("quick-keys").click();
  await sleep(100);
  press("KeyV", "v", { altKey: true, metaKey: true });
  await sleep(150);
  out.quick.refused = document.getElementById("quick-msg").textContent;
  out.quick.kept = quick();
  document.getElementById("quick-keys").click();
  await sleep(100);
  press("KeyJ", "j", { ctrlKey: true, altKey: true });
  await sleep(150);
  out.quick.saved = quick() + " / " + document.getElementById("quick-msg").textContent + " / " + caps();
  document.getElementById("quick-reset").click();
  await sleep(150);
  out.quick.reset = quick();
  secrets.click();
  document.getElementById("encryption").click();
  document.getElementById("forget").click();
  await sleep(150);
  out.encryption = ["encryption-name", "encryption-hint", "encryption"].map((id) => document.getElementById(id).textContent).join(" / ");
  out.forget = document.getElementById("forget-name").textContent;
  return out;
})()`;

app.whenReady().then(async () => {
  let db, dbPath, storageDir, tmpDir = null;
  if (SYNTHETIC) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-verify-"));
    dbPath = path.join(tmpDir, "clipcanvas.db");
    storageDir = path.join(tmpDir, "storage");
    db = new ClipDatabase(dbPath, storageDir, databaseKey(newSecret()));
    const seeded = seedDatabase(db, storageDir, { nativeImage });
    // The seed stores pictures only, as a database from before thumbnails
    // would have them; this is the app's own catching-up, run to the end.
    const backfill = new ThumbnailBackfill({ db, storageDir, nativeImage });
    while (backfill.step());
    console.log(`[verify] synthetic database: ${seeded.clips} clips, ${seeded.images} of them images, ` +
                `${backfill.made} thumbnails made`);
  } else {
    dbPath = path.join(os.tmpdir(), "clipcanvas-verify-" + Date.now() + ".db");
    const key = liveCopy(dbPath, SRC_DB);
    storageDir = LIVE_STORE;
    console.log(`[verify] copied ${key ? "encrypted " : ""}database ->`, path.basename(dbPath));
    db = new ClipDatabase(dbPath, storageDir, key);
  }
  // The app's handler, with a note of what the window asked it for.
  const requested = [];
  handleAssetProtocol({
    handle: (scheme, fn) => protocol.handle(scheme, (request) => { requested.push(request.url); return fn(request); }),
  }, storageDir);

  const all = db.listWorkspaces();
  const target = all.find((w) => w.clip_count > 0) || all[0];
  console.log(`[verify] workspace "${target.name}" with ${target.clip_count} clips\n`);
  registerIpc(db, target.id, storageDir);

  const win = new BrowserWindow({
    width: 1400, height: 860, show: KEEP_OPEN,
    webPreferences: {
      preload: path.join(__dirname, "..", "src", "main", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,   // as in main.js
      offscreen: OSR,
      backgroundThrottling: false,
    },
  });

  const errors = [];
  win.webContents.on("console-message", (e) => {
    if (e.level === "warning" || e.level === "error") errors.push(e.message);
  });
  win.webContents.on("preload-error", (_e, p, err) => errors.push("preload: " + err.message));

  await win.loadFile(path.join(__dirname, "..", "src", "renderer", "index.html"));
  const run = (js) => win.webContents.executeJavaScript(js, true);
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await new Promise((r) => setTimeout(r, 250));
    const img = await win.webContents.capturePage();
    const file = path.join(SHOTS, name + ".png");
    fs.writeFileSync(file, img.toPNG());
    info("wrote " + file);
  };

  try {
    const m = await run(WAIT_MOUNT);
    if (m.error) throw new Error(m.error);

    // ── 1. Opens on today ─────────────────────────────────────────────────
    const td = await run(TODAY);
    console.log("-- opens on today: " + td.label + " --");
    ok("today's cell fills the view", td.inView && td.cover > 0.6, `covers ${(td.cover * 100).toFixed(0)}% of the view`);
    ok("today is marked", td.marked);
    if (td.count) ok("today's clips are loaded", td.loaded, `${td.count} clips`);
    await shot("today");

    // ── 2. The whole archive: a year of calendar, days loaded ─────────────
    const o = await run(OVERVIEW);
    console.log("\n-- overview: " + o.years.join(", ") + " --");
    ok("clips counted from the database", /\d+ clips/.test(o.status), o.status.trim());
    ok("empty state not shown", !o.emptyShown);
    ok("no loading errors", !o.error, o.error || "");
    ok("canvas painted", o.tainted || o.painted > 0.2,
       o.tainted ? "(canvas tainted -- see image check)" : (100 * o.painted).toFixed(1) + "% of pixels");
    ok("days on screen load their clips", o.loaded.days > 0,
       `${o.loaded.days} of ${o.daysWithClips} days with clips loaded · ${o.loaded.clips} of ${o.total} clips`);
    ok("every loaded card's full text fits", o.loaded.failed === 0 && o.loaded.worstOverflow <= 1.0001,
       `worst ${o.loaded.worstOverflow.toFixed(3)}, ${o.loaded.failed} failed`);
    ok("smallest text is reachable by zooming", 12 * o.loaded.minFontScale * o.loaded.maxZoom >= 6.99,
       `text ${(o.loaded.minFontScale * 100).toFixed(1)}% -> max zoom ${o.loaded.maxZoom.toFixed(1)}x`);
    ok("cards are drawn", o.frame.cards > 0, `${o.frame.cards} cards, ${o.texturesMade} textures painted`);
    ok("legend lists categories", o.legend > 0, `${o.legend} categories`);
    ok("timeline strip mounted", o.timeline);
    ok("info panel populated", !!o.info.trim(), JSON.stringify(o.info.trim()));
    ok("workspaces populated", o.workspaces.length > 0, o.workspaces.join(" | "));
    ok("the workspace and board controls show only when there is a choice",
       o.workspaceShown === (o.workspaces.length > 1) && o.boardShown === (o.boards > 0),
       `${o.workspaces.length} workspaces, ${o.boards} boards`);
    ok("the readout says where the zoom is, without draw timings", /[0-9]+%/.test(o.hud) && !/draw|textures/.test(o.hud), o.hud);
    ok("DOM stays small (canvas, not DOM nodes)", o.domNodes < 260, o.domNodes + " nodes");
    ok("the logo shows in the top bar", o.logo > 0, o.logo + " px");
    info(o.hud);
    await shot("overview");

    // ── 3. A new copy moves nothing outside today ─────────────────────────
    const before = await run(SNAPSHOT);
    const now = new Date();
    const todayId = now.getFullYear() + "-" + (now.getMonth() + 1) + "-" + now.getDate();
    const added = db.addClip({
      type: "text", content: "verify-app: a new copy, " + now.toISOString(), workspace_id: target.id,
    });
    win.webContents.send("clip:added", { id: added.id });
    const count = await run(WAIT_COUNT(o.total + 1));
    const after = await run(SNAPSHOT);
    let daysMoved = 0, cardsMoved = 0, cardsKept = 0;
    for (const id in before.days) if (after.days[id] !== before.days[id]) daysMoved++;
    for (const k in before.cards) {
      const b = before.cards[k];
      if (b.day === todayId) continue;
      cardsKept++;
      if (!after.cards[k] || after.cards[k].r !== b.r) cardsMoved++;
    }
    console.log("\n-- a new copy --");
    ok("the new clip is counted", count === o.total + 1, `${o.total} -> ${count}`);
    ok("no day cell moved", daysMoved === 0, `${daysMoved} of ${Object.keys(before.days).length} moved`);
    ok("no card outside today moved", cardsMoved === 0, `${cardsMoved} of ${cardsKept} moved`);
    const nv = await run(REVEAL(added));
    ok("the new clip is on today's cell", nv.found && nv.day === todayId && nv.inDay, JSON.stringify(nv));
    await run(`window.__tc.select(null)`);

    // ── 3b. The Delete key, pressed as a real key ─────────────────────────
    console.log("\n-- the Delete key --");
    {
      const trashed = () => !!db.getClipById(added.id).deleted_at;
      const press = async (keyCode) => {
        win.webContents.sendInputEvent({ type: "keyDown", keyCode });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode });
        await new Promise((r) => setTimeout(r, 400));
      };
      const isOpen = () => run(`!document.getElementById("details").hidden`);
      win.webContents.focus();

      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Z", modifiers: ["control"] });
      await new Promise((r) => setTimeout(r, 300));
      const bar = await run(`document.getElementById("bar").textContent`);
      ok("before any delete, Ctrl+Z says there is nothing to undo", bar === "Nothing to undo", bar);

      await run(REVEAL(added));
      await run(`(() => { const t = document.getElementById("d-title"); t.focus(); t.value = "a title"; t.setSelectionRange(0, 0); })()`);
      await press("Delete");
      const title = await run(`document.getElementById("d-title").value`);
      ok("while typing a title it edits the title, not the history", !trashed() && title === " title", JSON.stringify(title));
      await run(`(() => { const t = document.getElementById("d-title"); t.value = ""; t.blur(); })()`);

      await run(`getSelection().selectAllChildren(document.getElementById("d-bodywrap"))`);
      await press("Delete");
      ok("with the clip's text selected it moves the clip to Trash", trashed() && !(await isOpen()));

      const others = db.getStorageStats().clips;
      await press("Delete");
      ok("with nothing selected it does nothing", db.getStorageStats().clips === others);

      db.restoreClips([added.id]);
      win.webContents.send("clip:added", { id: added.id });
      await run(WAIT_COUNT(o.total + 1));
      await run(`(() => {
        const s = document.getElementById("search");
        s.focus();
        s.value = ${JSON.stringify(added.content)};
        s.dispatchEvent(new Event("input"));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      await press("Return");
      await run(`window.__tc.whenIdle()`);
      const hit = await run(`window.__tc.renderer.selectedKey`);
      await press("Delete");
      ok("it works on a clip opened from search with Enter", hit === "c" + added.id && trashed(), String(hit));
      await run(`(() => { const s = document.getElementById("search"); s.value = ""; })()`);

      // A title typed, then another clip selected before the save has answered:
      // the title belongs to the first.
      db.restoreClips([added.id]);
      win.webContents.send("clip:added", { id: added.id });
      await run(WAIT_COUNT(o.total + 1));
      await run(REVEAL(added));
      const kept = await run(`(async () => {
        const tc = window.__tc, t = document.getElementById("d-title");
        let other = null;
        (function walk(n) { if (n.clip) { if (n.key !== "c${added.id}") other = n; } else n.children.forEach(walk); })(tc.getTree());
        const id = other.clip.id;
        t.value = "typed for the first";
        t.dispatchEvent(new Event("change"));
        tc.select(other);
        await new Promise((r) => setTimeout(r, 600));
        return other.clip.id === id && t.value !== "typed for the first";
      })()`);
      ok("a title goes to its own clip when another is selected meanwhile",
         kept && db.getClipById(added.id).title === "typed for the first");
      await run(`window.__tc.select(null)`);
      db.deleteClips([added.id]);
      win.webContents.send("clip:added", { id: added.id });
      await run(WAIT_COUNT(o.total));
    }

    // ── 3c. The same text copied again that day ───────────────────────────
    console.log("\n-- the same text copied again --");
    {
      const text = "verify-app: copied three times, " + now.toISOString();
      const clip = { type: "text", content: text, workspace_id: target.id };
      const one = db.addTextCopy(clip);
      // As if the first copies were made earlier: the app ignores a repeat
      // within 3 seconds, and this need not wait for it.
      const earlier = (id, secs) => db.db.prepare("UPDATE clips SET created_at = created_at - ? WHERE id = ?").run(secs, id);
      earlier(one.id, 20);
      win.webContents.send("clip:added", { id: one.id });
      await new Promise((r) => setTimeout(r, 900));
      const total = await run(`window.__tc.getTree().count`);
      await run(REVEAL(db.getClipById(one.id)));
      const shownBefore = await run(`document.getElementById("d-copies").hidden`);

      db.addTextCopy(clip);
      earlier(one.id, 10);
      db.addTextCopy(clip);
      win.webContents.send("clip:added", { id: one.id });
      await new Promise((r) => setTimeout(r, 1500));
      const seen = await run(`(async () => {
        await window.__tc.whenIdle();
        const leaves = [];
        (function walk(n) { if (n.clip) leaves.push(n); else n.children.forEach(walk); })(window.__tc.getTree());
        const same = leaves.filter((n) => n.clip.content === ${JSON.stringify(text)});
        const c = document.getElementById("d-copies");
        return { cards: same.length, label: same[0] && same[0].copiesLabel, total: window.__tc.getTree().count,
                 selected: window.__tc.renderer.selectedKey, hidden: c.hidden, text: c.textContent };
      })()`);
      ok("it stays one card, marked with how many times", seen.cards === 1 && seen.label === "×3" && seen.total === total,
         JSON.stringify({ cards: seen.cards, label: seen.label }));
      ok("the open details follow it and list every time",
         shownBefore && !seen.hidden && seen.selected === "c" + one.id && /^Copied 3 times: .+ · .+ · .+/.test(seen.text), seen.text);
      await run(`(async () => {
        const n = [];
        (function walk(k) { if (k.clip) n.push(k); else k.children.forEach(walk); })(window.__tc.getTree());
        window.__tc.flyTo(n.find((k) => k.key === "c${one.id}"));
        await new Promise((r) => setTimeout(r, 900));
      })()`);
      await shot("copied-again");
      db.deleteClips([one.id]);
      win.webContents.send("clip:added", { id: one.id });
      await run(`window.__tc.select(null)`);
    }

    // ── 3d. Many clips at once, with a real mouse and real keys ────────────
    console.log("\n-- many clips at once --");
    {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const ids = [];
      for (let i = 0; i < 7; i++) {
        ids.push(db.addClip({ type: "text", content: `verify-app: one of many, ${i} ${now.toISOString()}`, workspace_id: target.id }).id);
      }
      db.updateClip(ids[2], { is_starred: 1 });
      db.updateClip(ids[4], { title: "the office wifi" });
      const [a, b, starred, c, named] = ids;
      const plain = ids.filter((id) => id !== starred && id !== named);
      const total = db.getDayCounts({ workspaceId: target.id }).reduce((s, r) => s + r.n, 0);
      win.webContents.send("clip:added", { id: a });
      await run(WAIT_COUNT(total));
      const trashed = (list) => list.filter((id) => db.getClipById(id).deleted_at).length;
      const seen = () => run(`({
        marks: [...window.__tc.renderer.marked.keys()], open: window.__tc.renderer.selectedKey,
        details: !document.getElementById("details").hidden,
        bar: document.getElementById("bar").hidden ? "" : document.getElementById("bar").textContent,
        text: String(getSelection()),
      })`);
      /** Frame this hour, and say where in the window each new card's middle is, and the hour's corners. */
      const at = () => run(`(async () => {
        const tc = window.__tc, vp = tc.viewport, found = {};
        await tc.whenIdle();
        const day = tc.dayNode(${now.getFullYear()}, ${now.getMonth() + 1}, ${now.getDate()});
        const has = (h) => h.children.some((n) => n.clip.id === ${a});
        const hour = day.children.find(has);
        vp.fitTo({ x0: hour.x, y0: hour.y, x1: hour.x + hour.w, y1: hour.y + hour.h }, 90);
        tc.invalidate();
        await new Promise((r) => setTimeout(r, 300));
        const box = document.querySelector("canvas.time-canvas-2d").getBoundingClientRect();
        const px = (x, y) => ({ x: Math.round(box.left + (x - vp.x) * vp.scale), y: Math.round(box.top + (y - vp.y) * vp.scale) });
        for (const n of hour.children) found[n.clip.id] = px(n.x + n.w / 2, n.y + n.h / 2);
        return { cards: found, from: px(hour.x, hour.y), to: px(hour.x + hour.w, hour.y + hour.h),
                 plain: hour.children.filter((n) => !window.ClipCanvasTimeCanvas.isImportant(n.clip)).map((n) => n.clip.id),
                 scale: vp.scale, x: vp.x };
      })()`);
      const mouse = (type, p, modifiers = []) =>
        win.webContents.sendInputEvent({ type, x: p.x, y: p.y, button: "left", clickCount: 1, modifiers });
      const click = async (p, modifiers) => { mouse("mouseDown", p, modifiers); mouse("mouseUp", p, modifiers); await wait(400); };
      const drag = async (from, to, modifiers = []) => {
        const held = [...modifiers, "leftButtonDown"];
        mouse("mouseMove", from, modifiers);
        mouse("mouseDown", from, modifiers);
        for (let i = 1; i <= 6; i++) {
          mouse("mouseMove", { x: Math.round(from.x + (to.x - from.x) * i / 6), y: Math.round(from.y + (to.y - from.y) * i / 6) }, held);
          await wait(30);
          if (i === 5) await shot("select-box");
        }
        mouse("mouseUp", to, modifiers);
        await wait(300);
      };
      const press = async (keyCode, modifiers = []) => {
        win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        await wait(700);
      };
      const same = (x, y) => [...x].sort().join() === [...y].sort().join();
      win.webContents.focus();

      let p = await at();
      await click(p.cards[a]);
      const one = await seen();
      await click(p.cards[b], ["control"]);
      const two = await seen();
      ok("Ctrl+click adds to the clip that was open, and closes its details",
         one.open === "c" + a && one.details && same(two.marks, [a, b]) && !two.details && /^2 clips selected/.test(two.bar), two.bar);
      await click(p.cards[a], ["control"]);
      ok("and takes one out again", same((await seen()).marks, [b]));
      await press("Escape");
      const none = await seen();
      ok("Esc lets go of them", none.marks.length === 0 && none.bar === "", JSON.stringify(none));

      // From below the hour up to its top left: drawn backwards, it is still a box.
      await drag({ x: p.to.x + 12, y: p.to.y + 12 }, { x: p.from.x - 12, y: p.from.y - 12 }, ["shift"]);
      const boxed = await seen();
      ok("Shift+drag selects every clip in the box, but not a starred or named one",
         same(boxed.marks, p.plain) && plain.every((id) => boxed.marks.includes(id)) && /starred, pinned or named left out/.test(boxed.bar), boxed.bar);
      ok("the canvas stays where it was, and no text on the page is selected",
         (await run("window.__tc.viewport.x")) === p.x && boxed.text === "", JSON.stringify(boxed.text));
      await shot("selected-many");
      const before = trashed(p.plain);
      await press("Delete");
      const gone = await seen();
      ok("Delete moves them all to Trash, and offers them back",
         before === 0 && trashed(p.plain) === p.plain.length && trashed([starred, named]) === 0 &&
         gone.marks.length === 0 && /moved to Trash/.test(gone.bar) && /Undo/.test(gone.bar), gone.bar);
      await shot("deleted-many");
      await press("Z", ["control"]);
      ok("Ctrl+Z brings them all back", trashed(p.plain) === 0 && /restored/.test((await seen()).bar), (await seen()).bar);
      await run(WAIT_COUNT(total));

      p = await at();
      await click(p.cards[a]); await press("Delete");
      await run("window.__tc.whenIdle()");
      await run(`(async () => { const tc = window.__tc; await tc.reveal(${JSON.stringify({ id: c, year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() })}); })()`);
      await wait(700);
      await press("Delete");
      const both = trashed([a, c]);
      await press("Z", ["control"]);
      const last = [trashed([a]), trashed([c])].join();
      await press("Z", ["control"]);
      ok("two deletes are undone one at a time, the last one first", both === 2 && last === "1,0" && trashed([a, c]) === 0, `${both}, then ${last}`);
      await run(WAIT_COUNT(total));

      p = await at();
      await press("A", ["control"]);
      const all = await seen();
      ok("Ctrl+A selects what is on screen, starred and named ones aside",
         plain.every((id) => all.marks.includes(id)) && !all.marks.includes(starred) && !all.marks.includes(named) && all.text === "", all.bar);
      await click(p.cards[starred], ["control"]);
      ok("Ctrl+click still selects a starred one", (await seen()).marks.includes(starred));
      await press("Escape");
      await run(`(() => { const s = document.getElementById("search"); s.focus(); s.value = "words"; })()`);
      await press("A", ["control"]);
      const typed = await run(`(() => { const s = document.getElementById("search"); return s.selectionEnd - s.selectionStart; })()`);
      ok("in the search box Ctrl+A is about its text", typed === 5 && (await seen()).marks.length === 0);
      await run(`(() => { const s = document.getElementById("search"); s.value = ""; s.blur(); })()`);

      await drag({ x: p.from.x + 40, y: p.to.y - 40 }, { x: p.from.x + 160, y: p.to.y - 100 });
      ok("a plain drag still moves the canvas, and selects nothing",
         (await run("window.__tc.viewport.x")) < p.x && (await seen()).marks.length === 0);

      // A clip that matters is not deleted without asking.
      // A button acts on the character Enter types, not on the key going down.
      const enter = async () => { win.webContents.sendInputEvent({ type: "char", keyCode: "\r" }); await press("Return"); };
      const asked = () => run(`(() => { const d = document.getElementById("ask"); return d.open ? d.innerText.replace(/\\s+/g, " ") : ""; })()`);
      p = await at();
      await click(p.cards[named]);
      await press("Delete");
      let q = await asked();
      ok("Delete on a named clip asks first, and says its name",
         /^Are you sure you want to delete this clip\? You named it “the office wifi”\./.test(q) && trashed([named]) === 0, q);
      await shot("ask-named");
      const still = await run("window.__tc.viewport.x");
      await press("Delete"); await press("Right"); await press("A", ["control"]);
      ok("while it asks, other keys do nothing", (await asked()) === q && trashed([named]) === 0 &&
         (await run("window.__tc.viewport.x")) === still && (await seen()).open === "c" + named && (await seen()).text === "");
      await press("Escape");
      ok("Esc keeps the clip, and leaves it open", !(await asked()) && trashed([named]) === 0 && (await seen()).details);
      await press("Delete"); await enter();
      ok("Enter keeps it too", !(await asked()) && trashed([named]) === 0 && (await seen()).details);
      await run(`document.getElementById("d-delete").click()`);
      await wait(200);
      ok("the Delete button asks as well", (await asked()) === q);
      await press("Tab"); await enter();
      ok("Delete in the question deletes it", !(await asked()) && trashed([named]) === 1 && !(await seen()).details);
      await press("Z", ["control"]);
      ok("and Ctrl+Z brings it back, name and all", trashed([named]) === 0 && db.getClipById(named).title === "the office wifi");
      await run(WAIT_COUNT(total));

      db.updateClip(starred, { is_pinned: 1 });
      win.webContents.send("clip:added", { id: a });
      await wait(600);
      p = await at();
      await click(p.cards[starred]);
      await press("Delete");
      q = await asked();
      ok("it says that a clip is starred and pinned", /You starred it and pinned it\./.test(q), q);
      await press("Escape"); await press("Escape");
      await click(p.cards[a], ["control"]);
      await click(p.cards[named], ["control"]);
      await click(p.cards[starred], ["control"]);
      await press("Delete");
      q = await asked();
      ok("among several, it says how many matter", /delete these 3 clips\? You starred, pinned or named 2 of them\./.test(q) && trashed([a, named, starred]) === 0, q);
      await shot("ask-several");
      await press("Escape");
      ok("and keeping them keeps the selection", same((await seen()).marks, [a, named, starred]));
      await press("Escape");

      // A name counts only once it is saved.
      const typeName = async (id, name) => {
        await click(p.cards[id]);
        await run(`document.getElementById("d-title").focus()`);
        for (const keyCode of name) win.webContents.sendInputEvent({ type: "char", keyCode });
        await wait(200);
      };
      await typeName(a, "bank");
      await press("Escape");
      ok("a name typed and left with Esc is saved", db.getClipById(a).title === "bank", String(db.getClipById(a).title));
      await typeName(b, "train");
      await click(p.cards[a]); // to the left of the details, which cover the later cards
      const left = await seen();
      ok("and one left by clicking another clip", left.open === "c" + a && db.getClipById(b).title === "train" && db.getClipById(a).title === "bank", String(db.getClipById(b).title));
      await press("Escape");

      // In Trash, the same selection is restored.
      const show = (filter) => run(`(async () => { const s = document.getElementById("filter"); s.value = "${filter}"; s.dispatchEvent(new Event("change")); s.blur();
        await new Promise((r) => setTimeout(r, 400)); await window.__tc.whenIdle(); })()`);
      db.deleteClips([a, b]);
      await show("trash");
      p = await at();
      await click(p.cards[a], ["control"]);
      await click(p.cards[b], ["control"]);
      const inTrash = await seen();
      await press("Delete");
      ok("in Trash the bar offers Restore, and Delete does nothing", /Restore/.test(inTrash.bar) && !/Delete/.test(inTrash.bar) && same((await seen()).marks, [a, b]), inTrash.bar);
      await run(`document.querySelector("#bar button").click()`);
      await wait(500);
      ok("Restore brings them back together", trashed([a, b]) === 0);
      await show("active");

      db.deleteClips(ids);
      win.webContents.send("clip:added", { id: a });
      await run(WAIT_COUNT(total - ids.length));
      await run(`window.__tc.select(null)`);
    }

    // ── 3e. The text in an image ──────────────────────────────────────────
    console.log("\n-- the text in an image --");
    {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const image = db.db.prepare(`SELECT * FROM clips WHERE type = 'image' AND asset_path IS NOT NULL AND workspace_id = ?
        AND deleted_at IS NULL AND is_archived = 0 AND image_text IS NULL ORDER BY created_at DESC LIMIT 1`).get(target.id);
      const see = () => run(`(() => {
        const $ = (id) => document.getElementById(id), shown = (id) => $(id).offsetParent !== null;
        return { button: shown("d-read") && $("d-read").textContent, busy: $("d-read").disabled, box: shown("d-words"), text: $("d-words").value,
                 bar: $("bar").hidden ? "" : $("bar").textContent, open: !$("details").hidden };
      })()`);
      const stored = () => db.getClipById(image.id).image_text;
      await run(REVEAL(image));
      ok("an image offers to read its text", (await see()).button === "Get text" && !(await see()).box);
      reading = new Error("Windows could not read this picture.");
      await run(`document.getElementById("d-read").click()`);
      await wait(100);
      const busy = await see();
      await wait(500);
      const failed = await see();
      ok("it shows that it is at work", busy.busy && busy.button === "Reading…", JSON.stringify(busy));
      ok("when that fails it says why, and can be tried again", /could not read/.test(failed.bar) && failed.button === "Get text" && !failed.busy, failed.bar);
      reading = "";
      await run(`document.getElementById("d-read").click()`);
      await wait(600);
      ok("a picture without text is said to have none", /no text/.test((await see()).bar) && !(await see()).box);
      reading = "gate B12\n    boarding 18:40";
      await run(`document.getElementById("d-read").click()`);
      await wait(600);
      const read = await see();
      ok("the text appears under the picture, as it was laid out, and is kept", read.box && read.text === reading && !read.button && !read.bar && stored() === reading, JSON.stringify(read.text));
      await shot("image-text");
      await run(`document.getElementById("d-copy-text").click()`);
      await wait(200);
      ok("Copy text copies it", settingsCalls.includes("copy text " + image.id));
      await run(`(() => { const w = document.getElementById("d-words"); w.focus(); w.setSelectionRange(8, 8); })()`);
      win.webContents.sendInputEvent({ type: "char", keyCode: "!" });
      await wait(150);
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Delete" });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Delete" });
      await wait(150);
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      await wait(400);
      ok("it can be corrected, and Esc keeps the correction", stored() === "gate B12!    boarding 18:40" && !db.getClipById(image.id).deleted_at && !(await see()).open, JSON.stringify(stored()));
      await run(`(() => { const s = document.getElementById("search"); s.focus(); s.value = "B12! boarding"; s.dispatchEvent(new Event("input")); })()`);
      await wait(500);
      const hit = await run(`document.querySelector(".result").textContent`);
      ok("and search finds the image by it", /boarding 18:40/.test(hit), hit.replace(/\s+/g, " ").trim());
      await run(`(() => { const s = document.getElementById("search"); s.value = ""; s.dispatchEvent(new Event("input")); s.blur(); })()`);
      const text = db.db.prepare("SELECT * FROM clips WHERE type = 'text' AND workspace_id = ? AND deleted_at IS NULL AND is_archived = 0 ORDER BY created_at DESC LIMIT 1").get(target.id);
      await run(REVEAL(text));
      ok("a text has no such button", !(await see()).button && !(await see()).box);
      await run(`window.__tc.select(null)`);
    }

    // ── 3f. Copies left out on purpose, and clips forgotten ───────────────
    console.log("\n-- not saved, and forgotten --");
    {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const bar = () => run(`document.getElementById("bar").hidden ? "" : document.getElementById("bar").textContent`);
      const skipped = { at: Date.now(), why: "it contains a GitHub token" };
      win.webContents.send("capture:changed", { paused: false, error: false, skipped });
      await wait(200);
      const told = await bar();
      ok("a copy left out on purpose is announced, with the reason", /not saved: it contains a GitHub token\./.test(told), told);
      ok("and the capture button says it, too", /not saved/.test(await run(`document.getElementById("capture").title`)));
      await shot("not-saved");

      const clip = db.addClip({ type: "text", content: "verify-app: to be forgotten " + now.toISOString(), source: "chrome.exe", workspace_id: target.id });
      win.webContents.send("clip:added", { id: clip.id });
      const total = await run(WAIT_COUNT(o.total + 1));
      await run(REVEAL(clip));
      const meta = await run(`document.getElementById("d-meta").textContent`);
      ok("the details say which program a clip came from", /from chrome(?: |$)/.test(meta), meta);
      db.eraseClips("id = ?", clip.id);
      win.webContents.send("clips:forgotten", [clip.id]);
      await wait(1200);
      const left = await run(`({ n: window.__tc.getTree().count, open: !document.getElementById("details").hidden })`);
      ok("a forgotten clip leaves the canvas, and its details close", left.n === total - 1 && !left.open && /1 clip forgotten/.test(await bar()),
         JSON.stringify(left));
      await run(`(() => { document.getElementById("bar").hidden = true; })()`);
    }

    // ── 4. Search reveals a clip whose day was not loaded ─────────────────
    await run(`(async () => { window.__tc.fitAll(false); await window.__tc.whenIdle(); })()`);
    const far = db.db.prepare(
      "SELECT * FROM clips WHERE workspace_id = ? AND deleted_at IS NULL AND is_archived = 0 ORDER BY created_at ASC LIMIT 1"
    ).get(target.id);
    const rv = await run(REVEAL(far));
    console.log("\n-- search reveal: clip #" + far.id + " --");
    ok("clip found and selected", rv.found && rv.selected === "c" + far.id, JSON.stringify(rv));
    ok("camera flew to it", rv.onScreen && rv.inDay);
    ok("details panel open", rv.details);
    await run(`window.__tc.select(null)`);

    // ── 5. A month, like a wall calendar ──────────────────────────────────
    const mo = await run(MONTH);
    console.log("\n-- month: " + mo.label + " --");
    ok("month view draws its days", mo.frame.days >= 28, `${mo.frame.days} day cells, ${mo.frame.cards} cards`);
    await shot("month");

    // ── 6. One hour, with its images ──────────────────────────────────────
    const h = await run(HOUR);
    console.log("\n-- hour: " + h.label + " --");
    info(`${h.clips} clips, ${h.images} images · cache ${JSON.stringify(h.imageCache)}`);
    if (h.images > 0) {
      ok("image thumbnails decode", h.imageCache.entries > 0 && h.imageCache.failed === 0,
         `${h.imageCache.entries} decoded, ${h.imageCache.failed} failed`);
      ok("thumbnails drawn on cards", h.frame.thumbs > 0, `${h.frame.thumbs} drawn`);
    }
    if (SYNTHETIC) {
      const small = requested.filter((u) => u.startsWith("clip-asset://thumbs/")).length;
      ok("the canvas asks for saved thumbnails, not only full pictures", small > 0,
         `${small} of ${requested.length} requests`);
    }
    info(`level ${h.frame.level} · ${h.frame.cards} cards · lines ${h.frame.linesDrawn}/${h.frame.linesTotal}`);
    await shot("hour");

    // ── 7. One clip, readable ─────────────────────────────────────────────
    const c = await run(CLIP);
    console.log("\n-- clip --");
    if (c.error) {
      info(c.error);
    } else {
      info(`${c.category} copied ${c.when} · ${c.chars} chars · ${c.lines} lines`);
      ok("text drawn as real lines at clip zoom", c.frame.linesDrawn > 0,
         `${c.frame.linesDrawn} lines drawn, ${c.frame.ms.toFixed(1)} ms`);
    }
    if (argv.includes("--perf")) {
      const pf = await run(PERF);
      info(`warm frames: median ${pf.median} ms, best ${pf.best}, worst ${pf.first} ` +
           `· ${pf.cards} cards, ${pf.lines} lines`);
      info(`per frame: ${JSON.stringify(pf.perFrame)}`);
    }
    await shot("clip");
  } catch (err) {
    ok("probe", false, err.message);
  }

  // The watcher on this Electron's own clipboard. It only LOOKS: its first
  // tick notes what is there and captures nothing, and nothing is written, so
  // the clipboard of whoever runs this is left as it was. This is the check
  // that fails if an Electron upgrade changes the clipboard API again.
  console.log("\n-- this Electron's clipboard --");
  {
    const { clipboard } = require("electron");
    const { ClipboardWatcher } = require("../src/main/clipwatch");
    const seen = { captured: 0 };
    let err = null;
    let w = null;
    try {
      w = new ClipboardWatcher({
        clipboard,
        decodeImage: (bytes) => nativeImage.createFromBuffer(bytes),
        onText: () => seen.captured++,
        onImage: () => seen.captured++,
      });
    } catch (e) { err = e; }
    ok("the clipboard watcher accepts the clipboard of Electron " + process.versions.electron, !err, err ? err.message : "");
    if (w) {
      await w.tick();
      if (!w.primed && process.env.CI) {
        info("this runner has no clipboard that can be read; the first look was skipped");
      } else {
        ok("its first look at the real clipboard succeeds, and captures nothing",
           w.primed && w.failures === 0 && seen.captured === 0, `${w.failures} failures, ${seen.captured} captured`);
      }
      if (process.platform === "win32") ok("it reads Windows' clipboard change counter", w.usesSequenceNumber);
      if (process.platform === "win32") ok("and can ask which program a copy came from", w.knowsPrograms);
    }
  }

  // ── Storing images: the app's own code, on a folder of its own ─────────
  console.log("\n-- storing images --");
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-verify-images-"));
    const store = path.join(dir, "storage");
    const idb = new ClipDatabase(path.join(dir, "images.db"), store);
    const wsId = idb.listWorkspaces()[0].id;
    const picture = (w, h, fill) => nativeImage.createFromBitmap(Buffer.alloc(w * h * 4, fill), { width: w, height: h });
    const filesIn = (sub) => {
      const base = path.join(store, sub);
      return fs.existsSync(base) ? fs.readdirSync(base, { recursive: true }).filter((f) => String(f).endsWith(".png")).length : 0;
    };
    const keep = async (img) => storeImage({ db: idb, storageDir: store, img, hash: imageHash(img), workspaceId: wsId });

    const wide = picture(1280, 720, 200);
    const c1 = await keep(wide);
    const thumb = nativeImage.createFromPath(path.join(store, c1.thumbnail_path || "none"));
    ok("a wide image is stored with a thumbnail " + THUMB_WIDTH + " px wide",
       fs.existsSync(path.join(store, c1.asset_path)) && !thumb.isEmpty() && thumb.getSize().width === THUMB_WIDTH,
       `${c1.asset_path} + ${c1.thumbnail_path}`);
    const c2 = await keep(wide);
    ok("the same picture copied again is a second clip, not a second file",
       c2.id !== c1.id && c2.asset_path === c1.asset_path && filesIn("images") === 1 && filesIn("thumbs") === 1,
       `${filesIn("images")} picture, ${filesIn("thumbs")} thumbnail`);
    const c3 = await keep(picture(300, 200, 90));
    ok("a narrow image needs no thumbnail", c3.thumbnail_path === "" && filesIn("images") === 2 && filesIn("thumbs") === 1);

    // As a database from before thumbnails has them: none recorded, none on disk.
    fs.rmSync(path.join(store, c1.thumbnail_path));
    for (const c of [c1, c2]) idb.setThumbnail(c.id, null);
    const lost = idb.addClip({ type: "image", content: null, workspace_id: wsId, asset_path: "images/gone.png" });
    const backfill = new ThumbnailBackfill({ db: idb, storageDir: store, nativeImage });
    let steps = 0;
    while (backfill.step()) steps++;
    const row = (id) => idb.getClipById(id).thumbnail_path;
    ok("the catching-up makes a missing thumbnail once, for every clip of that picture",
       backfill.made === 1 && row(c1.id) === thumbPathFor(c1.asset_path) && row(c2.id) === row(c1.id) && filesIn("thumbs") === 1,
       `${steps} images looked at, ${backfill.made} thumbnail made`);
    ok("a picture that cannot be read is given up on, not tried for ever", row(lost.id) === "" && steps === 3);
    idb.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }

  // ── The Settings window ────────────────────────────────────────────────
  console.log("\n-- settings window --");
  settingsCalls.length = 0;
  try {
    const sw = new BrowserWindow({
      width: 580, height: 720, show: KEEP_OPEN,
      webPreferences: {
        preload: path.join(__dirname, "..", "src", "main", "preload.js"),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
        offscreen: OSR, backgroundThrottling: false,
      },
    });
    sw.webContents.on("console-message", (e) => {
      if (e.level === "warning" || e.level === "error") errors.push("settings: " + e.message);
    });
    await sw.loadFile(path.join(__dirname, "..", "src", "renderer", "settings.html"));
    const st = await sw.webContents.executeJavaScript(SETTINGS, true);
    ok("shows the current shortcut as key caps", st.shown === hotkeys.display(hotkeys.DEFAULT_HOTKEY), st.shown);
    ok("shows the version and storage figures", st.version === "0.0.0-verify" && /1,200 clips/.test(st.stats), st.stats);
    ok("shows capture on and Start with Windows on", st.capture && st.autostart);
    ok("shows the logo under About", st.logo > 0, st.logo + " px");
    ok("clicking the keys starts recording, and held keys show", st.recording && /Ctrl.*Alt/.test(st.held), st.held);
    ok("a recorded Ctrl + Alt + K is saved and confirmed",
       st.saved.caps === "Ctrl + Alt + K" && st.saved.msg.cls.includes("ok") && st.saved.reset, JSON.stringify(st.saved));
    ok("Ctrl + C is refused, with the reason, and the shortcut kept",
       st.reserved.caps === "Ctrl + Alt + K" && st.reserved.msg.cls.includes("error") && /basic shortcuts/.test(st.reserved.msg.text),
       st.reserved.msg.text);
    ok("Esc cancels a recording", st.cancelled.caps === "Ctrl + Alt + K" && !st.cancelled.recording);
    ok("'Use the default' goes back to " + hotkeys.display(hotkeys.DEFAULT_HOTKEY) + " and hides itself",
       st.reset.caps === hotkeys.display(hotkeys.DEFAULT_HOTKEY) && !st.reset.resetShown && st.reset.msg.cls.includes("ok"),
       JSON.stringify(st.reset));
    ok("the global shortcut is suspended while recording, and resumed",
       settingsCalls[0] === "suspend" && settingsCalls.includes("resume") && settingsCalls.includes("Ctrl+Alt+K"),
       settingsCalls.join(", "));
    ok("quick paste has a shortcut of its own", st.quick.shown === "Win + Alt + C" && st.quick.reset === "Win + Alt + C" &&
       st.quick.saved === "Ctrl + Alt + J / Saved. Ctrl + Alt + J now opens quick paste. / Win + Alt + V", JSON.stringify(st.quick));
    ok("which cannot be the one that opens ClipCanvas", /already opens ClipCanvas/.test(st.quick.refused) && st.quick.kept === "Win + Alt + C", st.quick.refused);
    ok("keys and tokens are skipped unless turned off", st.never.secrets && st.never.secretsOff);
    ok("programs copied from are offered, except those already listed",
       st.never.first === "KeePass" && st.never.offered === ",chrome.exe", JSON.stringify(st.never));
    ok("a program is added from there or by choosing it, and taken off again",
       st.never.added === "chrome,KeePass" && st.never.chosen === "chrome,KeePass,Vault" && st.never.removed === "KeePass,Vault");
    ok("the Forget button names the time, and asks the app", st.forget === "Forget the last 10 minutes" && settingsCalls.includes("forget"), st.forget);
    ok("says the database is encrypted, that the key is not saved yet, and opens its window",
       /^Encrypted database .*haven't saved the recovery key.* Recovery key…$/.test(st.encryption) && settingsCalls.includes("recovery"), st.encryption);
    if (SHOTS) {
      await sw.webContents.executeJavaScript("for (const m of document.querySelectorAll('[id$=-msg][role=status]')) m.textContent = ''");
      fs.mkdirSync(SHOTS, { recursive: true });
      await new Promise((r) => setTimeout(r, 250));
      fs.writeFileSync(path.join(SHOTS, "settings.png"), (await sw.webContents.capturePage()).toPNG());
      info("wrote " + path.join(SHOTS, "settings.png"));
    }
    if (!KEEP_OPEN) sw.destroy();
  } catch (err) {
    ok("settings probe", false, err.message);
  }

  // ── The recovery key window ─────────────────────────────────────────────
  console.log("\n-- recovery key window --");
  try {
    const KEY = recoveryKey(newSecret());
    const calls = [];
    let mode, saved, broken;
    registerHandlers(ipcMain, recoveryHandlers({
      recoveryState: () => ({ mode, key: mode === "unlock" ? null : KEY, saved }),
      copyRecoveryKey: () => { calls.push("copy"); },
      saveRecoveryKey: () => { calls.push("save"); return true; },
      recoveryKeySaved: () => { calls.push("saved"); saved = true; },
      encrypt: () => { calls.push("encrypt"); if (broken) throw new Error("The disk is full."); mode = "show"; },
      unlock: (key) => { calls.push("unlock " + key); return key === KEY; },
      startNew: () => { calls.push("new"); },
    }));
    const open = async (m, s) => {
      mode = m; saved = s; calls.length = 0;
      const w = new BrowserWindow({
        width: 560, height: 440, useContentSize: true, show: false,
        webPreferences: {
          preload: path.join(__dirname, "..", "src", "main", "preload-recovery.js"),
          contextIsolation: true, nodeIntegration: false, sandbox: true, offscreen: OSR,
        },
      });
      w.webContents.on("console-message", (e) => {
        if (e.level === "warning" || e.level === "error") errors.push("recovery: " + e.message);
      });
      await w.loadFile(path.join(__dirname, "..", "src", "renderer", "recovery.html"));
      const js = (code) => w.webContents.executeJavaScript(code, true);
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      await pause(150);
      return {
        w,
        click: async (id) => { await js(`document.getElementById("${id}").click()`); await pause(200); },
        type: (text) => js(`{ const e = document.getElementById("entry"); e.value = ${JSON.stringify(text)}; e.dispatchEvent(new Event("input")); }`),
        see: () => js(`(() => {
          const $ = (id) => document.getElementById(id), shown = (id) => $(id).offsetParent !== null;
          return { title: $("title").textContent, key: [...$("key").children].map((e) => e.textContent).join("-"),
            keyShown: shown("key"), entryShown: shown("entry"), confirm: shown("confirm"), later: shown("later"),
            go: $("go").textContent, can: !$("go").disabled, note: $("note").textContent, error: $("error").textContent,
            fits: document.documentElement.scrollHeight <= innerHeight && $("key").scrollWidth <= $("key").clientWidth };
        })()`),
        shot: async (name) => {
          if (!SHOTS) return;
          fs.mkdirSync(SHOTS, { recursive: true });
          await pause(200);
          fs.writeFileSync(path.join(SHOTS, name), (await w.webContents.capturePage()).toPNG());
        },
      };
    };

    let r = await open("encrypt", false);
    let s = await r.see();
    ok("an unencrypted history: shows the key, and waits until it is saved",
       s.keyShown && s.key === KEY && s.confirm && !s.can && s.go === "Encrypt" && s.fits, JSON.stringify(s));
    await r.shot("recovery-encrypt.png");
    await r.click("copy");
    const copied = (await r.see()).note;
    await r.click("save");
    ok("the key can be copied and saved to a file", calls.join() === "copy,save" && /Copied/.test(copied) && (await r.see()).note === "Saved.");
    await r.click("go");
    ok("nothing is encrypted before that", calls.join() === "copy,save");
    broken = true;
    await r.click("have");
    await r.click("go");
    s = await r.see();
    ok("a failure is told, and can be tried again", s.error === "Nothing was changed. The disk is full." && s.can && s.go === "Encrypt", s.error);
    broken = false;
    await r.click("go");
    s = await r.see();
    ok("then it is encrypted, and says so", calls.join() === "copy,save,saved,encrypt,encrypt" && s.title === "Your history is encrypted" && !s.confirm && s.go === "Done" && !s.error, JSON.stringify(s));
    const closed = new Promise((done) => r.w.once("closed", () => done(true)));
    r.click("go").catch(() => {});
    ok("Done closes the window", await Promise.race([closed, new Promise((done) => setTimeout(done, 3000, false))]));

    r = await open("show", false);
    s = await r.see();
    ok("a new history: shows the key until it is saved", s.key === KEY && s.confirm && s.later && !s.can && s.title === "Your recovery key" && s.fits);
    await r.shot("recovery-show.png");
    r.w.destroy();

    r = await open("unlock", false);
    s = await r.see();
    ok("a locked history: asks for the key and shows none", s.entryShown && !s.keyShown && !s.key && !s.can && s.fits, JSON.stringify(s));
    await r.type("ABCD");
    await r.click("go");
    s = await r.see();
    ok("a wrong one is refused", calls.join() === "unlock ABCD" && /doesn't open/.test(s.error), s.error);
    await r.shot("recovery-unlock.png");
    await r.type(KEY);
    await r.click("go");
    await r.click("new");
    ok("the right one is passed on, and a new history can be started", calls.slice(1).join() === `unlock ${KEY},new` && !(await r.see()).error);
    r.w.destroy();
  } catch (err) {
    ok("recovery key window probe", false, err.stack);
  }

  // Electron itself must accept the default shortcut. (Registered for a moment
  // only if nothing else on this machine has it, then let go.)
  {
    let accepted = true;
    let free = false;
    try { free = globalShortcut.register(hotkeys.DEFAULT_HOTKEY, () => {}); } catch (_) { accepted = false; }
    if (free) globalShortcut.unregister(hotkeys.DEFAULT_HOTKEY);
    ok("Electron accepts the default shortcut " + hotkeys.DEFAULT_HOTKEY, accepted);
    info(free ? "and it is free on this machine" : "but another app on this machine holds it");
  }

  console.log("\n-- renderer console --");
  ok("no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));

  db.close();
  try {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    else for (const s of ["", "-wal", "-shm"]) fs.rmSync(dbPath + s, { force: true });
  } catch (_) {}

  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nAPP VERIFIED END TO END\n");
  if (!KEEP_OPEN) {
    app.once("quit", () => { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {} });
    app.exit(failures ? 1 : 0);
  }
});
