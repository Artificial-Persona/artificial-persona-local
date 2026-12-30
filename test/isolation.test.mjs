import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createLocalHttpServer } from "../src/http.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "ap-local-iso-"));
}

test("per-persona tokens enforce HTTP 401/403 isolation and block cross-origin / DNS rebinding", async () => {
  const dir = makeTempDir();
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  const cfg = loadConfig(dir);
  const workToken = cfg.personas.work.token;
  const personalToken = cfg.personas.personal.token;

  const server = createLocalHttpServer(store, { host: "127.0.0.1", port: 0, requireAuth: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Missing auth -> 401
    const noAuth = await fetch(`${base}/p/work/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(noAuth.status, 401);

    // Wrong persona token -> 403
    const crossToken = await fetch(`${base}/p/work/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${personalToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(crossToken.status, 403);

    // Without a valid token, nobody learns which personas exist.
    const answers = (slug, headers) =>
      fetch(`${base}/p/${slug}/mcp`, { method: "POST", headers }).then(async (r) => [r.status, await r.text()]);
    for (const headers of [{}, { Authorization: `Bearer ${personalToken}` }]) {
      assert.deepEqual(await answers("nope", headers), await answers("work", headers));
    }

    // Cross-origin request -> 403
    const crossOrigin = await fetch(`${base}/p/work/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Authorization: `Bearer ${workToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(crossOrigin.status, 403);

    // UI API without token -> 401
    const unauthApi = await fetch(`${base}/api/personas`);
    assert.equal(unauthApi.status, 401);

    // UI API with cross-site header -> 403
    const crossSiteApi = await fetch(`${base}/api/personas`, {
      headers: {
        Authorization: `Bearer ${cfg.uiToken}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(crossSiteApi.status, 403);

    // UI API with valid uiToken -> 200
    const okApi = await fetch(`${base}/api/personas`, {
      headers: { Authorization: `Bearer ${cfg.uiToken}` },
    });
    assert.equal(okApi.status, 200);
    const body = await okApi.json();
    assert.deepEqual(
      body.personas.map((p) => p.slug).sort(),
      ["personal", "work"]
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filesystem confinement blocks path traversal, symlinks, and obvious secrets", () => {
  const dir = makeTempDir();
  const outside = makeTempDir();
  const secretFile = path.join(outside, "secret.txt");
  writeFileSync(secretFile, "outside-secret");

  try {
    const store = new LocalPersonaStore(dir);
    store.ensureStarterPersonas();

    // Path traversal blocked
    assert.throws(() => store.writeFile("work", { path: "/../personal/AGENTS.md", content: "x" }), /Invalid path/);
    assert.throws(() => store.readFile("work", { path: "/../../config.json" }), /Invalid path/);
    assert.throws(() => store.writeFile("work", { path: "/bad\0name.txt", content: "x" }), /Invalid path/);

    // Symlink escaping persona files directory blocked
    const linkPath = path.join(store.filesDir("work"), "escape.txt");
    symlinkSync(secretFile, linkPath);
    assert.throws(() => store.readFile("work", { path: "/escape.txt" }), /symbolic link/i);
    assert.throws(() => store.writeFile("work", { path: "/escape.txt", content: "overwrite" }), /symbolic link/i);

    // Listing skips symlinks
    const listed = store.listFiles("work");
    assert.equal(listed.entries.some((e) => e.path === "/escape.txt"), false);

    // Obvious secret refused in notes
    assert.throws(
      () => store.saveNote("work", { text: "Our API key is sk-live-1234567890abcdef" }),
      /secret/i
    );
    const syntheticPem = `${"-----BEGIN"} ${"PRIVATE KEY-----"}\nabc`;
    assert.throws(
      () => store.saveNote("work", { text: syntheticPem }),
      /secret/i
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("other accounts on the computer can't read the data folder", { skip: process.platform === "win32" }, (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mode = (...parts) => (statSync(path.join(dir, ...parts)).mode & 0o777).toString(8);

  const store = new LocalPersonaStore(path.join(dir, "new"));
  store.ensureStarterPersonas();
  store.writeFile("work", { path: "/docs/a.md", content: "a" });
  for (const folder of ["", "personas", "personas/work", "personas/work/files", "personas/work/files/docs"]) {
    assert.equal(mode("new", folder), "700", folder);
  }
  for (const file of ["config.json", "personas/work/AGENTS.md", "personas/work/memory.json", "personas/work/files/docs/a.md"]) {
    assert.equal(mode("new", file), "600", file);
  }

  // A folder from an earlier version is closed. The chosen folder around it keeps its permissions.
  mkdirSync(path.join(dir, "old", "personas"), { recursive: true });
  chmodSync(path.join(dir, "old"), 0o755);
  chmodSync(path.join(dir, "old", "personas"), 0o755);
  new LocalPersonaStore(path.join(dir, "old"));
  assert.deepEqual([mode("old"), mode("old", "personas")], ["755", "700"]);
});
