# Changelog

All notable changes to ClipCanvas. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A 512 px thumbnail is saved with every captured image and used by the
  zoomed-out canvas. Images captured earlier get theirs in the background.
- `npm run verify:app` runs on a fresh clone, against synthetic clips.
- An MIT license.
- The Delete key moves the selected clip to Trash.
- Many clips can be selected and deleted together: Shift+drag draws a box,
  Ctrl+click adds one, Ctrl+A takes those on screen. Starred, pinned and named
  clips are left out of a box and of Ctrl+A.
- Deleting a clip you starred, pinned or named asks first.
- Ctrl+Z, or *Undo* in the bar that follows a delete, brings deleted clips back.
- Each clip records the program it was copied from, shown in its details.
- *Never save from*, in Settings: programs whose copies are not saved. It
  starts with the common password managers.
- Text that holds a private key, an API key, an access token or a link with a
  password in it is not saved, and the window says so. Settings can turn this
  off.
- The database is encrypted. Windows keeps the key for your account, and a
  recovery key opens the history when Windows no longer can. An existing
  history is encrypted when you choose to, once you have saved the recovery key.
  Images stay ordinary files.
- Quick paste: `Win+Alt+C` opens a small window over any program with the newest
  clips. Typing searches, Enter pastes the chosen one there.
- *Get text* reads the text in an image with Windows' own recognition, offline.
  It can be corrected and copied, and search finds the image by it.
- Workspaces can be added, renamed, recoloured and deleted, and clips moved
  between them. The top bar says which one copies are saved to, which is
  remembered and is not changed by looking at another. Search can look in all.
- The first launch asks for the name of a second workspace, beside Personal.
- An installed ClipCanvas looks for a new version once a day and installs it
  when its button is clicked. Settings can turn this off.
- *Forget the last 10 minutes*, in the tray menu and in Settings, deletes what
  was just copied for good. Starred, pinned and named clips stay.

### Changed

- Electron 45. The clipboard watcher and *Copy back* use its asynchronous
  clipboard.
- Text copied more than once in a day is one card, at the time of the last copy.
  The card shows how many times, and its details list them all. Copies made
  before this version stay as they are.
- Identical pictures are stored once, however often they are copied.
- A search that matches more than 1,000 clips is ranked among its newest
  1,000 matches.
- A new installation starts with a single workspace, Personal.
- Opened by hand, ClipCanvas shows its window. Started with Windows, it waits in
  the tray.
- The installer is named `ClipCanvas-Setup-<version>.exe`.
- The corner readout shows the zoom level. Draw timings are shown in
  development runs only.
- Installing from source compiles nothing: the SQLite library comes ready-made.
- The installer leaves out the SQLite library's source code and the binaries
  for other platforms: about 23 MB less on disk.
- Captured pictures are written to disk without holding up the app, and a
  new copy is announced to the windows by its id alone.
- The database no longer keeps a second copy of every clip's text, nor indexes
  that no query uses: smaller, and quicker to save to.

### Fixed

- Text deleted for good no longer stays readable inside the database file.
- Queries that slowed down as the history grew. Day counts, loading a day,
  the duplicate check, storage figures and broad searches take milliseconds
  at 30,000 clips.
- Stored images are read without blocking the main process.
- A copy is not read when the clipboard cannot say whether it is private.
- The same text copied twice in a row counts as a copy again. So does anything
  copied again after its clip was deleted.
- A copy that could not be saved is tried again, not lost, and *Capture error*
  shows while copies cannot be saved.
- Searching for "clip" or "clipboard" finds the clips that say so, not every
  clip.
- Showing *All* clips finds a day's clips directly, not by reading the whole
  history.
- A title is saved on the clip it was typed for, even when another is selected
  at that moment, and when Esc is pressed right after typing it.
- Opening a search result with Enter leaves the search box, so the keys act on
  the clip.
- Uninstalling ClipCanvas removes its Start with Windows entry. An update
  keeps it.

### Removed

- The board selector. No clip could be put on a board.
- IPC channels and database queries the app no longer used.

## [2.2.0] — 2026-09-26

### Added

- Settings window: shortcut, capture, Start with Windows, storage figures,
  the storage folder, the log and the version. Changes save as they are made.
- A recorder for choosing your own shortcut. Windows' basic shortcuts are
  refused, and ones that apps commonly use are allowed with a warning.
- Application logo and icons.

### Changed

- The default shortcut is Win+Alt+V, with Ctrl+Alt+V and Ctrl+Alt+Shift+V as
  fallbacks when another program owns it.
- The default menu bar is hidden.

### Fixed

- A shortcut that cannot be registered is logged and shown in Settings.

## [2.1.0] — 2026-09-26

### Added

- A fixed calendar: years side by side, months in a 4 × 3 grid, days in a
  week grid. A day's place depends only on its date.
- Map-style loading: zoomed out, each day is drawn from clip counts alone,
  and a day's clips load when its cell is large enough on screen.
- The window opens on today. The Today button or `T` flies back to it.
- Search as you type, with arrow keys and Enter.
- Capture status in the top bar, and pause or resume from it.
- Tray menu: Pause capture, Start with Windows, Open log file.
- Trash: restore a clip, or empty Trash after a confirmation.
- An error log at `%APPDATA%\clipcanvas\logs\clipcanvas.log`.

### Changed

- The clipboard is checked through Windows' change counter, so an idle check
  costs about a microsecond.
- Electron 43, electron-builder 26, better-sqlite3 13.
- The window runs in Electron's sandbox.
- Database schema 6: each clip's category is stored.

### Fixed

- Copies that password managers mark as private are never captured.
- A clipboard read that fails once is retried.
- `clip-asset://` serves files from the storage folder only.
- Resizing keeps the centre of the view.

### Removed

- The `electron-store` dependency.

## [2.0.0] — 2026-09-26

- Clipboard capture of text, links and images into SQLite, with additive
  migrations and full-text search.
- The Time Canvas: year → month → day → hour → clip, every card holding its
  complete text, four levels of detail, syntax colour by language.
- Classification of prose, terminal sessions and code by language.
- A demo page with synthetic clips, and a Windows installer.

[Unreleased]: https://github.com/kumaraharsh84/clip_canvas/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/kumaraharsh84/clip_canvas/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/kumaraharsh84/clip_canvas/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/kumaraharsh84/clip_canvas/releases/tag/v2.0.0
