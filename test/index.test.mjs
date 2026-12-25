import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, resolveDefaultDocsDir } from "../dist/index.js";

async function createFixture() {
  const docsDir = await mkdtemp(join(tmpdir(), "lilygo-docs-"));
  const productDir = join(docsDir, "new-series", "demo-board");
  await mkdir(productDir, { recursive: true });
  await writeFile(
    join(productDir, "index.md"),
    "---\ntitle: Demo Board\ntags: ESP32-S3\n---\n\n# Demo Board\n\n## Overview\n\nHardware overview.\n",
  );
  await writeFile(
    join(productDir, "quick-start.md"),
    "---\ntitle: Demo Board Quick Start\n---\n\n# Demo Board Quick Start\n\n## Arduino\n\nInstall the UniqueGuideLibrary.\n",
  );
  return docsDir;
}

async function connectClient(docsDir) {
  const server = createMcpServer(docsDir);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

async function productTools(t, page, guide) {
  const docsDir = await mkdtemp(join(tmpdir(), "lilygo-product-"));
  t.after(() => rm(docsDir, { recursive: true, force: true }));
  const dir = join(docsDir, "test-series", "fixture");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.md"), page);
  if (guide !== undefined) await writeFile(join(dir, "quick-start.md"), guide);
  const { client, server } = await connectClient(docsDir);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return (name, section) => client.callTool({
    name,
    arguments: { product: "fixture", ...(section && { section }) },
  });
}

test("Specifications and the whole Pinout section are available as text and tables", async (t) => {
  const call = await productTools(t, `## Modem Specifications
| Other | Unrelated |
| --- | --- |
| Other | Unrelated |
## Specifications
| Feature | Value |
| --- | --- |
| Flash | Example |

### Bus details
| Part | Bus |
| --- | --- |
| Sensor | I2C |

## Pinout
<img src="/diagram.png" alt="Pinout">
### Pin Mapping
#### LED
| LED | LED |
| --- | --- |
| Host | Pin A |
### Other interface
| Signal | Connection |
| --- | --- |
| Power | NC |
## Dimensions
Not part of the pinout.`);
  const specs = JSON.parse((await call("get_product_specs")).content[0].text);
  assert.deepEqual(specs.parameters, [{ Feature: "Flash", Value: "Example" }]);
  assert.deepEqual(specs.additionalParameterTables, [[{ Part: "Sensor", Bus: "I2C" }]]);
  assert.deepEqual(specs.pinTables, [
    [{ "LED (column 1)": "Host", LED: "Pin A" }],
    [{ Signal: "Power", Connection: "NC" }],
  ]);
  const pins = (await call("get_product", "pins")).content[0].text;
  assert.match(pins, /diagram\.png/);
  assert.match(pins, /Other interface/);
  assert.doesNotMatch(pins, /Dimensions/);
  assert.match((await call("get_product", "parameters")).content[0].text, /Bus details/);
});

test("inline Quick Start is used once and code examples cannot end or create sections", async (t) => {
  const call = await productTools(t, `## Quick Start
~~~sh
# Example
## Specifications
~~~
### Arduino
Inline setup
## Pinout
### Camera
| Camera | Reset |
| --- | --- |
| Host | NC |
~~~text
| Fake | Data |
| --- | --- |
| X | Y |
~~~`);
  for (const result of [await call("get_product_guide"), await call("get_product", "quickstart")]) {
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /Inline setup/);
    assert.doesNotMatch(result.content[0].text, /Camera/);
  }
  const all = (await call("get_product", "all")).content[0].text;
  assert.equal(all.match(/Inline setup/g).length, 1);
  const specs = JSON.parse((await call("get_product_specs")).content[0].text);
  assert.deepEqual(specs.pinTables, [[{ Camera: "Host", Reset: "NC" }]]);
  assert.equal((await call("get_product", "parameters")).isError, true);
});

test("dedicated guide takes priority and historical section names still work", async (t) => {
  const call = await productTools(t, `## Quick Start
Inline instructions
## Product Parameters
| Feature | Value |
| --- | --- |
| MCU | Example |
## Pin Diagram
| Bus | Pin |
| --- | --- |
| SPI | NC |`, "Standalone instructions");
  const specs = JSON.parse((await call("get_product_specs")).content[0].text);
  assert.deepEqual(specs.parameters, [{ Feature: "MCU", Value: "Example" }]);
  assert.deepEqual(specs.pinTables, [[{ Bus: "SPI", Pin: "NC" }]]);
  assert.equal((await call("get_product_guide")).content[0].text, "Standalone instructions");
  assert.doesNotMatch((await call("get_product", "quickstart")).content[0].text, /Inline/);
});

test("Chinese headings and pending pinouts work with a Chinese docs directory", async (t) => {
  const call = await productTools(t, `## 快速开始
安装示例
## 主要特点
* 示例功能
## 产品参数
| 参数 | 值 |
| --- | --- |
| 型号 | 示例 |
## 引脚图
引脚待核实
## 常见问题
内容`);
  const specs = JSON.parse((await call("get_product_specs")).content[0].text);
  assert.deepEqual(specs.keyFeatures, ["示例功能"]);
  assert.deepEqual(specs.parameters, [{ 参数: "型号", 值: "示例" }]);
  assert.deepEqual(specs.pinTables, []);
  assert.match((await call("get_product", "pins")).content[0].text, /引脚待核实/);
  assert.equal((await call("get_product_guide")).content[0].text, "安装示例");
});

test("get_product_guide returns the dedicated quick-start document", async () => {
  const docsDir = await createFixture();
  const { client, server } = await connectClient(docsDir);
  try {
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "get_product_guide"));

    const result = await client.callTool({
      name: "get_product_guide",
      arguments: { product: "demo-board" },
    });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /UniqueGuideLibrary/);
  } finally {
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("default docs directory resolves inside the repository", () => {
  const moduleUrl = pathToFileURL("/workspace/lilygo-doc-mcp/dist/index.js").href;
  assert.equal(
    resolveDefaultDocsDir(moduleUrl),
    join("/workspace/lilygo-doc-mcp", "vendor/docs/en/products"),
  );
});

test("products in newly added category directories are discovered", async () => {
  const docsDir = await createFixture();
  const { client, server } = await connectClient(docsDir);
  try {
    const result = await client.callTool({ name: "list_products", arguments: {} });
    const products = JSON.parse(result.content[0].text);
    assert.equal(products[0].category, "new-series");
    assert.equal(products[0].product, "demo-board");
  } finally {
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("get_product quickstart and all sections include the dedicated guide", async () => {
  const docsDir = await createFixture();
  const { client, server } = await connectClient(docsDir);
  try {
    const quickstart = await client.callTool({
      name: "get_product",
      arguments: { product: "demo-board", section: "quickstart" },
    });
    assert.match(quickstart.content[0].text, /UniqueGuideLibrary/);

    const all = await client.callTool({
      name: "get_product",
      arguments: { product: "demo-board", section: "all" },
    });
    assert.match(all.content[0].text, /Hardware overview/);
    assert.match(all.content[0].text, /UniqueGuideLibrary/);
  } finally {
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("search_products prefers exact names to repeated references and breaks ties consistently", async () => {
  const docsDir = await createFixture();
  for (const name of ["c-module", "a-module"]) {
    const dir = join(docsDir, "new-series", name);
    await mkdir(dir);
    await writeFile(join(dir, "index.md"), "Demo Board Demo Board Demo Board\n");
  }
  const { client, server } = await connectClient(docsDir);
  try {
    for (const query of ["Demo Board", "demo-board"]) {
      const result = await client.callTool({ name: "search_products", arguments: { query } });
      const hits = JSON.parse(result.content[0].text);
      assert.equal(hits[0].product, "demo-board");
      assert.equal("exact" in hits[0], false);
      if (query === "Demo Board") {
        assert.deepEqual(hits.map(hit => hit.product), ["demo-board", "a-module", "c-module"]);
      }
    }
  } finally {
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("search_products searches quick-start documents", async () => {
  const docsDir = await createFixture();
  const { client, server } = await connectClient(docsDir);
  try {
    const result = await client.callTool({
      name: "search_products",
      arguments: { query: "UniqueGuideLibrary" },
    });
    const matches = JSON.parse(result.content[0].text);
    assert.equal(matches[0].product, "demo-board");
    assert.ok(matches[0].excerpts.some((excerpt) => excerpt.includes("UniqueGuideLibrary")));
  } finally {
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});

test("MCP tool requests are written to the server log", async () => {
  const docsDir = await createFixture();
  const { client, server } = await connectClient(docsDir);
  const messages = [];
  const originalConsoleError = console.error;
  console.error = (...args) => messages.push(args.join(" "));
  try {
    await client.callTool({
      name: "get_product_guide",
      arguments: { product: "demo-board" },
    });
    assert.ok(messages.some((message) =>
      message.includes("MCP request") &&
      message.includes("get_product_guide") &&
      message.includes("demo-board")
    ));
  } finally {
    console.error = originalConsoleError;
    await client.close();
    await server.close();
    await rm(docsDir, { recursive: true, force: true });
  }
});
