# test/

The checks. Nothing here ships in the app.

```text
test/
  verify-*.js, capture-demo.js   the checks (below)
  fake-clipboard.js              stands in for the real clipboard
  live-copy.js                   a copy of your own database, for the checks that can use one
  seed-db.js                     builds the synthetic database verify-app.js can run on
  settle.js                      waits for the windows the checks drive, however slow the computer
  stand-in.js                    stands in for main.js behind the windows the checks open
```

## Checks

| Script | Runs on | What it checks |
| --- | --- | --- |
| `verify-classify.js` | Node | Clip classification — prose, terminal sessions, code by language — and that the type stored at capture time agrees with what the canvas shows |
| `verify-timecanvas-2d.js` | Node | Calendar and layout invariants on synthetic clips: every day in its weekday's column, wrapping is lossless, boxes never overlap, clips stay in copy order, every card's full text fits, and a new copy moves nothing outside its own day |
| `verify-clipwatch.js` | Node | The clipboard watcher against a fake clipboard: captures once, counts a text copied again but not a program closing, skips launch contents, repeated images, private copies and copy-back, says which program a copy came from and never reads one from a listed program, stays quiet while paused, never lets two polls overlap, retries a failed read or save, reports capture broken and recovered, and refuses a clipboard API it does not know |
| `verify-hotkey.js` | Node | The global shortcut: its defaults, which combinations may be chosen, the canonical form it is saved in, and which one is used when others are taken |
| `verify-privacy.js` | Node | Which texts count as holding a key or token, which ordinary ones must not, how fast that is on a large text, and the list of programs nothing is saved from |
| `verify-updates.js` | Node | Looking for a new version once a day and not when switched off, installing only when asked, and what is said when it fails, against a stand-in for the updater |
| `verify-ipc.js` | Node | That the channels the main process answers, the ones the preload offers, and the events sent and listened for all agree |
| `verify-asset-protocol.js` | Node | The `clip-asset://` handler: serves stored images with the headers the canvas needs, and nothing outside the storage folder, however the path is spelled |
| `verify-db.js` | Electron | The migrations since schema v5, stored categories, the per-day queries the canvas loads through, storage figures, one card per text per day, search on a broad query, one file for identical pictures, the watcher saving into the database (repeats, deleted clips, a save that fails), the program each clip came from, forgetting the last minutes and leaving nothing of deleted text in the file, and the query plans of everything that runs on every copy; `--live` also migrates a copy of your database |
| `verify-vault.js` | Electron | Encryption: the recovery key, the key file, opening with the right key, a wrong one and none, starting anew, converting an unencrypted history with every row kept and nothing readable left, failures and being cut off at every step of that, and what it costs; `--live` also converts a copy of your database |
| `verify-app.js` | Electron | The whole app — database, IPC, preload, renderer, canvas — against a **copy** of your database, or against synthetic clips when there is none (a fresh clone, CI, or `--synthetic`): opens on today, loads a year, a new copy moves nothing else, search reveals a clip, thumbnails and text render, the Settings window records, refuses and resets a shortcut, its privacy list and switches work, the recovery key window encrypts, shows the key and asks for it, a copy left out is announced, a forgotten clip leaves the canvas, and the watcher can run on this Electron's clipboard |
| `verify-quick.js` | Electron | Quick paste: opens on the newest clips, finds as you type, pastes the chosen clip into the program that was in front (a stand-in), closes without a trace, and says when it can only copy |
| `verify-workspaces.js` | Electron | Workspaces in the database, the window and Settings: added, renamed, recoloured, deleted, clips moved and brought back, where copies go against what is in view, searching in all of them; and the first launch |
| `verify-ocr.js` | Electron | The text in a picture: how words are laid out, and Windows' own recognition on a text, code, a table and an empty picture |
| `capture-demo.js` | Electron | The README screenshots, taken from the demo page and its synthetic clips |

```bash
npm test                          # the eight Node checks
npm run lint                      # ESLint
npm run test:db                   # the database and encryption checks
npm run verify:app                # the end-to-end check
npm run verify:quick              # quick paste
npm run verify:workspaces         # workspaces and the first launch
npm run verify:ocr                # the text in a picture
npm run screenshots               # rewrite docs/*.png
```

`verify-app.js --shots=DIR` photographs **your real clipboard history** unless
`--synthetic` is given. `out/` and `shots/` are git-ignored for that reason;
keep those images out of the repository.
