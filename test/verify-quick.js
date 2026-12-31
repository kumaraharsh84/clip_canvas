// ─── test/verify-quick.js ────────────────────────────────────────────────────
// Quick paste, from its shortcut to the keys it presses: the real window
// (quickpaste.js, preload-quick.js, quick.html) over a small synthetic history,
// driven with real key events. The window is never shown on the desktop, and
// the program to paste into is a stand-in, so nothing is typed anywhere.
//
// Usage:  npx electron test/verify-quick.js [--shots=DIR]
// ─────────────────────────────────────────────────────────────────────────────

const { app, BrowserWindow, ipcMain, protocol, screen, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");

const { ClipDatabase } = require("../src/main/db");
const { registerAssetScheme, handleAssetProtocol } = require("../src/main/assetProtocol");
const { quickHandlers, registerIpc } = require("../src/main/ipc");
const { QuickPaste } = require("../src/main/quickpaste");
const { storeImage } = require("../src/main/images");

const SHOTS = (process.argv.find((a) => a.startsWith("--shots=")) || "").slice(8);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-quick-"));
app.setPath("userData", path.join(TMP, "profile"));
app.disableHardwareAcceleration();
registerAssetScheme(protocol);

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A window that only believes it is shown. */
function Unseen(options) {
  const w = new BrowserWindow({ ...options, webPreferences: { ...options.webPreferences, offscreen: true } });
  let shown = false;
  w.show = () => { shown = true; };
  w.hide = () => { shown = false; };
  w.isVisible = () => shown;
  w.focus = () => w.webContents.focus();
  return w;
}

app.whenReady().then(async () => {
  const db = new ClipDatabase(path.join(TMP, "clips.db"), path.join(TMP, "storage"));
  handleAssetProtocol(protocol, path.join(TMP, "storage"));
  const ws = db.listWorkspaces()[0].id;
  const now = Math.floor(Date.now() / 1000);
  const at = (id, ago) => db.db.prepare("UPDATE clips SET created_at = ? WHERE id = ?").run(now - ago, id);
  const add = (content, ago, patch) => {
    const { id } = db.addClip({ type: "text", content, workspace_id: ws });
    at(id, ago);
    if (patch) db.updateClip(id, patch);
    return id;
  };
  for (let i = 0; i < 80; i++) add(`filler number ${i}`, 90000 + i);
  const wifi = add("correct horse\n\n  battery staple", 5000, { title: "office wifi" });
  const address = add("221B Baker Street, London", 3000, { is_starred: 1 });
  const study = db.createWorkspace("Study");
  const elsewhere = add("a note from the lecture", 3500);
  db.moveClips([elsewhere], study);
  const secondLast = add("the one before", 60);
  const trashed = add("filler thrown away", 1);
  db.deleteClips([trashed]);
  const bitmap = Buffer.alloc(900 * 500 * 4, 0x9a);
  const picture = await storeImage({
    db, storageDir: path.join(TMP, "storage"), hash: "h1", workspaceId: ws,
    img: nativeImage.createFromBitmap(bitmap, { width: 900, height: 500 }),
  });
  at(picture.id, 30);
  const last = add("the newest thing copied " + "x".repeat(5000), 2);

  const calls = [], told = [], errors = [];
  let front = 42, pastes = true, broken = false;
  const quick = new QuickPaste({
    electron: { BrowserWindow: Unseen, screen, Notification: function (o) { this.show = () => told.push(o.body); } },
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    db,
    paste: {
      front: () => front,
      focus: (w) => { calls.push("focus " + w); },
      into: async (w) => { calls.push("paste into " + w); return pastes; },
    },
    workspaces: { state: () => ({ list: db.listWorkspaces(), savingTo: ws }) },
    copyBack: async (id) => { if (broken) throw new Error("image asset missing"); calls.push("copy " + id); },
    onWindow: (w) => w.webContents.on("console-message", (e) => {
      if (e.level === "warning" || e.level === "error") errors.push(e.message);
    }),
  });
  registerIpc(ipcMain, quickHandlers({ quick: () => quick }));

  const run = (js) => quick.win.webContents.executeJavaScript(js, true);
  const see = () => run(`({
    rows: [...document.querySelectorAll(".clip")].map((r) => r.querySelector(".text").textContent),
    from: [...document.querySelectorAll(".clip")].filter((r) => r.querySelector(".from")).map((r) => r.querySelector(".text").textContent + " / " + r.querySelector(".from").textContent),
    active: [...document.querySelectorAll(".clip")].findIndex((r) => r.classList.contains("active")),
    query: document.getElementById("query").value, note: document.getElementById("note").textContent,
    typing: document.activeElement.id === "query", fits: document.documentElement.scrollHeight <= innerHeight,
  })`);
  const key = async (keyCode, ms = 120) => {
    quick.win.webContents.sendInputEvent({ type: "keyDown", keyCode });
    quick.win.webContents.sendInputEvent({ type: "keyUp", keyCode });
    await wait(ms);
  };
  const type = async (text, ms = 350) => {
    for (const keyCode of text) quick.win.webContents.sendInputEvent({ type: "char", keyCode });
    await wait(ms);
  };
  const open = async () => { calls.length = told.length = 0; quick.toggle(); await wait(400); };
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await wait(200);
    fs.writeFileSync(path.join(SHOTS, name + ".png"), (await quick.win.webContents.capturePage()).toPNG());
  };

  try {
    console.log("\n-- opening --");
    quick.prepare();
    ok("made beforehand, it is not shown", !!quick.win && !quick.win.isVisible());
    quick.toggle();
    ok("wanted before it is ready, it waits", !quick.win.isVisible());
    for (let i = 0; i < 600 && !(quick.win.isVisible() && (await see()).rows.length); i++) await wait(50);
    let s = await see();
    ok("it opens on the newest clips, the newest one chosen",
       s.rows[0].startsWith("the newest thing") && s.rows[1].startsWith("Image 900x500") && s.rows[2] === "the one before" && s.active === 0,
       s.rows.slice(0, 3).map((r) => r.slice(0, 24)).join(" | "));
    ok("ready to type, all of it in the window", s.typing && s.query === "" && s.fits);
    ok("a clip of another workspace is there too, and says whose it is", s.from.join() === "a note from the lecture / Study", s.from.join());
    ok("a clip in Trash is not offered", !s.rows.some((r) => /thrown away/.test(r)));
    ok("long texts are cut before they reach the window", Math.max(...s.rows.map((r) => r.length)) <= 200, String(Math.max(...s.rows.map((r) => r.length))));
    ok("a picture shows its thumbnail", await run(`document.querySelector(".clip img").decode().then(() => true, () => false)`));
    await shot("quick");

    console.log("\n-- choosing --");
    await key("Down"); await key("Down");
    ok("the arrows move the choice", (await see()).active === 2);
    await key("Up"); await key("Up"); await key("Up");
    s = await see();
    ok("and go round at the ends", s.active === s.rows.length - 1, `${s.active + 1} of ${s.rows.length}`);
    await key("Down"); await key("Down"); await key("Down");
    await key("Return", 300);
    ok("Enter copies the chosen clip, gives the keyboard back, and pastes it there",
       calls.join(", ") === `copy ${secondLast}, focus 42, paste into 42` && !quick.win.isVisible(), calls.join(", "));
    ok("and says nothing more", told.length === 0);

    console.log("\n-- typing --");
    await open();
    s = await see();
    ok("from then on it shows at once", (() => { quick.toggle(); const shown = !quick.win.isVisible(); quick.toggle(); return shown && quick.win.isVisible(); })());
    await wait(300);
    calls.length = 0;
    s = await see();
    ok("opened again it starts over", s.query === "" && s.active === 0 && s.rows.length === 60 && s.typing, `${s.rows.length} rows`);
    await type("wifi");
    s = await see();
    ok("typing finds a clip by its name", s.rows.length === 1 && s.rows[0].startsWith("office wifi") && /correct horse battery staple/.test(s.rows[0]), s.rows.join(" | "));
    await shot("quick-search");
    await key("Return", 300);
    ok("and Enter pastes it", calls[0] === "copy " + wifi, calls.join(", "));
    await open();
    await type("baker", 0);
    await key("Return", 500);
    ok("Enter pressed before the search has answered pastes what was typed for", calls[0] === "copy " + address, calls.join(", "));
    await open();
    await type("zzqq");
    s = await see();
    ok("nothing found is said", s.rows.length === 0 && s.note === "No matches", s.note);
    await key("Return", 300);
    ok("and Enter does nothing then", calls.length === 0 && quick.win.isVisible());

    console.log("\n-- closing --");
    await key("Escape", 200);
    ok("Esc gives the keyboard back and copies nothing", calls.join() === "focus 42" && !quick.win.isVisible(), calls.join());
    await open();
    quick.toggle();
    ok("so does the shortcut, pressed again", calls.join() === "focus 42" && !quick.win.isVisible());
    await open();
    quick.win.emit("blur");
    ok("clicking another program closes it, and leaves that one in front", calls.length === 0 && !quick.win.isVisible());

    console.log("\n-- when it cannot paste --");
    pastes = false;
    await open();
    await key("Return", 300);
    ok("the clip is copied, and a notification says to press Ctrl+V", calls[0] === "copy " + last && /Ctrl\+V/.test(told.join()), told.join());
    front = 0;
    await open();
    await key("Return", 300);
    ok("the same when no window was in front", calls.join() === "copy " + last && told.length === 1, calls.join());
    broken = true;
    await open();
    await key("Return", 300);
    s = await see();
    ok("a clip that cannot be copied is said, and the window stays", /could not be copied: image asset missing/.test(s.note) && quick.win.isVisible(), s.note);

    ok("no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (err) {
    ok("quick paste probe", false, err.stack);
  }

  db.close();
  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  app.once("quit", () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
  app.exit(failures ? 1 : 0);
});
