/**
 * Dashboard health from a logged-in crawl: uncaught JS errors, console errors,
 * failed API calls (4xx/5xx, CORS/network blocks), broken assets, blank
 * pages, pages that bounce back to login, and slow pages.
 */
import { dashboardDir, pageRules } from "../discovery/code-rules.js";
import type { WebAppConfig } from "../core/config.js";
import type { RunContext } from "../core/context.js";
import type { Finding, QaPlugin, VisitedPage } from "../core/types.js";
import { getCrawl } from "../web/crawler.js";
import { pageEvidence } from "../web/evidence.js";

const shortUrl = (u: string) => {
  try { const x = new URL(u); return x.pathname.replace(/[0-9a-f]{24}/gi, ":id"); } catch { return u; }
};

/** What each page's code refuses, when the run has the dashboard's code */
function rulesOf(ctx: RunContext, app: WebAppConfig) {
  if (!ctx.config.codeRules) return undefined;
  try {
    const dir = dashboardDir(app, ctx.configDir, ctx.config.web.apps.length);
    return dir ? pageRules(dir) : undefined;
  } catch (e: any) { ctx.log.debug(`rules in the code of ${app.name} not read: ${e?.message}`); return undefined; }
}

export const webCrawlPlugin: QaPlugin = {
  name: "web-crawl",
  layer: "web",
  description: "Logged-in crawl of each dashboard: JS errors, failed API calls, blank/slow pages",
  needs: ["webApps"],
  async run(ctx) {
    const findings: Finding[] = [];
    const stats: Record<string, number | string> = {};
    const visited: VisitedPage[] = [];
    for (const app of ctx.config.web.apps.filter((a) => a.baseUrl)) {
      const c = await getCrawl(ctx, app);
      stats[`${app.name}Pages`] = c.pages.length;
      const rules = rulesOf(ctx, app);
      // For the App Map: paths without their query string, and the names on the page
      for (const p of c.pages) visited.push({ app: app.name, path: p.path.split(/[?#]/)[0], template: p.template.split(/[?#]/)[0], ...(p.status ? { status: p.status } : {}), ...(p.labels ? { labels: p.labels } : {}), ...(rules?.has(p.template) ? { rules: rules.get(p.template) } : {}) });
      if (!c.loggedIn) {
        findings.push({
          plugin: this.name, severity: "high", category: "env", target: `${app.name} login`,
          title: `Could not log in to the ${app.name} dashboard: ${c.loginError}`,
          detail: `Account "${app.account}" at ${app.baseUrl}${app.loginPath}. No pages were checked.`,
          evidence: { url: app.baseUrl + app.loginPath, image: c.loginScreenshot },
        });
        continue;
      }
      for (const p of c.pages) {
        const target = `${app.name} ${p.template}`;
        // What a person needs to see it again: the page, the account, what the browser reported there
        const failed = p.network.map((n) => `${n.method} ${shortUrl(n.url)} → ${n.failure ?? n.status}`);
        const ev = (...then: string[]) => pageEvidence(ctx.config, app, p.url, then, {
          image: p.screenshot,
          ...(p.pageErrors.length || p.consoleErrors.length ? { console: [...new Set([...p.pageErrors, ...p.consoleErrors])].slice(0, 8) } : {}),
          ...(failed.length ? { requests: failed.slice(0, 8) } : {}),
        });
        const devtools = "Open the browser's developer tools (F12): the Console and Network tabs show the same errors.";
        if (p.navError) {
          findings.push({ plugin: this.name, severity: "high", category: "regression", target, title: `Page failed to load: ${p.navError}`, evidence: ev("The page doesn't finish loading."),
            remediation: "Check that the dashboard's server answers this path and that the page doesn't wait forever on a request; the error above says which." });
          continue;
        }
        if (p.bounced) {
          findings.push({ plugin: this.name, severity: "high", category: "regression", target, title: "Opening this page sends a logged-in user back to the login screen", detail: "Usually a 401 from an API call on this page, or a route guard that reads the wrong token key.", evidence: ev("You are sent back to the login screen.", devtools),
            remediation: "Find the request on this page that answers 401 (Network tab) and make it send the user's token, or fix the route guard so it reads the same storage key the login writes." });
          continue;
        }
        if (p.status && p.status >= 400) {
          findings.push({ plugin: this.name, severity: p.status >= 500 ? "high" : "medium", category: "regression", target, title: `Page document returned HTTP ${p.status}`, detail: p.status === 404 ? "On a static host this usually means the SPA fallback (all paths → index.html) is missing." : undefined, evidence: ev(`The page answers HTTP ${p.status}.`),
            remediation: p.status === 404 ? "Serve index.html for every dashboard path on the host (the SPA fallback or rewrite rule), so a reload or a shared link opens the page." : "Check the host's logs for this path; the page itself must answer 200." });
        }
        for (const e of [...new Set(p.pageErrors)].slice(0, 3)) {
          findings.push({ plugin: this.name, severity: "high", category: "regression", target, title: `Uncaught JavaScript error: ${e.slice(0, 160)}`, evidence: ev(devtools),
            remediation: "Fix the code that throws: the Console tab shows the file and line. Often data that is missing or null when the page first renders; guard it, and add an error boundary so one failure doesn't break the page." });
        }
        if (p.blank) {
          findings.push({ plugin: this.name, severity: "high", category: "regression", target, title: "Page renders blank (white screen)", detail: "The body has almost no content after loading. Check the console errors for this page.", evidence: ev("The page stays white.", devtools),
            remediation: "A render error usually blanks the whole page: fix the error in the Console tab and add an error boundary around the page so a failure shows a message instead." });
        }
        const apiFails = p.network.filter((n) => n.kind === "api");
        for (const n of apiFails) {
          const sev = n.failure ? "medium" : n.status! >= 500 ? "high" : n.status === 401 || n.status === 403 ? "high" : "medium";
          const what = n.failure ? `blocked or failed (${n.failure})` : `returned ${n.status}`;
          findings.push({
            plugin: this.name, severity: sev, category: "regression", target,
            title: `API call ${n.method} ${shortUrl(n.url)} ${what} while loading the page`,
            detail: n.failure ? "A request that fails without a status is often a CORS rejection or a wrong API base URL in the build." : n.status === 401 ? "The user is logged in, so the token is probably not being attached to this request." : undefined,
            evidence: { ...ev(`Watch the Network tab: ${n.method} ${shortUrl(n.url)} ${what}.`), log: n.url },
            remediation: n.failure ? "Allow the dashboard's origin in the API's CORS settings, or fix the API base URL the dashboard was built with."
              : n.status === 401 || n.status === 403 ? "Send the logged-in user's token with this request, or give this user's role access to the endpoint if the page is meant for it."
              : n.status! >= 500 ? "Fix the server error behind this endpoint (the API's logs show it); the page needs it to load."
              : n.status === 404 ? "Point the page at the endpoint that exists (a renamed route or a missing API version prefix), or add the endpoint."
              : "Check what the page sends: the API rejects it with this status.",
          });
        }
        const assets = p.network.filter((n) => n.kind === "asset");
        if (assets.length) {
          findings.push({ plugin: this.name, severity: "medium", category: "regression", target, title: `${assets.length} asset(s) failed to load`, detail: assets.slice(0, 5).map((a) => `${a.status ?? a.failure} ${shortUrl(a.url)}`).join("\n"), evidence: ev("Images, scripts or styles are missing.", devtools),
            remediation: "Deploy the missing files or fix their paths (a wrong base path in the build is common); the list above names them." });
        }
        // Console errors that are not already explained by a page error or failed request
        const explained = (m: string) => /Failed to load resource|net::ERR/i.test(m);
        const cons = [...new Set(p.consoleErrors.filter((m) => !explained(m)))];
        if (cons.length) {
          findings.push({ plugin: this.name, severity: "medium", category: "quality", target, title: `Console error: ${cons[0].slice(0, 160)}`, detail: cons.length > 1 ? `${cons.length} distinct console errors:\n${cons.slice(0, 5).join("\n")}` : undefined, evidence: ev(devtools),
            remediation: "Fix what the console reports (often a React key or prop warning, a failed promise or a missing translation); errors left there hide new ones." });
        }
        if (p.loadMs > ctx.config.web.slowMs) {
          findings.push({ plugin: this.name, severity: "low", category: "performance", target, title: `Slow page: ${(p.loadMs / 1000).toFixed(1)} s until network idle (limit ${(ctx.config.web.slowMs / 1000).toFixed(1)} s)`, evidence: ev("Time until the page stops loading (the Network tab's finish time)."),
            remediation: "Find the slowest requests in the Network tab: load less data up front (pagination), make the slow API faster, or split large scripts." });
        }
      }
    }
    return { findings, stats, pages: visited.slice(0, 1000) };
  },
};
