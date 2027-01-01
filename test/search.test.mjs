import assert from "node:assert/strict";
import test from "node:test";

import { filterNotes, filterSkills, foldForSearch, makeSnippet, rankByKeyword, tokenize } from "../src/search.mjs";

test("skill filters match names, titles and descriptions without changing list order", () => {
  const a = { name: "docs/review", title: "Résumé", description: "Check spelling" };
  const b = { name: "lint", title: "Review code" };
  const skills = [a, b];
  assert.deepEqual(filterSkills(skills, " REVIEW "), skills);
  assert.deepEqual(filterSkills(skills, "resume"), [a]);
  assert.deepEqual(filterSkills(skills, "spell"), [a]);
  assert.deepEqual(filterSkills(skills, "missing"), []);
  assert.deepEqual(filterSkills(skills, "  "), skills);
});

test("local note filtering respects keyword boundaries and includes note metadata", () => {
  const a = { text: "Send email", topic: "café", approved: false };
  const b = { text: "AI guidelines", key: "decision:api-style", approved: false };
  const notes = [a, b];
  assert.deepEqual(filterNotes(notes, "ai"), [b]);
  assert.deepEqual(filterNotes(notes, "cafe"), [a]);
  assert.deepEqual(filterNotes(notes, "api style"), [b]);
  assert.deepEqual(filterNotes(notes, ""), notes);
});

test("a newer note comes before an older one that says nearly the same", () => {
  const old = { text: "Purchases above 5,000 SEK need approval from the Operations Manager.", topic: "purchasing", key: "fact:purchasing:approval", updatedAt: 1, pinned: true };
  const moved = { text: "From 2026-11-12 the Finance Lead approves purchases above 5,000 SEK. The Operations Manager no longer does.", topic: "purchasing", key: "decision:purchasing:approval-moved", updatedAt: 2 };
  for (const query of ["purchase approval limit SEK", "purchasing approval", "who approves purchases", "purchase approval Operations Manager"]) {
    assert.deepEqual(filterNotes([old, moved], query), [moved, old], query);
  }
  // An app's note doesn't go above the one the owner approved.
  const approved = { ...old, approved: true };
  assert.deepEqual(filterNotes([approved, moved], "purchasing approval"), [approved, moved]);
  // The same sentence about something else is not a newer version: the search names the older one.
  const acme = { text: "Invoices for Acme are approved by Dana before the 5th of the month.", updatedAt: 1 };
  const globex = { text: "Invoices for Globex are approved by Omar before the 9th of the month.", updatedAt: 2 };
  assert.deepEqual(filterNotes([globex, acme], "who approves invoices for Acme"), [acme, globex]);
});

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

test("a short word is not found inside a longer one", () => {
  const email = { body: "The email report goes out on Monday." };
  const port = { body: "Staging runs on port 4000." };
  const found = (query) => rankByKeyword([email, port], query, fields).map((h) => h.item);
  assert.deepEqual(found("ai"), []);
  assert.deepEqual(found("port"), [port]);
});

test("the start of a word counts for less than the whole word", () => {
  const items = [{ body: "Deployment notes" }, { body: "We deploy on Friday" }];
  assert.deepEqual(rankByKeyword(items, "deploy", fields).map((h) => h.item), [items[1], items[0]]);
});

test("languages without spaces, single characters and camelCase names are still found", () => {
  const items = [{ body: "毎週金曜日に会議があります" }, { body: "function createPersona() {}" }, { body: "C++ build flags" }];
  const found = (query) => rankByKeyword(items, query, fields).map((h) => h.item);
  assert.deepEqual(found("金曜日"), [items[0]]);
  assert.deepEqual(found("会"), [items[0]]);
  assert.deepEqual(found("persona"), [items[1]]);
  assert.deepEqual(found("createPersona"), [items[1]]);
  assert.deepEqual(found("C++"), [items[2]]);
});
