import { showHidden } from "./frame.js";
import { filterNotes, filterSkills } from "./search.js";

const state = {
  personas: [],
  activeSlug: null,
  activeTab: "instructions",
  connectData: null,
  tokenRevealed: false,
  activeSkill: null,
  activeFile: null,
  savedInstructions: "",
  notes: [],
  skills: [],
  waitingNotes: [],
};

const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(message, isError = false) {
  const el = $("toast");
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), Math.max(3500, message.length * 60));
}

// Kept in this page's own storage and not in a cookie: a browser sends its cookies for 127.0.0.1 to every port,
// so to any other program that serves a page on this computer.
const KEY = "ap_local_key";

async function request(url, opts = {}) {
  const key = localStorage.getItem(KEY);
  const headers = {
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
    ...(opts.body ? { "Content-Type": "application/json" } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(url, { ...opts, headers });
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}));
    if (res.status === 401) showSignIn(key ? "This browser is no longer signed in." : "");
    throw Object.assign(new Error(error || `Request failed (${res.status})`), { status: res.status });
  }
  return res;
}

async function api(url, opts) {
  return (await request(url, opts)).json().catch(() => ({}));
}

function showSignIn(reason) {
  localStorage.removeItem(KEY);
  $("sign-in-reason").textContent = reason;
  $("sign-in").classList.remove("hidden");
  $("shell").classList.add("hidden");
}

/** Opens the dashboard, with the code from the link that ap-local printed if there is one. */
async function start() {
  const code = new URLSearchParams(location.hash.slice(1)).get("code");
  let reason = "";
  if (code) {
    history.replaceState(null, "", location.pathname);
    const res = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) localStorage.setItem(KEY, data.token);
    else reason = data.error || `Request failed (${res.status})`;
  }
  try {
    await loadPersonas();
  } catch (err) {
    // An old link doesn't matter to a browser that is signed in already.
    if (err.status === 401) {
      if (reason) $("sign-in-reason").textContent = reason;
      return;
    }
    showToast(err.message, true);
  }
  $("sign-in").classList.add("hidden");
  $("shell").classList.remove("hidden");
}

async function download(what, filename) {
  try {
    const blob = await (await request(`/api/personas/${encodeURIComponent(state.activeSlug)}/${what}`)).blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${label}.`);
  } catch {
    showToast("Clipboard unavailable.", true);
  }
}

function renderPersonaList() {
  const nav = $("persona-list");
  nav.replaceChildren();
  for (const p of state.personas) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `persona-item${p.slug === state.activeSlug ? " active" : ""}`;
    const nameEl = document.createElement("div");
    nameEl.textContent = p.displayName;
    const slugEl = document.createElement("div");
    slugEl.className = "slug";
    slugEl.textContent = p.slug;
    btn.append(nameEl, slugEl);
    btn.addEventListener("click", () => selectPersona(p.slug));
    nav.appendChild(btn);
  }
}

async function loadPersonas(preferredSlug = null) {
  const { personas } = await api("/api/personas");
  state.personas = personas;
  const target =
    (preferredSlug && personas.some((p) => p.slug === preferredSlug) && preferredSlug) ||
    (state.activeSlug && personas.some((p) => p.slug === state.activeSlug) && state.activeSlug) ||
    personas[0]?.slug ||
    null;

  if (!target) resetFilters();
  state.activeSlug = target;
  renderPersonaList();
  if (target) {
    await selectPersona(target);
  } else {
    $("persona-title").textContent = "No personas yet";
    $("persona-meta").textContent = "Create your first persona from the sidebar.";
  }
}

function resetFilters() {
  state.notes = [];
  state.skills = [];
  state.waitingNotes = [];
  $("notes-search").value = "";
  $("skills-search").value = "";
  $("notes-list").replaceChildren();
  $("skills-list").replaceChildren();
  $("skill-name").value = "";
  $("skill-editor").value = "";
  $("notes-waiting").classList.add("hidden");
}

async function selectPersona(slug) {
  resetFilters();
  state.activeSlug = slug;
  state.tokenRevealed = false;
  state.activeSkill = null;
  state.activeFile = null;
  renderPersonaList();

  const p = state.personas.find((x) => x.slug === slug);
  $("persona-title").textContent = p ? p.displayName : slug;
  const stats = p?.stats;
  $("persona-meta").textContent = stats
    ? `${slug} · ${stats.notesError ? "notes can’t be read" : `${stats.notesCount} notes`} · ${stats.skillsCount} skills · ${stats.filesCount} files`
    : slug;

  await loadProposals().catch((err) => showToast(err.message, true));
  await refreshActiveTab();
}

async function loadProposals() {
  const slug = state.activeSlug;
  $("proposals").classList.add("hidden");
  const { proposals } = await api(`/api/personas/${encodeURIComponent(slug)}/proposals`);
  if (slug !== state.activeSlug) return;
  const list = $("proposals-list");
  list.replaceChildren(...proposals.map((p) => proposalCard(slug, p)));
  $("proposals").classList.toggle("hidden", proposals.length === 0);
}

function proposalCard(slug, p) {
  const card = document.createElement("div");
  card.className = "stack";

  const title = document.createElement("strong");
  title.textContent = p.title;
  const from = document.createElement("span");
  from.className = "muted small";
  from.textContent = { import: "From an archive you imported.", pull: "Pulled from Artificial Persona Cloud." }[p.from] || "An app asked for this.";
  const diff = document.createElement("pre");
  diff.className = "snippet diff";
  diff.tabIndex = 0;
  diff.setAttribute("aria-label", `Proposed change to ${p.title}`);
  for (const line of p.diff) {
    const row = document.createElement("span");
    if (line.op === "+") row.className = "diff-add";
    if (line.op === "-") row.className = "diff-del";
    row.textContent = `${line.op} ${showHidden(line.text)}\n`;
    diff.appendChild(row);
  }

  const actions = document.createElement("div");
  actions.className = "row-actions";
  const button = (label, className, decision) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.textContent = label;
    btn.addEventListener("click", () => decide(slug, p, decision).catch((err) => showToast(err.message, true)));
    return btn;
  };
  if (!p.outdated) actions.append(button("Approve", "btn btn-primary btn-sm", "approve"));
  actions.append(button("Reject", "btn btn-sm", "reject"));
  if (p.outdated) {
    const note = document.createElement("span");
    note.className = "muted small";
    note.textContent = "The file changed after this was proposed. Reject it, then have it proposed again.";
    actions.append(note);
  }

  card.append(title, from, diff, actions);
  return card;
}

async function decide(slug, proposal, decision) {
  const isInstructions = proposal.type === "instructions";
  if (decision === "approve" && isInstructions && $("agents-editor").value !== state.savedInstructions) {
    throw new Error("Save your own edit of AGENTS.md first, or reload the page to drop it.");
  }
  try {
    await api(`/api/personas/${encodeURIComponent(slug)}/proposals/${encodeURIComponent(proposal.id)}/${decision}`, {
      method: "POST",
    });
    showToast(`${proposal.title}: ${decision === "approve" ? "approved" : "rejected"}.`);
  } finally {
    await loadProposals();
  }
  if (decision !== "approve") return;
  if (isInstructions) await loadInstructions();
  else if (state.activeTab === "skills") await loadSkills();
}

async function refreshActiveTab() {
  if (!state.activeSlug) return;
  if (state.activeTab === "instructions") await loadInstructions();
  else if (state.activeTab === "notes") await loadNotes();
  else if (state.activeTab === "skills") await loadSkills();
  else if (state.activeTab === "files") await loadFiles();
  else if (state.activeTab === "trash") await loadTrash();
  else if (state.activeTab === "connect") await loadConnect();
}

const personaUrl = (what) => `/api/personas/${encodeURIComponent(state.activeSlug)}/${what}`;

async function approveNotes(notes) {
  const shown = notes.map(({ id, revision }) => ({ id, revision }));
  const { approved } = await api(personaUrl("notes/approve"), { method: "POST", body: JSON.stringify({ notes: shown }) });
  showToast(
    approved === shown.length
      ? `Approved ${approved} ${approved === 1 ? "note" : "notes"}.`
      : `Approved ${approved} of ${shown.length}. The others changed in the meantime: read them again.`,
    approved !== shown.length
  );
  await loadNotes();
}

async function loadTrash() {
  const slug = state.activeSlug;
  const { entries } = await api(personaUrl("trash"));
  if (slug !== state.activeSlug) return;
  $("btn-empty-trash").disabled = entries.length === 0;
  const empty = document.createElement("div");
  empty.className = "muted small";
  empty.textContent = "The trash is empty.";
  $("trash-list").replaceChildren(...(entries.length ? entries.map(trashCard) : [empty]));
}

function trashCard(entry) {
  const card = document.createElement("div");
  card.className = "note-card";
  const what = document.createElement("div");
  const name = document.createElement("div");
  name.className = "trash-name";
  name.textContent = entry.path;
  const when = document.createElement("div");
  when.className = "muted small";
  const area = { files: entry.folder ? "Folder" : "File", skills: "Skill", notes: "Note", instructions: "Instructions" }[entry.area];
  const date = (ms) => new Date(ms).toLocaleString();
  when.textContent = `${area}, ${entry.reason} ${date(entry.deletedAt)}. Removed for good ${date(entry.expiresAt)}.`;
  what.append(name, when);

  const restore = document.createElement("button");
  restore.type = "button";
  restore.className = "btn btn-sm";
  restore.textContent = "Restore";
  restore.setAttribute("aria-label", `Restore ${entry.path}`);
  restore.addEventListener("click", async () => {
    try {
      await api(personaUrl(`trash/${encodeURIComponent(entry.id)}/restore`), { method: "POST" });
      showToast(`Restored ${entry.path}.`);
    } catch (err) {
      showToast(err.message, true);
    }
    await loadTrash().catch((err) => showToast(err.message, true));
  });
  card.append(what, restore);
  return card;
}

async function loadInstructions() {
  const { markdown } = await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/instructions`);
  $("agents-editor").value = markdown || "";
  state.savedInstructions = $("agents-editor").value;
  $("agents-chars").textContent = `${(markdown || "").length} chars`;
}

async function saveInstructions() {
  if (!state.activeSlug) return;
  const markdown = $("agents-editor").value;
  await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/instructions`, {
    method: "PUT",
    body: JSON.stringify({ markdown }),
  });
  state.savedInstructions = markdown;
  $("agents-chars").textContent = `${markdown.length} chars`;
  showToast("Saved AGENTS.md.");
  await loadProposals();
}

async function loadNotes() {
  const slug = state.activeSlug;
  const { notes } = await api(personaUrl("notes"));
  if (slug !== state.activeSlug) return;
  state.notes = notes;
  renderNotes();
}

function renderNotes() {
  const q = $("notes-search").value.trim();
  const notes = filterNotes(state.notes, q);
  const list = $("notes-list");
  list.replaceChildren();
  state.waitingNotes = notes.filter((n) => !n.approved);
  const waiting = state.waitingNotes.length;
  $("notes-waiting").classList.toggle("hidden", waiting === 0);
  $("notes-waiting-text").textContent =
    `${waiting} ${waiting === 1 ? "note" : "notes"} saved by apps or imported. ` +
    "Apps find these only when they search. Approve the ones every app should see when a chat starts.";

  if (notes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted small";
    empty.textContent = q ? "No matching notes." : "No saved notes yet.";
    list.appendChild(empty);
    return;
  }

  for (const n of notes) {
    const card = document.createElement("div");
    card.className = "note-card";

    const body = document.createElement("div");
    const badges = document.createElement("div");
    badges.className = "note-badges";
    if (!n.approved) {
      const b = document.createElement("span");
      b.className = "badge badge-pin";
      b.textContent = "not approved";
      badges.appendChild(b);
    }
    if (n.pinned) {
      const b = document.createElement("span");
      b.className = "badge badge-pin";
      b.textContent = "pinned";
      badges.appendChild(b);
    }
    for (const val of [n.kind, n.topic, n.key].filter(Boolean)) {
      const b = document.createElement("span");
      b.className = "badge";
      b.textContent = val;
      badges.appendChild(b);
    }
    const textEl = document.createElement("div");
    textEl.textContent = showHidden(n.text);
    body.append(badges, textEl);

    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn btn-sm btn-danger";
    del.textContent = "Delete";
    del.addEventListener("click", async () => {
      try {
        await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/notes/${encodeURIComponent(n.id)}`, {
          method: "DELETE",
        });
        showToast("Note moved to the trash.");
        await loadNotes();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    const actions = document.createElement("div");
    actions.className = "row-actions";
    if (n.lastApproved) {
      const label = document.createElement("div");
      label.className = "muted small note-approved";
      label.textContent = "An app changed this note. Until you approve the change, apps see your approved text when a chat starts:";
      const old = document.createElement("div");
      old.textContent = showHidden(n.lastApproved.text);
      body.append(label, old);
      const keep = document.createElement("button");
      keep.type = "button";
      keep.className = "btn btn-sm";
      keep.textContent = "Keep old";
      keep.addEventListener("click", async () => {
        try {
          await api(personaUrl("notes/keep"), { method: "POST", body: JSON.stringify({ id: n.id, revision: n.revision }) });
          showToast("Kept the text you approved.");
        } catch (err) {
          showToast(err.message, true);
        }
        await loadNotes().catch((err) => showToast(err.message, true));
      });
      actions.append(keep);
    }
    if (!n.approved) {
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "btn btn-sm";
      ok.textContent = "Approve";
      ok.addEventListener("click", () => approveNotes([n]).catch((err) => showToast(err.message, true)));
      actions.append(ok);
    }
    actions.append(del);
    card.append(body, actions);
    list.appendChild(card);
  }
}

async function loadSkills() {
  const slug = state.activeSlug;
  const { skills } = await api(personaUrl("skills"));
  if (slug !== state.activeSlug) return;
  state.skills = skills;
  const shown = renderSkills();
  if (state.activeSkill && skills.some((s) => s.name === state.activeSkill)) {
    await openSkill(state.activeSkill);
  } else if (shown[0]) {
    await openSkill(shown[0].name);
  } else {
    $("skill-name").value = "";
    $("skill-editor").value = "";
  }
}

// Filtering the list must not reopen a skill and overwrite an unsaved edit.
function renderSkills() {
  const q = $("skills-search").value.trim();
  const skills = filterSkills(state.skills, q);
  const list = $("skills-list");
  list.replaceChildren();
  if (skills.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted small";
    empty.textContent = q ? "No matching skills." : "No skills yet.";
    list.appendChild(empty);
  }
  for (const s of skills) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `list-item${s.name === state.activeSkill ? " active" : ""}`;
    btn.textContent = s.name;
    btn.addEventListener("click", () => openSkill(s.name));
    list.appendChild(btn);
  }
  return skills;
}

async function openSkill(name) {
  const slug = state.activeSlug;
  state.activeSkill = name;
  const { skill } = await api(
    `/api/personas/${encodeURIComponent(state.activeSlug)}/skills/item?name=${encodeURIComponent(name)}`
  );
  if (slug !== state.activeSlug || name !== state.activeSkill) return;
  $("skill-name").value = skill.name;
  $("skill-editor").value = skill.markdown;
  for (const el of $("skills-list").querySelectorAll(".list-item")) {
    el.classList.toggle("active", el.textContent === name);
  }
}

async function loadFiles() {
  const { entries } = await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/files`);
  const files = entries.filter((e) => e.kind === "file");
  const list = $("files-list");
  list.replaceChildren();
  if (files.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted small";
    empty.textContent = "No files yet.";
    list.appendChild(empty);
  }
  for (const f of files) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `list-item${f.path === state.activeFile ? " active" : ""}`;
    btn.textContent = f.path;
    btn.addEventListener("click", () => openFile(f.path));
    list.appendChild(btn);
  }
  if (state.activeFile && files.some((f) => f.path === state.activeFile)) {
    await openFile(state.activeFile);
  } else if (files[0]) {
    await openFile(files[0].path);
  } else {
    $("file-path").value = "";
    $("file-editor").value = "";
  }
}

async function openFile(filePath) {
  state.activeFile = filePath;
  const data = await api(
    `/api/personas/${encodeURIComponent(state.activeSlug)}/files/content?path=${encodeURIComponent(filePath)}`
  );
  $("file-path").value = data.path;
  $("file-editor").value = data.binary ? `[Binary file: ${data.mimeType}, ${data.sizeBytes} bytes]` : data.content;
  $("file-editor").readOnly = Boolean(data.binary);
  for (const el of $("files-list").querySelectorAll(".list-item")) {
    el.classList.toggle("active", el.textContent === filePath);
  }
}

function renderConnect() {
  const d = state.connectData;
  if (!d) return;
  $("connect-url").textContent = d.snippets.url;
  $("connect-token").textContent = state.tokenRevealed ? d.token : "••••••••••••••••••••••••";
  $("btn-toggle-token").textContent = state.tokenRevealed ? "Hide" : "Reveal";
  $("connect-cli").textContent = `ap-local link ${d.slug}`;

  const mask = (obj) =>
    JSON.stringify(obj, null, 2).replaceAll(
      d.token,
      state.tokenRevealed ? d.token : "<YOUR_PERSONA_TOKEN>"
    );

  $("snippet-claudeCode").textContent = mask(d.snippets.claudeCode);
  $("snippet-cursor").textContent = mask(d.snippets.cursor);
  $("snippet-vscode").textContent = mask(d.snippets.vscode);
  $("snippet-codexToml").textContent = d.snippets.codexToml;
}

async function loadConnect() {
  state.connectData = await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/connect`);
  renderConnect();
}

// Event bindings
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", async () => {
    state.activeTab = tab.dataset.tab;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".panel").forEach((p) => {
      p.classList.toggle("hidden", p.id !== `tab-${state.activeTab}`);
    });
    await refreshActiveTab().catch((err) => showToast(err.message, true));
  });
});

$("btn-new-persona").addEventListener("click", () => {
  $("new-persona-form").classList.toggle("hidden");
});
$("btn-cancel-persona").addEventListener("click", () => {
  $("new-persona-form").classList.add("hidden");
});
$("new-persona-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const { persona } = await api("/api/personas", {
      method: "POST",
      body: JSON.stringify({
        slug: fd.get("slug"),
        displayName: fd.get("displayName"),
        tagline: fd.get("tagline"),
      }),
    });
    e.target.reset();
    $("new-persona-form").classList.add("hidden");
    showToast(`Created persona "${persona.slug}".`);
    await loadPersonas(persona.slug);
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-delete-persona").addEventListener("click", async () => {
  if (!state.activeSlug) return;
  if (!confirm(`Permanently delete local persona "${state.activeSlug}" and all of its files?`)) return;
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}`, { method: "DELETE" });
    showToast(`Deleted "${state.activeSlug}".`);
    state.activeSlug = null;
    await loadPersonas();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("agents-editor").addEventListener("input", () => {
  $("agents-chars").textContent = `${$("agents-editor").value.length} chars`;
});
$("agents-editor").addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveInstructions().catch((err) => showToast(err.message, true));
  }
});
$("btn-save-agents").addEventListener("click", () => {
  saveInstructions().catch((err) => showToast(err.message, true));
});

$("notes-search").addEventListener("input", renderNotes);
$("skills-search").addEventListener("input", renderSkills);

$("note-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.activeSlug) return;
  const fd = new FormData(e.target);
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/notes`, {
      method: "POST",
      body: JSON.stringify({
        kind: fd.get("kind"),
        topic: fd.get("topic") || "general",
        key: fd.get("key") || null,
        text: fd.get("text"),
        pinned: fd.get("pinned") === "on",
      }),
    });
    e.target.reset();
    showToast("Note saved.");
    await loadNotes();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-approve-notes").addEventListener("click", () => {
  approveNotes(state.waitingNotes).catch((err) => showToast(err.message, true));
});

$("btn-empty-trash").addEventListener("click", async () => {
  if (!confirm("Delete everything in this persona's trash for good?")) return;
  try {
    const { removed } = await api(personaUrl("trash"), { method: "DELETE" });
    showToast(`Deleted ${removed} for good.`);
    await loadTrash();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("input-import-memory").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file || !state.activeSlug) return;
  try {
    const parsed = JSON.parse(await file.text());
    const res = await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/import/memory`, {
      method: "POST",
      body: JSON.stringify(parsed),
    });
    const left = res.skippedDetails ?? [];
    showToast(
      `Imported: ${res.imported} added, ${res.updated} updated, ${res.skipped} skipped, ${res.conflicts ?? 0} conflict(s) not overwritten.` +
        (left.length ? ` Not imported: ${left.slice(0, 3).map((s) => `note ${s.note} (${s.reason})`).join(", ")}${left.length > 3 ? ` and ${left.length - 3} more` : ""}.` : ""),
      left.length > 0
    );
    await loadNotes();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    e.target.value = "";
  }
});

$("btn-new-skill").addEventListener("click", () => {
  state.activeSkill = null;
  $("skill-name").value = "";
  $("skill-editor").value = "---\nname: my-skill\ndescription: Short description of when to use this skill\n---\n\n# My Skill\n";
  $("skill-name").focus();
});

$("btn-save-skill").addEventListener("click", async () => {
  if (!state.activeSlug) return;
  const name = $("skill-name").value.trim();
  const markdown = $("skill-editor").value;
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/skills`, {
      method: "PUT",
      body: JSON.stringify({ name, markdown }),
    });
    state.activeSkill = name;
    showToast(`Saved skill "${name}".`);
    await loadSkills();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-delete-skill").addEventListener("click", async () => {
  const name = $("skill-name").value.trim();
  if (!state.activeSlug || !name) return;
  if (!confirm(`Delete skill "${name}"?`)) return;
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/skills?name=${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    state.activeSkill = null;
    showToast(`Moved skill "${name}" to the trash.`);
    await loadSkills();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-new-file").addEventListener("click", () => {
  state.activeFile = null;
  $("file-path").value = "/notes/example.md";
  $("file-editor").readOnly = false;
  $("file-editor").value = "";
  $("file-path").focus();
});

$("btn-save-file").addEventListener("click", async () => {
  if (!state.activeSlug) return;
  const filePath = $("file-path").value.trim();
  const content = $("file-editor").value;
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/files`, {
      method: "PUT",
      body: JSON.stringify({ path: filePath, content }),
    });
    state.activeFile = filePath.startsWith("/") ? filePath : `/${filePath}`;
    showToast(`Saved ${state.activeFile}.`);
    await loadFiles();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-delete-file").addEventListener("click", async () => {
  const filePath = $("file-path").value.trim();
  if (!state.activeSlug || !filePath) return;
  if (!confirm(`Delete file "${filePath}"?`)) return;
  try {
    await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/files?path=${encodeURIComponent(filePath)}`, {
      method: "DELETE",
    });
    state.activeFile = null;
    showToast(`Moved ${filePath} to the trash.`);
    await loadFiles();
  } catch (err) {
    showToast(err.message, true);
  }
});

$("btn-toggle-token").addEventListener("click", () => {
  state.tokenRevealed = !state.tokenRevealed;
  renderConnect();
});
$("btn-copy-url").addEventListener("click", () => state.connectData && copyText(state.connectData.snippets.url, "endpoint URL"));
$("btn-copy-token").addEventListener("click", () => state.connectData && copyText(state.connectData.token, "bearer token"));
$("btn-copy-cli").addEventListener("click", () => state.connectData && copyText(`ap-local link ${state.connectData.slug}`, "CLI command"));
$("btn-rotate-token").addEventListener("click", async () => {
  if (!state.activeSlug) return;
  if (!confirm("Rotate this persona's bearer token? Existing HTTP connections will need the new token.")) return;
  try {
    state.connectData = await api(`/api/personas/${encodeURIComponent(state.activeSlug)}/token/rotate`, {
      method: "POST",
    });
    state.tokenRevealed = true;
    renderConnect();
    showToast("Rotated bearer token.");
  } catch (err) {
    showToast(err.message, true);
  }
});

document.querySelectorAll(".copy-snippet").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!state.connectData) return;
    const key = btn.dataset.snippet;
    const raw = state.connectData.snippets[key];
    const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
    copyText(text, key);
  });
});

$("btn-export-zip").addEventListener("click", () => state.activeSlug && download("export.zip", `persona-${state.activeSlug}.zip`));
$("btn-export-memory").addEventListener("click", () => state.activeSlug && download("memory.json", `${state.activeSlug}-memory.json`));

// A link opened in a tab that shows the dashboard already only changes what is behind the #.
window.addEventListener("hashchange", start);
start().catch((err) => showToast(err.message, true));
