// ─── src/main/updates.js ─────────────────────────────────────────────────────
// New versions: looking for them, and installing one when its button is
// clicked. Never by itself.
//
// Looking means asking GitHub for the project's newest release, once a day and
// not at all when switched off in Settings. GitHub learns that somebody at this
// internet address asked, as it does of a visitor to the page; nothing about
// the person or their clips is sent.
//
// electron-updater does the work. A download is used only if it has the
// checksum that the release names (latest.yml, fetched over HTTPS). It would
// also give every installation a number of its own and send it along, for
// releases that only some are to get; here everybody sends the same.
// ─────────────────────────────────────────────────────────────────────────────

const log = require("./log");

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_LOOK_MS = 60 * 1000;      // after launch: signing in to Windows is busy enough
const LOOK_AGAIN_MS = 60 * 60 * 1000; // whether a day has passed; a sleeping computer misses timers

const NOBODY = { "x-user-staging-id": "00000000-0000-0000-0000-000000000000" };

// How electron-updater says that there is no release, or none with an installer.
const NOTHING_THERE = [
  "ERR_UPDATER_NO_PUBLISHED_VERSIONS", "ERR_UPDATER_LATEST_VERSION_NOT_FOUND", "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
];

class Updates {
  /**
   * @param {object}   o
   * @param {function} o.updater    () => electron-updater's autoUpdater, or null where the app
   *                                cannot be updated: run from its source, not installed
   * @param {object}   o.settings   settings.js: "lookForUpdates" and "lookedForUpdates"
   * @param {function} o.onChanged  (state) => void
   * @param {function} o.quitting   (yes) => void: the app is about to quit to be updated, or is not after all
   */
  constructor({ updater, settings, onChanged, quitting }) {
    Object.assign(this, { settings, onChanged, quitting });
    this.updater = updater();
    this.status = "idle"; // idle | looking | none | available | downloading | installing | failed
    this.version = null;  // of the release found
    this.percent = 0;
    this.error = null;
    if (!this.updater) return;
    this.updater.autoDownload = false;
    this.updater.autoInstallOnAppQuit = false;
    this.updater.disableWebInstaller = true; // an installer that would fetch the rest itself: ours is whole
    this.updater.requestHeaders = NOBODY;
    this.updater.logger = { info() {}, debug() {}, warn: (m) => log.warn("update:", m), error() {} }; // errors are logged here
    // Every call that fails also rejects, but for starting the installer.
    this.updater.on("error", (err) => { if (this.status === "installing") this.notInstalled(err); });
    this.updater.on("download-progress", ({ percent }) => this.set({ percent: Math.floor(percent) }));
  }

  get on() { return this.settings.get("lookForUpdates") !== false; }

  state() {
    const { on, status, version, percent, error } = this;
    return { possible: !!this.updater, on, status, version, percent, error, looked: this.settings.get("lookedForUpdates") || null };
  }

  start() {
    if (!this.updater) return;
    this.timers = [setTimeout(() => this.daily(), FIRST_LOOK_MS), setInterval(() => this.daily(), LOOK_AGAIN_MS)];
  }

  stop() {
    for (const t of this.timers || []) clearTimeout(t);
  }

  setOn(on) {
    this.settings.set("lookForUpdates", !!on);
    this.set({});
  }

  async daily() {
    const since = Date.now() - (this.settings.get("lookedForUpdates") || 0);
    // A clock set back would otherwise put it off for as long.
    if (!this.on || (since >= 0 && since < DAY_MS)) return;
    await this.look();
    if (this.status === "failed") this.set({ status: "idle", error: null }); // nobody asked: tomorrow again
  }

  /** Ask for the newest version. Never rejects: what came of it is the status. */
  async look() {
    if (!this.updater || ["looking", "downloading", "installing"].includes(this.status)) return;
    this.set({ status: "looking", error: null });
    try {
      const found = await this.updater.checkForUpdates();
      const newer = !!found && found.isUpdateAvailable;
      this.set({ status: newer ? "available" : "none", version: newer ? found.updateInfo.version : null });
      if (newer) log.info("update: version", this.version, "is available");
    } catch (err) {
      if (NOTHING_THERE.includes(err.code)) this.set({ status: "none", version: null });
      else this.failed("GitHub could not be reached. Try again later.", err);
    }
    this.settings.set("lookedForUpdates", Date.now());
    this.set({});
  }

  /** Download the version found, close ClipCanvas, install it and start again. */
  async install() {
    if (this.status !== "available") return;
    this.set({ status: "downloading", percent: 0, error: null });
    try {
      await this.updater.downloadUpdate();
      this.set({ status: "installing" });
      log.info("update: installing", this.version);
    } catch (err) {
      this.failed("The new version could not be downloaded. Nothing was changed.", err);
      return;
    }
    this.quitting(true);
    try {
      this.updater.quitAndInstall(true, true); // no installer windows; start again afterwards
    } catch (err) {
      this.notInstalled(err);
    }
  }

  notInstalled(err) {
    this.quitting(false);
    this.failed("The new version could not be installed. Nothing was changed.", err);
  }

  failed(error, cause) {
    log.error("update:", cause);
    this.set({ status: "failed", error });
  }

  set(changes) {
    Object.assign(this, changes);
    this.onChanged(this.state());
  }
}

module.exports = { Updates };
