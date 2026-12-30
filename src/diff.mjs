const MAX_CELLS = 4_000_000;

const lines = (text) => (text === "" ? [] : String(text).split("\n"));

/** Line by line: { op: " " | "-" | "+", text }, with every line of both texts, so nothing is left out of a review. */
export function diffLines(before, after) {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const same = (text) => ({ op: " ", text });
  const out = a.slice(0, start).map(same);
  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) {
    out.push(...a.slice(start, endA).map((text) => ({ op: "-", text })));
    out.push(...b.slice(start, endB).map((text) => ({ op: "+", text })));
  } else {
    // Longest common subsequence, from the end.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          a[start + i] === b[start + j]
            ? lcs[(i + 1) * width + j + 1] + 1
            : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        out.push(same(a[start + i]));
        i++;
        j++;
      } else if (i < n && (j === m || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
        out.push({ op: "-", text: a[start + i++] });
      } else {
        out.push({ op: "+", text: b[start + j++] });
      }
    }
  }
  return out.concat(a.slice(endA).map(same));
}
