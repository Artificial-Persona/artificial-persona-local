import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { unzipSync } from "fflate";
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

test("rejected archives leave no persona behind and never touch an existing target", async () => {
  const { strToU8, zipSync } = await import("fflate");
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-port-atomic-"));
  try {
    const store = new LocalPersonaStore(dir);
    store.ensureStarterPersonas();
    store.writeInstructions("work", "# Work\nOriginal instructions.");

    const payload = {
      "personas/work/files/AGENTS.md": strToU8("# Work\nImported instructions."),
      "personas/work/files/notes.md": strToU8("hello"),
    };

    // Oversized entry count: rejected before the target persona is created.
    const many = { ...payload };
    for (let i = 0; i < 501; i++) many[`personas/work/files/f${i}.md`] = strToU8("x");
    assert.throws(() => importPersonaZip(store, "oversized", zipSync(many)), /maximum of 500 entries/);
    assert.equal(store.exists("oversized"), false);

    // Bad manifest format: rejected, existing target untouched.
    const badManifest = zipSync({
      ...payload,
      "manifest.json": strToU8(JSON.stringify({ format: "something-else/v9", part: 1, totalParts: 1 })),
    });
    assert.throws(() => importPersonaZip(store, "work", badManifest), /Unsupported archive format/);
    assert.match(store.readInstructions("work"), /Original instructions/);

    // Multi-part archive: rejected rather than imported as far as it gets.
    const multiPart = zipSync({
      ...payload,
      "manifest.json": strToU8(
        JSON.stringify({ format: "artificial-persona-export/v1", part: 1, totalParts: 3 })
      ),
    });
    assert.throws(() => importPersonaZip(store, "partial", multiPart), /multi-part/);
    assert.equal(store.exists("partial"), false);

    // A valid manifest still imports exactly as before.
    const good = zipSync({
      ...payload,
      "manifest.json": strToU8(
        JSON.stringify({ format: "artificial-persona-export/v1", part: 1, totalParts: 1 })
      ),
    });
    const res = importPersonaZip(store, "restored", good);
    assert.equal(res.instructionsImported, true);
    assert.equal(res.filesImported, 1);
    assert.match(store.readInstructions("restored"), /Imported instructions/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
