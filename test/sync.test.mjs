import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalPersonaStore } from "../src/store.mjs";
import { pullPersonaFromCloud, pushPersonaToCloud } from "../src/sync.mjs";

test("ap-local push (dry-run and apply) syncs instructions, skills, files, and notes to Cloud API", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ap-local-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new LocalPersonaStore(dir);
  store.createPersona({ slug: "dev", displayName: "Dev" });
  store.writeInstructions("dev", "# Dev Rules\nUse strict TypeScript.");
  store.writeSkill("dev", {
    name: "code-review",
    markdown: "---\nname: code-review\ndescription: Review TypeScript code\n---\nCheck tests.",
  });
  store.writeFile("dev", { path: "notes/spec.md", content: "API v1 spec" });
  store.saveNote("dev", { text: "Deploy on Tuesdays", topic: "release", key: "release-day" });

  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, body });
    if (url.endsWith("/api/v1/plan")) {
      return new Response(JSON.stringify({ planId: "plan_abc", total: 3 }), { status: 200 });
    }
    if (url.endsWith("/api/v1/apply")) {
      return new Response(JSON.stringify({ ok: true, applied: 3 }), { status: 200 });
    }
    if (url.endsWith("/memories")) {
      return new Response(JSON.stringify({ id: "mem_1" }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  };

  const dry = await pushPersonaToCloud(store, "dev", {
    server: "https://ap.test",
    token: "ap_cloud_test_token",
    dryRun: true,
    fetcher: fakeFetch,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.planId, "plan_abc");
  assert.equal(calls.length, 1);

  const live = await pushPersonaToCloud(store, "dev", {
    server: "https://ap.test",
    token: "ap_cloud_test_token",
    fetcher: fakeFetch,
  });
  assert.equal(live.dryRun, false);
  assert.equal(live.skillsCount, 1);
  assert.equal(live.filesCount, 1);
  assert.equal(live.notesPushed, 1);
  assert.ok(calls.some((c) => c.url.endsWith("/api/v1/apply") && c.body.planId === "plan_abc"));
  assert.ok(calls.some((c) => c.url.endsWith("/memories") && c.body.text === "Deploy on Tuesdays"));
});

test("ap-local pull fetches instructions, skills, and memories into local persona folder", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ap-local-pull-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new LocalPersonaStore(dir);
  const fakeFetch = async (url) => {
    if (url.endsWith("/instructions")) {
      return new Response(JSON.stringify({ content: "# Cloud Rules\nAlways cite sources." }), { status: 200 });
    }
    if (url.endsWith("/skills")) {
      return new Response(JSON.stringify({ skills: [{ name: "triage", markdown: "# Triage\nCheck logs." }] }), { status: 200 });
    }
    if (url.endsWith("/memories")) {
      return new Response(JSON.stringify({ memories: [{ text: "EU residency enabled", topic: "compliance" }] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const pulled = await pullPersonaFromCloud(store, "cloud-work", {
    server: "https://ap.test",
    token: "ap_cloud_test_token",
    workspace: "team_acme",
    fetcher: fakeFetch,
  });
  assert.equal(pulled.instructionsPulled, true);
  assert.equal(pulled.skillsPulled, 1);
  assert.equal(pulled.notesPulled, 1);
  assert.match(store.readInstructions("cloud-work"), /Always cite sources/);
  assert.equal(store.listSkills("cloud-work").length, 1);
  assert.equal(store.listNotes("cloud-work").length, 1);
});
