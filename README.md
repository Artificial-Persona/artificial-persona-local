# Artificial Persona Local (`@artificial-persona/local`)

**Tell AI once. All your local apps know.**

Artificial Persona Local is an open-source (MIT), self-hosted MCP server for solo developers. It stores isolated personas on your own disk—each with its own `AGENTS.md` standing instructions, `SKILL.md` playbooks, workspace files, and private notes—so Claude Code, Cursor, VS Code, and Codex share the same context without copy-pasting.

Needs Node.js 22 or newer. No external database, cloud account, or API key required.

## Quickstart

Install globally from npm:

```sh
npm install -g @artificial-persona/local
ap-local start
```

Or run directly from source:

```sh
git clone https://github.com/Artificial-Persona/artificial-persona-local
cd artificial-persona-local
npm ci
npm start
```

Open the link it prints to view and edit your personas (`work` and `personal` are created on first run). The link works once, for 10 minutes, and your browser then stays signed in. For another browser, run `ap-local dashboard` (`node cli.mjs dashboard` in a cloned folder).

If you cloned the repository and want the `ap-local` command globally from your checkout:

```sh
npm link
```

### Connect a project folder (zero tokens committed)

```sh
ap-local link work
```

This adds a stdio MCP entry (`ap-local mcp --persona work`) to `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json`, keeping other servers untouched and writing no bearer tokens into your repository.

To connect over Streamable HTTP instead, copy the snippet from the local Web UI or run:

```sh
export AP_LOCAL_TOKEN_WORK=$(ap-local token work)
ap-local link work --http
```

### Run with Docker

```sh
docker compose up -d
```

The container binds strictly to `127.0.0.1:4311` and persists persona folders in a local volume. To open the dashboard, print a link with `docker compose exec ap-local node cli.mjs dashboard`.

## Starter example personas

`examples/` holds three ready-made personas for common solo dev setups:

- `open-source-maintainer` for issue triage and release notes
- `freelance-client` for client updates and scope checks
- `personal-sandbox` for side projects and weekly reviews

They are in the [repository](https://github.com/Artificial-Persona/artificial-persona-local/tree/main/examples), not in the npm package. In a copy of the repository, create a persona and copy an example into it:

```sh
ap-local personas create open-source-maintainer
cp -R examples/open-source-maintainer/. "$HOME/.artificial-persona-local/personas/open-source-maintainer/"
```

Swap the folder name to try another one. The copy replaces the starter `AGENTS.md` and adds the example's `SKILL.md` playbooks. Set `AP_LOCAL_DATA_DIR` if you keep your data somewhere else. On Windows, see [who can open such a folder](SECURITY.md#windows).

## On-disk layout

Everything is plain, readable, Git-friendly files inside `~/.artificial-persona-local` (override with `AP_LOCAL_DATA_DIR`):

```text
~/.artificial-persona-local/
├── config.json                 # Local persona metadata & per-persona bearer tokens (0600)
└── personas/
    ├── work/
    │   ├── AGENTS.md           # Standing instructions
    │   ├── skills/
    │   │   └── <name>/SKILL.md # Portable Agent Skills
    │   ├── files/              # Persona workspace files
    │   ├── memory.json         # Private notes (artificial-persona.memory.v1)
    │   ├── proposals.json      # Changes that wait for your approval
    │   └── trash/              # What was deleted or replaced in the last 30 days
    └── personal/
        └── ...
```

## CLI reference

| Command | What it does |
| --- | --- |
| `ap-local start [--port 4311] [--read-only]` | Start the localhost Web UI and Streamable HTTP MCP server |
| `ap-local dashboard [--port 4311]` | Print a new link to the Web UI |
| `ap-local mcp --persona <slug> [--read-only]` | Serve one persona over stdio MCP |
| `ap-local personas list` | List local personas and counts |
| `ap-local personas create <slug> [--name NAME]` | Create a new isolated persona |
| `ap-local personas rm <slug> --yes` | Delete a persona and its local folder |
| `ap-local proposals <slug>` | Show changes to `AGENTS.md` and skills that wait for your approval |
| `ap-local approve <slug> <id>` / `ap-local reject <slug> <id>` | Decide about one of them |
| `ap-local trash <slug> [--empty --yes]` | Show what was deleted or replaced in the last 30 days, or delete it for good |
| `ap-local restore <slug> <id>` | Put something from the trash back |
| `ap-local token <slug> [--rotate]` | Print or rotate a persona's HTTP bearer token |
| `ap-local link <slug> [--only claude,cursor] [--http] [--hooks] [--dry-run]` | Configure Claude Code, Cursor, and VS Code in the current project, or only the ones you name (add `--hooks` for Antigravity & Cursor lifecycle hooks) |
| `ap-local hook <event> --persona <slug> [--format antigravity\|cursor\|claude]` | Run a local harness lifecycle hook (`session-start`, `pre-invocation`, `prompt-submit`, `stop`) using local instructions and notes |
| `ap-local unlink [--dry-run]` | Remove local Artificial Persona config entries |
| `ap-local export <slug> [-o FILE] [--memory-only]` | Export portable ZIP or `memory.json` |
| `ap-local import <slug> <FILE> [--trust]` | Import a portable ZIP or `memory.json`. In a persona that exists, `AGENTS.md` and skills wait for your approval unless you pass `--trust` |
| `ap-local push <slug> [--server URL] [--token TOKEN] [--workspace ID] [--remote SLUG] [--dry-run] [--approval ID]` | Sync a local persona to Artificial Persona Cloud. New instructions and skills for a persona that exists there wait for its owner |
| `ap-local pull <slug> [--server URL] [--token TOKEN] [--workspace ID] [--remote SLUG] [--dry-run] [--trust]` | Pull instructions, skills, and notes from Artificial Persona Cloud. In a persona that exists, `AGENTS.md` and skills wait for your approval unless you pass `--trust` |

## Memory provenance and conflicts

Keyed-note updates preserve provenance instead of silently discarding the prior revision. Every update bumps the note's
`revision` and preserves the superseded revision (text, kind, topic, pinned,
source, timestamps) in a capped `history` array (20 prior revisions) inside
`memory.json`. Agents can read it with the `persona_memory_history` MCP tool
before overwriting a decision they did not write, and can pass
`expectedRevision` to `persona_save_memory` (0 = create-only) so a write
based on a stale read fails with a conflict instead of clobbering newer
memory. When a save replaces a note, the answer also shows the text it
replaced. Re-saving identical content is a no-op.

Imports follow the same rule: a keyed note from an export is applied only
when it is provably newer (`updatedAt` greater than the existing note's);
a stale or undated copy is reported as a conflict and left unapplied.
Exports carry revision and history, so provenance survives a round-trip
between machines and personas. Note that `ap-local pull` still replaces
keyed notes with the cloud copy (cloud notes carry no timestamps to compare);
the superseded local revision is preserved in history, but the pull itself
is not conflict-checked.

Several apps can save to one persona at the same time. Each change to
`memory.json` or `config.json` holds a short lock (in `.locks/`) from the read
to the write, so no note is lost. If `memory.json` can't be read, for example
after a manual edit, saving stops with an error and the file is left as it is.

## Changes that wait for you

`AGENTS.md` and skills steer every app connected to a persona. When an app, an
import or a pull wants to change one, the change waits until you approve it in
the local dashboard or in a terminal:

```sh
ap-local proposals work        # show what would change
ap-local approve work <id>     # or: ap-local reject work <id>
```

The id belongs to the exact text you were shown. If the text changes, the old id
no longer approves anything. A persona that an import or a pull creates gets its
content right away. For one that exists, pass `--trust` to do the same.

Notes work differently. Any app can save one, and every app can find it with a
search. At the start of a chat, apps see only the notes that you wrote in the
dashboard or approved there. When an app changes such a note, apps go on seeing
the text you approved until you approve the change. An app can't delete it.

To let apps change them directly, start with `--allow-instruction-writes`
(`ap-local start` or `ap-local mcp`). This covers the MCP tools. An app that may
edit files or run commands on your computer can still change these files itself.

## Trash

Files, folders, skills and notes that are deleted, and files, skills and
`AGENTS.md` that are replaced, stay in the persona's trash for 30 days. You can
restore them in the dashboard or with `ap-local trash work` and
`ap-local restore work <id>`. The MCP tools can't restore or empty the trash.

The trash holds up to 500 MB or 5,000 items for each persona. Beyond that, the
oldest go first. Replaced notes are kept in the note's own history instead.
Deleting a persona deletes its trash too. So if you delete something because it
must be gone, empty the trash as well.

## Security defaults

- **Loopback only:** Binds to `127.0.0.1` by default and validates `Host` and `Origin` headers to protect against DNS rebinding and cross-site requests.
- **Per-persona tokens:** Each persona has its own random bearer token (`apl_p_...`). A token for `personal` is rejected (`HTTP 403`) on `/p/work/mcp`.
- **Dashboard sign-in:** The dashboard can read and change every persona, so it opens only with a link that `ap-local` printed.
- **Private files:** The persona folders can be read by your own account on this computer, not by other accounts.
- **Confined file access:** File and skill operations resolve canonical paths inside each persona folder and refuse symbolic links and `..` traversal.

### What personas do not protect against

Personas keep contexts apart for apps that go through Artificial Persona. They
are not a wall between programs. An app that may read files or run commands under your
account, as most coding agents can, is able to read and change every persona's
folder and `config.json` with its tokens.

If one agent must not reach another persona's data, run it under a separate
account or in a container that has no access to `~/.artificial-persona-local`,
or block that folder in the app's own sandbox settings. An import or a pull can
also bring files and notes, which apps can read right away: use only archives
and workspaces you trust.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## Local Edition vs. Artificial Persona Cloud

Exports from Local Edition use the portable `artificial-persona-export/v1` and `artificial-persona.memory.v1` formats, so you can move your personas to [artificialpersona.org](https://artificialpersona.org) whenever you outgrow a single machine.

| Capability | Local Edition (MIT) | Artificial Persona Cloud |
| --- | --- | --- |
| Isolated personas (`AGENTS.md`, `SKILL.md`, files, private notes) | Single machine | Synced across devices, web & mobile AI apps |
| Search | Local keyword search | Semantic + keyword search across files & memory |
| Memory | Single-user private notes | Team workspaces, company & client memory with role-based access control |
| Connected MCP servers | Connect directly in your AI client | Managed OAuth vault, multi-account routing, tool review & approvals |
| Teams & enterprise governance | — | Organizations, SSO, approval workflows, version history & audit logs |

## Contributing

Contributions are welcome! Open an issue for bugs or feature ideas, or submit a pull request for new AI client configs, local UI improvements, MCP fixes, or docs. See [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md) to get started.

## License

[MIT](LICENSE)
