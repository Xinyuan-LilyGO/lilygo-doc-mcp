import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpServer, VERSION } from "../dist/index.js";

async function start(t, webhookSecret, updateDocs) {
  const docsDir = await mkdtemp(join(tmpdir(), "lilygo-http-"));
  const dir = join(docsDir, "series", "sample");
  const page = join(dir, "index.md");
  await mkdir(dir, { recursive: true });
  await writeFile(page, "## Overview\nOld snapshot");
  const http = await createHttpServer({
    allowedOrigins: ["https://trusted.example"],
    docsDir, webhookSecret, intervalMinutes: 0, updateDocs: () => updateDocs(page),
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(async () => {
    http.close();
    http.closeAllConnections();
    await rm(docsDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${http.address().port}`;
  const health = async () => (await fetch(base + "/health")).json();
  const send = async (secret, event = "push") => {
    const body = JSON.stringify({ ref: "refs/heads/master" });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const r = await fetch(base + "/webhook", {
      method: "POST", body,
      headers: { "x-github-event": event, "x-hub-signature-256": "sha256=" + signature },
    });
    await r.text();
    return r.status;
  };
  async function settled() {
    for (let i = 0; i < 150; i++) {
      const value = await health();
      if (value.sync.status !== "updating") return value;
      await pause(20);
    }
    assert.fail("sync did not finish");
  }
  return { health, send, settled, base };
}

test("Streamable HTTP discovers all tools and reads the latest catalog without a session", async t => {
  const { base, send, settled } = await start(t, "secret", page => writeFile(page, "## Overview\nNew snapshot"));
  const client = new Client({ name: "streamable-test", version: "1" });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"));
  await client.connect(transport);
  assert.equal(client.getServerVersion().version, VERSION);
  assert.equal(transport.sessionId, undefined);
  assert.deepEqual((await client.listResources()).resources, []);
  assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "get_product", "get_product_guide", "get_product_resources",
    "get_product_specs", "list_products", "search_products",
  ]);
  const read = () => client.callTool({
    name: "get_product", arguments: { product: "sample", section: "overview" },
  });
  const [first, list] = await Promise.all([read(), client.callTool({ name: "list_products", arguments: {} })]);
  assert.match(first.content[0].text, /Old snapshot/);
  assert.equal(list.structuredContent.products[0].product, "sample");
  assert.equal(await send("secret"), 202);
  assert.equal((await settled()).sync.status, "ok");
  assert.match((await read()).content[0].text, /New snapshot/);
});

test("Streamable HTTP accepts POSTs on both URLs and rejects untrusted origins", async t => {
  const { base } = await start(t, "");
  for (const path of ["/mcp", "/sse"]) {
    const post = (body, headers = {}) => fetch(base + path, {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const ping = { id: 1, method: "ping" };
    assert.equal((await post(ping, { Origin: "https://untrusted.example" })).status, 403);
    assert.equal((await post(ping, { Accept: "application/json" })).status, 406);
    const response = await post(ping, { Origin: "https://trusted.example" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json/);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: {} });
    const notification = await post({ method: "notifications/initialized" });
    assert.equal(notification.status, 202);
    assert.equal(await notification.text(), "");
  }
  for (const method of ["GET", "DELETE"]) {
    const response = await fetch(base + "/mcp", { method, headers: { Accept: "text/event-stream" } });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  }
});

test("a Codex metadata probe on the legacy URL does not open an SSE connection", async t => {
  const { base } = await start(t, "");
  const response = await fetch(base + "/sse", {
    headers: { Accept: "*/*", "MCP-Protocol-Version": "2024-11-05" },
  });
  assert.equal(response.status, 406);
});

test("the webhook is disabled when the secret is empty", async t => {
  const { send } = await start(t, "", () => assert.fail("unexpected update"));
  assert.equal(await send("untrusted"), 503);
});

test("signed updates replace complete snapshots for active SSE clients and preserve them on failure", async t => {
  const secret = "local-test";
  let writes = 0;
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const { base, send, health, settled } = await start(t, secret, async page => {
    writes++;
    if (writes === 1) {
      await writeFile(page, "## Overview\nIncomplete");
      await wait;
    }
    if (writes === 3) {
      await rm(page);
      return;
    }
    await writeFile(page, `## Overview\nVersion ${writes}`);
  });
  const client = new Client({ name: "integration-test", version: "1" });
  t.after(async () => { finish(); await client.close(); });
  await client.connect(new SSEClientTransport(new URL(base + "/sse")));
  const read = async () => (await client.callTool({
    name: "get_product", arguments: { product: "sample", section: "overview" },
  })).content[0].text;
  const initial = await health();
  assert.equal(initial.version, VERSION);
  assert.equal(initial.products, 1);
  assert.equal(initial.docs.commit, null);
  assert.equal(initial.sync.status, "idle");
  assert.equal(client.getServerVersion().version, VERSION);
  assert.equal(await send("invalid"), 401);
  assert.equal(await send(secret, "ping"), 200);
  assert.equal(writes, 0);
  assert.equal(await send(secret), 202);
  assert.equal((await health()).sync.status, "updating");
  assert.match(await read(), /Old snapshot/);
  assert.equal(await send(secret), 202);
  assert.equal(await send(secret), 202);
  assert.equal(writes, 1);
  finish();
  const after = await settled();
  assert.equal(after.sync.status, "ok");
  assert.ok(after.sync.lastSuccessAt);
  assert.equal(writes, 2);
  assert.match(await read(), /Version 2/);
  assert.equal(await send(secret), 202);
  const failure = await settled();
  assert.equal(failure.sync.status, "error");
  assert.ok(failure.sync.lastFailureAt);
  assert.equal(failure.sync.lastSuccessAt, after.sync.lastSuccessAt);
  assert.deepEqual(failure.docs, after.docs);
  assert.equal(JSON.stringify(failure).includes(secret), false);
  assert.match(await read(), /Version 2/);
  assert.equal(await send(secret), 202);
  assert.equal((await settled()).sync.status, "ok");
  assert.match(await read(), /Version 4/);
});
