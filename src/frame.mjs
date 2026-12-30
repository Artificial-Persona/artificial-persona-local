/**
 * Stored text goes to an AI app inside named tags. Text that contains such a tag could end its own frame, or
 * open another one, and pass for the owner's instructions. Both kinds of tag are made harmless here.
 */
const FRAME_TAG_RE = /<(?=\s*(?:\/\s*)?(?:persona-)?(?:agents-md|saved-notes)\b)/gi;

export function inertFrames(text) {
  return String(text ?? "").replace(FRAME_TAG_RE, "&lt;");
}

/** A note as one line of a list, so that a line break in it can't start a line of its own. */
export function inertLine(text) {
  return inertFrames(text).replace(/\s+/g, " ").trim();
}
