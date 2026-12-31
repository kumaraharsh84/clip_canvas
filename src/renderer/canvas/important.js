// ─── src/renderer/canvas/important.js ────────────────────────────────────────
// Which clips matter to their owner: the ones starred, pinned or given a name.
// Sweeping up many clips leaves these out, deleting one asks first, and
// forgetting the last minutes keeps them.
// ─────────────────────────────────────────────────────────────────────────────

// The title an image is saved with (src/main/images.js): its size, not a name.
const SIZE_TITLE = /^Image \d+x\d+$/;

/** The name its owner gave a clip, or "". */
function nameOf({ type, title }) {
  return title && !(type === "image" && SIZE_TITLE.test(title)) ? title : "";
}

function isImportant(clip) {
  return !!(clip.is_starred || clip.is_pinned || nameOf(clip));
}

module.exports = { nameOf, isImportant };
