const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "has", "have", "in", "is", "it", "of", "on", "or", "that", "the",
  "this", "to", "was", "were", "with",
]);

export function tokenize(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((w) => w.length >= 2);
  const filtered = words.filter((w) => !STOPWORDS.has(w));
  return filtered.length ? filtered : words;
}

/**
 * Simple keyword scoring over local documents (notes, files, skills).
 * Rewards exact phrase matches, term coverage, and matches in high-signal fields.
 */
export function rankByKeyword(items, query, extractFields) {
  const cleanQuery = String(query ?? "").trim().toLowerCase();
  if (!cleanQuery) {
    return items.map((item) => ({ item, score: 1, matchedTerms: [] }));
  }

  const terms = [...new Set(tokenize(cleanQuery))];
  if (terms.length === 0) {
    return items.map((item) => ({ item, score: 1, matchedTerms: [] }));
  }

  const scored = [];
  for (const item of items) {
    const fields = extractFields(item);
    const title = String(fields.title ?? "").toLowerCase();
    const body = String(fields.body ?? "").toLowerCase();
    const combined = `${title}\n${body}`;

    let score = 0;
    const matchedTerms = [];

    if (title.includes(cleanQuery)) score += 12;
    else if (body.includes(cleanQuery)) score += 6;

    for (const term of terms) {
      let termHits = 0;
      if (title.includes(term)) {
        score += 4;
        termHits++;
      }
      if (body.includes(term)) {
        // Count up to 5 occurrences in body with diminishing return
        let idx = 0;
        let count = 0;
        while (count < 5) {
          const next = body.indexOf(term, idx);
          if (next === -1) break;
          count++;
          idx = next + term.length;
        }
        score += 1 + Math.log2(count + 1);
        termHits++;
      }
      if (termHits > 0) matchedTerms.push(term);
    }

    if (matchedTerms.length === terms.length && terms.length > 1) {
      score += 5;
    }

    if (score > 0 || (cleanQuery.length >= 3 && combined.includes(cleanQuery))) {
      scored.push({ item, score: Math.max(score, 0.5), matchedTerms });
    }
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

  const lower = source.toLowerCase();
  const terms = tokenize(query);
  let pos = -1;
  if (query && lower.includes(query.toLowerCase())) {
    pos = lower.indexOf(query.toLowerCase());
  } else {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (pos === -1 || idx < pos)) pos = idx;
    }
  }

  if (pos === -1) return source.slice(0, maxChars).trim() + "…";
  const start = Math.max(0, pos - Math.floor(maxChars * 0.35));
  const end = Math.min(source.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  return `${prefix}${source.slice(start, end).trim()}${suffix}`;
}
