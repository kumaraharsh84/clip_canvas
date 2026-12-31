// ─── src/main/shortcut.js ────────────────────────────────────────────────────
// One global shortcut: registering it, changing it, and letting go of it while
// Settings records a new one. ClipCanvas has two, one that opens the window and
// one for quick paste; which combinations are allowed, and which are tried, is
// decided in hotkey.js.
//
// No Electron in here: globalShortcut comes in from outside, so that
// test/verify-hotkey.js can stand in for a desktop.
// ─────────────────────────────────────────────────────────────────────────────

const hotkeys = require("./hotkey");
const log = require("./log");

class Shortcut {
  /**
   * @param {object}   o
   * @param {object}   o.globalShortcut  Electron's
   * @param {object}   o.settings        settings.js; the chosen one is kept there
   * @param {string}   o.key             under this name
   * @param {string[]} o.defaults        tried in order while none is chosen
   * @param {string}   o.does            what it does, for the message when the other one wants it
   * @param {function} o.run             () => void, when it is pressed
   */
  constructor({ globalShortcut, settings, key, defaults, does, run }) {
    this.global = globalShortcut;
    this.settings = settings;
    this.key = key;
    this.defaults = defaults;
    this.does = does;
    this.run = run;
    this.others = [];       // ClipCanvas's other shortcuts
    this.active = null;     // the registered one, canonical form
    this.note = null;       // why it is not the expected one
    this.suspended = false; // unregistered while Settings records a new one
  }

  /** Register the chosen shortcut, or the first default that is free, and say why if it is another. */
  start() {
    const c = hotkeys.choose(this.settings.get(this.key) || null, (acc) => this.apply(acc).ok, this.defaults);
    this.note = c.note;
    if (c.note) log.warn("global shortcut:", c.note);
  }

  /**
   * Make `acc` the shortcut. The new one is registered before the old one is
   * let go, so a shortcut another app already owns leaves the old one working.
   * @returns hotkeys.check()'s result, or an error from registering.
   */
  apply(acc) {
    const c = hotkeys.check(acc);
    if (!c.ok || c.hotkey === this.active) { this.resume(); return c; }

    const other = this.others.find((s) => s.active === c.hotkey);
    if (other) {
      this.resume();
      return { ok: false, error: `${hotkeys.display(c.hotkey)} already ${other.does}. Pick another.` };
    }
    if (!this.register(c.hotkey)) {
      this.resume();
      return { ok: false, error: `${hotkeys.display(c.hotkey)} is already used by another app. Pick another.` };
    }
    if (this.active && !this.suspended) this.global.unregister(this.active);
    this.suspended = false;
    this.active = c.hotkey;
    log.info("global shortcut:", c.hotkey, this.does);
    return c;
  }

  /** apply(), and remember the choice. The default stays unsaved, so its fallbacks still apply if it is ever taken. */
  set(acc) {
    const r = this.apply(acc);
    if (r.ok) {
      this.settings.set(this.key, r.hotkey === this.defaults[0] ? undefined : r.hotkey);
      this.note = null;
    }
    return r;
  }

  reset() {
    this.settings.set(this.key, undefined);
    this.start();
    return { ok: !!this.active, hotkey: this.active };
  }

  /** Let go of it for a moment: pressing it would act instead of reaching the recorder in Settings. */
  suspend() {
    if (!this.active || this.suspended) return;
    this.global.unregister(this.active);
    this.suspended = true;
  }

  resume() {
    if (!this.suspended) return;
    this.suspended = false;
    if (!this.register(this.active)) log.warn("could not re-register the global shortcut", this.active);
  }

  register(acc) {
    try {
      return this.global.register(acc, this.run);
    } catch (err) {
      log.error("global shortcut rejected:", acc, err.message);
      return false;
    }
  }

  /** What Settings shows. */
  state() {
    return {
      hotkey: this.active,                          // null: none could be registered
      saved: this.settings.get(this.key) || null,   // null: using the defaults
      default: this.defaults[0],
      note: this.note,
    };
  }
}

module.exports = { Shortcut };
