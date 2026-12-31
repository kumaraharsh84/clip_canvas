// ─── src/renderer/canvas/index.js ────────────────────────────────────────────
// Mounts the Time Canvas, owns the frame loop, and loads days as you reach them.
//
// The loop is DIRTY-DRIVEN: it draws only when something changed -- a pan, a
// zoom step, new data, a thumbnail landing, or card textures still waiting for
// frame budget. An idle canvas costs zero frames, which matters for a utility
// that sits on the desktop all day.
//
// DATA ARRIVES IN TWO SIZES, LIKE A MAP
//   counts  clips per day per category, for the whole history: one small query
//           (source.dayCounts). Enough to draw every day of every year.
//   days    full clips, only for days whose cell is big enough on screen to
//           show them (source.forDays), nearest the middle of the screen first,
//           one request at a time. Days far off screen are dropped again once
//           more than MAX_LOADED_CLIPS are held.
// A new copy refreshes the counts; only days whose signature changed (in
// practice: today) are reloaded, and nothing else on the canvas moves.
// ─────────────────────────────────────────────────────────────────────────────

const { Viewport, MAX_SCALE } = require("./viewport");
const { Renderer2D } = require("./renderer2d");
const { Controls } = require("./controls");
const { ImageCache } = require("./imagecache");
const { TextureCache } = require("./texturecache");
const { fillDay, hourKey } = require("./layout");
const Cal = require("./calendar");
const { describeNode } = require("./describe");
const { nameOf, isImportant } = require("./important");
const { mountTimelineStrip } = require("./timelinestrip");
const { CATEGORIES, categoryOf } = require("./classify");

const LOAD_MIN_PX = 26;          // a day cell at least this wide on screen loads its clips
const BATCH_MAX_DAYS = 60;       // days per forDays request
const BATCH_MAX_CLIPS = 4000;    // clips per forDays request (a bigger day still loads alone)
const MAX_LOADED_CLIPS = 40000;  // beyond this, off-screen days are dropped
const PUMP_DELAY_MS = 40;

/**
 * @param {HTMLElement} host      container element (sized by CSS)
 * @param {object}      opts
 * @param {function}    opts.onSelect     (clipOrNull, node) => void
 * @param {function}    opts.onMarks      (clips, leftOut) => void -- the clips selected
 *                                        together, and how many important ones
 *                                        were left out
 * @param {function}    opts.onHover      (nodeOrNull) => void
 * @param {function}    opts.onFrame      (stats) => void
 * @param {function}    opts.resolveImage (clip, size) => URLs to try, in order, for a
 *                                        picture at least `size` px wide
 */
function mountTimeCanvas(host, opts) {
  const canvas = document.createElement("canvas");
  canvas.className = "time-canvas-2d";
  canvas.style.display = "block";
  canvas.style.cursor = "grab";
  host.appendChild(canvas);

  const vp = new Viewport();
  const images = new ImageCache({ resolve: opts.resolveImage, onReady: invalidate });
  const textures = new TextureCache();
  const renderer = new Renderer2D(canvas, { imageCache: images, textureCache: textures });

  let root = Cal.buildCalendar(Cal.yearsFor([]));
  let source = null;
  let sourceGen = 0;      // bumps on every setSource; stale replies are dropped
  let countsReady = false;
  let dirty = true;
  let raf = null;
  let lastStats = null;
  const frameListeners = [];
  const dataListeners = [];

  // Loading state.
  const loaded = new Map();   // dayId -> { day, clips, seen, fit }
  let loadedClips = 0;
  let inflight = null;        // Promise of the request in flight
  let pumpTimer = null;
  let layoutGen = 0;
  let idleWaiters = [];
  let lastError = null;
  let selectedClip = null;    // the selected row as last shown, to notice it being copied again

  // ── Frame loop ─────────────────────────────────────────────────────────────
  function invalidate() {
    dirty = true;
    if (raf == null) raf = requestAnimationFrame(frame);
  }

  function frame() {
    raf = null;
    if (!dirty) return;
    dirty = false;
    lastStats = renderer.draw(root, vp);
    lastStats.loadedDays = loaded.size;
    lastStats.loadedClips = loadedClips;
    if (opts.onFrame) opts.onFrame(lastStats);
    for (const fn of frameListeners) fn(lastStats);
    // Card textures are painted under a per-frame time budget; if some missed
    // it, come straight back for them. Settles as soon as all are painted.
    if (lastStats.needsMore) invalidate();
    schedulePump();
  }

  // ── Sizing ─────────────────────────────────────────────────────────────────
  // The calendar is fixed, so a resize never re-lays anything out and never
  // moves the camera: resizing is not a request to go somewhere else.
  function resize() {
    const r = host.getBoundingClientRect();
    const w = Math.max(1, Math.floor(r.width));
    const h = Math.max(1, Math.floor(r.height));
    renderer.resize(w, h);
    vp.resize(w, h);
    invalidate();
  }

  new ResizeObserver(resize).observe(host);

  // ── Data ───────────────────────────────────────────────────────────────────
  /**
   * Point the canvas at a data source:
   *   { dayCounts: () => Promise<rows>, forDays: (days) => Promise<[{year, month, day, clips}]> }
   * Loaded days are dropped (the source is a different filter or workspace),
   * but the calendar is not rebuilt, so `view: "keep"` stays on the same date.
   * @param {"today"|"fit"|"keep"} [o.view]
   */
  async function setSource(src, { view = "keep" } = {}) {
    source = src;
    sourceGen++;
    countsReady = false;
    unloadAll();
    select(null);
    if (!(await refreshCounts())) return;
    if (view === "today") showToday(false);
    else if (view === "fit") fitAll(false);
  }

  /**
   * Re-read the counts. Call after anything that changes clips (a capture, an
   * edit, a delete). Only loaded days whose signature changed are reloaded.
   * @returns {Promise<boolean>} whether the counts are now those of the source
   */
  async function refreshCounts() {
    if (!source) return false; // the date changed before there was one
    const gen = sourceGen;
    let rows;
    try {
      rows = await source.dayCounts();
    } catch (err) {
      lastError = err;
      console.error("[timecanvas] dayCounts failed:", err);
      return false;
    }
    if (gen !== sourceGen) return false;

    const years = Cal.yearsFor(rows);
    if (years.join() !== root.years.join()) {
      // A new year at either end (or a first launch). Existing years keep
      // their places -- they are anchored to the year number -- so only the
      // loaded clips need re-attaching, which the pump does.
      unloadAll();
      root = Cal.buildCalendar(years);
    }
    Cal.applyCounts(root, rows);
    countsReady = true;

    // Stale or emptied days: reload if on screen (the pump does), else drop.
    const view = vp.worldBounds();
    for (const entry of Array.from(loaded.values())) {
      const d = entry.day;
      if (d.loadedSig === d.sig) continue;
      if (!d.count || !intersects(d, view)) unload(d);
    }

    markNow();
    for (const fn of dataListeners) fn(root);
    invalidate();
    schedulePump();
    return true;
  }

  function schedulePump() {
    if (pumpTimer != null || !source || !countsReady) return;
    pumpTimer = setTimeout(pump, PUMP_DELAY_MS);
  }

  /** Days on screen, big enough to show clips, that are not loaded or are stale. */
  function wantedDays() {
    const view = vp.worldBounds();
    const cx = (view.x0 + view.x1) / 2;
    const cy = (view.y0 + view.y1) / 2;
    const now = performance.now();
    const out = [];
    if (Cal.GEOMETRY.DAY_W * vp.scale < LOAD_MIN_PX) return out;
    for (const yr of root.children) {
      if (!intersects(yr, view)) continue;
      for (const mo of yr.children) {
        if (!intersects(mo, view)) continue;
        for (const d of mo.children) {
          if (!d.count || !intersects(d, view)) continue;
          const entry = loaded.get(d.dayId);
          if (entry) entry.seen = now;
          if (entry && d.loadedSig === d.sig) continue;
          const dx = d.x + d.w / 2 - cx;
          const dy = d.y + d.h / 2 - cy;
          out.push({ day: d, dist: dx * dx + dy * dy });
        }
      }
    }
    out.sort((a, b) => a.dist - b.dist);
    return out.map((o) => o.day);
  }

  async function pump() {
    pumpTimer = null;
    if (!source || !countsReady || inflight) return;

    const want = wantedDays();
    if (!want.length) {
      evict();
      settleIdle();
      return;
    }

    const batch = [];
    let clips = 0;
    for (const d of want) {
      if (batch.length && (batch.length >= BATCH_MAX_DAYS || clips + d.count > BATCH_MAX_CLIPS)) break;
      batch.push(d);
      clips += d.count;
    }
    await loadDays(batch);
    evict();
    schedulePump();
  }

  /**
   * Fetch and lay out these days. Requests run one at a time, in order.
   * Resolves (never rejects) once they are on the canvas.
   */
  function loadDays(days) {
    const gen = sourceGen;
    const req = days.map((d) => ({ year: d.time.year, month: d.time.month, day: d.time.day }));
    const run = async () => {
      if (gen !== sourceGen || !source) return;
      try {
        const res = await source.forDays(req);
        if (gen !== sourceGen) return;
        layoutGen++;
        for (const r of res) {
          const d = Cal.dayNode(root, r.year, r.month, r.day);
          if (d) attach(d, r.clips); // its year may have gone meanwhile
        }
      } catch (err) {
        lastError = err;
        console.error("[timecanvas] loading days failed:", err);
      }
      invalidate();
    };
    const p = (inflight || Promise.resolve()).then(run);
    const tracked = p.then(() => { if (inflight === tracked) inflight = null; });
    inflight = tracked;
    return p;
  }

  function attach(d, clips) {
    const prev = loaded.get(d.dayId);
    if (prev) loadedClips -= prev.clips;
    const fit = fillDay(d, clips);
    // Texture keys carry the layout generation: a reloaded day's cards may
    // have new shapes, and a texture painted for the old shape must not be reused.
    const tag = "#" + layoutGen;
    (function walk(n) {
      if (n.clip) { n.texKey = n.key + tag; return; }
      for (const k of n.children) walk(k);
    })(d);
    d.loaded = true;
    d.loadedSig = d.sig;
    loaded.set(d.dayId, { day: d, clips: clips.length, seen: performance.now(), fit });
    loadedClips += clips.length;
    vp.maxScale = Math.max(vp.maxScale, fit.maxZoom);

    // The selected clip, copied again: its card moved, so show it as it is now.
    const leaf = selectedClip && findLeafByKey(d, "c" + selectedClip.id);
    if (leaf && leaf.clip.created_at !== selectedClip.created_at) select(leaf);
  }

  function unload(d) {
    const entry = loaded.get(d.dayId);
    if (!entry) return;
    loaded.delete(d.dayId);
    loadedClips -= entry.clips;
    d.children = [];
    d.loaded = false;
    d.loadedSig = null;
    // The selection may have been in this day.
    if (renderer.selectedKey && !findLeafByKey(root, renderer.selectedKey)) renderer.selectedKey = null;
  }

  function unloadAll() {
    for (const entry of Array.from(loaded.values())) unload(entry.day);
    vp.maxScale = Math.max(MAX_SCALE, vp.scale);
  }

  /** Over budget: drop the days seen longest ago that are not on screen. */
  function evict() {
    if (loadedClips <= MAX_LOADED_CLIPS) return;
    const view = vp.worldBounds();
    const off = Array.from(loaded.values())
      .filter((e) => !intersects(e.day, view))
      .sort((a, b) => a.seen - b.seen);
    for (const e of off) {
      if (loadedClips <= MAX_LOADED_CLIPS * 0.8) break;
      unload(e.day);
    }
  }

  function settleIdle() {
    if (inflight || pumpTimer != null) return;
    const w = idleWaiters;
    idleWaiters = [];
    for (const fn of w) fn();
  }

  /** Resolves once every day on screen that should be loaded is. For harnesses. */
  function whenIdle() {
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      schedulePump();
      invalidate();
    });
  }

  // ── Now ────────────────────────────────────────────────────────────────────
  // The current hour and today stay marked. Checked every
  // minute, so the marker moves on when the hour does; a new day re-reads the
  // counts (yesterday is no longer "today", and the future is one day shorter).
  let todayId = null;
  function markNow() {
    const now = new Date();
    renderer.nowKey = hourKey(now);
    const d = Cal.dayOf(root, now);
    renderer.todayKey = d ? d.key : null;
    const id = d ? d.dayId : null;
    const changed = todayId !== null && id !== todayId;
    todayId = id;
    if (changed) Cal.markFuture(root, now);
    return changed;
  }
  setInterval(() => {
    const prev = renderer.nowKey;
    if (markNow()) refreshCounts();
    else if (renderer.nowKey !== prev) invalidate();
  }, 60000);

  // ── Camera ─────────────────────────────────────────────────────────────────
  function fitAll(animate = true) {
    const target = contentBounds();
    if (animate) { controls.fit(target); return; }
    vp.fitTo({ x0: target.x, y0: target.y, x1: target.x + target.w, y1: target.y + target.h }, 24);
    invalidate();
  }

  /** The years that have clips (all of them when nothing does). */
  function contentBounds() {
    const withClips = root.children.filter((y) => y.count > 0);
    const ys = withClips.length ? withClips : root.children;
    const x0 = Math.min(...ys.map((y) => y.x));
    const x1 = Math.max(...ys.map((y) => y.x + y.w));
    return { x: x0, y: root.y, w: x1 - x0, h: root.h };
  }

  function showToday(animate = true) {
    const d = Cal.dayOf(root, new Date());
    if (!d) return fitAll(animate);
    if (animate) controls.flyTo(d);
    else { vp.fitTo({ x0: d.x, y0: d.y, x1: d.x + d.w, y1: d.y + d.h }, 24); invalidate(); }
  }

  /**
   * Fly to a clip, loading its day first if needed, and select it. `clip` is
   * any clip row (a search result, say).
   * @returns {Promise<object|null>} the clip's node
   */
  async function reveal(clip) {
    const d = Cal.dayNode(root, clip.year, clip.month, clip.day);
    if (!d) return null;
    if (!d.loaded || d.loadedSig !== d.sig) await loadDays([d]);
    const leaf = findLeafByKey(d, "c" + clip.id);
    if (!leaf) { controls.flyTo(d); return null; }
    controls.flyTo(leaf);
    select(leaf);
    return leaf;
  }

  function select(node) {
    const clipNode = node && node.clip ? node : null;
    renderer.selectedKey = clipNode ? clipNode.key : null;
    selectedClip = clipNode ? clipNode.clip : null;
    invalidate();
    if (marked.size) mark(new Map());
    if (opts.onSelect) opts.onSelect(clipNode ? clipNode.clip : null, clipNode);
  }

  // ── Many clips at once ─────────────────────────────────────────────────────
  // Kept by id, not by card: a card may be laid out again, or dropped with its
  // day, while its clip is marked. One clip is open (select) or several are
  // marked, never both.
  let marked = new Map(); // clip id -> row
  let boxBase = null;     // what was marked before the box being drawn

  function mark(next, leftOut = 0) {
    marked = renderer.marked = next;
    invalidate();
    if (opts.onMarks) opts.onMarks([...next.values()], leftOut);
  }

  /** Mark a clip, or take its mark away. A clip that is open joins in. */
  function toggleMark(node) {
    if (!node || !node.clip) return;
    const next = new Map(marked);
    if (selectedClip) { next.set(selectedClip.id, selectedClip); select(null); }
    if (!next.delete(node.clip.id)) next.set(node.clip.id, node.clip);
    mark(next);
  }

  /**
   * Mark `base` and the clips of the cards in a world rect. Important ones
   * are left out, or sweeping up many would delete one unnoticed; a Ctrl+click
   * still marks them.
   */
  function markIn(rect, base, wanted = () => true) {
    if (selectedClip) select(null);
    const next = new Map(base);
    let leftOut = 0;
    (function walk(n) {
      if (!intersects(n, rect)) return;
      if (!n.clip) { n.children.forEach(walk); return; }
      if (next.has(n.clip.id) || !wanted(n)) return;
      if (isImportant(n.clip)) leftOut++;
      else next.set(n.clip.id, n.clip);
    })(root);
    mark(next, leftOut);
  }

  /** The clips on screen: not a card of which only an edge shows. */
  function markVisible() {
    const v = vp.worldBounds();
    markIn(v, marked, ({ x, y, w, h }) =>
      x + w / 2 > v.x0 && x + w / 2 < v.x1 && y + h / 2 > v.y0 && y + h / 2 < v.y1);
  }

  function onBox(box) {
    if (box) {
      if (!boxBase) boxBase = marked;
      markIn(box, boxBase);
    } else {
      boxBase = null;
    }
    renderer.box = box;
    invalidate();
  }

  // ── Input ──────────────────────────────────────────────────────────────────
  const controls = new Controls(canvas, vp, {
    onChange: invalidate,
    pick: (wx, wy) => renderer.pick(root, wx, wy),
    onPick: select,
    onToggle: toggleMark,
    onBox,
    onHover: (node) => {
      const key = node ? node.key : null;
      if (key !== renderer.hoverKey) {
        renderer.hoverKey = key;
        invalidate();
      }
      if (opts.onHover) opts.onHover(node);
    },
    onFit: fitAll,
    onToday: showToday,
  });

  markNow();
  resize();
  showToday(false);

  return {
    viewport: vp, renderer, images,
    categoryById: CATEGORIES,
    setSource,
    /** Show an in-memory list of clips (the demo, the harnesses). */
    setClips: (clips, o) => setSource(memorySource(clips), o),
    refresh: refreshCounts,
    reveal,
    select,
    markVisible,
    invalidate,
    fitAll,
    showToday,
    whenIdle,
    flyTo: (node) => controls.flyTo(node),
    getTree: () => root,
    dayNode: (y, m, d) => Cal.dayNode(root, y, m, d),
    /** The box that currently frames the view -- "where am I". */
    framed: () => renderer.framedNode(root, vp),
    describe: describeNode,
    /** Subscribe to every drawn frame. */
    onFrame: (fn) => { frameListeners.push(fn); },
    /** Subscribe to data changes (new counts). */
    onData: (fn) => { dataListeners.push(fn); },
    stats: () => ({
      frame: lastStats,
      loaded: loadedSummary(),
      images: images.stats(), textures: textures.stats(),
      error: lastError ? String(lastError.message || lastError) : null,
    }),
  };

  /** What is loaded, and how well its text fits, over the loaded days. */
  function loadedSummary() {
    let minFontScale = 1, worstOverflow = 0, failed = 0, clips = 0;
    for (const e of loaded.values()) {
      clips += e.clips;
      failed += e.fit.failed;
      if (e.fit.minFontScale < minFontScale) minFontScale = e.fit.minFontScale;
      if (e.fit.worstOverflow > worstOverflow) worstOverflow = e.fit.worstOverflow;
    }
    return { days: loaded.size, clips, minFontScale, worstOverflow, failed, maxZoom: vp.maxScale };
  }
}

function intersects(n, v) {
  return !(n.x > v.x1 || n.y > v.y1 || n.x + n.w < v.x0 || n.y + n.h < v.y0);
}

function findLeafByKey(n, key) {
  if (n.key === key) return n;
  for (const k of n.children) {
    const hit = findLeafByKey(k, key);
    if (hit) return hit;
  }
  return null;
}

/**
 * A data source over an array of clip rows, answering the same two questions
 * the app asks the database. For the demo and the headless checks.
 */
function memorySource(clips) {
  const byDay = new Map();
  for (const clip of clips) {
    const id = Cal.dayId(clip.year, clip.month, clip.day);
    let list = byDay.get(id);
    if (!list) byDay.set(id, (list = []));
    list.push(clip);
  }
  for (const list of byDay.values()) list.sort((a, b) => a.created_at - b.created_at || a.id - b.id);

  return {
    async dayCounts() {
      const rows = [];
      for (const list of byDay.values()) {
        const { year, month, day } = list[0];
        const per = new Map();
        for (const c of list) {
          const category = categoryOf(c).id;
          let r = per.get(category);
          if (!r) per.set(category, (r = { year, month, day, category, n: 0, t0: Infinity, t1: 0, v: 0 }));
          r.n++;
          r.t0 = Math.min(r.t0, c.created_at);
          r.t1 = Math.max(r.t1, c.created_at);
        }
        rows.push(...per.values());
      }
      return rows;
    },
    async forDays(days) {
      return days.map((d) => ({ ...d, clips: byDay.get(Cal.dayId(d.year, d.month, d.day)) || [] }));
    },
  };
}

module.exports = { mountTimeCanvas, mountTimelineStrip, nameOf, isImportant };
