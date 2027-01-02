/**
 * Stored text goes to an AI app inside named tags. Text that contains such a tag could end its own frame, or
 * open another one, and pass for the owner's instructions. Both kinds of tag are made harmless here.
 */
const FRAME_TAG_RE = /<(?=\s*(?:\/\s*)?(?:persona-)?(?:agents-md|saved-notes)\b)/gi;
/** Any other tag in a note, such as <system>: a note is information, so nothing in it needs to be markup. */
const ANY_TAG_RE = /<(?=\s*[/!?a-z])/gi;
/**
 * Characters that a person doesn't see but an AI app reads, or that show text in another order than it has:
 * zero-width and direction controls, tags and variation selectors that can spell out a message.
 * What emoji and scripts such as Arabic and Persian need (joiners, left and right marks) stays.
 */
const HIDDEN_RE = /[\u00AD\u180E\u200B\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E0FFF}]/gu;

export function inertFrames(text) {
  return String(text ?? "").replace(HIDDEN_RE, "").replace(FRAME_TAG_RE, "&lt;");
}

/** A note as one line of a list, so that a line break in it can't start a line of its own. */
export function inertLine(text) {
  return inertFrames(text).replace(ANY_TAG_RE, "&lt;").replace(/\s+/g, " ").trim();
}

/** For the owner, before they approve something: hidden characters are written out, such as [U+202E]. */
export function showHidden(text) {
  return String(text ?? "").replace(HIDDEN_RE, (ch) => `[U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}]`);
}
