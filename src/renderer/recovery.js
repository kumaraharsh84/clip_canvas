// ─── src/renderer/recovery.js ────────────────────────────────────────────────
// The recovery key window. What it is for comes from main.js (recoveryState):
//
//   encrypt   the history is not encrypted yet: show the key, and convert once
//             its owner says they have saved it
//   show      the key of an encrypted history, to save or to look at again
//   unlock    Windows cannot open the history: ask for the key
// ─────────────────────────────────────────────────────────────────────────────

(function () {
  "use strict";

  const api = window.api;
  const $ = (id) => document.getElementById(id);
  let state = null;

  const WINDOWS_KEEPS = "Windows keeps the key for your account, so ClipCanvas opens without asking. " +
    "After a password reset or on a new PC it can't: then this recovery key is the only way to your history.";
  const TEXT = {
    encrypt: { title: "Encrypt your history", go: "Encrypt", later: "Later",
      lead: "The database is not encrypted yet. " + WINDOWS_KEEPS + " Save it first." },
    show: { title: "Your recovery key", go: "Done", later: "Later", lead: "Your history is encrypted. " + WINDOWS_KEEPS },
    unlock: { title: "Your history is locked", go: "Unlock", later: "Quit",
      lead: "Windows can no longer open it, for example after a password reset. Enter your recovery key." },
  };

  function render(s) {
    state = s;
    const text = TEXT[s.mode];
    const unlock = s.mode === "unlock";
    $("title").textContent = text.title;
    $("lead").textContent = text.lead;
    $("show").hidden = unlock;
    $("unlock").hidden = $("new").hidden = !unlock;
    $("confirm").hidden = s.saved;
    $("later").textContent = text.later;
    $("later").hidden = s.mode === "show" && s.saved;
    $("go").textContent = text.go;
    $("key").replaceChildren(...(s.key || "").split("-").map((group) => {
      const e = document.createElement("span");
      e.textContent = group;
      return e;
    }));
    if (unlock) $("entry").focus();
    update();
  }

  function update() {
    $("go").disabled = state.mode === "unlock" ? !$("entry").value.trim() : !state.saved && !$("have").checked;
  }

  async function go() {
    if ($("go").disabled) return;
    const { mode } = state;
    if (mode === "unlock") {
      // Opened: main.js closes this window.
      if (!(await api.unlock($("entry").value))) throw new Error("That key doesn't open this history. Check it for typing mistakes.");
      return;
    }
    if (!state.saved) await api.saved();
    if (mode === "show") { window.close(); return; }
    $("go").disabled = $("later").disabled = true;
    $("go").textContent = "Encrypting…";
    // Let that be drawn: main.js is busy until the copy is made.
    await new Promise((r) => setTimeout(r, 60));
    try {
      render(await api.encrypt());
      $("title").textContent = "Your history is encrypted";
    } catch (err) {
      render(await api.state());
      throw new Error("Nothing was changed. " + err.message, { cause: err });
    } finally {
      $("later").disabled = false;
    }
  }

  /** Run a click, and say what went wrong with it. */
  const act = (fn) => async (e) => {
    e.preventDefault();
    $("error").textContent = $("note").textContent = "";
    try { await fn(); } catch (err) { $("error").textContent = err.message; }
  };

  $("copy").addEventListener("click", act(async () => { await api.copy(); $("note").textContent = "Copied. It is not saved as a clip."; }));
  $("save").addEventListener("click", act(async () => { if (await api.save()) $("note").textContent = "Saved."; }));
  $("have").addEventListener("change", update);
  $("entry").addEventListener("input", update);
  $("unlock").addEventListener("submit", act(go));
  $("go").addEventListener("click", act(go));
  $("later").addEventListener("click", () => window.close());
  $("new").addEventListener("click", act(() => api.startNew()));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.mode !== "unlock") window.close(); });

  api.state().then(render, (err) => { $("error").textContent = err.message; });
})();
