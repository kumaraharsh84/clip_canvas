// ─── src/main/vault.js ───────────────────────────────────────────────────────
// Opens the history: with its key if it is encrypted, as it is if it is from
// before encryption, and turns the second into the first when the user asks.
//
//   open()       the database, or null when its key cannot be had: "locked"
//   unlock(key)  open a locked one with the recovery key
//   startNew()   put a locked one aside and begin an empty one
//   encrypt(db)  convert the open, unencrypted database
//
// A new history is encrypted from its first clip. An older one is converted
// only once its owner has the recovery key: from then on, losing the key loses
// the history.
//
// CONVERTING
// The files, next to clipcanvas.db:
//
//   clipcanvas.db.encrypting   the encrypted copy while it is made
//   clipcanvas.db.plain        the old file, between the swap and its removal
//
// The copy is compared with the original row by row before anything is
// swapped, and the original is removed only after the new file has been opened
// in its place. Whatever moment the computer stops at, one complete database
// is left, and the next open() finds it (settle).
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");
const fs = require("fs");
const log = require("./log");
const Database = require("better-sqlite3-multiple-ciphers");
const { ClipDatabase, openFile } = require("./db");
const keys = require("./dbkey");

const PLAIN_HEADER = Buffer.from("SQLite format 3\0");
const COPYING = ".encrypting";
const REPLACED = ".plain";

class Vault {
  /**
   * @param {string} dbPath
   * @param {string} storageDir
   * @param {string} keyFile
   */
  constructor(dbPath, storageDir, keyFile) {
    Object.assign(this, { dbPath, storageDir, keyFile });
    this.secret = null;
    this.isNewKey = false; // made in this run, so nobody can have written it down yet
  }

  /** The recovery key, or null when there is no key: this computer cannot keep one. */
  get recoveryKey() {
    return this.secret && keys.recoveryKey(this.secret);
  }

  open() {
    this.settle();
    const encrypted = isEncrypted(this.dbPath);
    try {
      this.secret = keys.readKeyFile(this.keyFile);
    } catch (err) {
      if (encrypted) {
        log.error("the history is locked:", err.message);
        return null;
      }
      this.makeKey();
    }
    if (encrypted) return this.openWith(this.secret);
    // Without a key a new history is a plain one, like an old one.
    const isNew = !fs.existsSync(this.dbPath) || !fs.statSync(this.dbPath).size;
    return this.database(isNew && this.secret);
  }

  /** @returns {ClipDatabase|null} null when this is not the key of this history */
  unlock(text) {
    const secret = keys.parseRecoveryKey(text);
    const db = secret && this.openWith(secret);
    if (!db) return null;
    this.secret = secret;
    try {
      keys.writeKeyFile(this.keyFile, secret);
    } catch (err) {
      log.error("the key could not be saved, so it will be asked for again:", err);
    }
    return db;
  }

  /** The locked history is kept, under a name of its own: its key may turn up. */
  startNew() {
    const aside = this.dbPath.replace(/(\.db)?$/, `-locked-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}.db`);
    for (const suffix of ["-wal", "-shm", REPLACED, ""]) {
      if (fs.existsSync(this.dbPath + suffix)) fs.renameSync(this.dbPath + suffix, aside + suffix);
    }
    log.info("the locked history was put aside:", aside);
    this.makeKey();
    return this.database(this.secret);
  }

  /** Convert `db`, which stays usable: afterwards it works on the encrypted file. */
  encrypt(db) {
    if (db.encrypted) return;
    if (!this.secret) throw new Error("There is no key to encrypt with.");
    // Again, in case the file was changed or removed since it was made.
    if (!keys.readKeyFile(this.keyFile).equals(this.secret)) throw new Error("The key on disk is another one.");
    const key = keys.databaseKey(this.secret);
    const { dbPath } = this;
    const copy = dbPath + COPYING;
    const old = dbPath + REPLACED;
    const t0 = Date.now();

    wipe(copy);
    try {
      makeEncryptedCopy(db.db, copy, key);
    } catch (err) {
      tryWipe(copy);
      throw err;
    }

    db.close();
    try {
      // Left behind only if closing failed. SQLite would apply it to the new file.
      if (fs.existsSync(dbPath + "-wal")) throw new Error("The database could not be closed.");
      fs.renameSync(dbPath, old);
      try {
        fs.renameSync(copy, dbPath);
        db.open(key);
      } catch (err) {
        db.close();
        for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
        fs.renameSync(old, dbPath);
        throw err;
      }
    } catch (err) {
      db.open(null);
      tryWipe(copy);
      throw err;
    }
    tryWipe(old);
    log.info(`the history is encrypted (${Date.now() - t0} ms)`);
  }

  // ── Inside ─────────────────────────────────────────────────────────────────
  /** Finish, or undo, a conversion that was cut off. */
  settle() {
    const { dbPath } = this;
    // Stopped between the two renames.
    if (!fs.existsSync(dbPath) && fs.existsSync(dbPath + REPLACED)) fs.renameSync(dbPath + REPLACED, dbPath);
    tryWipe(dbPath + COPYING);
  }

  makeKey() {
    this.secret = null;
    try {
      const secret = keys.newSecret();
      keys.writeKeyFile(this.keyFile, secret);
      this.secret = secret;
      this.isNewKey = true;
    } catch (err) {
      log.error("the history cannot be encrypted:", err);
    }
  }

  openWith(secret) {
    try {
      const db = this.database(secret);
      tryWipe(this.dbPath + REPLACED); // the encrypted file works: the old one is not needed
      return db;
    } catch (err) {
      if (err.code !== "SQLITE_NOTADB") throw err;
      log.error("the key does not open the history");
      return null;
    }
  }

  database(secret) {
    return new ClipDatabase(this.dbPath, this.storageDir, secret ? keys.databaseKey(secret) : null);
  }
}

/** Every SQLite file begins with the same words, unless it is encrypted. */
function isEncrypted(file) {
  if (!fs.existsSync(file)) return false;
  const head = Buffer.alloc(PLAIN_HEADER.length);
  const fd = fs.openSync(file, "r");
  try {
    return fs.readSync(fd, head, 0, head.length, 0) > 0 && !head.equals(PLAIN_HEADER);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write `db` to `file`, encrypted, and make sure it is all there. VACUUM
 * leaves behind what deleted clips left in the file, and the copy is encrypted
 * in place, so that no second readable copy stays on the disk. Its journal is
 * kept in memory for the same reason.
 */
function makeEncryptedCopy(db, file, key) {
  db.prepare("VACUUM INTO ?").run(file);
  const plain = new Database(file);
  try {
    plain.pragma("journal_mode = MEMORY");
    plain.pragma("cipher = 'chacha20'");
    plain.rekey(key);
  } finally {
    plain.close();
  }

  const copy = openFile(file, key);
  try {
    const health = copy.pragma("integrity_check", { simple: true });
    if (health !== "ok") throw new Error("The encrypted copy is damaged: " + health);
    if (fingerprint(copy) !== fingerprint(db)) throw new Error("The encrypted copy is not the same as the original.");
  } finally {
    copy.close();
  }
  if (!isEncrypted(file)) throw new Error("The copy is not encrypted.");
}

/** A hash of the schema and of every row of every table. */
function fingerprint(db) {
  const hash = crypto.createHash("sha256");
  const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  hash.update(JSON.stringify(schema));
  const tables = schema.filter((o) => o.type === "table" && !/^CREATE VIRTUAL/i.test(o.sql));
  for (const { name } of tables) {
    hash.update("\0" + name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).raw().iterate()) hash.update(JSON.stringify(row));
  }
  return hash.digest("hex");
}

/**
 * Overwrite a file, then remove it. Removing alone leaves its contents on the
 * disk until something else needs the space. (An SSD may still keep a copy of
 * its own; nothing a program does can prevent that.)
 */
function wipe(file) {
  if (!fs.existsSync(file)) return;
  const zeros = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, "r+");
  try {
    const { size } = fs.fstatSync(fd);
    for (let at = 0; at < size; at += zeros.length) fs.writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.rmSync(file);
}

/** wipe, for when it can wait: another program may have the file open. */
function tryWipe(file) {
  try {
    wipe(file);
  } catch (err) {
    log.warn("could not remove", file + ", will try at the next start:", err.message);
  }
}

module.exports = { Vault, isEncrypted };
