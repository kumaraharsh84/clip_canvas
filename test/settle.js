// ─── test/settle.js ──────────────────────────────────────────────────────────
// Waiting for the windows in the checks that drive them. A fixed pause is right
// on one computer and too short on a slower one, and then the check looks
// before the window has done what was asked of it. This waits by the windows'
// own clocks, and for their answers.
// ─────────────────────────────────────────────────────────────────────────────

const { BrowserWindow } = require("electron");

// In the window. Its timers run in order: when this one of `ms` is done, so are
// the app's shorter ones that were set before. Then whatever it asked of the
// main process is answered, because this asks after it; more than once, as an
// answer may lead to the next question.
const caughtUp = (ms) => `(async () => {
  const pass = (ms) => new Promise((r) => setTimeout(r, ms));
  await pass(${ms});
  const api = window.api || {};
  const ask = api.capture ? api.capture.state : api.list || api.state || (() => {});
  for (let i = 0; i < 4; i++) {
    await ask();
    await Promise.race([new Promise((r) => requestAnimationFrame(r)), pass(100)]);
  }
  if (window.__tc) await window.__tc.whenIdle();
})()`;

/** Let at least `ms` pass, and every open window catch up. */
async function settle(ms) {
  await new Promise((r) => setTimeout(r, 0)); // what was just sent to them goes first
  const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isLoading());
  await Promise.all([
    new Promise((r) => setTimeout(r, ms)),
    ...windows.map((w) => w.webContents.executeJavaScript(caughtUp(ms)).catch(() => {})), // closed meanwhile
  ]);
}

module.exports = { settle };
