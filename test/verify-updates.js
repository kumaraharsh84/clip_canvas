// ─── test/verify-updates.js ──────────────────────────────────────────────────
// Checks for src/main/updates.js against a stand-in for electron-updater: it
// looks once a day and not when switched off, installs only when asked to, and
// says in words what went wrong. Nothing is asked of the network.
//
// Usage:  node test/verify-updates.js
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const { EventEmitter } = require("events");
const { Updates } = require(path.join(__dirname, "..", "src", "main", "updates.js"));
const pkg = require("../package.json");

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};
const DAY = 24 * 60 * 60 * 1000;
const coded = (code) => Object.assign(new Error(code), { code });

/** An Updates over a stand-in whose answers \`o\` gives. */
function make(o = {}, kept = {}) {
  const calls = [], states = [];
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => { calls.push("look"); if (o.look instanceof Error) throw o.look; return { isUpdateAvailable: !!o.newer, updateInfo: { version: o.newer || "2.2.0" } }; },
    downloadUpdate: async () => { calls.push("download"); updater.emit("download-progress", { percent: 41.7 }); if (o.download) throw o.download; },
    quitAndInstall: (silent, run) => { calls.push(`install ${silent} ${run}`); if (o.install) updater.emit("error", o.install); },
  });
  const updates = new Updates({
    updater: () => (o.source ? null : updater),
    settings: { get: (k) => kept[k], set: (k, v) => { kept[k] = v; } },
    onChanged: (s) => states.push(s.status + (s.status === "downloading" ? " " + s.percent : "")),
    quitting: (yes) => calls.push("quitting " + yes),
  });
  return { updates, updater, calls, states, kept };
}

(async () => {
  console.log("\n-- looking --");
  {
    const { updates, updater, calls, kept } = make();
    ok("nothing is downloaded or installed by itself", updater.autoDownload === false && updater.autoInstallOnAppQuit === false);
    ok("the number that would tell installations apart is the same for all", /^[0-]+$/.test(updater.requestHeaders["x-user-staging-id"]));
    await updates.daily();
    ok("it looks when it never has, and finds nothing newer", calls.join() === "look" && updates.state().status === "none" && kept.lookedForUpdates > 0);
    await updates.daily();
    ok("not again the same day", calls.length === 1);
    kept.lookedForUpdates = Date.now() - DAY - 1000;
    await updates.daily();
    ok("again the day after", calls.length === 2);
    kept.lookedForUpdates = Date.now() + 40 * DAY;
    await updates.daily();
    ok("and when the clock was set back", calls.length === 3);
    kept.lookedForUpdates = 0;
    updates.setOn(false);
    await updates.daily();
    ok("never when switched off, and that is remembered", calls.length === 3 && kept.lookForUpdates === false && !updates.state().on);
    await updates.look();
    ok("but when asked to", calls.length === 4);
  }
  {
    const { updates, calls } = make();
    await Promise.all([updates.look(), updates.look()]);
    ok("two clicks are one look", calls.length === 1);
  }
  for (const code of ["ERR_UPDATER_NO_PUBLISHED_VERSIONS", "ERR_UPDATER_LATEST_VERSION_NOT_FOUND", "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"]) {
    const { updates } = make({ look: coded(code) });
    await updates.look();
    ok(`no release to install is no error (${code})`, updates.state().status === "none");
  }
  {
    const { updates, kept } = make({ look: new Error("net::ERR_INTERNET_DISCONNECTED") });
    await updates.look();
    ok("without a connection it says so, when asked", updates.state().status === "failed" && /could not be reached/.test(updates.state().error), updates.state().error);
    kept.lookedForUpdates = 0;
    await updates.daily();
    ok("and keeps quiet when it was not", updates.state().status === "idle" && !updates.state().error);
  }

  console.log("\n-- installing --");
  {
    const { updates, calls, states } = make({ newer: "2.3.0" });
    await updates.install();
    ok("there is nothing to install before one was found", calls.length === 0);
    await updates.look();
    ok("a newer version is offered, not installed", updates.state().status === "available" && updates.state().version === "2.3.0" && calls.join() === "look");
    await Promise.all([updates.install(), updates.install()]);
    ok("asked for, it is downloaded once and installed, and the app starts again", calls.join() === "look,download,quitting true,install true true", calls.join());
    ok("the download shows how far it is", states.includes("downloading 41"), states.join(" "));
    await updates.look();
    ok("while it installs, looking does nothing", calls.length === 4);
  }
  {
    const { updates, calls } = make({ newer: "2.3.0", download: new Error("sha512 checksum mismatch") });
    await updates.look();
    await updates.install();
    ok("a download that is not what the release says is not installed", updates.state().status === "failed" && /could not be downloaded. Nothing was changed/.test(updates.state().error) && calls.join() === "look,download", calls.join());
    await updates.look();
    ok("and can be tried again", updates.state().status === "available");
  }
  {
    const { updates, calls } = make({ newer: "2.3.0", install: new Error("spawn EACCES") });
    await updates.look();
    await updates.install();
    ok("an installer that does not start leaves the app running, and says so", updates.state().status === "failed" && /could not be installed/.test(updates.state().error) && calls[calls.length - 1] === "quitting false", calls.join());
  }
  {
    const { updates, calls } = make({ source: true });
    updates.start();
    await updates.look();
    updates.stop();
    ok("run from its source it says that it cannot be updated", !updates.state().possible && calls.length === 0);
  }

  console.log("\n-- the release --");
  const { publish, nsis } = pkg.build;
  ok("updates come from the project's own page", pkg.repository.url === `https://github.com/${publish.owner}/${publish.repo}.git`, `${publish.owner}/${publish.repo}`);
  ok("the installer's name has no spaces, which GitHub would change", !/\s/.test(nsis.artifactName), nsis.artifactName);
  ok("building never publishes", /--publish never/.test(pkg.scripts.build));

  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
