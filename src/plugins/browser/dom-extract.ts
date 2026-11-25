import type { BrowserExtractedItem, BrowserExtractMode } from "./types.ts";

export const DEFAULT_BROWSER_ACTION_TIMEOUT_MS = 15_000;
export const DEFAULT_BROWSER_MAX_SNAPSHOT_CHARS = 24_000;
export const DEFAULT_AUTH_WAIT_TIMEOUT_MS = 180_000;
export const DEFAULT_EXTRACT_CHUNK_LIMIT = 40;
export const MAX_EXTRACT_CHUNK_LIMIT = 100;
export const MAX_EXTRACT_SCAN_NODES = 2_000;
export const MAX_EXTRACT_TABLE_CELLS_PER_ROW = 100;
export const MAX_EXTRACT_ITEM_CHARS = 1_000;
export const MAX_EXTRACT_TOTAL_CHARS = 128_000;
export const MAX_REGEX_SAMPLE_CHARS = 2_000;

export interface BoundedDomExtractParams {
  readonly query: { readonly kind: "css" | "xpath"; readonly expr: string };
  readonly mode: BrowserExtractMode;
  readonly maxNodes: number;
  readonly maxCellsPerRow: number;
  readonly maxItemChars: number;
  readonly maxTotalChars: number;
}

export interface BoundedDomExtractRawResult {
  readonly items: readonly BrowserExtractedItem[];
  readonly budgetExceeded: boolean;
}

export function runBoundedDomExtractInPage(
  params: BoundedDomExtractParams,
): BoundedDomExtractRawResult {
  let totalChars = 0;
  let budgetExceeded = false;
  const clip = (text: string): string =>
    text.length > params.maxItemChars ? `${text.slice(0, params.maxItemChars)}...` : text;
  const consumeBudget = (len: number): boolean => {
    if (totalChars + len > params.maxTotalChars) {
      budgetExceeded = true;
      return false;
    }
    totalChars += len;
    return true;
  };

  const rootElements: Element[] = [];
  if (params.query.kind === "xpath") {
    const iter = document.evaluate(
      params.query.expr,
      document,
      null,
      XPathResult.ORDERED_NODE_ITERATOR_TYPE,
      null,
    );
    let node = iter.iterateNext();
    while (node) {
      if (node instanceof Element) {
        if (rootElements.length >= params.maxNodes) {
          budgetExceeded = true;
          break;
        }
        rootElements.push(node);
      }
      node = iter.iterateNext();
    }
  } else {
    const matched = document.querySelectorAll(params.query.expr);
    const limit = Math.min(matched.length, params.maxNodes);
    if (matched.length > params.maxNodes) {
      budgetExceeded = true;
    }
    for (let i = 0; i < limit; i++) {
      const el = matched.item(i);
      if (el) rootElements.push(el);
    }
  }

  if (params.mode === "table_rows") {
    const rows: string[][] = [];
    let scannedRows = 0;
    const collectRow = (tr: Element): boolean => {
      if (++scannedRows > params.maxNodes) {
        budgetExceeded = true;
        return false;
      }
      const cellNodes = tr.querySelectorAll(":scope > th, :scope > td");
      const cellLimit = Math.min(cellNodes.length, params.maxCellsPerRow);
      if (cellNodes.length > params.maxCellsPerRow) {
        budgetExceeded = true;
      }
      const cells: string[] = [];
      let hasText = false;
      let rowCost = 0;
      for (let c = 0; c < cellLimit; c++) {
        const cell = cellNodes.item(c);
        const text = clip((cell?.textContent ?? "").replace(/\s+/g, " ").trim());
        if (text.length > 0) hasText = true;
        rowCost += text.length + 2;
        cells.push(text);
      }
      if (hasText) {
        if (!consumeBudget(rowCost)) return false;
        rows.push(cells);
      }
      return true;
    };
    for (const el of rootElements) {
      if (el.tagName.toLowerCase() === "tr") {
        if (!collectRow(el)) break;
      } else {
        const trs = el.querySelectorAll("tr");
        for (let i = 0; i < trs.length; i++) {
          const tr = trs.item(i);
          if (tr && !collectRow(tr)) break;
        }
        if (budgetExceeded) break;
      }
    }
    return { items: rows as BrowserExtractedItem[], budgetExceeded };
  }

  if (params.mode === "links") {
    const links: Array<{ readonly text: string; readonly href: string }> = [];
    const seen = new Set<string>();
    let scannedLinks = 0;
    const pushAnchor = (a: Element): boolean => {
      if (++scannedLinks > params.maxNodes) {
        budgetExceeded = true;
        return false;
      }
      const href = (a as HTMLAnchorElement).href ?? "";
      if (!href.startsWith("http://") && !href.startsWith("https://")) return true;
      const text = clip((a.textContent ?? "").replace(/\s+/g, " ").trim());
      const safeHref = clip(href);
      const key = `${text}\0${safeHref}`;
      if (seen.has(key)) return true;
      if (!consumeBudget(text.length + safeHref.length + 4)) return false;
      seen.add(key);
      links.push({ text, href: safeHref });
      return true;
    };
    for (const el of rootElements) {
      if (el.tagName.toLowerCase() === "a") {
        if (!pushAnchor(el)) break;
      } else {
        const anchors = el.querySelectorAll("a[href]");
        for (let i = 0; i < anchors.length; i++) {
          const a = anchors.item(i);
          if (a && !pushAnchor(a)) break;
        }
        if (budgetExceeded) break;
      }
    }
    return { items: links as BrowserExtractedItem[], budgetExceeded };
  }

  const lines: string[] = [];
  const maxRawPerNode = params.maxTotalChars * 2;
  for (const el of rootElements) {
    const fullText = el instanceof HTMLElement ? el.innerText : (el.textContent ?? "");
    const boundedText =
      fullText.length > maxRawPerNode
        ? ((budgetExceeded = true), fullText.slice(0, maxRawPerNode))
        : fullText;
    let start = 0;
    while (start < boundedText.length) {
      let nl = boundedText.indexOf("\n", start);
      if (nl === -1) nl = boundedText.length;
      const rawLine = boundedText.slice(start, nl);
      start = nl + 1;
      const cleaned = clip(rawLine.replace(/\s+/g, " ").trim());
      if (cleaned.length === 0) continue;
      if (!consumeBudget(cleaned.length + 1)) break;
      lines.push(cleaned);
    }
    if (budgetExceeded) break;
  }
  return { items: lines as BrowserExtractedItem[], budgetExceeded };
}

export function isActiveElementPasswordInPage(): boolean {
  let el: Element | null = document.activeElement;
  for (let depth = 0; depth < 8 && el; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (el.tagName.toLowerCase() === "iframe") {
      try {
        const frameDoc = (el as HTMLIFrameElement).contentDocument;
        if (frameDoc?.activeElement) {
          el = frameDoc.activeElement;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  const autocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
  return (tag === "input" && type === "password") || autocomplete.includes("password");
}

export function filterExtractedItemsByRegex(
  items: readonly BrowserExtractedItem[],
  compiledRegex: RegExp | null,
): readonly BrowserExtractedItem[] {
  if (!compiledRegex) return items;
  return items.filter((item) => {
    compiledRegex.lastIndex = 0;
    let sample: string;
    if (typeof item === "string") {
      sample = item;
    } else if (Array.isArray(item)) {
      sample = item.join(" | ");
    } else {
      const link = item as { readonly text: string; readonly href: string };
      sample = `${link.text} ${link.href}`;
    }
    return compiledRegex.test(sample.slice(0, MAX_REGEX_SAMPLE_CHARS));
  });
}
