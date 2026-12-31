// ─── src/main/workspaces.js ──────────────────────────────────────────────────
// The workspaces: which one the window shows, which one copies are saved to,
// and making, changing and deleting them.
//
// Those are two different things. Looking something up in another workspace
// must not send the next copies there, so only saveTo changes where they go,
// and it is kept across restarts. The window starts with that one.
//
// The default workspace, Personal, cannot be deleted: it takes the clips of
// the others when they are.
// ─────────────────────────────────────────────────────────────────────────────

class Workspaces {
  /**
   * @param {object}   o
   * @param {object}   o.db
   * @param {object}   o.settings   settings.js; "saveTo" is kept there
   * @param {function} o.ask        async (options) => Electron's showMessageBox
   * @param {function} o.onChanged  (state) => void
   */
  constructor({ db, settings, ask, onChanged }) {
    Object.assign(this, { db, settings, ask, onChanged });
    this.viewing = this.savingTo;
  }

  get list() { return this.db.listWorkspaces(); }

  /** The id of the workspace copies go to: the one chosen, while it exists. */
  get savingTo() { return this.db.workspaceOrDefault(this.settings.get("saveTo")); }

  state() {
    return { list: this.list, viewing: this.viewing, savingTo: this.savingTo };
  }

  view(id) {
    if (this.list.some((w) => w.id === id)) this.viewing = id;
    return this.changed();
  }

  saveTo(id) {
    this.settings.set("saveTo", id);
    return this.changed();
  }

  /** @returns the state, with the id of the new one as `created` */
  create(name) {
    const created = this.db.createWorkspace(name);
    return { ...this.changed(), created };
  }

  update(id, patch) {
    this.db.updateWorkspace(id, patch);
    return this.changed();
  }

  /** Delete one, after asking what is to become of its clips. */
  async remove(id) {
    const workspace = this.list.find((w) => w.id === id);
    const { clips, important, trashed } = this.db.workspaceContents(id);
    const count = (n) => `${n.toLocaleString()} ${n === 1 ? "clip" : "clips"}`;
    const home = this.list.find((w) => w.is_default).name;
    const buttons = clips ? [`Move its clips to ${home}`, "Move them to Trash", "Cancel"] : ["Delete", "Cancel"];
    const { response } = await this.ask({
      type: "warning", title: "ClipCanvas", noLink: true,
      buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1,
      message: `Delete the workspace “${workspace.name}”?`,
      detail: [
        clips ? `It holds ${count(clips)}${important ? `, ${important.toLocaleString()} of them starred, pinned or named` : ""}.` : "It is empty.",
        trashed && `What is in its Trash (${count(trashed)}) goes to ${home}'s Trash.`,
      ].filter(Boolean).join("\n"),
    });
    if (response === buttons.length - 1) return this.state();

    this.db.deleteWorkspace(id, { trash: clips > 0 && response === 1 });
    if (this.viewing === id) this.viewing = this.savingTo;
    return this.changed();
  }

  changed() {
    const state = this.state();
    this.onChanged(state);
    return state;
  }
}

module.exports = { Workspaces };
