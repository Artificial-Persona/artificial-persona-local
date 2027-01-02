import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { normalizeVirtualPath } from "./fs-safe.mjs";
import { containsObviousSecret, isStoreError, MAX_FILE_BYTES, MEMORY_FORMAT } from "./store.mjs";

const EXPORT_FORMAT = "artificial-persona-export/v1";
/** What an account or a shared workspace on artificialpersona.org exports, and Local itself. */
const IMPORT_FORMATS = [EXPORT_FORMAT, "artificial-persona-team-export/v1"];
const MAX_IMPORT_FILES = 500;
const MAX_IMPORT_TOTAL_BYTES = 50 * 1024 * 1024;
const TOO_LARGE = "Archive exceeds maximum uncompressed size of 50 MiB.";

function collectDir(rootDir, zipPrefix, entries, skipped) {
  if (!existsSync(rootDir)) return;
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.name.startsWith(".tmp-")) continue;
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skipped.push({ path: full, reason: "symbolic links are not followed" });
      } else if (entry.isDirectory()) {
        walk(full, nextRel);
      } else if (entry.isFile()) {
        if (statSync(full).size > MAX_FILE_BYTES) {
          skipped.push({ path: full, reason: "larger than 5 MiB" });
          continue;
        }
        entries[`${zipPrefix}/${nextRel}`] = new Uint8Array(readFileSync(full));
      }
    }
  };
  walk(rootDir, "");
}

/**
 * Exports a single persona as a portable ZIP matching the public artificial-persona-export/v1
 * layout (AGENTS.md, skills/, files/, and memory.json in artificial-persona.memory.v1).
 * Never exports tokens or secrets. Files that are left out are added to `skipped`.
 */
export function exportPersonaZip(store, slug, skipped = []) {
  const persona = store.requirePersona(slug);
  const files = {};

  const instructions = store.readInstructions(slug);
  files[`personas/${slug}/files/AGENTS.md`] = strToU8(instructions);

  collectDir(store.skillsDir(slug), `personas/${slug}/files/skills`, files, skipped);
  collectDir(store.filesDir(slug), `personas/${slug}/files`, files, skipped);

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
 *
 * Unless the archive is trusted, apps don't see its notes at the start of a session until the owner approves them.
 */
export function importMemoryJson(store, slug, payload, { trust = false } = {}) {
  store.requirePersona(slug);
  const format = payload?.format;
  if (format !== undefined && format !== MEMORY_FORMAT) {
    throw new Error(`Unsupported notes format: ${String(format).slice(0, 80)}. This version reads ${MEMORY_FORMAT}.`);
  }
  const notes = Array.isArray(payload?.notes)
    ? payload.notes
    : Array.isArray(payload)
      ? payload
      : null;
  if (!notes) throw new Error("Expected a JSON object with a notes array.");
  // One lock for the whole import: a note saved halfway through can't slip past the conflict check.
  return store.locked(slug, () => importNotes(store, slug, notes, trust));
}

/** The format has times in milliseconds. Other tools also write dates such as 2026-12-28T10:00:00+02:00. */
function toMillis(value) {
  const ms = typeof value === "string" && Number.isNaN(Number(value)) ? Date.parse(value) : Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function withMillis(note) {
  if (!note || typeof note !== "object") return note;
  const { createdAt, updatedAt, expiresAt } = note;
  return { ...note, createdAt: toMillis(createdAt), updatedAt: toMillis(updatedAt), expiresAt: toMillis(expiresAt) };
}

function importNotes(store, slug, notes, trust) {
  const existing = store.listNotes(slug, { includeExpired: true });
  const existingTexts = new Set(existing.map((n) => n.text.trim()));
  const existingByKey = new Map(existing.filter((n) => n.key).map((n) => [n.key, n]));
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const conflictDetails = [];
  const skippedDetails = [];

  for (const [index, raw] of notes.entries()) {
    const item = withMillis(raw);
    const text = String(item?.text ?? "").trim();
    // Says which note and why, and never what is in it: it may be a secret.
    const leaveOut = (reason) => {
      skipped++;
      skippedDetails.push({ note: index + 1, reason });
    };
    if (!text) {
      leaveOut("it has no text");
      continue;
    }
    if (containsObviousSecret(text)) {
      leaveOut("it looks like it contains a secret");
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
    const importedExpiresAt = item.expiresAt;
    const differs =
      current &&
      (current.text.trim() !== text ||
        (item?.kind && current.kind !== item.kind) ||
        current.topic !== importedTopic ||
        (Number(current.expiresAt) > 0 ? Number(current.expiresAt) : null) !== importedExpiresAt ||
        Boolean(current.pinned) !== Boolean(item?.pinned));
    if (differs) {
      const importedUpdatedAt = item.updatedAt;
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
        history: Array.isArray(item?.history) ? item.history.map(withMillis) : null,
        revision: Number.isInteger(item?.revision) ? item.revision : null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        expiresAt: item.expiresAt,
        approved: trust,
      });
      if (res.status === "updated") updated++;
      else if (res.status === "unchanged") skipped++;
      else imported++;
      if (key) existingByKey.set(key, res.note);
      existingTexts.add(text);
    } catch (err) {
      if (isStoreError(err)) throw err;
      leaveOut(err.message);
    }
  }

  return { imported, updated, skipped, skippedDetails, conflicts: conflictDetails.length, conflictDetails };
}

/** Finds the files an archive holds for a persona, and refuses the archive as a whole if one can't be imported. */
function planImport(zipBytes) {
  // The archive says how large its files are, so one that is too large is refused before it takes up memory.
  // fflate never unpacks more of a file than that size.
  let declaredBytes = 0;
  const unpacked = unzipSync(new Uint8Array(zipBytes), {
    filter: (file) => {
      declaredBytes += Math.max(file.size, file.originalSize);
      if (declaredBytes > MAX_IMPORT_TOTAL_BYTES) throw new Error(TOO_LARGE);
      return true;
    },
  });
  const plan = { instructions: null, skills: [], files: new Map(), memories: [], skipped: [] };
  const skip = (name, reason) => plan.skipped.push({ path: name, reason });
  const text = (bytes) => new TextDecoder("utf-8").decode(bytes);
  let totalBytes = 0;
  let entries = 0;

  for (const [rawName, bytes] of Object.entries(unpacked)) {
    totalBytes += bytes.length;
    if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error(TOO_LARGE);
    }
    if (rawName.endsWith("/")) continue;

    const cleanName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    if (cleanName.split("/").includes("..")) {
      skip(rawName, "its path leaves the folder");
      continue;
    }

    if (cleanName === "manifest.json") {
      checkManifest(text(bytes));
      continue;
    }

    // personas/<any-slug>/memory.json or root memory.json. An account export has one for every persona.
    if (/^(?:personas\/[^/]+\/)?memory\.json$/i.test(cleanName)) {
      try {
        plan.memories.push(JSON.parse(text(bytes)));
      } catch {
        skip(cleanName, "not valid JSON");
      }
      continue;
    }

    // personas/<any-slug>/files/...
    const fileMatch = /^personas\/[^/]+\/files\/(.+)$/.exec(cleanName);
    if (!fileMatch) continue;
    const inner = normalizeVirtualPath(`/${fileMatch[1]}`);
    if (!inner || inner === "/") {
      skip(cleanName, "its path can't be used here");
      continue;
    }

    // Only what is imported counts: a full part of a hosted export has this many files, and its manifest.
    if (++entries > MAX_IMPORT_FILES) {
      throw new Error(`Archive exceeds maximum of ${MAX_IMPORT_FILES} files.`);
    }
    const skillMatch = /^\/skills\/(.+)\/SKILL\.md$/i.exec(inner);
    if (skillMatch) {
      plan.skills.push({ name: skillMatch[1], markdown: text(bytes) });
      continue;
    }
    if (inner.startsWith("/skills/")) {
      skip(inner, "only SKILL.md is imported, not a skill's other files");
      continue;
    }

    if (bytes.length > MAX_FILE_BYTES) {
      throw new Error(`"${inner}" in the archive exceeds the maximum size of ${MAX_FILE_BYTES} bytes.`);
    }
    if (inner === "/AGENTS.md") plan.instructions = text(bytes);
    else plan.files.set(inner, bytes);
  }

  for (const file of plan.files.keys()) {
    for (let dir = path.posix.dirname(file); dir !== "/"; dir = path.posix.dirname(dir)) {
      if (plan.files.has(dir)) throw new Error(`The archive has "${dir}" both as a file and as a folder.`);
    }
  }
  return plan;
}

/** Older and hand-built archives have no manifest. Each part of a large export can be imported by itself. */
function checkManifest(json) {
  let manifest;
  try {
    manifest = JSON.parse(json);
  } catch {
    throw new Error("The archive's manifest.json is not valid JSON.");
  }
  if (!IMPORT_FORMATS.includes(manifest?.format)) {
    throw new Error(`Unsupported archive format: ${manifest?.format ?? "missing"}.`);
  }
  const { part = 1, totalParts = 1 } = manifest;
  if (!Number.isInteger(part) || !Number.isInteger(totalParts) || part < 1 || part > totalParts) {
    throw new Error("The archive's manifest.json has invalid part numbers.");
  }
}

/**
 * Imports a portable persona ZIP (exported from local or artificialpersona.org)
 * into the target persona slug.
 *
 * Everything that can be checked is checked before the first write, so an archive
 * that is refused creates no persona and changes nothing in an existing one.
 *
 * In a persona that exists already, AGENTS.md and skills wait for the owner unless the archive is trusted.
 */
export function importPersonaZip(store, targetSlug, zipBytes, { trust = false } = {}) {
  const plan = planImport(zipBytes);
  const isNew = !store.exists(targetSlug);
  if (isNew) store.createPersona({ slug: targetSlug, displayName: targetSlug });
  try {
    return store.locked(targetSlug, () => applyImport(store, targetSlug, plan, trust || isNew));
  } catch (err) {
    if (isNew) store.deletePersona(targetSlug);
    throw err;
  }
}

/**
 * Saves AGENTS.md and skills that came from outside. They steer every connected app, so unless they are trusted
 * they wait for the owner: those are in `waiting`, and their function returns false.
 */
export function steeringWriter(store, slug, { trust, from }) {
  const waiting = [];
  const settled = (name, { status }) => {
    if (status !== "waiting_for_owner") return true;
    waiting.push(name);
    return false;
  };
  return {
    waiting,
    instructions: (markdown) =>
      settled("AGENTS.md", trust ? store.writeInstructions(slug, markdown) : store.proposeInstructions(slug, markdown, from)),
    skill: (skill) => settled(`skill ${skill.name}`, trust ? store.writeSkill(slug, skill) : store.proposeSkill(slug, skill, from)),
  };
}

function applyImport(store, slug, plan, trust) {
  for (const file of plan.files.keys()) store.checkFileTarget(slug, file);
  if (plan.memories.length > 0) store.listNotes(slug); // Throws if the notes can't be read.

  const save = steeringWriter(store, slug, { trust, from: "import" });
  if (plan.instructions !== null) save.instructions(plan.instructions);
  let skillsImported = 0;
  for (const skill of plan.skills) {
    try {
      if (save.skill(skill)) skillsImported++;
    } catch (err) {
      if (isStoreError(err)) throw err;
      plan.skipped.push({ path: `/skills/${skill.name}/SKILL.md`, reason: err.message });
    }
  }
  for (const [file, bytes] of plan.files) {
    store.writeFile(slug, { path: file, contentBase64: Buffer.from(bytes).toString("base64") });
  }
  const memory = { imported: 0, updated: 0, skipped: 0, conflicts: 0, conflictDetails: [] };
  for (const payload of plan.memories) {
    try {
      const res = importMemoryJson(store, slug, payload, { trust });
      for (const key of ["imported", "updated", "skipped", "conflicts"]) memory[key] += res[key];
      memory.conflictDetails.push(...res.conflictDetails);
      for (const { note, reason } of res.skippedDetails) plan.skipped.push({ path: `memory.json, note ${note}`, reason });
    } catch (err) {
      if (isStoreError(err)) throw err;
      plan.skipped.push({ path: "memory.json", reason: err.message });
    }
  }

  return {
    slug,
    instructionsImported: plan.instructions !== null && !save.waiting.includes("AGENTS.md"),
    skillsImported,
    waiting: save.waiting,
    filesImported: plan.files.size,
    memory,
    skipped: plan.skipped,
  };
}
