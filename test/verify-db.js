// ─── test/verify-db.js ────────────────────────────────────────────────────
// Checks for src/main/db.js: the migrations since v5, the queries the Time
// Canvas loads through, that the ones which run on every copy are answered
// from an index rather than by reading every clip, the bookkeeping for stored
// images (one file for identical pictures, thumbnails still to make), and the
// clipboard watcher saving into it: what was copied against what is kept.
//
// Runs under Electron, on the Node the app has:
//   npm run test:db                         (then verify-vault.js)
//   ELECTRON_RUN_AS_NODE=1 electron test/verify-db.js
//
// Works on throwaway databases in the OS temp folder. With --live it also
// migrates a COPY of %APPDATA%/clipcanvas/clipcanvas.db; the real file is
// never opened for writing.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const fs = require("fs");
const os = require("os");

const { ClipDatabase, SEARCH_RECENT_MATCHES } = require("../src/main/db");
const { newSecret, databaseKey } = require("../src/main/dbkey");
const { liveCopy, LIVE } = require("./live-copy");
const { categorize, CLASSIFIER_VERSION } = require("../src/main/classifyText");
const { categoryOf } = require("../src/renderer/canvas/classify");
const { ClipboardWatcher } = require("../src/main/clipwatch");
const { storeImage } = require("../src/main/images");
const { fakeClipboard, decodeImage } = require("./fake-clipboard");

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const info = (s) => console.log("       " + s);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-verify-db-"));
// Encrypted, as the app's own is. verify-vault.js checks the encryption itself.
const KEY = databaseKey(newSecret());
const fresh = (name, key = KEY) => {
  const p = path.join(TMP, name + ".db");
  return new ClipDatabase(p, path.join(TMP, name + "-storage"), key);
};

function at(db, id, date) {
  const s = Math.floor(date.getTime() / 1000);
  db.db.prepare(`UPDATE clips SET created_at = ?, year = ?, month = ?, day = ?, hour = ? WHERE id = ?`)
    .run(s, date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), id);
}

/**
 * The query plan of every statement `fn` makes `db` prepare -- the app's own
 * SQL, not a copy of it that could drift.
 */
function plansOf(db, fn) {
  const raw = db.db;
  const prepare = raw.prepare.bind(raw);
  const seen = [];
  raw.prepare = (sql) => { seen.push(sql); return prepare(sql); };
  try { fn(); } finally { delete raw.prepare; }
  return seen.map((sql) => {
    const args = new Array((sql.match(/\?/g) || []).length).fill(null);
    return prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map((r) => r.detail).join(" | ");
  });
}

/** @returns {number} its id */
function addWorkspace(db, name) {
  return db.db.prepare("INSERT INTO workspaces (name, slug) VALUES (?, ?)").run(name, name.toLowerCase()).lastInsertRowid;
}

async function run() {
  // ── 1. Exactly one default workspace ─────────────────────────────────────
  console.log("\n-- default workspace --");
  {
    const p = path.join(TMP, "defaults.db");
    const store = path.join(TMP, "defaults-storage");
    let db = new ClipDatabase(p, store);
    addWorkspace(db, "Archive");
    addWorkspace(db, "Work");
    db.db.prepare("UPDATE workspaces SET is_default = 1").run(); // several defaults, as a damaged database might have
    db.close();
    db = new ClipDatabase(p, store);
    const defs = db.listWorkspaces().filter((w) => w.is_default);
    ok("an old database is left with one default workspace, Personal",
       defs.length === 1 && defs[0].name === "Personal", defs.map((w) => w.name).join(", "));
    db.close();
  }

  // ── 2. Categories are stored at capture ───────────────────────────────────
  console.log("\n-- categories --");
  const samples = [
    ["text", "Theek hai, kal subah tak bhej dunga. Pehle tests pass karwa leta hoon."],
    ["code", "const xs = items.filter((x) => x.ready);\nexport default xs;"],
    ["code", "SELECT id, name FROM users WHERE active = 1 ORDER BY name;"],
    ["url", "https://example.com/some/page"],
    ["text", "ok"],
  ];
  {
    const db = fresh("cat");
    const ws = db.listWorkspaces()[0].id;
    let agree = 0;
    for (const [type, content] of samples) {
      const c = db.addClip({ type, content, workspace_id: ws });
      if (c.category === categoryOf({ type, content }).id && c.category_v === CLASSIFIER_VERSION) agree++;
    }
    ok("stored category = the category the canvas shows", agree === samples.length, `${agree}/${samples.length}`);
    db.close();
  }

  // ── 3. Migrating a v5 database ─────────────────────────────────────────────
  // Build one the way v5 left it: no category columns, and the FTS update
  // trigger that fires on every column.
  console.log("\n-- migrating a v5 database --");
  {
    const p = path.join(TMP, "v5.db");
    const db = new ClipDatabase(p, path.join(TMP, "v5-storage"));
    const ws = db.listWorkspaces()[0].id;
    for (const [type, content] of samples) db.addClip({ type, content, workspace_id: ws });
    db.db.exec(`
      DROP TRIGGER clips_ai; DROP TRIGGER clips_ad; DROP TRIGGER clips_au;
      CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN
        INSERT INTO clips_fts(rowid, title, content, tags, source)
        VALUES (new.id, new.title, CASE WHEN new.type = 'image' THEN '' ELSE new.content END, new.tags, new.source);
      END;
      CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN
        INSERT INTO clips_fts(clips_fts, rowid, title, content, tags, source)
        VALUES ('delete', old.id, old.title, CASE WHEN old.type = 'image' THEN '' ELSE old.content END, old.tags, old.source);
      END;
      ALTER TABLE clips DROP COLUMN image_text;
      INSERT INTO clips (type, content, title, workspace_id) VALUES ('image', NULL, 'Image 800x600', ${ws});
      CREATE TRIGGER clips_au AFTER UPDATE ON clips BEGIN
        INSERT INTO clips_fts(clips_fts, rowid, title, content, tags, source)
        VALUES ('delete', old.id, old.title, CASE WHEN old.type = 'image' THEN '' ELSE old.content END, old.tags, old.source);
        INSERT INTO clips_fts(rowid, title, content, tags, source)
        VALUES (new.id, new.title, CASE WHEN new.type = 'image' THEN '' ELSE new.content END, new.tags, new.source);
      END;
      UPDATE clips SET category = NULL, category_v = 0;
      ALTER TABLE clips DROP COLUMN copy_times;
      DROP INDEX idx_clips_day_counts;
      CREATE INDEX idx_clips_day_category
        ON clips(workspace_id, deleted_at, is_archived, year, month, day, category);
      CREATE INDEX idx_clips_search
        ON clips(workspace_id, board_id, deleted_at, is_archived, content, title, tags);
      DELETE FROM schema_version WHERE version >= 6;
    `);
    db.close();

    const db2 = new ClipDatabase(p, path.join(TMP, "v5-storage"));
    const trig = db2.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'clips_au'").get().sql;
    ok("update trigger now fires only on indexed columns", /AFTER\s+UPDATE\s+OF/i.test(trig));
    const missing = db2.db.prepare("SELECT COUNT(*) n FROM clips WHERE category IS NULL OR category_v <> ?").get(CLASSIFIER_VERSION).n;
    ok("every clip got a category", missing === 0, `${missing} missing`);
    ok("schema versions 6 to 12 recorded",
       db2.db.prepare("SELECT COUNT(*) n FROM schema_version WHERE version BETWEEN 6 AND 12").get().n === 7);
    ok("clips from before copy times were kept count as copied once",
       db2.searchClips({ query: "tests", workspaceId: ws })[0].copy_times === null);
    const indexes = (d) => d.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name").all().map((r) => r.name).join(", ");
    const now = fresh("now");
    ok("older indexes are gone, and only those of a new database are left", indexes(db2) === indexes(now), indexes(db2));
    now.close();

    // Search still follows edits after the trigger change -- and a star does
    // not duplicate the clip in the index.
    const id = db2.searchClips({ query: "tests", workspaceId: ws })[0].id;
    db2.updateClip(id, { is_starred: 1 });
    ok("a starred clip is found once", db2.searchClips({ query: "tests", workspaceId: ws }).length === 1);
    db2.updateClip(id, { title: "zebracorn" });
    ok("a title edit is searchable", db2.searchClips({ query: "zebracorn", workspaceId: ws }).length === 1);

    // The text read from an image, one that was there before the migration included.
    const find = (query) => db2.searchClips({ query, workspaceId: ws }).map((c) => c.id).join();
    const image = db2.searchClips({ query: "800x600", workspaceId: ws })[0].id;
    db2.updateClip(image, { image_text: "boarding quokka gate" });
    ok("an image is found by the text read from it", find("quokka") === String(image) && find("800x600") === String(image));
    db2.updateClip(image, { image_text: "boarding wombat gate" });
    ok("and by that text as corrected, not as it was", find("wombat") === String(image) && find("quokka") === "");
    ok("a search that fts5 cannot read finds it too", (() => {
      const real = db2.db.prepare.bind(db2.db);
      db2.db.prepare = (sql) => { if (/MATCH/.test(sql)) throw new Error("malformed MATCH"); return real(sql); };
      try { return find("wombat") === String(image); } finally { db2.db.prepare = real; }
    })());
    db2.deleteClips([image]);
    db2.emptyTrash({ workspaceId: ws });
    db2.db.exec("INSERT INTO clips_fts(clips_fts, rank) VALUES ('integrity-check', 0)");
    ok("deleted for good, its words leave the search index",
       db2.db.prepare("SELECT COUNT(*) n FROM clips_fts WHERE clips_fts MATCH 'wombat OR quokka'").get().n === 0);
    db2.close();
  }

  // ── 4. Day counts and day loading ─────────────────────────────────────────
  console.log("\n-- per-day queries --");
  {
    const db = fresh("days");
    const ws = db.listWorkspaces()[0].id;
    const plan = [[3, 9, "text", "a note about lunch plans for the team today"], [3, 9, "code", "const a = 1;\nlet b = a + 2;"],
                  [3, 14, "url", "https://example.com"], [4, 10, "text", "hi"], [7, 22, "code", "SELECT 1 FROM t WHERE x = 2;"]];
    for (const [day, hour, type, content] of plan) {
      const c = db.addClip({ type, content, workspace_id: ws });
      at(db, c.id, new Date(2026, 5, day, hour, 30));
    }
    const rows = db.getDayCounts({ workspaceId: ws });
    const byDay = {};
    for (const r of rows) byDay[r.day] = (byDay[r.day] || 0) + r.n;
    ok("counts per day", byDay[3] === 3 && byDay[4] === 1 && byDay[7] === 1, JSON.stringify(byDay));
    ok("counts split by category", rows.filter((r) => r.day === 3).length === 3);
    ok("first/last time of the day", rows.every((r) => r.t0 <= r.t1));

    const res = db.getClipsForDays({ workspaceId: ws, days: [{ year: 2026, month: 6, day: 3 }, { year: 2026, month: 6, day: 7 }] });
    ok("whole days come back, in order", res.length === 2 && res[0].clips.length === 3 && res[1].clips.length === 1 &&
       res[0].clips.every((c, i, a) => i === 0 || c.created_at >= a[i - 1].created_at));
    ok("full text is included", res[0].clips.some((c) => c.content === "const a = 1;\nlet b = a + 2;"));

    const before = rows.find((r) => r.day === 4);
    const id = res[0].clips[0].id;
    db.deleteClips([id]);
    const after = db.getDayCounts({ workspaceId: ws }).filter((r) => r.day === 3).reduce((s, r) => s + r.n, 0);
    ok("trashing a clip changes its day's count", after === 2);
    ok("trash filter sees it", db.getDayCounts({ workspaceId: ws, filter: "trash" }).some((r) => r.day === 3));
    void before;

    // Both run constantly: the counts after every copy, a day's clips for
    // every day that scrolls into view.
    const counts = plansOf(db, () => db.getDayCounts({ workspaceId: ws }));
    ok("day counts are answered from an index alone",
       counts.length === 1 && /COVERING INDEX idx_clips_day_counts/.test(counts[0]), counts.join(" || "));
    for (const filter of ["starred", "pinned", "archived", "all"]) {
      const p = plansOf(db, () => db.getDayCounts({ workspaceId: ws, filter }));
      ok(`and under the ${filter} filter`, p.length === 1 && /COVERING INDEX/.test(p[0]), p.join(" || "));
    }
    for (const filter of ["active", "starred", "pinned", "archived", "all"]) {
      const p = plansOf(db, () => db.getClipsForDays({ workspaceId: ws, filter, days: [{ year: 2026, month: 6, day: 3 }] }));
      ok(`a day's clips are found by their day (${filter})`, p.length === 2 && p.every((x) => /day=\?/.test(x)), p.join(" || "));
    }
    db.close();
  }

  // ── 5. Storage figures ────────────────────────────────────────────────────
  console.log("\n-- storage figures --");
  {
    const db = fresh("stats");
    const ws = db.listWorkspaces()[0].id;
    db.addClip({ type: "text", content: "first note", workspace_id: ws });
    db.addClip({ type: "image", content: null, workspace_id: ws, file_size_bytes: 1000 });
    db.addClip({ type: "image", content: null, workspace_id: ws, file_size_bytes: 500 });
    const gone = db.addClip({ type: "image", content: null, workspace_id: ws, file_size_bytes: 9999 });
    db.deleteClips([gone.id]);

    const s = db.getStorageStats();
    ok("storage figures count clips and images, and leave out Trash",
       s.clips === 3 && s.images === 2 && s.imageBytes === 1500 && s.dbBytes > 0, JSON.stringify(s));
    const statPlans = plansOf(db, () => db.getStorageStats());
    ok("storage figures are answered from an index alone",
       statPlans.length === 1 && /COVERING INDEX/.test(statPlans[0]), statPlans.join(" || "));
    db.close();
  }

  // ── 5a. The newest clips, for quick paste ─────────────────────────────────
  console.log("\n-- the newest clips --");
  {
    const db = fresh("recent");
    const ws = db.listWorkspaces()[0].id;
    const other = db.db.prepare("INSERT INTO workspaces (name, slug) VALUES ('Other', 'other')").run().lastInsertRowid;
    const add = (content, at, workspace_id = ws) => {
      const { id } = db.addClip({ type: "text", content, workspace_id });
      db.db.prepare("UPDATE clips SET created_at = ? WHERE id = ?").run(at, id);
      return id;
    };
    const again = add("copied again later", 5000), old = add("old", 1000), elsewhere = add("in another workspace", 4000, other);
    const gone = add("in Trash", 6000), away = add("archived", 6001);
    db.deleteClips([gone]);
    db.updateClip(away, { is_archived: 1 });
    for (let i = 0; i < 500; i++) add("filler " + i, 10 + i);
    const got = db.recentClips(3).map((c) => c.id);
    ok("newest first by the time copied, from every workspace, without Trash and the archive", got.join() === [again, elsewhere, old].join(), got.join());
    const plan = plansOf(db, () => db.recentClips(3));
    ok("read from their index, without sorting the history", plan.some((p) => /idx_clips_recent/.test(p)) && !plan.some((p) => /USE TEMP B-TREE FOR ORDER BY/.test(p)), plan.join(" || "));
    ok("a search can be limited", db.searchClips({ query: "filler", limit: 7 }).length === 7);
    db.close();
  }

  // ── 5b. One card per text per day ─────────────────────────────────────────
  // The clock is set, not read: near midnight "a minute ago" is another day.
  console.log("\n-- one card per text per day --");
  {
    const db = fresh("repeats");
    const ws = db.listWorkspaces()[0].id;
    const RealDate = Date;
    let clock = new RealDate(2026, 5, 10, 9, 15, 0).getTime();
    global.Date = class extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(clock); }
      static now() { return clock; }
    };
    try {
      const set = (day, h, m, s = 0) => { clock = new RealDate(2026, 5, day, h, m, s).getTime(); };
      const secs = () => Math.floor(clock / 1000);
      const copy = (content, o = {}) => db.addTextCopy({ type: "text", content, workspace_id: ws, ...o });
      const cards = (day) => db.getClipsForDays({ workspaceId: ws, days: [{ year: 2026, month: 6, day }] })[0].clips;
      const sig = () => JSON.stringify(db.getDayCounts({ workspaceId: ws }).map((r) => [r.n, r.t1, r.v, r.dv, r.ts]));

      const first = copy("same words");
      const t1 = secs();
      ok("a text copied once has no list of times", first.copy_times === null);
      set(10, 9, 15, 2);
      ok("the same text again within 3 seconds is the same copy", copy("same words") === null && cards(10).length === 1);

      db.updateClip(first.id, { is_starred: 1, is_pinned: 1, title: "kept" });
      set(10, 11, 0);
      copy("something between");
      set(10, 14, 30);
      const t2 = secs();
      const before = sig();
      const second = copy("same words");
      ok("copied again that day it is the same card, moved to the new time",
         second.id === first.id && second.created_at === t2 && second.hour === 14 && cards(10).length === 2);
      ok("in the order of the last copy", cards(10).map((c) => c.content).join() === "something between,same words");
      ok("with every time it was copied", JSON.stringify(second.copy_times) === JSON.stringify([t1, t2]));
      ok("and its star, pin and title", second.is_starred === 1 && second.is_pinned === 1 && second.title === "kept");
      ok("the day is seen to have changed", sig() !== before);

      // Two different texts copied again in one second: the newest time and
      // the count stay the same, and the canvas must still notice the second.
      const mid = sig();
      copy("something between");
      ok("also when another card moved in that same second", sig() !== mid);

      set(10, 18, 5);
      ok("a third copy is counted too", copy("same words").copy_times.length === 3);
      ok("it is found once by search", db.searchClips({ query: "same", workspaceId: ws }).length === 1);
      ok("a text that differs by one space is another card",
         copy("same words ").id !== first.id && cards(10).length === 3);
      ok("so is the same text in another workspace",
         copy("same words", { workspace_id: addWorkspace(db, "Other") }).id !== first.id);

      set(11, 0, 1);
      const next = copy("same words");
      ok("the next day it is a new card, and the day before keeps its own",
         next.id !== first.id && next.copy_times === null && cards(10).length === 3 && cards(11).length === 1);

      db.deleteClips([next.id]);
      set(11, 8, 0);
      const anew = copy("same words");
      ok("a card in Trash stays there: the next copy is a new card", anew.id !== next.id && !anew.deleted_at);
      db.updateClip(anew.id, { is_archived: 1 });
      set(11, 8, 30);
      ok("and so does an archived one", copy("same words").id !== anew.id && cards(11).length === 1);

      const plan = plansOf(db, () => db.findTextOfDay(ws, "text", "same words", new Date()));
      ok("the card is looked for among that day's clips only",
         plan.length === 1 && /day=\?/.test(plan[0]), plan.join(" || "));
    } finally {
      global.Date = RealDate;
    }
    db.close();
  }

  // ── 6. Stored images ──────────────────────────────────────────────────────
  console.log("\n-- stored images --");
  {
    const db = fresh("images");
    const ws = db.listWorkspaces()[0].id;
    const store = path.join(TMP, "images-storage");
    const on = (rel) => fs.existsSync(path.join(store, rel));
    const put = (rel) => {
      fs.mkdirSync(path.dirname(path.join(store, rel)), { recursive: true });
      fs.writeFileSync(path.join(store, rel), "x");
    };
    const image = (hash, rel, thumb) => db.addClip({
      type: "image", content: null, workspace_id: ws, asset_hash: hash,
      asset_path: rel, thumbnail_path: thumb, file_size_bytes: 10,
    });
    for (const rel of ["images/a.png", "thumbs/a.png", "images/b.png"]) put(rel);
    const a1 = image("hash-a", "images/a.png", "thumbs/a.png");
    const a2 = image("hash-a", "images/a.png", "thumbs/a.png");
    const b = image("hash-b", "images/b.png", null);

    const twin = db.findImageByHash("hash-a");
    ok("a stored picture is found by its pixels",
       !!twin && twin.asset_path === "images/a.png" && twin.thumbnail_path === "thumbs/a.png", JSON.stringify(twin));
    ok("an unknown picture is not", db.findImageByHash("hash-z") === null);
    const twinPlan = plansOf(db, () => db.findImageByHash("hash-a"));
    ok("found through the hash index", /idx_clips_asset_hash/.test(twinPlan[0]), twinPlan[0]);

    const sig = () => JSON.stringify(db.getDayCounts({ workspaceId: ws }).map((r) => [r.n, r.v, r.dv]));
    const before = sig();
    const next = db.nextImageWithoutThumbnail();
    ok("the image with no thumbnail yet is next in line", !!next && next.id === b.id);
    const todoPlan = plansOf(db, () => db.nextImageWithoutThumbnail());
    ok("found through the to-do index", /idx_clips_thumb_todo/.test(todoPlan[0]), todoPlan[0]);
    db.setThumbnail(b.id, "");
    ok("once decided -- even as 'needs none' -- it is not", db.nextImageWithoutThumbnail() === null);
    ok("recording a thumbnail does not mark the day as changed", sig() === before);

    db.deleteClips([a1.id, b.id]);
    db.emptyTrash({ workspaceId: ws });
    ok("emptying Trash keeps a picture another clip still uses",
       on("images/a.png") && on("thumbs/a.png") && !on("images/b.png") && !db.getClipById(a1.id) && !db.getClipById(b.id));
    db.deleteClips([a2.id]);
    db.emptyTrash({ workspaceId: ws });
    ok("and removes it with the last clip that used it", !on("images/a.png") && !on("thumbs/a.png"));
    db.close();
  }

  // ── 7. Search stays bounded on a broad query ──────────────────────────────
  console.log("\n-- search --");
  {
    const db = fresh("search");
    const ws = db.listWorkspaces()[0].id;
    const extra = 300;
    const ids = [];
    db.db.transaction(() => {
      ids.push(db.addClip({ type: "text", content: "plain note with a rareword in it", workspace_id: ws }).id);
      for (let i = 0; i < SEARCH_RECENT_MATCHES + extra; i++) {
        ids.push(db.addClip({ type: "text", content: "plain note number " + i, workspace_id: ws }).id);
      }
    })();
    const floor = ids[ids.length - SEARCH_RECENT_MATCHES]; // the oldest of the newest matches

    const rare = db.searchClips({ query: "rareword", workspaceId: ws });
    ok("a query with few matches is ranked in full: the oldest clip is found", rare.length === 1 && rare[0].id === ids[0]);

    const broad = db.searchClips({ query: "plain", workspaceId: ws });
    ok("a query matching more than " + SEARCH_RECENT_MATCHES + " clips still fills the list", broad.length === 200);
    ok("and is ranked among the newest " + SEARCH_RECENT_MATCHES + " of them", broad.every((c) => c.id >= floor),
       `ids ${Math.min(...broad.map((c) => c.id))}..${Math.max(...broad.map((c) => c.id))}, floor ${floor}`);
    const prefix = db.searchClips({ query: "pl", workspaceId: ws });
    ok("so does a prefix typed so far", prefix.length === 200 && prefix.every((c) => c.id >= floor));

    // The newest matches go to Trash: the list must be filled from older ones.
    db.deleteClips(ids.filter((id) => id >= floor));
    const older = db.searchClips({ query: "plain", workspaceId: ws });
    ok("when the newest matches are in Trash, older ones are found instead",
       older.length === 200 && older.every((c) => c.id < floor), `${older.length} results`);
    ok("a word that is only the name of where clips come from finds nothing",
       db.searchClips({ query: "clipboard", workspaceId: ws }).length === 0);
    ok("a malformed query is answered, not thrown", Array.isArray(db.searchClips({ query: '"', workspaceId: ws })));
    db.close();
  }

  // ── 8. From the clipboard to the database ─────────────────────────────────
  // The watcher and the database each have a say in what a repeated copy is.
  // This runs them together, wired as main.js wires them.
  console.log("\n-- from the clipboard to the database --");
  {
    const db = fresh("capture");
    const store = path.join(TMP, "capture-storage");
    const ws = db.listWorkspaces()[0].id;
    const cb = fakeClipboard();
    const w = new ClipboardWatcher({
      clipboard: cb, decodeImage, sequence: () => cb.seq, owned: () => cb.owned, from: () => cb.from(),
      onText: (text) => { db.addTextCopy({ type: "text", content: text, workspace_id: ws }); },
      onImage: async (img, hash, png) => { await storeImage({ db, storageDir: store, img, hash, png, workspaceId: ws }); },
    });
    await w.tick();
    const copy = async (what) => { if (typeof what === "string") cb.copyText(what); else cb.copyImage(...what); await w.tick(); };
    // Moves every copy so far back, but never into yesterday.
    const later = () => {
      const now = new Date();
      const today = Math.floor((now - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 1000);
      db.db.prepare("UPDATE clips SET created_at = created_at - ?").run(Math.min(10, today));
    };
    const rows = (where, ...args) => db.db.prepare("SELECT * FROM clips WHERE " + where).all(...args);
    const kept = (text) => rows("content = ? AND deleted_at IS NULL", text);
    const times = (row) => (row.copy_times ? JSON.parse(row.copy_times).length : 1);
    const remove = (row) => { db.deleteClips([row.id]); w.clipsDeleted(); };

    await copy("twice in a row"); later(); await copy("twice in a row");
    ok("the same text copied twice in a row is one card, copied twice",
       kept("twice in a row").length === 1 && times(kept("twice in a row")[0]) === 2);
    later(); cb.ownerCloses(); await w.tick();
    ok("closing the program it came from does not count as a third", times(kept("twice in a row")[0]) === 2);

    await copy("written twice"); await copy("written twice");
    ok("a program that writes one copy to the clipboard twice counts once", times(kept("written twice")[0]) === 1);

    await copy("deleted by mistake");
    remove(kept("deleted by mistake")[0]);
    await w.tick();
    ok("a deleted card stays deleted", kept("deleted by mistake").length === 0);
    await copy("deleted by mistake");
    ok("copying its text again makes a new card", kept("deleted by mistake").length === 1);

    await copy([30, 20, 6]);
    const pictures = () => rows("type = 'image' AND deleted_at IS NULL");
    remove(pictures()[0]);
    await copy([30, 20, 6]);
    ok("so does copying a deleted picture again", pictures().length === 1);

    // Saving fails for a while: another program holds the database, say.
    const quiet = [console.error, console.log];
    const files = () => fs.readdirSync(store, { recursive: true }).filter((f) => String(f).endsWith(".png")).length;
    const before = files();
    db.addClip = () => { throw new Error("database is locked"); };
    console.error = console.log = () => {};
    try {
      await copy([31, 21, 8]); await w.tick(); await w.tick();
    } finally { [console.error, console.log] = quiet; }
    ok("a picture that cannot be recorded leaves no files behind", files() === before, `${before} files, then ${files()}`);
    delete db.addClip;
    console.log = () => {};
    try { await w.tick(); await w.tick(); } finally { console.log = quiet[1]; }
    ok("and is saved, once, when it can be", pictures().length === 2 && files() === before + 1);
    db.close();
  }

  // ── 9. Where a copy came from, and forgetting the last few minutes ────────
  console.log("\n-- programs --");
  {
    const db = fresh("programs");
    const ws = db.listWorkspaces()[0].id;
    const copy = (content, source) => db.addTextCopy({ type: "text", content, source, workspace_id: ws });
    ok("a clip remembers its program", copy("one", "chrome.exe").source === "chrome.exe");
    ok("one whose program is not known says so", copy("two", null).source === "clipboard");
    const card = copy("three", "chrome.exe");
    db.db.prepare("UPDATE clips SET created_at = created_at - 60 WHERE id = ?").run(card.id);
    ok("text copied again elsewhere has the newer program", copy("three", "Code.exe").source === "Code.exe");
    ok("and is still found by search", db.searchClips({ query: "three", workspaceId: ws }).length === 1);
    db.db.prepare("UPDATE clips SET created_at = created_at - 60 WHERE id = ?").run(card.id);
    ok("not knowing the program does not erase the one known", copy("three", null).source === "Code.exe");
    ok("a program's name is not search text", db.searchClips({ query: "chrome", workspaceId: ws }).length === 0);
    ok("the programs copied from lately are listed once each, newest first",
       db.recentPrograms().join() === "Code.exe,chrome.exe", db.recentPrograms().join());
    db.close();
  }

  console.log("\n-- forgetting --");
  {
    const db = fresh("forget", null); // not encrypted, to see what is left in the file
    const store = path.join(TMP, "forget-storage");
    const ws = db.listWorkspaces()[0].id;
    const other = addWorkspace(db, "Office");
    // Noon, so that "earlier today" is never yesterday.
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    const mins = (n) => new Date(noon.getTime() + n * 60000);
    const secs = (n) => Math.floor(mins(n).getTime() / 1000);
    const add = (content, minute, o = {}) => {
      const c = db.addClip({ type: "text", content, workspace_id: ws, ...o });
      at(db, c.id, mins(minute));
      return c.id;
    };
    const has = (id) => db.getClipById(id);
    // In the file, or in the log beside it that writes go to first.
    const inFiles = (text) => ["", "-wal"].some((s) => {
      const f = path.join(TMP, "forget.db" + s);
      return fs.existsSync(f) && fs.readFileSync(f).includes(text);
    });
    const picture = (hash) => {
      const rel = `images/${hash}.png`;
      fs.mkdirSync(path.join(store, "images"), { recursive: true });
      fs.writeFileSync(path.join(store, rel), "png");
      return { type: "image", content: null, asset_path: rel, asset_hash: hash, thumbnail_path: "" };
    };
    const isFile = (hash) => fs.existsSync(path.join(store, "images", hash + ".png"));

    for (let i = 0; i < 400; i++) add("filler " + i + " lorem ipsum ".repeat(i % 40), -200);
    const before = add("an hour ago", -60);
    const secret = "zebraquux9secret";
    const gone = [add(secret + " " + (secret + " pad ").repeat(300), -3), add("in another workspace", -2, { workspace_id: other })];
    const trashed = add("copied, then thrown away", -4);
    db.deleteClips([trashed]);
    const starred = add("starred", -1); db.updateClip(starred, { is_starred: 1 });
    const pinned = add("pinned", -1); db.updateClip(pinned, { is_pinned: 1 });
    const named = add("named", -1); db.updateClip(named, { title: "a name" });
    const shared = picture("shared"), alone = picture("alone");
    const oldPicture = add(null, -50, shared);
    const newPictures = [add(null, -5, shared), add(null, -5, { ...alone, title: "Image 640x480" })];
    const thrice = add("copied three times", -1);
    db.db.prepare("UPDATE clips SET copy_times = ? WHERE id = ?").run(JSON.stringify([secs(-90), secs(-30), secs(-1)]), thrice);
    const twice = add("copied twice", -1);
    db.db.prepare("UPDATE clips SET copy_times = ? WHERE id = ?").run(JSON.stringify([secs(-90), secs(-1)]), twice);
    ok("(the text to forget is in the file to begin with)", inFiles(secret));

    const plan = db.copiedSince(secs(-10));
    const done = db.forgetSince(secs(-10));
    ok("it says beforehand what it will do", plan.ids.length === done.length && plan.kept === 3, JSON.stringify({ n: plan.ids.length, kept: plan.kept }));
    ok("clips of the last minutes are gone, in every workspace and from Trash",
       [...gone, trashed, ...newPictures].every((id) => !has(id)));
    ok("older ones, and starred, pinned or named ones, are kept", [before, oldPicture, starred, pinned, named].every(has));
    ok("a picture's file goes with it, unless an older clip has the same picture", !isFile("alone") && isFile("shared"));
    const t3 = has(thrice), t2 = has(twice);
    ok("a text also copied earlier that day goes back to then",
       t3.created_at === secs(-30) && t3.hour === mins(-30).getHours() && t3.copy_times.join() === [secs(-90), secs(-30)].join() &&
       t2.created_at === secs(-90) && t2.copy_times === null);
    ok("nothing of it is left in the database file", !inFiles(secret) && !inFiles("quux9secret"));
    ok("and nothing more is forgotten the second time", db.forgetSince(secs(-10)).length === 0);

    const trash = "vexillum7trash";
    db.deleteClips([add(trash + " " + (trash + " pad ").repeat(300), -100)]);
    db.emptyTrash({ workspaceId: ws });
    ok("Empty trash leaves nothing in the file either", !inFiles(trash) && !inFiles("illum7trash"));
    ok("the database and its search index are sound", db.db.pragma("integrity_check")[0].integrity_check === "ok" &&
       (db.db.exec("INSERT INTO clips_fts(clips_fts) VALUES ('integrity-check')"), true) &&
       db.searchClips({ query: "an hour ago", workspaceId: ws }).length === 1);
    db.close();
  }

  // ── 10. Optional: a copy of the real database ──────────────────────────────
  if (process.argv.includes("--live")) {
    console.log("\n-- a copy of your database --");
    const copy = path.join(TMP, "live-copy.db");
    const key = liveCopy(copy);
    if (key === undefined) {
      info("no database at " + LIVE);
    } else {
      const t0 = Date.now();
      const db = new ClipDatabase(copy, path.join(TMP, "live-storage"), key);
      const ms = Date.now() - t0;
      const total = db.db.prepare("SELECT COUNT(*) n FROM clips").get().n;
      const cats = db.db.prepare("SELECT category, COUNT(*) n FROM clips GROUP BY category ORDER BY n DESC").all();
      info(`${total} clips migrated in ${ms} ms: ` + cats.map((c) => `${c.category} ${c.n}`).join(", "));
      const sample = db.db.prepare("SELECT id, type, content, category FROM clips ORDER BY RANDOM() LIMIT 300").all();
      const disagree = sample.filter((r) => r.category !== categorize(r)).length;
      ok("stored categories match the classifier", disagree === 0, `${disagree}/${sample.length} disagree`);
      const days = db.getDayCounts({});
      const sum = days.reduce((s, r) => s + r.n, 0);
      const active = db.db.prepare("SELECT COUNT(*) n FROM clips WHERE deleted_at IS NULL AND is_archived = 0").get().n;
      ok("day counts add up to the active clips", sum === active, `${sum} vs ${active}`);
      db.close();
    }
  }
}

function finish() {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  return failures ? 1 : 0;
}

// Runs as an Electron app (npm run test:db) or under ELECTRON_RUN_AS_NODE.
const electron = require("electron");
if (electron && electron.app) {
  electron.app.whenReady().then(check).then((code) => electron.app.exit(code));
} else {
  check().then((code) => process.exit(code));
}

async function check() {
  try {
    await run();
    return finish();
  } catch (err) {
    console.error(err);
    return 1;
  }
}
