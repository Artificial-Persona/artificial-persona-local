import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,119}$/;

const RESERVED_SLUGS = new Set(["api", "mcp", "ui", "assets", "health", "export", "import"]);

export function isValidSlug(slug) {
  return typeof slug === "string" && SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug);
}

/**
 * Normalizes a POSIX-style virtual path inside a persona folder.
 * Rejects path traversal (".."), backslashes, control characters, null bytes and drive letters.
 * Windows gives a colon a meaning anywhere in a path (C:notes, notes.md:stream), so there none is allowed.
 */
export function normalizeVirtualPath(raw, platform = process.platform) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (trimmed.includes("\0") || trimmed.includes("\\")) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;

  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const collapsed = withLeading.replace(/\/+/g, "/");
  const stripped = collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  const parts = stripped.split("/").filter(Boolean);
  for (const seg of parts) {
    if (seg === "." || seg === "..") return null;
    if (platform === "win32" && seg.includes(":")) return null;
  }
  if (/^[a-z]:$/i.test(parts[0] ?? "")) return null;
  return parts.length ? `/${parts.join("/")}` : "/";
}

/**
 * Normalizes a skill name such as "code-review" or "frontend/css".
 */
export function normalizeSkillName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || !SKILL_NAME_RE.test(cleaned)) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

/**
 * Ensures rootDir exists, is not a symlink, and resolves a virtual path strictly inside rootDir.
 * Refuses any symlink or junction along the path so local files outside the persona folder
 * can never be read or overwritten.
 */
export function resolveConfinedPath(rootDir, virtualPath, { allowRoot = false } = {}) {
  const norm = normalizeVirtualPath(virtualPath);
  if (!norm) {
    throw new Error(
      /^\/*[a-z]:/i.test(String(virtualPath).trim())
        ? "Invalid path. Give it from the persona's own folder, such as /notes/today.md, without a drive letter."
        : "Invalid path."
    );
  }
  if (norm === "/" && !allowRoot) throw new Error("A file or folder path is required.");

  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink()) {
    throw new Error("Refusing symlinked storage root.");
  }
  const realRoot = realpathSync(rootDir);
  if (norm === "/") return { virtualPath: "/", fullPath: realRoot };

  const segments = norm.slice(1).split("/");
  let current = realRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    if (existsSync(current)) {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link at "${norm}".`);
      }
      const realCurrent = realpathSync(current);
      if (realCurrent !== realRoot && !realCurrent.startsWith(realRoot + path.sep)) {
        throw new Error("Path escapes persona storage root.");
      }
    }
  }

  // The path that was checked above, step by step, and no other reading of it.
  const finalPath = current;
  if (finalPath !== realRoot && !finalPath.startsWith(realRoot + path.sep)) {
    throw new Error("Path escapes persona storage root.");
  }
  return { virtualPath: norm, fullPath: finalPath };
}

/** Creates a folder that other accounts on this computer can't open. One that is there keeps its permissions. */
export function makePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Closes a folder made by an earlier version, which left it readable for other accounts. */
export function closeToOthers(dir) {
  try {
    if (process.platform !== "win32" && (lstatSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  } catch {
    // Someone else's folder, or a file system without permissions: it stays as it is.
  }
}

/** Atomic write of a persona's data, which only this account may read. */
export function writePrivateFile(filePath, data) {
  makePrivateDir(path.dirname(filePath));
  atomicWriteFile(filePath, data, 0o600);
}

/**
 * Atomic write via temp file + rename in the same directory.
 */
export function atomicWriteFile(filePath, data, mode) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, data, mode ? { mode } : undefined);
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function isProbablyText(buffer) {
  if (!Buffer.isBuffer(buffer)) return true;
  if (buffer.length === 0) return true;
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

const MIME_MAP = {
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/typescript; charset=utf-8",
  tsx: "text/typescript; charset=utf-8",
  py: "text/x-python; charset=utf-8",
  sh: "text/x-shellscript; charset=utf-8",
  sql: "text/x-sql; charset=utf-8",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  zip: "application/zip",
};

export function mimeForPath(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME_MAP[ext] ?? "application/octet-stream";
}
