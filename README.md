<p align="center">
  <img src="src/assets/logo.svg" width="112" alt="ClipCanvas logo: a clipboard holding a mosaic of coloured clips">
</p>

<h1 align="center">ClipCanvas</h1>

<p align="center"><b>Your whole clipboard history, on one zoomable calendar.</b></p>

ClipCanvas keeps everything you copy on Windows — text, code, links and images —
and lays it out on one canvas shaped like a wall calendar. Every day has its own
cell, and it never moves: zoom into a day and it holds its hours, and each hour
holds the clips you copied in it, in the order you copied them. You don't open
folders; you zoom in.

<p align="center">
  <img src="docs/zoom.gif" width="640" alt="Flying from a whole year of clips, through a month, a day and an hour, down to one clip whose every line is readable, and back out">
</p>

- **Everything stays where it is.** A day's place comes from its date alone,
  like a drawing in AutoCAD. Copying something new changes today and nothing
  else; June is always where June was.
- **In the order you copied.** An image copied between two text clips sits
  between them. Nothing is filed away by type.
- **The whole clip.** Every card holds its complete text, never a two-line
  preview. Long clips are small until you zoom in, and then every line is
  readable.
- **When, on every card.** Each clip shows the time you copied it. Copy the
  same text again that day and its card moves to the new time, marked ×2, ×3…;
  its details list every time.
- **Colour says what it is.** Prose, short snippets, links and images each have
  a colour, and so does code in each language: JavaScript, Python, SQL, HTML,
  CSS, JSON / config and shell.
- **Paste it again, anywhere.** `Win+Alt+C` opens a small window over the
  program you are in: the newest clips, or type to find one, and Enter pastes it
  there.
- **Text out of pictures.** One click reads the text in a screenshot, with
  Windows' own recognition, so you can copy it and find the picture by it.
- **Workspaces** keep different things apart, one for each project, say.
- **Local.** One encrypted SQLite file and a folder of images on your own
  machine. Nothing is uploaded.

![A year of clips: every day is a cell, filled with what was copied that day](docs/overview.png)

![One hour: every card is the complete clip, with the time it was copied](docs/hour.png)

| A month | A day |
| --- | --- |
| ![A month, as a wall calendar](docs/month.png) | ![A day of clips, grouped by hour](docs/day.png) |

![One clip, up close: syntax-coloured, complete](docs/clip.png)

<sub>The animation and screenshots are from the demo page (`npm run demo`), which generates
synthetic clips.</sub>

## Quick start

```bash
npm install
npm start       # the first run downloads Electron itself, about 130 MB
```

Or install it like any Windows app: `npm run build` writes
`dist/ClipCanvas-Setup-<version>.exe`. The installer is not code-signed, so
Windows SmartScreen warns the first time it runs: choose *More info*, then
*Run anyway*. What changed in each version is in [CHANGELOG.md](CHANGELOG.md).

The first time, ClipCanvas starts you off with a workspace named Personal and asks
whether you want a second one, for work or a project, say; you name it. Closing the
window hides it; press `Win+Alt+V`, or click the tray icon,
to open or hide it, and quit from the tray menu. It starts with Windows from
then on, in the tray. The shortcuts, capture and start-up are all in
**Settings** (the top bar, `Ctrl+,`, or the tray menu).

If another program already owns `Win+Alt+V`, ClipCanvas falls back to
`Ctrl+Alt+V`, then `Ctrl+Alt+Shift+V`; for `Win+Alt+C`, the same with C.
Settings says which ones it is using.

To build the Windows installer:

```bash
npm run build   # dist/ClipCanvas-Setup-<version>.exe
```

To publish a version that installed ones offer as an update, raise `version` in
`package.json`, build, and attach three files from `dist/` to a GitHub Release
tagged `v<version>`: the installer, its `.blockmap`, and `latest.yml`.

## Using it

| | |
| --- | --- |
| scroll / pinch | zoom toward the cursor |
| drag | pan, with inertia |
| click | select a clip and open its details |
| Shift+drag | draw a box to select every clip in it |
| Ctrl+click | add a clip to the selection, or take it out |
| Ctrl+A | select the clips on screen |
| Delete | move what is selected to Trash; asks first if you starred, pinned or named it |
| Ctrl+Z | take back the last delete or move, then the one before it |
| Win+Alt+C | quick paste, from any program: type to find a clip, Enter pastes it |
| double-click | fly into the box under the cursor |
| right-click / Backspace | fly back out one level |
| F / Home | fit everything |
| T | today |
| + / − · arrows | zoom · pan |
| / | search — results appear as you type; ↑ ↓ and Enter, or click, fly to a clip |
| Ctrl+, | Settings |
| Esc | close search, let go of the selection, then hide the window |

- **Opens on today.** The current day is outlined in green. Scroll out for the
  month, the year, and every year you have.
- **Top bar** — the workspace you are looking at; which clips to show: Active,
  Starred, Pinned, Archived, Trash or All. *Capturing* shows whether copies are
  being saved, and with several workspaces where: *Saving to Personal*. Click it
  to pause. *Today* and *Fit* move the camera.
- **Workspaces** — the menu under the workspace's name opens another one, adds
  one, and with *Save here* sends what you copy there from then on. Looking at
  another workspace does not change where copies go. *Move…* in the details, or
  for a selection, moves clips to another one; Settings renames, recolours and
  deletes them. Each has its own Trash. Search looks in the one you are in, or in
  all of them.
- **Quick paste** — the clip it pastes is on the clipboard, too, and stays there.
  A program that runs as administrator does not accept keys from others; there,
  press Ctrl+V yourself.
- **Details** — the full text or image, an editable title, and Copy back,
  Star, Pin, Archive and Delete. Delete moves a clip to Trash, and asks first
  if you starred, pinned or named it; in Trash,
  Restore brings it back and *Empty trash* deletes everything there for good,
  after telling you how many clips and how much space.
- **Get text** — for an image, in its details. The text appears under the
  picture, to copy or correct, and search finds the picture by it. It is read in
  the languages Windows has text recognition for; a similar-looking letter or a
  lone bracket can be wrong.
- **Many clips at once** — a box or Ctrl+A leaves out starred, pinned and
  named clips, so sweeping up a day cannot delete one unnoticed; Ctrl+click
  still selects them. In Trash, the same selection is restored together.
- **Settings** — change the shortcuts (click the keys, press a new
  combination), pause capture, manage workspaces, choose what is never saved,
  forget the last 10 minutes (also in the tray menu), Start with Windows, look for
  a new version, see how much is stored, and open the storage folder or the log.
  Changes save as you make them.
- **Updates** — an installed ClipCanvas offers a newer version in the top bar, the
  tray menu and Settings, and installs it when you click, not before.
- **Timeline strip** — the days on screen are lit; click a day to fly to it.
- **Info panel** — where you are, what is under the cursor, and how many clips
  of each kind are in view.

## How it works

- **Capture.** The main process asks Windows every 700 ms whether the
  clipboard has changed (`GetClipboardSequenceNumber`, through
  [koffi](https://koffi.dev)) — about a microsecond — and reads the clipboard
  only when it has. Reads are asynchronous (Electron 45), and run strictly
  one after another, so a copy is never captured twice. Images are checked first and saved as PNG under
  `storage/images/YYYY/MM/`, with a 512 px thumbnail beside them for the
  zoomed-out canvas; the same picture copied twice is two clips and one
  file. Text is classified as a link, code or prose and stored in SQLite, as
  one card per text per day. Whatever is already on the clipboard when the app starts is
  not captured, and neither is anything a password manager marks as private,
  copied in a program on the *Never save from* list, or holding a key or token.
  Capture can be paused from the tray or the top bar.
- **Storage.** SQLite, through the build of
  [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) that can
  [encrypt the file](https://github.com/m4heshd/better-sqlite3-multiple-ciphers)
  (ChaCha20-Poly1305), with additive migrations and an FTS5 search index kept in step by triggers.
  Everything that runs on every copy or every keystroke is answered from an
  index or from a bounded number of rows, so it does not slow down as the
  history grows.
  Images reach the window through a `clip-asset://` protocol that resolves
  nothing outside the storage folder.
- **Quick paste.** The window that was in front is noted before the small one
  opens. The chosen clip is put on the clipboard, that window is brought back,
  and Ctrl+V is pressed for you (`SendInput`).
- **Text in a picture.** Windows' own recognition (`Windows.Media.Ocr`), offline,
  called through Windows PowerShell when you ask for it. Its words are laid out
  again from their places in the picture, which keeps the indentation of code and
  reads tables across.
- **Encryption.** A random key is made on the first run and kept in
  `clipcanvas.key`, protected by Windows for your account (DPAPI). The recovery
  key is that same key in a form to write down. A database from before
  encryption is copied, encrypted and compared with the original row by row
  before it takes its place; whenever that is interrupted, one complete
  database is left.
- **Canvas.** A canvas-2D engine in [`src/renderer/canvas`](src/renderer/canvas/README.md):
  a fixed calendar for years, months and days; inside each day an
  order-preserving strip treemap of hours and clips, with per-card font fitting
  so that every card holds its whole text; and four levels of detail, from
  solid tiles to syntax-coloured glyphs.
- **Loading like a map.** Zoomed out, the canvas needs only how many clips of
  each kind every day has — one small query. A day's clips are fetched when its
  cell is big enough on screen to show them, and dropped again when it is far
  away, so the history can grow without the window slowing down. A new copy
  re-reads the counts and reloads today only.
- **Isolation.** The window runs with context isolation and a strict
  Content-Security-Policy. The preload script exposes one function per IPC
  channel, never `ipcRenderer` itself.

## Scripts

| | |
| --- | --- |
| `npm start` | run the app |
| `npm run dev` | run it with DevTools, and show the window at launch |
| `npm run build` | build the Windows installer into `dist/` |
| `npm test` | classification, calendar, layout, clipboard watcher, image-protocol, shortcut, privacy, update and IPC checks, on plain Node |
| `npm run lint` | ESLint (correctness rules only) |
| `npm run test:db` | database migration, per-day queries and encryption (under Electron) |
| `npm run verify:app` | check the real app end to end, against a copy of your database, or synthetic clips when there is none |
| `npm run verify:quick` | quick paste, from its shortcut to the keys it presses (into a stand-in) |
| `npm run verify:workspaces` | workspaces and the first launch, in the database, the window and Settings |
| `npm run verify:ocr` | reading the text in pictures, with Windows' own recognition |
| `npm run bundle` | rebuild the canvas bundle after editing `src/renderer/canvas/` |
| `npm run demo` | serve the demo at <http://localhost:8790> |
| `npm run screenshots` | retake the screenshots in `docs/` from the demo |
| `npm run icons` | rebuild `src/assets/icon.ico` from `logo.svg` |
| `npm run gif` | re-record `docs/zoom.gif` from the demo |

The renderer runs under context isolation, so it loads one prebuilt bundle
instead of modules; the demo page loads the same file. GitHub Actions runs the
lint and the plain-Node checks on every push to `main` and every pull request,
fails if the committed bundle does not match its sources, and on Windows runs
the database and end-to-end checks under Electron.

## Project structure

```text
src/
  main/
    main.js            windows, tray, global shortcut, start with Windows
    ipc.js             every channel the windows may call, and what answers it
    hotkey.js          the shortcuts' defaults and rules; shortcut.js registers them
    clipwatch.js       clipboard watcher: change detection, private copies skipped
    copysource.js      which program a copy came from
    quickpaste.js      the quick paste window, and paste.js: pressing Ctrl+V elsewhere
    ocr.js             the text in a picture (ocr.ps1 asks Windows for it)
    workspaces.js      which workspace is in view, and which one copies go to
    updates.js         looking for a new version, and installing it on a click
    privacy.js         what is not saved: listed programs, keys and tokens
    images.js          how an image is stored: picture, thumbnail, one file per picture
    log.js             the log file
    settings.js        small settings file (shortcuts, pause, privacy, start with Windows)
    db.js              SQLite data layer
    vault.js           opens the database with its key, and encrypts an older one
    dbkey.js           the key: made, kept by Windows, written down as the recovery key
    preload.js         the bridge to the windows: one function per channel
    preload-recovery.js, preload-quick.js  the bridges of the two small windows
    assetProtocol.js   clip-asset:// -- serves stored images
    classifyText.js    the type a captured clip is stored as
  renderer/
    index.html         UI shell
    theme.css          colours and controls shared by the windows
    style.css
    renderer.js        top bar, info panel, details, search
    settings.html      the Settings window (+ settings.css, settings.js)
    quick.html         the quick paste window (+ quick.css, quick.js)
    recovery.html      the recovery key window (+ recovery.css, recovery.js)
    canvas/            the Time Canvas engine -- see its README
    timecanvas.bundle.js   built from canvas/
  assets/              logo.svg (+ logo-small.svg for 16-32 px) and icon.ico built from them
demo/                  the canvas on its own, with synthetic clips (loads the app's bundle)
tools/                 build-icons.js (`npm run icons`), record-gif.js (`npm run gif`)
test/                  checks -- see its README
docs/                  screenshots
```

## Data

Everything is stored in Electron's user-data folder:

```text
C:\Users\<you>\AppData\Roaming\clipcanvas\clipcanvas.db     the database
C:\Users\<you>\AppData\Roaming\clipcanvas\clipcanvas.key    its key, readable by your Windows account only
C:\Users\<you>\AppData\Roaming\clipcanvas\storage\images\   captured images
C:\Users\<you>\AppData\Roaming\clipcanvas\storage\thumbs\   their thumbnails
C:\Users\<you>\AppData\Roaming\clipcanvas\logs\              clipcanvas.log: errors and events
```

The tray menu opens the storage folder and the log.

- `created_at` is Unix **seconds**. Each clip also stores `year`, `month`,
  `day` and `hour`, which the time queries group by.
- Tables: `workspaces`, `clips`, and `clips_fts`, an external-content
  FTS5 index maintained by triggers.
- Migrations are additive — `CREATE TABLE IF NOT EXISTS` and guarded
  `ALTER TABLE … ADD COLUMN` — so an existing install upgrades in place.

## Privacy

- **Your clips never leave this computer.** The history is the database and the
  image folders listed above. ClipCanvas has no account, no sync and no
  telemetry, its windows are not allowed to load anything from the network, and
  the text in pictures is read offline.
- **One thing asks the internet:** an installed ClipCanvas asks GitHub once a day
  whether there is a newer version. GitHub sees that request like a visit to the
  project's page: an internet address, the time and which updater is asking.
  Nothing about you or your clips is sent. Settings switches it off.
- **Everything you copy is kept until you delete it**: text, links and images.
  Delete moves a clip to Trash, and *Empty trash* removes it and its files for
  good. *Forget the last 10 minutes* does the same at once for what you just
  copied. Text deleted for good is overwritten in the database file, not only
  marked as free.
- **Each clip records the program it was copied from**, by the name of its
  `.exe`.
- **The database is encrypted**, so a copy of the file, or the disk in another
  computer, cannot be read without its key. Windows keeps the key for your
  account and ClipCanvas opens without asking, which means it does not protect
  against someone at your unlocked computer or a program running as you.
- **Save the recovery key.** After a password reset, or on a new computer,
  Windows can no longer give ClipCanvas the key; the recovery key is then the
  only way to your history. ClipCanvas shows it at the start, and later under
  *Settings → Privacy*.
- **A history from before encryption** stays readable until you choose *Encrypt*,
  which the app offers when you open it. The old file is overwritten and removed.
- **Images are not encrypted.** They are ordinary PNG files.
- **Never captured:** a copy that an app marks as private, which is what
  password managers do; whatever was on the clipboard when ClipCanvas started;
  anything copied while capture is paused; files copied in Explorer; anything
  from a program on the *Never save from* list in Settings, which starts with
  the common password managers.
- **Keys and tokens are skipped**: text with a private key, a link with a
  password in it, or a key in the form GitHub, OpenAI, Anthropic, Google, AWS,
  Slack, Stripe and others give theirs. The whole text is left out, and the
  window says so. Settings can turn this off.
- **An ordinary password looks like any other text.** Copied from an app that
  does not mark it and is not on the list, it is stored; a password manager
  that runs inside a browser counts as the browser. Pause capture first, or
  use *Forget the last 10 minutes* afterwards.

## Troubleshooting

### `Cannot read properties of undefined (reading 'getPath')`

Electron is running as plain Node because `ELECTRON_RUN_AS_NODE=1` is set in
the shell. Clear it and start again:

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm start
```

### Build fails: `Cannot create symbolic link ... libcrypto.dylib`

`npm run build` downloads electron-builder's `winCodeSign` bundle and extracts
it with 7-Zip. That archive contains **macOS** symlinks, and creating a symlink
on Windows needs either administrator rights or Developer Mode — so extraction
fails, and the build dies during `packaging`, before NSIS ever runs:

```text
ERROR: Cannot create symbolic link : A required privilege is not held by the
client. : ...\winCodeSign\<id>\darwin.12\lib\libcrypto.dylib
```

Nothing in a Windows build needs those `darwin/` files. The fix is to extract
the archive yourself without them, into the exact directory electron-builder
looks for — `winCodeSign-2.6.0`, **not** `winCodeSign`. It will then skip the
download entirely:

```bash
CACHE="$LOCALAPPDATA/electron-builder/Cache/winCodeSign"
./node_modules/7zip-bin/win/x64/7za.exe x -y "$CACHE"/*.7z   -o"$CACHE/winCodeSign-2.6.0" '-xr!darwin'
rm -rf "$CACHE"/[0-9]*          # failed attempts leave numbered temp dirs
```

The permanent alternative is to turn on **Settings → System → For developers →
Developer Mode**, which grants symlink privilege to non-admin users; then the
normal download path works.

### "Your history is locked"

Windows could not give ClipCanvas the key of the database: the password was
reset, the folder comes from another computer or account, or `clipcanvas.key` is
missing. Enter the recovery key. Without it the history cannot be opened by
anyone; *Start a new history* puts the locked file aside, without deleting it.

### Nothing new is being captured

Check the pill in the top bar. *Capture paused*: click it to resume. *Capture
error*: the clipboard cannot be read, or copies cannot be saved (a full disk,
for example) — tray menu → *Open log file* says why. If ClipCanvas was not
running at all, it may not be registered to start with Windows: open it once
with `npm start` and make sure *Start with Windows* is ticked in the tray
menu.

### The window does not appear

Started with Windows, ClipCanvas waits in the tray. Press `Win+Alt+V` (or the shortcut shown
in Settings), or open it from the ClipCanvas icon in the Windows system tray.

### The shortcut does nothing, or another app stopped reacting to it

Another program may own the same shortcut. Open Settings (tray menu →
*Settings…*): it shows the shortcut ClipCanvas is actually using and why. Click
the keys and press a different combination; ClipCanvas refuses Windows' basic
shortcuts and warns about ones apps commonly use.

## Roadmap

- Grouped view for busy hours: folders by kind inside an hour
- Cleanup by hour, day, month and year, with starred and pinned clips protected
- A small always-available capsule near the taskbar, with copy feedback
- Search by date and kind: `today`, `last week`, `images june 2026`
- File and PDF clips

## License

[MIT](LICENSE)
