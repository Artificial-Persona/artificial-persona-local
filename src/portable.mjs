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
 *
 * Two-phase: the archive is unpacked and fully validated first (entry count,
 * total uncompressed size, per-file size, path safety, and manifest format /
 * part when a manifest is present) and the write plan is collected before
 * anything is created or modified. A rejected archive therefore leaves no
 * half-imported persona behind and never touches an existing target.
 */
export function importPersonaZip(store, targetSlug, zipBytes) {
  const unpacked = unzipSync(new Uint8Array(zipBytes));
  const names = Object.keys(unpacked);
  if (names.length > MAX_IMPORT_FILES) {
    throw new Error(`Archive exceeds maximum of ${MAX_IMPORT_FILES} entries.`);
  }

  let totalBytes = 0;
  for (const rawName of names) {
    totalBytes += unpacked[rawName].length;
    if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error("Archive exceeds maximum uncompressed size of 50 MiB.");
    }
  }

  // Validate the manifest when present; archives without one (older or
  // hand-built) still import, but a manifest we cannot honour must not
  // import silently as far as it gets.
  const manifestEntry = names.find(
    (n) => n.replace(/\\/g, "/").replace(/^\/+/, "") === "manifest.json"
  );
  if (manifestEntry) {
    let manifest;
    try {
      manifest = JSON.parse(new TextDecoder("utf-8").decode(unpacked[manifestEntry]));
    } catch {
      throw new Error("Archive manifest.json is not valid JSON.");
    }
    if (manifest?.format !== EXPORT_FORMAT) {
      throw new Error(`Unsupported archive format: ${manifest?.format ?? "missing"}.`);
    }
    const part = manifest.part ?? 1;
    const totalParts = manifest.totalParts ?? 1;
    if (!Number.isInteger(part) || !Number.isInteger(totalParts) || part < 1 || totalParts < 1) {
      throw new Error("Archive manifest has invalid part information.");
    }
    if (totalParts > 1) {
      throw new Error(
        `Archive is part ${part} of ${totalParts}; multi-part archives cannot be imported as a single file.`
      );
    }
  }

  // Collect the write plan. Nothing below this comment runs until every
  // entry has been classified and size-checked.
  const plan = { instructions: null, skills: [], files: [], memory: null };
  for (const rawName of names) {
    const bytes = unpacked[rawName];
    if (rawName.endsWith("/")) continue;

    const cleanName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (cleanName.split("/").includes("..")) continue;

    // Match personas/<any-slug>/memory.json or root memory.json
    if (/^(?:personas\/[^/]+\/)?memory\.json$/i.test(cleanName)) {
      try {
        plan.memory = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      } catch {
        // ignore invalid memory file
      }
      continue;
    }

    // Match personas/<any-slug>/files/...
    const fileMatch = /^personas\/[^/]+\/files\/(.+)$/.exec(cleanName);
    if (!fileMatch) continue;
    const inner = normalizeVirtualPath(`/${fileMatch[1]}`);
    if (!inner || inner === "/") continue;
    if (bytes.length > MAX_FILE_BYTES) {
      throw new Error(`Archive entry ${cleanName} exceeds maximum file size.`);
    }

    if (inner === "/AGENTS.md") {
      plan.instructions = new TextDecoder("utf-8").decode(bytes);
      continue;
    }

    const skillMatch = /^\/skills\/(.+)\/SKILL\.md$/i.exec(inner);
    if (skillMatch) {
      plan.skills.push({
        name: skillMatch[1],
        markdown: new TextDecoder("utf-8").decode(bytes),
      });
      continue;
    }

    if (inner.startsWith("/skills/")) continue;

    plan.files.push({ path: inner, bytes });
  }

  // Validation passed: now create the target if needed and apply the plan.
  if (!store.exists(targetSlug)) {
    store.createPersona({ slug: targetSlug, displayName: targetSlug });
  }

  let filesImported = 0;
  let skillsImported = 0;
  let instructionsImported = false;
  let memoryResult = { imported: 0, updated: 0, skipped: 0, conflicts: 0, conflictDetails: [] };

  if (plan.instructions !== null) {
    store.writeInstructions(targetSlug, plan.instructions);
    instructionsImported = true;
  }
  for (const skill of plan.skills) {
    try {
      store.writeSkill(targetSlug, skill);
      skillsImported++;
    } catch {
      // skip skills missing required frontmatter
    }
  }
  for (const file of plan.files) {
    store.writeFile(targetSlug, {
      path: file.path,
      contentBase64: Buffer.from(file.bytes).toString("base64"),
    });
    filesImported++;
  }
  if (plan.memory !== null) {
    try {
      memoryResult = importMemoryJson(store, targetSlug, plan.memory);
    } catch (err) {
      if (isStoreError(err)) throw err;
      // ignore invalid memory payload
    }
  }

  return {
    slug: targetSlug,
    instructionsImported,
    skillsImported,
    filesImported,
    memory: memoryResult,
  };
}
