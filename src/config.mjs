import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteFile, isValidSlug, makePrivateDir } from "./fs-safe.mjs";
import { withLock } from "./lock.mjs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4311;

/** Version 2 replaced the dashboard key once: until then the server handed it to anyone who asked for the page. */
const CONFIG_VERSION = 2;
const SIGN_IN_CODE_MS = 10 * 60_000;
const MAX_SIGN_IN_CODES = 5;

export function usualDataDir() {
  return path.join(os.homedir(), ".artificial-persona-local");
}

export function defaultDataDir() {
  if (process.env.AP_LOCAL_DATA_DIR && process.env.AP_LOCAL_DATA_DIR.trim()) {
    return path.resolve(process.env.AP_LOCAL_DATA_DIR.trim());
  }
  return usualDataDir();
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
    const complete = cfg.version >= CONFIG_VERSION && cfg.uiToken && typeof cfg.uiToken === "string" && cfg.personas && typeof cfg.personas === "object";
    if (complete) return cfg;
  }
  return withConfigLock(dataDir, () => completeConfig(dataDir));
}

function completeConfig(dataDir) {
  const file = configPath(dataDir);
  if (!existsSync(file)) {
    const cfg = {
      version: CONFIG_VERSION,
      uiToken: generateToken("apl_ui_"),
      personas: {},
    };
    saveConfig(dataDir, cfg);
    return cfg;
  }
  const raw = JSON.parse(readFileSync(file, "utf8"));
  let dirty = false;
  if (!(raw.version >= CONFIG_VERSION) || !raw.uiToken || typeof raw.uiToken !== "string") {
    raw.version = CONFIG_VERSION;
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
  makePrivateDir(dataDir);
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

/**
 * A code that opens the dashboard once. It goes into a link, so it must be worthless after its first use,
 * and only someone who can read the data folder can make one.
 */
export function createSignInCode(dataDir) {
  return withConfigLock(dataDir, () => {
    const cfg = loadConfig(dataDir);
    const code = randomBytes(24).toString("base64url");
    const waiting = openSignInCodes(cfg).slice(-(MAX_SIGN_IN_CODES - 1));
    cfg.signInCodes = [...waiting, { sha256: sha256(code), expiresAt: Date.now() + SIGN_IN_CODE_MS }];
    saveConfig(dataDir, cfg);
    return code;
  });
}

/** Trades a sign-in code for the dashboard key. Returns null for a code that is wrong, used or expired. */
export function redeemSignInCode(dataDir, code) {
  if (typeof code !== "string" || !code) return null;
  const wanted = sha256(code);
  const matches = (c) => timingSafeEqualStr(c.sha256, wanted);
  // Most wrong codes end here, without waiting for the lock.
  if (!openSignInCodes(loadConfig(dataDir)).some(matches)) return null;
  return withConfigLock(dataDir, () => {
    const cfg = loadConfig(dataDir);
    const open = openSignInCodes(cfg);
    if (!open.some(matches)) return null;
    cfg.signInCodes = open.filter((c) => !matches(c));
    saveConfig(dataDir, cfg);
    return cfg.uiToken;
  });
}

function openSignInCodes(cfg) {
  return (Array.isArray(cfg.signInCodes) ? cfg.signInCodes : []).filter((c) => c?.expiresAt > Date.now());
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}
