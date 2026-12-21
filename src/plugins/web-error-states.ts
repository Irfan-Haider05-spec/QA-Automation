/**
 * What users see when things go wrong, in a real browser:
 *
 *  - API failures (error boundaries): on pages that call the API, every API call is answered
 *    with a 500 inside the browser (and, on the first page, cut off as a network failure). The
 *    server never receives these calls, so nothing changes. The page must keep its frame
 *    (navigation, header), say that something failed, not throw uncaught errors, not log the
 *    user out, and not retry the failing call without pause.
 *  - A missing page: an address that doesn't exist shows a clear "not found" page with a way
 *    back, never a blank page or a stack trace.
 */
import crypto from "node:crypto";
import type { Page, Route } from "playwright";
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { leakIn } from "./error-pages.js";
import { open, pagesOf, shape, withApp } from "../web/session.js";
import { pageEvidence } from "../web/evidence.js";

const SAYS_ERROR = /error|failed|fail to|went wrong|try again|couldn'?t|could not|unable|unavailable|problem|oops|retry|not load|server/i;
const NOT_FOUND = /not found|404|doesn'?t exist|does not exist|no longer|can'?t find|cannot be found|couldn'?t find|page you|no such page|lost/i;
const OBSERVE_MS = 6000;
const STORM = 8;

type Mode = "500" | "network";
const isApi = (r: import("playwright").Request) => r.resourceType() === "fetch" || r.resourceType() === "xhr";

/** Load a page with every API call failing in the browser; what it shows, throws and retries */
async function loadFailing(page: Page, url: string, mode: Mode) {
  const calls = new Map<string, number>();
  const errors: string[] = [];
  const handler = async (route: Route) => {
    const req = route.request();
    if (!isApi(req)) return route.fallback();
    const key = `${req.method()} ${req.url().split("?")[0]}`;
    calls.set(key, (calls.get(key) ?? 0) + 1);
    if (mode === "network") return route.abort("failed");
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "Internal Server Error" }) });
  };
  const onError = (e: Error) => errors.push(`${e.name}: ${e.message}`.slice(0, 300));
  await page.route("**/*", handler);
  page.on("pageerror", onError);
  try {
    await open(page, url).catch(() => undefined);
    await page.waitForTimeout(OBSERVE_MS);
    return { ...(await shape(page)), url: page.url(), calls, errors };
  } finally {
    page.off("pageerror", onError);
    await page.unroute("**/*", handler);
  }
}

export const webErrorStatesPlugin: QaPlugin = {
  name: "web-error-states",
  layer: "web",
  description: "Pages survive failing API calls, and missing pages show a clear not-found page",
  needs: ["webApps"],
  async run(ctx: RunContext) {
    const findings: Finding[] = [], cases: CaseResult[] = [];
    let tested = 0;
    for (const app of ctx.config.web.apps.filter((a) => a.baseUrl)) {
      const paths = await pagesOf(ctx, app, 12);
      const loginPath = app.loginPath;
      const r = await withApp(ctx, app, async ({ page, url }) => {
        // ── A missing page ──
        const missing = `/veriq-missing-${crypto.randomBytes(3).toString("hex")}`;
        const status = await open(page, url(missing)).catch(() => undefined);
        const s = await shape(page);
        const landed = new URL(page.url()).pathname;
        const target = `${app.name} missing page`;
        const ev = pageEvidence(ctx.config, app, url(missing), ["See what a user gets for an address that doesn't exist (a mistyped or old link)."], { status });
        const leak = leakIn(s.text);
        const links = await page.locator("a[href]").count().catch(() => 0);
        // Compared with the full path: the app may live under a folder (https://x.io/admin)
        const redirected = landed.replace(/\/+$/, "") !== new URL(url(missing)).pathname.replace(/\/+$/, "");
        const missingBefore = findings.length;
        if (!s.unread) tested++;
        if (s.unread) cases.push({ name: `${app.name}: a missing page could not be read`, status: "skipped" });
        else if (leak) findings.push({ plugin: "web-error-states", severity: "high", category: "security", target, title: `A missing page shows ${leak}`, cwe: ["CWE-209"], evidence: ev,
          detail: `Opening ${missing} shows ${leak}: debug output is on for this host.`, remediation: "Turn off debug output for this host and serve a plain not-found page." });
        if (s.unread) { /* nothing to judge */ }
        else if (s.blank) findings.push({ plugin: "web-error-states", severity: "medium", category: "regression", target, title: "A missing page is blank", evidence: ev,
          detail: `Opening ${missing} (HTTP ${status ?? "?"}) shows an empty page: users can't tell a typo in the address from a broken app.`, remediation: "Add a catch-all route that renders a not-found page with a link back to the start." });
        else if (redirected) { /* sent somewhere that exists: acceptable */ }
        else if (!NOT_FOUND.test(s.text)) {
          findings.push({ plugin: "web-error-states", severity: "low", category: "quality", target, title: "A missing page doesn't say the page wasn't found", evidence: ev,
            detail: `Opening ${missing} answers HTTP ${status ?? "?"} and shows the app without saying the address doesn't exist.`, remediation: "Render a not-found page for unknown addresses, with a link back to the start." });
        } else if (!links && !(await page.getByRole("button").count().catch(() => 0))) {
          findings.push({ plugin: "web-error-states", severity: "low", category: "quality", target, title: "The not-found page has no way back", evidence: ev,
            detail: "It says the page wasn't found but offers no link or button.", remediation: "Add a link to the start page." });
        }
        if (!s.unread) cases.push({ name: `${app.name}: a missing page (HTTP ${status ?? "?"}${redirected ? `, leads to ${landed}` : ""})`, status: findings.length > missingBefore ? "failed" : "passed" });

        // ── Failing API calls ──
        let failing = 0;
        for (const p of paths) {
          if (failing >= 4) break;
          // Normal load first: does this page call the API, and what is its frame?
          let apiCalls = 0;
          const count = (req: import("playwright").Request) => { if (isApi(req)) apiCalls++; };
          page.on("request", count);
          const ok = await open(page, url(p)).then(() => true, () => false);
          page.off("request", count);
          if (!ok || !apiCalls) continue;
          const normal = await shape(page);
          if (normal.blank || normal.unread) continue;
          failing++;
          for (const mode of (failing === 1 ? ["500", "network"] : ["500"]) as Mode[]) {
            const f = await loadFailing(page, url(p), mode);
            const t = `${app.name} ${p}`;
            if (f.unread) { cases.push({ name: `${t}: could not be read`, status: "skipped" }); continue; }
            const what = mode === "500" ? "every API call answers 500" : "the API can't be reached";
            const evidence = pageEvidence(ctx.config, app, url(p), [mode === "500"
              ? "Make the API answer 500 (stop it, or block its requests in the developer tools: Network → right-click → Block request URL), then reload."
              : "Go offline in the developer tools (Network → Offline), then reload."], { log: [...f.calls].slice(0, 5).map(([k, n]) => `${k} ×${n}`).join("\n") });
            const before = findings.length;
            const bounced = new URL(f.url).pathname.startsWith(loginPath) && !p.startsWith(loginPath);
            if (bounced) findings.push({ plugin: "web-error-states", severity: "medium", category: "regression", target: t, title: `When ${what}, the page logs the user out`, evidence,
              detail: "A server error is treated like an expired session: users lose their place and anything they typed.", remediation: "Log out only on 401 (and only after a failed token refresh); show an error message for 5xx and network failures." });
            else if (f.blank) findings.push({ plugin: "web-error-states", severity: "high", category: "regression", target: t, title: `When ${what}, the whole page goes blank`, evidence,
              detail: "One failed request takes down the entire page (white screen): an uncaught error unmounts the app.", remediation: "Wrap each page section in an error boundary that shows a message and a retry button, and handle rejected API calls where they are made." });
            else if (normal.frame > 0 && f.frame === 0) findings.push({ plugin: "web-error-states", severity: "medium", category: "regression", target: t, title: `When ${what}, the navigation disappears`, evidence,
              detail: "The page's frame (navigation, header) is replaced by an error, so users can't go anywhere else.", remediation: "Put the error boundary around the page content, not around the whole app layout." });
            else if (!SAYS_ERROR.test(f.text) && !f.alerts.length) findings.push({ plugin: "web-error-states", severity: "low", category: "quality", target: t, title: `When ${what}, the page doesn't say anything failed`, evidence,
              detail: "The page looks normal but empty: users can't tell that their data didn't load and may act on it.", remediation: "Show an error message with a retry button where the data would be." });
            for (const e of [...new Set(f.errors)].slice(0, 2)) findings.push({ plugin: "web-error-states", severity: "medium", category: "regression", target: t, title: `Uncaught JavaScript error when ${what}: ${e.slice(0, 120)}`, evidence,
              detail: "The failure isn't handled where the request is made.", remediation: "Catch rejected API calls (try/catch around await, .catch on promises, the data library's error state)." });
            const storm = [...f.calls].filter(([, n]) => n > STORM);
            if (storm.length) findings.push({ plugin: "web-error-states", severity: "medium", category: "performance", target: t, title: `When ${what}, the page retries without pause (${storm[0][1]} calls in ${OBSERVE_MS / 1000} s)`, evidence,
              detail: `${storm.map(([k, n]) => `${k}: ${n} times`).join("\n")}\nWhen the server is struggling, every open page multiplies the load and keeps it down.`, remediation: "Retry at most 2–3 times with growing pauses (exponential backoff with jitter), and stop retrying on 4xx." });
            cases.push({ name: `${t}: ${what}`, status: findings.length > before ? "failed" : "passed" });
          }
        }
        if (!failing) cases.push({ name: `${app.name}: no page that calls the API was found`, status: "skipped" });
      });
      if (r.loginError) findings.push({ plugin: "web-error-states", severity: "high", category: "env", target: `${app.name} login`, title: `Could not log in to the ${app.name} dashboard: ${r.loginError}`, detail: "No page was checked." });
    }
    if (!tested) throw new SkipError(findings.length ? findings.map((f) => f.title).join("; ") : "No dashboard could be opened");
    return { findings, cases };
  },
};
