// ─── src/main/ocr.js ─────────────────────────────────────────────────────────
// The text in a picture, read by Windows' own recognition: offline, nothing to
// install, and nothing leaves the computer.
//
// That recognition is part of Windows' newer interfaces, which a plain function
// call cannot reach, but Windows PowerShell can: ocr.ps1. It is started when a
// picture is to be read, and not otherwise.
//
// WHY THE WORDS ARE LAID OUT HERE
// The engine finds words well and lines badly. What stands on one line with a
// gap in it -- code, a table, a menu -- it returns as several lines, in an
// order of its own. So only its words and their places are used: textOf puts
// them back in rows, with the indentation that code needs.
// ─────────────────────────────────────────────────────────────────────────────

const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const TIMEOUT_MS = 30000;
const MAX_SPACES = 40; // of indentation, or between two words

/**
 * @param {string} file  full path of a picture
 * @returns {Promise<string>} its text, "" when there is none
 */
async function readText(file) {
  const script = await fs.promises.readFile(path.join(__dirname, "ocr.ps1"), "utf8");
  const out = await new Promise((resolve, reject) => {
    execFile(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, CLIPCANVAS_IMAGE: path.resolve(file) },
      windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
    }, (err, stdout, stderr) => {
      if (!err) resolve(stdout);
      else reject(new Error(err.killed ? "Reading the picture took too long." : "Windows could not read this picture.",
        { cause: stderr || err }));
    });
  });
  if (out.trim() === "no-engine") {
    throw new Error("Windows has no language to read text with. Add one with text recognition in its language settings.");
  }
  return textOf(out.split(/\r?\n/).filter(Boolean).map((row) => {
    const [line, x, y, w, h, ...text] = row.split("\t");
    return { line: +line, x: +x, y: +y, w: +w, h: +h, text: text.join(" ") };
  }));
}

/**
 * Words with their places as text, laid out as they stand in the picture.
 * @param {{line: number, x: number, y: number, w: number, h: number, text: string}[]} words
 */
function textOf(words) {
  if (!words.length) return "";
  const char = median(words.map((w) => w.w / w.text.length));

  // The engine's lines, joined where they stand beside each other. A line is a
  // better measure than a word: a dash alone has almost no height.
  const lines = new Map();
  for (const w of words) {
    const l = lines.get(w.line) || { top: Infinity, bottom: -Infinity, words: [] };
    l.top = Math.min(l.top, w.y);
    l.bottom = Math.max(l.bottom, w.y + w.h);
    l.words.push(w);
    lines.set(w.line, l);
  }
  const rows = [];
  for (const l of [...lines.values()].sort((a, b) => a.top + a.bottom - b.top - b.bottom)) {
    const row = rows[rows.length - 1];
    const shared = row ? Math.min(row.bottom, l.bottom) - Math.max(row.top, l.top) : 0;
    if (shared > 0.5 * Math.min(l.bottom - l.top, row ? row.bottom - row.top : 0)) {
      row.words.push(...l.words);
      row.top = Math.min(row.top, l.top);
      row.bottom = Math.max(row.bottom, l.bottom);
    } else {
      rows.push(l);
    }
  }

  const left = Math.min(...words.map((w) => w.x));
  const height = median(rows.map((r) => r.bottom - r.top));
  const spaces = (gap) => " ".repeat(Math.min(MAX_SPACES, Math.round(gap / char)));
  let text = "";
  rows.forEach((row, i) => {
    if (i) text += row.top - rows[i - 1].bottom > 1.2 * height ? "\n\n" : "\n";
    row.words.sort((a, b) => a.x - b.x);
    row.words.forEach((w, j) => {
      const before = row.words[j - 1];
      if (!before) text += spaces(w.x - left);
      else {
        const gap = w.x - before.x - before.w;
        text += gap > 3 * char ? spaces(gap) : " ";
      }
      text += w.text;
    });
  });
  return text;
}

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

module.exports = { readText, textOf };
