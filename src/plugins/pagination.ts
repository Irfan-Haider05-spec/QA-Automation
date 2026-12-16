/**
 * List routes return pages, never every record at once. For each list answer of the API (read
 * only), the check looks for:
 *
 *  - pagination in the answer: total/page/next/cursor/hasMore fields, a Link header with
 *    rel="next", or X-Total-Count;
 *  - a page size the API honours: limit, per_page, pageSize, page_size, size, take or first = 1
 *    must return one record;
 *  - a page size the API caps: with limit=100000 a paginated list must not return thousands.
 *
 * A list with 0 or 1 record can't show pagination; it is noted, not judged.
 */
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { listOf, readGets, type Read } from "./api-reads.js";

const META = /^(total|totalcount|total_count|totalitems|total_items|count|page|pages|totalpages|total_pages|pagecount|page_count|currentpage|current_page|perpage|per_page|pagesize|page_size|limit|offset|next|nextcursor|next_cursor|cursor|endcursor|hasmore|has_more|hasnext|has_next|hasnextpage|nextpage|next_page|nextpagetoken|next_page_token|continuation|links|pagination|pageinfo|meta|_links)$/i;
export const SIZE_PARAMS = ["limit", "per_page", "pageSize", "page_size", "size", "take", "first", "perPage"];
const DEFAULT_MAX = 100;

/** Pagination fields in the answer (top level, or inside meta/pagination/pageInfo), or in headers */
export function paginationIn(body: unknown, headers: Headers): string | null {
  const link = headers.get("link");
  if (link && /rel="?next"?/i.test(link)) return "Link header (rel=next)";
  if (headers.get("x-total-count")) return "X-Total-Count header";
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const seen = new Set<string>();
  const walk = (o: Record<string, unknown>, depth: number) => {
    for (const [k, v] of Object.entries(o)) {
      // A container (meta, pagination) is walked; its own name isn't a field
      if (META.test(k) && (v === null || typeof v !== "object")) seen.add(k);
      if (depth < 2 && v && typeof v === "object" && !Array.isArray(v) && /^(meta|pagination|pageinfo|page_info|_links|links|data)$/i.test(k)) {
        if (/^(pagination|pageinfo|page_info|_links)$/i.test(k)) seen.add(k);
        walk(v as Record<string, unknown>, depth + 1);
      }
    }
  };
  walk(body as Record<string, unknown>, 0);
  // "count" alone, or "limit"/"offset" alone, says little; two signals, or one that can only mean paging
  const strong = [...seen].filter((k) => /^(totalpages|total_pages|nextcursor|next_cursor|hasmore|has_more|hasnext|has_next|hasnextpage|nextpage|next_page|nextpagetoken|next_page_token|endcursor|pageinfo|pagination|_links|continuation)$/i.test(k));
  if (strong.length || seen.size >= 2) return `fields: ${[...seen].slice(0, 4).join(", ")}`;
  return null;
}

export const paginationPlugin: QaPlugin = {
  name: "pagination",
  layer: "api",
  description: "List routes return pages: pagination in the answer, a page size that is honoured and capped",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    const max = Number((ctx.config.pluginSettings?.pagination as { maxItems?: number } | undefined)?.maxItems ?? DEFAULT_MAX);
    const reads = (await readGets(ctx)).map((r) => ({ r, list: listOf(r.res.json) })).filter((x) => x.list) as Array<{ r: Read; list: { items: unknown[]; at: string } }>;
    if (!reads.length) throw new SkipError("No list route answered (GET routes without parameters, with an account that may use them)");
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const send = (r: Read, query: string) => ctx.http!.send({ method: "GET", path: r.path + (r.path.includes("?") ? "&" : "?") + query, headers: r.headers, retry: false });

    for (const { r, list } of reads) {
      const n = list.items.length;
      const meta = paginationIn(r.res.json, r.res.headers);
      if (n <= 1 && !meta) { cases.push({ name: `${r.key}: ${n} record(s), can't tell`, status: "skipped" }); continue; }
      // Which page-size parameter does it honour?
      let honoured: string | null = null;
      if (n > 1) for (const p of SIZE_PARAMS) {
        const res = await send(r, `${p}=1`);
        const l = listOf(res.json);
        if (res.status >= 200 && res.status < 300 && l && l.items.length === 1) { honoured = p; break; }
      }
      const ev = { url: r.res.url, status: r.res.status };
      if (!meta && !honoured) {
        const big = n >= max;
        cases.push({ name: `${r.key}: ${n} records, no pagination`, status: "failed" });
        findings.push({
          plugin: "pagination", severity: big ? "medium" : "low", category: "performance", target: r.key,
          title: big ? `GET ${r.route.path} returns ${n} records at once, with no pagination` : `GET ${r.route.path} has no pagination (${n} records today)`,
          detail: `The answer has no page information (total, next, cursor, Link header) and none of ${SIZE_PARAMS.join(", ")}=1 returned one record. ${big ? "Every request loads, sends and renders all of them." : "As data grows, every request will load all records."}`,
          remediation: "Return pages: accept a page size with a default (e.g. 20) and a maximum (e.g. 100), and return the total or a cursor for the next page.",
          evidence: ev,
        });
        continue;
      }
      // A page size that is honoured but has no default: without it, every record comes back
      if (!meta && honoured && n >= max) {
        cases.push({ name: `${r.key}: ${n} records unless ${honoured} is given`, status: "failed" });
        findings.push({
          plugin: "pagination", severity: "medium", category: "performance", target: r.key,
          title: `GET ${r.route.path} returns ${n} records unless ${honoured} is given`,
          detail: `${honoured}=1 works, but without it the API sends every record: clients that don't pass it (or old app versions) load the whole list.`,
          remediation: `Give ${honoured} a default (e.g. 20) and a maximum (e.g. 100) on the server, and return the total or a cursor.`,
          evidence: ev,
        });
        continue;
      }
      // Paginated: is the page size capped?
      const param = honoured ?? "limit";
      const huge = await send(r, `${param}=100000`);
      const hl = listOf(huge.json);
      const cap = Math.max(1000, n * 10);
      if (huge.status >= 200 && huge.status < 300 && hl && hl.items.length > cap) {
        cases.push({ name: `${r.key}: paginated, ${param}=100000 returned ${hl.items.length}`, status: "failed" });
        findings.push({
          plugin: "pagination", severity: "medium", category: "performance", target: r.key,
          title: `GET ${r.route.path}?${param}=100000 returns ${hl.items.length} records: the page size has no maximum`,
          detail: `The list is paginated (${meta ?? `${param} honoured`}), but any client can ask for every record in one request.`,
          remediation: `Cap ${param} on the server (e.g. at 100) and answer larger values with the maximum or a 400.`,
          evidence: { url: huge.url, status: huge.status },
        });
        continue;
      }
      cases.push({ name: `${r.key}: paginated (${[meta, honoured && `${honoured} honoured`].filter(Boolean).join("; ")})`, status: "passed" });
    }
    if (!cases.some((c) => c.status !== "skipped")) throw new SkipError(`Every list had 0 or 1 record, so pagination can't be seen (${cases.length} list(s))`);
    return { findings, cases, stats: { lists: cases.filter((c) => c.status !== "skipped").length } };
  },
};
