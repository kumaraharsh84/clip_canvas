// ─── src/renderer/renderer.js ────────────────────────────────────────────────
// UI shell around the Time Canvas.
//
// This process has no require and no filesystem (contextIsolation is on), so
// everything goes through window.api from preload.js, and the canvas engine
// arrives as timecanvas.bundle.js -- rebuild it with `npm run bundle` after
// editing anything under src/renderer/canvas/.
//
// The canvas asks for data itself, through the source built in makeSource():
// clip counts per day for the whole history, and full clips only for the days
// on screen. Every change here (a capture, an edit, a filter) therefore comes
// down to tc.refresh() or tc.setSource() -- never "reload everything".
//
// Navigation keys (F, T, +/-, arrows, Backspace) belong to the canvas
// controls. This file handles app-level keys: "/" to search, Ctrl+A to select
// what is on screen, Delete to move the selection to Trash, Ctrl+Z to bring it
// back, Ctrl+, for Settings, Escape to close.
// ─────────────────────────────────────────────────────────────────────────────

(function () {
  "use strict";

  const { mountTimeCanvas, mountTimelineStrip, nameOf, isImportant } = window.ClipCanvasTimeCanvas;
  const api = window.api;

  const THUMB_WIDTH = 512; // as in src/main/images.js

  const $ = (id) => document.getElementById(id);
  const el = {
    workspace: $("workspace"), filter: $("filter"),
    workspaces: $("workspaces"), workspaceList: $("workspace-list"), workspaceNew: $("workspace-new"),
    workspaceName: $("workspace-name"), workspaceError: $("workspace-error"), move: $("move"), dMove: $("d-move"),
    search: $("search"), today: $("today"), fit: $("fit"), reload: $("reload"),
    capture: $("capture"), emptyTrash: $("empty-trash"), update: $("update"), settings: $("settings"),
    status: $("status"),
    stage: $("time-container"), hud: $("hud"), details: $("details"),
    results: $("results"), empty: $("empty"), legend: $("legend"), bar: $("bar"), timeline: $("timeline"),
    infoPath: $("info-path"), infoTitle: $("info-title"),
    infoMeta: $("info-meta"), infoCats: $("info-cats"),
    dType: $("d-type"), dWhen: $("d-when"), dTitle: $("d-title"),
    dBody: $("d-bodywrap"), dMeta: $("d-meta"), dClose: $("d-close"), dCopies: $("d-copies"),
    dCopy: $("d-copy"), dStar: $("d-star"), dPin: $("d-pin"),
    dArchive: $("d-archive"), dDelete: $("d-delete"), dRestore: $("d-restore"),
    dRead: $("d-read"), dText: $("d-text"), dWords: $("d-words"), dCopyText: $("d-copy-text"),
    welcome: $("welcome"), ask: $("ask"), askTitle: $("ask-title"), askWhy: $("ask-why"),
  };

  let tc = null;
  let selected = null;
  let selectedNode = null;
  let marks = [];       // several clips selected together; then `selected` is null
  const undoable = [];  // each delete, { ids }, and each move, { ids, from }, newest last
  let ws = null;        // { list, viewing, savingTo }, as workspaces.js answers it
  let switched = null;  // the clips of the workspace last switched to, loaded
  let everywhere = false; // whether search looks in every workspace
  let barTimer = null;
  let refreshTimer = null;
  let infoRaf = null;
  let hovered = null;
  let searchTimer = null;
  let searchSeq = 0;
  let hits = [];
  let activeHit = -1;
  let capture = null;   // the last state setCaptureUi was given
  let paused = false;
  let skippedAt = null; // when the last copy left out on purpose was made
  let notice = "";      // about it, until it has been shown
  let dev = false; // a development run (npm run dev): the readout shows draw timings too
  let hudText = "";

  init().catch(fatal);

  async function init() {
    tc = mountTimeCanvas(el.stage, {
      onSelect,
      onMarks,
      onFrame,
      onHover: (node) => { hovered = node; scheduleInfo(); },
      // Assets are served by the clip-asset:// handler registered in main.js,
      // which resolves only inside the storage folder. Up to THUMB_WIDTH the
      // thumbnail saved at capture is enough; the full picture is asked for
      // above that, and stands in if the thumbnail has gone missing.
      resolveImage: (clip, size) => {
        const full = assetUrl(clip.asset_path);
        return clip.thumbnail_path && size <= THUMB_WIDTH ? [assetUrl(clip.thumbnail_path), full] : [full];
      },
    });
    mountTimelineStrip(el.timeline, tc);
    tc.onData(onData);

    // Handle for the headless harnesses in test/ to drive the camera and
    // read layout state. Deliberately the only global this file creates.
    window.__tc = tc;

    wireEvents();
    await Promise.all([
      api.workspaces.get().then(setWorkspaces).then(api.capture.state).then(setCaptureUi),
      api.updates.get().then(setUpdateUi),
      api.settings.get().then((s) => {
        dev = s.dev;
        if (s.welcome) showWelcome(s);
      }),
    ]);
    // The app opens on today: the current day is the working place, and the
    // rest of history is one zoom-out away.
    await tc.setSource(makeSource(), { view: "today" });
  }

  /** The first launch: a workspace for each use its owner names, then get out of the way. */
  function showWelcome({ shortcuts }) {
    const project = $("welcome-project"), name = $("welcome-name");
    const keys = (acc) => acc.split("+").map((k) => (k === "Super" ? "Win" : k)).join(" + ");
    const { open, quick } = shortcuts;
    $("welcome-keys").textContent = [
      open.hotkey && `${keys(open.hotkey)} opens this window from any app.`,
      quick.hotkey && `${keys(quick.hotkey)} pastes something you copied before.`,
    ].filter(Boolean).join(" ");
    name.addEventListener("input", () => { project.checked = !!name.value.trim(); });
    el.welcome.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const uses = [...el.welcome.querySelectorAll(".use input[value]:checked")].map((i) => i.value);
      if (project.checked && name.value.trim()) uses.push(name.value);
      for (const use of uses) await api.workspaces.create(use).catch(() => {}); // the same name twice
      el.welcome.close();
    });
    // Esc closes it too: whatever was answered, it is not asked again.
    el.welcome.addEventListener("close", () => api.app.welcomed(), { once: true });
    el.welcome.showModal();
  }

  // ── Workspaces ─────────────────────────────────────────────────────────────
  // Which one is looked at and which one copies go to are chosen apart
  // (workspaces.js): the button on the left shows the first, the capture button
  // the second.
  function setWorkspaces(state) {
    ws = state;
    const many = ws.list.length > 1;
    el.workspace.querySelector(".dot").style.background = viewed().color;
    el.workspace.querySelector(".name").textContent = viewed().name;
    el.dMove.hidden = !many || !!(selected && selected.deleted_at);
    el.workspaceList.replaceChildren(...ws.list.map((w) => {
      const pick = workspaceButton(w, w.id === ws.viewing, () => { el.workspaces.hidePopover(); view(w.id); });
      if (!many) return h("div", "item", pick);
      const saving = w.id === ws.savingTo;
      const save = h("button", "save" + (saving ? " on" : ""), saving ? "✓ saving here" : "Save here");
      save.disabled = saving;
      save.title = saving ? "What you copy is saved here" : `Save what you copy in ${w.name} from now on`;
      save.addEventListener("click", () => api.workspaces.saveTo(w.id));
      return h("div", "item", pick, save);
    }));
  }

  function viewed() { return ws.list.find((w) => w.id === ws.viewing); }

  function workspaceButton(w, on, click) {
    const dot = h("span", "dot");
    dot.style.background = w.color;
    const b = h("button", "pick" + (on ? " on" : ""), dot, h("span", "name", w.name), h("span", "n", w.clip_count.toLocaleString()));
    b.addEventListener("click", click);
    return b;
  }

  /**
   * Main says what changed, here or in Settings. Another one in view: load its
   * clips. A change made here arrives twice, as the answer and as the event;
   * whichever comes first loads, and both wait for that.
   */
  async function onWorkspaces(state) {
    const was = ws.viewing;
    if (state.savingTo !== ws.savingTo) el.bar.hidden = true; // it may say where copies went until now
    setWorkspaces(state);
    setCaptureUi(capture);
    if (ws.viewing !== was) { deselect(); switched = resource(); }
    await switched;
  }

  async function view(id) {
    if (id !== ws.viewing) await onWorkspaces(await api.workspaces.view(id));
  }

  async function addWorkspace() {
    try {
      const { created } = await api.workspaces.create(el.workspaceName.value);
      el.workspaceName.value = "";
      el.workspaces.hidePopover();
      await view(created);
      const { name } = viewed();
      showBar(`${name} is ready. Copies still go to ${savingTo().name}.`,
        [[`Save them in ${name}`, () => { el.bar.hidden = true; api.workspaces.saveTo(created); }]], 12000);
    } catch (err) {
      el.workspaceError.textContent = err.message;
    }
  }

  function savingTo() { return ws.list.find((w) => w.id === ws.savingTo); }

  /** Offer the other workspaces for the selection, beside the button that was pressed. */
  function offerMove(button) {
    el.move.replaceChildren(...ws.list.filter((w) => w.id !== ws.viewing).map((w) =>
      h("div", "item", workspaceButton(w, false, () => { el.move.hidePopover(); moveSelected(w); }))));
    el.move.showPopover({ source: button });
  }

  async function moveSelected(to) {
    const ids = selection(false).map((c) => c.id);
    if (!ids.length) return;
    undoable.push({ ids, from: ws.viewing });
    deselect();
    await api.clips.move(ids, to.id);
    refreshSoon();
    showBar(`${clipsText(ids.length)} moved to ${to.name}`, [["Undo", undo]], 8000);
  }

  // ── Data ───────────────────────────────────────────────────────────────────
  /**
   * What the canvas loads through: the current filter. The main process adds
   * the workspace in view (ipc.js).
   */
  function makeSource() {
    const opts = { filter: el.filter.value };
    return {
      dayCounts: () => api.clips.dayCounts(opts),
      forDays: (days) => api.clips.forDays({ ...opts, days }),
    };
  }

  /** The filter or the workspace changed: same place in time, different clips. */
  async function resource() {
    el.emptyTrash.hidden = el.filter.value !== "trash";
    status("loading…");
    await tc.setSource(makeSource(), { view: "keep" });
  }

  /** Coalesce bursts: a run of copies must not refetch once per clip. */
  function refreshSoon() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => tc.refresh(), 250);
  }

  function onData(root) {
    renderLegend(root);
    scheduleInfo();
    const days = countDays(root);
    status(`${clipsText(root.count)} · ${days} ${days === 1 ? "day" : "days"}`);

    el.empty.hidden = root.count > 0;
    if (!root.count) {
      el.empty.innerHTML = el.filter.value === "trash"
        ? "<b>Trash is empty</b>"
        : el.filter.value === "active"
          ? `<b>No clips here yet</b><div>${ws.viewing === ws.savingTo
              ? "Copy something — it lands on today automatically."
              : `What you copy is saved in ${esc(savingTo().name)}. Choose <i>Save here</i> in the menu above to change that.`}</div>`
          : "<b>Nothing matches this filter</b>";
    }
  }

  function countDays(root) {
    let n = 0;
    for (const d of root.dayIndex.values()) if (d.count) n++;
    return n;
  }

  // ── Capture state ──────────────────────────────────────────────────────────
  /**
   * { paused, error, skipped } from main: error means copies cannot be read or
   * saved; skipped is the last copy left out on purpose, { at, why } or null.
   */
  function setCaptureUi(s) {
    capture = s;
    paused = s.paused;
    const error = !paused && s.error;
    el.capture.replaceChildren(h("span", "capture-text", error ? "Capture error" : paused ? "Capture paused"
      : ws.list.length > 1 ? `Saving to ${savingTo().name}` : "Capturing"));
    el.capture.classList.toggle("paused", paused);
    el.capture.classList.toggle("error", error);
    el.capture.title = error
      ? "ClipCanvas cannot save what you copy right now. Tray menu → Open log file shows why."
      : paused
        ? "Nothing you copy is being saved. Click to resume."
        : "Everything you copy is saved. Click to pause.";
    if (s.skipped) {
      const text = `Copied at ${timeText(s.skipped.at)} and not saved: ${s.skipped.why}.`;
      el.capture.title += "\n" + text;
      if (s.skipped.at !== skippedAt) notice = text;
      skippedAt = s.skipped.at;
      showNotice();
    }
  }

  /** A new version: a button in the top bar while there is one, and how far its download is. */
  function setUpdateUi({ status, version, percent, error }) {
    const text = {
      available: `Update to ${version}`, downloading: `Downloading ${percent}%`, installing: "Restarting…",
    }[status];
    if (status === "failed" && !el.update.hidden) showBar(error, [], 8000);
    el.update.hidden = !text;
    el.update.textContent = text || "";
    el.update.disabled = status !== "available";
  }

  /** The window is mostly hidden while things are copied: wait until it is seen. */
  function showNotice() {
    if (!notice || document.hidden || marks.length) return;
    showBar(notice, [["Settings", () => api.window.openSettings()]], 10000);
    notice = "";
  }

  // ── Info panel ─────────────────────────────────────────────────────────────
  // Where you are, and what is under the cursor. Falls back to the selection,
  // then to wherever the camera is.
  function scheduleInfo() {
    if (infoRaf != null) return;
    infoRaf = requestAnimationFrame(() => { infoRaf = null; renderInfo(); });
  }

  function renderInfo() {
    const d = tc.describe(hovered || selectedNode || tc.framed());

    const { path } = d;
    el.infoPath.innerHTML = path.length
      ? path.map((p, i) => (i === path.length - 1 ? `<b>${esc(p)}</b>` : esc(p))).join(" › ")
      : "<b>Everything</b>";

    if (d.kind === "clip") {
      el.infoTitle.textContent = "";
      el.infoTitle.append(swatch(d.color), " " + d.title);
      const lines = [d.when];
      if (d.copies.length) lines.push(`copied ${d.copies.length} times that day`);
      if (d.chars != null) {
        lines.push(`${d.chars.toLocaleString()} chars · ${d.lines.toLocaleString()} lines` +
                   (d.columns > 1 ? ` · ${d.columns} columns` : ""));
        lines.push(d.textScale >= 0.999
          ? "text at full size"
          : `text at ${(d.textScale * 100).toFixed(0)}% — readable from ${d.readableAt.toFixed(1)}× zoom`);
      } else {
        lines.push("image");
      }
      el.infoMeta.textContent = lines.join("\n");
      el.infoCats.innerHTML = "";
    } else {
      el.infoTitle.textContent = d.title;
      el.infoMeta.textContent = d.count
        ? clipsText(d.count) + (d.span ? `\n${d.span}` : "")
        : "nothing copied";
      el.infoCats.replaceChildren(...d.categories.slice(0, 6).map((c) =>
        h("div", "row", swatch(c.color), c.label, h("span", "n", String(c.count)))));
    }
  }

  function renderLegend(root) {
    const byId = tc.categoryById;
    el.legend.replaceChildren(...Object.entries(root.cats)
      .sort((a, b) => b[1] - a[1])
      .map(([id, n]) => h("span", "chip", swatch(byId[id].ink), byId[id].label + " ", h("span", "n", String(n)))));
    el.legend.hidden = !el.legend.children.length;
  }

  function onFrame(s) {
    if (!hovered && !selectedNode) scheduleInfo(); // the camera moved
    // Where the zoom is, on the ladder from 500% years to 100% clips.
    // A development run adds what the frame cost.
    const text = dev
      ? `draw ${s.ms.toFixed(1)} ms · ${s.level} ${s.zoomLabel} · ${s.cards} cards · ` +
        `${s.loadedDays} days loaded (${s.loadedClips} clips) · ${s.textures} textures`
      : `${s.level} · ${s.zoomLabel}`;
    // Written only when it changes: outside dev runs that is once per level,
    // not once per frame.
    if (text !== hudText) el.hud.textContent = hudText = text;
  }

  // ── Selection / details ────────────────────────────────────────────────────
  function onSelect(clip, node) {
    selected = clip;
    selectedNode = node;
    scheduleInfo();
    if (!clip) { el.details.hidden = true; return; }

    el.details.hidden = false;
    const d = tc.describe(node);
    el.dType.textContent = d.category;
    el.dType.style.color = d.color;
    el.dType.style.borderColor = d.color + "66";
    el.dWhen.textContent = d.when;
    el.dTitle.value = clip.title || "";
    const { copies } = d;
    el.dCopies.hidden = !copies.length;
    el.dCopies.textContent = copies.length ? `Copied ${copies.length} times: ${copies.join(" · ")}` : "";

    el.dStar.classList.toggle("on", !!clip.is_starred);
    el.dPin.classList.toggle("on", !!clip.is_pinned);
    el.dArchive.classList.toggle("on", !!clip.is_archived);
    const trashed = !!clip.deleted_at;
    el.dDelete.hidden = trashed;
    el.dRestore.hidden = !trashed;
    el.dMove.hidden = trashed || ws.list.length < 2;

    el.dMeta.textContent =
      `#${clip.id} · ${fmtBytes(clip.file_size_bytes)}` +
      // "clipboard" is what a clip says whose program is not known.
      (clip.source && clip.source !== "clipboard" ? ` · from ${clip.source.replace(/\.exe$/i, "")}` : "") +
      (clip.tags.length ? " · " + clip.tags.join(", ") : "") +
      (trashed ? " · in Trash" : "");

    el.dRead.hidden = clip.type !== "image" || !!clip.image_text;
    el.dText.hidden = !clip.image_text;
    el.dWords.value = clip.image_text || "";

    if (clip.type === "image") {
      const img = document.createElement("img");
      img.alt = "clip " + clip.id;
      img.src = assetUrl(clip.asset_path);
      el.dBody.replaceChildren(img);
    } else {
      const pre = document.createElement("pre");
      pre.textContent = clip.content || "";
      el.dBody.replaceChildren(pre);
    }
  }

  function patchSelected(patch) {
    return changeSelected((id) => api.clips.update(id, patch));
  }

  /** `change` answers the clip as it then is. */
  async function changeSelected(change) {
    const clip = selected;
    if (!clip) return;
    Object.assign(clip, await change(clip.id));
    if (clip === selected) onSelect(clip, selectedNode); // another may be selected by now
    refreshSoon();
  }

  /** Read the text in the open image. The button shows it is at work, and cannot start it twice. */
  async function readImage() {
    const clip = selected;
    el.bar.hidden = true; // what the last try said
    el.dRead.disabled = true;
    el.dRead.textContent = "Reading…";
    try {
      await changeSelected(api.clips.readImage);
      if (!clip.image_text) showBar("There is no text in this image.", [], 5000);
    } catch (err) {
      showBar(err.message, [], 10000);
    } finally {
      el.dRead.disabled = false;
      el.dRead.textContent = "Get text";
    }
  }

  function deselect() {
    tc.select(null);
  }

  function onMarks(clips, leftOut) {
    marks = clips;
    if (!clips.length) {
      if (leftOut) showBar("Starred, pinned and named clips are left out. Ctrl+click selects one.", [], 5000);
      else el.bar.hidden = true;
      return;
    }
    showBar(`${clipsText(clips.length)} selected` + (leftOut ? ` · ${leftOut} starred, pinned or named left out` : ""), [
      ...(el.filter.value === "trash" ? [["Restore", restoreSelected]] : [
        ["Delete", deleteSelected, "danger"],
        ...(ws.list.length > 1 ? [["Move…", (e) => offerMove(e.currentTarget)]] : []),
      ]),
      ["Clear", deselect],
    ]);
  }

  /** The clips selected, if they are in Trash (or not). */
  function selection(inTrash) {
    return (selected ? [selected] : marks).filter((c) => !!c.deleted_at === inTrash);
  }

  /**
   * Move the selection to Trash: the Delete buttons and the Delete key.
   * Deselects first, so a second press finds nothing to delete.
   */
  async function deleteSelected() {
    const clips = selection(false);
    if (!clips.length || (clips.some(isImportant) && !(await sureToDelete(clips)))) return;
    const ids = clips.map((c) => c.id);
    undoable.push({ ids });
    deselect();
    await api.clips.remove(ids);
    refreshSoon();
    showBar(`${clipsText(ids.length)} moved to Trash`, [["Undo", undo]], 8000);
  }

  /** Ask before deleting clips that matter, saying why they do. Enter and Esc keep them. */
  function sureToDelete(clips) {
    let why;
    if (clips.length === 1) {
      const [c] = clips;
      why = "You " + new Intl.ListFormat("en").format([
        nameOf(c) && `named it “${nameOf(c)}”`, c.is_starred && "starred it", c.is_pinned && "pinned it",
      ].filter(Boolean)) + ".";
    } else {
      const n = clips.filter(isImportant).length;
      why = `You starred, pinned or named ${n === clips.length ? "all" : n.toLocaleString()} of them.`;
    }
    el.askTitle.textContent = "Are you sure you want to delete " +
      (clips.length === 1 ? "this clip?" : `these ${clipsText(clips.length)}?`);
    el.askWhy.textContent = why;
    el.ask.returnValue = "";
    el.ask.showModal();
    return new Promise((resolve) => {
      el.ask.addEventListener("close", () => resolve(el.ask.returnValue === "delete"), { once: true });
    });
  }

  async function restore(ids) {
    deselect();
    await api.clips.restore(ids);
    refreshSoon();
    showBar(`${clipsText(ids.length)} restored`, [], 3000);
  }

  function restoreSelected() { restore(selection(true).map((c) => c.id)); }

  /** Take back the last delete or move, then the one before it, and so on. */
  async function undo() {
    const last = undoable.pop();
    if (!last) { showBar("Nothing to undo", [], 3000); return; }
    if (!last.from) { restore(last.ids); return; }
    deselect();
    try {
      await api.clips.move(last.ids, last.from);
      showBar(`${clipsText(last.ids.length)} moved back to ${ws.list.find((w) => w.id === last.from).name}`, [], 3000);
    } catch (err) {
      showBar(err.message, [], 5000);
    }
    refreshSoon();
  }

  /** Clips deleted for good from the tray or Settings: let go of them here too. */
  function onForgotten(ids) {
    const gone = new Set(ids);
    if ((selected && gone.has(selected.id)) || marks.some((c) => gone.has(c.id))) deselect();
    undoable.splice(0, undoable.length,
      ...undoable.map((u) => ({ ...u, ids: u.ids.filter((id) => !gone.has(id)) })).filter((u) => u.ids.length));
    refreshSoon();
    showBar(`${clipsText(ids.length)} forgotten`, [], 4000);
  }

  function selectVisible() {
    tc.markVisible();
    if (el.bar.hidden) showBar("No clips to select here. Zoom in until you see them.", [], 4000);
  }

  /** What is selected or was just done, and what can be done about it. */
  function showBar(text, actions, ms) {
    clearTimeout(barTimer);
    el.bar.replaceChildren(text, ...actions.map(([label, fn, cls]) => {
      const b = h("button", cls, label);
      b.addEventListener("click", fn);
      return b;
    }));
    el.bar.hidden = false;
    if (ms) barTimer = setTimeout(() => { el.bar.hidden = true; }, ms);
  }

  // ── Search ─────────────────────────────────────────────────────────────────
  // Runs as you type (fts5 prefix-matches the last word, see db.ftsQuery).
  // Enter opens the highlighted result; arrows move the highlight.
  function searchSoon() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 140);
  }

  async function runSearch() {
    const q = el.search.value.trim();
    const seq = ++searchSeq;
    if (!q) { closeResults(); return; }

    let found;
    try {
      found = await api.clips.search({ query: q, everywhere });
    } catch (err) {
      found = [];
      console.error(err);
    }
    if (seq !== searchSeq) return; // a newer keystroke already answered

    hits = found;
    activeHit = hits.length ? 0 : -1;
    el.results.hidden = false;
    const where = ws.list.length < 2 ? "" : `
      <button id="everywhere">${everywhere
        ? `Found in every workspace. Only search ${esc(viewed().name)}`
        : `Found in ${esc(viewed().name)}. Search every workspace`}</button>`;
    const elsewhere = (c) => {
      const w = c.workspace_id !== ws.viewing && ws.list.find((x) => x.id === c.workspace_id);
      return w ? `<span class="pill">${esc(w.name)}</span>` : "";
    };
    el.results.innerHTML = where + (hits.length ? "" : '<div class="result none"><div class="r-body">No matches</div></div>') + hits.map((c, i) => `
      <button class="result${i === 0 ? " active" : ""}" data-i="${i}" tabindex="-1">
        <div class="r-head">
          <span class="pill">${esc(c.type)}</span>
          ${elsewhere(c)}
          ${c.is_archived ? '<span class="pill">archived</span>' : ""}
          ${c.copy_times ? `<span class="pill">×${c.copy_times.length}</span>` : ""}
          <span class="r-when">${whenText(c.created_at)}</span>
        </div>
        <div class="r-body">${esc(oneLine(c))}</div>
      </button>`).join("");
    for (const btn of el.results.querySelectorAll(".result[data-i]")) {
      btn.addEventListener("click", () => openHit(Number(btn.dataset.i)));
    }
    if (where) $("everywhere").addEventListener("click", () => {
      everywhere = !everywhere;
      el.search.focus();
      runSearch();
    });
  }

  function moveHit(delta) {
    if (!hits.length) return;
    activeHit = (activeHit + delta + hits.length) % hits.length;
    const btns = el.results.querySelectorAll(".result[data-i]");
    btns.forEach((b, i) => b.classList.toggle("active", i === activeHit));
    if (btns[activeHit]) btns[activeHit].scrollIntoView({ block: "nearest" });
  }

  /** Fly to a search hit -- in its workspace, loading its day, and widening the filter if it hides it. */
  async function openHit(i) {
    const hit = hits[i];
    if (!hit) return;
    closeResults();
    el.search.blur(); // keys now act on the clip, not on the search text
    const shown = { // a hit is never in Trash
      active: !hit.is_archived, starred: hit.is_starred, pinned: hit.is_pinned, archived: hit.is_archived, all: true,
    };
    await view(hit.workspace_id);
    if (!shown[el.filter.value]) {
      el.filter.value = "all";
      await resource();
    }
    await tc.reveal(hit);
  }

  function closeResults() {
    el.results.hidden = true;
    hits = [];
    activeHit = -1;
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  function wireEvents() {
    api.on("workspaces:changed", onWorkspaces);
    el.workspaceNew.addEventListener("submit", (e) => { e.preventDefault(); addWorkspace(); });
    el.workspaces.addEventListener("toggle", async (e) => {
      el.workspaceError.textContent = "";
      if (e.newState === "open") setWorkspaces(await api.workspaces.get()); // the counts as they are now
    });
    $("workspace-settings").addEventListener("click", () => {
      el.workspaces.hidePopover();
      api.window.openSettings();
    });
    el.dMove.addEventListener("click", () => offerMove(el.dMove));
    el.filter.addEventListener("change", resource);
    el.reload.addEventListener("click", resource);
    el.fit.addEventListener("click", () => tc.fitAll(true));
    el.today.addEventListener("click", () => tc.showToday(true));
    el.settings.addEventListener("click", () => api.window.openSettings());

    el.capture.addEventListener("click", async () => {
      setCaptureUi(await api.capture.setPaused(!paused));
    });
    api.on("capture:changed", setCaptureUi);
    api.on("updates:changed", setUpdateUi);
    el.update.addEventListener("click", () => api.updates.install());

    el.emptyTrash.addEventListener("click", emptyTrash);

    el.search.addEventListener("input", searchSoon);
    el.search.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); moveHit(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveHit(-1); }
      else if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(searchTimer);
        if (hits.length) openHit(Math.max(0, activeHit));
        else runSearch();
      } else if (e.key === "Escape") {
        el.search.value = "";
        closeResults();
        el.search.blur();
      }
    });

    el.dClose.addEventListener("click", deselect);
    el.dTitle.addEventListener("change", () => patchSelected({ title: el.dTitle.value }));
    el.dStar.addEventListener("click", () => patchSelected({ is_starred: selected.is_starred ? 0 : 1 }));
    el.dPin.addEventListener("click", () => patchSelected({ is_pinned: selected.is_pinned ? 0 : 1 }));
    el.dArchive.addEventListener("click", () => patchSelected({ is_archived: selected.is_archived ? 0 : 1 }));

    el.dCopy.addEventListener("click", async () => {
      if (!selected) return;
      await api.clips.copyBack(selected.id);
      flash(el.dCopy, "Copied");
    });

    el.dRead.addEventListener("click", readImage);
    el.dWords.addEventListener("change", () => patchSelected({ image_text: el.dWords.value }));
    el.dCopyText.addEventListener("click", async () => {
      await api.clips.copyImageText(selected.id);
      flash(el.dCopyText, "Copied");
    });

    el.dDelete.addEventListener("click", deleteSelected);

    el.dRestore.addEventListener("click", restoreSelected);

    // A new capture lands on today. Only today's cell is refetched.
    api.on("clip:added", refreshSoon);
    api.on("clips:forgotten", onForgotten);
    document.addEventListener("visibilitychange", showNotice);

    // The controls hint sits over the canvas's top-left; show it for the first
    // moments only, and get out of the way on first interaction.
    const hint = $("hint");
    const dismiss = () => hint.classList.add("gone");
    setTimeout(dismiss, 7000);
    el.stage.addEventListener("pointerdown", dismiss, { once: true });
    el.stage.addEventListener("wheel", dismiss, { once: true, passive: true });

    // While a question is open, keys answer it and nothing else.
    window.addEventListener("keydown", (e) => {
      if (!el.ask.open && !el.welcome.open) return;
      e.stopPropagation();
      if (e.ctrlKey && e.target.type !== "text") e.preventDefault(); // Ctrl+A would select the text of the whole window
    }, true);

    document.addEventListener("keydown", (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (e.key === "Escape") {
        if (document.querySelector(":popover-open")) return; // it closes by itself
        if (!el.results.hidden) { closeResults(); return; }
        if (marks.length || !el.details.hidden) {
          document.activeElement.blur(); // saves what is being typed
          deselect();
          return;
        }
        if (!typing) api.window.hide();
        return;
      }
      if (!typing && e.key === "/") { e.preventDefault(); el.search.focus(); el.search.select(); }
      if (e.ctrlKey && e.key === ",") { e.preventDefault(); api.window.openSettings(); }
      const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (!typing && bare && e.key === "Delete") { e.preventDefault(); deleteSelected(); }
      // Not in a text box, where these keys act on the text.
      const inText = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
      if (!inText && e.ctrlKey && !e.shiftKey && !e.altKey && !e.repeat) {
        if (e.key === "a" || e.key === "A") { e.preventDefault(); selectVisible(); }
        if (e.key === "z" || e.key === "Z") { e.preventDefault(); undo(); }
      }
    });
  }

  async function emptyTrash() {
    const t = await api.clips.trashSummary();
    if (!t.count) { flash(el.emptyTrash, "Trash is empty"); return; }
    const ok = window.confirm(
      `Permanently delete ${clipsText(t.count)} ` +
      `(${fmtBytes(t.bytes)}) from Trash?\n\nThis cannot be undone.`
    );
    if (!ok) return;
    await api.clips.emptyTrash();
    undoable.length = 0;
    deselect();
    await tc.refresh();
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  /** created_at is Unix SECONDS -- see the note at the top of db.js. */
  function whenText(ts) {
    return new Date(ts * 1000).toLocaleString(undefined, {
      day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
    });
  }

  function timeText(ms) {
    return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }

  function clipsText(n) {
    return n.toLocaleString() + (n === 1 ? " clip" : " clips");
  }

  function assetUrl(rel) {
    return "clip-asset://" + rel;
  }

  function oneLine(c) {
    const text = (c.content || c.image_text || "").replace(/\s+/g, " ").trim().slice(0, 160);
    return (c.type === "image" ? [c.title, text].filter(Boolean).join(" · ") : text) || "(empty)";
  }

  function fmtBytes(n) {
    if (!n) return "0 B";
    const u = ["B", "KB", "MB", "GB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + " " + u[i];
  }

  // Colours are set through CSSOM (element.style), never as style="..." in an
  // HTML string: the page's CSP is style-src 'self', which blocks inline style
  // attributes, so the swatches would render colourless. CSSOM writes are not
  // affected by style-src.
  function swatch(color) {
    const sw = document.createElement("span");
    sw.className = "sw";
    sw.style.background = color;
    return sw;
  }

  function h(tag, cls, ...kids) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...kids);
    return e;
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function status(t) { el.status.textContent = t; }

  function flash(btn, text) {
    const old = btn.textContent;
    btn.textContent = text;
    setTimeout(() => { btn.textContent = old; }, 1100);
  }

  function fatal(err) {
    console.error(err);
    el.empty.hidden = false;
    el.empty.innerHTML = `<b>Could not start</b><div>${esc(err.message || err)}</div>`;
  }
})();
