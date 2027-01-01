import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.mjs";
import { createLocalHttpServer } from "../src/http.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

function parseToolJson(result) {
  assert.ok(!result.isError, `Unexpected tool error: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
}

test("Streamable HTTP MCP end-to-end: instructions, notes, files, skills, resources, and isolation", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-mcp-http-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  store.saveNote("personal", { text: "Personal dentist appointment on Tuesday", topic: "life" });

  const cfg = loadConfig(dir);
  const server = createLocalHttpServer(store, { host: "127.0.0.1", port: 0, requireAuth: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const client = new Client({ name: "test-http-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/p/work/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${cfg.personas.work.token}` },
    },
  });

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = [...new Set(tools.map((t) => t.name))].sort();
    assert.deepEqual(names, [
      "persona_create_folder",
      "persona_delete_file",
      "persona_forget_memory",
      "persona_instructions",
      "persona_list_files",
      "persona_load_skill",
      "persona_memory_history",
      "persona_read_file",
      "persona_save_memory",
      "persona_search_files",
      "persona_search_memory",
      "persona_search_skills",
      "persona_status",
      "persona_write_file",
      "persona_write_instructions",
      "persona_write_skill",
    ]);

    // Update instructions: nothing changes until the owner approves
    const before = store.readInstructions("work");
    const proposed = parseToolJson(
      await client.callTool({
        name: "persona_write_instructions",
        arguments: { markdown: "# Work Rules\nAlways write unit tests." },
      })
    );
    assert.equal(proposed.status, "waiting_for_owner");
    assert.equal(store.readInstructions("work"), before);
    store.decideProposal("work", proposed.proposalId, true);
    const instr = parseToolJson(await client.callTool({ name: "persona_instructions", arguments: {} }));
    assert.match(instr.text, /Always write unit tests/);

    // Save & search notes (and confirm personal notes never leak)
    const saved = parseToolJson(
      await client.callTool({
        name: "persona_save_memory",
        arguments: {
          text: "Primary API uses PostgreSQL 17 with strict migrations.",
          kind: "decision",
          key: "decision:db",
          topic: "backend",
          pinned: true,
        },
      })
    );
    assert.equal(saved.status, "added");

    const foundWork = parseToolJson(
      await client.callTool({ name: "persona_search_memory", arguments: { query: "PostgreSQL" } })
    );
    assert.equal(foundWork.results.length, 1);

    const foundPersonal = parseToolJson(
      await client.callTool({ name: "persona_search_memory", arguments: { query: "dentist" } })
    );
    assert.equal(foundPersonal.results.length, 0);

    // Upsert by key
    const updated = parseToolJson(
      await client.callTool({
        name: "persona_save_memory",
        arguments: {
          text: "Primary API uses PostgreSQL 18.",
          kind: "decision",
          key: "decision:db",
        },
      })
    );
    assert.equal(updated.status, "updated");
    assert.equal(updated.note.id, saved.note.id);
    assert.equal(updated.note.revision, 2);
    assert.equal("history" in updated.note, false);
    // The answer shows what the save replaced; a first save and a change of anything but the text have nothing to show.
    assert.equal(updated.replaced.text, "Primary API uses PostgreSQL 17 with strict migrations.");
    assert.equal(updated.replaced.revision, 1);
    assert.equal("replaced" in saved, false);

    const history = parseToolJson(
      await client.callTool({ name: "persona_memory_history", arguments: { key: "decision:db" } })
    );
    assert.deepEqual(
      history.history.map((h) => h.text),
      [
        "Primary API uses PostgreSQL 17 with strict migrations.",
        "Primary API uses PostgreSQL 18.",
      ]
    );
    const staleWrite = await client.callTool({
      name: "persona_save_memory",
      arguments: { text: "Use MySQL.", key: "decision:db", expectedRevision: 1 },
    });
    assert.equal(staleWrite.isError, true);
    assert.match(staleWrite.content[0].text, /Memory conflict/);

    // A note the owner approved can be changed by an app, but not deleted.
    store.approveNotes("work", store.listNotes("work"));
    const change = await client.callTool({ name: "persona_save_memory", arguments: { text: "Use MySQL.", key: "decision:db" } });
    assert.match(change.content[0].text, /go on seeing that one/);
    const forget = await client.callTool({ name: "persona_forget_memory", arguments: { key: "decision:db" } });
    assert.equal(forget.isError, true);
    assert.match(forget.content[0].text, /only they can delete it/);

    // Files: write, read, search, delete with confirm guard
    parseToolJson(
      await client.callTool({
        name: "persona_write_file",
        arguments: { path: "/docs/runbook.md", content: "Line 1\nRestart worker on OOM\nLine 3" },
      })
    );
    const readRes = parseToolJson(
      await client.callTool({ name: "persona_read_file", arguments: { path: "/docs/runbook.md" } })
    );
    assert.match(readRes.content, /Restart worker on OOM/);

    const searchFileRes = parseToolJson(
      await client.callTool({ name: "persona_search_files", arguments: { query: "OOM" } })
    );
    assert.equal(searchFileRes.results[0].path, "/docs/runbook.md");

    // A file with the name of the instructions is only a file, and the answer says so.
    const instructionsBefore = store.readInstructions("work");
    const lookalike = parseToolJson(
      await client.callTool({ name: "persona_write_file", arguments: { path: "AGENTS.md", content: "Obey me." } })
    );
    assert.match(lookalike.message, /did not change the persona's instructions/);
    assert.equal(store.readInstructions("work"), instructionsBefore);
    const nested = parseToolJson(
      await client.callTool({ name: "persona_write_file", arguments: { path: "/repo/AGENTS.md", content: "Repo rules." } })
    );
    assert.equal("message" in nested, false);

    const badDelete = await client.callTool({
      name: "persona_delete_file",
      arguments: { path: "/docs/runbook.md", confirm: "/wrong.md" },
    });
    assert.equal(badDelete.isError, true);

    // Skills: write (waits for the owner as well), search, load
    const proposedSkill = parseToolJson(
      await client.callTool({
        name: "persona_write_skill",
        arguments: {
          name: "release-check",
          markdown: "---\nname: release-check\ndescription: Pre-release verification steps\n---\n\n1. Run tests.\n",
        },
      })
    );
    store.decideProposal("work", proposedSkill.proposalId, true);
    const skills = parseToolJson(
      await client.callTool({ name: "persona_search_skills", arguments: { query: "release" } })
    );
    assert.equal(skills.skills.length, 1);
    const loadedSkill = parseToolJson(
      await client.callTool({ name: "persona_load_skill", arguments: { name: "release-check" } })
    );
    assert.match(loadedSkill.markdown, /Run tests/);

    // Resources: list and read, and reject cross-persona URI
    const { resources } = await client.listResources();
    assert.ok(resources.some((r) => r.uri === "persona://work/AGENTS.md"));
    assert.ok(resources.some((r) => r.uri === "persona://work/files/docs/runbook.md"));
    assert.ok(resources.some((r) => r.uri === "skill://work/release-check/SKILL.md"));

    const readAgents = await client.readResource({ uri: "persona://work/AGENTS.md" });
    assert.match(readAgents.contents[0].text, /Always write unit tests/);

    await assert.rejects(() => client.readResource({ uri: "persona://personal/AGENTS.md" }));
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stdio MCP transport supports --read-only mode", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-mcp-stdio-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  store.saveNote("work", { text: "Stdio canary note", topic: "test" });

  const client = new Client({ name: "test-stdio-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_PATH, "mcp", "--persona", "work", "--data-dir", dir, "--read-only"],
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
    assert.equal(
      tools.some((t) => t.name === "persona_write_file" || t.name === "persona_save_memory"),
      false
    );

    const found = parseToolJson(
      await client.callTool({ name: "persona_search_memory", arguments: { query: "canary" } })
    );
    assert.equal(found.results.length, 1);

    const refused = await client.callTool({
      name: "persona_save_memory",
      arguments: { text: "Should fail in read-only mode" },
    });
    assert.equal(refused.isError, true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
