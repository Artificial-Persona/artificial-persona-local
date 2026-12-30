import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { makePrivateDir, writePrivateFile } from "./fs-safe.mjs";

/**
 * What was deleted or replaced in a persona, kept in personas/<slug>/trash so that the owner can bring it back.
 * Apps have no tool that reads or empties it.
 *
 * Every entry is a folder named <time>-<bytes>-<random>, with the item itself and meta.json. The name alone says
 * what is too old or too much, so cleaning up doesn't open every entry.
 */
export const TRASH_DAYS = 30;
const MAX_AGE_MS = TRASH_DAYS * 86_400_000;
const MAX_BYTES = 500 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const ENTRY_RE = /^(\d{13})-(\d+)-[0-9a-f]{12}$/;

function sizeOf(fullPath) {
  const st = lstatSync(fullPath);
  if (!st.isDirectory()) return st.size;
  return readdirSync(fullPath).reduce((sum, name) => sum + sizeOf(path.join(fullPath, name)), 0);
}

function entries(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((id) => ({ id, match: ENTRY_RE.exec(id) }))
    .filter((e) => e.match)
    .map(({ id, match }) => ({ id, deletedAt: Number(match[1]), sizeBytes: Number(match[2]) }))
    .sort((a, b) => b.deletedAt - a.deletedAt || b.id.localeCompare(a.id));
}

/** Removes what is older than 30 days, and the oldest entries when there are too many. The newest always stays. */
export function cleanTrash(dir) {
  let bytes = 0;
  entries(dir).forEach((e, i) => {
    bytes += e.sizeBytes;
    if (Date.now() - e.deletedAt > MAX_AGE_MS || i >= MAX_ENTRIES || (i > 0 && bytes > MAX_BYTES)) {
      try {
        rmSync(path.join(dir, e.id), { recursive: true, force: true });
      } catch {
        // In use by another program. The next time removes it.
      }
    }
  });
}

function addEntry(dir, meta, sizeBytes, putItem) {
  const id = `${Date.now()}-${sizeBytes}-${randomBytes(6).toString("hex")}`;
  const entry = path.join(dir, id);
  makePrivateDir(entry);
  try {
    writePrivateFile(path.join(entry, "meta.json"), JSON.stringify(meta) + "\n");
    putItem(path.join(entry, "item"));
  } catch (err) {
    rmSync(entry, { recursive: true, force: true });
    throw err;
  }
  cleanTrash(dir);
}

/** Moves a file or folder to the trash. */
export function moveToTrash(dir, fullPath, meta) {
  const folder = lstatSync(fullPath).isDirectory();
  addEntry(dir, { ...meta, folder, reason: "deleted" }, sizeOf(fullPath), (item) => renameSync(fullPath, item));
}

/** Keeps a copy of a file that is about to be replaced. The file itself stays until the new one is complete. */
export function copyToTrash(dir, fullPath, meta) {
  addEntry(dir, { ...meta, folder: false, reason: "replaced" }, sizeOf(fullPath), (item) => copyFileSync(fullPath, item));
}

/** Keeps something that is no file of its own, such as a note. */
export function textToTrash(dir, text, meta) {
  addEntry(dir, { ...meta, folder: false, reason: "deleted" }, Buffer.byteLength(text), (item) => writePrivateFile(item, text));
}

function readEntry(dir, e) {
  try {
    const meta = JSON.parse(readFileSync(path.join(dir, e.id, "meta.json"), "utf8"));
    if (typeof meta?.area !== "string" || typeof meta.path !== "string" || !existsSync(path.join(dir, e.id, "item"))) return null;
    return { ...e, ...meta, item: path.join(dir, e.id, "item"), expiresAt: e.deletedAt + MAX_AGE_MS };
  } catch {
    return null; // Being written or removed by another process, or damaged.
  }
}

export function listTrash(dir) {
  cleanTrash(dir);
  return entries(dir).map((e) => readEntry(dir, e)).filter(Boolean);
}

export function findInTrash(dir, id) {
  const found = listTrash(dir).find((e) => e.id === id);
  if (!found) throw new Error("Not found in the trash. It was restored or removed already.");
  return found;
}

export function removeFromTrash(dir, id) {
  rmSync(path.join(dir, id), { recursive: true, force: true });
}

export function emptyTrash(dir) {
  const count = entries(dir).length;
  rmSync(dir, { recursive: true, force: true });
  return count;
}
