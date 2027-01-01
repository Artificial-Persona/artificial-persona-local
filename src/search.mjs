const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "has", "have", "in", "is", "it", "of", "on", "or", "that", "the",
  "this", "to", "was", "were", "with",
]);

// Letters that NFD does not decompose into a base letter + combining mark.
const FOLD_MAP = { æ: "ae", ø: "o", ß: "ss", đ: "d", ł: "l", þ: "th", œ: "oe" };

/**
 * Lowercases and folds diacritics so "São", "sao" and "SÃO" search alike,
 * while keeping non-Latin scripts (Greek, Cyrillic, Hangul, …) intact.
 */
export function foldForSearch(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[æøßđłþœ]/g, (ch) => FOLD_MAP[ch])
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC"); // recompose e.g. Hangul syllables NFD split into jamo
}

export function tokenize(text) {
  const words = foldForSearch(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2);
  const filtered = words.filter((w) => !STOPWORDS.has(w));
  return filtered.length ? filtered : words;
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
// Written without spaces between words, so a match inside the text is all there is to go by.
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const MAX_HITS = 5;
const MIN_PREFIX_CHARS = 3;

/** "createPersona" also counts as "create persona", so code can still be found by a part of a name. */
function splitCamelCase(text) {
  return String(text ?? "").replace(/(\p{Ll}|\p{N})(?=\p{Lu})/gu, "$1 ");
}

/**
 * Finds a folded word or phrase in folded text: `whole` where it stands by itself, `start` where a longer word
 * begins with it. "port" is not found in "report".
 */
function findWord(text, term) {
  const found = { whole: [], start: [] };
  const first = String.fromCodePoint(term.codePointAt(0));
  const last = [...term].at(-1);
  const openStart = !WORD_CHAR_RE.test(first) || UNSPACED_RE.test(first);
  const openEnd = !WORD_CHAR_RE.test(last) || UNSPACED_RE.test(last);
  for (let at = text.indexOf(term); at !== -1 && found.whole.length < MAX_HITS; at = text.indexOf(term, at + term.length)) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1) ?? "";
    if (!openStart && WORD_CHAR_RE.test(before)) continue;
    const end = at + term.length;
    const after = end < text.length ? String.fromCodePoint(text.codePointAt(end)) : "";
    if (openEnd || !WORD_CHAR_RE.test(after)) found.whole.push(at);
    else if (term.length >= MIN_PREFIX_CHARS && found.start.length < MAX_HITS) found.start.push(at);
  }
  return found;
}

/** How well one field matches a word: a whole word counts fully, the start of a longer one half. */
function fieldHits(field, term) {
  for (const text of [field.plain, field.split]) {
    const { whole, start } = findWord(text, term);
    if (whole.length) return { hits: whole.length, weight: 1 };
    if (start.length) return { hits: start.length, weight: 0.5 };
  }
  return { hits: 0, weight: 0 };
}

function searchable(text) {
  return { plain: foldForSearch(text), split: foldForSearch(splitCamelCase(text)) };
}

/**
 * Simple keyword scoring over local documents (notes, files, skills).
 * Rewards exact phrase matches, term coverage, and matches in high-signal fields.
 */
export function rankByKeyword(items, query, extractFields) {
  const cleanQuery = foldForSearch(String(query ?? "").trim());
  if (!cleanQuery) {
    return items.map((item) => ({ item, score: 1, matchedTerms: [] }));
  }

  // Empty for a query such as "C" or "会": then only the phrase itself counts.
  const terms = [...new Set(tokenize(cleanQuery))];

  const scored = [];
  for (const item of items) {
    const fields = extractFields(item);
    const title = searchable(fields.title);
    const body = searchable(fields.body);

    let score = 0;
    const matchedTerms = [];

    if (findWord(title.plain, cleanQuery).whole.length) score += 12;
    else if (findWord(body.plain, cleanQuery).whole.length) score += 6;

    for (const term of terms) {
      const inTitle = fieldHits(title, term);
      const inBody = fieldHits(body, term);
      if (inTitle.hits) score += 4 * inTitle.weight;
      // Repeated occurrences in the body count with diminishing return
      if (inBody.hits) score += (1 + Math.log2(inBody.hits + 1)) * inBody.weight;
      if (inTitle.hits || inBody.hits) matchedTerms.push(term);
    }

    if (matchedTerms.length === terms.length && terms.length > 1) {
      score += 5;
    }

    if (score > 0) scored.push({ item, score, matchedTerms });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * Returns a short, readable excerpt centered around the first keyword hit.
 */
export function makeSnippet(text, query, maxChars = 220) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  if (source.length <= maxChars) return source.trim();

  const lower = foldForSearch(source);
  const foldedQuery = foldForSearch(query ?? "");
  const terms = tokenize(query);
  const firstHit = (term) => {
    const { whole, start } = findWord(lower, term);
    return whole[0] ?? start[0] ?? -1;
  };
  let pos = foldedQuery.trim() ? firstHit(foldedQuery.trim()) : -1;
  if (pos === -1) {
    const hits = terms.map(firstHit).filter((idx) => idx !== -1);
    // A name in camelCase was found by one of its parts.
    if (hits.length === 0) hits.push(...terms.map((t) => lower.indexOf(t)).filter((idx) => idx !== -1));
    if (hits.length) pos = Math.min(...hits);
  }

  if (pos === -1) return source.slice(0, maxChars).trim() + "…";
  const start = Math.max(0, pos - Math.floor(maxChars * 0.35));
  const end = Math.min(source.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  return `${prefix}${source.slice(start, end).trim()}${suffix}`;
}

export function filterNotes(notes, query, max = notes.length) {
  if (!String(query || "").trim()) return notes.slice(0, max);
  const ranked = rankByKeyword(notes, query, (n) => ({
    title: `${n.topic || ""} ${n.kind || ""} ${(n.key || "").replace(/[:-]/g, " ")}`,
    body: n.text || "",
  }));
  return newerFirst(ranked.slice(0, max)).map((r) => r.item);
}

/** A note of fewer words than this is too short to say that two are about the same thing. */
const STATEMENT_WORDS_MIN = 4;
/** How much of the shorter note the other one repeats when both are about the same thing. */
const SAME_STATEMENT = 0.6;

/**
 * Puts a note above an older one that says nearly the same thing, for example when who approves purchases
 * has changed and the two notes have no key in common. Nothing is left out, and the rest of the order stays.
 * The newer note moves up only when it holds every word of the search that the older one holds, and never
 * above a note the owner approved unless it is approved as well.
 */
function newerFirst(ranked) {
  const ordered = [];
  for (const entry of ranked) {
    const note = { ...entry, words: new Set(tokenize(entry.item.text)) };
    const at = ordered.findIndex((older) => {
      const shorter = Math.min(note.words.size, older.words.size);
      const shared = [...note.words].filter((w) => older.words.has(w)).length;
      return (
        (note.item.updatedAt || 0) > (older.item.updatedAt || 0) &&
        (note.item.approved || !older.item.approved) &&
        shorter >= STATEMENT_WORDS_MIN &&
        older.matchedTerms.every((term) => note.matchedTerms.includes(term)) &&
        shared >= SAME_STATEMENT * shorter
      );
    });
    if (at === -1) ordered.push(note);
    else ordered.splice(at, 0, note);
  }
  return ordered;
}

export function filterSkills(skills, query) {
  const term = foldForSearch(query).trim();
  if (!term) return skills;
  return skills.filter((s) => [s.name, s.title, s.description].some((field) => foldForSearch(field).includes(term)));
}
