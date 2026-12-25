import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Catalog, type Language, matchesName, type Product, search } from "./catalog.js";
import { extractSection } from "./markdown.js";

const language = z.enum(["en", "zh"]).optional()
  .describe("Document language. Defaults to the main catalog. Chinese search terms prefer zh when installed.");
const productInput = {
  product: z.string().trim().min(1).describe("Product name, folder slug or exact SKU, e.g. T-Deck, t-deck or H666"),
  language,
};
const pageFields = {
  category: z.string(), product: z.string(), title: z.string(), shopLink: z.string(),
  skus: z.array(z.string()), docUrl: z.string(),
};
const productFields = { ...pageFields, tags: z.array(z.string()) };
const table = z.array(z.record(z.string(), z.string()));
const links = z.array(z.object({ title: z.string(), url: z.string() }));
const provenance = { language: z.string(), revision: z.string().nullable() };
const annotations = { readOnlyHint: true, openWorldHint: false };

function log(tool: string, args: Record<string, unknown>) {
  console.error(`[lilygo-docs] MCP request ${JSON.stringify({ tool, arguments: args })}`);
}

function error(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function result(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

function asJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

type Source = { language: Language; revision: string | null };

export function registerTools(server: McpServer, getCatalog: () => Promise<Catalog>) {
  async function select(lang?: Language, query = "") {
    const catalog = await getCatalog();
    const language = lang ?? (catalog.languages.has("zh") && /\p{Script=Han}/u.test(query) ? "zh" : catalog.main);
    const products = catalog.languages.get(language);
    if (!products) throw new Error(`Language "${language}" unavailable. Available: ${[...catalog.languages.keys()].join(", ")}.`);
    return { products, source: { language, revision: catalog.docs.commit } };
  }

  async function forProduct(
    args: { product: string; language?: Language },
    respond: (product: Product, source: Source) => CallToolResult,
  ) {
    const { products, source } = await select(args.language);
    const matches = products.filter(p => matchesName(p, args.product));
    if (!matches.length) return error(`Product "${args.product}" not found. Use list_products to see available products.`);
    if (matches.length > 1) return error(`Ambiguous product. Specify a slug: ${matches.map(p => p.meta.product).join(", ")}.`);
    return respond(matches[0], source);
  }

  server.registerTool("list_products", {
    annotations,
    description: "List LILYGO products and SKUs. Optionally filter by series, tags, keyword or an exact SKU.",
    inputSchema: {
      language,
      series: z.string().optional().describe("Series folder name, e.g. t-deck-series"),
      tags: z.string().optional().describe("Comma-separated tags to match together, e.g. LoRa,GPS"),
      keyword: z.string().optional().describe("Text in the product name, slug, tags or SKU"),
      sku: z.string().trim().min(1).optional().describe("Exact SKU, e.g. H666"),
    },
    outputSchema: { ...provenance, products: z.array(z.object(productFields)) },
  }, async args => {
    log("list_products", args);
    const { products, source } = await select(args.language, args.keyword);
    const tags = (args.tags ?? "").toLowerCase().split(",").map(t => t.trim()).filter(Boolean);
    const keyword = args.keyword?.trim().toLowerCase();
    const sku = args.sku?.toLowerCase();
    const list = products.map(p => p.meta).filter(p =>
      (!args.series || p.category.toLowerCase() === args.series.toLowerCase()) &&
      (!sku || p.skus.some(s => s.toLowerCase() === sku)) &&
      tags.every(t => p.tags.some(tag => tag.toLowerCase().includes(t))) &&
      (!keyword || [p.title, p.product, ...p.tags, ...p.skus].some(v => v.toLowerCase().includes(keyword)))
    );
    return result(asJson(list), { ...source, products: list });
  });

  server.registerTool("get_product", {
    annotations,
    description: "Read a product page and guide, or only the requested section. Use pins for diagrams, bus notes and mapping tables.",
    inputSchema: {
      ...productInput,
      section: z.enum(["all", "overview", "quickstart", "features", "parameters", "pins", "faq",
        "schematic", "datasheets", "software", "changelog"]).default("all"),
    },
  }, async args => {
    log("get_product", args);
    const { section } = args;
    return forProduct(args, (p, source) => {
      const text = section === "all" ? p.all :
        section === "quickstart" ? p.quickstart : extractSection(p.body, section);
      if (!text) return error(`Section "${section}" not found in ${p.meta.title} documentation.`);
      return result(`# ${p.meta.title}\n\n${text}`, {
        ...source, product: p.meta.product, section, docUrl: p.meta.docUrl, guideUrl: p.guideUrl,
        ...(section === "schematic" && { links: p.resources.schematics }),
        ...(section === "datasheets" && { links: p.resources.datasheets }),
      });
    });
  });

  server.registerTool("get_product_guide", {
    annotations,
    description: "Read the programming guide (SDK, build settings, dependencies, examples), falling back to the product's Quick Start section.",
    inputSchema: productInput,
  }, async args => {
    log("get_product_guide", args);
    return forProduct(args, (p, source) => p.quickstart
      ? result(p.quickstart, { ...source, product: p.meta.product, guideUrl: p.guideUrl })
      : error(`Programming guide not found for "${args.product}".`));
  });

  server.registerTool("search_products", {
    annotations,
    description: "Search product pages and programming guides. Exact product titles, slugs and SKUs rank first.",
    inputSchema: {
      language, query: z.string().trim().min(1).describe("Product, SKU, chip, library or keywords"),
      max_results: z.number().int().min(1).max(20).default(10),
    },
    outputSchema: { ...provenance, results: z.array(z.object({ ...pageFields, excerpts: z.array(z.string()) })) },
  }, async args => {
    log("search_products", args);
    const { products, source } = await select(args.language, args.query);
    const results = search(products, args.query, args.max_results);
    return result(results.length ? asJson(results) : `No products found matching "${args.query}".`, { ...source, results });
  });

  server.registerTool("get_product_specs", {
    annotations,
    description: "Get product features, specification tables and pin tables. For mapping caveats also read get_product(section='pins').",
    inputSchema: productInput,
    outputSchema: {
      ...provenance, ...productFields, keyFeatures: z.array(z.string()), parameters: table,
      additionalParameterTables: z.array(table).optional(), pinTables: z.array(table),
    },
  }, async args => {
    log("get_product_specs", args);
    return forProduct(args, (p, source) => {
      const specs = { ...p.meta, ...p.specs, ...source };
      return result(asJson(specs), specs);
    });
  });

  server.registerTool("get_product_resources", {
    annotations,
    description: "Find SKUs, the official product page, shop and absolute links from schematic and datasheet sections. Links can include related files or vendor references.",
    inputSchema: productInput,
    outputSchema: { ...provenance, ...productFields, schematics: links, datasheets: links, related: links },
  }, async args => {
    log("get_product_resources", args);
    return forProduct(args, (p, source) => {
      const resources = { ...p.meta, ...p.resources, ...source };
      return result(asJson(resources), resources);
    });
  });
}
