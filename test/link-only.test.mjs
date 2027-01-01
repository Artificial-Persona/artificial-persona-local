import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { linkProject } from "../src/link.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "ap-link-only-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

test("linkProject writes all three clients when only is omitted", () => {
  const dir = makeTempDir();
  const res = linkProject(dir, "demo");
  assert.deepEqual(res.changed, [".mcp.json", path.join(".cursor", "mcp.json"), path.join(".vscode", "mcp.json")]);
  assert.equal(existsSync(path.join(dir, ".mcp.json")), true);
  assert.equal(existsSync(path.join(dir, ".cursor", "mcp.json")), true);
  assert.equal(existsSync(path.join(dir, ".vscode", "mcp.json")), true);
});

test("linkProject with single client writes only that config", () => {
  const dir = makeTempDir();
  const res = linkProject(dir, "demo", { only: ["claude"] });
  assert.deepEqual(res.changed, [".mcp.json"]);
  assert.equal(existsSync(path.join(dir, ".mcp.json")), true);
  assert.equal(existsSync(path.join(dir, ".cursor")), false);
  assert.equal(existsSync(path.join(dir, ".vscode")), false);
  const parsed = JSON.parse(readFileSync(path.join(dir, ".mcp.json"), "utf8"));
  assert.deepEqual(parsed.mcpServers["artificial-persona-local"].args, ["mcp", "--persona", "demo"]);
});

test("linkProject with multiple clients and dryRun previews only selected configs", () => {
  const dir = makeTempDir();
  const res = linkProject(dir, "demo", { only: "claude, cursor", dryRun: true });
  assert.deepEqual(res.changed, [".mcp.json", path.join(".cursor", "mcp.json")]);
  assert.equal(existsSync(path.join(dir, ".mcp.json")), false);
  assert.equal(existsSync(path.join(dir, ".cursor")), false);
  assert.equal(existsSync(path.join(dir, ".vscode")), false);
});

test("linkProject rejects invalid or empty client selections without writing files", () => {
  const dir = makeTempDir();
  assert.throws(() => linkProject(dir, "demo", { only: ["claude", "windsurf"] }), /Unknown client "windsurf"/);
  assert.throws(() => linkProject(dir, "demo", { only: " , " }), /No clients selected/);
  assert.equal(existsSync(path.join(dir, ".mcp.json")), false);
});
