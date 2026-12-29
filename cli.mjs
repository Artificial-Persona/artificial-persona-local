#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  defaultDataDir,
  loadConfig,
  rotatePersonaToken,
} from "./src/config.mjs";
import { createLocalHttpServer } from "./src/http.mjs";
import { runLocalHook } from "./src/hook.mjs";
import { linkProject, unlinkProject } from "./src/link.mjs";
import { createPersonaMcpServer } from "./src/mcp.mjs";
import {
  exportMemoryJson,
  exportPersonaZip,
  importMemoryJson,
  importPersonaZip,
} from "./src/portable.mjs";
import { pullPersonaFromCloud, pushPersonaToCloud } from "./src/sync.mjs";
import { LocalPersonaStore } from "./src/store.mjs";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-o" && argv[i + 1]) {
      flags.out = argv[++i];
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  console.log(`Artificial Persona Local (@artificial-persona/local)

Local-first MCP server for solo developers. Stores AGENTS.md, SKILL.md skills,
files, and private notes in plain folders on your machine.

Usage:
  ap-local start [options]                 Start localhost Web UI + HTTP MCP server
    --host <addr>                          Bind address (default: 127.0.0.1)
    --port <num>                           Port (default: 4311)
    --data-dir <path>                      Data directory (default: ~/.artificial-persona-local)
    --read-only                            Expose read-only MCP tools only
    --no-auth                              Disable bearer token check (localhost only)
    --allow-instruction-writes             Let apps change AGENTS.md and skills without your approval

  ap-local mcp --persona <slug>            Serve one persona over stdio MCP
    --data-dir <path>                      Data directory
    --read-only                            Expose read-only MCP tools only
    --allow-instruction-writes             Let this app change AGENTS.md and skills without your approval

  ap-local proposals <slug>                Show changes to AGENTS.md and skills that apps asked for
  ap-local approve <slug> <id>             Apply one of them
  ap-local reject <slug> <id>              Discard one of them

  ap-local personas list                   List local personas
  ap-local personas create <slug>          Create a persona (--name, --tagline)
  ap-local personas rm <slug> --yes        Delete a persona and its local files

  ap-local token <slug> [--rotate]         Print (or rotate) a persona's MCP bearer token

  ap-local link <slug> [options]           Write MCP configs (.mcp.json, Cursor, VS Code)
    --dir <path>                           Target project folder (default: current folder)
    --http                                 Use Streamable HTTP with env-var token placeholder
    --url <url>                            Base URL for --http (default: http://127.0.0.1:4311)
    --hooks                                Also write Antigravity (.agents/hooks.json) & Cursor hooks
    --dry-run                              Preview changes without writing files

  ap-local hook <event> --persona <slug>   Run a local harness hook (session-start, pre-invocation,
    --format <antigravity|cursor|claude>   prompt-submit, stop) using local folder instructions/notes

  ap-local unlink [--dir <path>]           Remove local Artificial Persona entries

  ap-local export <slug> [-o FILE]         Export persona as portable ZIP (or --memory-only JSON)
  ap-local import <slug> <FILE>            Import a portable ZIP or memory.json file
  ap-local push <slug> [options]           Sync a local persona to Artificial Persona Cloud
    --server <url>                         Cloud base URL (default: https://artificialpersona.org)
    --token <token>                        Admin API key (or set AP_CLOUD_TOKEN)
    --workspace <id>                       Optional target team workspace ID
    --remote <slug>                        Optional remote persona slug (default: <slug>)
    --dry-run                              Preview cloud sync plan without applying
  ap-local pull <slug> [options]           Pull instructions, skills & notes from Cloud into local folder
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  const dataDir = flags["data-dir"] ? path.resolve(String(flags["data-dir"])) : defaultDataDir();
  const store = new LocalPersonaStore(dataDir);
  store.ensureStarterPersonas();

  switch (command) {
    case "start": {
      const host = typeof flags.host === "string" ? flags.host : DEFAULT_HOST;
      const port = Number(flags.port ?? DEFAULT_PORT);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port "${flags.port}".`);
      }
      const requireAuth = flags["no-auth"] !== true;
      const readOnlyMcp = flags["read-only"] === true;

      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
        console.warn(
          `[ap-local] Warning: binding to ${host}. This edition is intended for local single-user use.`
        );
      }

      const server = createLocalHttpServer(store, {
        host,
        port,
        requireAuth,
        readOnlyMcp,
        allowInstructionWrites: flags["allow-instruction-writes"] === true,
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      const base = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${boundPort}`;

      console.log(`Artificial Persona Local listening on ${base}`);
      console.log(`Data folder: ${dataDir}`);
      console.log(`Web UI:      ${base}`);
      console.log(`MCP routes:`);
      for (const p of store.listPersonas()) {
        console.log(`  - ${p.slug.padEnd(14)} ${base}/p/${p.slug}/mcp`);
      }
      if (requireAuth) {
        console.log(`Run "ap-local token <slug>" or open the Web UI to copy a persona's token.`);
      }

      const shutdown = () => {
        server.close(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return;
    }

    case "mcp": {
      const slug = typeof flags.persona === "string" ? flags.persona : positional[1];
      if (!slug) throw new Error('Specify a persona: "ap-local mcp --persona <slug>".');
      const readOnly = flags["read-only"] === true;
      const mcpServer = createPersonaMcpServer(store, slug, {
        readOnly,
        allowInstructionWrites: flags["allow-instruction-writes"] === true,
      });
      const transport = new StdioServerTransport();
      await mcpServer.connect(transport);
      return;
    }

    case "personas": {
      const sub = positional[1] || "list";
      if (sub === "list") {
        const list = store.listPersonas();
        if (flags.json) {
          console.log(JSON.stringify(list, null, 2));
          return;
        }
        for (const p of list) {
          const s = p.stats;
          console.log(
            `${p.slug.padEnd(18)} ${p.displayName.padEnd(20)} notes:${s?.notesError ? "unreadable" : (s?.notesCount ?? 0)} skills:${s?.skillsCount ?? 0} files:${s?.filesCount ?? 0}`
          );
        }
        return;
      }
      if (sub === "create") {
        const slug = positional[2];
        if (!slug) throw new Error("Usage: ap-local personas create <slug> [--name NAME]");
        const created = store.createPersona({
          slug,
          displayName: typeof flags.name === "string" ? flags.name : slug,
          tagline: typeof flags.tagline === "string" ? flags.tagline : "",
        });
        console.log(`Created persona "${created.slug}" at ${store.personaDir(created.slug)}`);
        return;
      }
      if (sub === "rm" || sub === "delete") {
        const slug = positional[2];
        if (!slug) throw new Error("Usage: ap-local personas rm <slug> --yes");
        if (flags.yes !== true) {
          throw new Error(`Pass --yes to permanently delete local persona "${slug}".`);
        }
        store.deletePersona(slug);
        console.log(`Deleted persona "${slug}".`);
        return;
      }
      throw new Error(`Unknown personas subcommand "${sub}".`);
    }

    case "proposals": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local proposals <slug>");
      const proposals = store.listProposals(slug);
      if (proposals.length === 0) console.log("Nothing is waiting for your approval.");
      for (const p of proposals) {
        console.log(`${p.title}  (${new Date(p.createdAt).toLocaleString()})`);
        if (p.outdated) console.log("The file changed after this was proposed, so it can only be rejected.");
        // An app wrote this text: control characters in it must not redraw the terminal.
        for (const l of p.diff) console.log(`${l.op} ${l.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "\uFFFD")}`);
        console.log(`\n  ap-local approve ${slug} ${p.id}\n  ap-local reject ${slug} ${p.id}\n`);
      }
      return;
    }

    case "approve":
    case "reject": {
      const [, slug, id] = positional;
      if (!slug || !id) throw new Error(`Usage: ap-local ${command} <slug> <id>`);
      const res = store.decideProposal(slug, id, command === "approve");
      console.log(`${res.type === "instructions" ? "AGENTS.md" : `Skill "${res.name}"`}: ${res.status}.`);
      return;
    }

    case "token": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local token <slug> [--rotate]");
      store.requirePersona(slug);
      if (flags.rotate === true) {
        const next = rotatePersonaToken(dataDir, slug);
        console.log(next);
        return;
      }
      const cfg = loadConfig(dataDir);
      console.log(cfg.personas[slug].token);
      return;
    }

    case "link": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local link <slug> [--dir PATH] [--http] [--dry-run]");
      store.requirePersona(slug);
      const dir = typeof flags.dir === "string" ? flags.dir : process.cwd();
      const mode = flags.http === true ? "http" : "stdio";
      const url = typeof flags.url === "string" ? flags.url : `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
      const res = linkProject(dir, slug, {
        mode,
        url,
        dataDir: flags["data-dir"] ? dataDir : null,
        hooks: flags.hooks === true,
        dryRun: flags["dry-run"] === true,
      });
      const verb = res.dryRun ? "Would update" : "Updated";
      console.log(`${verb} ${res.changed.join(", ")} for persona "${slug}" (${res.mode}).`);
      if (res.envVar) {
        console.log(`Set ${res.envVar}=$(ap-local token ${slug}) in your shell before connecting.`);
      }
      return;
    }

    case "hook": {
      const event = positional[1] || "session-start";
      const slug = typeof flags.persona === "string" ? flags.persona : positional[2];
      const stdinText = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
      const out = runLocalHook(store, {
        event,
        persona: slug,
        format: typeof flags.format === "string" ? flags.format : null,
        stdinText,
        enforce: flags.enforce === true,
      });
      if (out) process.stdout.write(out);
      return;
    }

    case "unlink": {
      const dir = typeof flags.dir === "string" ? flags.dir : process.cwd();
      const res = unlinkProject(dir, { dryRun: flags["dry-run"] === true });
      if (res.removed.length === 0) {
        console.log("No local Artificial Persona entries found.");
      } else {
        const verb = res.dryRun ? "Would clean" : "Removed from";
        console.log(`${verb} ${res.removed.join(", ")}.`);
      }
      return;
    }

    case "export": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local export <slug> [-o FILE] [--memory-only]");
      if (flags["memory-only"] === true) {
        const out = typeof flags.out === "string" ? flags.out : `${slug}-memory.json`;
        const data = exportMemoryJson(store, slug);
        writeFileSync(out, JSON.stringify(data, null, 2) + "\n");
        console.log(`Exported ${data.notes.length} note(s) to ${out}`);
        return;
      }
      const out = typeof flags.out === "string" ? flags.out : `persona-${slug}.zip`;
      const zip = exportPersonaZip(store, slug);
      writeFileSync(out, Buffer.from(zip));
      console.log(`Exported persona "${slug}" (${zip.byteLength} bytes) to ${out}`);
      return;
    }

    case "import": {
      const slug = positional[1];
      const file = positional[2];
      if (!slug || !file) throw new Error("Usage: ap-local import <slug> <file.zip|memory.json>");
      const raw = readFileSync(file);
      if (file.toLowerCase().endsWith(".json")) {
        if (!store.exists(slug)) store.createPersona({ slug, displayName: slug });
        const res = importMemoryJson(store, slug, JSON.parse(raw.toString("utf8")));
        console.log(
          `Imported into "${slug}": ${res.imported} added, ${res.updated} updated, ${res.skipped} skipped, ${res.conflicts} conflict(s) not overwritten.`
        );
        for (const c of res.conflictDetails) {
          console.log(`  conflict ${c.key}: existing revision ${c.existingRevision} kept (${c.reason}).`);
        }
        return;
      }
      const res = importPersonaZip(store, slug, raw);
      console.log(
        `Imported archive into "${slug}": instructions=${res.instructionsImported}, skills=${res.skillsImported}, files=${res.filesImported}, notes=${res.memory.imported + res.memory.updated}, conflicts=${res.memory.conflicts} not overwritten.`
      );
      return;
    }

    case "push": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local push <slug> [--server URL] [--token KEY] [--workspace ID] [--dry-run]");
      const token = typeof flags.token === "string" ? flags.token : process.env.AP_CLOUD_TOKEN;
      const res = await pushPersonaToCloud(store, slug, {
        server: typeof flags.server === "string" ? flags.server : "https://artificialpersona.org",
        token,
        workspace: typeof flags.workspace === "string" ? flags.workspace : null,
        remoteSlug: typeof flags.remote === "string" ? flags.remote : slug,
        dryRun: flags["dry-run"] === true,
      });
      if (res.dryRun) {
        console.log(`Dry run for "${slug}": plan ${res.planId}, ${res.operations} op(s) (${res.skillsCount} skills, ${res.filesCount} files).`);
      } else {
        console.log(`Pushed "${slug}" to cloud: plan ${res.planId}, ${res.skillsCount} skills, ${res.filesCount} files, ${res.notesPushed} notes.`);
      }
      return;
    }

    case "pull": {
      const slug = positional[1];
      if (!slug) throw new Error("Usage: ap-local pull <slug> [--server URL] [--token KEY] [--workspace ID]");
      const token = typeof flags.token === "string" ? flags.token : process.env.AP_CLOUD_TOKEN;
      const res = await pullPersonaFromCloud(store, slug, {
        server: typeof flags.server === "string" ? flags.server : "https://artificialpersona.org",
        token,
        workspace: typeof flags.workspace === "string" ? flags.workspace : null,
        remoteSlug: typeof flags.remote === "string" ? flags.remote : slug,
      });
      console.log(
        `Pulled "${slug}" from cloud: instructions=${res.instructionsPulled}, skills=${res.skillsPulled}, notes=${res.notesPulled}.`
      );
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run "ap-local help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`[ap-local] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
