export function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };
  const data: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return { data, body: match[2] };
}

export function extractShopLink(body: string): string {
  const m = body.match(/<ShopLink\b[^>]*\bhref=["']([^"']+)["']/i);
  return m ? m[1] : "";
}

// Match complete headings so that, for instance, "Modem Specifications"
// cannot replace the board's "Specifications" section.
const sectionHeadings = {
  overview: /^(?:overview|概述)$/i,
  quickstart: /^(?:quick[ -]?start|快速开始)$/i,
  features: /^(?:key[ -]?features|主要特性|主要特点)$/i,
  parameters: /^(?:product[ -]?parameters?|specifications|产品参数)$/i,
  pins: /^(?:pinout(?: diagram)?|pins?[ -]?(?:diagram|map(?:ping)?)|引脚图|引脚映射)$/i,
  faq: /^(?:faq|常见问题)$/i,
  schematic: /^(?:schematics?|原理图)$/i,
  datasheets: /^(?:data[ -]?sheets?|数据手册)$/i,
  software: /^(?:software development|software libraries|软件开发)$/i,
  changelog: /^(?:changelog|version history|版本迭代|版本历史)$/i,
};

// Keep code examples in returned sections without treating their contents as
// headings or hardware data.
function* markdownLines(text: string) {
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    }
    yield { line, inCode: Boolean(marker || fence) };
  }
}

export function extractSection(body: string, section: keyof typeof sectionHeadings): string {
  let inside = false;
  let sectionLevel = 2;
  const collected: string[] = [];

  for (const { line, inCode } of markdownLines(body)) {
    const hMatch = !inCode && line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      if (inside) {
        if (level <= sectionLevel) break;
      } else if (sectionHeadings[section].test(hMatch[2].trim())) {
        inside = true;
        sectionLevel = level;
        continue;
      }
    }
    if (inside) collected.push(line);
  }
  return collected.join("\n").trim();
}

export function parseMarkdownTables(text: string): Array<Record<string, string>[]> {
  const results: Array<Record<string, string>[]> = [];
  let headers: string[] | null = null;
  let rows: Record<string, string>[] = [];

  const flush = () => {
    if (headers && rows.length) results.push(rows);
    headers = null;
    rows = [];
  };

  for (const { line, inCode } of markdownLines(text)) {
    if (inCode || !line.trim().startsWith("|")) { flush(); continue; }
    const cells = line.trim().slice(1).replace(/(?<!\\)\|$/, "")
      .split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
    if (cells.every((c) => /^[-: ]+$/.test(c))) continue;
    if (!headers) {
      // Repeated headers such as "| LED | LED |" are valid in pin tables.
      // Keep the last column's existing key and retain previously lost cells.
      headers = cells.map((name, i) =>
        cells.lastIndexOf(name) === i ? name : `${name} (column ${i + 1})`
      );
    } else {
      rows.push(Object.fromEntries(headers.map((name, i) => [name, cells[i] ?? ""])));
    }
  }
  flush();
  return results;
}

export function extractSkus(body: string): string[] {
  const skus = new Set<string>();
  for (const { line, inCode } of markdownLines(body)) {
    if (inCode) continue;
    for (const match of line.matchAll(/<SkuBadge\b[^>]*\bsku\s*=\s*["']([^"']+)["']/gi)) {
      const sku = match[1].trim();
      if (sku && !/^(?:n\/?a|tbd|pending|-|待补充)$/i.test(sku)) skus.add(sku);
    }
  }
  return [...skus];
}

// VitePress serves assets from the site root, including on Chinese pages.
// Keep Markdown labels and the original order. Never fetch linked documents.
export function resourceLinks(section: string, docUrl: string) {
  const links = new Map<string, { title: string; url: string }>();
  for (const { line, inCode } of markdownLines(section)) {
    if (inCode) continue;
    const pattern = /(?<!!)\[([^\]]+)\]\((?:<([^>]+)>|((?:[^()\s]|\([^()]*\))+))(?:\s+"[^"]*")?\)|<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi;
    for (const m of line.matchAll(pattern)) {
      const target = m[2] ?? m[3] ?? m[4];
      if (target.startsWith("#") || !URL.canParse(target, docUrl)) continue;
      const url = new URL(target, docUrl);
      if (!["https:", "http:"].includes(url.protocol)) continue;
      if (!links.has(url.href)) {
        links.set(url.href, { title: (m[1] ?? m[5]).trim(), url: url.href });
      }
    }
  }
  return [...links.values()];
}
