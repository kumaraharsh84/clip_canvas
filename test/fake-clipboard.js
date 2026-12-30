// ─── test/fake-clipboard.js ───────────────────────────────────────────────
// A fake of the parts of Electron's clipboard the watcher uses, for the checks
// that must not touch a real one. Every read is a promise, as in Electron 44
// and later. `extra` holds Windows clipboard formats by their own names; the
// clipboard lists them the way Electron does (osFormat). A picture is "PNG
// bytes" that decodeImage below understands. `seq` and `owned` stand for
// GetClipboardSequenceNumber and GetClipboardOwner, `from` for copysource.js:
// `app` is the program copies are made in, `front` the one in front.
// ─────────────────────────────────────────────────────────────────────────────

const { osFormat } = require("../src/main/clipwatch");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeClipboard() {
  const cb = {
    app: "notepad.exe", front: null,
    from() { return this.owned ? { app: this.app, front: null } : { app: null, front: this.front }; },
    seq: 0, owned: true, text: "", image: null, extra: {}, reads: 0,
    locked: false,      // every call fails, as when another app holds the clipboard
    hasFails: false,    // only has() fails
    delay: 0,           // how long each call takes

    async wait() {
      if (this.delay) await sleep(this.delay);
      if (this.locked) throw new Error("clipboard locked");
    },
    types() {
      return [].concat(this.text ? ["text/plain"] : [], this.image ? ["image/png"] : [],
                       Object.keys(this.extra).map(osFormat));
    },
    async readText() { await this.wait(); return this.text; },
    async has(type) {
      await this.wait();
      if (this.hasFails) throw new Error("has() failed");
      return this.types().includes(type);
    },
    async read() {
      await this.wait();
      this.reads++;
      const data = { "text/plain": Buffer.from(this.text), "image/png": this.image };
      for (const [name, bytes] of Object.entries(this.extra)) data[osFormat(name)] = bytes;
      return [{ types: this.types(), getType: async (type) => new Blob([data[type]]) }];
    },
    async writeText(t) { await this.wait(); this.copyText(t); },

    /** The program that copied closes, writing its data out once more. */
    ownerCloses() { this.owned = false; this.seq++; },

    copyText(t, extra = {}) { this.text = t; this.image = null; this.extra = extra; this.owned = true; this.seq++; },
    copyImage(w, h, fill, text = "") {
      this.image = Buffer.from(JSON.stringify({ w, h, fill }));
      this.text = text; this.extra = {}; this.owned = true; this.seq++;
    },
  };
  return cb;
}

/** What nativeImage.createFromBuffer is to the real watcher. */
function decodeImage(bytes) {
  const { w, h, fill } = JSON.parse(bytes.toString());
  const bmp = Buffer.alloc(w * h * 4, fill);
  return { isEmpty: () => false, getSize: () => ({ width: w, height: h }), toBitmap: () => bmp };
}

module.exports = { fakeClipboard, decodeImage };
