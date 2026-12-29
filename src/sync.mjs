/**
 * Local Edition <-> Artificial Persona Cloud sync (`ap-local push` / `ap-local pull`).
 * Self-contained MIT module (zero imports outside `local/`).
 *
 * Uses the standard Artificial Persona Admin REST API (`/api/v1`) or Runtime API with an explicit
 * token (`--token` or `AP_CLOUD_TOKEN`), keeping zero secrets stored in the project directory.
 */

import { isStoreError } from "./store.mjs";

function encodeSeg(s) {
  return encodeURIComponent(String(s));
}

function apiBase(serverUrl, workspace) {
  const base = String(serverUrl || "https://artificialpersona.org").replace(/\/+$/, "");
  return workspace ? `${base}/api/v1/workspaces/${encodeSeg(workspace)}` : `${base}/api/v1/workspaces/personal`;
}

async function cloudJson(fetcher, url, token, method = "GET", body) {
  const res = await fetcher(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || json?.error || `HTTP ${res.status}`;
    throw new Error(`Cloud sync failed (${method} ${url}): ${msg}`);
  }
  return json;
}

function ensureSkillFrontmatter(name, markdown, description = "") {
  const trimmed = String(markdown || "").replace(/\r\n?/g, "\n");
  if (/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/.test(trimmed)) {
    const fmMatch = trimmed.match(/^---\s*\n([\s\S]*?)\n---\s*(\n[\s\S]*)?$/);
    if (fmMatch && /(?:^|\n)name\s*:/i.test(fmMatch[1]) && /(?:^|\n)description\s*:/i.test(fmMatch[1])) {
      return trimmed;
    }
  }
  const safeName = String(name || "skill").replace(/[\r\n:]/g, " ").trim();
  const safeDesc = (String(description || "").trim() || `Synced skill ${safeName}`).replace(/[\r\n]/g, " ");
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${trimmed}`;
}

function readFullTextFile(store, slug, filePath) {
  let offset = 1;
  const chunks = [];
  for (let i = 0; i < 40; i++) {
    const page = store.readFile(slug, { path: filePath, offset, limit: 500 });
    if (!page || page.binary) return null;
    chunks.push(page.content ?? "");
    if (!page.nextOffset) break;
    offset = page.nextOffset;
  }
  return chunks.join("\n");
}

/**
 * Builds a declarative Artificial Persona manifest from a local persona folder and applies it
 * via `/api/v1/plan` + `/api/v1/apply`, plus syncs private memory notes.
 */
export async function pushPersonaToCloud(
  store,
  slug,
  {
    server = "https://artificialpersona.org",
    token,
    workspace = null,
    remoteSlug = slug,
    includeMemory = true,
    dryRun = false,
    fetcher = fetch,
  } = {}
) {
  if (!token) throw new Error("A cloud API token is required (--token or AP_CLOUD_TOKEN).");
  const meta = store.requirePersona(slug);
  const agentsMd = store.readInstructions(slug);
  const skills = store.listSkills(slug).map((s) => ({
    name: s.name,
    markdown: store.loadSkill(slug, s.name)?.markdown ?? "",
  }));
  const listing = store.listFiles(slug);
  const fileEntries = Array.isArray(listing) ? listing : listing?.entries ?? [];
  const files = fileEntries
    .filter((f) => f.kind === "file" && (f.sizeBytes ?? 0) <= 250_000)
    .map((f) => {
      const content = readFullTextFile(store, slug, f.path);
      return content !== null ? { path: f.path.startsWith("/") ? f.path : `/${f.path}`, content } : null;
    })
    .filter(Boolean);

  const manifest = {
    version: 1,
    ...(workspace ? { team: workspace } : {}),
    personas: [
      {
        slug: remoteSlug,
        displayName: meta.displayName,
        ...(agentsMd ? { instructions: agentsMd } : {}),
        ...(skills.length ? { skills } : {}),
        ...(files.length ? { files } : {}),
      },
    ],
  };

  const base = String(server).replace(/\/+$/, "");
  const plan = await cloudJson(fetcher, `${base}/api/v1/plan`, token, "POST", { manifest });
  if (dryRun) {
    return {
      dryRun: true,
      planId: plan.planId,
      operations: plan.total ?? plan.operations?.length ?? 0,
      skillsCount: skills.length,
      filesCount: files.length,
    };
  }

  let applied = null;
  if ((plan.total ?? plan.operations?.length ?? 0) > 0) {
    applied = await cloudJson(fetcher, `${base}/api/v1/apply`, token, "POST", {
      manifest,
      planId: plan.planId,
    });
  }

  let notesPushed = 0;
  if (includeMemory) {
    const notes = store.listNotes(slug);
    const memEndpoint = `${apiBase(server, workspace)}/personas/${encodeSeg(remoteSlug)}/memories`;
    for (const note of notes) {
      await cloudJson(fetcher, memEndpoint, token, "POST", {
        text: note.text,
        topic: note.topic || undefined,
        key: note.key || undefined,
        pinned: Boolean(note.pinned),
      });
      notesPushed += 1;
    }
  }

  return {
    dryRun: false,
    planId: plan.planId,
    applied,
    skillsCount: skills.length,
    filesCount: files.length,
    notesPushed,
  };
}

/**
 * Pulls a persona's AGENTS.md, skills, text files, and memories from Artificial Persona Cloud
 * into a local MIT persona folder.
 */
export async function pullPersonaFromCloud(
  store,
  slug,
  {
    server = "https://artificialpersona.org",
    token,
    workspace = null,
    remoteSlug = slug,
    fetcher = fetch,
  } = {}
) {
  if (!token) throw new Error("A cloud API token is required (--token or AP_CLOUD_TOKEN).");
  const wsBase = apiBase(server, workspace);
  const pBase = `${wsBase}/personas/${encodeSeg(remoteSlug)}`;

  if (!store.exists(slug)) {
    store.createPersona({ slug, displayName: slug });
  }

  // 1. Standing instructions
  let instructionsPulled = false;
  try {
    const inst = await cloudJson(fetcher, `${pBase}/instructions`, token);
    const content = typeof inst?.content === "string" ? inst.content : typeof inst?.markdown === "string" ? inst.markdown : "";
    if (content.trim()) {
      store.writeInstructions(slug, content);
      instructionsPulled = true;
    }
  } catch (err) {
    if (isStoreError(err)) throw err;
    // Persona may not have AGENTS.md yet.
  }

  // 2. Skills
  let skillsPulled = 0;
  try {
    const list = await cloudJson(fetcher, `${pBase}/skills`, token);
    for (const s of list?.skills ?? list?.items ?? []) {
      const name = s.name ?? s.skillName;
      if (!name) continue;
      const content = typeof s.content === "string" ? s.content : typeof s.markdown === "string" ? s.markdown : null;
      if (content) {
        store.writeSkill(slug, {
          name,
          markdown: ensureSkillFrontmatter(name, content, s.description || ""),
        });
        skillsPulled += 1;
      }
    }
  } catch (err) {
    if (isStoreError(err)) throw err;
    // Ignore if skills unavailable
  }

  // 3. Memories
  let notesPulled = 0;
  try {
    const mems = await cloudJson(fetcher, `${pBase}/memories`, token);
    for (const m of mems?.memories ?? mems?.items ?? mems?.notes ?? []) {
      if (typeof m?.text === "string" && m.text.trim()) {
        store.saveNote(slug, {
          text: m.text,
          topic: typeof m.topic === "string" ? m.topic : "",
          key: typeof m.key === "string" ? m.key : undefined,
          pinned: Boolean(m.pinned),
        });
        notesPulled += 1;
      }
    }
  } catch (err) {
    if (isStoreError(err)) throw err;
    // Ignore if memories unavailable
  }

  return { instructionsPulled, skillsPulled, notesPulled };
}
