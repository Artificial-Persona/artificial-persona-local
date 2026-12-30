import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile, isValidSlug } from "./fs-safe.mjs";
import { withLock } from "./lock.mjs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4311;

export function defaultDataDir() {
  if (process.env.AP_LOCAL_DATA_DIR && process.env.AP_LOCAL_DATA_DIR.trim()) {
    return path.resolve(process.env.AP_LOCAL_DATA_DIR.trim());
  }
  return path.join(os.homedir(), ".artificial-persona-local");
}

export function generateToken(prefix) {
  return `${prefix}${randomBytes(24).toString("base64url")}`;
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function configPath(dataDir) {
  return path.join(dataDir, "config.json");
}

/** Every change to config.json runs in here, so that two processes can't undo each other's. */
export function withConfigLock(dataDir, fn) {
  return withLock(dataDir, "config", fn);
}

export function loadConfig(dataDir) {
  const file = configPath(dataDir);
  if (existsSync(file)) {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    const complete = cfg.uiToken && typeof cfg.uiToken === "string" && cfg.personas && typeof cfg.personas === "object";
    if (complete) return cfg;
  }
  return withConfigLock(dataDir, () => completeConfig(dataDir));
}

function completeConfig(dataDir) {
  const file = configPath(dataDir);
  if (!existsSync(file)) {
    const cfg = {
      version: 1,
      uiToken: generateToken("apl_ui_"),
      personas: {},
    };
    saveConfig(dataDir, cfg);
    return cfg;
  }
  const raw = JSON.parse(readFileSync(file, "utf8"));
  let dirty = false;
  if (!raw.uiToken || typeof raw.uiToken !== "string") {
    raw.uiToken = generateToken("apl_ui_");
    dirty = true;
  }
  if (!raw.personas || typeof raw.personas !== "object") {
    raw.personas = {};
    dirty = true;
  }
  if (dirty) saveConfig(dataDir, raw);
  return raw;
}

export function saveConfig(dataDir, cfg) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = configPath(dataDir);
  atomicWriteFile(file, JSON.stringify(cfg, null, 2) + "\n", 0o600);
  try {
    chmodSync(file, 0o600);
  } catch {
    // chmod may be a no-op on Windows
  }
}

export function ensurePersonaConfig(dataDir, slug, meta = {}) {
  return withConfigLock(dataDir, () => {
    if (!isValidSlug(slug)) {
      throw new Error(`Invalid persona slug "${slug}". Use lowercase letters, digits, and dashes.`);
    }
    const cfg = loadConfig(dataDir);
    if (!cfg.personas[slug]) {
      cfg.personas[slug] = {
        slug,
        displayName: meta.displayName || slug,
        tagline: meta.tagline || "",
        token: generateToken("apl_p_"),
        createdAt: Date.now(),
      };
      saveConfig(dataDir, cfg);
    }
    return cfg.personas[slug];
  });
}

export function updatePersonaConfig(dataDir, slug, patch) {
  return withConfigLock(dataDir, () => {
    const cfg = loadConfig(dataDir);
    const existing = cfg.personas[slug];
    if (!existing) throw new Error(`Persona "${slug}" does not exist.`);
    if (typeof patch.displayName === "string" && patch.displayName.trim()) {
      existing.displayName = patch.displayName.trim().slice(0, 80);
    }
    if (typeof patch.tagline === "string") {
      existing.tagline = patch.tagline.trim().slice(0, 200);
    }
    saveConfig(dataDir, cfg);
    return existing;
  });
}

export function rotatePersonaToken(dataDir, slug) {
  return withConfigLock(dataDir, () => {
    const cfg = loadConfig(dataDir);
    if (!cfg.personas[slug]) throw new Error(`Persona "${slug}" does not exist.`);
    cfg.personas[slug].token = generateToken("apl_p_");
    saveConfig(dataDir, cfg);
    return cfg.personas[slug].token;
  });
}

export function removePersonaConfig(dataDir, slug) {
  return withConfigLock(dataDir, () => {
    const cfg = loadConfig(dataDir);
    if (cfg.personas[slug]) {
      delete cfg.personas[slug];
      saveConfig(dataDir, cfg);
    }
  });
}

export function verifyPersonaToken(dataDir, slug, token) {
  if (!isValidSlug(slug) || !token) return false;
  const cfg = loadConfig(dataDir);
  const entry = cfg.personas[slug];
  if (!entry || !entry.token) return false;
  return timingSafeEqualStr(entry.token, token);
}

export function verifyUiToken(dataDir, token) {
  if (!token) return false;
  const cfg = loadConfig(dataDir);
  return timingSafeEqualStr(cfg.uiToken, token);
}
