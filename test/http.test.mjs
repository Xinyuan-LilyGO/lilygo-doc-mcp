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
import { createHttpServer, VERSION } from "../dist/index.js";

async function start(t, webhookSecret, updateDocs) {
  const docsDir = await mkdtemp(join(tmpdir(), "lilygo-http-"));
  const dir = join(docsDir, "series", "sample");
  const page = join(dir, "index.md");
  await mkdir(dir, { recursive: true });
  await writeFile(page, "## Overview\nOld snapshot");
  const http = await createHttpServer({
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
