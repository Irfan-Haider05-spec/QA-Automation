/**
 * Search boxes don't send a request per key press. On each page with a search or filter box, the
 * check types a word at a fast typist's pace (70 ms per key) and records the requests the page
 * sends until it settles. Requests are attributed to the search by the typed text in their URL or
 * body: if several requests carry different beginnings of the word ("ve", "ver", "veri"…), the
 * box isn't debounced. Requests the page cancelled still reached the server, so they count.
 * Filtering in the page (no request at all) passes. The text typed is harmless and cleared after.
 */
import type { Page } from "playwright";
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { open, pagesOf, withApp } from "../web/session.js";
import { pageEvidence } from "../web/evidence.js";

export const TERM = "veriqtest";
const KEY_DELAY_MS = 70;
const SEARCH_BOX = [
  'input[type="search"]', '[role="searchbox"]', 'input[name*="search" i]', 'input[placeholder*="search" i]', 'input[aria-label*="search" i]',
  'input[name="q"]', 'input[name*="query" i]', 'input[placeholder*="filter" i]', 'input[aria-label*="filter" i]', 'input[placeholder*="find" i]',
].join(", ");

export interface SearchRequest { url: string; body: string; aborted: boolean }

/** The values a request carried: query values and the string values of its body (JSON, form or GraphQL variables) */
export function valuesOf(r: SearchRequest): string[] {
  const out: string[] = [];
  try { for (const v of new URL(r.url, "http://x").searchParams.values()) out.push(v); } catch { /* not a URL */ }
  const walk = (v: unknown) => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x); };
  try { walk(JSON.parse(r.body)); } catch { for (const v of new URLSearchParams(r.body).values()) out.push(v); }
  return out.map((v) => v.trim().toLowerCase());
}

/**
 * The beginnings of the typed word that requests carried as a value of their own ("?q=ver",
 * {"search":"veri"}). Paths are ignored, so /api/events is not mistaken for "ve".
 */
export function prefixesSent(requests: SearchRequest[], term = TERM): string[] {
  const out = new Set<string>();
  for (const r of requests) for (const v of valuesOf(r)) if (v.length >= 2 && term.startsWith(v)) out.add(v);
  return [...out].sort((a, b) => a.length - b.length);
}

async function tryBox(page: Page, box: ReturnType<Page["locator"]>) {
  const seen: SearchRequest[] = [];
  const failed = new Set<string>();
  const onRequest = (req: import("playwright").Request) => {
    if (!["fetch", "xhr"].includes(req.resourceType())) return;
    seen.push({ url: req.url(), body: (req.postData() ?? "").slice(0, 2000), aborted: false });
  };
  const onFailed = (req: import("playwright").Request) => { if (/ABORTED|cancel/i.test(req.failure()?.errorText ?? "")) failed.add(req.url()); };
  page.on("request", onRequest);
  page.on("requestfailed", onFailed);
  try {
    await box.click({ timeout: 5000 });
    await box.fill("");
    await box.pressSequentially(TERM, { delay: KEY_DELAY_MS });
    await page.waitForTimeout(2000);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  } finally {
    page.off("request", onRequest);
    page.off("requestfailed", onFailed);
    await box.fill("").catch(() => {});
  }
  for (const r of seen) r.aborted = failed.has(r.url);
  return seen;
}

export const webDebouncePlugin: QaPlugin = {
  name: "web-debounce",
  layer: "web",
  description: "Search and filter boxes wait for the user to stop typing before asking the server",
  needs: ["webApps"],
  async run(ctx: RunContext) {
    const findings: Finding[] = [], cases: CaseResult[] = [];
    let boxes = 0;
    for (const app of ctx.config.web.apps.filter((a) => a.baseUrl)) {
      const paths = await pagesOf(ctx, app, 15);
      const r = await withApp(ctx, app, async ({ page, url }) => {
        let tried = 0;
        for (const p of paths) {
          if (tried >= 5) break;
          if (await open(page, url(p)).catch(() => null) === null) continue;
          const box = page.locator(SEARCH_BOX).filter({ visible: true }).first();
          if (!(await box.count()) || !(await box.isEditable().catch(() => false))) continue;
          tried++; boxes++;
          const label = (await box.getAttribute("placeholder").catch(() => null)) || (await box.getAttribute("aria-label").catch(() => null)) || (await box.getAttribute("name").catch(() => null)) || "search box";
          const target = `${app.name} ${p} "${label.slice(0, 40)}"`;
          const sent = await tryBox(page, box).catch(() => null);
          if (!sent) { cases.push({ name: `${target}: could not type`, status: "skipped" }); continue; }
          const prefixes = prefixesSent(sent);
          const searchRequests = sent.filter((s) => prefixesSent([s]).length);
          const debounced = prefixes.length <= 2;
          cases.push({ name: `${target}: ${prefixes.length ? `${searchRequests.length} request(s) for ${TERM.length} key presses` : "filters in the page"}`, status: debounced ? "passed" : "failed" });
          if (debounced) continue;
          const aborted = searchRequests.filter((s) => s.aborted).length;
          findings.push({
            plugin: "web-debounce", severity: prefixes.length >= 6 ? "medium" : "low", category: "performance", target,
            title: `The search box sends a request for almost every key press (${searchRequests.length} for ${TERM.length} keys)`,
            detail: [
              `Typing "${TERM}" ${KEY_DELAY_MS} ms per key sent requests for ${prefixes.map((x) => `"${x}"`).join(", ")}.`,
              aborted ? `${aborted} of them were cancelled by the page, but they had already reached the server.` : "",
              "Each one costs a database query, and answers can arrive out of order and show results for an older word.",
            ].filter(Boolean).join("\n"),
            remediation: "Wait until typing stops before searching (a 250–400 ms debounce), cancel the previous request when a new one starts (AbortController), and skip searches shorter than 2–3 characters.",
            evidence: pageEvidence(ctx.config, app, url(p), ["Type a word quickly into the search box and watch the Network tab: a request per key press."], { log: searchRequests.slice(0, 6).map((s) => s.url.slice(0, 200)).join("\n") }),
          });
        }
      });
      if (r.loginError) findings.push({ plugin: "web-debounce", severity: "high", category: "env", target: `${app.name} login`, title: `Could not log in to the ${app.name} dashboard: ${r.loginError}`, detail: "No search box was tried." });
    }
    if (!boxes) throw new SkipError(findings.length ? findings.map((f) => f.title).join("; ") : "No search or filter box was found on the pages visited");
    return { findings, cases, stats: { searchBoxes: boxes } };
  },
};
