import assert from "node:assert/strict";
import test from "node:test";

import { foldForSearch, makeSnippet, rankByKeyword, tokenize } from "../src/search.mjs";

const fields = (item) => ({ title: item.title ?? "", body: item.body ?? "" });

test("tokenize keeps non-ASCII words whole instead of fragmenting them", () => {
  // Before: ["paulo", "bl", "sm", "rg", "sbord"] — "São" and "ação" vanished.
  assert.deepEqual(tokenize("São Paulo ação blåbær smörgåsbord"), [
    "sao",
    "paulo",
    "acao",
    "blabaer",
    "smorgasbord",
  ]);
  assert.deepEqual(tokenize("Αθήνα Москва 서울"), ["αθηνα", "москва", "서울"]);
});

test("foldForSearch folds diacritics and non-decomposing letters", () => {
  assert.equal(foldForSearch("SÃO Ærø Straße"), "sao aero strasse");
});

test("search matches accented text from an unaccented query and vice versa", () => {
  const items = [
    { body: "Reunião em São Paulo sobre a ação" },
    { body: "Quarterly planning in Berlin" },
  ];
  const hits = rankByKeyword(items, "sao paulo acao", fields);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].item, items[0]);
  assert.deepEqual(hits[0].matchedTerms, ["sao", "paulo", "acao"]);

  const reverse = rankByKeyword([{ body: "sao paulo notes" }], "São Paulo", fields);
  assert.equal(reverse.length, 1);
});

test("accented query no longer false-matches an ASCII fragment", () => {
  // Before: "blåbær" tokenized to "bl", which matched "blockchain".
  const hits = rankByKeyword([{ body: "blockchain ledger" }], "blåbær", fields);
  assert.equal(hits.length, 0);
});

test("makeSnippet centres on an accented hit found via a folded query", () => {
  const text = `${"filler ".repeat(60)}a reunião em São Paulo decidiu ${"more ".repeat(60)}`;
  const snippet = makeSnippet(text, "reuniao sao paulo");
  assert.match(snippet, /São Paulo/);
});

test("plain ASCII search behaviour is unchanged", () => {
  assert.deepEqual(tokenize("The quick brown fox"), ["quick", "brown", "fox"]);
  const hits = rankByKeyword(
    [{ title: "Release checklist", body: "tag and publish" }, { body: "unrelated" }],
    "release",
    fields,
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0].item.title, "Release checklist");
});
