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

const LOCAL_HOOK_MARKER = "ap-local hook ";

/** One argument of a hook's command, which cmd.exe runs on Windows and a POSIX shell elsewhere. */
export function shellArg(value, platform = process.platform) {
  // A quote can't be part of a Windows path. A backslash before the closing quote would escape it.
  if (platform === "win32") return `"${value.replace(/\\+$/, "$&$&")}"`;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function localHookCommand(event, slug, format, dataDir) {
  const parts = ["ap-local", "hook", event, "--persona", slug, "--format", format];
  if (dataDir) parts.push("--data-dir", shellArg(dataDir));
  return parts.join(" ");
}

function isLocalHookEntry(entry) {
  return Boolean(entry && typeof entry === "object" && typeof entry.command === "string" && entry.command.includes(LOCAL_HOOK_MARKER));
}

const VALID_CLIENTS = ["claude", "cursor", "vscode"];

function resolveClients(only) {
  if (only == null) return VALID_CLIENTS;
  const list = Array.isArray(only) ? only : String(only).split(",");
  const selected = [];
  for (const raw of list) {
    const name = String(raw).trim().toLowerCase();
    if (!name) continue;
    if (!VALID_CLIENTS.includes(name)) {
      throw new Error(`Unknown client "${raw.trim()}". Valid clients: ${VALID_CLIENTS.join(", ")}.`);
    }
    if (!selected.includes(name)) selected.push(name);
  }
  if (selected.length === 0) {
    throw new Error(`No clients selected. Valid clients: ${VALID_CLIENTS.join(", ")}.`);
  }
  return selected;
}

/**
 * Links a project folder's MCP configs (.mcp.json, .cursor/mcp.json, .vscode/mcp.json)
 * to a local persona. Defaults to stdio mode so zero tokens are written to project files.
 * With `only`, writes only the specified clients (subset of: claude, cursor, vscode).
 * With `hooks: true`, also configures Antigravity (.agents/hooks.json) and Cursor (.cursor/hooks.json).
 */
export function linkProject(
  projectDir,
  slug,
  { mode = "stdio", url = "http://127.0.0.1:4311", dataDir = null, hooks = false, dryRun = false, only = null } = {}
) {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid persona slug "${slug}".`);
  }
  const selectedClients = resolveClients(only);
  const root = path.resolve(projectDir);
  const entry = buildEntry(slug, { mode, url, dataDir });

  const allTargets = [
    { client: "claude", rel: ".mcp.json", containerKey: "mcpServers", value: entry.claude },
    { client: "cursor", rel: path.join(".cursor", "mcp.json"), containerKey: "mcpServers", value: entry.cursor },
    { client: "vscode", rel: path.join(".vscode", "mcp.json"), containerKey: "servers", value: entry.vscode },
  ];
  const targets = allTargets.filter((t) => selectedClients.includes(t.client));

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

  if (hooks) {
    // Antigravity .agents/hooks.json
    const agyRel = path.join(".agents", "hooks.json");
    const agyFull = path.join(root, agyRel);
    assertNotSymlink(agyFull);
    assertNotSymlink(path.dirname(agyFull));
    const agyExisting = readJsonOrEmpty(agyFull);
    const agyNext = {
      ...agyExisting,
      [ENTRY_KEY]: {
        SessionStart: [{ type: "command", command: localHookCommand("session-start", slug, "antigravity", dataDir), timeout: 5 }],
        PreInvocation: [{ type: "command", command: localHookCommand("pre-invocation", slug, "antigravity", dataDir), timeout: 5 }],
        Stop: [{ type: "command", command: localHookCommand("stop", slug, "antigravity", dataDir), timeout: 5 }],
      },
    };
    if (!dryRun) {
      mkdirSync(path.dirname(agyFull), { recursive: true });
      atomicWriteFile(agyFull, JSON.stringify(agyNext, null, 2) + "\n");
    }
    changed.push(agyRel);

    // Cursor .cursor/hooks.json
    const curRel = path.join(".cursor", "hooks.json");
    const curFull = path.join(root, curRel);
    assertNotSymlink(curFull);
    assertNotSymlink(path.dirname(curFull));
    const curExisting = readJsonOrEmpty(curFull);
    const curHooks =
      curExisting.hooks && typeof curExisting.hooks === "object" && !Array.isArray(curExisting.hooks)
        ? { ...curExisting.hooks }
        : {};
    for (const [ev, hookEv] of [
      ["sessionStart", "session-start"],
      ["beforeSubmitPrompt", "prompt-submit"],
      ["stop", "stop"],
    ]) {
      const kept = Array.isArray(curHooks[ev]) ? curHooks[ev].filter((e) => !isLocalHookEntry(e)) : [];
      curHooks[ev] = [...kept, { command: localHookCommand(hookEv, slug, "cursor", dataDir), timeout: 5 }];
    }
    const curNext = { version: curExisting.version ?? 1, ...curExisting, hooks: curHooks };
    if (!dryRun) {
      mkdirSync(path.dirname(curFull), { recursive: true });
      atomicWriteFile(curFull, JSON.stringify(curNext, null, 2) + "\n");
    }
    changed.push(curRel);
  }

  return { changed, mode, envVar: entry.envVar, hooks, dryRun };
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

  // Clean up Antigravity .agents/hooks.json
  const agyRel = path.join(".agents", "hooks.json");
  const agyFull = path.join(root, agyRel);
  if (existsSync(agyFull)) {
    assertNotSymlink(agyFull);
    const existing = readJsonOrEmpty(agyFull);
    if (ENTRY_KEY in existing) {
      delete existing[ENTRY_KEY];
      if (!dryRun) {
        if (Object.keys(existing).length === 0) unlinkSync(agyFull);
        else atomicWriteFile(agyFull, JSON.stringify(existing, null, 2) + "\n");
      }
      removed.push(agyRel);
    }
  }

  // Clean up Cursor .cursor/hooks.json
  const curRel = path.join(".cursor", "hooks.json");
  const curFull = path.join(root, curRel);
  if (existsSync(curFull)) {
    assertNotSymlink(curFull);
    const existing = readJsonOrEmpty(curFull);
    if (existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)) {
      let touched = false;
      const nextHooks = { ...existing.hooks };
      for (const [ev, list] of Object.entries(nextHooks)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter((e) => !isLocalHookEntry(e));
        if (kept.length !== list.length) {
          touched = true;
          if (kept.length) nextHooks[ev] = kept;
          else delete nextHooks[ev];
        }
      }
      if (touched) {
        if (Object.keys(nextHooks).length === 0) delete existing.hooks;
        else existing.hooks = nextHooks;
        const onlyVersion = Object.keys(existing).every((k) => k === "version");
        if (!dryRun) {
          if (onlyVersion) unlinkSync(curFull);
          else atomicWriteFile(curFull, JSON.stringify(existing, null, 2) + "\n");
        }
        removed.push(curRel);
      }
    }
  }

  return { removed, dryRun };
}
