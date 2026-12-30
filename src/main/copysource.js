// ─── src/main/copysource.js ──────────────────────────────────────────────────
// Which program the copy on the clipboard came from.
//
// Windows knows the window that owns the clipboard, the window knows its
// process, and the process its .exe. Only the file name is taken: "chrome.exe"
// stays the same when the program updates into another folder.
//
// Some programs copy without a window (command-line tools, a few scripts).
// Then nobody owns the clipboard, and `app` is null rather than a guess. The
// program in front is given beside it, for the one use where a guess is better
// than nothing: deciding whether a copy must NOT be saved (privacy.js).
//
// Called through koffi, like the calls in clipwatch.js.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const log = require("./log");

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000; // enough for the name, and allowed for elevated programs
const PATH_MAX = 32768; // the longest path Windows has, in UTF-16 units

/**
 * @returns {null | function(): {app: string|null, front: string|null}}
 *   what tells where the clipboard's contents came from; null where Windows
 *   cannot be asked. `front` is given only when `app` is not known.
 */
function loadCopySource() {
  if (process.platform !== "win32") return null;
  try {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    const kernel32 = koffi.load("kernel32.dll");
    const clipboardOwner = user32.func("intptr_t __stdcall GetClipboardOwner()");
    const foregroundWindow = user32.func("intptr_t __stdcall GetForegroundWindow()");
    const windowProcess = user32.func("uint32_t __stdcall GetWindowThreadProcessId(intptr_t window, _Out_ uint32_t *pid)");
    const openProcess = kernel32.func("intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
    const imageName = kernel32.func(
      "int __stdcall QueryFullProcessImageNameW(intptr_t process, uint32_t flags, _Out_ uint8_t *name, _Inout_ uint32_t *size)");
    const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");

    const buffer = Buffer.alloc(PATH_MAX * 2);
    const programOf = (window) => {
      if (!window) return null;
      const pid = [0];
      if (!windowProcess(window, pid)) return null;
      const process = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid[0]);
      if (!process) return null;
      try {
        const size = [PATH_MAX];
        if (!imageName(process, 0, buffer, size)) return null;
        return path.win32.basename(buffer.toString("utf16le", 0, size[0] * 2)) || null;
      } finally {
        closeHandle(process);
      }
    };

    const source = () => {
      const app = programOf(clipboardOwner());
      return { app, front: app ? null : programOf(foregroundWindow()) };
    };
    source();
    return source;
  } catch (err) {
    log.warn("cannot tell which program a copy comes from:", err.message);
    return null;
  }
}

module.exports = { loadCopySource };
