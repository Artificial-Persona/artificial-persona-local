import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { loadConfig } from "../src/config.mjs";
import { linkProject, unlinkProject } from "../src/link.mjs";
import {
  exportMemoryJson,
  exportPersonaZip,
  importMemoryJson,
  importPersonaZip,
} from "../src/portable.mjs";
import { LocalPersonaStore, MEMORY_FORMAT } from "../src/store.mjs";

test("portable ZIP and memory.json export/import round-trip without leaking tokens", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-port-"));
  try {
    const store = new LocalPersonaStore(dir);
    store.ensureStarterPersonas();
    store.writeInstructions("work", "# Work\nKeep commits small.");
    store.writeSkill("work", {
      name: "triage",
      markdown: "---\nname: triage\ndescription: Bug triage checklist\n---\n\nCheck logs first.\n",
    });
    store.writeFile("work", { path: "/specs/api.md", content: "# API Spec\nGET /health" });
    store.saveNote("work", {
      text: "Deploy window is Tuesday 10:00 UTC.",
      kind: "convention",
      key: "convention:deploy",
      topic: "ops",
      pinned: true,
    });

    const cfg = loadConfig(dir);
    const workToken = cfg.personas.work.token;

    // Export memory JSON
    const mem = exportMemoryJson(store, "work");
    assert.equal(mem.format, MEMORY_FORMAT);
    assert.equal(mem.notes.length, 1);

    // Export portable ZIP
    const zipBytes = exportPersonaZip(store, "work");
    const entries = unzipSync(zipBytes);
    assert.ok(entries["manifest.json"]);
    assert.ok(entries["personas/work/files/AGENTS.md"]);
    assert.ok(entries["personas/work/files/skills/triage/SKILL.md"]);
    assert.ok(entries["personas/work/files/specs/api.md"]);
    assert.ok(entries["personas/work/memory.json"]);

    // Verify no tokens or secrets appear anywhere in archive
    for (const [name, bytes] of Object.entries(entries)) {
      const text = new TextDecoder("utf-8").decode(bytes);
      assert.equal(text.includes(workToken), false, `Token leaked into ${name}`);
      assert.equal(text.includes(cfg.uiToken), false, `UI token leaked into ${name}`);
    }

    // Import archive into a brand-new persona
    const imported = importPersonaZip(store, "migrated", zipBytes);
    assert.equal(imported.instructionsImported, true);
    assert.equal(imported.skillsImported, 1);
    assert.equal(imported.filesImported, 1);
    assert.equal(imported.memory.imported, 1);

    assert.match(store.readInstructions("migrated"), /Keep commits small/);
    assert.equal(store.listSkills("migrated")[0].name, "triage");
    assert.match(store.readFile("migrated", { path: "/specs/api.md" }).content, /GET \/health/);
    assert.equal(store.listNotes("migrated").length, 1);

    // Re-importing same memory JSON is idempotent: no duplicates, no
    // revision churn, and no conflict (identical text is not a conflict).
    const dupRes = importMemoryJson(store, "migrated", mem);
    assert.equal(dupRes.imported, 0);
    assert.equal(dupRes.updated, 0);
    assert.equal(dupRes.conflicts, 0);
    assert.equal(store.listNotes("migrated").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("linkProject and unlinkProject preserve sibling MCP servers and write zero tokens", () => {
  const proj = mkdtempSync(path.join(os.tmpdir(), "ap-local-link-"));
  try {
    writeFileSync(
      path.join(proj, ".mcp.json"),
      JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["ok"] } } }, null, 2)
    );

    const linked = linkProject(proj, "work");
    assert.equal(linked.mode, "stdio");
    assert.equal(linked.changed.length, 3);

    const mcpJson = JSON.parse(readFileSync(path.join(proj, ".mcp.json"), "utf8"));
    assert.deepEqual(mcpJson.mcpServers.existing, { command: "echo", args: ["ok"] });
    assert.deepEqual(mcpJson.mcpServers["artificial-persona-local"], {
      command: "ap-local",
      args: ["mcp", "--persona", "work"],
    });
    assert.equal(JSON.stringify(mcpJson).includes("apl_p_"), false);

    const unlinked = unlinkProject(proj);
    assert.equal(unlinked.removed.length, 3);

    const after = JSON.parse(readFileSync(path.join(proj, ".mcp.json"), "utf8"));
    assert.deepEqual(after.mcpServers, { existing: { command: "echo", args: ["ok"] } });
    // Files that only had our entry were removed cleanly
    assert.equal(existsSync(path.join(proj, ".cursor", "mcp.json")), false);
    assert.equal(existsSync(path.join(proj, ".vscode", "mcp.json")), false);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

const json = (value) => strToU8(JSON.stringify(value));
const notes = (...texts) => json({ notes: texts.map((text) => ({ text })) });
const manifest = (fields = {}) => json({ format: "artificial-persona-export/v1", part: 1, totalParts: 1, ...fields });
const ARCHIVE = {
  "manifest.json": manifest(),
  "personas/a/files/AGENTS.md": strToU8("From the archive."),
  "personas/a/files/x.md": strToU8("x"),
  "personas/a/memory.json": notes("One"),
};

function importStore(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  store.writeInstructions("work", "Mine.");
  return store;
}

test("every kind of export from artificialpersona.org can be imported", (t) => {
  const store = importStore(t);
  const team = zipSync({ ...ARCHIVE, "manifest.json": manifest({ format: "artificial-persona-team-export/v1" }) });
  assert.equal(importPersonaZip(store, "team", team).filesImported, 1);

  // Parts go into the same persona one after another. A full one has 500 files besides its manifest.
  const files = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`personas/a/files/f${i}.md`, strToU8("x")]));
  importPersonaZip(store, "parts", zipSync({ ...files, "manifest.json": manifest({ totalParts: 2 }) }));
  const last = { "personas/a/files/last.md": strToU8("y"), "manifest.json": manifest({ part: 2, totalParts: 2 }) };
  importPersonaZip(store, "parts", zipSync(last));
  assert.equal(store.readFile("parts", { path: "/last.md" }).content, "y");
  assert.equal(store.readFile("parts", { path: "/f499.md" }).content, "x");

  const { "manifest.json": _, ...handBuilt } = ARCHIVE;
  assert.equal(importPersonaZip(store, "hand-built", zipSync(handBuilt)).memory.imported, 1);
});

test("the notes of every persona in an archive are imported", (t) => {
  const store = importStore(t);
  const res = importPersonaZip(store, "all", zipSync({ ...ARCHIVE, "personas/b/memory.json": notes("Two", "Three") }));
  assert.equal(res.memory.imported, 3);
  assert.deepEqual(store.listNotes("all").map((n) => n.text).sort(), ["One", "Three", "Two"]);
});

test("an archive that is refused creates no persona and changes nothing in an existing one", (t) => {
  const store = importStore(t);
  store.writeFile("work", { path: "/docs/a.md", content: "a" });
  store.writeFile("work", { path: "/plain", content: "p" });
  const tooMany = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`personas/a/files/f${i}.md`, strToU8("x")]));
  const refused = [
    [zipSync({ ...ARCHIVE, ...tooMany }), /maximum of 500 files/],
    [zipSync({ ...ARCHIVE, "manifest.json": manifest({ format: "other/v9" }) }), /Unsupported archive format/],
    [zipSync({ ...ARCHIVE, "manifest.json": manifest({ part: 3, totalParts: 2 }) }), /invalid part numbers/],
    [zipSync({ ...ARCHIVE, "manifest.json": strToU8("{") }), /not valid JSON/],
    [zipSync({ ...ARCHIVE, "personas/a/files/big.bin": new Uint8Array(5 * 1024 * 1024 + 1) }), /big\.bin.*maximum size/],
    [zipSync({ ...ARCHIVE, "personas/a/files/x.md/y.md": strToU8("y") }), /both as a file and as a folder/],
    [zipSync(ARCHIVE).slice(0, 100), /./],
  ];
  for (const [zip, message] of refused) {
    assert.throws(() => importPersonaZip(store, "new", zip), message);
    assert.equal(store.exists("new"), false);
    assert.throws(() => importPersonaZip(store, "work", zip), message);
  }
  const clashes = [
    [{ "personas/a/files/docs": strToU8("d") }, /Cannot overwrite folder "\/docs"/],
    [{ "personas/a/files/plain/b.md": strToU8("b") }, /"\/plain" is a file, not a folder/],
  ];
  for (const [files, message] of clashes) {
    assert.throws(() => importPersonaZip(store, "work", zipSync({ ...ARCHIVE, ...files })), message);
  }
  assert.deepEqual(store.listNotes("work"), []);

  writeFileSync(store.memoryPath("work"), "{");
  assert.throws(() => importPersonaZip(store, "work", zipSync(ARCHIVE)), { code: "MEMORY_UNREADABLE" });
  assert.equal(store.readInstructions("work"), "Mine.");
  assert.throws(() => store.readFile("work", { path: "/x.md" }), /not found/);
});

test("an archive that unpacks to more than the limit is refused before it is unpacked", (t) => {
  const store = importStore(t);
  const zip = zipSync({ "personas/a/files/zeros.bin": new Uint8Array(60 * 1024 * 1024) });
  const before = process.memoryUsage().arrayBuffers;
  assert.throws(() => importPersonaZip(store, "new", zip), /maximum uncompressed size/);
  assert.ok(process.memoryUsage().arrayBuffers - before < 10 * 1024 * 1024);

  // One that claims to be small gets no more room than it claims.
  const lying = Buffer.from(zipSync({ "personas/a/files/zeros.bin": new Uint8Array(1024 * 1024) }));
  const directory = lying.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  lying.writeUInt32LE(10, directory + 24);
  try {
    importPersonaZip(store, "lying", lying);
    assert.ok(store.readFileBytes("lying", "/zeros.bin").length <= 10);
  } catch {
    assert.equal(store.exists("lying"), false);
  }
});

test("export and import name what they leave out", (t) => {
  const store = importStore(t);
  store.writeSkill("work", { name: "triage", markdown: "---\nname: triage\ndescription: d\n---\nx" });
  writeFileSync(path.join(store.skillsDir("work"), "triage", "run.sh"), "echo");
  writeFileSync(path.join(store.filesDir("work"), "big.bin"), new Uint8Array(5 * 1024 * 1024 + 1));
  const left = [];
  const zip = exportPersonaZip(store, "work", left);
  assert.deepEqual(left.map((s) => path.basename(s.path)), ["big.bin"]);

  const res = importPersonaZip(store, "copy", zipSync({ ...unzipSync(zip), "personas/work/files/skills/bad/SKILL.md": strToU8("no frontmatter") }));
  assert.deepEqual(res.skipped.map((s) => s.path).sort(), ["/skills/bad/SKILL.md", "/skills/triage/run.sh"]);
  assert.equal(res.skillsImported, 1);
});

test("an import into a persona that exists asks before it changes AGENTS.md and skills", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-ask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LocalPersonaStore(dir);
  const skill = "---\nname: triage\ndescription: Triage\n---\n\nCheck logs.";
  store.createPersona({ slug: "from", agentsMd: "Theirs." });
  store.writeSkill("from", { name: "triage", markdown: skill });
  store.writeFile("from", { path: "/plan.md", content: "theirs" });
  store.saveNote("from", { text: "Ship on Tuesdays", source: "dashboard", approved: true });
  const zip = exportPersonaZip(store, "from");

  const created = importPersonaZip(store, "copy", zip);
  assert.deepEqual([created.instructionsImported, created.skillsImported, created.waiting], [true, 1, []]);
  assert.equal(store.listNotes("copy")[0].approved, true);

  store.createPersona({ slug: "mine", agentsMd: "Mine." });
  store.writeFile("mine", { path: "/plan.md", content: "mine" });
  const asked = importPersonaZip(store, "mine", zip);
  assert.deepEqual([asked.instructionsImported, asked.skillsImported, asked.waiting], [false, 0, ["AGENTS.md", "skill triage"]]);
  assert.equal(store.readInstructions("mine").trim(), "Mine.");
  assert.deepEqual(store.listSkills("mine"), []);
  assert.equal(store.listNotes("mine")[0].approved, false);
  assert.equal(store.listTrash("mine")[0].path, "/plan.md");
  for (const p of store.listProposals("mine")) store.decideProposal("mine", p.id, true);
  assert.equal(store.loadSkill("mine", "triage").markdown, skill);

  store.writeInstructions("mine", "Mine again.");
  assert.deepEqual(importPersonaZip(store, "mine", zip, { trust: true }).waiting, []);
  assert.equal(store.readInstructions("mine").trim(), "Theirs.");
});
