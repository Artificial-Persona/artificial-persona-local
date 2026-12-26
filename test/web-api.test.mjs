import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLocalHttpServer } from "../src/http.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

test("Local Web UI serves HTML/JS/CSS with HttpOnly cookie and enforces CSRF header on mutations", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-ui-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();

  const server = createLocalHttpServer(store, { host: "127.0.0.1", port: 0, requireAuth: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Load Web UI HTML and extract SameSite=Strict HttpOnly session cookie
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type"), /text\/html/);
    assert.match(htmlRes.headers.get("content-security-policy"), /default-src 'self'/);
    const setCookie = htmlRes.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("ap_local_ui=") && setCookie.includes("HttpOnly"));
    const cookie = setCookie.split(";")[0];

    // Static assets load cleanly
    const jsRes = await fetch(`${base}/app.js`);
    const cssRes = await fetch(`${base}/styles.css`);
    assert.equal(jsRes.status, 200);
    assert.equal(cssRes.status, 200);

    // Cookie-authenticated GET works
    const listRes = await fetch(`${base}/api/personas`, { headers: { Cookie: cookie } });
    assert.equal(listRes.status, 200);

    // Cookie-authenticated POST WITHOUT X-AP-Local header is rejected (CSRF guard)
    const csrfBlocked = await fetch(`${base}/api/personas`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "blocked", displayName: "Blocked" }),
    });
    assert.equal(csrfBlocked.status, 401);

    // Cookie-authenticated CRUD WITH X-AP-Local: 1 succeeds
    const headers = { Cookie: cookie, "Content-Type": "application/json", "X-AP-Local": "1" };

    const createRes = await fetch(`${base}/api/personas`, {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "demo", displayName: "Demo", tagline: "Test persona" }),
    });
    assert.equal(createRes.status, 201);

    // Edit instructions
    const putInstr = await fetch(`${base}/api/personas/demo/instructions`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ markdown: "# Demo\nBe helpful." }),
    });
    assert.equal(putInstr.status, 200);

    // Save, search, and delete a note
    const postNote = await fetch(`${base}/api/personas/demo/notes`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Uses Vite 6 for frontend builds", kind: "fact", topic: "web", pinned: true }),
    });
    assert.equal(postNote.status, 201);
    const { note } = await postNote.json();

    const searchNotes = await fetch(`${base}/api/personas/demo/notes?q=Vite`, { headers: { Cookie: cookie } });
    assert.equal((await searchNotes.json()).notes.length, 1);

    // Save skill & file
    const putSkill = await fetch(`${base}/api/personas/demo/skills`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        name: "lint",
        markdown: "---\nname: lint\ndescription: Run linter checks\n---\n\nRun lint.",
      }),
    });
    assert.equal(putSkill.status, 200);

    const putFile = await fetch(`${base}/api/personas/demo/files`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ path: "/readme.txt", content: "hello local" }),
    });
    assert.equal(putFile.status, 200);

    // Rotate token and verify connect endpoint reflects new token
    const beforeConnect = await (await fetch(`${base}/api/personas/demo/connect`, { headers: { Cookie: cookie } })).json();
    const rotated = await (await fetch(`${base}/api/personas/demo/token/rotate`, { method: "POST", headers })).json();
    assert.notEqual(rotated.token, beforeConnect.token);

    // Download ZIP and memory JSON
    const zipRes = await fetch(`${base}/api/personas/demo/export.zip`, { headers: { Cookie: cookie } });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");

    const memRes = await fetch(`${base}/api/personas/demo/memory.json`, { headers: { Cookie: cookie } });
    assert.equal(memRes.status, 200);
    const memJson = await memRes.json();
    assert.equal(memJson.format, "artificial-persona.memory.v1");
    assert.equal(memJson.notes.length, 1);

    // Delete note and persona
    const delNote = await fetch(`${base}/api/personas/demo/notes/${encodeURIComponent(note.id)}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delNote.status, 200);

    const delPersona = await fetch(`${base}/api/personas/demo`, { method: "DELETE", headers });
    assert.equal(delPersona.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI commands create, list, token, export, and import personas end-to-end", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-cli-"));
  const outZip = path.join(dir, "work-export.zip");
  try {
    const run = (args) =>
      execFileSync(process.execPath, [CLI_PATH, ...args, "--data-dir", dir], { encoding: "utf8" });

    const createOut = run(["personas", "create", "client-a", "--name", "Client A"]);
    assert.match(createOut, /Created persona "client-a"/);

    const listOut = run(["personas", "list"]);
    assert.match(listOut, /client-a/);
    assert.match(listOut, /work/);

    const tok1 = run(["token", "client-a"]).trim();
    assert.match(tok1, /^apl_p_/);
    const tok2 = run(["token", "client-a", "--rotate"]).trim();
    assert.match(tok2, /^apl_p_/);
    assert.notEqual(tok1, tok2);

    run(["export", "work", "-o", outZip]);
    assert.equal(existsSync(outZip), true);
    assert.ok(readFileSync(outZip).length > 100);

    const importOut = run(["import", "restored", outZip]);
    assert.match(importOut, /Imported archive into "restored"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
