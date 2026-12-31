// ─── src/main/dbkey.js ───────────────────────────────────────────────────────
// The key the database is encrypted with: making it, writing it down, and
// keeping it on disk.
//
// One random secret of 128 bits stands behind everything:
//
//   secret --HKDF--> the database key (databaseKey)
//   secret --------> the recovery key a person can write down (recoveryKey)
//   secret --DPAPI-> the key file next to the database (writeKeyFile)
//
// WHAT THE KEY FILE PROTECTS AGAINST
// Windows' data protection (DPAPI) ties the file to the user's Windows
// account. A copy of the folder, or the disk in another computer, cannot be
// opened with it. A program running as the same user can: Windows would answer
// it just as it answers ClipCanvas.
//
// Windows itself can lose that ability -- a password reset by an administrator,
// a new user profile, a new computer. Then only the recovery key helps.
//
// DPAPI is called directly rather than through Electron's safeStorage, which
// keeps a key of its own in the browser profile ("Local State"): one more file
// whose loss would lose the history.
//
// The recovery key is 32 characters in groups of four, in Crockford's
// alphabet: no I, L, O or U, and what is easily misread is accepted. Its last
// 32 bits are a checksum, so a typing mistake is told apart from the key of
// another database.
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require("crypto");
const fs = require("fs");

const SECRET_BYTES = 16;
const CHECK_BYTES = 4;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const KEY_CHARS = (SECRET_BYTES + CHECK_BYTES) * 8 / 5;

function newSecret() {
  return crypto.randomBytes(SECRET_BYTES);
}

/** The key as SQLite takes it: 32 bytes used as they are, not a passphrase. */
function databaseKey(secret) {
  const key = Buffer.from(crypto.hkdfSync("sha256", secret, "", "ClipCanvas database", 32));
  return Buffer.from("raw:" + key.toString("hex"));
}

// ── The recovery key ─────────────────────────────────────────────────────────
function checksum(secret) {
  return crypto.createHash("sha256").update(secret).digest().subarray(0, CHECK_BYTES);
}

/** The secret as a person writes it down: "7K2M-...". */
function recoveryKey(secret) {
  let n = BigInt("0x" + Buffer.concat([secret, checksum(secret)]).toString("hex"));
  let text = "";
  for (let i = 0; i < KEY_CHARS; i++) { text = ALPHABET[Number(n & 31n)] + text; n >>= 5n; }
  return text.match(/.{4}/g).join("-");
}

/** @returns {Buffer|null} the secret, or null when `text` is not a recovery key */
function parseRecoveryKey(text) {
  const chars = String(text).toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (chars.length !== KEY_CHARS) return null;
  let n = 0n;
  for (const c of chars) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) return null;
    n = (n << 5n) | BigInt(v);
  }
  const bytes = Buffer.from(n.toString(16).padStart((SECRET_BYTES + CHECK_BYTES) * 2, "0"), "hex");
  const secret = bytes.subarray(0, SECRET_BYTES);
  return checksum(secret).equals(bytes.subarray(SECRET_BYTES)) ? secret : null;
}

// ── Windows' data protection ─────────────────────────────────────────────────
const CRYPTPROTECT_UI_FORBIDDEN = 1;
let dpapi = null;

function loadDpapi() {
  if (dpapi) return dpapi;
  if (process.platform !== "win32") throw new Error("only Windows can protect the database key");
  const koffi = require("koffi");
  const crypt32 = koffi.load("crypt32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  koffi.struct("DATA_BLOB", { size: "uint32_t", data: "uint8_t *" });
  const args = "(DATA_BLOB *in, void *about, DATA_BLOB *entropy, void *reserved, void *prompt, uint32_t flags, _Out_ DATA_BLOB *out)";
  const protect = crypt32.func("int __stdcall CryptProtectData" + args);
  const unprotect = crypt32.func("int __stdcall CryptUnprotectData" + args);
  const localFree = kernel32.func("void *__stdcall LocalFree(void *memory)");
  const lastError = kernel32.func("uint32_t __stdcall GetLastError()");

  const call = (fn, what) => (bytes) => {
    const out = {};
    if (!fn({ size: bytes.length, data: bytes }, null, null, null, null, CRYPTPROTECT_UI_FORBIDDEN, out)) {
      throw new Error(`Windows could not ${what} the database key (error ${lastError()})`);
    }
    try {
      return Buffer.from(koffi.decode(out.data, "uint8_t", out.size));
    } finally {
      localFree(out.data);
    }
  };
  dpapi = { protect: call(protect, "protect"), unprotect: call(unprotect, "read") };
  return dpapi;
}

// ── The key file ─────────────────────────────────────────────────────────────
/**
 * Save the secret, protected, and read it back: nothing may be encrypted with
 * a key that turns out not to be on disk. Throws if that fails; the file that
 * was there before is then unchanged.
 */
function writeKeyFile(file, secret) {
  const tmp = file + ".tmp";
  const text = JSON.stringify({ version: 1, key: loadDpapi().protect(secret).toString("base64") }) + "\n";
  fs.writeFileSync(tmp, text, { flush: true });
  if (!readKeyFile(tmp).equals(secret)) throw new Error("the database key could not be read back");
  fs.renameSync(tmp, file);
}

/** The secret in a key file. Throws when there is none or Windows cannot read it. */
function readKeyFile(file) {
  const { version, key } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (version !== 1) throw new Error("the database key was saved by a newer ClipCanvas");
  const secret = loadDpapi().unprotect(Buffer.from(key, "base64"));
  if (secret.length !== SECRET_BYTES) throw new Error("the database key has the wrong length");
  return secret;
}

module.exports = { newSecret, databaseKey, recoveryKey, parseRecoveryKey, writeKeyFile, readKeyFile };
