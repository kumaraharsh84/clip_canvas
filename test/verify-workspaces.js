// ─── test/verify-workspaces.js ───────────────────────────────────────────────
// Workspaces, and the first launch: the database part and the rules
// (workspaces.js) first, then the real window and Settings over synthetic
// clips, with real key events where keys matter.
//
// Usage:  npx electron test/verify-workspaces.js [--shots=DIR]
// ─────────────────────────────────────────────────────────────────────────────

const { app, BrowserWindow, protocol } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");

const { ClipDatabase } = require("../src/main/db");
const { registerAssetScheme, handleAssetProtocol } = require("../src/main/assetProtocol");
const { standIn } = require("./stand-in");

const SHOTS = (process.argv.find((a) => a.startsWith("--shots=")) || "").slice(8);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-workspaces-"));
app.setPath("userData", path.join(TMP, "profile"));
app.disableHardwareAcceleration();
registerAssetScheme(protocol);

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const { settle: wait } = require("./settle");
const fails = (fn) => { try { fn(); return ""; } catch (err) { return err.message; } };
const errors = [];

async function open(page, size) {
  const w = new BrowserWindow({
    ...size, show: false,
    webPreferences: {
      preload: path.join(__dirname, "..", "src", "main", "preload.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true, offscreen: true, backgroundThrottling: false,
    },
  });
  w.webContents.on("console-message", (e) => {
    if (e.level === "warning" || e.level === "error") errors.push(`${page}: ${e.message}`);
  });
  await w.loadFile(path.join(__dirname, "..", "src", "renderer", page));
  await wait(700);
  const run = (js) => w.webContents.executeJavaScript(js, true);
  return {
    w, run,
    click: async (selector, ms = 450) => { await run(`document.querySelector(${JSON.stringify(selector)}).click()`); await wait(ms); },
    key: async (keyCode, modifiers = []) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(450);
    },
    type: async (selector, text) => {
      await run(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select && e.select(); })()`);
      for (const keyCode of text) w.webContents.sendInputEvent({ type: "char", keyCode });
      await wait(150);
    },
    shot: async (name) => {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await wait(250);
      fs.writeFileSync(path.join(SHOTS, name + ".png"), (await w.webContents.capturePage()).toPNG());
    },
  };
}

function database() {
  console.log("\n-- in the database --");
  const db = new ClipDatabase(path.join(TMP, "rules.db"), path.join(TMP, "rules"));
  const home = db.listWorkspaces()[0].id;
  const add = (content, workspace_id, patch) => {
    const { id } = db.addClip({ type: "text", content, workspace_id });
    if (patch) db.updateClip(id, patch);
    return id;
  };
  const work = db.createWorkspace("  Client   work ");
  const named = () => db.listWorkspaces().map((w) => w.name).join(", ");
  ok("one is created, its name tidied, after Personal", named() === "Personal, Client work", named());
  ok("each has a colour from the start", db.listWorkspaces().every((w) => /^#[0-9a-f]{6}$/.test(w.color)) && new Set(db.listWorkspaces().map((w) => w.color)).size === 2);
  ok("a name already there is refused, in any case", /already a workspace called client WORK/.test(fails(() => db.createWorkspace("client WORK"))));
  ok("so is an empty one", /needs a name/.test(fails(() => db.createWorkspace("   "))));
  db.updateWorkspace(work, { name: "Client A", color: "#123abc" });
  ok("renamed and recoloured", db.listWorkspaces()[1].name === "Client A" && db.listWorkspaces()[1].color === "#123abc");
  db.updateWorkspace(work, { color: "red; } body {" });
  ok("a colour that is none is ignored", db.listWorkspaces()[1].color === "#123abc");
  ok("its old name is free again, and its own may be written differently", !fails(() => db.updateWorkspace(work, { name: "client a" })) && !fails(() => db.createWorkspace("Client work")));

  const same = add("the same text", home), there = add("the same text", work);
  db.moveClips([same], work);
  const rows = db.db.prepare("SELECT id FROM clips WHERE content = 'the same text' AND workspace_id = ?").all(work).map((r) => r.id);
  ok("a text moved to where it is already keeps both cards", rows.join() === [same, there].join());
  ok("clips cannot be moved to one that is gone", /gone/.test(fails(() => db.moveClips([same], 999))) && db.getClipById(same).workspace_id === work);

  add("starred", work, { is_starred: 1 }); add("named", work, { title: "x" });
  const thrown = add("in its Trash", work);
  db.deleteClips([thrown]);
  const has = db.workspaceContents(work);
  ok("what deleting one concerns is counted", has.clips === 4 && has.important === 2 && has.trashed === 1, JSON.stringify(has));
  db.deleteWorkspace(work);
  const at = (id) => { const c = db.getClipById(id); return `${c.workspace_id === home ? "home" : c.workspace_id}${c.deleted_at ? " trash" : ""}`; };
  ok("deleted, its clips are in Personal, and what was in its Trash in Personal's", at(same) === "home" && at(thrown) === "home trash" && !named().includes("client a"));
  const second = db.listWorkspaces()[1].id, lost = add("to Trash with it", second);
  db.deleteWorkspace(second, { trash: true });
  ok("or in Personal's Trash", at(lost) === "home trash" && at(same) === "home");
  db.deleteWorkspace(home);
  ok("Personal cannot be deleted, nor its clips with it", named() === "Personal" && at(same) === "home");
  db.close();
}

async function windows() {
  const db = new ClipDatabase(path.join(TMP, "clips.db"), path.join(TMP, "storage"));
  handleAssetProtocol(protocol, path.join(TMP, "storage"));
  const home = db.listWorkspaces()[0].id;
  const host = standIn({ db, storageDir: path.join(TMP, "storage") });

  console.log("\n-- the first launch --");
  host.welcome = true;
  let main = await open("index.html", { width: 1300, height: 820 });
  const welcomed = () => main.run(`document.getElementById("welcome").open`);
  ok("it offers Personal, asks what a second workspace is for, and names the shortcuts", await welcomed() &&
     /Personal[\s\S]*What is your second workspace for\?/.test(await main.run(`document.getElementById("welcome").innerText`)) &&
     /Win \+ Alt \+ V .* Win \+ Alt \+ C/.test(await main.run(`document.getElementById("welcome-keys").textContent`)));
  ok("ready to type its name", (await main.run("document.activeElement.id")) === "welcome-name");
  await main.shot("welcome");
  const names = () => db.listWorkspaces().map((w) => w.name).join(", ");
  await main.type("#welcome-name", "personal");
  await main.click("#welcome button");
  ok("a name already there is refused, and may be changed", await welcomed() && /already a workspace/.test(await main.run(`document.getElementById("welcome-error").textContent`)) && names() === "Personal");
  await main.type("#welcome-name", "Garden");
  await main.click("#welcome button", 700);
  ok("that workspace is made, under the name given", names() === "Personal, Garden" && !(await welcomed()) && host.calls.includes("welcomed"), names());
  ok("and copies still go to Personal", host.workspaces.savingTo === home && host.workspaces.viewing === home);
  for (const w of db.listWorkspaces()) if (!w.is_default) db.deleteWorkspace(w.id);
  main.w.destroy();
  host.calls.length = 0;
  main = await open("index.html", { width: 1300, height: 820 });
  await main.click("#welcome button", 500);
  ok("left empty, Personal is the only one", names() === "Personal" && !(await welcomed()) && host.calls.includes("welcomed"), names());
  main.w.destroy();
  host.calls.length = 0;
  main = await open("index.html", { width: 1300, height: 820 });
  await main.key("Escape");
  ok("Esc is an answer, too", !(await welcomed()) && host.calls.includes("welcomed"));
  main.w.destroy();
  host.welcome = false;

  console.log("\n-- one workspace --");
  const clips = ["alpha one", "alpha two", "alpha three"].map((content) => db.addClip({ type: "text", content, workspace_id: home }).id);
  main = await open("index.html", { width: 1300, height: 820 });
  const see = () => main.run(`({
    view: document.getElementById("workspace").textContent, capture: document.getElementById("capture").textContent,
    rows: [...document.querySelectorAll("#workspace-list .item")].map((r) => r.innerText.replace(/\\s+/g, " ").trim()),
    menu: document.getElementById("workspaces").matches(":popover-open"), error: document.getElementById("workspace-error").textContent,
    bar: document.getElementById("bar").hidden ? "" : document.getElementById("bar").textContent, said: document.getElementById("bar").textContent, count: window.__tc.getTree().count,
    move: document.getElementById("d-move").offsetParent !== null, details: !document.getElementById("details").hidden,
    empty: document.getElementById("empty").hidden ? "" : document.getElementById("empty").textContent,
    marks: window.__tc.renderer.marked.size, results: document.getElementById("results").hidden ? "" : document.getElementById("results").innerText,
  })`);
  const now = new Date(), day = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  const reveal = async (id) => { await main.run(`window.__tc.reveal(${JSON.stringify({ id, ...day })})`); await wait(700); };
  let s = await see();
  ok("no choice is offered where there is none", s.view === "Personal" && s.capture === "Capturing" && s.count === 3, JSON.stringify([s.view, s.capture, s.count]));
  await reveal(clips[0]);
  ok("nor to move a clip", (await see()).details && !(await see()).move);
  await main.run("window.__tc.select(null)");

  console.log("\n-- a second one --");
  await main.click("#workspace");
  const place = await main.run(`(() => { const b = document.getElementById("workspace").getBoundingClientRect(), m = document.getElementById("workspaces").getBoundingClientRect(); return { dx: Math.abs(b.left - m.left), dy: m.top - b.bottom }; })()`);
  ok("the menu hangs from its button", (await see()).menu && place.dx < 2 && place.dy > 0 && place.dy < 12, JSON.stringify(place));
  await main.type("#workspace-name", "personal");
  await main.run(`document.querySelector("#workspace-new button").click()`); await wait(300);
  s = await see();
  ok("a name that is taken is refused there and then", s.menu && /already a workspace/.test(s.error), s.error);
  await main.type("#workspace-name", "Study");
  await main.run(`document.querySelector("#workspace-new button").click()`); await wait(900);
  s = await see();
  const study = db.listWorkspaces().find((w) => w.name === "Study").id;
  ok("a new one is opened, empty", s.view === "Study" && s.count === 0 && !s.menu, JSON.stringify([s.view, s.count]));
  ok("copies still go to Personal, and it says so in three places", s.capture === "Saving to Personal" && /still go to Personal/.test(s.said) && /saved in Personal/.test(s.empty) && host.workspaces.savingTo === home, s.bar);
  await main.click("#workspace");
  await main.shot("workspaces-menu");
  s = await see();
  ok("the menu lists both, how many clips each has, and where copies go", s.rows.join(" | ") === "Personal 3 ✓ saving here | Study 0 Save here", s.rows.join(" | "));
  await main.click("#workspace-list .item:nth-child(2) .save");
  s = await see();
  ok("Save here sends copies there from now on", s.capture === "Saving to Study" && host.workspaces.savingTo === study && s.rows[1].includes("✓ saving here") && !s.bar);
  await main.key("Escape");
  ok("Esc closes the menu, and only that", !(await see()).menu);
  await main.click("#workspace");
  await main.click("#workspace-list .item:nth-child(1) .pick", 900);
  s = await see();
  ok("looking at another does not change where copies go", s.view === "Personal" && s.count === 3 && s.capture === "Saving to Study" && host.workspaces.savingTo === study);

  console.log("\n-- moving clips --");
  await reveal(clips[0]);
  await main.click("#d-move");
  ok("Move… offers the others, beside the button", (await main.run(`document.getElementById("move").innerText.replace(/\\s+/g, " ").trim()`)) === "Study 0");
  await main.shot("move");
  await main.click("#move .pick", 700);
  s = await see();
  const where = (ids) => ids.map((id) => db.getClipById(id).workspace_id === study ? "S" : "P").join("");
  ok("the clip moves, and leaves the canvas", where(clips) === "SPP" && s.count === 2 && !s.details && /1 clip moved to Study/.test(s.said), s.said);
  main.w.webContents.focus();
  await main.key("Z", ["control"]);
  s = await see();
  ok("Ctrl+Z brings it back", where(clips) === "PPP" && s.count === 3 && /moved back to Personal/.test(s.said), s.said);
  await main.run("window.__tc.showToday(false)"); await wait(500);
  await main.key("A", ["control"]);
  ok("the bar for many has it too", (await see()).marks === 3 && /Delete.*Move…/.test((await see()).bar), (await see()).bar);
  await main.run(`[...document.querySelectorAll("#bar button")].find((b) => b.textContent === "Move…").click()`); await wait(300);
  await main.click("#move .pick", 700);
  ok("and moves them together", where(clips) === "SSS" && (await see()).count === 0);
  await main.key("Z", ["control"]);
  await reveal(clips[1]);
  await main.key("Delete");
  await main.key("Z", ["control"]);
  ok("deletes and moves are undone from one list", where(clips) === "PPP" && !db.getClipById(clips[1]).deleted_at && (await see()).count === 3);

  console.log("\n-- searching --");
  db.moveClips([clips[2]], study);
  main.w.webContents.send("clip:added", { id: clips[2] });
  await wait(500);
  const search = async (text) => { await main.run(`(() => { const s = document.getElementById("search"); s.focus(); s.value = ${JSON.stringify(text)}; s.dispatchEvent(new Event("input")); })()`); await wait(450); };
  const hits = () => main.run(`[...document.querySelectorAll(".result[data-i]")].map((r) => r.innerText.replace(/\\s+/g, " ")).sort()`);
  await search("alpha");
  s = await see();
  ok("search looks in the workspace in view", (await hits()).length === 2 && /Found in Personal\. Search every workspace/.test(s.results));
  await main.click("#everywhere");
  let found = await hits();
  ok("or in every one, naming the others", found.length === 3 && found.filter((h) => /Study/.test(h)).length === 1 && /alpha three/.test(found.find((h) => /Study/.test(h))), found.join(" | "));
  await main.shot("search-everywhere");
  await main.run(`[...document.querySelectorAll(".result[data-i]")].find((r) => /Study/.test(r.innerText)).click()`); await wait(1300);
  s = await see();
  ok("a hit in another workspace opens there", s.view === "Study" && s.details && (await main.run("window.__tc.renderer.selectedKey")) === "c" + clips[2], s.view);
  await main.run("window.__tc.select(null)");

  console.log("\n-- in Settings --");
  const set = await open("settings.html", { width: 580, height: 900 });
  const list = () => set.run(`[...document.querySelectorAll("#workspaces li")].map((r) => [r.querySelector('[type="text"]').value, r.querySelector('[type="color"]').value, r.querySelector(".count").textContent, r.lastChild.textContent].join(" "))`);
  const rows = await list();
  ok("they are listed, and Personal cannot be deleted", /^Personal #\w{6} 2 clips always here$/.test(rows[0]) && /^Study #\w{6} 1 clip Delete…$/.test(rows[1]), rows.join(" | "));
  ok("with where copies go", (await set.run(`document.getElementById("save-to").selectedOptions[0].text`)) === "Study");
  await set.run(`document.getElementById("h-workspaces").scrollIntoView()`);
  await set.shot("settings-workspaces");
  await set.run(`(() => { const n = document.querySelector('#workspaces li:nth-child(2) [type="text"]'); n.value = "Exams"; n.dispatchEvent(new Event("change")); })()`); await wait(300);
  await set.run(`(() => { const c = document.querySelector('#workspaces li:nth-child(2) [type="color"]'); c.value = "#ff8800"; c.dispatchEvent(new Event("change")); })()`); await wait(400);
  s = await see();
  ok("renamed and recoloured, the main window follows", s.view === "Exams" && s.capture === "Saving to Exams" &&
     (await main.run(`document.querySelector("#workspace .dot").style.background`)) === "rgb(255, 136, 0)", s.view);
  await set.run(`(() => { const n = document.querySelector('#workspaces li:nth-child(2) [type="text"]'); n.value = "PERSONAL"; n.dispatchEvent(new Event("change")); })()`); await wait(300);
  ok("a refused name is said, and the old one put back", /already a workspace/.test(await set.run(`document.getElementById("workspace-msg").textContent`)) && (await list())[1].startsWith("Exams"));
  host.answer = 2;
  await set.click("#workspaces li:nth-child(2) button");
  ok("deleting asks what becomes of the clips, and may be called off",
     /Delete the workspace “Exams”/.test(host.asked.message) && /holds 1 clip\./.test(host.asked.detail) && host.asked.buttons.join() === "Move its clips to Personal,Move them to Trash,Cancel" &&
     host.asked.defaultId === 2 && (await list()).length === 2, host.asked.detail);
  host.answer = 0;
  await set.click("#workspaces li:nth-child(2) button", 900);
  s = await see();
  ok("deleted, its clips move to Personal, which is then in view and saved to",
     names() === "Personal" && where(clips) === "PPP" && s.view === "Personal" && s.count === 3 && s.capture === "Capturing" && host.workspaces.savingTo === home, JSON.stringify([s.view, s.count, s.capture]));
  await main.key("Z", ["control"]);
  await set.type("#workspace-name", "Spare");
  await set.run(`document.querySelector("#workspace-new button").click()`); await wait(400);
  host.answer = 0;
  await set.click("#workspaces li:nth-child(2) button");
  ok("an empty one is asked about simply", host.asked.detail === "It is empty." && host.asked.buttons.join() === "Delete,Cancel" && names() === "Personal", names());

  ok("no console errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  db.close();
}

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  try { database(); await windows(); } catch (err) { ok("workspaces probe", false, err.stack); }
  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  app.once("quit", () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
  app.exit(failures ? 1 : 0);
});
