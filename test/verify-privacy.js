// ─── test/verify-privacy.js ──────────────────────────────────────────────────
// Checks for src/main/privacy.js: which texts count as holding a secret, which
// ordinary ones must not, and the list of programs nothing is saved from.
//
// The secrets here are made up, and put together from parts so that scanners
// looking for leaked keys do not take this file for one.
//
// Usage:  node test/verify-privacy.js
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const { secretIn, programList, listedProgram, programLabel, NEVER_FROM_DEFAULT } =
  require(path.join(__dirname, "..", "src", "main", "privacy.js"));
const { newSecret, recoveryKey } = require(path.join(__dirname, "..", "src", "main", "dbkey.js"));

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const x = (n) => "aB3dE6gH9k".repeat(Math.ceil(n / 10)).slice(0, n);
const hex = (n) => "0f3a9c".repeat(Math.ceil(n / 6)).slice(0, n);
const caps = (n) => "Q7RT2".repeat(Math.ceil(n / 5)).slice(0, n);

console.log("\n-- secrets --");
const SECRETS = {
  "an SSH private key": ["-----BEGIN OPENSSH " + "PRIVATE KEY-----\n" + x(70) + "\n-----END", "a private key"],
  "a plain private key": ["-----BEGIN " + "PRIVATE KEY-----\n" + x(70), "a private key"],
  "a PGP private key": ["-----BEGIN PGP " + "PRIVATE KEY BLOCK-----\n" + x(70), "a private key"],
  "a GitHub token": ["gh" + "p_" + x(36), "a GitHub token"],
  "a fine-grained GitHub token": ["github" + "_pat_" + x(82), "a GitHub token"],
  "a GitLab token": ["gl" + "pat-" + x(20), "a GitLab token"],
  "an Anthropic key": ["sk-" + "ant-api03-" + x(90), "an Anthropic API key"],
  "an OpenAI project key": ["sk-" + "proj-" + x(90), "an API key"],
  "an older OpenAI key": ["sk-" + x(48), "an API key"],
  "a Google key": ["AI" + "za" + x(35), "a Google API key"],
  "an AWS key": ["AK" + "IA" + caps(16), "an AWS access key"],
  "a Slack token": ["xo" + "xb-" + "1234567890-" + x(24), "a Slack token"],
  "a Stripe live key": ["sk" + "_live_" + x(24), "a Stripe key"],
  "an npm token": ["np" + "m_" + x(36), "an npm token"],
  "a Hugging Face token": ["h" + "f_" + x(34), "a Hugging Face token"],
  "a Telegram token": ["123456789:" + "AA" + x(33), "a Telegram bot token"],
  "a DigitalOcean token": ["do" + "p_v1_" + hex(64), "a DigitalOcean token"],
  "a JWT": ["ey" + "J" + x(30) + ".ey" + "J" + x(60) + "." + x(43), "a login token"],
  "ClipCanvas's own recovery key": [recoveryKey(newSecret()), "a ClipCanvas recovery key"],
  "a database link": ["mongodb+srv://harsh:" + "s3cr3t!" + "@cluster0.ab1cd.mongodb.net/app", "a link with a password in it"],
};
for (const [name, [text, kind]] of Object.entries(SECRETS)) {
  const alone = secretIn(text);
  const inside = secretIn("# settings\nPORT=3000\nKEY=" + text + "\nDEBUG=true\n");
  ok(name + ", alone and inside a config file", alone === kind && inside === kind, `${alone} / ${inside}`);
}

console.log("\n-- not secrets --");
const ORDINARY = {
  "a sentence about passwords": "My password is on the note, please change it before Friday.",
  "an ordinary password, which nothing can tell from a word": "Rahul@123",
  "a public key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA" + x(43) + " me@laptop",
  "a certificate": "-----BEGIN CERTIFICATE-----\n" + x(70),
  "a commit hash": hex(40),
  "a serial number in the form of a recovery key": "AB12-CD34-EF56-GH78-JK90-MN12-PQ34-RS56",
  "a UUID": "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
  "a link": "https://github.com/user/repo/pull/12?tab=files#diff-" + hex(40),
  "a link with a port and an @": "http://localhost:8790/@user/post",
  "an e-mail address": "mailto:someone@example.com",
  "code that reads a key": "const key = process.env.OPENAI_API_KEY; // sk-...",
  "a CSS class like a key": '<div class="sk-folding-cube sk-ant sk-cube-grid-item-number-one">',
  "a manual's placeholder link": "mongodb+srv://user:<password>@cluster0.mongodb.net",
  "a template's link": "postgres://${USER}:${PASSWORD}@db.example.com/app",
  "a link to a database on this computer": "postgres://postgres:postgres@localhost:5432/app",
  "a base64 picture": "data:image/png;base64,iVBORw0KGgo" + x(400),
};
for (const [name, text] of Object.entries(ORDINARY)) ok(name, secretIn(text) === null, String(secretIn(text) || ""));

{
  let slowest = ["", 0];
  for (const [name, part] of [["letters", "a"], ["dots", "a."], ["JWT starts", "eyJ"], ["links", "x://a:"], ["words", "lorem ipsum "]]) {
    const text = part.repeat(Math.ceil(3e6 / part.length));
    const t = Date.now();
    secretIn(text);
    const ms = Date.now() - t;
    if (ms >= slowest[1]) slowest = [name, ms];
  }
  ok("3 MB of anything is checked quickly", slowest[1] < 2000, `slowest: ${slowest[0]}, ${slowest[1]} ms`);
}

console.log("\n-- programs nothing is saved from --");
ok("a list is file names, once each, in order",
   programList(["C:\\Tools\\zed.exe", " KeePass.exe ", "keepass.EXE", "", "C:/x/Atom.exe"]).join() === "Atom.exe,KeePass.exe,zed.exe",
   programList(["C:\\Tools\\zed.exe", " KeePass.exe ", "keepass.EXE", "", "C:/x/Atom.exe"]).join());
const list = ["KeePass.exe"];
ok("a copy from a listed program is found, however it is written", listedProgram(list, { app: "KEEPASS.EXE", front: null }) === "KEEPASS.EXE");
ok("one from another program is not", listedProgram(list, { app: "chrome.exe", front: null }) === null);
ok("the program in front counts when nobody owns the clipboard", listedProgram(list, { app: null, front: "KeePass.exe" }) === "KeePass.exe");
ok("and not when somebody does", listedProgram(list, { app: "chrome.exe", front: "KeePass.exe" }) === null);
ok("knowing nothing, nothing is found", listedProgram(list, { app: null, front: null }) === null);
ok("password managers are listed from the start", listedProgram(NEVER_FROM_DEFAULT, { app: "Bitwarden.exe", front: null }) !== null);
ok("the default list is in the form it is saved in", programList(NEVER_FROM_DEFAULT).join() === NEVER_FROM_DEFAULT.join());
ok("a program is shown without .exe", programLabel("KeePass.exe") === "KeePass");

console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
process.exit(failures ? 1 : 0);
