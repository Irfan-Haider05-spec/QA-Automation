/**
 * Shared, read-only dashboard crawler. One crawl per app per run; the web
 * plugins (web-crawl, web-a11y, web-visual) read the same results.
 *
 * It logs in through the real login form, then visits pages by following
 * same-origin links (plus seed routes and routes found in the dashboard
 * source). It never clicks buttons or submits forms after login, and skips
 * logout/delete links, so it cannot change data.
 */
import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { chromium, type Browser, type Page } from "playwright";
import type { RunContext } from "../core/context.js";
import type { WebAppConfig } from "../core/config.js";
import { discoverSpaRoutes } from "../discovery/spa-routes.js";
import { chromiumLaunchOptions } from "./browser-options.js";
import { redactText } from "../core/redact.js";
import type { PageLabels } from "@qa/shared";

export interface NetworkIssue { method: string; url: string; status?: number; failure?: string; kind: "api" | "asset" | "document" }
/** One axe-core rule broken on a page, with up to three of the elements that break it */
export interface AxeViolation {
  id: string; impact: string | null; help: string; helpUrl: string;
  nodes: Array<{ selector: string; html: string; fix: string }>;
}

export interface PageResult {
  app: string;
  path: string;
  /** Path with ids replaced by :id, used to group findings */
  template: string;
  url: string;
  status?: number;
  loadMs: number;
  consoleErrors: string[];
  pageErrors: string[];
  network: NetworkIssue[];
  blank: boolean;
  bounced: boolean;
  screenshot?: string; // relative to outDir
  axe?: AxeViolation[];
  labels?: PageLabels;
  navError?: string;
}

export interface CrawlResult {
  app: WebAppConfig;
  loggedIn: boolean;
  loginError?: string;
  loginScreenshot?: string;
  pages: PageResult[];
  discoveredFromSource: number;
}

const cache = new WeakMap<RunContext, Map<string, Promise<CrawlResult>>>();

export const templateOf = (p: string) =>
  p.split("/").map((seg) => (/^[0-9a-f]{24}$/i.test(seg) || /^\d+$/.test(seg) || /^[0-9a-f-]{36}$/i.test(seg) ? ":id" : seg)).join("/") || "/";

export const slugOf = (p: string) => (p === "/" ? "home" : p.replace(/^\//, "").replace(/[^A-Za-z0-9_-]+/g, "_")).slice(0, 120);

const ASSET_RE = /\.(js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map)(\?|$)/i;
const DOWNLOAD_RE = /\.(pdf|xlsx?|csv|zip|docx?)(\?|$)/i;

export function getCrawl(ctx: RunContext, app: WebAppConfig): Promise<CrawlResult> {
  let run = cache.get(ctx);
  if (!run) { run = new Map(); cache.set(ctx, run); }
  if (!run.has(app.name)) run.set(app.name, crawl(ctx, app));
  return run.get(app.name)!;
}

/** An element's markup for evidence: one line, at most 300 characters, no field values or test-account secrets */
export function elementMarkup(html: string, secrets: string[]): string {
  const oneLine = html.replace(/\s+/g, " ").replace(/\svalue=("[^"]*"|'[^']*')/gi, ' value="…"');
  return redactText(oneLine, secrets).slice(0, 300);
}

/**
 * The names a page shows on its headings, buttons, fields and table columns: what a test case can
 * click or look for. Not the text of rows and cards, and nothing that looks like data (an email
 * address, a longer number). A string, so the build tool can't add helpers the page doesn't have.
 */
const LABELS = `(() => {
  const list = (selector, name, max) => {
    const out = new Set();
    for (const e of document.querySelectorAll(selector)) {
      if (out.size >= max) break;
      if (!e.getClientRects().length || e.closest("tbody, li [role=button], [aria-hidden=true]")) continue;
      const t = String(name(e) || "").replace(/\\s+/g, " ").trim();
      if (t && t.length <= 60 && /\\p{L}/u.test(t) && !/@|\\d{3}|\\d[.,]\\d/.test(t)) out.add(t);
    }
    return [...out];
  };
  const own = (e) => e.innerText || e.getAttribute("aria-label");
  return {
    headings: list("h1, h2, h3, [role=heading]", own, 15),
    buttons: list("button, [role=button], input[type=submit]", (e) => own(e) || e.value, 25),
    fields: list("input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea", (e) => (e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute("aria-label") || e.getAttribute("placeholder"), 25),
    columns: list("th, [role=columnheader]", own, 25),
  };
})()`;

/** Cloudflare's "Just a moment…" / "Verify you are human" page instead of the app */
async function botCheck(page: Page): Promise<boolean> {
  const title = await page.title().catch(() => "");
  if (/^just a moment/i.test(title)) return true;
  return (await page.locator('#challenge-form, #challenge-running, iframe[src*="challenges.cloudflare.com"]').count().catch(() => 0)) > 0;
}

// Bot Fight Mode (Free plan) ignores WAF skip rules; an IP Access "Allow" rule or Super Bot Fight Mode with a skip rule works
const BOT_CHECK = "Cloudflare's bot check stopped the browser before the app loaded. Cloudflare's Security Events show which feature challenged it. Bot Fight Mode ignores WAF skip rules: turn it off, or allow the runner's fixed IP with an IP Access rule, then run again";

/**
 * How long a login may take. Most apps answer within the first wait. While the login request is
 * still waiting for an answer, VeriQ keeps waiting up to slowMs: an API on free hosting (Render,
 * for one) is stopped after 15 minutes without requests and takes about a minute to start again.
 */
export const LOGIN_WAIT = { firstMs: 20_000, slowMs: 120_000, afterAnswerMs: 15_000 };

/**
 * Log in through the app's own form. On failure the reason says what went wrong as far as the
 * browser can tell: the form, Cloudflare's bot check, or what the app's login request answered
 * (method, URL without query and status only; never the request body).
 */
export async function login(page: Page, app: WebAppConfig, ctx: RunContext): Promise<string | undefined> {
  const acc = ctx.config.accounts[app.account];
  if (!acc) return `account "${app.account}" is not configured`;
  const calls: string[] = [];
  const onResponse = (r: import("playwright").Response) => {
    const req = r.request();
    if (!["fetch", "xhr"].includes(req.resourceType()) || r.status() < 400) return;
    const cf = r.headers()["cf-mitigated"] ? ", blocked by Cloudflare's bot check" : "";
    calls.push(`${req.method()} ${r.url().split("?")[0]} answered ${r.status()}${cf}`);
  };
  const onFailed = (req: import("playwright").Request) => {
    const why = req.failure()?.errorText ?? "failed";
    if (!["fetch", "xhr"].includes(req.resourceType()) || /ERR_ABORTED|NS_BINDING_ABORTED/.test(why)) return;
    calls.push(`${req.method()} ${req.url().split("?")[0]} got no answer (${why}: a CORS refusal or an unreachable API)`);
  };
  // Requests sent after the form was submitted that have no answer yet (the login request among them)
  let submitted = false;
  const pending = new Set<import("playwright").Request>();
  const onRequest = (req: import("playwright").Request) => { if (submitted && ["fetch", "xhr"].includes(req.resourceType())) pending.add(req); };
  const settled = (req: import("playwright").Request) => { pending.delete(req); };
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  page.on("request", onRequest);
  page.on("requestfinished", settled);
  page.on("requestfailed", settled);
  try {
    await page.goto(app.baseUrl + app.loginPath, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    if (await botCheck(page)) return BOT_CHECK;
    const sel = app.selectors ?? {};
    const idField = page.locator(sel.identifier ?? 'input[type="email"], input[name*="email" i], input[name*="identifier" i], input[name*="phone" i], input[name*="user" i], input[type="text"]').first();
    const pwField = page.locator(sel.password ?? 'input[type="password"]').first();
    try {
      await idField.fill(acc.identifier!, { timeout: 10000 });
      await pwField.fill(acc.password!, { timeout: 10000 });
    } catch {
      return "login form fields not found (set web.apps[].selectors in qa.config.ts)";
    }
    const submit = page.locator(sel.submit ?? 'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Login"), button:has-text("Sign in")').first();
    submitted = true;
    const sentAt = Date.now();
    await submit.click({ timeout: 10000 }).catch(() => pwField.press("Enter"));
    const loginUrl = app.baseUrl + app.loginPath;
    const leaves = (timeout: number) => page.waitForURL((u) => !u.toString().startsWith(loginUrl), { timeout: Math.max(1, timeout) }).then(() => true, () => false);
    let left = await leaves(LOGIN_WAIT.firstMs);
    if (!left && pending.size) {
      // Still waiting for an answer: likely an API that is starting up. Wait for it, within the limit.
      const first = [...pending][0];
      const what = `${first.method()} ${first.url().split("?")[0]}`;
      const deadline = sentAt + LOGIN_WAIT.slowMs;
      while (!left && pending.size && Date.now() < deadline) left = await leaves(Math.min(1000, deadline - Date.now()));
      if (!left && !pending.size) left = await leaves(LOGIN_WAIT.afterAnswerMs);
      const seconds = Math.round((Date.now() - sentAt) / 1000);
      if (left) ctx.log.info(`${app.name}: the login took ${seconds} s (the API was slow to answer, probably starting up)`);
      else if (pending.size) {
        return `still on the login page: the login request ${what} got no answer in ${seconds} s. The API may be asleep or starting up: free hosting such as Render stops a service after 15 minutes without requests and takes about a minute to start it. Run again, or keep the API awake (an uptime check every few minutes, or an instance that doesn't sleep)`;
      }
    }
    if (!left) {
      if (await botCheck(page)) return BOT_CHECK;
      const said = calls.length ? `; the login request ${calls[0]}` : "; no request from the page failed (wrong selectors, or the app stayed on this URL)";
      const msg = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      return `still on the login page after submitting${said}${msg ? ` (page says: "${msg}")` : ""}`;
    }
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    return undefined;
  } finally {
    page.off("response", onResponse);
    page.off("requestfailed", onFailed);
    page.off("request", onRequest);
    page.off("requestfinished", settled);
    page.off("requestfailed", settled);
  }
}

async function crawl(ctx: RunContext, app: WebAppConfig): Promise<CrawlResult> {
  const wantAxe = ctx.selectedPlugins.includes("web-a11y");
  // Screenshots are evidence for every web finding; full-page only when visual diffs need them
  const fullPage = ctx.selectedPlugins.includes("web-visual");
  const shotDir = path.join(ctx.outDir, "web", app.name);
  fs.mkdirSync(shotDir, { recursive: true });
  const excluded = picomatch(app.excludePaths, { dot: true, nocase: true });
  const ignoreConsole = ctx.config.web.ignoreConsole.map((r) => new RegExp(r, "i"));
  const origin = new URL(app.baseUrl!).origin;
  const basePath = new URL(app.baseUrl!).pathname.replace(/\/$/, "");
  const result: CrawlResult = { app, loggedIn: false, pages: [], discoveredFromSource: 0 };
  const secrets = Object.values(ctx.config.accounts).flatMap((x) => [x.password, x.apiKey, x.accessToken].filter((v): v is string => !!v));

  let browser: Browser | undefined;
  try {
    // QA_CHROMIUM_SANDBOX is explicit; conflicting --no-sandbox args are rejected centrally.
    browser = await chromium.launch(chromiumLaunchOptions());
    const context = await browser.newContext({ viewport: ctx.config.web.viewport, reducedMotion: "reduce", locale: "en-US", timezoneId: "Asia/Karachi" });
    const page = await context.newPage();

    // Per-navigation collectors
    let cur: PageResult | undefined;
    page.on("console", (m) => {
      if (cur && m.type() === "error" && !ignoreConsole.some((r) => r.test(m.text()))) cur.consoleErrors.push(m.text().slice(0, 400));
    });
    page.on("pageerror", (e) => { if (cur) cur.pageErrors.push(`${e.name}: ${e.message}`.slice(0, 400)); });
    page.on("response", (r) => {
      if (!cur || r.status() < 400) return;
      const req = r.request();
      const type = req.resourceType();
      const kind = type === "fetch" || type === "xhr" ? "api" : type === "document" ? "document" : "asset";
      if (kind === "document") return; // the page status is recorded separately
      cur.network.push({ method: req.method(), url: r.url(), status: r.status(), kind });
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "failed";
      if (!cur || /ERR_ABORTED|NS_BINDING_ABORTED/.test(failure)) return; // cancelled by navigation
      const type = req.resourceType();
      cur.network.push({ method: req.method(), url: req.url(), failure, kind: type === "fetch" || type === "xhr" ? "api" : "asset" });
    });

    const loginError = await login(page, app, ctx);
    if (loginError) {
      ctx.log.warn(`  ${app.name}: could not log in as "${app.account}" at ${app.baseUrl}${app.loginPath}: ${loginError}`);
      result.loginError = loginError;
      const shot = path.join(shotDir, "login-failed.png");
      await page.screenshot({ path: shot }).catch(() => {});
      result.loginScreenshot = path.relative(ctx.outDir, shot);
      return result;
    }
    result.loggedIn = true;

    // Queue: seeds + routes from source + where login landed
    const queue: string[] = [];
    const seen = new Set<string>();
    const enqueue = (p: string) => {
      const clean = (p.split(/[?#]/)[0] || "/").replace(/\/+$/, "") || "/";
      const key = templateOf(clean);
      if (seen.has(key) || excluded(clean) || clean === app.loginPath) return;
      seen.add(key);
      queue.push(clean);
    };
    enqueue(new URL(page.url()).pathname.slice(basePath.length) || "/");
    app.seedRoutes.forEach(enqueue);
    if (app.sourceDir) {
      const fromSource = discoverSpaRoutes(app.sourceDir);
      result.discoveredFromSource = fromSource.length;
      fromSource.forEach(enqueue);
    }

    while (queue.length && result.pages.length < app.maxPages) {
      const p = queue.shift()!;
      cur = { app: app.name, path: p, template: templateOf(p), url: app.baseUrl + p, loadMs: 0, consoleErrors: [], pageErrors: [], network: [], blank: false, bounced: false };
      const t0 = Date.now();
      try {
        const resp = await page.goto(app.baseUrl + p, { waitUntil: "domcontentloaded", timeout: 30000 });
        cur.status = resp?.status();
        await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
        cur.loadMs = Date.now() - t0;
      } catch (e: any) {
        cur.navError = String(e?.message ?? e).split("\n")[0];
        cur.loadMs = Date.now() - t0;
        result.pages.push(cur);
        continue;
      }
      const landed = new URL(page.url());
      cur.bounced = landed.pathname.startsWith(basePath + app.loginPath);
      const text = (await page.locator("body").innerText().catch(() => "")).trim();
      const visibleEls = await page.evaluate(() => document.body ? document.body.querySelectorAll("*").length : 0).catch(() => 0);
      cur.blank = text.length < 15 && visibleEls < 8;

      if (!cur.bounced) {
        // An app that shows a spinner first can be quiet on the network before its page is there
        for (let i = 0; i < 4; i++) {
          if (i) await page.waitForTimeout(1000);
          cur.labels = await page.evaluate<PageLabels>(LABELS).catch(() => undefined);
          if (cur.blank || (cur.labels && Object.values(cur.labels).some((l) => l.length))) break;
        }
        const links = await page.$$eval("a[href]", (as) => as.map((a) => (a as HTMLAnchorElement).href)).catch(() => [] as string[]);
        for (const href of links) {
          try {
            const u = new URL(href);
            if (u.origin !== origin || !u.pathname.startsWith(basePath) || DOWNLOAD_RE.test(u.pathname)) continue;
            enqueue(u.pathname.slice(basePath.length) || "/");
          } catch { /* mailto:, javascript: */ }
        }
        if (wantAxe) {
          try {
            const { default: AxeBuilder } = await import("@axe-core/playwright");
            const r = await new AxeBuilder({ page: page as any }).withTags(["wcag2a", "wcag2aa"]).analyze();
            cur.axe = r.violations.map((v) => ({
              id: v.id, impact: v.impact ?? null, help: v.help, helpUrl: v.helpUrl,
              // The element's own markup (no children's text beyond 300 characters) and axe's "Fix any of the following" text
              nodes: v.nodes.slice(0, 3).map((n) => ({ selector: n.target.join(" "), html: elementMarkup(n.html, secrets), fix: (n.failureSummary ?? "").trim() })),
            }));
          } catch (e: any) {
            ctx.log.debug(`axe failed on ${p}: ${e?.message}`);
          }
        }
        {
          const file = path.join(shotDir, `${slugOf(cur.template)}.png`);
          await page.screenshot({
            path: file, fullPage, animations: "disabled", caret: "hide",
            mask: ctx.config.web.visual.mask.map((m) => page.locator(m)),
          }).catch(() => {});
          if (fs.existsSync(file)) cur.screenshot = path.relative(ctx.outDir, file);
        }
      }
      result.pages.push(cur);
      cur = undefined;
    }
    ctx.log.info(`  crawled ${app.name}: ${result.pages.length} page(s)${queue.length ? `, ${queue.length} more not visited (maxPages ${app.maxPages})` : ""}`);
    return result;
  } finally {
    await browser?.close();
  }
}
