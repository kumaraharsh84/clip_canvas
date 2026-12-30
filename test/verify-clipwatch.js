// ─── test/verify-clipwatch.js ─────────────────────────────────────────────
// Checks for src/main/clipwatch.js, the clipboard watcher, against a fake of
// Electron's asynchronous clipboard -- so on plain Node, with no Electron and
// no real clipboard:
//
//   - a new copy is captured once; what was on the clipboard at launch is not
//   - the same text copied again is a copy; a program that closes and leaves
//     its data behind is not
//   - an image copied again (same pixels) is not captured twice, unless a clip
//     was deleted in between
//   - copies marked private by a password manager are never captured, and a
//     clipboard that cannot be asked whether it is private is not read
//   - a copy says which program it came from; one from a program on the user's
//     list is not even read, nor what that program leaves behind on closing, nor
//     one that lands on the clipboard while another is being read
//   - nothing is read while paused, and resuming skips what was copied meanwhile
//   - ClipCanvas's own copy-back is not captured, even with a poll racing it
//   - polls never overlap, however slow a read is
//   - a failed read or save is retried, not skipped; capture is reported broken after
//     FAIL_ALERT failures in a row, and working again when it recovers
//   - without the sequence number, polling by reading still captures text
//
// Usage:  node test/verify-clipwatch.js
// ─────────────────────────────────────────────────────────────────────────────

const path = require("path");
const { ClipboardWatcher, FAIL_ALERT } = require(path.join(__dirname, "..", "src", "main", "clipwatch.js"));
const { fakeClipboard, decodeImage } = require("./fake-clipboard");

let failures = 0;
const ok = (name, cond, detail) => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${name}${detail ? "   " + detail : ""}`);
};

/** A watcher on `cb` that has taken its first look, as start() makes it. */
async function watcherOn(cb, opts = {}) {
  const got = { text: [], images: 0, png: [], health: [], apps: [], skipped: [] };
  const w = new ClipboardWatcher({
    clipboard: cb,
    decodeImage,
    onText: (t, app) => { if (got.full) throw new Error("disk full"); got.text.push(t); got.apps.push(app); },
    onImage: async (_img, _hash, png, app) => {
      if (got.full) throw new Error("disk full");
      got.images++; got.png.push(png); got.apps.push(app);
    },
    skips: ({ app, front }) => (app || front) === "KeePass.exe",
    onSkipped: ({ app, front }) => got.skipped.push(app || front),
    onHealth: (h) => got.health.push(h),
    sequence: "sequence" in opts ? opts.sequence : () => cb.seq,
    owned: () => cb.owned,
    from: () => cb.from(),
  });
  if (!opts.unprimed) await w.tick();
  return { w, got };
}

// The watcher logs failures; keep that noise out of this report.
async function quietly(fn) {
  const saved = [console.error, console.log, console.warn];
  console.error = console.log = console.warn = () => {};
  try { return await fn(); } finally { [console.error, console.log, console.warn] = saved; }
}

(async () => {
  console.log("\n-- capturing --");
  {
    const cb = fakeClipboard();
    cb.copyText("already there at launch");
    const { w, got } = await watcherOn(cb);
    await w.tick();
    ok("what was on the clipboard at launch is not captured", got.text.length === 0);
    cb.copyText("first copy");
    await w.tick(); await w.tick();
    ok("a new copy is captured once", got.text.length === 1 && got.text[0] === "first copy", JSON.stringify(got.text));

    cb.copyImage(40, 30, 7);
    await w.tick();
    cb.copyImage(40, 30, 7); // the same picture copied again
    await w.tick();
    ok("an image copied again is not captured twice", got.images === 1, `${got.images} captured`);
    ok("the picture's PNG bytes come with it, to be stored as they are",
       Buffer.isBuffer(got.png[0]) && got.png[0].equals(cb.image));
    cb.copyImage(40, 30, 9, "a caption some apps copy with the picture");
    await w.tick();
    ok("a different image is captured, and the text beside it is not", got.images === 2 && got.text.length === 1);
  }

  console.log("\n-- the same thing again --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.copyText("same");
    await w.tick(); await w.tick();
    cb.copyText("same");
    await w.tick(); await w.tick();
    ok("the same text copied twice in a row is two copies", got.text.join() === "same,same", JSON.stringify(got.text));

    cb.ownerCloses();
    await w.tick(); await w.tick();
    ok("the program it came from closing is not a copy", got.text.length === 2, JSON.stringify(got.text));
    cb.copyText("same");
    await w.tick();
    ok("copying it again after that is", got.text.length === 3);

    // Command-line tools copy without a window, and are gone by the next poll.
    cb.copyText("from a script"); cb.owned = false;
    await w.tick();
    cb.copyText("from a script"); cb.owned = false;
    await w.tick();
    ok("so is a copy from a program with no window, repeated", got.text.length === 5, JSON.stringify(got.text));

    cb.copyText("around a picture");
    await w.tick();
    cb.copyImage(10, 10, 3);
    await w.tick();
    cb.copyText("around a picture");
    await w.tick();
    ok("and the same text on both sides of a picture", got.text.length === 7 && got.images === 1, JSON.stringify(got.text));

    cb.copyImage(20, 20, 5);
    await w.tick();
    w.clipsDeleted();
    await w.tick();
    ok("deleting a picture's clip does not bring it back", got.images === 2, `${got.images} captured`);
    cb.ownerCloses();
    await w.tick();
    ok("nor does the program it came from closing", got.images === 2, `${got.images} captured`);
    cb.copyImage(20, 20, 5);
    await w.tick();
    ok("copying that picture again does", got.images === 3, `${got.images} captured`);
    cb.copyImage(20, 20, 5);
    await w.tick();
    ok("and once more in a row is again one copy", got.images === 3, `${got.images} captured`);

    await w.ownWrite(() => cb.writeText("copied back"));
    await w.tick();
    cb.copyText("copied back");
    await w.tick();
    ok("text copied back, then copied by hand, is captured once", got.text.length === 8, JSON.stringify(got.text));
  }

  console.log("\n-- never captured --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.copyText("hunter2", { ExcludeClipboardContentFromMonitorProcessing: Buffer.alloc(0) });
    await w.tick();
    cb.copyText("s3cret", { "Clipboard Viewer Ignore": Buffer.alloc(0) });
    await w.tick();
    const zero = Buffer.alloc(4); zero.writeUInt32LE(0, 0);
    cb.copyText("p4ss", { CanIncludeInClipboardHistory: zero });
    await w.tick();
    ok("copies password managers mark private are skipped", got.text.length === 0, JSON.stringify(got.text));
    const one = Buffer.alloc(4); one.writeUInt32LE(1, 0);
    cb.copyText("allowed in history", { CanIncludeInClipboardHistory: one });
    await w.tick();
    ok("CanIncludeInClipboardHistory = 1 is captured", got.text.length === 1);

    // If the clipboard cannot say whether a copy is private, it is not read.
    cb.copyText("maybe a secret", { ExcludeClipboardContentFromMonitorProcessing: Buffer.alloc(0) });
    cb.hasFails = true;
    await quietly(() => w.tick());
    cb.hasFails = false;
    await quietly(() => w.tick());
    ok("a copy whose privacy could not be checked is not captured", got.text.length === 1, JSON.stringify(got.text));

    w.setPaused(true);
    cb.copyText("copied while paused");
    await w.tick();
    w.setPaused(false);
    await w.tick(); await w.tick();
    ok("nothing is captured while paused, or on resume", got.text.length === 1, JSON.stringify(got.text));
    cb.copyText("copied after resuming");
    await w.tick();
    ok("capture carries on after resuming", got.text.length === 2);

    await w.ownWrite(() => cb.writeText("copied back from ClipCanvas"));
    await w.tick();
    ok("ClipCanvas's own copy-back is not captured", got.text.length === 2, JSON.stringify(got.text));
  }

  console.log("\n-- which program it came from --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.copyText("a note");
    await w.tick();
    cb.app = "SnippingTool.exe";
    cb.copyImage(10, 10, 1);
    await w.tick();
    cb.copyText("from a script"); cb.owned = false;
    await w.tick();
    ok("text and pictures say which program they came from, and a script's say nothing",
       got.apps.join() === "notepad.exe,SnippingTool.exe,", JSON.stringify(got.apps));

    cb.app = "KeePass.exe";
    const reads = cb.reads;
    cb.copyText("a secret");
    await w.tick(); await w.tick();
    ok("a copy from a listed program is not read, and reported once",
       got.text.length === 2 && cb.reads === reads && got.skipped.join() === "KeePass.exe", JSON.stringify(got.skipped));
    ok("its text is not held in memory either", w.lastText !== "a secret");
    cb.ownerCloses();
    await w.tick(); await w.tick();
    ok("nor is it saved when that program closes", got.text.length === 2 && got.skipped.length === 1, JSON.stringify(got.text));

    cb.app = "notepad.exe";
    cb.copyText("an ordinary copy");
    await w.tick();
    ok("the next copy from another program is saved", got.text[2] === "an ordinary copy" && got.apps[3] === "notepad.exe");

    cb.front = "KeePass.exe";
    cb.copyText("copied without a window"); cb.owned = false;
    cb.seq++;
    w.lastOwned = false; // the copy before it had no window either: this is a copy, not a goodbye
    await w.tick();
    ok("when nobody owns the clipboard, the program in front counts", got.text.length === 3 && got.skipped.length === 2,
       JSON.stringify(got.text));
    cb.front = null;
  }
  {
    // Already on the clipboard when ClipCanvas starts, or when capture resumes.
    const cb = fakeClipboard();
    cb.app = "KeePass.exe";
    cb.copyText("a secret from before");
    const { w, got } = await watcherOn(cb);
    cb.ownerCloses();
    await w.tick(); await w.tick();
    ok("a listed program's copy from before launch is not saved when it closes",
       got.text.length === 0 && w.lastText === null, JSON.stringify(got.text));
  }
  {
    // The clipboard changes hands between asking who copied and reading it.
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.delay = 15;
    cb.copyText("an ordinary copy");
    const reading = w.tick();
    await new Promise((r) => setTimeout(r, 5));
    cb.app = "KeePass.exe";
    cb.copyText("a secret, just then");
    await reading; await w.tick(); await w.tick();
    ok("a listed program's copy that lands during a read is not saved", got.text.length === 0, JSON.stringify(got.text));
    cb.app = "notepad.exe";
    cb.copyText("and then a note");
    await w.tick();
    ok("and capture carries on after it", got.text.join() === "and then a note" && got.apps.join() === "notepad.exe");
  }
  {
    const cb = fakeClipboard();
    const w = new ClipboardWatcher({ clipboard: cb, decodeImage, onText() {}, onImage() {}, sequence: null, owned: null, from: null });
    ok("a watcher that cannot tell programs apart says so", !w.knowsPrograms);
  }

  console.log("\n-- a slow clipboard --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.delay = 15;
    cb.copyText("read slowly");
    const reads = cb.reads;
    await Promise.all([w.tick(), w.tick(), w.tick()]);
    ok("polls do not overlap: three ticks during one slow read capture once",
       got.text.length === 1 && cb.reads === reads + 1, `${got.text.length} captured, ${cb.reads - reads} read`);

    const written = w.ownWrite(() => cb.writeText("copied back, slowly"));
    const racing = w.tick(); // arrives while the write is still in progress
    await Promise.all([written, racing]);
    await w.tick();
    ok("a poll that races a copy-back does not capture it", got.text.length === 1, JSON.stringify(got.text));

    cb.delay = 0;
    let failed = null;
    await w.ownWrite(async () => { throw new Error("could not write"); }).catch((err) => { failed = err; });
    cb.copyText("copied after a failed copy-back");
    await w.tick(); await w.tick();
    ok("a copy-back that fails says so, and capture carries on",
       !!failed && got.text[got.text.length - 1] === "copied after a failed copy-back", JSON.stringify(got.text));
  }

  console.log("\n-- when reading fails --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.copyText("copied while another app held the clipboard");
    cb.locked = true;
    await quietly(() => w.tick());
    cb.locked = false;
    await quietly(() => w.tick());
    ok("a failed read is retried on the next poll, not skipped", got.text.length === 1, JSON.stringify(got.text));
    ok("one failure does not report capture as broken", got.health.length === 0, JSON.stringify(got.health));

    // Unchanged clipboards are never read, so it takes a new copy that then
    // cannot be read to make every poll fail.
    cb.copyText("stuck");
    cb.locked = true;
    await quietly(async () => { for (let i = 0; i < FAIL_ALERT + 20; i++) await w.tick(); });
    ok(`capture reported broken after ${FAIL_ALERT} failures in a row, once`,
       got.health.length === 1 && got.health[0] === false, JSON.stringify(got.health));
    cb.locked = false;
    cb.copyText("after recovery");
    await quietly(() => w.tick());
    ok("and working again when reading recovers", got.health.join() === "false,true", JSON.stringify(got.health));
    ok("the copy made then is captured", got.text[got.text.length - 1] === "after recovery");
  }
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    got.full = true;
    cb.copyText("copied while the disk was full");
    await quietly(async () => { for (let i = 0; i < FAIL_ALERT + 3; i++) await w.tick(); });
    ok("while copies cannot be saved, capture is reported broken", got.health.join() === "false", JSON.stringify(got.health));
    got.full = false;
    await quietly(async () => { await w.tick(); await w.tick(); });
    ok("text that could not be saved is saved once it can be, once",
       got.text.join() === "copied while the disk was full" && got.health.join() === "false,true", JSON.stringify(got));
    got.full = true;
    cb.copyImage(12, 12, 4);
    await quietly(() => w.tick());
    got.full = false;
    await quietly(async () => { await w.tick(); await w.tick(); });
    ok("and so is a picture", got.images === 1, `${got.images} captured`);
  }
  {
    // The very first look fails: what was there at launch must still not be captured.
    const cb = fakeClipboard();
    cb.copyText("there at launch, behind a locked clipboard");
    cb.locked = true;
    const { w, got } = await watcherOn(cb, { unprimed: true });
    await quietly(() => w.tick());
    cb.locked = false;
    await quietly(() => w.tick());
    await w.tick();
    ok("a clipboard that could not be read at launch is noted later, not captured", got.text.length === 0, JSON.stringify(got.text));
    cb.copyText("the first real copy");
    await w.tick();
    ok("and the first copy after that is captured", got.text.length === 1 && got.text[0] === "the first real copy");
  }
  {
    // Bytes that claim to be a picture and are not.
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb);
    cb.copyText("text beside a broken picture");
    cb.image = Buffer.from("not a picture");
    await w.tick();
    ok("a picture that does not decode is left, and its text captured", got.images === 0 && got.text.length === 1);
  }

  console.log("\n-- on a clipboard API it does not know --");
  {
    // Electron 43 and earlier: synchronous, with readImage and friends.
    const sync = { readText: () => "", has: () => false, read: () => "", readImage() {}, availableFormats: () => [] };
    let threw = null;
    try { new ClipboardWatcher({ clipboard: sync, decodeImage, onText() {}, onImage() {}, sequence: null }); }
    catch (err) { threw = err; }
    ok("the watcher refuses the synchronous clipboard, saying which Electron it needs",
       !!threw && /synchronous/.test(threw.message) && /Electron 44/.test(threw.message), threw && threw.message);
    threw = null;
    try { new ClipboardWatcher({ clipboard: { readText: async () => "" }, decodeImage, onText() {}, onImage() {}, sequence: null }); }
    catch (err) { threw = err; }
    ok("and one with calls missing, naming them", !!threw && /read, has/.test(threw.message), threw && threw.message);
  }

  console.log("\n-- without the sequence number --");
  {
    const cb = fakeClipboard();
    const { w, got } = await watcherOn(cb, { sequence: null });
    ok("the watcher knows it is polling by reading", !w.usesSequenceNumber);
    cb.copyText("polled");
    await w.tick(); await w.tick();
    ok("text is still captured, once", got.text.length === 1 && got.text[0] === "polled", JSON.stringify(got.text));
    w.clipsDeleted();
    await w.tick(); await w.tick();
    ok("and does not come back when its clip is deleted", got.text.length === 1, JSON.stringify(got.text));
  }

  console.log(failures ? `\n${failures} FAILURE(S)\n` : "\nALL CHECKS PASSED\n");
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
