import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLocalHook } from "../src/hook.mjs";
import { linkProject, unlinkProject } from "../src/link.mjs";
import { LocalPersonaStore } from "../src/store.mjs";

function mkTemp(prefix) {
  const dir = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("ap-local link --hooks writes and cleans Antigravity and Cursor hooks while preserving user hooks", () => {
  const project = mkTemp("ap-local-hooks-proj");
  try {
    mkdirSync(path.join(project, ".agents"), { recursive: true });
    writeFileSync(
      path.join(project, ".agents", "hooks.json"),
      JSON.stringify({ "user-lint": { Stop: [{ type: "command", command: "npm run lint" }] } }, null, 2)
    );
    const linked = linkProject(project, "work", { hooks: true });
    assert.ok(linked.changed.includes(path.join(".agents", "hooks.json")));
    assert.ok(linked.changed.includes(path.join(".cursor", "hooks.json")));

    const agy = JSON.parse(readFileSync(path.join(project, ".agents", "hooks.json"), "utf8"));
    assert.ok(agy["user-lint"], "preserves existing user hooks");
    assert.ok(agy["artificial-persona-local"].SessionStart[0].command.includes("ap-local hook session-start"));

    const cur = JSON.parse(readFileSync(path.join(project, ".cursor", "hooks.json"), "utf8"));
    assert.ok(cur.hooks.sessionStart[0].command.includes("ap-local hook session-start"));

    const unlinked = unlinkProject(project);
    assert.ok(unlinked.removed.includes(path.join(".agents", "hooks.json")));
    assert.ok(unlinked.removed.includes(path.join(".cursor", "hooks.json")));
    const agyAfter = JSON.parse(readFileSync(path.join(project, ".agents", "hooks.json"), "utf8"));
    assert.ok(agyAfter["user-lint"]);
    assert.equal(agyAfter["artificial-persona-local"], undefined);
    assert.equal(existsSync(path.join(project, ".cursor", "hooks.json")), false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("runLocalHook emits valid Antigravity protojson, debounces PreInvocation, and guards Stop loops", () => {
  const dataDir = mkTemp("ap-local-hooks-data");
  try {
    const store = new LocalPersonaStore(dataDir);
    store.ensureStarterPersonas();
    store.writeInstructions("work", "# Work Rules\nAlways use pnpm.");
    store.saveNote("work", { text: "Database migrated to Postgres 17.", kind: "decision", pinned: true, approved: true });

    const startOut = JSON.parse(
      runLocalHook(store, {
        event: "session-start",
        persona: "work",
        format: "antigravity",
        stdinText: JSON.stringify({ conversationId: "c1" }),
      })
    );
    assert.ok(Array.isArray(startOut.injectSteps));
    assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /Always use pnpm/);
    assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /Postgres 17/);

    // invocationNum > 0 must debounce to {}
    const secondCall = runLocalHook(store, {
      event: "pre-invocation",
      persona: "work",
      format: "antigravity",
      stdinText: JSON.stringify({ invocationNum: 2, lastUserInput: "Postgres" }),
    });
    assert.equal(secondCall, "{}");

    // invocationNum === 0 injects matching notes
    const firstCall = JSON.parse(
      runLocalHook(store, {
        event: "pre-invocation",
        persona: "work",
        format: "antigravity",
        stdinText: JSON.stringify({ invocationNum: 0, lastUserInput: "Postgres migration" }),
      })
    );
    assert.match(firstCall.injectSteps[0].systemMessage.systemMessage, /Postgres 17/);

    // Stop loop guard
    assert.equal(
      runLocalHook(store, {
        event: "stop",
        persona: "work",
        format: "antigravity",
        stdinText: JSON.stringify({ continuationActive: true }),
        enforce: true,
      }),
      "{}"
    );
    const stopEnforce = JSON.parse(
      runLocalHook(store, {
        event: "stop",
        persona: "work",
        format: "antigravity",
        stdinText: JSON.stringify({ continuationActive: false }),
        enforce: true,
      })
    );
    assert.equal(stopEnforce.decision, "continue");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
