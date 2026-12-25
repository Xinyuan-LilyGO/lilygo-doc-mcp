import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  extractSection, extractShopLink, extractSkus, parseFrontmatter, parseMarkdownTables, resourceLinks,
} from "./markdown.js";

const execFileAsync = promisify(execFile);
export type Language = "en" | "zh";

async function readDocument(path: string) {
  try {
    return parseFrontmatter(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function directories(path: string) {
  const entries = await readdir(path, { withFileTypes: true });
  return entries.filter(e => e.isDirectory() && e.name !== "index" && !e.name.startsWith("."))
    .map(e => e.name).sort();
}

async function loadProduct(dir: string, language: Language, category: string, product: string) {
  const path = join(dir, category, product);
  const page = await readDocument(join(path, "index.md"));
  if (!page?.body.trim()) return;
  const { data, body } = page;
  const guide = (await readDocument(join(path, "quick-start.md")))?.body ?? "";
  const prefix = language === "zh" ? "zh/" : "";
  const docUrl = new URL(`${prefix}products/${encodeURIComponent(category)}/${encodeURIComponent(product)}/`,
    process.env.DOCS_BASE_URL ?? "https://wiki.lilygo.cc/").href;
  const meta = {
    category, product, title: data.title || product,
    tags: (data.tags ?? "").split(",").map(t => t.trim()).filter(Boolean),
    shopLink: extractShopLink(body), skus: extractSkus(body), docUrl,
  };
  const keyFeatures = extractSection(body, "features").split(/\r?\n/)
    .filter(line => /^\s*[-*+]\s+/.test(line))
    .map(line => line.replace(/^\s*[-*+]\s+/, "").trim());
  const [parameters = [], ...extra] = parseMarkdownTables(extractSection(body, "parameters"));
  const pinTables = parseMarkdownTables(extractSection(body, "pins"));
  const specs = { keyFeatures, parameters, ...(extra.length && { additionalParameterTables: extra }), pinTables };
  const schematics = resourceLinks(extractSection(body, "schematic"), docUrl);
  const datasheets = resourceLinks(extractSection(body, "datasheets"), docUrl);
  // Some sections also link to enclosure files, drivers or a parent board.
  const related = (link: { url: string }) =>
    /(?:\.(?:f3d|stl|step|jpg|jpeg|png|zip)|\/products\/[^/]+\/[^/]+\/)$/i.test(new URL(link.url).pathname);
  const resources = {
    schematics: schematics.filter(link => !related(link)),
    datasheets: datasheets.filter(link => !related(link)),
    related: [...schematics, ...datasheets].filter(related),
  };
  const quickstart = guide.trim() ? guide : extractSection(body, "quickstart");
  const guideUrl = guide.trim() ? new URL("quick-start.html", docUrl).href : docUrl;
  const all = guide.trim() ? `${body}\n\n---\n\n${guide}` : body;
  return { meta, body, all, quickstart, guideUrl, specs, resources, searchable: all.toLowerCase() };
}

export type Product = NonNullable<Awaited<ReturnType<typeof loadProduct>>>;

async function loadProducts(dir: string, language: Language) {
  const products: Product[] = [];
  for (const category of await directories(dir)) {
    const names = await directories(join(dir, category));
    const pages = await Promise.all(names.map(name => loadProduct(dir, language, category, name)));
    for (const page of pages) if (page) products.push(page);
  }
  return products.sort((a, b) => a.meta.product.localeCompare(b.meta.product, "en"));
}

async function revision(dir: string) {
  // A directory of test fixtures or a plain Markdown export may not be a Git checkout.
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "log", "-1", "--format=%H %cI"]);
    const [commit, committedAt] = stdout.trim().split(" ");
    return { commit, committedAt };
  } catch {
    return { commit: null, committedAt: null };
  }
}

export async function loadCatalog(directory: string) {
  const dir = resolve(directory);
  const main: Language = basename(dirname(dir)) === "zh" ? "zh" : "en";
  const other: Language = main === "zh" ? "en" : "zh";
  const products = await loadProducts(dir, main);
  if (!products.length) throw new Error("The documentation directory contains no product pages");
  const languages = new Map<Language, Product[]>([[main, products]]);
  if (basename(dir) === "products" && basename(dirname(dir)) === main) {
    const root = resolve(dir, "../..");
    if ((await directories(root)).includes(other)) {
      const second = join(root, other);
      if ((await directories(second)).includes("products")) {
        const pages = await loadProducts(join(second, "products"), other);
        if (pages.length) languages.set(other, pages);
      }
    }
  }
  const docs = {
    ...await revision(dir),
    loadedAt: new Date().toISOString(),
    languages: Object.fromEntries([...languages].map(([lang, list]) => [lang, list.length])),
    withParameters: products.filter(p => p.specs.parameters.length).length,
    withPinTables: products.filter(p => p.specs.pinTables.length).length,
    withQuickStart: products.filter(p => p.quickstart).length,
  };
  return { main, languages, docs, count: products.length };
}

export type Catalog = Awaited<ReturnType<typeof loadCatalog>>;

export function matchesName(p: Product, name: string) {
  const key = name.trim().toLowerCase().replace(/^lilygo\s+/, "").replace(/\s+/g, "-");
  return p.meta.product.toLowerCase() === key ||
    p.meta.title.toLowerCase().replace(/^lilygo\s+/, "").replace(/\s+/g, "-") === key ||
    p.meta.skus.some(sku => sku.toLowerCase() === key);
}

export function search(products: Product[], query: string, limit: number) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(t => t.length > 1))];
  const results = [];
  for (const p of products) {
    const exact = matchesName(p, query);
    const excerpts = new Set<string>();
    let score = 0;
    for (const term of terms) {
      let offset = 0;
      for (let n = 0; n < 3; n++) {
        const pos = p.searchable.indexOf(term, offset);
        if (pos < 0) break;
        score++;
        if (excerpts.size < 3) {
          const start = p.searchable.lastIndexOf("\n", pos) + 1;
          const end = p.searchable.indexOf("\n", pos);
          const line = p.all.slice(start, end < 0 ? undefined : end).trim();
          if (line.length > 5) excerpts.add(line.slice(0, 120));
        }
        offset = pos + term.length;
      }
    }
    if (exact || score) {
      const { category, product, title, shopLink, skus, docUrl } = p.meta;
      results.push({ exact, score, category, product, title, shopLink, skus, docUrl, excerpts: [...excerpts] });
    }
  }
  results.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score ||
    a.product.localeCompare(b.product, "en"));
  return results.slice(0, limit).map(({ exact, score, ...hit }) => hit);
}
