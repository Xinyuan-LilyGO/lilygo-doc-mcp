import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, VERSION } from "../dist/index.js";

async function fixture(t, en, zh) {
  const root = await mkdtemp(join(tmpdir(), "lilygo-resources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [language, text] of [["en", en], ["zh", zh]]) {
    if (!text) continue;
    const dir = join(root, language, "products", "test", "demo-board");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.md"), text);
  }
  const server = createMcpServer(join(root, "en", "products"));
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => { await client.close(); await server.close(); });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  assert.equal(client.getServerVersion().version, VERSION);
  return (name, args) => client.callTool({ name, arguments: args });
}

test("SKU filters and product queries support multiple SKUs, ignore placeholders and retain text JSON", async t => {
  const call = await fixture(t, `---
title: Demo Board
tags: LoRa, GPS
---
<SkuBadge sku="K1-A" />
<SkuBadge sku="A2+Q3" />
<SkuBadge sku="N/A" />
<SkuBadge sku="K1-A" />
~~~html
<SkuBadge sku="EXAMPLE" />
~~~
## Specifications
| Feature | Specification |
| --- | --- |
| Radio | LoRa |`);
  const list = await call("list_products", { sku: "k1-a", tags: "lora,gps" });
  assert.deepEqual(list.structuredContent.products, JSON.parse(list.content[0].text));
  assert.deepEqual(list.structuredContent.products[0].skus, ["K1-A", "A2+Q3"]);
  assert.equal((await call("list_products", { sku: "K1" })).structuredContent.products.length, 0);
  assert.equal((await call("list_products", { keyword: "a2+q" })).structuredContent.products.length, 1);
  const specs = await call("get_product_specs", { product: "A2+q3" });
  assert.deepEqual(specs.structuredContent, JSON.parse(specs.content[0].text));
  assert.equal(specs.structuredContent.parameters[0].Specification, "LoRa");
  assert.equal((await call("search_products", { query: "K1-A" })).structuredContent.results[0].product, "demo-board");
  assert.equal((await call("get_product_specs", { product: "N/A" })).isError, true);
});

test("resource queries resolve safe links and handle old headings, spaces and fenced examples", async t => {
  const call = await fixture(t, `## Schematic
- [Board PDF](/products/test/board%20rev1.pdf)
- [Second](./schematic.pdf)
- [Duplicate](./schematic.pdf)
- [Ignore](file:///Users/local/file.pdf)
- [Parent board](../parent/)
## Datasheet
* [Display](</datasheet/screen 规格.pdf>)
* [Vendor](https://example.org/component)
~~~md
[Example](/fake.pdf)
~~~
## Software Development
- [Source](https://example.org/repo)`);
  const r = await call("get_product_resources", { product: "demo-board" });
  const { docUrl, schematics, datasheets } = r.structuredContent;
  assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
  assert.equal(docUrl, "https://wiki.lilygo.cc/products/test/demo-board/");
  assert.deepEqual(schematics.map(l => l.url), ["https://wiki.lilygo.cc/products/test/board%20rev1.pdf", docUrl + "schematic.pdf"]);
  assert.equal(datasheets.length, 2);
  assert.deepEqual(r.structuredContent.related.map(l => l.title), ["Parent board"]);
  assert.equal(decodeURI(datasheets[0].url), "https://wiki.lilygo.cc/datasheet/screen 规格.pdf");
  const part = await call("get_product", { product: "demo-board", section: "datasheets" });
  assert.deepEqual(part.structuredContent.links, datasheets);
  assert.doesNotMatch(part.content[0].text, /Software Development/);
});

test("English and Chinese catalogs stay separate, including automatic Chinese search", async t => {
  const call = await fixture(t, "## Overview\nEnglish only", "## 概述\n麦克风\n## 原理图\n[原理图](/board.pdf)");
  const args = { product: "demo-board", section: "overview" };
  assert.match((await call("get_product", args)).content[0].text, /English only/);
  assert.match((await call("get_product", { ...args, language: "zh" })).content[0].text, /麦克风/);
  const zh = await call("search_products", { query: "麦克风" });
  assert.equal(zh.structuredContent.language, "zh");
  assert.match(zh.structuredContent.results[0].docUrl, /\/zh\/products\//);
  const en = await call("search_products", { query: "麦克风", language: "en" });
  assert.deepEqual(en.structuredContent.results, []);
  const res = await call("get_product_resources", { product: "demo-board", language: "zh" });
  assert.equal(res.structuredContent.schematics[0].url, "https://wiki.lilygo.cc/board.pdf");
});

test("missing language is reported instead of returning a different language", async t => {
  const call = await fixture(t, "## Overview\nOnly English");
  const r = await call("list_products", { language: "zh" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /unavailable/);
});
