import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { normalizeVirtualPath } from "./fs-safe.mjs";
import { containsObviousSecret, isStoreError, MAX_FILE_BYTES, MEMORY_FORMAT } from "./store.mjs";

const EXPORT_FORMAT = "artificial-persona-export/v1";
const MAX_IMPORT_FILES = 500;
const MAX_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024;

function collectDir(rootDir, zipPrefix, entries) {
  if (!existsSync(rootDir)) return;
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".tmp-")) continue;
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else if (entry.isFile()) {
        if (statSync(full).size > MAX_FILE_BYTES) continue;
        entries[`${zipPrefix}/${nextRel}`] = new Uint8Array(readFileSync(full));
      }
    }
  };
  walk(rootDir, "");
}

/**
 * Exports a single persona as a portable ZIP matching the public artificial-persona-export/v1
 * layout (AGENTS.md, skills/, files/, and memory.json in artificial-persona.memory.v1).
 * Never exports tokens or secrets.
 */
export function exportPersonaZip(store, slug) {
  const persona = store.requirePersona(slug);
  const files = {};

  const instructions = store.readInstructions(slug);
  files[`personas/${slug}/files/AGENTS.md`] = strToU8(instructions);

  collectDir(store.skillsDir(slug), `personas/${slug}/files/skills`, files);
  collectDir(store.filesDir(slug), `personas/${slug}/files`, files);

  const notes = store.listNotes(slug, { includeHistory: true });
  const memoryPayload = {
    format: MEMORY_FORMAT,
    notes,
  };
  files[`personas/${slug}/memory.json`] = strToU8(JSON.stringify(memoryPayload, null, 2) + "\n");

  const fileCount = Object.keys(files).filter((k) => k.startsWith(`personas/${slug}/files/`)).length;
  const manifest = {
    format: EXPORT_FORMAT,
    part: 1,
    totalParts: 1,
    exportedAt: new Date().toISOString(),
    source: "artificial-persona-local",
    personas: [
      {
        slug: persona.slug,
        displayName: persona.displayName,
        tagline: persona.tagline || "",
        files: fileCount,
      },
    ],
  };
  files["manifest.json"] = strToU8(JSON.stringify(manifest, null, 2) + "\n");

  return zipSync(files, { level: 0 });
}

export function exportMemoryJson(store, slug) {
  store.requirePersona(slug);
  return {
    format: MEMORY_FORMAT,
    notes: store.listNotes(slug, { includeHistory: true }),
  };
}

/**
 * Imports notes from an artificial-persona.memory.v1 payload into a persona.
 * Deduplicates by key or exact text and skips obvious secrets.
 *
 * Conflict rule: a keyed note whose text differs from the existing note is
 * only applied when the imported copy is provably newer (updatedAt greater
 * than the existing note's). A stale or undated copy is reported as a
 * conflict and never silently overwrites newer memory. Applied updates
 * preserve the superseded revision in the note's history.
 */
export function importMemoryJson(store, slug, payload) {
  store.requirePersona(slug);
  const notes = Array.isArray(payload?.notes)
    ? payload.notes
    : Array.isArray(payload)
      ? payload
      : null;
  if (!notes) throw new Error("Expected a JSON object with a notes array.");
  // One lock for the whole import: a note saved halfway through can't slip past the conflict check.
  return store.locked(slug, () => importNotes(store, slug, notes));
}

function importNotes(store, slug, notes) {
  const existing = store.listNotes(slug, { includeExpired: true });
  const existingTexts = new Set(existing.map((n) => n.text.trim()));
  const existingByKey = new Map(existing.filter((n) => n.key).map((n) => [n.key, n]));
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const conflictDetails = [];

  for (const item of notes) {
    const text = String(item?.text ?? "").trim();
    if (!text || containsObviousSecret(text)) {
      skipped++;
      continue;
    }
    const key =
      typeof item?.key === "string" && item.key.trim() ? item.key.trim().toLowerCase() : null;
    if (!key && existingTexts.has(text)) {
      skipped++;
      continue;
    }
    const current = key ? existingByKey.get(key) : null;
    const importedTopic = String(item?.topic || "general").trim().slice(0, 64) || "general";
    const importedExpiresAt = Number(item?.expiresAt) > 0 ? Number(item.expiresAt) : null;
    const differs =
      current &&
      (current.text.trim() !== text ||
        (item?.kind && current.kind !== item.kind) ||
        current.topic !== importedTopic ||
        (Number(current.expiresAt) > 0 ? Number(current.expiresAt) : null) !== importedExpiresAt ||
        Boolean(current.pinned) !== Boolean(item?.pinned));
    if (differs) {
      const importedUpdatedAt = Number(item?.updatedAt) || null;
      if (!importedUpdatedAt || importedUpdatedAt <= (Number(current.updatedAt) || 0)) {
        conflictDetails.push({
          key,
          existingRevision: current.revision ?? 1,
          existingUpdatedAt: Number(current.updatedAt) || null,
          importedUpdatedAt,
          reason: "imported copy is not newer than existing note; not overwritten",
        });
        continue;
      }
    }
    try {
      const res = store.saveNote(slug, {
        text,
        kind: item?.kind || "fact",
        key,
        topic: item?.topic || "general",
        pinned: Boolean(item?.pinned),
        source: typeof item?.source === "string" && item.source ? item.source : "import",
        history: Array.isArray(item?.history) ? item.history : null,
        revision: Number.isInteger(item?.revision) ? item.revision : null,
        createdAt: Number(item?.createdAt) || null,
        updatedAt: Number(item?.updatedAt) || null,
        expiresAt: item?.expiresAt ?? null,
      });
      if (res.status === "updated") updated++;
      else if (res.status === "unchanged") skipped++;
      else imported++;
      if (key) existingByKey.set(key, res.note);
      existingTexts.add(text);
    } catch (err) {
      if (isStoreError(err)) throw err;
      skipped++;
    }
  }

  return { imported, updated, skipped, conflicts: conflictDetails.length, conflictDetails };
}

/**
 * Imports a portable persona ZIP (exported from local or artificialpersona.org)
 * into the target persona slug.
 */
export function importPersonaZip(store, targetSlug, zipBytes) {
  if (!store.exists(targetSlug)) {
    store.createPersona({ slug: targetSlug, displayName: targetSlug });
  }
  const unpacked = unzipSync(new Uint8Array(zipBytes));
  const names = Object.keys(unpacked);
  if (names.length > MAX_IMPORT_FILES) {
    throw new Error(`Archive exceeds maximum of ${MAX_IMPORT_FILES} entries.`);
  }

  let totalBytes = 0;
  let filesImported = 0;
  let skillsImported = 0;
  let instructionsImported = false;
  let memoryResult = { imported: 0, updated: 0, skipped: 0, conflicts: 0, conflictDetails: [] };

  for (const rawName of names) {
    const bytes = unpacked[rawName];
    totalBytes += bytes.length;
    if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error("Archive exceeds maximum uncompressed size of 50 MiB.");
    }
    if (rawName.endsWith("/")) continue;

    const cleanName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (cleanName.split("/").includes("..")) continue;

    // Match personas/<any-slug>/memory.json or root memory.json
    if (/^(?:personas\/[^/]+\/)?memory\.json$/i.test(cleanName)) {
      try {
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes));
        memoryResult = importMemoryJson(store, targetSlug, parsed);
      } catch (err) {
        if (isStoreError(err)) throw err;
        // ignore invalid memory file
      }
      continue;
    }

    // Match personas/<any-slug>/files/...
    const fileMatch = /^personas\/[^/]+\/files\/(.+)$/.exec(cleanName);
    if (!fileMatch) continue;
    const inner = normalizeVirtualPath(`/${fileMatch[1]}`);
    if (!inner || inner === "/") continue;

    if (inner === "/AGENTS.md") {
      store.writeInstructions(targetSlug, new TextDecoder("utf-8").decode(bytes));
      instructionsImported = true;
      continue;
    }

    const skillMatch = /^\/skills\/(.+)\/SKILL\.md$/i.exec(inner);
    if (skillMatch) {
      try {
        store.writeSkill(targetSlug, {
          name: skillMatch[1],
          markdown: new TextDecoder("utf-8").decode(bytes),
        });
        skillsImported++;
      } catch {
        // skip skills missing required frontmatter
      }
      continue;
    }

    if (inner.startsWith("/skills/")) continue;

    store.writeFile(targetSlug, {
      path: inner,
      contentBase64: Buffer.from(bytes).toString("base64"),
    });
    filesImported++;
  }

  return {
    slug: targetSlug,
    instructionsImported,
    skillsImported,
    filesImported,
    memory: memoryResult,
  };
}
