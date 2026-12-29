import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  rotatePersonaToken,
  verifyPersonaToken,
  verifyUiToken,
  VERSION,
} from "./config.mjs";
import { isValidSlug } from "./fs-safe.mjs";
import { createPersonaMcpServer } from "./mcp.mjs";
import { exportMemoryJson, exportPersonaZip, importMemoryJson } from "./portable.mjs";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
const MAX_JSON_BODY = 6 * 1024 * 1024;
const UI_COOKIE_NAME = "ap_local_ui";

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

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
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

function allowedOrigin(originHeader, boundHost) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return allowedHost(u.hostname, boundHost);
  } catch {
    return false;
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY) {
      throw new Error("Request body too large.");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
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
    if (bearer && verifyUiToken(dataDir, bearer)) return true;
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[UI_COOKIE_NAME] && verifyUiToken(dataDir, cookies[UI_COOKIE_NAME])) {
      // Require custom header on state-changing browser requests as an extra CSRF guard
      if (req.method !== "GET" && req.method !== "HEAD") {
        return req.headers["x-ap-local"] === "1";
      }
      return true;
    }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHost(req.headers.host, host)) {
        return sendJson(res, 403, { error: "Forbidden host header." });
      }
      if (!allowedOrigin(req.headers.origin, host)) {
        return sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      }

      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;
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
        const slug = decodeURIComponent(mcpMatch[1]);
        if (!isValidSlug(slug) || !store.exists(slug)) {
          return sendJson(res, 404, { error: `Persona "${slug}" not found.` });
        }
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
          } catch {
            return sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Invalid JSON body." },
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
          const slug = decodeURIComponent(personaMatch[1]);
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
            const id = decodeURIComponent(decideMatch[1]);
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
              store.saveNote(slug, { ...body, source: "dashboard" })
            );
          }
          const noteDelMatch = /^notes\/([^/]+)$/.exec(sub);
          if (noteDelMatch && req.method === "DELETE") {
            const id = decodeURIComponent(noteDelMatch[1]);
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
          if (asset.file === "index.html" && req.headers["sec-fetch-site"] !== "cross-site") {
            const cfg = loadConfig(dataDir);
            headers["Set-Cookie"] = `${UI_COOKIE_NAME}=${encodeURIComponent(
              cfg.uiToken
            )}; HttpOnly; SameSite=Strict; Path=/`;
          }
          res.writeHead(200, headers);
          res.end(content);
          return;
        }
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal server error.";
      const status = /not found/i.test(msg)
        ? 404
        : /invalid|required|exceeds|refus|already exists|confirm/i.test(msg)
          ? 400
          : 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: msg });
      }
    }
  });

  return server;
}
