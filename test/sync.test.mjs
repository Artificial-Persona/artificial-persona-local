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

/** Answers as the Admin API does: skills as a list without their text, and files in pages. */
function fakeCloud({ instructions = "", skills = {}, notes = [], fail = null }) {
  return async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (fail && pathname.endsWith(fail)) return answer({ error: { code: "invalid_key", message: "This key doesn't work." } }, 401);
    assert.equal(init.method, "GET");
    if (pathname.endsWith("/instructions")) return answer({ persona: "p", path: "/AGENTS.md", exists: true, markdown: instructions });
    if (pathname.endsWith("/skills")) {
      return answer({
        skills: Object.keys(skills).map((fullPath) => ({ name: "SKILL.md", fullPath, skillName: "x", skillDescription: "d", companionFilesCount: 1 })),
      });
    }
    if (pathname.endsWith("/files/content")) {
      const lines = skills[searchParams.get("path")].split("\n");
      const startLine = Number(searchParams.get("offset"));
      const endLine = Math.min(startLine + 1, lines.length);
      return answer({
        content: lines.slice(startLine - 1, endLine).join("\n"),
        startLine,
        endLine,
        nextOffset: endLine < lines.length ? endLine + 1 : null,
        truncated: false,
      });
    }
    if (pathname.endsWith("/memories")) return answer({ persona: "p", count: notes.length, notes });
    return answer({ error: { message: "not found" } }, 404);
  };
}

function pullStore(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "ap-local-pull-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new LocalPersonaStore(dir);
}

const SKILL = "---\nname: triage\ndescription: Bug triage\n---\n\nCheck logs.\nThen ask.\nThen fix.";
const CLOUD = {
  instructions: "# Cloud Rules\nAlways cite sources.",
  skills: { "/skills/ops/triage/SKILL.md": SKILL },
  notes: [
    { id: "1", text: "EU residency enabled", topic: "compliance", kind: "decision", key: null, pinned: false, expiresAt: 4e12 },
    { id: "2", text: "password: hunter2hunter2", topic: "x", kind: null, key: null, pinned: false, expiresAt: null },
    { id: "3", text: "Ships on Tuesdays", topic: "x", kind: null, key: null, pinned: true, expiresAt: null },
  ],
};

test("ap-local pull fetches instructions, whole skills and notes, and names what it left out", async (t) => {
  const store = pullStore(t);
  const options = { server: "https://ap.test", token: "ap_cloud_test_token", workspace: "team_acme", fetcher: fakeCloud(CLOUD) };
  const pulled = await pullPersonaFromCloud(store, "cloud-work", options);
  assert.equal(pulled.instructionsPulled, true);
  assert.equal(pulled.skillsPulled, 1);
  assert.equal(pulled.notesPulled, 2);
  assert.deepEqual(pulled.skipped.map((s) => s.path), ["/skills/ops/triage", "note 2"]);
  assert.match(store.readInstructions("cloud-work"), /Always cite sources/);
  assert.equal(store.loadSkill("cloud-work", "ops/triage").markdown, `${SKILL}\n`);
  const note = store.listNotes("cloud-work").find((n) => n.topic === "compliance");
  assert.deepEqual([note.kind, note.expiresAt], ["decision", 4e12]);

  // A dry run says what would be replaced and leaves it alone.
  store.writeInstructions("cloud-work", "Mine.");
  const dry = await pullPersonaFromCloud(store, "cloud-work", { ...options, dryRun: true });
  assert.deepEqual(dry.replaces, ["AGENTS.md"]);
  assert.equal(store.readInstructions("cloud-work"), "Mine.");

  // A real one asks first, and the notes it brings are not shown to every app.
  store.deleteSkill("cloud-work", "ops/triage");
  store.forgetNote("cloud-work", { id: note.id });
  const asked = await pullPersonaFromCloud(store, "cloud-work", options);
  assert.deepEqual([asked.instructionsPulled, asked.skillsPulled, asked.waiting], [false, 0, ["AGENTS.md", "skill ops/triage"]]);
  assert.equal(store.readInstructions("cloud-work"), "Mine.");
  assert.deepEqual(store.listProposals("cloud-work").map((p) => p.from), ["pull", "pull"]);
  assert.deepEqual(store.listNotes("cloud-work").map((n) => [n.topic, n.approved]).sort(), [["compliance", false], ["x", true]]);
  assert.deepEqual((await pullPersonaFromCloud(store, "cloud-work", { ...options, trust: true })).waiting, []);
  assert.match(store.readInstructions("cloud-work"), /Always cite sources/);

  await pullPersonaFromCloud(store, "never-made", { ...options, dryRun: true });
  assert.equal(store.exists("never-made"), false);
});

test("a pull that fails anywhere says so and changes nothing", async (t) => {
  const store = pullStore(t);
  store.createPersona({ slug: "work", agentsMd: "Mine." });
  for (const fail of ["/instructions", "/skills", "/files/content", "/memories"]) {
    const options = { server: "https://ap.test", token: "wrong", fetcher: fakeCloud({ ...CLOUD, fail }) };
    await assert.rejects(pullPersonaFromCloud(store, "work", options), /This key doesn't work/);
    await assert.rejects(pullPersonaFromCloud(store, "new", options), /This key doesn't work/);
  }
  assert.equal(store.readInstructions("work"), "Mine.");
  assert.deepEqual(store.listNotes("work"), []);
  assert.equal(store.exists("new"), false);
  const page = async () => new Response("<html>", { status: 200 });
  await assert.rejects(pullPersonaFromCloud(store, "work", { token: "x", fetcher: page }), /not JSON/);
});

test("ap-local push finishes a plan of several calls, copies whole files, and reports the rest", async (t) => {
  const store = pullStore(t);
  store.createPersona({ slug: "dev" });
  const long = Array.from({ length: 25_000 }, (_, i) => i).join("\n");
  store.writeFile("dev", { path: "/a/b/c/d/e/long.txt", content: long });
  store.writeFile("dev", { path: "/photo.png", contentBase64: Buffer.from([0, 1, 2]).toString("base64") });
  store.writeFile("dev", { path: "/huge.txt", content: "x".repeat(250_001) });

  const answers = [
    [200, { complete: false, applied: 2, remaining: 2, nextPlanId: "p2", retryAfterSeconds: 60 }],
    [200, { complete: false, applied: 1, remaining: 1, nextPlanId: "p3" }],
    [409, { error: { code: "approval_required", message: "waits", details: { complete: false, applied: 0, remaining: 1, nextPlanId: "p3", approvals: [{ persona: "dev", status: "approval_required", approvalId: "ok1", reviewUrl: "https://ap.test/review" }] } } }],
  ];
  const applied = [];
  const waits = [];
  const options = {
    token: "x",
    approvalId: "ok0",
    includeMemory: false,
    wait: async (ms) => waits.push(ms),
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/plan")) {
        assert.equal(body.manifest.personas[0].files.length, 1);
        assert.equal(body.manifest.personas[0].files[0].content, long);
        return new Response(JSON.stringify({ planId: "p1", total: 4, blocked: [{ target: "dev/x", reason: "read-only" }] }));
      }
      applied.push(body);
      const [status, answer] = answers.shift();
      return new Response(JSON.stringify(answer), { status });
    },
  };
  const res = await pushPersonaToCloud(store, "dev", options);
  assert.deepEqual(applied.map((b) => b.planId), ["p1", "p2", "p3"]);
  assert.deepEqual(applied[0].approvalIds, { dev: "ok0" });
  assert.deepEqual(waits, [60_000]);
  assert.equal(res.applied, 3);
  assert.equal(res.approvals[0].approvalId, "ok1");
  assert.deepEqual(res.skipped.map((s) => s.path).sort(), ["/huge.txt", "/photo.png", "dev/x"]);
});
