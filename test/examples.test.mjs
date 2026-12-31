import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { LocalPersonaStore } from "../src/store.mjs";

const EXAMPLES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "examples");

test("starter example personas load into a fresh persona", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ap-local-examples-"));
  try {
    const store = new LocalPersonaStore(dir);
    const names = readdirSync(EXAMPLES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    assert.ok(names.length >= 2);

    for (const slug of names) {
      store.createPersona({ slug });
      const root = path.join(EXAMPLES_DIR, slug);
      store.writeInstructions(slug, readFileSync(path.join(root, "AGENTS.md"), "utf8"));
      for (const skill of readdirSync(path.join(root, "skills"))) {
        store.writeSkill(slug, {
          name: skill,
          markdown: readFileSync(path.join(root, "skills", skill, "SKILL.md"), "utf8"),
        });
      }
      assert.deepEqual(
        store.listSkills(slug).map((skill) => skill.name).sort(),
        readdirSync(path.join(root, "skills")).sort()
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
