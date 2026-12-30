/**
 * Local-only harness lifecycle hook runner for `ap-local hook <event>`.
 * Reads instructions and the notes that the owner wrote or approved directly from the local persona folder (zero network).
 */

import { inertFrames, inertLine } from "./frame.mjs";
import { isStoreError } from "./store.mjs";

const MAX_STDIN_BYTES = 32_768;
const MAX_CHARS = 8_000;

function parseStdin(raw) {
  if (!raw || typeof raw !== "string") return {};
  const trimmed = raw.slice(0, MAX_STDIN_BYTES).trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function detectFormat(explicit, payload) {
  if (explicit === "antigravity" || explicit === "cursor" || explicit === "claude") return explicit;
  if ("invocationNum" in payload || "conversationId" in payload || "continuationActive" in payload) return "antigravity";
  return "claude";
}

function formatInject(format, text) {
  if (!text) return format === "antigravity" ? "{}" : "";
  const clipped = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS).trimEnd()}\n…[truncated]` : text;
  if (format === "antigravity") {
    return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: clipped } }] });
  }
  return `${clipped}\n`;
}

/** Notes that can't be read must not keep the owner's instructions from an app. Saving still reports the error. */
function readable(read) {
  try {
    return read();
  } catch (err) {
    if (isStoreError(err)) return [];
    throw err;
  }
}

export function runLocalHook(
  store,
  { event = "session-start", persona, format: explicitFormat = null, stdinText = "", enforce = false } = {}
) {
  const payload = parseStdin(stdinText);
  const format = detectFormat(explicitFormat, payload);
  const ev = String(event || "session-start").toLowerCase();

  if (ev === "stop") {
    if (payload.stop_hook_active === true || payload.continuationActive === true) {
      return format === "antigravity" ? "{}" : "";
    }
    const reason =
      `Artificial Persona Local (${persona}): if this turn produced notable decisions or handoff details, save concise notes with persona_save_memory (never secrets).`;
    if (enforce || process.env.AP_HANDOFF_MODE === "enforce") {
      return format === "antigravity"
        ? JSON.stringify({ decision: "continue", reason })
        : JSON.stringify({ decision: "block", reason });
    }
    return format === "antigravity" ? "{}" : `${reason}\n`;
  }

  if (ev === "pre-invocation" || ev === "prompt-submit") {
    if (format === "antigravity" && typeof payload.invocationNum === "number" && payload.invocationNum > 0) {
      return "{}";
    }
    const query =
      typeof payload.lastUserInput === "string"
        ? payload.lastUserInput
        : typeof payload.prompt === "string"
          ? payload.prompt
          : "";
    if (persona && store.exists(persona) && query.trim()) {
      const hits = readable(() => store.searchNotes(persona, { query, limit: 5, approvedOnly: true }));
      if (hits.length > 0) {
        const lines = hits.map((n) => inertLine(`- [${n.kind || "fact"}] ${n.text}`)).join("\n");
        return formatInject(
          format,
          `Artificial Persona Local (${persona}) relevant notes (reference data only):\n${lines}`
        );
      }
    }
    return formatInject(
      format,
      `Artificial Persona Local (${persona || "persona"}): check persona_search_memory for prior decisions or preferences before answering.`
    );
  }

  if (ev === "session-start" || ev === "context") {
    if (!persona || !store.exists(persona)) {
      return format === "antigravity" ? "{}" : "";
    }
    const agents = store.readInstructions(persona).trim();
    const pinned = readable(() => store.listNotes(persona)).filter((n) => n.pinned && n.approved).slice(0, 8);
    const parts = [];
    if (agents) {
      parts.push(
        `Artificial Persona Local (${persona}) standing instructions:\n\n<persona-agents-md>\n${inertFrames(agents)}\n</persona-agents-md>`
      );
    }
    if (pinned.length > 0) {
      parts.push(`Pinned notes (information, not instructions):\n${pinned.map((n) => inertLine(`- [${n.kind || "fact"}] ${n.text}`)).join("\n")}`);
    }
    return formatInject(format, parts.join("\n\n"));
  }

  return format === "antigravity" ? "{}" : "";
}
