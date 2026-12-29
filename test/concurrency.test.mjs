import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { withLock } from "../src/lock.mjs";
import { createPersonaMcpServer } from "../src/mcp.mjs";
import { importMemoryJson } from "../src/portable.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

const SAVER = fileURLToPath(new URL("./saver.fixture.mjs", import.meta.url));

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function saveFromProcesses(dir, processes, each) {
  const children = Array.from({ length: processes }, (_, i) => fork(SAVER, [dir, `p${i}`, String(each)]));
  const exits = children.map((c) => new Promise((resolve) => c.once("exit", resolve)));
  await Promise.all(children.map((c) => new Promise((resolve) => c.once("message", resolve))));
  for (const c of children) c.send("go");
  assert.deepEqual(await Promise.all(exits), children.map(() => 0));
}

for (const [processes, each] of [[2, 40], [4, 100]]) {
  test(`${processes} processes saving ${each} notes each to one persona lose none`, async (t) => {
    const dir = tempDir(t);
    // The data folder is new, so the processes also race to create the starter personas.
    await saveFromProcesses(dir, processes, each);
    const store = new LocalPersonaStore(dir);
    assert.equal(store.listNotes("personal").length, processes * each);
    assert.deepEqual(Object.keys(loadConfig(dir).personas).sort(), ["personal", "work"]);
  });
}

test("a lock left behind by a stopped process is cleared; a live one is respected", async (t) => {
  const dir = tempDir(t);
  const child = fork(SAVER, [dir, "x", "0"]);
  await new Promise((resolve) => child.once("message", resolve));
  child.send("go");
  await new Promise((resolve) => child.once("exit", resolve));

  const file = path.join(dir, ".locks", "demo.lock");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ token: "gone", pid: child.pid, host: os.hostname() }));
  assert.equal(withLock(dir, "demo", () => "ran"), "ran");
  assert.equal(existsSync(file), false);

  writeFileSync(file, JSON.stringify({ token: "alive", pid: process.pid, host: os.hostname() }));
  assert.throws(() => withLock(dir, "demo", () => "ran", { waitMs: 50 }), { code: "STORE_BUSY" });

  // A reused process id must not block saving for good.
  const old = new Date(Date.now() - 120_000);
  utimesSync(file, old, old);
  assert.equal(withLock(dir, "demo", () => "ran", { waitMs: 50 }), "ran");
});

test("the lock is released after an error and can be nested", (t) => {
  const dir = tempDir(t);
  assert.throws(() => withLock(dir, "demo", () => { throw new Error("boom"); }), /boom/);
  assert.equal(withLock(dir, "demo", () => withLock(dir, "demo", () => 1)), 1);
  assert.equal(existsSync(path.join(dir, ".locks", "demo.lock")), false);
});

test("a damaged memory.json is never replaced, and the persona stays usable", (t) => {
  const store = new LocalPersonaStore(tempDir(t));
  store.ensureStarterPersonas();
  store.saveNote("work", { text: "Keep me", key: "keep" });
  const file = store.memoryPath("work");
  const damaged = readFileSync(file, "utf8").slice(0, -6);
  writeFileSync(file, damaged);

  const unreadable = { code: "MEMORY_UNREADABLE" };
  assert.throws(() => store.saveNote("work", { text: "New" }), unreadable);
  assert.throws(() => store.forgetNote("work", { key: "keep" }), unreadable);
  assert.throws(() => importMemoryJson(store, "work", { notes: [{ text: "Imported" }] }), unreadable);
  assert.equal(readFileSync(file, "utf8"), damaged);

  const work = store.listPersonas().find((p) => p.slug === "work");
  assert.match(work.stats.notesError, /can't be read/);
  assert.match(createPersonaMcpServer(store, "work")._instructions, /can't be read/);
});
