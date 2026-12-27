// ─── src/renderer/canvas/layout.js ───────────────────────────────────────────
// The clips of ONE day, laid out inside that day's calendar cell.
//
//     Year > Month > Day          fixed, from the date alone (calendar.js)
//                    Day > Hour > Clip     this file
//
// nested as boxes inside boxes. You do not navigate into a level; you fly
// into it.
//
// WHY ONLY A DAY
// Laying the whole history out as one treemap would make every copy move
// everything. The calendar gives every day a permanent cell instead, and this
// fills one cell from that day's clips alone. A new copy can only rearrange
// today; June stays where June was.
//
// THREE DECISIONS DEFINE THE LOOK
//
// 1. ORDER IS TIME ORDER. Children are never sorted by size. A squarified
//    treemap needs size order for its aspect ratios, but size correlates with
//    kind (images are one size, links are tiny, pastes are huge), so sorting by
//    size silently files every image together. The layout is an order-
//    preserving strip treemap instead: months run Jan..Dec, hours 9 AM..10 PM,
//    clips in the order you copied them. A screenshot taken between two text
//    clips sits between them.
//
// 2. BOX SIZE IS DECOUPLED FROM TEXT SIZE. A card's area grows with the SQUARE
//    ROOT of its length, clamped -- 100x the text is 10x the area, and nothing
//    may exceed 8x a typical card. Each card then fits its own text by choosing
//    its own font scale (textlayout.fitCard). If area equalled text length,
//    one long paste would take a large part of the canvas and half the clips
//    would share a sliver; this is what makes the archive an even mosaic.
//
// 3. NOTHING IS TRUNCATED, IT IS JUST SMALL UNTIL YOU ZOOM. Every card holds its
//    complete text at its own scale. A floor on that scale, plus a maximum zoom
//    derived from the smallest card, guarantees every clip is actually readable
//    at some zoom level rather than merely present.
// ─────────────────────────────────────────────────────────────────────────────

const { fitCard } = require("./textlayout");
const { categoryOf, blockOf, mix, rgbCss, BG } = require("./classify");

// Text metrics at font scale 1, in world units. Monospace: see textlayout.js.
const CARD_FONT_PX = 12;
const CARD_LINE_H = 16;
const CARD_CHAR_W = CARD_FONT_PX * 0.6;
const COL_GAP = 10;

// Card sizing.
const BASE_AREA = 260 * 190;    // world area of a typical clip
const TYPICAL_CHARS = 600;      // length that gets exactly BASE_AREA
const MIN_FACTOR = 0.35;        // a one-word clip is still a visible tile
const MAX_FACTOR = 8;           // no clip may dominate the canvas
const IMAGE_FACTOR = 1.15;
const FONT_SCALE_FLOOR = 0.05;  // see clipWeight
const READABLE_PX = 7;          // body font size that counts as readable
const MAX_ZOOM = 600;           // zoom ceiling, however small a day's text gets
const SIBLING_FLOOR = 12;       // no box below 1/12 of its largest sibling
const STRETCH_MAX = 2.5;        // children may fill at most 2.5x their natural area
const NATURAL_SLACK = 1.2;      // natural area of a set of children, incl. their chrome

const DEPTH = { YEAR: 0, MONTH: 1, DAY: 2, HOUR: 3, CLIP: 4 };

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                     "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July",
                    "August", "September", "October", "November", "December"];
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ── Filling a day ────────────────────────────────────────────────────────────
/**
 * Build a day's hours and clip cards from its clips, and lay them out inside
 * the day's own rect, which the calendar fixed and this never changes.
 *
 * @param {object} day    a calendar day node (fixed rect and chrome)
 * @param {object[]} clips that day's clip rows, any order
 * @returns {{clips, minFontScale, worstOverflow, failed, maxZoom}}
 */
function fillDay(day, clips) {
  const hours = new Map();
  for (const clip of clips) {
    let h = hours.get(clip.hour);
    if (!h) hours.set(clip.hour, (h = hourNode(day, clip.hour)));
    h.children.push(clipLeaf(clip, h));
  }
  day.children = [...hours.values()].sort(bySortKey);
  for (const h of day.children) rollUp(h);

  layoutNode(day);
  return fitStats(day, clips.length);
}

const bySortKey = (a, b) => a.sortKey - b.sortKey;

/**
 * Keys are full paths ("root/y2026/m9/d5/h12"), so the 12 PM of one day is
 * never confused with the 12 PM of another: with flat "h12" keys the
 * current-hour marker would light the same hour on every day.
 */
function hourNode(day, hour) {
  const h = node(day.key + "/h" + hour, hourLabel(hour), DEPTH.HOUR, null, hour, day);
  h.labelLong = hourLabel(hour) + " – " + hourLabel((hour + 1) % 24);
  return h;
}

function clipLeaf(clip, parent) {
  const when = toDate(clip.created_at);
  const cat = categoryOf(clip);
  const block = blockOf(clip, cat);

  const leaf = node("c" + clip.id, clip.title || cat.label, DEPTH.CLIP, null, when.getTime(), parent);
  leaf.clip = clip;
  leaf.timeLabel = clockLabel(when);
  // The same text copied several times that day is one card, at the last time.
  leaf.copiesLabel = clip.copy_times && clip.copy_times.length > 1 ? "×" + clip.copy_times.length : "";
  leaf.cat = cat;
  leaf.block = block.css;
  leaf.blockRgb = block.rgb;
  // How much of the header a far-away card paints as a "filename" dash.
  leaf.titleFrac = Math.min(1, 0.35 + leaf.label.length / 40);
  leaf.weight = clipWeight(clip);
  return leaf;
}

/** How well a laid-out subtree's text fits, and the zoom its smallest text needs. */
function fitStats(root, clips) {
  let minFontScale = 1;
  let worst = 0;
  let failed = 0;
  (function walk(n) {
    if (n.clip) {
      if (!n.fit) return;
      if (n.fit.scale < minFontScale) minFontScale = n.fit.scale;
      const r = n.fit.neededHeight / n.body.h;
      if (r > worst) worst = r;
      if (!n.fit.fits) failed++;
      return;
    }
    for (const kid of n.children) walk(kid);
  })(root);

  // Deep enough that the smallest text in the day can be read.
  const maxZoom = Math.min(MAX_ZOOM, Math.max(8, READABLE_PX / (CARD_FONT_PX * minFontScale)));
  return { clips, minFontScale, worstOverflow: worst, failed, maxZoom };
}

function node(key, label, depth, time, sortKey, parent) {
  return {
    key, label, labelLong: label, depth, time, sortKey, parent,
    children: [], weight: 0, count: 0,
    x: 0, y: 0, w: 0, h: 0,
    hdr: 0, pad: 0, gap: 0,
    clip: null,
  };
}

/**
 * An hour's weight, count, time span, category counts and colour from its
 * clips, put in CHRONOLOGICAL order -- never size order (see the header).
 */
function rollUp(h) {
  h.children.sort(bySortKey);
  h.count = h.children.length;
  h.tsMin = h.children[0].sortKey;
  h.tsMax = h.children[h.count - 1].sortKey;
  h.cats = {};
  let r = 0;
  let g = 0;
  let b = 0;
  for (const c of h.children) {
    h.weight += c.weight;
    r += c.blockRgb[0] * c.weight;
    g += c.blockRgb[1] * c.weight;
    b += c.blockRgb[2] * c.weight;
    h.cats[c.cat.id] = (h.cats[c.cat.id] || 0) + 1;
  }
  // An hour too small to open is painted as the blend of what is inside it, so
  // even collapsed regions keep the mosaic's colour.
  h.blockColor = rgbCss(mix([r / h.weight, g / h.weight, b / h.weight], BG, 0.12));
}

// ── Card size ────────────────────────────────────────────────────────────────
/**
 * How much canvas a clip gets.
 *
 * Grows with the square root of its length, clamped to [0.35, 8] x a typical
 * card, so length stays visible without any clip swallowing the canvas.
 *
 * One exception, the readability floor: a card is never made so small that its
 * text would have to shrink below FONT_SCALE_FLOOR to fit. Without it a
 * megabyte paste compressed to 8x a typical card would need its text drawn at
 * ~1% size, readable only at a zoom level nobody reaches.
 */
function clipWeight(clip) {
  if (clip.type === "image") return BASE_AREA * IMAGE_FACTOR;

  const len = Math.max(1, (clip.content || "").length);
  const factor = Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, Math.sqrt(len / TYPICAL_CHARS)));
  const compressed = BASE_AREA * factor;
  // 1.6 covers the card's own header, padding and ragged line ends.
  const floor = len * CARD_CHAR_W * CARD_LINE_H * FONT_SCALE_FLOOR * FONT_SCALE_FLOOR * 1.6;
  return Math.max(compressed, floor);
}

// ── Layout ───────────────────────────────────────────────────────────────────
/**
 * Lay a box's children out inside it, then fit every card's text. One pass:
 * because text scales to its box, no box ever has to be grown to fit its text.
 * A `fixed` box (a calendar cell) keeps the header and padding it was given.
 */
function layoutNode(n) {
  if (!n.fixed) chrome(n);
  const inner = {
    x: n.x + n.pad,
    y: n.y + n.hdr,
    w: Math.max(1, n.w - 2 * n.pad),
    h: Math.max(1, n.h - n.hdr - n.pad),
  };

  if (n.clip) {
    n.body = inner;
    n.fit = n.clip.type === "image"
      ? null
      : fitCard(n.clip.content || "", inner.w, inner.h, CARD_CHAR_W, CARD_LINE_H, COL_GAP);
    return;
  }

  if (!n.children.length) return;

  // Floor each child at 1/SIBLING_FLOOR of its largest sibling. Hours differ
  // wildly -- a one-clip hour beside a hundred-clip hour is a 300:1 ratio -- and
  // in a layout that may not reorder, a tiny box between two huge ones is always
  // a sliver. Clip weights are already clamped for the same reason; this gives
  // containers the equivalent. Only the share of space changes, never the order.
  let maxW = 0;
  for (const kid of n.children) if (kid.weight > maxW) maxW = kid.weight;
  let sumLW = 0;
  for (const kid of n.children) {
    kid.lw = Math.max(kid.weight, maxW / SIBLING_FLOOR);
    sumLW += kid.lw;
  }

  // The floor fixes a container's SHAPE, but if its children then stretched to
  // fill the inflated box, a lone clip in a quiet hour became a giant card --
  // measured: largest card 301x the median, the top 1% of cards owning 48% of
  // the canvas. So children are laid out in a region at most STRETCH_MAX times
  // their natural area, anchored top-left, and the rest stays empty. A quiet
  // hour then LOOKS quiet, and every card stays mosaic-sized.
  stripLayout(n.children, contentRegion(inner, sumLW * NATURAL_SLACK * STRETCH_MAX), n.gap);
  for (const kid of n.children) layoutNode(kid);
}

/**
 * The part of `inner` children are laid out in: all of it, unless that is more
 * than `maxArea`, in which case a top-left region of `maxArea` with a sane
 * aspect ratio (so the cards inside are not stretched into slivers either).
 */
function contentRegion(inner, maxArea) {
  if (inner.w * inner.h <= maxArea) return inner;
  const aspect = Math.min(3, Math.max(1 / 3, inner.w / inner.h));
  let w = Math.sqrt(maxArea * aspect);
  let h = maxArea / w;
  if (w > inner.w) { w = inner.w; h = maxArea / w; }
  if (h > inner.h) { h = inner.h; w = Math.min(inner.w, maxArea / h); }
  return { x: inner.x, y: inner.y, w, h };
}

/**
 * Header, padding and gap for an hour or a card, proportional to the box itself.
 *
 * Labels are small text in the corner of each box, legible once that box
 * fills your screen, never chrome of a fixed size: an hour's title is readable
 * once you have flown to its day, and stays a few percent of the box instead of
 * swamping small ones.
 */
function chrome(n) {
  const size = Math.sqrt(Math.max(1, n.w * n.h));
  if (!n.clip) {
    n.hdr = Math.max(6, size * 0.024);
    n.pad = n.hdr * 0.28;
    n.gap = n.hdr * 0.22;
  } else {
    // Proportional to the card, but never more than ~6 lines of the card's own
    // text. A big card holds a long clip at a small font, and a header scaled
    // to the card alone dwarfed that text when zoomed in. The cap is loose on
    // purpose: at 2.4 lines most headers became unreadable strips at hour zoom,
    // and the clock time on each card is the point of a time canvas. The drawn
    // band is capped separately, in screen pixels (renderer2d.drawCardHeader).
    const len = Math.max(1, (n.clip.content || "").length);
    const textScale = n.clip.type === "image"
      ? 1
      : Math.min(1, Math.sqrt((n.w * n.h * 0.85) / (len * CARD_CHAR_W * CARD_LINE_H)));
    const cap = Math.max(12, CARD_LINE_H * textScale * 6);
    n.hdr = Math.max(3, Math.min(size * 0.08, cap));
    n.pad = Math.max(1.2, size * 0.022);
    n.gap = 0;
  }
}

/**
 * ORDER-PRESERVING strip treemap.
 *
 * Fills horizontal strips left to right, top to bottom, closing a strip when
 * adding the next item would make its worst box a worse shape. The WORST box,
 * not the mean: with the mean, a strip happily absorbs one tiny item as a
 * 1-unit-wide sliver whenever the average still improves -- measured: hour boxes
 * 1 x 2,787 world units, their text wrapped at one character per line.
 *
 * Reading order is exactly array order, which after rollUp() is chronological.
 * Aspect ratios are a little worse than squarify's, which matters little now
 * that cards flow text into multiple columns: a wide strip is a fine card shape.
 */
function stripLayout(nodes, rect, gap) {
  let total = 0;
  for (const n of nodes) total += n.lw;

  const scale = (rect.w * rect.h) / total;
  const width = rect.w;

  // 1. Greedy strips, in order.
  const strips = [];
  let i = 0;
  while (i < nodes.length) {
    let count = 1;
    let sum = nodes[i].lw * scale;
    let best = stripWorst(nodes, i, count, sum, width, scale);

    while (i + count < nodes.length) {
      const nextSum = sum + nodes[i + count].lw * scale;
      const cand = stripWorst(nodes, i, count + 1, nextSum, width, scale);
      if (cand > best) break;
      count++;
      sum = nextSum;
      best = cand;
    }
    strips.push({ from: i, count, sum });
    i += count;
  }

  // 2. The final strip gets whatever is left over, stretched to the full
  //    width -- often one or two items as a thin, very wide sliver. Text in a
  //    box like that has to shrink until it is unreadable (measured: 0.3% font
  //    scale, readable only at 217x zoom). Fold it into the strip above while
  //    that improves the worst box shape. Order is untouched: it only moves a
  //    strip boundary.
  while (strips.length >= 2) {
    const last = strips[strips.length - 1];
    const prev = strips[strips.length - 2];
    const apart = Math.max(
      stripWorst(nodes, last.from, last.count, last.sum, width, scale),
      stripWorst(nodes, prev.from, prev.count, prev.sum, width, scale)
    );
    const merged = stripWorst(nodes, prev.from, prev.count + last.count, prev.sum + last.sum, width, scale);
    if (merged >= apart) break;
    prev.count += last.count;
    prev.sum += last.sum;
    strips.pop();
  }

  // 3. Place.
  const half = gap / 2;
  let y = rect.y;
  for (const st of strips) {
    const h = st.sum / width;
    let x = rect.x;
    for (let k = 0; k < st.count; k++) {
      const n = nodes[st.from + k];
      const w = (n.lw * scale / st.sum) * width;
      n.x = x + half;
      n.y = y + half;
      n.w = Math.max(0.5, w - gap);
      n.h = Math.max(0.5, h - gap);
      x += w;
    }
    y += h;
  }
}

/** Worst (largest) aspect ratio of `count` items starting at `from` in one strip. */
function stripWorst(nodes, from, count, sum, width, scale) {
  const h = sum / width;
  let worst = 0;
  for (let k = 0; k < count; k++) {
    const w = (nodes[from + k].lw * scale / sum) * width;
    const r = w > h ? w / h : h / w;
    if (r > worst) worst = r;
  }
  return worst;
}

// ── Time helpers ─────────────────────────────────────────────────────────────
/** created_at is Unix SECONDS -- passed straight to `new Date()` it dates every clip to 1970. */
const toDate = (seconds) => new Date(seconds * 1000);

/** "10:42 PM" -- shown on every clip card so you can see WHEN you copied it. */
function clockLabel(date) {
  const h = date.getHours();
  return (h % 12 || 12) + ":" + String(date.getMinutes()).padStart(2, "0") + (h < 12 ? " AM" : " PM");
}

function hourLabel(h) {
  return (h % 12 || 12) + (h < 12 ? " AM" : " PM");
}

/** Key of the hour container a Date falls in -- for the current-hour marker. */
function hourKey(d) {
  return "root/y" + d.getFullYear() + "/m" + (d.getMonth() + 1) +
         "/d" + d.getDate() + "/h" + d.getHours();
}

module.exports = {
  fillDay, node,
  DEPTH, CARD_FONT_PX, CARD_LINE_H, CARD_CHAR_W, COL_GAP,
  BASE_AREA, MIN_FACTOR, MAX_FACTOR, FONT_SCALE_FLOOR, READABLE_PX,
  MONTH_SHORT, MONTH_LONG, WEEKDAY_SHORT, WEEKDAY_LONG,
  toDate, clockLabel, hourKey,
};
