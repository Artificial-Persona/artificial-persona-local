import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSignInCode, loadConfig, redeemSignInCode, saveConfig } from "../src/config.mjs";
import { createLocalHttpServer } from "../src/http.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

test("Local Web UI opens only with a link from ap-local, and then does everything", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-ui-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();

  const server = createLocalHttpServer(store, { host: "127.0.0.1", port: 0, requireAuth: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // The page itself is open to every program on this computer, so it gives nothing away.
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type"), /text\/html/);
    assert.match(htmlRes.headers.get("content-security-policy"), /default-src 'self'/);
    assert.equal(htmlRes.headers.get("set-cookie"), null);
    assert.doesNotMatch(await htmlRes.text(), /apl_/);

    // Static assets load cleanly
    const jsRes = await fetch(`${base}/app.js`);
    const searchRes = await fetch(`${base}/search.js`);
    assert.equal(searchRes.status, 200);
    assert.match(searchRes.headers.get("content-type"), /javascript/);
    const cssRes = await fetch(`${base}/styles.css`);
    assert.equal(jsRes.status, 200);
    assert.equal(cssRes.status, 200);

    // The link's code is traded for the dashboard key once.
    const signIn = (code) =>
      fetch(`${base}/api/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
    for (const wrong of ["", "guess", null, 1]) assert.equal((await signIn(wrong)).status, 401);
    const code = createSignInCode(dir);
    const signedIn = await signIn(code);
    assert.equal(signedIn.status, 200);
    const auth = { Authorization: `Bearer ${(await signedIn.json()).token}` };
    assert.equal((await signIn(code)).status, 401);

    const listRes = await fetch(`${base}/api/personas`, { headers: auth });
    assert.equal(listRes.status, 200);
    const headers = { ...auth, "Content-Type": "application/json" };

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

    const searchNotes = await fetch(`${base}/api/personas/demo/notes?q=Vite`, { headers: auth });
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
    const beforeConnect = await (await fetch(`${base}/api/personas/demo/connect`, { headers: auth })).json();
    const rotated = await (await fetch(`${base}/api/personas/demo/token/rotate`, { method: "POST", headers })).json();
    assert.notEqual(rotated.token, beforeConnect.token);

    // Download ZIP and memory JSON
    const zipRes = await fetch(`${base}/api/personas/demo/export.zip`, { headers: auth });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");

    const memRes = await fetch(`${base}/api/personas/demo/memory.json`, { headers: auth });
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

test("a sign-in code expires, and a dashboard key from an earlier version stops working", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-codes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  saveConfig(dir, { version: 1, uiToken: "apl_ui_old", personas: { work: { slug: "work", token: "apl_p_kept" } } });

  const cfg = loadConfig(dir);
  assert.notEqual(cfg.uiToken, "apl_ui_old");
  assert.equal(cfg.personas.work.token, "apl_p_kept");
  assert.equal(loadConfig(dir).uiToken, cfg.uiToken);

  const [late, fresh] = [createSignInCode(dir), createSignInCode(dir)];
  const saved = loadConfig(dir);
  assert.equal(JSON.stringify(saved).includes(late), false);
  saved.signInCodes[0].expiresAt = Date.now() - 1;
  saveConfig(dir, saved);
  assert.equal(redeemSignInCode(dir, late), null);
  assert.equal(redeemSignInCode(dir, fresh), cfg.uiToken);
});

test("a request that can't be read gets a 4xx answer that says why", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-4xx-"));
  const store = new LocalPersonaStore(dir);
  store.ensureStarterPersonas();
  const server = createLocalHttpServer(store, { port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { uiToken, personas } = loadConfig(dir);
  const send = async (url, token, body, method = "POST") => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body,
    });
    return [res.status, await res.text()];
  };

  const tooLarge = "x".repeat(11 * 1024 * 1024);
  for (const [url, token] of [["/api/personas", uiToken], ["/p/work/mcp", personas.work.token]]) {
    const [status, text] = await send(url, token, tooLarge);
    assert.equal(status, 413);
    assert.match(text, /larger than 10 MiB/);
    assert.equal((await send(url, token, "{not json"))[0], 400);
    assert.equal((await send(url, token, "null"))[0], 400);
  }
  assert.equal((await send("/api/personas/work/instructions", uiToken, '{"markdown":1}', "PUT"))[0], 400);
  assert.equal((await send("/api/personas/%E0", uiToken, "{}", "PATCH"))[0], 400);
  assert.equal((await send("/p/%E0/mcp", "x", "{}"))[0], 400);

  // The largest file a persona takes fits through MCP as base64.
  const args = { path: "/big.bin", contentBase64: Buffer.alloc(5 * 1024 * 1024, 1).toString("base64") };
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "persona_write_file", arguments: args } };
  assert.equal((await send("/p/work/mcp", personas.work.token, JSON.stringify(call)))[0], 200);
  assert.equal(store.readFileBytes("work", "/big.bin").length, 5 * 1024 * 1024);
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
