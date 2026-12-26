import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { atomicWriteFile, isValidSlug } from "./fs-safe.mjs";

const ENTRY_KEY = "artificial-persona-local";

function assertNotSymlink(filePath) {
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`Refusing to modify symbolic link: ${filePath}`);
  }
}

function readJsonOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  assertNotSymlink(filePath);
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}`);
  }
  return parsed;
}

function buildEntry(slug, { mode = "stdio", url, dataDir }) {
  if (mode === "http") {
    const endpoint = `${url.replace(/\/+$/, "")}/p/${slug}/mcp`;
    const envVar = `AP_LOCAL_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`;
    return {
      claude: {
        type: "http",
        url: endpoint,
        headers: { Authorization: `Bearer \${${envVar}}` },
      },
      cursor: {
        url: endpoint,
        headers: { Authorization: `Bearer \${${envVar}}` },
      },
      vscode: {
        type: "http",
        url: endpoint,
        headers: { Authorization: `Bearer \${envVar:${envVar}}` },
      },
      envVar,
    };
  }

  const args = ["mcp", "--persona", slug];
  if (dataDir) args.push("--data-dir", dataDir);
  const stdioDef = { command: "ap-local", args };
  return {
    claude: stdioDef,
    cursor: stdioDef,
    vscode: { type: "stdio", ...stdioDef },
    envVar: null,
  };
}

/**
 * Links a project folder's MCP configs (.mcp.json, .cursor/mcp.json, .vscode/mcp.json)
 * to a local persona. Defaults to stdio mode so zero tokens are written to project files.
 */
export function linkProject(
  projectDir,
  slug,
  { mode = "stdio", url = "http://127.0.0.1:4311", dataDir = null, dryRun = false } = {}
) {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid persona slug "${slug}".`);
  }
  const root = path.resolve(projectDir);
  const entry = buildEntry(slug, { mode, url, dataDir });

  const targets = [
    { rel: ".mcp.json", containerKey: "mcpServers", value: entry.claude },
    { rel: path.join(".cursor", "mcp.json"), containerKey: "mcpServers", value: entry.cursor },
    { rel: path.join(".vscode", "mcp.json"), containerKey: "servers", value: entry.vscode },
  ];

  const changed = [];
  for (const target of targets) {
    const full = path.join(root, target.rel);
    assertNotSymlink(full);
    const parent = path.dirname(full);
    assertNotSymlink(parent);

    const existing = readJsonOrEmpty(full);
    const section =
      existing[target.containerKey] && typeof existing[target.containerKey] === "object"
        ? { ...existing[target.containerKey] }
        : {};
    section[ENTRY_KEY] = target.value;
    const next = { ...existing, [target.containerKey]: section };

    if (!dryRun) {
      mkdirSync(parent, { recursive: true });
      atomicWriteFile(full, JSON.stringify(next, null, 2) + "\n");
    }
    changed.push(target.rel);
  }

  return { changed, mode, envVar: entry.envVar, dryRun };
}

/**
 * Removes only the artificial-persona-local entry from project MCP config files.
 */
export function unlinkProject(projectDir, { dryRun = false } = {}) {
  const root = path.resolve(projectDir);
  const targets = [
    { rel: ".mcp.json", containerKey: "mcpServers" },
    { rel: path.join(".cursor", "mcp.json"), containerKey: "mcpServers" },
    { rel: path.join(".vscode", "mcp.json"), containerKey: "servers" },
  ];

  const removed = [];
  for (const target of targets) {
    const full = path.join(root, target.rel);
    if (!existsSync(full)) continue;
    assertNotSymlink(full);
    const existing = readJsonOrEmpty(full);
    const section = existing[target.containerKey];
    if (!section || typeof section !== "object" || !(ENTRY_KEY in section)) continue;

    delete section[ENTRY_KEY];
    const remainingSectionKeys = Object.keys(section);
    if (remainingSectionKeys.length === 0) {
      delete existing[target.containerKey];
    }

    if (!dryRun) {
      if (Object.keys(existing).length === 0) {
        unlinkSync(full);
      } else {
        atomicWriteFile(full, JSON.stringify(existing, null, 2) + "\n");
      }
    }
    removed.push(target.rel);
  }

  return { removed, dryRun };
}
