# Contributing to Artificial Persona Local

Contributions are welcome — bug fixes, new AI client presets, local UI improvements, documentation, tests, and protocol compatibility fixes.

## Project scope

Artificial Persona Local is designed to stay **small, transparent, and local-first**:

- **In scope:**
  - Single-user local persona management (`AGENTS.md`, `SKILL.md` skills, plain workspace files, private `memory.json` notes).
  - Standard MCP protocol support over localhost Streamable HTTP and stdio (`@modelcontextprotocol/sdk`).
  - Client linking (`ap-local link`) for local AI coding tools (Claude Code, Cursor, VS Code, Codex, and other MCP clients).
  - Portable import/export (`artificial-persona-export/v1` and `artificial-persona.memory.v1`).
  - Minimal local Web UI (`ui/`) and Docker/self-hosting developer experience.
  - Local security hardening (loopback binding, token isolation, path confinement, CSRF/origin checks).
- **Out of scope (kept intentionally simple here):**
  - Multi-user authentication, team RBAC, SSO, or hosted cloud infrastructure.
  - Native C++ database addons (`node-gyp`) or external database servers — storage stays plain files + JSON on disk with Node.js 22+.
  - Heavy frontend build toolchains for the local UI.

If you're planning a larger feature, open an issue first to align on the design before writing a big PR.

## Development setup

Requires **Node.js 22 or newer**.

```sh
git clone https://github.com/Artificial-Persona/artificial-persona-local
cd artificial-persona-local
npm ci
npm test
```

Start a local dev server using a scratch data directory so your personal personas stay untouched:

```sh
AP_LOCAL_DATA_DIR=./.dev-data node cli.mjs start
```

## Codebase map

- `cli.mjs` — CLI entrypoint (`start`, `mcp`, `personas`, `proposals`, `approve`, `reject`, `token`, `link`, `unlink`, `export`, `import`)
- `src/store.mjs` — Persona CRUD, `AGENTS.md`, skills frontmatter, files, and `memory.json`
- `src/fs-safe.mjs` — Path normalization, symlink rejection, confinement, atomic writes
- `src/config.mjs` — Config file (`0600`) and per-persona bearer tokens
- `src/lock.mjs` — Lock files, so several `ap-local` processes can change one data folder
- `src/frame.mjs` — Keeps stored text inside its tags when it is shown to an AI app
- `src/diff.mjs` — Line diff for changes that wait for the owner
- `src/search.mjs` — Keyword ranking and excerpt snippets
- `src/mcp.mjs` — Standard MCP server (`tools` + `persona://` and `skill://` resources)
- `src/http.mjs` — Loopback HTTP server, Streamable HTTP MCP route, REST API, static UI
- `src/link.mjs` — Local project MCP config wiring
- `src/portable.mjs` — Portable ZIP and `memory.json` export/import
- `ui/` — Zero-build dark monochrome local Web UI (`index.html`, `styles.css`, `app.js`)
- `test/` — `node --test` integration, isolation, MCP, portability, and UI API tests

## Pull request checklist

1. Keep dependencies minimal (pure ESM JavaScript on Node.js 22+).
2. Add or update tests in `test/` covering your change.
3. Preserve security invariants: loopback-only default, per-persona token checks, symlink refusal, and HTML escaping (`textContent`, never unsafe `innerHTML`) in `ui/`.
4. Run `npm test` and confirm all tests pass.
5. Keep PRs focused on one topic with a clear description of what changed and why.

## Licensing

By submitting a pull request, you agree that your contributions will be licensed under the repository's [MIT License](LICENSE).
