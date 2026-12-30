/**
 * Local Edition <-> Artificial Persona Cloud sync (`ap-local push` / `ap-local pull`).
 * Self-contained MIT module (zero imports outside `local/`).
 *
 * Uses the standard Artificial Persona Admin REST API (`/api/v1`) or Runtime API with an explicit
 * token (`--token` or `AP_CLOUD_TOKEN`), keeping zero secrets stored in the project directory.
 */

import { isProbablyText } from "./fs-safe.mjs";
import { steeringWriter } from "./portable.mjs";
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
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || (typeof json?.error === "string" && json.error) || `HTTP ${res.status}`;
    throw Object.assign(new Error(`Cloud sync failed (${method} ${url}): ${msg}`), { answer: json?.error });
  }
  // A proxy or a wrong --server can answer 200 with a web page.
  if (json === undefined) throw new Error(`Cloud sync failed (${method} ${url}): the answer is not JSON.`);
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

/** The largest file a manifest takes. */
const MAX_PUSH_BYTES = 250_000;

/** The files a manifest can hold, and the others with the reason. */
function filesToPush(store, slug) {
  const files = [];
  const skipped = [];
  for (const f of store.allFiles(slug)) {
    if (f.sizeBytes > MAX_PUSH_BYTES) {
      skipped.push({ path: f.path, reason: "larger than 250 KB: upload it in the dashboard" });
      continue;
    }
    const bytes = store.readFileBytes(slug, f.path);
    if (isProbablyText(bytes)) files.push({ path: f.path, content: bytes.toString("utf8").replace(/\r\n?/g, "\n") });
    else skipped.push({ path: f.path, reason: "not a text file: upload it in the dashboard" });
  }
  return { files, skipped };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs a plan to its end. The cloud makes a limited number of changes per call and says when to go on. */
async function applyPlan(fetcher, url, token, { manifest, planId, approvalIds, wait }) {
  const total = { applied: 0, remaining: 0, approvals: [] };
  for (let next = planId; next; ) {
    let res;
    try {
      res = await cloudJson(fetcher, url, token, "POST", { manifest, planId: next, ...(approvalIds ? { approvalIds } : {}) });
    } catch (err) {
      if (err.answer?.code !== "approval_required" || !err.answer.details?.approvals) throw err;
      res = err.answer.details;
    }
    total.applied += res?.applied ?? 0;
    total.remaining = res?.remaining ?? 0;
    // What waits for the owner is left. Asking again wouldn't change that.
    total.approvals = res?.approvals ?? [];
    const goesOn = res?.complete === false && !total.approvals.length && (res.applied > 0 || res.retryAfterSeconds);
    if (goesOn && res.retryAfterSeconds) await wait(Math.min(res.retryAfterSeconds, 120) * 1000);
    next = goesOn ? res.nextPlanId : null;
  }
  if (total.approvals.length) total.remaining = 0;
  return total;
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
    approvalId = null,
    fetcher = fetch,
    wait = pause,
  } = {}
) {
  if (!token) throw new Error("A cloud API token is required (--token or AP_CLOUD_TOKEN).");
  const meta = store.requirePersona(slug);
  const agentsMd = store.readInstructions(slug);
  const { files, skipped } = filesToPush(store, slug);
  const skills = store.listSkills(slug).map((s) => {
    const { markdown, companions } = store.loadSkill(slug, s.name);
    for (const c of companions) skipped.push({ path: c.path, reason: "only SKILL.md is pushed, not a skill's other files" });
    return { name: s.name, markdown };
  });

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
  for (const b of plan.blocked ?? []) skipped.push({ path: b.target, reason: b.reason });
  const operations = plan.total ?? plan.operations?.length ?? 0;
  if (dryRun) {
    return {
      dryRun: true,
      planId: plan.planId,
      operations,
      skillsCount: skills.length,
      filesCount: files.length,
      approvals: [],
      skipped,
    };
  }

  const { applied, remaining, approvals } = operations
    ? await applyPlan(fetcher, `${base}/api/v1/apply`, token, {
        manifest,
        planId: plan.planId,
        approvalIds: approvalId ? { [remoteSlug]: approvalId } : null,
        wait,
      })
    : { applied: 0, remaining: 0, approvals: [] };

  let notesPushed = 0;
  if (includeMemory) {
    const notes = store.listNotes(slug);
    const memEndpoint = `${apiBase(server, workspace)}/personas/${encodeSeg(remoteSlug)}/memories`;
    for (const note of notes) {
      await cloudJson(fetcher, memEndpoint, token, "POST", {
        text: note.text,
        topic: note.topic || undefined,
        key: note.key || undefined,
        kind: note.kind || undefined,
        pinned: Boolean(note.pinned),
        // A note that ends here must not stay forever there.
        ...(note.expiresAt ? { days: Math.min(365, Math.max(1, Math.ceil((note.expiresAt - Date.now()) / 86_400_000))) } : {}),
      });
      notesPushed += 1;
    }
  }

  return {
    dryRun: false,
    planId: plan.planId,
    applied,
    remaining,
    approvals,
    skillsCount: skills.length,
    filesCount: files.length,
    notesPushed,
    skipped,
  };
}

/** Reads a whole text file, which the cloud answers in pages. Returns null if it can't be had complete. */
async function cloudText(fetcher, pBase, token, filePath) {
  const parts = [];
  for (let offset = 1; offset; ) {
    const page = await cloudJson(fetcher, `${pBase}/files/content?path=${encodeURIComponent(filePath)}&offset=${offset}`, token);
    // Large files come as a link, and a line longer than a page is cut.
    if (typeof page?.content !== "string" || (page.truncated && page.endLine === page.startLine)) return null;
    parts.push(page.content);
    offset = page.nextOffset;
  }
  return `${parts.join("\n")}\n`;
}

async function cloudSkills(fetcher, pBase, token, skipped) {
  const skills = [];
  const list = await cloudJson(fetcher, `${pBase}/skills`, token);
  for (const s of list?.skills ?? []) {
    const name = /^\/skills\/(.+)\/SKILL\.md$/i.exec(s.fullPath ?? "")?.[1];
    if (!name) {
      skipped.push({ path: s.fullPath ?? "a skill", reason: "not in a folder under /skills" });
      continue;
    }
    if (s.companionFilesCount > 0) {
      skipped.push({ path: `/skills/${name}`, reason: `only SKILL.md is pulled, not the skill's ${s.companionFilesCount} other file(s)` });
    }
    const markdown = await cloudText(fetcher, pBase, token, s.fullPath);
    if (markdown === null) skipped.push({ path: s.fullPath, reason: "too large to pull" });
    else skills.push({ name, markdown: ensureSkillFrontmatter(s.skillName || name, markdown, s.skillDescription || "") });
  }
  return skills;
}

/**
 * Pulls a persona's AGENTS.md, skills, and memories from Artificial Persona Cloud into a local
 * persona folder. Everything is fetched before the first write, so a wrong token, a wrong name
 * or a lost connection changes nothing.
 *
 * In a persona that exists here already, AGENTS.md and skills wait for the owner unless the cloud copy is trusted.
 */
export async function pullPersonaFromCloud(
  store,
  slug,
  {
    server = "https://artificialpersona.org",
    token,
    workspace = null,
    remoteSlug = slug,
    dryRun = false,
    trust = false,
    fetcher = fetch,
  } = {}
) {
  if (!token) throw new Error("A cloud API token is required (--token or AP_CLOUD_TOKEN).");
  const pBase = `${apiBase(server, workspace)}/personas/${encodeSeg(remoteSlug)}`;
  const skipped = [];
  const instructions = (await cloudJson(fetcher, `${pBase}/instructions`, token))?.markdown ?? "";
  const skills = await cloudSkills(fetcher, pBase, token, skipped);
  const { notes = [] } = (await cloudJson(fetcher, `${pBase}/memories`, token)) ?? {};

  const isNew = !store.exists(slug);
  const mine = new Map(isNew ? [] : store.listSkills(slug).map((s) => [s.name, store.loadSkill(slug, s.name).markdown]));
  const replaces = skills.filter((s) => mine.has(s.name) && mine.get(s.name) !== s.markdown).map((s) => `skill ${s.name}`);
  if (!isNew && instructions.trim() && store.readInstructions(slug) !== instructions) replaces.unshift("AGENTS.md");
  if (dryRun) {
    return { dryRun, instructionsPulled: Boolean(instructions.trim()), skillsPulled: skills.length, notesPulled: notes.length, replaces, skipped };
  }

  if (isNew) store.createPersona({ slug, displayName: slug });
  const trusted = trust || isNew;
  const write = steeringWriter(store, slug, { trust: trusted, from: "pull" });
  const instructionsPulled = Boolean(instructions.trim()) && write.instructions(instructions);

  /** One skill or note that can't be kept must not stop the others. */
  const saveEach = (items, nameOf, save) => {
    let saved = 0;
    for (const item of items) {
      try {
        if (save(item)) saved += 1;
      } catch (err) {
        if (isStoreError(err)) throw err;
        skipped.push({ path: nameOf(item), reason: err.message });
      }
    }
    return saved;
  };
  const skillsPulled = saveEach(skills, (s) => `/skills/${s.name}/SKILL.md`, (s) => write.skill(s));
  // A note without a key has nothing but its text to tell that it was pulled before.
  const known = new Set(store.listNotes(slug).filter((n) => !n.key).map((n) => n.text));
  const newNotes = notes.filter((n) => n?.key || !known.has(String(n?.text ?? "").trim()));
  const notesPulled = saveEach(newNotes, (n) => `note ${n?.key || n?.id || ""}`.trim(), (n) =>
    store.saveNote(slug, {
      text: n.text,
      topic: typeof n.topic === "string" ? n.topic : "",
      kind: n.kind ?? undefined,
      key: typeof n.key === "string" ? n.key : undefined,
      pinned: Boolean(n.pinned),
      expiresAt: n.expiresAt ?? null,
      approved: trusted,
    })
  );

  return { dryRun, instructionsPulled, skillsPulled, notesPulled, replaces, waiting: write.waiting, skipped };
}
