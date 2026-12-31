#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { execFile } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { type Catalog, loadCatalog } from "./catalog.js";
import { registerTools } from "./tools.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const VERSION: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const execFileAsync = promisify(execFile);

export function resolveDefaultDocsDir(moduleUrl = import.meta.url): string {
  const repoRoot = join(dirname(fileURLToPath(moduleUrl)), "..");
  return join(repoRoot, "vendor/docs/en/products");
}

export const DOCS_DIR = process.env.DOCS_DIR ?? (
  process.env.DOCS_REPO_DIR || process.env.DOCS_SPARSE_PATH
    ? resolve(process.env.DOCS_REPO_DIR ?? join(ROOT, "vendor/docs"), process.env.DOCS_SPARSE_PATH ?? "en/products")
    : resolveDefaultDocsDir()
);

export function createMcpServer(source: string | (() => Promise<Catalog>) = DOCS_DIR): McpServer {
  // Codex also lists resources and templates during discovery. Both lists are empty.
  const server = new McpServer({ name: "lilygo-docs", version: VERSION }, { capabilities: { resources: {} } });
  let initial: Promise<Catalog> | undefined;
  registerTools(server, typeof source === "string" ? () => initial ??= loadCatalog(source) : source);
  return server;
}

async function pullDocsUpdate() {
  await execFileAsync(process.execPath, [join(ROOT, "scripts/update-docs.mjs")], {
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function verifySignature(body: Buffer, signature: string | undefined, secret: string) {
  if (!signature) return false;
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(body).digest("hex"));
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 25 * 1024 * 1024) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

interface ServerOptions {
  docsDir?: string;
  allowedOrigins?: string[];
  webhookSecret?: string;
  intervalMinutes?: number;
  updateDocs?: () => Promise<void>;
}

export async function createHttpServer({
  docsDir = DOCS_DIR,
  allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean),
  webhookSecret = process.env.GITHUB_WEBHOOK_SECRET ?? "",
  intervalMinutes = Number(process.env.DOCS_SYNC_INTERVAL_MINUTES ?? 0),
  updateDocs = pullDocsUpdate,
}: ServerOptions = {}) {
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 0 || intervalMinutes > 35_000) {
    throw new Error("DOCS_SYNC_INTERVAL_MINUTES must be an integer between 0 and 35000");
  }
  let catalog = await loadCatalog(docsDir);
  console.error(`[lilygo-docs] loaded ${catalog.count} products at ${catalog.docs.commit ?? "local"}`);
  const sessions = new Map<string, SSEServerTransport>();
  const sync = {
    status: "idle",
    intervalMinutes,
    lastWebhookAt: null as string | null,
    lastAttemptAt: null as string | null,
    lastSuccessAt: null as string | null,
    lastFailureAt: null as string | null,
  };

  // Git must have only one writer. A burst of pushes needs at most one
  // follow-up pull to pick up commits that arrived during a running pull.
  let queued = false;
  async function syncDocs() {
    if (sync.status === "updating") {
      queued = true;
      return;
    }
    do {
      queued = false;
      sync.status = "updating";
      sync.lastAttemptAt = new Date().toISOString();
      try {
        await updateDocs();
        const next = await loadCatalog(docsDir);
        if ((catalog.docs.withParameters && !next.docs.withParameters) ||
            (catalog.docs.withPinTables && !next.docs.withPinTables) ||
            (catalog.docs.withQuickStart && !next.docs.withQuickStart) ||
            [...catalog.languages.keys()].some(lang => !next.languages.has(lang))) {
          throw new Error("Refusing a documentation update that loses a language or an entire type of product data");
        }
        // Existing sessions keep using the last complete snapshot until here.
        catalog = next;
        sync.status = "ok";
        sync.lastSuccessAt = new Date().toISOString();
        console.error(`[lilygo-docs] reloaded ${catalog.count} products at ${catalog.docs.commit}`);
      } catch (error) {
        sync.status = "error";
        sync.lastFailureAt = new Date().toISOString();
        console.error("[lilygo-docs] documentation sync failed:", error);
      }
    } while (queued);
  }

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ status: "ok", products: catalog.count, version: VERSION, docs: catalog.docs, sync }));
        return;
      }
      if (url.pathname === "/webhook" && req.method === "POST") {
        if (!webhookSecret) {
          res.writeHead(503).end("Webhook disabled");
          return;
        }
        const body = await readBody(req);
        if (!body) {
          res.writeHead(413).end("Payload too large");
          return;
        }
        if (!verifySignature(body, req.headers["x-hub-signature-256"] as string | undefined, webhookSecret)) {
          res.writeHead(401).end("Unauthorized");
          return;
        }
        if (req.headers["x-github-event"] === "push") {
          sync.lastWebhookAt = new Date().toISOString();
          res.writeHead(202).end("Accepted");
          void syncDocs();
        } else {
          res.writeHead(200).end("OK");
        }
        return;
      }
      // Also accept Streamable HTTP POSTs from Codex configurations using the old URL.
      if (url.pathname === "/mcp" || (url.pathname === "/sse" && req.method === "POST")) {
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedOrigins.includes(origin)) {
          res.writeHead(403).end("Forbidden origin");
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST" }).end("Method not allowed");
          return;
        }
        // Only the catalog is shared. Stateless transports must be fresh for each request.
        const server = createMcpServer(async () => catalog);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        try {
          await server.connect(transport);
          await transport.handleRequest(req, res);
        } finally {
          await server.close();
        }
        return;
      }
      if (url.pathname === "/sse" && req.method === "GET") {
        // A versioned metadata probe (e.g. Codex checking for OAuth) must not open a long-lived stream.
        if (req.headers["mcp-protocol-version"] && !req.headers.accept?.includes("text/event-stream")) {
          res.writeHead(406).end("Expected Accept: text/event-stream");
          return;
        }
        const transport = new SSEServerTransport("/messages", res);
        const server = createMcpServer(async () => catalog);
        sessions.set(transport.sessionId, transport);
        res.on("close", () => {
          sessions.delete(transport.sessionId);
          void server.close();
          console.error("[lilygo-docs] MCP SSE disconnected");
        });
        await server.connect(transport);
        console.error("[lilygo-docs] MCP SSE connected");
        return;
      }
      if (url.pathname === "/messages" && req.method === "POST") {
        const session = sessions.get(url.searchParams.get("sessionId") ?? "");
        if (!session) {
          res.writeHead(400).end("No active SSE session");
          return;
        }
        console.error("[lilygo-docs] MCP message request");
        await session.handlePostMessage(req, res);
        return;
      }
      res.writeHead(404).end("Not found");
    } catch (error) {
      console.error("[lilygo-docs] HTTP request failed:", error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  if (intervalMinutes) {
    const timer = setInterval(syncDocs, intervalMinutes * 60_000);
    timer.unref();
    http.on("close", () => clearInterval(timer));
  }
  return http;
}

export async function startServer(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const http = await createHttpServer();
  http.listen(port, () => {
    console.error(`[lilygo-docs] v${VERSION} listening on port ${port} (/mcp, /sse, /messages, /health, /webhook)`);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await startServer();
}
