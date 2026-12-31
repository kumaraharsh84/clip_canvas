// ─── src/main/privacy.js ─────────────────────────────────────────────────────
// What must not be saved although nothing marks it as private: copies from
// programs the user has listed, and text that holds a key or a token.
//
// RECOGNISING A SECRET
// Only shapes that services give their keys on purpose, so that they can be
// recognised: a fixed prefix and a known length. An ordinary password has no
// shape, and guessing at one ("a short word with digits in it") would drop
// order numbers and file names while still missing most passwords.
//
// The whole text is skipped when a secret is anywhere in it: a key is as
// exposed in the middle of a config file as on its own. What was left out, and
// why, is shown in the window, so a copy never goes missing silently.
//
// Every pattern has a fixed start and bounded parts, so that a text of several
// megabytes is checked in one pass.
//
// Pure: test/verify-privacy.js checks this file.
// ─────────────────────────────────────────────────────────────────────────────

const { parseRecoveryKey } = require("./dbkey");

const SECRETS = [
  ["a private key", /-----BEGIN (?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/],
  ["a GitHub token", /\b(?:gh[opsur]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50})/],
  ["a GitLab token", /\bglpat-[\w-]{20}/],
  ["an Anthropic API key", /\bsk-ant-[\w-]{20}/],
  ["an API key", /\bsk-(?:(?:proj|svcacct|admin|or-v1)-[\w-]{20}|[A-Za-z0-9]{32})/], // OpenAI, and others that copy its form
  ["a Google API key", /\b(?:AIza[\w-]{35}|GOCSPX-[\w-]{28})/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a Slack token", /\b(?:xox[abeoprs]|xapp)-[\w-]{10}|hooks\.slack\.com\/services\/T\w{5,20}\/B\w{5,20}\/\w{10}/],
  ["a Stripe key", /\b(?:[rs]k_live_[A-Za-z0-9]{20}|whsec_[A-Za-z0-9]{30})/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}/],
  ["a PyPI token", /\bpypi-AgE[\w-]{50}/],
  ["a Hugging Face token", /\bhf_[A-Za-z0-9]{34}/],
  ["a SendGrid key", /\bSG\.[\w-]{22}\.[\w-]{43}/],
  ["a Telegram bot token", /\b\d{8,10}:AA[\w-]{33}/],
  ["a DigitalOcean token", /\bdo[opr]_v1_[a-f0-9]{64}/],
  ["a login token", /\beyJ[\w-]{10,2000}\.eyJ[\w-]{10,8000}\.[\w-]{20}/], // JWT
];

// scheme://user:password@host. Not when the password is a placeholder, as in
// the examples of every manual, nor for a database on this computer.
const LOGIN_LINK = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,100}:([^\s@/]{1,200})@([^\s:/?#]{1,200})/gi;
const PLACEHOLDER = /^(?:[<{[$%*]|x{3}|(?:your[-_]?)?(?:db[-_]?)?(?:password|passwd|pass|pwd|token|secret)(?:here)?$)/i;
const THIS_COMPUTER = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)$/i;

// ClipCanvas's own. Its checksum tells it from a serial number of the same form.
const RECOVERY_KEY = /\b(?:[0-9A-Z]{4}-){7}[0-9A-Z]{4}\b/g;

/** What secret is in `text`, in words that follow "it contains", or null. */
function secretIn(text) {
  for (const [name, pattern] of SECRETS) if (pattern.test(text)) return name;
  for (const [, password, host] of text.matchAll(LOGIN_LINK)) {
    if (!PLACEHOLDER.test(password) && !THIS_COMPUTER.test(host)) return "a link with a password in it";
  }
  for (const [key] of text.matchAll(RECOVERY_KEY)) {
    if (parseRecoveryKey(key)) return "a ClipCanvas recovery key";
  }
  return null;
}

// Password managers. They mark the passwords they copy, but a user name or a
// note copied from one is as little meant to be kept.
const NEVER_FROM_DEFAULT = ["1Password.exe", "Bitwarden.exe", "Enpass.exe", "KeePass.exe", "KeePassXC.exe", "NordPass.exe"];

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * A list of programs as it is saved: file names only, no doubles, in
 * alphabetical order.
 */
function programList(names) {
  const out = [];
  for (const raw of names) {
    const name = String(raw).trim().split(/[\\/]/).pop();
    if (name && !out.some((n) => same(n, name))) out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}

/**
 * The listed program a copy came from, or null. When the clipboard does not
 * say who copied, the program in front counts: a copy too few is better than a
 * secret kept.
 * @param {string[]} list
 * @param {{app: string|null, front: string|null}} from  see copysource.js
 */
function listedProgram(list, { app, front }) {
  const name = app || front;
  return name && list.some((n) => same(n, name)) ? name : null;
}

/** "KeePass.exe" as it is shown: "KeePass". */
function programLabel(name) {
  return name.replace(/\.exe$/i, "");
}

module.exports = { secretIn, programList, listedProgram, programLabel, NEVER_FROM_DEFAULT };
