// ─── test/verify-vault.js ────────────────────────────────────────────────────
// Checks for src/main/dbkey.js and src/main/vault.js: the recovery key, the key
// file, opening an encrypted history with the right key, a wrong one and none,
// and converting an unencrypted one -- complete, with nothing readable left
// behind, and surviving being cut off at any point.
//
// Uses Windows' data protection, so it runs on Windows, under Electron:
//   npm run test:db                         (after verify-db.js)
//   ELECTRON_RUN_AS_NODE=1 electron test/verify-vault.js
//
// Works on throwaway files in the OS temp folder. With --live it also converts
// a COPY of %APPDATA%/clipcanvas/clipcanvas.db; the real file is only read.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const { Vault, isEncrypted } = require("../src/main/vault");
const { ClipDatabase } = require("../src/main/db");
const { liveCopy } = require("./live-copy");
const keys = require("../src/main/dbkey");

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const info = (s) => console.log("       " + s);
const fails = (fn) => { try { fn(); return null; } catch (err) { return err; } };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-verify-vault-"));
const MARK = "zebrafish";

function folder(name) {
  const dir = path.join(TMP, name);
  const file = path.join(dir, "clipcanvas.db");
  fs.mkdirSync(dir, { recursive: true });
  return {
    dir, file, keyFile: path.join(dir, "clipcanvas.key"),
    vault: () => new Vault(file, path.join(dir, "storage"), path.join(dir, "clipcanvas.key")),
    files: () => fs.readdirSync(dir).filter((f) => f !== "storage").sort().join(" "),
    readable: () => fs.readdirSync(dir).filter((f) => f !== "storage" && fs.readFileSync(path.join(dir, f)).includes(MARK)),
  };
}

/** An unencrypted history, as every version before encryption left it. */
function plainHistory(f, n = 300) {
  const db = new ClipDatabase(f.file, path.join(f.dir, "storage"));
  const ws = db.listWorkspaces()[0].id;
  db.db.transaction(() => {
    for (let i = 0; i < n; i++) db.addClip({ type: "text", content: `${MARK} number ${i} ` + "x".repeat(i * 7 % 900), workspace_id: ws });
  })();
  db.updateClip(1, { title: "first", is_starred: 1 });
  db.deleteClips([2, 3]);
  return db;
}

const rows = (db) => JSON.stringify(["clips", "workspaces", "boards", "schema_version"]
  .map((t) => db.db.prepare(`SELECT * FROM ${t}`).all()));
const healthy = (db) => {
  db.db.exec("INSERT INTO clips_fts(clips_fts) VALUES ('integrity-check')");
  return db.db.pragma("integrity_check", { simple: true }) === "ok";
};
const found = (db) => db.searchClips({ query: MARK + " number 7 " }).length;

function run() {
  console.log("\n-- the recovery key --");
  {
    let same = 0;
    for (let i = 0; i < 500; i++) {
      const s = keys.newSecret();
      if (keys.parseRecoveryKey(keys.recoveryKey(s)).equals(s)) same++;
    }
    ok("read back as written", same === 500, `${same}/500`);
    const secret = Buffer.alloc(16);
    secret[15] = 33; // zeros and ones, the characters people misread
    const text = keys.recoveryKey(secret);
    ok("32 characters in groups of four", /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/.test(text));
    const read = (t) => { const s = keys.parseRecoveryKey(t); return !!s && s.equals(secret); };
    ok("small letters, spaces, no dashes, O for 0 and l for 1 are accepted",
       read(text.toLowerCase()) && read(`  ${text.replace(/-/g, " ")}\n`) && read(text.replace(/-/g, "")) &&
       read(text.replace(/0/g, "O")) && read(text.replace(/1/g, "l")));
    let missed = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "-" && keys.parseRecoveryKey(text.slice(0, i) + (text[i] === "7" ? "8" : "7") + text.slice(i + 1))) missed++;
    }
    ok("one wrong character is noticed, wherever it is", missed === 0, `${missed} missed`);
    ok("anything else is not a key", [ "", "hello", text + "A", text.slice(1), null ].every((t) => keys.parseRecoveryKey(t) === null));
  }

  console.log("\n-- a new history --");
  {
    const f = folder("new");
    let v = f.vault();
    let db = v.open();
    ok("is encrypted from the start, with a new key", db.encrypted && isEncrypted(f.file) && v.isNewKey && !!v.recoveryKey);
    const key = v.recoveryKey;
    db.addClip({ type: "text", content: MARK + " number 7", workspace_id: 1 });
    ok("no text can be read in its files while it is open", f.readable().length === 0 && fs.existsSync(f.file + "-wal"), f.files());
    db.close();
    ok("nor after closing", f.readable().length === 0, f.files());
    const secret = keys.parseRecoveryKey(key);
    const onDisk = fs.readFileSync(f.keyFile, "utf8");
    ok("the key file does not hold the key as it is",
       !onDisk.includes(key) && !onDisk.includes(secret.toString("hex")) && !onDisk.includes(secret.toString("base64").slice(0, 20)));
    v = f.vault();
    db = v.open();
    ok("opens again by itself, with the same key", !!db && !v.isNewKey && v.recoveryKey === key && found(db) === 1);
    db.close();

    console.log("\n-- when Windows no longer has the key --");
    fs.writeFileSync(f.keyFile, JSON.stringify({ version: 1, key: Buffer.alloc(200, 7).toString("base64") }));
    v = f.vault();
    ok("the history is locked, and the key file left as it is",
       v.open() === null && v.recoveryKey === null && fs.readFileSync(f.keyFile, "utf8").includes("BwcHBw"));
    ok("another recovery key does not open it", v.unlock(keys.recoveryKey(keys.newSecret())) === null);
    ok("nor a mistyped one", v.unlock(key.slice(0, -1) + (key.endsWith("7") ? "8" : "7")) === null);
    db = v.unlock(key.toLowerCase());
    ok("its own does", !!db && found(db) === 1 && v.recoveryKey === key);
    db.close();
    v = f.vault();
    db = v.open();
    ok("and is not asked for again", !!db && found(db) === 1);
    db.close();
    fs.rmSync(f.keyFile);
    ok("without a key file it is locked too, not replaced", f.vault().open() === null && !fs.existsSync(f.keyFile));

    v = f.vault();
    v.open();
    db = v.startNew();
    ok("starting anew gives an empty, encrypted history with another key",
       db.encrypted && found(db) === 0 && v.isNewKey && v.recoveryKey !== key);
    db.close();
    const aside = fs.readdirSync(f.dir).find((n) => n.includes("-locked-") && n.endsWith(".db"));
    const old = new ClipDatabase(path.join(f.dir, aside), path.join(f.dir, "storage"), keys.databaseKey(secret));
    ok("and the locked one is kept, whole", found(old) === 1 && healthy(old), aside);
    old.close();
  }

  console.log("\n-- converting an unencrypted history --");
  {
    const f = folder("convert");
    plainHistory(f).close();
    const v = f.vault();
    const db = v.open();
    ok("it opens as it is, unencrypted, with a key made ready", !db.encrypted && !!v.recoveryKey && !isEncrypted(f.file));
    const key = v.recoveryKey;
    db.eraseClips("id = ?", 5);
    db.addClip({ type: "text", content: MARK + " still in the write-ahead log", workspace_id: 1 });
    const before = rows(db);
    const hits = found(db);
    v.encrypt(db);
    ok("the same database goes on working, encrypted", db.encrypted && isEncrypted(f.file) && healthy(db));
    ok("with every row as it was", rows(db) === before);
    ok("search works", hits > 1 && found(db) === hits, `${hits} found`);
    ok("nothing readable and no other file is left", f.readable().length === 0 && !/plain|encrypting/.test(f.files()), f.files());
    const added = db.addClip({ type: "text", content: MARK + " afterwards", workspace_id: 1 });
    db.deleteClips([added.id]);
    db.emptyTrash({ workspaceId: 1 });
    ok("clips can be added and erased", !db.getClipById(added.id) && healthy(db));
    v.encrypt(db);
    ok("a second time changes nothing", db.encrypted && found(db) === hits);
    db.close();
    const again = f.vault();
    const db2 = again.open();
    ok("it opens at the next start, with the key shown before converting", again.recoveryKey === key && found(db2) === hits);
    db2.close();
  }

  console.log("\n-- when converting fails --");
  {
    const f = folder("fails");
    plainHistory(f).close();
    const v = f.vault();
    const db = v.open();
    const before = rows(db);
    const stays = (name, err) => ok(name, !!err && !db.encrypted && !isEncrypted(f.file) && rows(db) === before &&
      !/plain|encrypting/.test(f.files()), err ? err.message : "no error");

    const keyText = fs.readFileSync(f.keyFile);
    fs.rmSync(f.keyFile);
    stays("without the key on disk nothing is converted", fails(() => v.encrypt(db)));
    fs.writeFileSync(f.keyFile, keyText);

    const rename = fs.renameSync;
    const failOn = (test) => { fs.renameSync = (a, b) => { if (test(a, b)) throw new Error("rename refused"); return rename(a, b); }; };
    failOn((a, b) => b.endsWith(".plain"));
    stays("the old file cannot be moved: it stays in use", fails(() => v.encrypt(db)));
    failOn((a) => a.endsWith(".encrypting"));
    stays("the new one cannot be put in its place: the old one is back", fails(() => v.encrypt(db)));
    fs.renameSync = rename;

    const open = db.open;
    db.open = function (key) { if (key) throw new Error("open refused"); return open.call(this, key); };
    stays("the new one does not open: the old one is back", fails(() => v.encrypt(db)));
    delete db.open;
    const prepare = db.db.prepare;
    db.db.prepare = function (sql) {
      if (sql === 'SELECT * FROM "clips"') return prepare.call(this, 'SELECT * FROM "clips" WHERE id <> 9');
      return prepare.call(this, sql);
    };
    stays("a copy that differs by one row is not accepted", fails(() => v.encrypt(db)));
    delete db.db.prepare;
    v.encrypt(db);
    ok("and then it works", db.encrypted && rows(db) === before);
    db.close();
  }

  console.log("\n-- when the computer stops half-way --");
  {
    // A process that ends itself, with no clean-up, at one step of converting.
    const child = path.join(TMP, "child.js");
    fs.writeFileSync(child, `
      const fs = require("fs"), path = require("path");
      const [src, dir, step] = process.argv.slice(2);
      const { Vault } = require(path.join(src, "vault"));
      const v = new Vault(path.join(dir, "clipcanvas.db"), path.join(dir, "storage"), path.join(dir, "clipcanvas.key"));
      const db = v.open();
      let calls = 0;
      for (const name of ["renameSync", "rmSync", "fsyncSync"]) {
        const real = fs[name];
        fs[name] = (...a) => { if (++calls === Number(step)) process.kill(process.pid, "SIGKILL"); return real(...a); };
      }
      v.encrypt(db);
      process.exit(42);
    `);
    const seen = [];
    for (let step = 1; step <= 12; step++) {
      const f = folder("stop" + step);
      const db = plainHistory(f, 60);
      const before = rows(db);
      db.close();
      const r = spawnSync(process.execPath, [child, path.join(__dirname, "..", "src", "main"), f.dir, String(step)],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" });
      if (r.status === 42) break; // it got to the end: every step has been tried
      const left = f.files();
      const v = f.vault();
      const after = v.open();
      const intact = !!after && rows(after) === before && healthy(after);
      if (after && !after.encrypted) v.encrypt(after);
      const done = !!after && after.encrypted && rows(after) === before;
      if (after) after.close();
      ok(`stopped at step ${step}: nothing lost, and it can be finished`,
         intact && done && f.readable().length === 0 && !/plain|encrypting/.test(f.files()), left);
      seen.push(left);
    }
    ok("the stops covered the time before, between and after the swap",
       seen.some((s) => /db\.encrypting/.test(s) && /clipcanvas\.db( |$)/.test(s) && !/plain/.test(s)) &&
       seen.some((s) => /encrypting/.test(s) && /plain/.test(s)) &&
       seen.some((s) => !/encrypting/.test(s) && /plain/.test(s)), `${seen.length} stops`);
  }

  console.log("\n-- cost --");
  {
    const f = folder("cost");
    const db = plainHistory(f, 0);
    const text = "The quick brown fox jumps over the lazy dog, again and again. ".repeat(60);
    db.db.transaction(() => { for (let i = 0; i < 10000; i++) db.addClip({ type: "text", content: `${i} ${text.slice(i % 3000)}`, workspace_id: 1 }); })();
    db.db.exec("UPDATE clips SET year = 2020 + id % 5, month = 1 + id % 12, day = 1 + id % 28 WHERE id > 100"); // 100 are left on today
    db.close();
    const v = f.vault();
    const open = v.open();
    const d = new Date();
    const time = (fn) => { fn(); const t = performance.now(); for (let i = 0; i < 5; i++) fn(); return (performance.now() - t) / 5; };
    const measure = () => ({
      "day counts": time(() => open.getDayCounts({ workspaceId: 1 })),
      search: time(() => open.searchClips({ query: "quick fox", workspaceId: 1 })),
      "a new copy": time(() => open.addTextCopy({ type: "text", content: String(Math.random()), workspace_id: 1 })),
      "same text today": time(() => open.findTextOfDay(1, "text", "nothing", d)),
    });
    const plain = measure();
    const t = performance.now();
    v.encrypt(open);
    const took = performance.now() - t;
    const enc = measure();
    info(`10,000 clips, ${(fs.statSync(f.file).size / 1e6).toFixed(0)} MB, converted in ${(took / 1000).toFixed(1)} s`);
    for (const k of Object.keys(plain)) info(`${k}: ${plain[k].toFixed(1)} ms -> ${enc[k].toFixed(1)} ms`);
    ok("a new copy and the day counts stay under 50 ms", enc["a new copy"] < 50 && enc["day counts"] < 50);
    open.close();
  }

  if (process.argv.includes("--live")) {
    console.log("\n-- a copy of your database --");
    const f = folder("live");
    const key = liveCopy(f.file);
    if (key === undefined) {
      info("no database there");
    } else if (key) {
      info("already encrypted: nothing to convert");
    } else {
      const v = f.vault();
      const db = v.open();
      const before = rows(db);
      const t = Date.now();
      v.encrypt(db);
      ok("converted with every row as it was", db.encrypted && rows(db) === before && healthy(db), `${Date.now() - t} ms`);
      db.close();
    }
  }
}

let code = 1;
try {
  run();
  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  code = failures ? 1 : 0;
} catch (err) {
  console.error(err);
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
const { app } = require("electron");
if (app) app.exit(code); else process.exit(code);
