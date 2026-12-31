// ─── src/main/paste.js ───────────────────────────────────────────────────────
// Pasting into another program: bring its window to the front and press Ctrl+V.
//
// Windows has no "paste there" for programs in general, so this does what the
// person would. Two things have to be waited for, or the keys go astray: that
// window being in front again, and the person's own keys being up -- with Enter
// or Alt still held, Ctrl+V would be another shortcut.
//
// Windows does not let a program type into one that runs as administrator, and
// does not say so either. The clip is on the clipboard all the same.
//
// Called through koffi, like the calls in clipwatch.js.
// ─────────────────────────────────────────────────────────────────────────────

const log = require("./log");

const VK = { ctrl: 0x11, v: 0x56 };
const HELD = [0x10, 0x11, 0x12, 0x5b, 0x5c, 0x0d]; // Shift, Ctrl, Alt, both Win keys, Enter
const KEYBOARD = 1;
const KEY_UP = 2;
const WAIT_MS = 1500;
const STEP_MS = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @returns {null | { front: function(): number, focus: function(number), into: function(number): Promise<boolean> }}
 *   null where Windows cannot be asked. `front` is the window in front, `focus`
 *   puts one there, and `into` pastes into it and tells whether the keys were sent
 */
function loadPaste() {
  if (process.platform !== "win32") return null;
  try {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    const foregroundWindow = user32.func("intptr_t __stdcall GetForegroundWindow()");
    const setForegroundWindow = user32.func("int __stdcall SetForegroundWindow(intptr_t window)");
    const keyState = user32.func("int16_t __stdcall GetAsyncKeyState(int key)");
    const Key = koffi.struct({ vk: "uint16_t", scan: "uint16_t", flags: "uint32_t", time: "uint32_t", extra: "uintptr_t" });
    // The largest of the kinds of input: SendInput wants the size of them all.
    const Mouse = koffi.struct({ x: "int32_t", y: "int32_t", data: "uint32_t", flags: "uint32_t", time: "uint32_t", extra: "uintptr_t" });
    const Input = koffi.struct({ type: "uint32_t", as: koffi.union({ key: Key, mouse: Mouse }) });
    const sendInput = user32.func("__stdcall", "SendInput", "uint32_t", ["uint32_t", koffi.pointer(Input), "int"]);

    const key = (vk, flags) => ({ type: KEYBOARD, as: { key: { vk, scan: 0, flags, time: 0, extra: 0 } } });
    const ctrlV = [key(VK.ctrl, 0), key(VK.v, 0), key(VK.v, KEY_UP), key(VK.ctrl, KEY_UP)];
    const held = () => HELD.some((vk) => keyState(vk) < 0);

    foregroundWindow();
    return {
      front: () => foregroundWindow(),
      focus: (window) => { setForegroundWindow(window); },
      into: async (window) => {
        for (let waited = 0; foregroundWindow() !== window || held(); waited += STEP_MS) {
          if (waited >= WAIT_MS) return false;
          await sleep(STEP_MS);
        }
        return sendInput(ctrlV.length, ctrlV, koffi.sizeof(Input)) === ctrlV.length;
      },
    };
  } catch (err) {
    log.warn("quick paste can only copy, not paste:", err.message);
    return null;
  }
}

module.exports = { loadPaste };
