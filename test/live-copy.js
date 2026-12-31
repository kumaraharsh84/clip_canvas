// ─── test/live-copy.js ───────────────────────────────────────────────────────
// A copy of this user's own database, for the checks that can run on one. The
// real files are only ever read.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const fs = require("fs");
const os = require("os");

const { isEncrypted } = require("../src/main/vault");
const { readKeyFile, databaseKey } = require("../src/main/dbkey");

const LIVE = path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "clipcanvas", "clipcanvas.db");

/**
 * Copy the database at `from` to `file`.
 * @returns {Buffer|null|undefined} the key to open the copy with, null when it
 *   is not encrypted, undefined when there is no database
 */
function liveCopy(file, from = LIVE) {
  if (!fs.existsSync(from)) return undefined;
  for (const suffix of ["", "-wal"]) {
    if (fs.existsSync(from + suffix)) fs.copyFileSync(from + suffix, file + suffix);
  }
  if (!isEncrypted(file)) return null;
  return databaseKey(readKeyFile(path.join(path.dirname(from), "clipcanvas.key")));
}

module.exports = { liveCopy, LIVE };
