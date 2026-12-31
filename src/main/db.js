// ─── src/main/db.js ──────────────────────────────────────────────────────────
// SQLite data layer for ClipCanvas, on better-sqlite3 (synchronous by design --
// every call here runs in the main process and finishes before it returns), in
// the build of it that can encrypt the file. Where the key comes from, and how
// an unencrypted database becomes an encrypted one, is in vault.js.
//
// Migrations are additive (see migrate), so a database made by any earlier
// version opens in place. test/verify-db.js checks this class.
//
// TWO THINGS THAT BITE IF YOU FORGET THEM
//
// 1. created_at / updated_at / deleted_at are INTEGER UNIX **SECONDS**
//    (strftime('%s','now')), not milliseconds and not ISO strings. Passing one
//    to `new Date()` without multiplying dates everything to 1970.
//
// 2. clips_fts is an EXTERNAL-CONTENT fts5 table (content='clips'). Its rows
//    are maintained by the clips_ai/au/ad triggers, so never write to it
//    directly -- and image clips are indexed with an empty body on purpose, to
//    keep base64 payloads out of the search index.
//
// AND ONE THAT ONLY BITES ONCE THE HISTORY IS LARGE
//
// 3. Most columns sit AFTER `content` in a row. To read one of them from the
//    table SQLite walks that clip's text first, overflow pages and all, so a
//    query that touches every clip reads the whole database. Anything that
//    runs on every copy or every frame must be answered from an index that
//    holds all the columns it reads, or must look at a handful of rows.
//    Measured at 30,000 clips (136 MB): 300-1,700 ms from the table, 2-20 ms
//    the other way. See getDayCounts, getClipsForDays, findTextOfDay
//    and getStorageStats.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3-multiple-ciphers");
const { categorize, CLASSIFIER_VERSION } = require("./classifyText");
const { isImportant } = require("../renderer/canvas/important");

const SCHEMA_VERSION = 13;
const SEARCH_LIMIT_MAX = 200;       // results per search
const SEARCH_RECENT_MATCHES = 1000; // a query matching more clips than this is ranked among its newest
const DAY_REQUEST_MAX_DAYS = 400;     // days per getClipsForDays call
const DAY_REQUEST_MAX_CLIPS = 20000;  // clips per getClipsForDays call
const RECENT_CLIPS = 500;             // clips recentPrograms looks back over
const SAME_COPY_SECONDS = 3;          // the same text again this soon is one copy: some apps write the clipboard twice

// A workspace's colour until its owner picks one: by its id, so it stays.
const COLORS = ["#6fa8dc", "#39d98a", "#e5b454", "#b08bd9", "#e06c75", "#4fc1c9", "#e28bb3", "#a3b86c"];
const WORKSPACE_NAME_MAX = 40;

// clips.source when it is not known which program a copy came from: the
// column's default, and what every clip saved before programs were recorded has.
const UNKNOWN_SOURCE = "clipboard";

// What keeps the search index in step with the clips. An image is found by the
// text read from it (ocr.js), never by its content: old versions kept the
// picture itself there.
const ftsRow = (r) => `${r}.id, ${r}.title,
  CASE WHEN ${r}.type = 'image' THEN COALESCE(${r}.image_text, '') ELSE ${r}.content END, ${r}.tags, ${r}.source`;
const FTS_IN = `INSERT INTO clips_fts(rowid, title, content, tags, source) VALUES (${ftsRow("new")});`;
const FTS_OUT = `INSERT INTO clips_fts(clips_fts, rowid, title, content, tags, source) VALUES ('delete', ${ftsRow("old")});`;
// The update one only on the columns the index reads: an unqualified AFTER
// UPDATE fires on every star, pin, archive and category write, and takes the
// clip's whole text out of the index and puts it back.
const FTS_TRIGGERS = `
  DROP TRIGGER IF EXISTS clips_ai;
  DROP TRIGGER IF EXISTS clips_ad;
  DROP TRIGGER IF EXISTS clips_au;
  CREATE TRIGGER clips_ai AFTER INSERT ON clips BEGIN ${FTS_IN} END;
  CREATE TRIGGER clips_ad AFTER DELETE ON clips BEGIN ${FTS_OUT} END;
  CREATE TRIGGER clips_au AFTER UPDATE OF title, content, tags, source, type, image_text ON clips
    BEGIN ${FTS_OUT} ${FTS_IN} END;`;

class ClipDatabase {
  /**
   * @param {string} dbPath   full path to clipcanvas.db
   * @param {string} storageDir  root for image/file assets (asset_path is
   *                             stored relative to it)
   * @param {Buffer|null} key  dbkey.databaseKey(), or null for an unencrypted file
   */
  constructor(dbPath, storageDir, key = null) {
    this.dbPath = dbPath;
    this.storageDir = storageDir;

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });

    this.open(key);
    this.migrate();
    this.seed();
  }

  /** Throws SQLITE_NOTADB when `key` is not the file's. */
  open(key) {
    this.db = openFile(this.dbPath, key);
    this.encrypted = !!key;
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("secure_delete = ON"); // see eraseClips
    this.db.pragma("temp_store = MEMORY"); // a temporary file would not be encrypted
  }

  close() { try { this.db.close(); } catch (_) {} }

  // ── Migrations ─────────────────────────────────────────────────────────────
  // Additive only, exactly as the README describes: CREATE TABLE IF NOT EXISTS,
  // ALTER TABLE ... ADD COLUMN guarded by a column probe, and default seeding.
  // An existing install must come through this untouched.
  migrate() {
    const db = this.db;

    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        migrated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
      );

      CREATE TABLE IF NOT EXISTS boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
        UNIQUE (workspace_id, name)
      );

      CREATE TABLE IF NOT EXISTS clips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        content TEXT,
        title TEXT DEFAULT NULL,
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        source TEXT DEFAULT 'clipboard',
        tags TEXT DEFAULT '[]',
        workspace_id INTEGER,
        board_id INTEGER DEFAULT NULL,
        is_starred INTEGER NOT NULL DEFAULT 0,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        deleted_at INTEGER DEFAULT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now')),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
        FOREIGN KEY (board_id) REFERENCES boards(id) ON DELETE SET NULL
      );
    `);

    // Columns added by later migrations on existing installs.
    const addColumn = (table, column, decl) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
      }
    };
    addColumn("clips", "asset_path", "TEXT DEFAULT NULL");
    addColumn("clips", "asset_hash", "TEXT DEFAULT NULL");
    addColumn("clips", "thumbnail_path", "TEXT DEFAULT NULL");
    addColumn("clips", "year", "INTEGER DEFAULT NULL");
    addColumn("clips", "month", "INTEGER DEFAULT NULL");
    addColumn("clips", "day", "INTEGER DEFAULT NULL");
    addColumn("clips", "hour", "INTEGER DEFAULT NULL");
    // v6: the canvas category ("js", "prose", ...), and the classifier version
    // that produced it -- see backfillCategories().
    addColumn("clips", "category", "TEXT DEFAULT NULL");
    addColumn("clips", "category_v", "INTEGER NOT NULL DEFAULT 0");
    // v9: every time this text was copied that day, as a JSON array of Unix
    // seconds, oldest first. NULL: once, at created_at. See addTextCopy().
    addColumn("clips", "copy_times", "TEXT DEFAULT NULL");
    // v12: the text read from an image (ocr.js), as its owner corrected it.
    addColumn("clips", "image_text", "TEXT DEFAULT NULL");

    // v13: the colour its owner gave a workspace. NULL: one of COLORS.
    addColumn("workspaces", "color", "TEXT DEFAULT NULL");

    // idx_clips_day_counts holds every column getDayCounts reads, so the counts
    // never touch the table; its leading columns also find one day's clips.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_clips_storage
        ON clips(workspace_id, deleted_at, type, file_size_bytes, created_at);
      CREATE INDEX IF NOT EXISTS idx_clips_day_counts
        ON clips(workspace_id, deleted_at, is_archived, year, month, day,
                 category, type, created_at, updated_at);
    `);

    // Indexes of older versions that no query needs. Each one is written on
    // every copy, and idx_clips_search holds every clip's text a second time.
    for (const name of [
      "idx_boards_workspace", "idx_clips_canvas", "idx_clips_day_category", "idx_clips_range_query",
      "idx_clips_search", "idx_clips_starred", "idx_clips_time_hierarchy", "idx_clips_trash",
    ]) db.exec("DROP INDEX IF EXISTS " + name);

    // v8: stored images (images.js). Both are partial indexes, so they hold
    // image rows only: one finds a picture already stored by its pixels, the
    // other lists the images whose thumbnail has not been decided yet and
    // empties itself as they are.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_clips_asset_hash
        ON clips(asset_hash, asset_path, thumbnail_path) WHERE asset_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_clips_thumb_todo
        ON clips(id, asset_path)
        WHERE type = 'image' AND asset_path IS NOT NULL AND thumbnail_path IS NULL;
    `);

    // v8 as well: getDayCounts under the Starred and Pinned filters. Those two
    // columns are not in idx_clips_day_counts, so the counts fell back to the
    // table. Partial again -- only starred or pinned clips are in them.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_clips_starred_days
        ON clips(workspace_id, year, month, day, category, type,
                 created_at, updated_at, deleted_at, is_starred)
        WHERE is_starred = 1;
      CREATE INDEX IF NOT EXISTS idx_clips_pinned_days
        ON clips(workspace_id, year, month, day, category, type,
                 created_at, updated_at, deleted_at, is_pinned)
        WHERE is_pinned = 1;
    `);

    // v11: the newest clips of every workspace, for quick paste. Not by id: a
    // text copied again keeps its id and moves to the new time.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_clips_recent
        ON clips(created_at) WHERE deleted_at IS NULL AND is_archived = 0;
    `);

    this.migrateFts();
    this.eraseFromSearchIndex();
    this.backfillTimeColumns();
    this.backfillCategories();
    this.oneDefaultWorkspace();

    const have = db.prepare("SELECT version FROM schema_version WHERE version = ?");
    const mark = db.prepare("INSERT OR IGNORE INTO schema_version (version) VALUES (?)");
    for (let v = 1; v <= SCHEMA_VERSION; v++) if (!have.get(v)) mark.run(v);
  }

  /**
   * fts5 with content='clips' keeps no copy of the text: it indexes the base
   * table by rowid and the triggers keep it in step.
   */
  migrateFts() {
    const db = this.db;
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='clips_fts'")
      .get();
    if (exists) {
      // Databases from before v12 have triggers that do not know image_text,
      // and before v6 an update trigger on every column.
      const au = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='clips_au'").get();
      if (!au || !au.sql.includes("image_text")) db.transaction(() => db.exec(FTS_TRIGGERS))();
      return;
    }

    db.exec(`
      CREATE VIRTUAL TABLE clips_fts USING fts5(
        title, content, tags, source,
        content='clips', content_rowid='id'
      );
    `);
    db.exec(FTS_TRIGGERS);
    db.exec("INSERT INTO clips_fts(clips_fts) VALUES('rebuild')");
  }

  /**
   * Have fts5 take a deleted clip's words out of its index at once. Otherwise
   * it only notes that they are gone, and they stay readable in the file. The
   * setting is kept in the index itself, so it is written once.
   */
  eraseFromSearchIndex() {
    const set = this.db.prepare("SELECT v FROM clips_fts_config WHERE k = 'secure-delete'").get();
    if (!set || !set.v) this.db.exec("INSERT INTO clips_fts(clips_fts, rank) VALUES ('secure-delete', 1)");
  }

  /**
   * Store the canvas category of every clip whose stored one is missing or
   * came from an older classifier. Batched, so a large history is never held
   * in memory at once. On a normal startup it finds nothing, for the cost of
   * one table scan.
   */
  backfillCategories() {
    const pick = this.db.prepare(
      "SELECT id, type, content FROM clips WHERE category_v IS NOT ? ORDER BY id LIMIT 500"
    );
    const put = this.db.prepare("UPDATE clips SET category = ?, category_v = ? WHERE id = ?");
    for (;;) {
      const rows = pick.all(CLASSIFIER_VERSION);
      if (!rows.length) break;
      this.db.transaction(() => {
        for (const r of rows) put.run(categorize(r), CLASSIFIER_VERSION, r.id);
      })();
    }
  }

  /**
   * Exactly one default workspace: startup captures into it. If a database
   * has several marked default, the oldest keeps the flag.
   */
  oneDefaultWorkspace() {
    this.db.prepare(`
      UPDATE workspaces SET is_default = 0
       WHERE is_default = 1
         AND id <> (SELECT MIN(id) FROM workspaces WHERE is_default = 1)
    `).run();
  }

  seed() {
    const db = this.db;
    const count = db.prepare("SELECT COUNT(*) n FROM workspaces").get().n;
    if (count > 0) return;

    // One workspace, the default: new clips go to the default workspace.
    db.prepare("INSERT INTO workspaces (name, slug, is_default) VALUES (?, ?, ?)")
      .run("Personal", "personal", 1);
  }

  /** Several statements, all of them or none. */
  atOnce(fn) { return this.db.transaction(fn)(); }

  // ── Workspaces ─────────────────────────────────────────────────────────────
  listWorkspaces() {
    return this.db.prepare(`
      SELECT w.*,
             (SELECT COUNT(*) FROM clips c
               WHERE c.workspace_id = w.id AND c.deleted_at IS NULL) AS clip_count
        FROM workspaces w
       ORDER BY w.is_default DESC, w.name COLLATE NOCASE ASC
    `).all().map((w) => ({ ...w, color: w.color || COLORS[(w.id - 1) % COLORS.length] }));
  }

  /** `id`, or the default workspace's when there is none with it. Asked on every copy, so without the counts. */
  workspaceOrDefault(id) {
    return this.db.prepare("SELECT id FROM workspaces WHERE id = ? OR is_default = 1 ORDER BY id = ? DESC LIMIT 1").get(id, id).id;
  }

  /** @returns {number} its id. Throws, saying why, when the name will not do. */
  createWorkspace(name) {
    const clean = this.workspaceName(name);
    return this.db.prepare("INSERT INTO workspaces (name, slug) VALUES (?, ?)")
      .run(clean, clean.toLowerCase()).lastInsertRowid;
  }

  /** @param {{name?: string, color?: string}} patch */
  updateWorkspace(id, { name, color }) {
    if (name !== undefined) {
      const clean = this.workspaceName(name, id);
      this.db.prepare("UPDATE workspaces SET name = ?, slug = ? WHERE id = ?").run(clean, clean.toLowerCase(), id);
    }
    if (/^#[0-9a-f]{6}$/i.test(color || "")) this.db.prepare("UPDATE workspaces SET color = ? WHERE id = ?").run(color, id);
  }

  workspaceName(name, id = 0) {
    const clean = String(name).replace(/\s+/g, " ").trim().slice(0, WORKSPACE_NAME_MAX);
    if (!clean) throw new Error("A workspace needs a name.");
    if (this.db.prepare("SELECT 1 FROM workspaces WHERE (name = ? OR slug = ?) AND id <> ?").get(clean, clean, id)) {
      throw new Error(`There is already a workspace called ${clean}.`);
    }
    return clean;
  }

  /** What deleting it would concern: clips, how many of them important, and what is in its Trash. */
  workspaceContents(id) {
    const rows = this.db.prepare(
      "SELECT type, title, is_starred, is_pinned, deleted_at FROM clips WHERE workspace_id = ?").all(id);
    const clips = rows.filter((r) => !r.deleted_at);
    return { clips: clips.length, important: clips.filter(isImportant).length, trashed: rows.length - clips.length };
  }

  /** Its clips go to the default workspace, or with `trash` to that one's Trash. The default one stays. */
  deleteWorkspace(id, { trash = false } = {}) {
    this.atOnce(() => {
      this.db.prepare(`
        UPDATE clips SET workspace_id = (SELECT id FROM workspaces WHERE is_default = 1), board_id = NULL,
               updated_at = strftime('%s','now')${trash ? ", deleted_at = COALESCE(deleted_at, strftime('%s','now'))" : ""}
         WHERE workspace_id = ? AND workspace_id NOT IN (SELECT id FROM workspaces WHERE is_default = 1)
      `).run(id);
      this.db.prepare("DELETE FROM workspaces WHERE id = ? AND is_default = 0").run(id);
    });
  }

  // ── Reading clips ──────────────────────────────────────────────────────────
  /**
   * Shared WHERE condition, never empty. `filter` is one of:
   *   active (default) | starred | pinned | archived | trash | all
   */
  clipWhere(opts) {
    const where = [];
    const params = [];

    if (opts.workspaceId) { where.push("c.workspace_id = ?"); params.push(opts.workspaceId); }

    switch (opts.filter) {
      case "trash": where.push("c.deleted_at IS NOT NULL"); break;
      case "starred": where.push("c.deleted_at IS NULL AND c.is_starred = 1"); break;
      case "pinned": where.push("c.deleted_at IS NULL AND c.is_pinned = 1"); break;
      case "archived": where.push("c.deleted_at IS NULL AND c.is_archived = 1"); break;
      // Both values spelled out, or the index on days cannot be used past is_archived.
      case "all": where.push("c.deleted_at IS NULL AND c.is_archived IN (0, 1)"); break;
      default: where.push("c.deleted_at IS NULL AND c.is_archived = 0"); break;
    }
    return { sql: where.join(" AND "), params };
  }

  /**
   * Clip counts per calendar day and category -- all the Time Canvas needs to
   * draw the whole calendar without loading a single clip. `t0`/`t1` are the
   * first and last created_at of the day (Unix seconds); `v` and `dv` change
   * whenever a clip of that day is edited or trashed, and `ts` (the sum of the
   * created_at) when one moves to a later time, so the canvas can tell which
   * loaded days are stale.
   *
   * Runs after every capture. With the default filter it is answered from
   * idx_clips_day_counts alone; a column added here must be added there.
   */
  getDayCounts(opts) {
    const { sql, params } = this.clipWhere(opts);
    return this.db.prepare(`
      SELECT c.year AS year, c.month AS month, c.day AS day,
             COALESCE(c.category, c.type) AS category,
             COUNT(*) AS n,
             MIN(c.created_at) AS t0, MAX(c.created_at) AS t1, SUM(c.created_at) AS ts,
             MAX(COALESCE(c.updated_at, c.created_at)) AS v,
             MAX(c.deleted_at) AS dv
        FROM clips c WHERE ${sql} AND c.year IS NOT NULL
       GROUP BY c.year, c.month, c.day, category
    `).all(...params);
  }

  /**
   * Full clips for a list of calendar days: `opts.days` is [{year, month, day}].
   * Answers per day, and only whole days -- a day that would push the reply
   * past DAY_REQUEST_MAX_CLIPS is left out rather than half-loaded, and the
   * canvas asks for it again later.
   */
  getClipsForDays(opts) {
    const days = opts.days.slice(0, DAY_REQUEST_MAX_DAYS);
    const { sql, params } = this.clipWhere(opts);
    const count = this.db.prepare(
      `SELECT COUNT(*) AS n FROM clips c WHERE ${sql} AND c.year = ? AND c.month = ? AND c.day = ?`
    );
    const rows = this.db.prepare(`
      SELECT c.* FROM clips c WHERE ${sql} AND c.year = ? AND c.month = ? AND c.day = ?
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT ?
    `);

    const out = [];
    let budget = DAY_REQUEST_MAX_CLIPS;
    for (const { year, month, day } of days) {
      const n = count.get(...params, year, month, day).n;
      // One pathological day bigger than the whole budget still loads, capped,
      // so it can never be skipped forever.
      if (n > budget && out.length) continue;
      const clips = rows.all(...params, year, month, day, DAY_REQUEST_MAX_CLIPS).map(hydrate);
      out.push({ year, month, day, clips });
      budget -= clips.length;
    }
    return out;
  }

  /** The newest clips of every workspace, for quick paste. */
  recentClips(limit) {
    return this.db.prepare(`
      SELECT * FROM clips WHERE deleted_at IS NULL AND is_archived = 0
       ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(limit).map(hydrate);
  }

  getClipById(id) {
    const row = this.db.prepare("SELECT * FROM clips WHERE id = ?").get(id);
    return row ? hydrate(row) : null;
  }

  // ── Search ─────────────────────────────────────────────────────────────────
  /**
   * Full-text search, best matches first, at most `limit` of them.
   *
   * A broad query -- "t", "the" -- matches most of the history, and ranking
   * means scoring every match: a second per keystroke at 30,000 clips. So
   * when a query matches more than SEARCH_RECENT_MATCHES clips, only the
   * newest that many are ranked. A query that matches fewer is ranked in
   * full. Either way the cost does not grow with the history.
   */
  searchClips(opts) {
    const raw = opts.query.trim();
    if (!raw) return [];
    const { limit = SEARCH_LIMIT_MAX } = opts;
    const { sql, params } = this.clipWhere({ ...opts, filter: "all" });

    try {
      const match = ftsQuery(raw);
      // The id of the SEARCH_RECENT_MATCHES-th newest match, if there are that
      // many. fts5 walks matches in id order without scoring them, so this
      // stops early.
      const oldest = this.db.prepare(`
        SELECT rowid FROM clips_fts WHERE clips_fts MATCH ?
         ORDER BY rowid DESC LIMIT 1 OFFSET ${SEARCH_RECENT_MATCHES - 1}
      `).get(match);
      const ranked = this.db.prepare(`
        SELECT c.*, bm25(clips_fts) AS rank
          FROM clips_fts
          JOIN clips c ON c.id = clips_fts.rowid
         WHERE clips_fts MATCH ? AND clips_fts.rowid >= ?
           AND ${sql}
         ORDER BY rank
         LIMIT ?
      `);
      const from = oldest ? oldest.rowid : 0;
      const rows = ranked.all(match, from, ...params, limit);
      // The newest matches may mostly be in Trash or another workspace. If
      // the filters left too few, rank everything after all.
      const all = from > 0 && rows.length < limit
        ? ranked.all(match, 0, ...params, limit) : rows;
      return all.map(hydrate);
    } catch (err) {
      // A bare LIKE fallback, because fts5 MATCH throws on malformed queries
      // (an unbalanced quote, a lone NEAR) and a search box should never be
      // able to crash the app by what someone typed into it.
      const like = "%" + raw.replace(/[%_]/g, "") + "%";
      return this.db.prepare(`
        SELECT c.* FROM clips c
         WHERE ${sql}
           AND (c.content LIKE ? OR c.title LIKE ? OR c.tags LIKE ? OR c.image_text LIKE ?)
         ORDER BY c.created_at DESC
         LIMIT ?
      `).all(...params, like, like, like, like, limit).map(hydrate);
    }
  }

  // ── Time columns ───────────────────────────────────────────────────────────
  /**
   * Fill year/month/day/hour for rows where they are NULL.
   * SQLite's strftime is used rather than JS so the whole thing is one
   * statement; '%s' values are seconds, hence the 'unixepoch' modifier.
   */
  backfillTimeColumns() {
    this.db.prepare(`
      UPDATE clips SET
        year    = CAST(strftime('%Y', created_at, 'unixepoch', 'localtime') AS INTEGER),
        month   = CAST(strftime('%m', created_at, 'unixepoch', 'localtime') AS INTEGER),
        day     = CAST(strftime('%d', created_at, 'unixepoch', 'localtime') AS INTEGER),
        hour    = CAST(strftime('%H', created_at, 'unixepoch', 'localtime') AS INTEGER)
      WHERE year IS NULL OR month IS NULL OR day IS NULL OR hour IS NULL
    `).run();
  }

  // ── Writing clips ──────────────────────────────────────────────────────────
  addClip(clip) {
    const now = Math.floor(Date.now() / 1000);
    const d = new Date(now * 1000);

    const info = this.db.prepare(`
      INSERT INTO clips (
        type, content, title, file_size_bytes, source, tags, workspace_id,
        asset_path, asset_hash, thumbnail_path,
        created_at, updated_at, year, month, day, hour,
        category, category_v
      ) VALUES (
        @type, @content, @title, @file_size_bytes, @source, @tags, @workspace_id,
        @asset_path, @asset_hash, @thumbnail_path,
        @created_at, @updated_at, @year, @month, @day, @hour,
        @category, @category_v
      )
    `).run({
      type: clip.type,
      content: clip.content ?? null,
      title: clip.title ?? null,
      file_size_bytes: clip.file_size_bytes ?? (clip.content ? Buffer.byteLength(clip.content) : 0),
      source: clip.source ?? UNKNOWN_SOURCE,
      tags: JSON.stringify(autoTags(clip)),
      workspace_id: clip.workspace_id ?? null,
      asset_path: clip.asset_path ?? null,
      asset_hash: clip.asset_hash ?? null,
      thumbnail_path: clip.thumbnail_path ?? null,
      created_at: now,
      updated_at: now,
      year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(),
      category: categorize(clip),
      category_v: CLASSIFIER_VERSION,
    });

    return this.getClipById(info.lastInsertRowid);
  }

  /**
   * Record a copy of some text. One text has one card per day: copied again
   * the same day, its card moves to the new time and keeps every earlier one
   * in copy_times, with its star, pin and title. On another day it is a new
   * card. Only exactly the same text counts as the same.
   * @returns {object|null} the clip row, or null when this is the copy already
   *                        recorded (SAME_COPY_SECONDS)
   */
  addTextCopy(clip) {
    const d = new Date();
    const now = Math.floor(d.getTime() / 1000);
    const card = this.findTextOfDay(clip.workspace_id, clip.type, clip.content, d);
    if (!card) return this.addClip(clip);
    if (Math.abs(now - card.created_at) < SAME_COPY_SECONDS) return null;

    const times = copyTimes(card.copy_times) || [card.created_at];
    this.db.prepare(
      "UPDATE clips SET created_at = ?, updated_at = ?, hour = ?, copy_times = ? WHERE id = ?"
    ).run(now, now, d.getHours(), JSON.stringify([...times, now]), card.id);
    // On its own and only when it changed: writing it renews the search entry.
    if (clip.source && clip.source !== card.source) {
      this.db.prepare("UPDATE clips SET source = ? WHERE id = ?").run(clip.source, card.id);
    }
    return this.getClipById(card.id);
  }

  /**
   * The card this exact text already has on the calendar day of `date`, or
   * null. Not one in Trash or the archive: those were put away, and a new copy
   * must show. Runs on every text copy, so it reads that day's clips only.
   */
  findTextOfDay(workspaceId, type, content, date) {
    return this.db.prepare(`
      SELECT id, created_at, copy_times, source FROM clips
       WHERE workspace_id IS ? AND deleted_at IS NULL AND is_archived = 0
         AND year = ? AND month = ? AND day = ?
         AND type = ? AND content = ?
       ORDER BY created_at DESC LIMIT 1
    `).get(workspaceId ?? null, date.getFullYear(), date.getMonth() + 1, date.getDate(), type, content) || null;
  }

  updateClip(id, patch) {
    const allowed = ["title", "is_starred", "is_archived", "is_pinned", "image_text"];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (patch[key] === undefined) continue;
      sets.push(`${key} = ?`);
      params.push(patch[key]);
    }
    if (!sets.length) return this.getClipById(id);
    sets.push("updated_at = strftime('%s','now')");
    this.db.prepare(`UPDATE clips SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
    return this.getClipById(id);
  }

  /** Soft delete -> Trash. */
  deleteClips(ids) {
    const stmt = this.db.prepare(
      "UPDATE clips SET deleted_at = strftime('%s','now') WHERE id = ? AND deleted_at IS NULL"
    );
    this.atOnce(() => { for (const id of ids) stmt.run(id); });
  }

  restoreClips(ids) {
    const stmt = this.db.prepare(
      "UPDATE clips SET deleted_at = NULL, updated_at = strftime('%s','now') WHERE id = ?"
    );
    this.atOnce(() => { for (const id of ids) stmt.run(id); });
  }

  /** A text may then have two cards on one day there: both stay. */
  moveClips(ids, workspaceId) {
    if (!this.db.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(workspaceId)) {
      throw new Error("That workspace is gone.");
    }
    const stmt = this.db.prepare(
      "UPDATE clips SET workspace_id = ?, board_id = NULL, updated_at = strftime('%s','now') WHERE id = ?");
    this.atOnce(() => { for (const id of ids) stmt.run(workspaceId, id); });
  }

  getTrashSummary({ workspaceId }) {
    return this.db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(file_size_bytes), 0) AS bytes
        FROM clips WHERE deleted_at IS NOT NULL AND workspace_id = ?
    `).get(workspaceId);
  }

  emptyTrash({ workspaceId }) {
    this.eraseClips("deleted_at IS NOT NULL AND workspace_id = ?", workspaceId);
  }

  /**
   * What forgetSince would do: the ids of the clips copied at or after `since`
   * (Unix seconds), in every workspace, in Trash and out of it, and how many
   * more are kept because they are starred, pinned or named.
   * @returns {{ids: number[], kept: number}}
   */
  copiedSince(since) {
    const rows = this.db.prepare("SELECT id, type, title, is_starred, is_pinned FROM clips WHERE created_at >= ?").all(since);
    const ids = rows.filter((r) => !isImportant(r)).map((r) => r.id);
    return { ids, kept: rows.length - ids.length };
  }

  /**
   * Forget what was copied at or after `since`: gone for good, not to Trash. A
   * text that was also copied earlier that day goes back to that time instead.
   * @returns {number[]} the ids of the clips it changed or removed
   */
  forgetSince(since) {
    const { ids } = this.copiedSince(since);
    const back = this.db.prepare(
      "UPDATE clips SET created_at = ?, updated_at = strftime('%s','now'), hour = ?, copy_times = ? WHERE id = ?");
    const gone = ids.filter((id) => {
      const earlier = (this.getClipById(id).copy_times || []).filter((t) => t < since);
      if (!earlier.length) return true;
      const last = earlier[earlier.length - 1];
      back.run(last, new Date(last * 1000).getHours(), earlier.length > 1 ? JSON.stringify(earlier) : null, id);
      return false;
    });
    this.eraseClips("id IN (SELECT value FROM json_each(?))", JSON.stringify(gone));
    return ids;
  }

  /**
   * Permanently remove the clips matching `where`, then the files only they
   * used. A picture can belong to several clips (images.js stores identical
   * ones once), so a file goes only when no remaining clip points at it.
   * Removal is best-effort: a missing or locked file is left behind, never the
   * row.
   *
   * SQLite marks the space of a deleted row as free and leaves its text there.
   * With secure_delete it is overwritten, eraseFromSearchIndex sees to the
   * search index, and the checkpoint empties the write-ahead log, which holds
   * the rows as they were written.
   */
  eraseClips(where, param) {
    const rows = this.db.prepare(
      `SELECT asset_path, thumbnail_path, asset_hash FROM clips WHERE ${where}`
    ).all(param);
    this.db.prepare(`DELETE FROM clips WHERE ${where}`).run(param);
    this.db.pragma("wal_checkpoint(TRUNCATE)");

    // Clips share a file only when they share its hash, so the index on
    // asset_hash answers "does anyone still use it" without reading the table.
    const stillUsed = this.db.prepare(
      "SELECT 1 FROM clips WHERE asset_hash = ? AND (asset_path = ? OR thumbnail_path = ?) LIMIT 1"
    );
    const done = new Set();
    for (const r of rows) {
      for (const rel of [r.asset_path, r.thumbnail_path]) {
        if (!rel || done.has(rel)) continue;
        done.add(rel);
        if (r.asset_hash && stillUsed.get(r.asset_hash, rel, rel)) continue;
        try { fs.unlinkSync(path.join(this.storageDir, rel)); } catch (_) {}
      }
    }
  }

  // ── Stored images (images.js) ──────────────────────────────────────────────
  /** A stored picture with these pixels, newest first, or null. */
  findImageByHash(hash) {
    return this.db.prepare(`
      SELECT asset_path, thumbnail_path, file_size_bytes FROM clips
       WHERE asset_hash = ? AND asset_path IS NOT NULL
       ORDER BY id DESC LIMIT 1
    `).get(hash) || null;
  }

  /**
   * The newest image whose thumbnail has not been decided: thumbnail_path is
   * NULL. ("" means it needs none.) The WHERE must stay word for word that of
   * idx_clips_thumb_todo, or SQLite will not use it.
   */
  nextImageWithoutThumbnail() {
    return this.db.prepare(`
      SELECT id, asset_path FROM clips
       WHERE type = 'image' AND asset_path IS NOT NULL AND thumbnail_path IS NULL
       ORDER BY id DESC LIMIT 1
    `).get() || null;
  }

  /**
   * Record a thumbnail ("" for none). updated_at is left alone on purpose: the
   * clip itself did not change, and its day need not be loaded again.
   */
  setThumbnail(id, rel) {
    this.db.prepare("UPDATE clips SET thumbnail_path = ? WHERE id = ?").run(rel, id);
  }

  // ── Programs ───────────────────────────────────────────────────────────────
  /** The programs the newest clips came from, most recent first. */
  recentPrograms() {
    const rows = this.db.prepare(`SELECT source FROM clips ORDER BY id DESC LIMIT ${RECENT_CLIPS}`).all();
    return [...new Set(rows.map((r) => r.source))].filter((s) => s && s !== UNKNOWN_SOURCE);
  }

  // ── Storage figures ────────────────────────────────────────────────────────
  /**
   * What the Settings window shows: how many clips, how many of them are
   * images, and how much room the images and the database take. Clips in
   * Trash are not counted. Answered from idx_clips_storage alone, so it never
   * reads a clip's text.
   * @returns {{clips: number, images: number, imageBytes: number, dbBytes: number}}
   */
  getStorageStats() {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS clips,
             COALESCE(SUM(type = 'image'), 0) AS images,
             COALESCE(SUM(CASE WHEN type = 'image' THEN file_size_bytes END), 0) AS imageBytes
        FROM clips WHERE deleted_at IS NULL
    `).get();
    return { ...row, dbBytes: fs.statSync(this.dbPath).size };
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────
/**
 * Open a database file, encrypted with `key` or, without one, not encrypted.
 * The first read is what shows whether the key is the right one, so it is done
 * here, and a file that cannot be read is not left open.
 */
function openFile(file, key) {
  const db = new Database(file);
  try {
    if (key) {
      db.pragma("cipher = 'chacha20'");
      db.key(key);
    }
    db.prepare("SELECT COUNT(*) FROM sqlite_master").get();
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Rows come back with tags and copy_times as JSON strings; give the renderer arrays. */
function hydrate(row) {
  let tags = [];
  if (row.tags) {
    try { tags = JSON.parse(row.tags); } catch (_) { tags = []; }
  }
  return { ...row, tags: Array.isArray(tags) ? tags : [], copy_times: copyTimes(row.copy_times) };
}

/** The stored copy_times as an array, or null for a text copied once. */
function copyTimes(json) {
  if (!json) return null;
  try {
    const times = JSON.parse(json);
    return Array.isArray(times) && times.length ? times : null;
  } catch (_) {
    return null;
  }
}

/**
 * Turn user input into a safe fts5 query. Bare punctuation is a syntax error in
 * MATCH, so each word is quoted and the last one gets a prefix `*` so search
 * feels live as you type. The `source` column is left out: searching for
 * "chrome" would find everything copied there, and "clipboard" every clip whose
 * program is not known.
 */
function ftsQuery(raw) {
  const words = raw.split(/\s+/).map((w) => `"${w.replace(/"/g, "")}"`);
  return `{title content tags} : (${words.join(" AND ")}*)`;
}

function autoTags(clip) {
  const tags = [clip.type];
  if (clip.type === "url" && clip.content) {
    try { tags.push(new URL(clip.content).hostname.replace(/^www\./, "")); } catch (_) {}
  }
  return tags;
}

module.exports = { ClipDatabase, openFile, SEARCH_RECENT_MATCHES };
