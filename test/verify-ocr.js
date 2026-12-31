// ─── test/verify-ocr.js ──────────────────────────────────────────────────────
// The text in a picture (src/main/ocr.js): how words are laid out, on made-up
// ones, and then the real thing -- Windows' recognition on pictures of a text,
// of code on dark, of a table and of nothing. The recognition is Windows' own
// and not exact, so those are held to nearly all of the characters.
//
// Usage:  npx electron test/verify-ocr.js
// ─────────────────────────────────────────────────────────────────────────────

const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { readText, textOf } = require("../src/main/ocr");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "clipcanvas-ocr-"));
app.setPath("userData", path.join(TMP, "profile"));
app.disableHardwareAcceleration();

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};

/** Words 10 px a character and 20 high: [line, column, row, text], in a grid of 10 x 24. */
const words = (list) => list.map(([line, column, row, text]) => ({ line, x: 50 + column * 10, y: 30 + row * 24, w: text.length * 10, h: 20, text }));

function layout() {
  console.log("\n-- laying out words --");
  ok("nothing is an empty text", textOf([]) === "");
  const code = textOf(words([[0, 0, 0, "if"], [0, 3, 0, "(ready)"], [0, 11, 0, "{"], [1, 2, 1, "start();"], [2, 0, 2, "}"]]));
  ok("indentation is kept", code === "if (ready) {\n  start();\n}", JSON.stringify(code));
  const table = textOf(words([[0, 0, 0, "Name"], [1, 0, 1, "web"], [2, 12, 0, "Port"], [3, 12, 1, "8080"]]));
  ok("lines side by side become one, read across", table === "Name        Port\nweb         8080", JSON.stringify(table));
  const mixed = textOf(words([[0, 6, 0, "second"], [0, 0, 0, "first"]]));
  ok("words are put in order", mixed === "first second", JSON.stringify(mixed));
  const paragraphs = textOf(words([[0, 0, 0, "one"], [1, 0, 1, "two"], [2, 0, 3, "three"]]));
  ok("a gap between lines is an empty line", paragraphs === "one\ntwo\n\nthree", JSON.stringify(paragraphs));
  const dash = textOf([{ line: 0, x: 0, y: 0, w: 30, h: 20, text: "a-b" }, { line: 1, x: 45, y: 9, w: 10, h: 3, text: "-" }, { line: 0, x: 60, y: 0, w: 10, h: 20, text: "c" }]);
  ok("a dash found by itself stays on its line", dash === "a-b - c", JSON.stringify(dash));
}

const CODE = "def total(items, rate):\n    for item in items:\n        total += item.price\n    return round(total, 2)";
const TEXT = "The meeting moved to Thursday at 3:30 PM.\nPlease bring the signed copy of the invoice.";
const TABLE = "<table cellspacing=0><tr><td width=160>Name<td>Status<tr><td>server<td>running<tr><td>database<td>stopped</table>";

async function picture(name, colours, html) {
  const w = new BrowserWindow({ width: 640, height: 180, show: false, webPreferences: { offscreen: true } });
  await w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(
    `<body style="margin:16px;${colours};line-height:1.45"><pre style="font:inherit;margin:0">${html}</pre>`));
  await new Promise((r) => setTimeout(r, 400));
  const file = path.join(TMP, `it's ${name}.png`); // a quote and a space in the path, too
  fs.writeFileSync(file, (await w.webContents.capturePage()).toPNG());
  return readText(file).catch((err) => err);
}

/** How much of `want` is in `got`, by the longest common subsequence, spaces aside. */
function share(got, want) {
  const a = got.replace(/\s/g, ""), b = want.replace(/\s/g, "");
  let row = new Array(b.length + 1).fill(0);
  for (const c of a) {
    const next = [0];
    for (let j = 1; j <= b.length; j++) next[j] = c === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return row[b.length] / b.length;
}

async function recognition() {
  console.log("\n-- Windows' recognition --");
  const [text, code, table, blank, missing] = await Promise.all([
    picture("text", "background:#fff;color:#111;font:15px 'Segoe UI'", TEXT),
    picture("code", "background:#1e1e1e;color:#d4d4d4;font:14px Consolas", CODE),
    picture("table", "background:#fff;color:#111;font:15px 'Segoe UI'", TABLE),
    picture("blank", "background:#fff;color:#fff;font:15px Arial", " "),
    readText(path.join(TMP, "none.png")).catch((err) => err),
  ]);
  if (text instanceof Error && /no language/.test(text.message)) {
    console.log("       skipped: this Windows has no language to read text with");
    return;
  }
  const near = (name, got, want) => ok(name, typeof got === "string" && share(got, want) > 0.9,
    typeof got === "string" ? `${Math.round(share(got, want) * 100)}%` : String(got.cause || got));
  near("a text is read", text, TEXT);
  ok("line by line", text.split("\n").length === 2, JSON.stringify(text));
  near("code on dark is read", code, CODE);
  ok("with its indentation", /^ {3,5}for /m.test(code) && /^ {3,5}return /m.test(code) && /^ {7,9}total/m.test(code), JSON.stringify(code));
  ok("a table is read across", /^server +running$/m.test(table) && /^database +stopped$/m.test(table), JSON.stringify(table));
  ok("a picture without text gives none", blank === "", JSON.stringify(blank));
  ok("a picture that is not there fails in words", missing instanceof Error && /could not read this picture/.test(missing.message), String(missing.message));
}

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  layout();
  try { await recognition(); } catch (err) { ok("recognition", false, err.stack); }
  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  app.once("quit", () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
  app.exit(failures ? 1 : 0);
});
