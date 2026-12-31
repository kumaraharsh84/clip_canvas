// ─── src/renderer/quick.js ───────────────────────────────────────────────────
// The quick paste window: the newest clips, or those matching what is typed.
// Arrows choose, Enter or a click pastes, Esc closes. What happens to the clip
// is decided in src/main/quickpaste.js.
//
// The window is hidden between uses, not closed, so every time it is shown it
// starts over: an empty box and the newest clips.
// ─────────────────────────────────────────────────────────────────────────────

(function () {
  "use strict";

  const api = window.api;
  const $ = (id) => document.getElementById(id);
  let clips = [];
  let active = -1;
  let seq = 0;
  let timer = null;
  let picking = false;
  let loaded = Promise.resolve(); // the newest load, done

  api.onShown(() => {
    $("query").value = "";
    $("query").focus();
    refresh();
  });

  function refresh() {
    clearTimeout(timer);
    timer = null;
    loaded = load();
  }

  // Typed in between, a newer search answers instead of this one.
  async function load() {
    const mine = ++seq;
    const query = $("query").value.trim();
    try {
      const found = await api.list(query);
      if (mine !== seq) return;
      clips = found;
      note(clips.length ? "" : query ? "No matches" : "Nothing copied yet");
    } catch (err) {
      if (mine !== seq) return;
      clips = [];
      note(err.message, "error");
    }
    $("list").hidden = !clips.length;
    $("list").replaceChildren(...clips.map(row));
    $("list").scrollTop = 0;
    choose(clips.length ? 0 : -1);
  }

  function row(clip, i) {
    const r = el("div", "clip");
    r.id = "clip-" + i;
    r.role = "option";
    if (clip.image) {
      const img = el("img");
      img.alt = "";
      img.src = "clip-asset://" + clip.image;
      r.append(img);
    }
    const text = el("span", "text");
    if (clip.title) text.append(el("span", "title", clip.title));
    text.append(el("span", "body", clip.text));
    r.append(text);
    if (clip.workspace) {
      const from = el("span", "from", clip.workspace.name);
      from.style.color = clip.workspace.color;
      r.append(from);
    }
    if (clip.is_starred || clip.is_pinned) r.append(el("span", "mark", clip.is_starred ? "★" : "pinned"));
    r.append(el("span", "when", when(clip.created_at)));
    r.addEventListener("click", () => pick(i));
    r.addEventListener("mousemove", () => { if (i !== active) choose(i); });
    return r;
  }

  function choose(i) {
    const old = $("list").children[active], now = $("list").children[i];
    if (old) { old.classList.remove("active"); old.ariaSelected = "false"; }
    active = i;
    if (now) { now.classList.add("active"); now.ariaSelected = "true"; now.scrollIntoView({ block: "nearest" }); }
    $("query").setAttribute("aria-activedescendant", now ? now.id : "");
  }

  async function pick(i) {
    if (!clips[i] || picking) return;
    picking = true;
    try {
      await api.pick(clips[i].id);
    } catch (err) {
      note(`It could not be copied: ${err.message}`, "error");
    } finally {
      picking = false;
    }
  }

  $("query").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 90);
  });

  document.addEventListener("keydown", async (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step && clips.length) {
      e.preventDefault();
      // One step goes round; a page stops at the end.
      choose(Math.abs(step) === 1 ? (active + step + clips.length) % clips.length
        : Math.min(clips.length - 1, Math.max(0, active + step)));
    } else if (e.key === "Enter" && !e.repeat) {
      e.preventDefault();
      // Typed and entered at once: search for it first, or the wrong clip is pasted.
      if (timer) refresh();
      await loaded;
      pick(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      api.close();
    }
  });

  // ── Helpers ────────────────────────────────────────────────────────────────
  function note(text, kind) {
    $("note").textContent = text;
    $("note").className = kind || "";
  }

  /** Today: the time. This year: the day. */
  function when(seconds) {
    const d = new Date(seconds * 1000), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
})();
