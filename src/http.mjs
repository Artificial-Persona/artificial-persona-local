import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  redeemSignInCode,
  rotatePersonaToken,
  verifyPersonaToken,
  verifyUiToken,
  VERSION,
} from "./config.mjs";
import { isValidSlug } from "./fs-safe.mjs";
import { createPersonaMcpServer } from "./mcp.mjs";
import { exportMemoryJson, exportPersonaZip, importMemoryJson } from "./portable.mjs";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
/** A file of 5 MiB, the most a persona takes, is 6.7 MiB as base64. */
const MAX_JSON_BODY = 10 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The store refuses a request with a plain Error. Any other kind is a fault of ours or of the disk. */
function statusOf(err) {
  if (err?.status) return err.status;
  if (err?.code === "STORE_BUSY") return 503;
  if (err?.code === "MEMORY_CONFLICT") return 409;
  if (!(err instanceof Error) || err.constructor !== Error || err.code !== undefined) return 500;
  return /not found/i.test(err.message) ? 404 : 400;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Invalid address.");
  }
}

function baseSecurityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    ...extra,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...baseSecurityHeaders(extraHeaders),
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function extractBearer(req) {
  const auth = String(req.headers.authorization || "");
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1].trim() : null;
}

function allowedHost(hostHeader, boundHost) {
  if (!hostHeader) return false;
  const hostOnly = hostHeader.replace(/:\d+$/, "").toLowerCase();
  if (hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "[::1]") {
    return true;
  }
  if (boundHost && hostOnly === boundHost.toLowerCase()) return true;
  return false;
}

/** Only pages that this server sent itself. Another port is another site, such as a project you are developing. */
function allowedOrigin(originHeader, hostHeader) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    // The rest is read but not kept: a client that is still sending would not see the answer.
    if (total <= MAX_JSON_BODY) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (total > MAX_JSON_BODY) {
    throw new HttpError(413, `The request is larger than ${MAX_JSON_BODY / 1024 / 1024} MiB. A file can have 5 MiB at most.`);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON body.");
  }
  if (body === null || typeof body !== "object") throw new HttpError(400, "Send a JSON object.");
  return body;
}

function buildClientSnippets(baseUrl, slug, token) {
  const url = `${baseUrl}/p/${slug}/mcp`;
  return {
    url,
    claudeCode: {
      mcpServers: {
        [`ap-${slug}`]: {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    cursor: {
      mcpServers: {
        [`ap-${slug}`]: {
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    vscode: {
      servers: {
        [`ap-${slug}`]: {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    codexToml: `[mcp_servers.ap_${slug.replace(/-/g, "_")}]\nurl = "${url}"\nbearer_token_env_var = "AP_LOCAL_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}"`,
  };
}

export function createLocalHttpServer(
  store,
  { host = DEFAULT_HOST, port = DEFAULT_PORT, requireAuth = true, readOnlyMcp = false, allowInstructionWrites = false } = {}
) {
  const dataDir = store.dataDir;

  const isUiAuthorized = (req) => {
    if (!requireAuth) return true;
    const bearer = extractBearer(req);
    return Boolean(bearer) && verifyUiToken(dataDir, bearer);
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host, host)) {
        return sendJson(res, 403, { error: "Forbidden host header." });
      }
      if (!allowedOrigin(req.headers.origin, req.headers.host)) {
        return sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      }

      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;
      if (!URL.canParse(req.url || "/", baseUrl)) throw new HttpError(400, "Invalid address.");
      const url = new URL(req.url || "/", baseUrl);
      const pathname = url.pathname;

      // Health endpoint
      if (req.method === "GET" && pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "artificial-persona-local",
          version: VERSION,
        });
      }

      // Per-persona MCP Streamable HTTP endpoint: /p/:slug/mcp
      const mcpMatch = /^\/p\/([^/]+)\/mcp\/?$/.exec(pathname);
      if (mcpMatch) {
        const slug = decodeSegment(mcpMatch[1]);
        // The token comes first: without a valid one, a persona that doesn't exist gets the same answer as any other.
        if (requireAuth) {
          const token = extractBearer(req);
          if (!token) {
            return sendJson(
              res,
              401,
              { error: "Authorization: Bearer <token> is required." },
              { "WWW-Authenticate": 'Bearer realm="artificial-persona-local"' }
            );
          }
          if (!verifyPersonaToken(dataDir, slug, token)) {
            return sendJson(res, 403, { error: "Token is not valid for this persona." });
          }
        }
        if (!isValidSlug(slug) || !store.exists(slug)) {
          return sendJson(res, 404, { error: `Persona "${slug}" not found.` });
        }

        if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
          return sendJson(res, 405, { error: "Method not allowed." });
        }

        const mcpServer = createPersonaMcpServer(store, slug, { readOnly: readOnlyMcp, allowInstructionWrites });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await mcpServer.connect(transport);
        res.on("close", () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });

        let parsedBody;
        if (req.method === "POST") {
          try {
            parsedBody = await readJsonBody(req);
          } catch (err) {
            const status = statusOf(err);
            return sendJson(res, status, {
              jsonrpc: "2.0",
              id: null,
              error: { code: status === 413 ? -32600 : -32700, message: err.message },
            });
          }
        }
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Local REST API (/api/*)
      if (pathname.startsWith("/api/")) {
        if (req.headers["sec-fetch-site"] === "cross-site") {
          return sendJson(res, 403, { error: "Cross-site requests are blocked." });
        }
        // The dashboard trades the code from its link for the key it then sends with every request.
        if (pathname === "/api/session" && req.method === "POST") {
          const uiToken = redeemSignInCode(dataDir, (await readJsonBody(req)).code);
          if (!uiToken) return sendJson(res, 401, { error: "This link was used already or has expired." });
          return sendJson(res, 200, { token: uiToken });
        }
        if (!isUiAuthorized(req)) {
          return sendJson(res, 401, { error: "Unauthorized local UI request." });
        }

        // Personas list / create
        if (pathname === "/api/personas" && req.method === "GET") {
          return sendJson(res, 200, { personas: store.listPersonas() });
        }
        if (pathname === "/api/personas" && req.method === "POST") {
          const body = await readJsonBody(req);
          const created = store.createPersona({
            slug: body.slug,
            displayName: body.displayName,
            tagline: body.tagline,
            agentsMd: body.agentsMd,
          });
          return sendJson(res, 201, { persona: created });
        }

        const personaMatch = /^\/api\/personas\/([^/]+)(?:\/(.*))?$/.exec(pathname);
        if (personaMatch) {
          const slug = decodeSegment(personaMatch[1]);
          const sub = personaMatch[2] || "";
          if (!isValidSlug(slug) || !store.exists(slug)) {
            return sendJson(res, 404, { error: `Persona "${slug}" not found.` });
          }

          if (!sub && req.method === "GET") {
            return sendJson(res, 200, {
              persona: store.getPersona(slug),
              status: store.getPersonaStatus(slug),
            });
          }
          if (!sub && req.method === "PATCH") {
            const body = await readJsonBody(req);
            return sendJson(res, 200, { persona: store.updatePersona(slug, body) });
          }
          if (!sub && req.method === "DELETE") {
            return sendJson(res, 200, store.deletePersona(slug));
          }

          if (sub === "connect" && req.method === "GET") {
            const cfg = loadConfig(dataDir);
            const token = cfg.personas[slug]?.token || "";
            return sendJson(res, 200, {
              slug,
              token,
              requireAuth,
              snippets: buildClientSnippets(baseUrl, slug, token),
            });
          }

          if (sub === "token/rotate" && req.method === "POST") {
            const token = rotatePersonaToken(dataDir, slug);
            return sendJson(res, 200, {
              slug,
              token,
              snippets: buildClientSnippets(baseUrl, slug, token),
            });
          }

          if (sub === "instructions" && req.method === "GET") {
            return sendJson(res, 200, { markdown: store.readInstructions(slug) });
          }
          if (sub === "instructions" && req.method === "PUT") {
            const body = await readJsonBody(req);
            return sendJson(res, 200, store.writeInstructions(slug, body.markdown));
          }

          if (sub === "proposals" && req.method === "GET") {
            return sendJson(res, 200, { proposals: store.listProposals(slug) });
          }
          const decideMatch = /^proposals\/([^/]+)\/(approve|reject)$/.exec(sub);
          if (decideMatch && req.method === "POST") {
            const id = decodeSegment(decideMatch[1]);
            return sendJson(res, 200, store.decideProposal(slug, id, decideMatch[2] === "approve"));
          }

          if (sub === "notes" && req.method === "GET") {
            const q = url.searchParams.get("q") || "";
            const kind = url.searchParams.get("kind") || null;
            const notes = q
              ? store.searchNotes(slug, { query: q, kind, limit: 50 })
              : store.listNotes(slug, { kind });
            return sendJson(res, 200, { notes });
          }
          if (sub === "notes" && req.method === "POST") {
            const body = await readJsonBody(req);
            return sendJson(
              res,
              201,
              store.saveNote(slug, { ...body, source: "dashboard", approved: true })
            );
          }
          if (sub === "notes/approve" && req.method === "POST") {
            return sendJson(res, 200, store.approveNotes(slug, (await readJsonBody(req)).notes));
          }
          if (sub === "notes/keep" && req.method === "POST") {
            return sendJson(res, 200, store.keepApprovedNote(slug, await readJsonBody(req)));
          }
          const noteDelMatch = /^notes\/([^/]+)$/.exec(sub);
          if (noteDelMatch && req.method === "DELETE") {
            const id = decodeSegment(noteDelMatch[1]);
            return sendJson(res, 200, store.forgetNote(slug, { id }));
          }

          if (sub === "skills" && req.method === "GET") {
            return sendJson(res, 200, { skills: store.listSkills(slug) });
          }
          if (sub === "skills/item" && req.method === "GET") {
            const name = url.searchParams.get("name") || "";
            return sendJson(res, 200, { skill: store.loadSkill(slug, name) });
          }
          if (sub === "skills" && req.method === "PUT") {
            const body = await readJsonBody(req);
            return sendJson(res, 200, { skill: store.writeSkill(slug, body) });
          }
          if (sub === "skills" && req.method === "DELETE") {
            const name = url.searchParams.get("name") || "";
            return sendJson(res, 200, store.deleteSkill(slug, name));
          }

          if (sub === "files" && req.method === "GET") {
            const folder = url.searchParams.get("folder") || "/";
            return sendJson(res, 200, store.listFiles(slug, { folder }));
          }
          if (sub === "files/content" && req.method === "GET") {
            const filePath = url.searchParams.get("path") || "";
            return sendJson(res, 200, store.readFile(slug, { path: filePath, offset: 1, limit: 500 }));
          }
          if (sub === "files" && req.method === "PUT") {
            const body = await readJsonBody(req);
            return sendJson(res, 200, store.writeFile(slug, body));
          }
          if (sub === "files" && req.method === "DELETE") {
            const filePath = url.searchParams.get("path") || "";
            return sendJson(res, 200, store.deleteFile(slug, filePath));
          }

          if (sub === "trash" && req.method === "GET") {
            return sendJson(res, 200, { entries: store.listTrash(slug) });
          }
          if (sub === "trash" && req.method === "DELETE") {
            return sendJson(res, 200, store.emptyTrash(slug));
          }
          const restoreMatch = /^trash\/([^/]+)\/restore$/.exec(sub);
          if (restoreMatch && req.method === "POST") {
            return sendJson(res, 200, store.restoreFromTrash(slug, decodeSegment(restoreMatch[1])));
          }

          if (sub === "export.zip" && req.method === "GET") {
            const zip = exportPersonaZip(store, slug);
            res.writeHead(200, {
              ...baseSecurityHeaders(),
              "Content-Type": "application/zip",
              "Content-Disposition": `attachment; filename="persona-${slug}.zip"`,
              "Content-Length": zip.byteLength,
            });
            res.end(Buffer.from(zip));
            return;
          }

          if (sub === "memory.json" && req.method === "GET") {
            const data = exportMemoryJson(store, slug);
            const body = JSON.stringify(data, null, 2) + "\n";
            res.writeHead(200, {
              ...baseSecurityHeaders(),
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="${slug}-memory.json"`,
              "Content-Length": Buffer.byteLength(body),
            });
            res.end(body);
            return;
          }

          if (sub === "import/memory" && req.method === "POST") {
            const body = await readJsonBody(req);
            return sendJson(res, 200, importMemoryJson(store, slug, body));
          }
        }

        return sendJson(res, 404, { error: "Not found." });
      }

      // Static Local Web UI
      if (req.method === "GET") {
        const assetMap = {
          "/": { file: "index.html", type: "text/html; charset=utf-8" },
          "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
          "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
          "/search.js": { file: "../src/search.mjs", type: "text/javascript; charset=utf-8" },
          "/frame.js": { file: "../src/frame.mjs", type: "text/javascript; charset=utf-8" },
          "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
        };
        const asset = assetMap[pathname];
        if (asset) {
          const full = path.join(UI_DIR, asset.file);
          if (!existsSync(full)) {
            return sendJson(res, 404, { error: "UI asset missing." });
          }
          const content = readFileSync(full);
          const headers = {
            ...baseSecurityHeaders(),
            "Content-Type": asset.type,
            "Content-Length": content.length,
            "Content-Security-Policy":
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
          };
          res.writeHead(200, headers);
          res.end(content);
          return;
        }
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error.";
      if (!res.headersSent) {
        sendJson(res, statusOf(err), { error: msg });
      }
    }
  });

  return server;
}
