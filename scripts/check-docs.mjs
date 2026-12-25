// Run against the actual LILYGO documentation during CI and image builds.
// Keep assertions tied to the source pages rather than a fixed product count.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadCatalog, search } from "../dist/catalog.js";
import { createMcpServer, DOCS_DIR, VERSION } from "../dist/index.js";

const catalog = await loadCatalog(DOCS_DIR);
const server = createMcpServer(async () => catalog);
const client = new Client({ name: "lilygo-doc-check", version: VERSION });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([client.connect(a), server.connect(b)]);
async function query(name, args) {
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, `${name}: ${r.content[0].text.slice(0, 120)}`);
  return r;
}

try {
  assert.equal(client.getServerVersion().version, VERSION);
  for (const [language, products] of catalog.languages) {
    const input = { product: "t-deck", language };
    const deck = (await query("get_product_specs", input)).structuredContent;
    assert.ok(deck.parameters.length && deck.pinTables.length, "T-Deck missing specs or pins");
    const resources = (await query("get_product_resources", input)).structuredContent;
    assert.ok(resources.schematics.length && resources.datasheets.length, "T-Deck missing resources");
    const guide = await query("get_product_guide", { product: "t-display-cm0", language });
    assert.ok(guide.content[0].text.trim().length);
    const pins = await query("get_product", { product: "t-glass-v3", section: "pins", language });
    assert.match(pins.content[0].text, /GPIO/);

    for (const p of products) {
      const name = p.meta.product;
      assert.equal(search(products, name, 1)[0]?.product, name, `${language}/${name}: exact search`);
      assert.ok(p.quickstart, `${language}/${name}: missing Quick Start`);
      for (const [headings, count] of [
        [/^(?:Specifications|Product Parameters|产品参数)\s*$/im,
          Number(p.specs.parameters.length > 0) + (p.specs.additionalParameterTables?.length ?? 0)],
        [/^(?:Pinout|Pin Diagram|Pin Map|Pinout Diagram|引脚图)\s*$/im, p.specs.pinTables.length],
      ]) {
        const section = p.body.split(/^## /m).find(part => headings.test(part.split("\n", 1)[0]));
        if (section) {
          const tables = section.match(/^\|[ :|-]+\|[ \t]*\r?$/gm)?.length ?? 0;
          assert.equal(count, tables, `${language}/${name}: ${section.split("\n", 1)[0]}`);
        }
      }
    }
    console.log(`${language}: checked ${products.length} products at ${catalog.docs.commit}`);
  }
} finally {
  await client.close();
  await server.close();
}
