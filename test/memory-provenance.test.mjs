import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { exportMemoryJson, importMemoryJson } from "../src/portable.mjs";
import { LocalPersonaStore, MAX_NOTE_HISTORY, MemoryConflictError } from "../src/store.mjs";

function makeStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-prov-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  return { dir, store };
}

test("keyed updates preserve superseded revisions instead of silently overwriting", () => {
  const { dir, store } = makeStore();
  try {
    const v1 = store.saveNote("work", {
      text: "Deploy window is Tuesday.",
      kind: "decision",
      key: "decision:deploy",
      source: "agent",
    });
    assert.equal(v1.status, "added");
    assert.equal(v1.note.revision, 1);
    assert.deepEqual(v1.note.history, []);

    const v2 = store.saveNote("work", {
      text: "Deploy window is Thursday.",
      kind: "decision",
      key: "decision:deploy",
      source: "dashboard",
    });
    assert.equal(v2.status, "updated");
    assert.equal(v2.note.id, v1.note.id);
    assert.equal(v2.note.revision, 2);
    assert.equal(v2.note.history.length, 1);
    assert.equal(v2.note.history[0].text, "Deploy window is Tuesday.");
    assert.equal(v2.note.history[0].source, "agent");

    const hist = store.getNoteHistory("work", { key: "decision:deploy" });
    assert.equal(hist.revision, 2);
    assert.deepEqual(
      hist.history.map((h) => [h.revision, h.text]),
      [
        [1, "Deploy window is Tuesday."],
        [2, "Deploy window is Thursday."],
      ]
    );

    // List/search payloads stay lean (no history) but carry the revision.
    const listed = store.listNotes("work");
    assert.equal(listed[0].revision, 2);
    assert.equal("history" in listed[0], false);
    assert.equal("history" in store.searchNotes("work", { query: "Thursday" })[0], false);

    // History is persona-isolated: personal cannot see work's note.
    assert.throws(() => store.getNoteHistory("personal", { key: "decision:deploy" }), /not found/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expectedRevision turns a stale overwrite into a conflict; identical re-save is a no-op", () => {
  const { dir, store } = makeStore();
  try {
    store.saveNote("work", { text: "Use PostgreSQL 17.", key: "decision:db", kind: "decision" });
    // A second client read revision 1, then the note moved on.
    store.saveNote("work", { text: "Use PostgreSQL 18.", key: "decision:db", kind: "decision" });

    assert.throws(
      () =>
        store.saveNote("work", {
          text: "Use MySQL.",
          key: "decision:db",
          kind: "decision",
          expectedRevision: 1,
        }),
      (err) => err instanceof MemoryConflictError && err.code === "MEMORY_CONFLICT" && err.currentRevision === 2
    );
    // The conflicting write did not land.
    assert.equal(store.listNotes("work")[0].text, "Use PostgreSQL 18.");

    // Correct expectedRevision succeeds; create-only (0) on an existing key conflicts.
    const ok = store.saveNote("work", {
      text: "Use PostgreSQL 18 with strict migrations.",
      key: "decision:db",
      kind: "decision",
      expectedRevision: 2,
    });
    assert.equal(ok.note.revision, 3);
    assert.throws(
      () => store.saveNote("work", { text: "x", key: "decision:db", expectedRevision: 0 }),
      /conflict/i
    );
    assert.throws(
      () => store.saveNote("work", { text: "x", expectedRevision: 1 }),
      /requires a key/i
    );

    // Identical re-save: unchanged, no revision bump, no history growth.
    const again = store.saveNote("work", {
      text: "Use PostgreSQL 18 with strict migrations.",
      key: "decision:db",
      kind: "decision",
    });
    assert.equal(again.status, "unchanged");
    assert.equal(again.note.revision, 3);
    assert.equal(store.getNoteHistory("work", { key: "decision:db" }).history.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history is capped and legacy notes migrate as revision 1", () => {
  const { dir, store } = makeStore();
  try {
    // Legacy memory.json: no revision/history fields at all.
    const legacy = {
      format: "artificial-persona.memory.v1",
      notes: [
        {
          id: "legacy-1",
          topic: "ops",
          text: "Legacy note.",
          kind: "fact",
          key: "fact:legacy",
          pinned: false,
          source: "agent",
          createdAt: 1000,
          updatedAt: 1000,
          expiresAt: null,
        },
      ],
    };
    writeFileSync(store.memoryPath("work"), JSON.stringify(legacy));
    const migrated = store.saveNote("work", { text: "Legacy note, updated.", key: "fact:legacy" });
    assert.equal(migrated.note.revision, 2);
    assert.equal(migrated.note.history[0].text, "Legacy note.");

    for (let i = 0; i < MAX_NOTE_HISTORY + 5; i++) {
      store.saveNote("work", { text: `Revision ${i + 3}.`, key: "fact:legacy" });
    }
    const hist = store.getNoteHistory("work", { key: "fact:legacy" });
    assert.equal(hist.history.length, MAX_NOTE_HISTORY + 1); // capped priors + current
    assert.equal(hist.history.length - 1, MAX_NOTE_HISTORY); // priors capped
    // Oldest retained prior is not the original: the cap drops from the front.
    assert.notEqual(hist.history[0].text, "Legacy note.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale import conflicts instead of clobbering; newer import applies and merges provenance", () => {
  const { dir, store } = makeStore();
  try {
    const base = Date.now();
    store.saveNote("work", {
      text: "Current truth.",
      key: "fact:truth",
      updatedAt: base,
      createdAt: base,
    });

    const stale = importMemoryJson(store, "work", {
      format: "artificial-persona.memory.v1",
      notes: [
        { text: "Old truth from a stale export.", key: "fact:truth", updatedAt: base - 60_000 },
        { text: "Undated copy.", key: "fact:truth" },
      ],
    });
    assert.equal(stale.updated, 0);
    assert.equal(stale.conflicts, 2);
    assert.equal(store.listNotes("work")[0].text, "Current truth.");

    const newer = importMemoryJson(store, "work", {
      format: "artificial-persona.memory.v1",
      notes: [
        {
          text: "Newer truth.",
          key: "fact:truth",
          revision: 5,
          createdAt: base,
          updatedAt: base + 60_000,
          history: [
            { revision: 4, text: "Imported prior.", source: "cloud", updatedAt: base + 30_000 },
            // Secret-bearing history entries are dropped, never stored.
            { revision: 3, text: "api key is sk-1234567890abcdef", updatedAt: base },
          ],
        },
      ],
    });
    assert.equal(newer.updated, 1);
    assert.equal(newer.conflicts, 0);
    const hist = store.getNoteHistory("work", { key: "fact:truth" });
    assert.equal(hist.note.text, "Newer truth.");
    assert.ok(hist.revision >= 5);
    const texts = hist.history.map((h) => h.text);
    assert.ok(texts.includes("Current truth."), "superseded local revision preserved");
    assert.ok(texts.includes("Imported prior."), "imported provenance merged");
    assert.ok(!texts.some((t) => t.includes("sk-")), "secret history entry dropped");

    // Export carries provenance; importing it into a fresh persona restores it.
    const exported = exportMemoryJson(store, "work");
    assert.ok(exported.notes[0].history.length >= 2);
    const restored = importMemoryJson(store, "personal", exported);
    assert.equal(restored.imported, 1);
    const restoredHist = store.getNoteHistory("personal", { key: "fact:truth" });
    assert.equal(restoredHist.revision, hist.revision);
    assert.deepEqual(
      restoredHist.history.map((h) => h.text),
      hist.history.map((h) => h.text)
    );
    // On-disk file is plain JSON with the history inline (Git-friendly).
    const onDisk = JSON.parse(readFileSync(store.memoryPath("work"), "utf8"));
    assert.ok(Array.isArray(onDisk.notes[0].history));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("future-dated import does not expire unrelated notes; topic/expiresAt differences conflict", () => {
  const { dir, store } = makeStore();
  try {
    const base = Date.now();
    // Note due to expire in an hour: still live on the real clock.
    store.saveNote("work", {
      text: "Expires soon but not yet.",
      key: "fact:soon",
      topic: "ops",
      expiresAt: base + 3_600_000,
    });
    store.saveNote("work", {
      text: "Current truth.",
      key: "fact:truth",
      topic: "ops",
      updatedAt: base,
      createdAt: base,
    });

    // A future-dated import must not use its updatedAt as "now" for expiry.
    const future = importMemoryJson(store, "work", {
      format: "artificial-persona.memory.v1",
      notes: [
        {
          text: "From the future.",
          key: "fact:future",
          topic: "ops",
          updatedAt: base + 365 * 86_400_000,
          createdAt: base + 365 * 86_400_000,
        },
      ],
    });
    assert.equal(future.imported, 1);
    assert.ok(
      store.listNotes("work").some((n) => n.key === "fact:soon"),
      "unrelated note expiring before the imported date survives"
    );

    // Older copies differing only in topic or expiresAt are conflicts, and
    // must not overwrite (or expire) the newer note.
    const staleMeta = importMemoryJson(store, "work", {
      format: "artificial-persona.memory.v1",
      notes: [
        {
          text: "Current truth.",
          key: "fact:truth",
          topic: "other-topic",
          updatedAt: base - 60_000,
        },
        {
          text: "Current truth.",
          key: "fact:truth",
          topic: "ops",
          expiresAt: base - 1000,
          updatedAt: base - 60_000,
        },
      ],
    });
    assert.equal(staleMeta.updated, 0);
    assert.equal(staleMeta.conflicts, 2);
    const kept = store.listNotes("work").find((n) => n.key === "fact:truth");
    assert.equal(kept.topic, "ops");
    assert.equal(kept.expiresAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
