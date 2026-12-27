// ─── src/renderer/canvas/lod.js ──────────────────────────────────────────────
// Level-of-detail vocabulary for the Time Canvas.
//
// The zoom labels form a ladder, where a higher percentage means further out:
//   500% years | 400% months | 300% days | 200% hours | 100% clips
//
// The level is not derived from an absolute scale: the renderer finds which
// box currently frames the view (renderer2d.framedNode) and the level is what
// you see INSIDE it -- framing a month means you are looking at days.
// ─────────────────────────────────────────────────────────────────────────────

const LEVELS = [
  { id: "years",  label: "500%" },
  { id: "months", label: "400%" },
  { id: "days",   label: "300%" },
  { id: "hours",  label: "200%" },
  { id: "clips",  label: "100%" },
];

/** The level seen inside a framed box: a year (depth 0) shows months. */
function levelInside(depth) {
  return LEVELS[Math.min(LEVELS.length - 1, depth + 1)];
}

/**
 * Decode size for a thumbnail, quantised to powers of two so panning and small
 * zoom nudges reuse the same cached bitmap instead of thrashing the decoder.
 */
function thumbBudget(rect, scale) {
  const want = Math.max(rect.w, rect.h) * scale;
  const p2 = Math.pow(2, Math.ceil(Math.log2(Math.max(32, want))));
  return Math.min(1024, p2);
}

module.exports = { levelInside, thumbBudget };
