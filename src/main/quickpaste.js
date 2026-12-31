// ─── src/main/quickpaste.js ──────────────────────────────────────────────────
// Quick paste: a small window over whatever you are doing. Its shortcut opens
// it with the newest clips, typing searches, and Enter pastes the chosen one
// into the program you were in.
//
// That program's window is noted before this one takes the keyboard. The clip
// goes on the clipboard first, and stays there: where pasting for you is not
// possible (paste.js), Ctrl+V still works, and a notification says so.
//
// Making a window takes a second or more, and whatever is typed meanwhile would
// end up in the other program. So it is made soon after the start (prepare),
// and from then on only shown and hidden.
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const log = require("./log");

const WIDTH = 560;
const HEIGHT = 440;
const TEXT_MAX = 200;  // characters of a clip its row can show
const LIST_MAX = 60;   // rows

class QuickPaste {
  /**
   * @param {object}   o
   * @param {object}   o.electron   { BrowserWindow, screen, Notification }
   * @param {object}   o.webPreferences
   * @param {object}   o.db
   * @param {object|null} o.paste   paste.loadPaste()
   * @param {function} o.copyBack   async (id) => put that clip on the clipboard
   * @param {object}   o.workspaces Workspaces (workspaces.js)
   * @param {function} [o.onWindow] (window) => void, when it has been made
   */
  constructor({ electron, webPreferences, db, workspaces, paste, copyBack, onWindow = () => {} }) {
    Object.assign(this, { electron, webPreferences, db, workspaces, copyBack, onWindow });
    this.keys = paste;
    this.win = null;
    this.ready = false;  // it can be shown
    this.wanted = false; // and is to be, as soon as it can
    this.target = null;  // the window to paste into
  }

  prepare() {
    if (!this.win) this.create();
  }

  toggle() {
    if (this.win && this.win.isVisible()) this.close(); else this.open();
  }

  open() {
    this.target = this.keys && this.keys.front();
    this.prepare();
    if (this.ready) this.show(); else this.wanted = true;
  }

  create() {
    const win = this.win = new this.electron.BrowserWindow({
      width: WIDTH, height: HEIGHT,
      show: false, frame: false, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
      backgroundColor: "#121820",
      title: "ClipCanvas quick paste",
      webPreferences: { ...this.webPreferences, preload: path.join(__dirname, "preload-quick.js") },
    });
    win.loadFile(path.join(__dirname, "..", "renderer", "quick.html"));
    win.once("ready-to-show", () => {
      this.ready = true;
      if (this.wanted) this.show();
    });
    win.on("blur", () => win.hide()); // another program was clicked
    win.on("closed", () => { this.win = null; this.ready = false; });
    this.onWindow(win);
  }

  /** On the screen the mouse is on, a little above the middle. */
  show() {
    this.wanted = false;
    const { screen } = this.electron;
    const { x, y, width, height } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    this.win.setBounds({
      x: Math.round(x + (width - WIDTH) / 2), y: Math.round(y + (height - HEIGHT) * 0.4), width: WIDTH, height: HEIGHT,
    });
    this.win.webContents.send("quick:shown");
    this.win.show();
    this.win.focus();
  }

  /** Back to where you were. Before hiding: only the program in front may choose the next. */
  close() {
    if (this.target) this.keys.focus(this.target);
    this.win.hide();
  }

  /**
   * The newest clips of every workspace, or those matching `query`: what a row
   * shows of each. One from another workspace than copies are saved to says so.
   */
  list(query) {
    const clips = String(query || "").trim()
      ? this.db.searchClips({ query, limit: LIST_MAX })
      : this.db.recentClips(LIST_MAX);
    const { list, savingTo } = this.workspaces.state();
    const others = new Map(list.filter((w) => w.id !== savingTo).map((w) => [w.id, { name: w.name, color: w.color }]));
    return clips.map((c) => ({
      id: c.id,
      type: c.type,
      title: c.title,
      text: (c.content || c.image_text || "").slice(0, TEXT_MAX * 4).replace(/\s+/g, " ").trim().slice(0, TEXT_MAX),
      image: c.type === "image" ? c.thumbnail_path || c.asset_path : null,
      created_at: c.created_at,
      is_starred: c.is_starred,
      is_pinned: c.is_pinned,
      workspace: others.get(c.workspace_id) || null,
    }));
  }

  /** Throws when the clip cannot be put on the clipboard; the window stays open then. */
  async pick(id) {
    await this.copyBack(id);
    this.close();
    if (this.target && await this.keys.into(this.target)) return;
    log.info("quick paste: the clip was copied, not pasted");
    new this.electron.Notification({ title: "Copied", body: "Press Ctrl+V to paste it." }).show();
  }
}

module.exports = { QuickPaste };
