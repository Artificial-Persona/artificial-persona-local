import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";
import { exportPersonaZip } from "../src/portable.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

const SKILL = "---\nname: review\ndescription: Reviews\n---\n\nLook.";

function tempStore(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-trash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LocalPersonaStore(dir);
  store.createPersona({ slug: "work", agentsMd: "First." });
  return store;
}

const read = (store, file) => store.readFileBytes("work", file).toString();

test("everything that is deleted or replaced can be restored", (t) => {
  const store = tempStore(t);
  const restore = (match) => {
    const entry = store.listTrash("work").find(match);
    store.restoreFromTrash("work", entry.id);
    assert.equal(store.listTrash("work").some((e) => e.id === entry.id), false);
  };

  store.writeFile("work", { path: "/a/b.txt", content: "one" });
  store.writeFile("work", { path: "/a/b.txt", content: "one" });
  assert.deepEqual(store.listTrash("work"), [], "the same content again replaces nothing");
  store.writeFile("work", { path: "/a/b.txt", content: "two" });
  restore((e) => e.reason === "replaced");
  assert.equal(read(store, "/a/b.txt"), "one");
  assert.equal(store.listTrash("work").length, 1, "the version it replaced is in the trash now");

  store.deleteFile("work", "/a");
  assert.equal(existsSync(path.join(store.filesDir("work"), "a")), false);
  store.createFolder("work", "/a");
  assert.throws(() => restore((e) => e.folder), /exists again/);
  store.deleteFile("work", "/a");
  restore((e) => e.folder && e.sizeBytes > 0);
  assert.equal(read(store, "/a/b.txt"), "one");

  store.writeSkill("work", { name: "ops/review", markdown: SKILL });
  store.deleteSkill("work", "ops/review");
  assert.deepEqual(store.listSkills("work"), []);
  restore((e) => e.area === "skills");
  assert.equal(store.loadSkill("work", "ops/review").markdown, SKILL);

  store.writeInstructions("work", "Second.");
  restore((e) => e.area === "instructions");
  assert.equal(store.readInstructions("work").trim(), "First.");

  const { note } = store.saveNote("work", { text: "Tuesdays", key: "day", approved: true });
  store.forgetNote("work", { id: note.id });
  const first = store.listTrash("work").find((e) => e.area === "notes");
  store.saveNote("work", { text: "Fridays", key: "day" });
  assert.throws(() => restore((e) => e.area === "notes"), /newer note/);
  store.forgetNote("work", { key: "day" });
  restore((e) => e.id === first.id);
  const [restored] = store.listNotes("work");
  assert.deepEqual([restored.text, restored.approved], ["Tuesdays", true]);
});

test("the trash is not exported, ends after 30 days, and can be emptied", (t) => {
  const store = tempStore(t);
  const dir = store.trashDir("work");
  for (const name of ["/old.txt", "/new.txt"]) {
    store.writeFile("work", { path: name, content: "secret plans" });
    store.deleteFile("work", name);
  }
  assert.equal(Object.keys(unzipSync(exportPersonaZip(store, "work"))).some((f) => /trash|old\.txt/.test(f)), false);

  const old = store.listTrash("work").find((e) => e.path === "/old.txt").id;
  renameSync(path.join(dir, old), path.join(dir, old.replace(/^\d+/, String(Date.now() - 31 * 86_400_000))));
  store.cleanTrash();
  assert.equal(readdirSync(dir).length, 1);
  assert.deepEqual(store.listTrash("work").map((e) => e.path), ["/new.txt"]);

  assert.throws(() => store.restoreFromTrash("work", "../files"), /Not found/);
  assert.deepEqual(store.emptyTrash("work"), { removed: 1 });
  assert.deepEqual(store.listTrash("work"), []);
});
