// ─── src/renderer/settings.js ────────────────────────────────────────────────
// The Settings window: the global shortcuts, capture, workspaces, privacy,
// start-up, updates, storage, about.
//
// Everything is saved as it changes -- there is no Save button to forget.
// The window keeps no settings of its own: every change goes to main.js, and
// what comes back (or a settings:changed / capture:changed event, when the
// tray changes something) is what gets drawn.
//
// RECORDING A SHORTCUT
// Click the key caps, then press the combination. main.js suspends the current
// global shortcuts meanwhile, or pressing one would open its window instead of
// reaching this one. Esc or clicking away cancels. main.js checks the result
// (hotkey.js) and tries to register it; if another app owns it, the old
// shortcut stays and the reason is shown here.
// ─────────────────────────────────────────────────────────────────────────────

(function () {
  "use strict";

  const api = window.api;
  const $ = (id) => document.getElementById(id);
  let state = null;
  let updates = null;
  const SHORTCUTS = { open: "opens ClipCanvas", quick: "opens quick paste" }; // and what each does
  let recording = null; // the shortcut being recorded, a key of SHORTCUTS
  let swallowKeyup = false;

  init().catch((err) => message("open", String(err && err.message ? err.message : err), "error"));

  async function init() {
    wire();
    render(await api.settings.get());
    renderWorkspaces(await api.workspaces.get());
    api.on("settings:changed", render);
    api.on("workspaces:changed", renderWorkspaces);
    renderUpdates(await api.updates.get());
    api.on("updates:changed", renderUpdates);
    api.on("capture:changed", (capture) => {
      state.capture = capture;
      renderCapture();
    });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────
  function render(s) {
    state = s;
    for (const which of Object.keys(SHORTCUTS)) renderHotkey(which);
    renderCapture();
    renderPrivacy();
    $("autostart").checked = s.autoStart;

    const st = s.stats;
    $("stats").textContent =
      `${st.clips.toLocaleString()} ${st.clips === 1 ? "clip" : "clips"}` +
      ` · ${st.images.toLocaleString()} ${st.images === 1 ? "image" : "images"} (${bytes(st.imageBytes)})` +
      ` · database ${bytes(st.dbBytes)}`;
    $("storage-path").textContent = s.storageDir;
    $("log-path").textContent = s.logFile || "not available";
    $("open-log").disabled = !s.logFile;

    $("version").textContent = s.version;
    $("versions").textContent =
      `Electron ${s.versions.electron} · Chromium ${s.versions.chrome} · Node ${s.versions.node}` +
      (s.dev ? " · development run" : "");
  }

  function renderHotkey(which) {
    const s = state.shortcuts[which];
    if (recording !== which) {
      $(which + "-keys").replaceChildren(...(s.hotkey ? keycaps(s.hotkey) : [el("span", "none", "No shortcut")]));
      // Why the shortcut is not the one expected -- or that there is none.
      if (s.note) message(which, s.note, s.hotkey ? "warn" : "error");
    }
    const reset = $(which + "-reset");
    reset.hidden = !s.saved;
    reset.textContent = "Use the default, " + display(s.default);
  }

  function renderCapture() {
    const c = state.capture;
    $("capture").checked = !c.paused;
    $("capture-error").hidden = !c.error || c.paused;
  }

  function renderUpdates(u) {
    updates = u;
    const { status, version, percent, error, looked } = u;
    $("updates-on").checked = u.on;
    $("updates-on").disabled = !u.possible;
    $("updates-name").textContent = {
      available: `Version ${version} is out`, downloading: `Downloading version ${version}`, installing: `Installing version ${version}`,
    }[status] || `You have version ${state.version}`;
    $("updates-hint").textContent = !u.possible ? "This ClipCanvas runs from its source code. Only an installed one can be updated."
      : {
        looking: "Looking…", none: "That is the newest one.", failed: error, downloading: `${percent}%`,
        available: "Installing it closes ClipCanvas for about a minute. Your clips stay as they are.",
        installing: "ClipCanvas closes now, and starts again by itself.",
      }[status] || (looked ? `Last looked ${new Date(looked).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : "Not looked yet.");
    $("updates-go").textContent = status === "available" ? "Update and restart" : "Look now";
    $("updates-go").disabled = !u.possible || ["looking", "downloading", "installing"].includes(status);
  }

  function renderWorkspaces({ list, savingTo }) {
    $("workspaces").replaceChildren(...list.map((w) => {
      const color = el("input");
      color.type = "color";
      color.value = w.color;
      color.ariaLabel = `Colour of ${w.name}`;
      color.addEventListener("change", () => workspaces(api.workspaces.update(w.id, { color: color.value })));
      const name = el("input");
      name.type = "text";
      name.value = w.name;
      name.maxLength = 40;
      name.ariaLabel = "Name of the workspace";
      name.addEventListener("change", () => workspaces(api.workspaces.update(w.id, { name: name.value })));
      const remove = w.is_default ? el("span", "fixed", "always here") : el("button", "danger", "Delete…");
      if (!w.is_default) remove.addEventListener("click", () => workspaces(api.workspaces.remove(w.id)));
      const row = el("li");
      row.append(color, name, el("span", "count", `${w.clip_count.toLocaleString()} ${w.clip_count === 1 ? "clip" : "clips"}`), remove);
      return row;
    }));
    $("save-to-row").hidden = list.length < 2;
    $("save-to").replaceChildren(...list.map((w) => new Option(w.name, w.id, false, w.id === savingTo)));
  }

  /** Draw what a change led to; or say why it was refused, and draw it as it still is. */
  async function workspaces(change) {
    $("workspace-msg").textContent = "";
    try {
      renderWorkspaces(await change);
      return true;
    } catch (err) {
      $("workspace-msg").textContent = err.message;
      renderWorkspaces(await api.workspaces.get());
      return false;
    }
  }

  function renderEncryption() {
    const { on, possible, keySaved } = state.encryption;
    $("encryption-name").textContent = on ? "Encrypted database" : "The database is not encrypted";
    $("encryption-hint").textContent =
      !possible ? "It can't be on this computer: Windows would not keep a key for it. The log says why."
      : !on ? "Whoever gets a copy of the file can read your history. Images are files of their own and stay as they are."
      : (keySaved ? "" : "You haven't saved the recovery key yet. ") +
        "Windows keeps the key for your account. Images are files of their own and are not encrypted.";
    $("encryption").textContent = on ? "Recovery key…" : "Encrypt…";
    $("encryption").hidden = !possible;
  }

  function renderPrivacy() {
    renderEncryption();
    $("skip-secrets").checked = state.skipSecrets;
    $("forget-name").textContent = `Forget the last ${state.forgetMinutes} minutes`;
    $("never-msg").hidden = state.knowsPrograms;

    const list = state.neverFrom;
    $("never").replaceChildren(...(list.length ? list.map((name) => {
      const remove = el("button", "remove", "×");
      remove.title = remove.ariaLabel = `Save copies from ${label(name)} again`;
      remove.addEventListener("click", () => setNeverFrom(state.neverFrom.filter((n) => n !== name)));
      const chip = el("li", "chip", label(name));
      chip.append(remove);
      return chip;
    }) : [el("li", "none", "No programs")]));

    const listed = new Set(list.map((n) => n.toLowerCase()));
    const recent = state.recentPrograms.filter((n) => !listed.has(n.toLowerCase()));
    $("never-recent").replaceChildren(new Option("Add one you copied from…", ""), ...recent.map((n) => new Option(label(n), n)));
    $("never-recent").disabled = !recent.length;
  }

  async function setNeverFrom(names) {
    render(await api.settings.setNeverFrom(names));
  }

  /** "Ctrl+Alt+Space" as key caps: <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + ... */
  function keycaps(accelerator) {
    const out = [];
    display(accelerator).split(" + ").filter(Boolean).forEach((k, i) => {
      if (i) out.push(el("span", "plus", "+"));
      out.push(el("kbd", null, k));
    });
    return out;
  }

  // ── Recording a shortcut ───────────────────────────────────────────────────
  async function startRecording(which) {
    if (recording) return;
    recording = which;
    await api.settings.suspendHotkeys(true);
    const b = $(which + "-keys");
    b.classList.add("recording");
    b.textContent = "Press the new shortcut…";
    message(which, "Hold Ctrl, Alt or Win and press a key. Esc cancels.", "");
  }

  async function finishRecording(accelerator) {
    if (!recording) return;
    const which = recording;
    recording = null;
    $(which + "-keys").classList.remove("recording");
    $(which + "-keys").blur();
    if (!accelerator) {
      await api.settings.suspendHotkeys(false);
      message(which, "", "");
      renderHotkey(which);
      return;
    }
    // main.js brings the old shortcut back if this one is refused.
    const r = await api.settings.setHotkey(which, accelerator);
    render(r.state);
    if (!r.ok) message(which, r.error, "error");
    else if (r.warning) message(which, "Saved. " + r.warning, "warn");
    else saved(which, r.hotkey);
  }

  function saved(which, hotkey) {
    message(which, `Saved. ${display(hotkey)} now ${SHORTCUTS[which]}.`, "ok");
  }

  function onKey(e) {
    if (!recording) {
      if (e.key === "Escape") window.close();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    // Releasing Space or Enter would "click" the focused key-cap button and
    // start a new recording straight away.
    swallowKeyup = true;
    const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
    if (e.key === "Escape" && plain) { finishRecording(null); return; }

    const key = keyName(e.code);
    const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean);
    if (!key) {
      // Only modifiers so far: show what is held.
      $(recording + "-keys").replaceChildren(...keycaps(mods.join("+")), el("span", "plus", mods.length ? "+ …" : "…"));
      return;
    }
    finishRecording(mods.concat(key).join("+"));
  }

  /** A KeyboardEvent.code as an Electron accelerator key, or null for modifiers. */
  function keyName(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
    return {
      Space: "Space", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
      Enter: "Enter", NumpadEnter: "Enter", Escape: "Esc",
      ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
      Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
      Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";",
      Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`", Backslash: "\\",
    }[code] || null;
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  function wire() {
    for (const which of Object.keys(SHORTCUTS)) {
      const keys = $(which + "-keys");
      keys.addEventListener("click", () => startRecording(which));
      // Clicking elsewhere, or leaving the window, cancels a recording.
      keys.addEventListener("blur", () => { if (recording === which) finishRecording(null); });

      $(which + "-reset").addEventListener("click", async () => {
        message(which, "", "");
        const r = await api.settings.resetHotkey(which);
        render(r.state);
        if (r.ok && !r.state.shortcuts[which].note) saved(which, r.hotkey);
      });
    }
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keyup", (e) => {
      if (!swallowKeyup) return;
      e.preventDefault();
      if (!recording) swallowKeyup = false;
    }, true);

    $("capture").addEventListener("change", async (e) => {
      state.capture = await api.capture.setPaused(!e.target.checked);
      renderCapture();
    });
    $("updates-on").addEventListener("change", (e) => api.updates.setOn(e.target.checked));
    $("updates-go").addEventListener("click", () => (updates.status === "available" ? api.updates.install() : api.updates.look()));

    $("workspace-new").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (await workspaces(api.workspaces.create($("workspace-name").value))) $("workspace-name").value = "";
    });
    $("save-to").addEventListener("change", (e) => workspaces(api.workspaces.saveTo(Number(e.target.value))));

    $("autostart").addEventListener("change", async (e) => {
      render(await api.settings.setAutoStart(e.target.checked));
    });

    $("encryption").addEventListener("click", () => api.window.openRecovery());
    $("skip-secrets").addEventListener("change", async (e) => {
      render(await api.settings.setSkipSecrets(e.target.checked));
    });
    $("never-recent").addEventListener("change", (e) => {
      if (e.target.value) setNeverFrom([...state.neverFrom, e.target.value]);
    });
    $("never-choose").addEventListener("click", async () => render(await api.settings.chooseNeverFrom()));
    $("forget").addEventListener("click", () => api.clips.forgetRecent());

    $("open-storage").addEventListener("click", () => api.storage.openFolder());
    $("open-log").addEventListener("click", () => api.app.openLog());
    $("capture-log").addEventListener("click", () => api.app.openLog());
    $("open-home").addEventListener("click", () => api.app.openHomepage());
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  function message(which, text, kind) {
    const m = $(which + "-msg");
    m.textContent = text;
    m.className = "msg" + (kind ? " " + kind : "");
  }

  /** Same wording as src/main/hotkey.js display(): Super is shown as Win. */
  function display(accelerator) {
    return String(accelerator || "").split("+").filter(Boolean)
      .map((p) => (p === "Super" ? "Win" : p)).join(" + ");
  }

  /** Same as programLabel() in src/main/privacy.js. */
  function label(program) {
    return program.replace(/\.exe$/i, "");
  }

  function bytes(n) {
    if (!n) return "0 B";
    const u = ["B", "KB", "MB", "GB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + " " + u[i];
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
})();
