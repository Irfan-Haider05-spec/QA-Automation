/**
 * A logged-in browser for the web checks that interact with pages (typing, failing requests),
 * and the pages to try them on: the pages the shared crawl reached, else the app's seed routes.
 * Dashboards without an account (public sites) are opened without logging in.
 */
import { chromium, type BrowserContext, type Page } from "playwright";
import type { RunContext } from "../core/context.js";
import type { WebAppConfig } from "../core/config.js";
import { chromiumLaunchOptions } from "./browser-options.js";
import { getCrawl, login, templateOf } from "./crawler.js";

export interface AppSession { page: Page; context: BrowserContext; app: WebAppConfig; url: (p: string) => string }

/** Runs fn with a page of the app, logged in when the app has an account. Returns the login error instead when that fails. */
export async function withApp<T>(ctx: RunContext, app: WebAppConfig, fn: (s: AppSession) => Promise<T>): Promise<{ value?: T; loginError?: string }> {
  const browser = await chromium.launch(chromiumLaunchOptions());
  try {
    const context = await browser.newContext({ viewport: ctx.config.web.viewport, reducedMotion: "reduce", locale: "en-US" });
    const page = await context.newPage();
    if (app.account && ctx.config.accounts[app.account]) {
      const loginError = await login(page, app, ctx);
      if (loginError) return { loginError };
    }
    return { value: await fn({ page, context, app, url: (p) => app.baseUrl + p }) };
  } finally {
    await browser.close();
  }
}

/** Pages of the app to try a check on, one per template: the crawl's pages when it ran, else the seed routes */
export async function pagesOf(ctx: RunContext, app: WebAppConfig, max: number): Promise<string[]> {
  let paths: string[] = [];
  if (app.account && ctx.config.accounts[app.account]) {
    const crawl = await getCrawl(ctx, app);
    if (crawl.loggedIn) paths = crawl.pages.filter((p) => !p.navError && !p.bounced && !p.blank && (p.status ?? 200) < 400).map((p) => p.path);
  }
  if (!paths.length) paths = app.seedRoutes;
  const seen = new Set<string>();
  return paths.filter((p) => { const t = templateOf(p); if (seen.has(t)) return false; seen.add(t); return true; }).slice(0, max);
}

/** Load a page and let it settle (network idle, at most 12 s) */
export async function open(page: Page, url: string): Promise<number | undefined> {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 12_000 }).catch(() => {});
  return res?.status();
}

export interface PageShape { text: string; length: number; blank: boolean; frame: number; alerts: string[]; /** The page couldn't be read (it was navigating): judge nothing from it */ unread?: boolean }

// Plain JavaScript run in the page. A string, so no build helper (such as tsx's __name) is
// compiled into it: the page doesn't have them, and the evaluation would fail.
const SHAPE_SCRIPT = `(() => {
  const body = document.body;
  const text = ((body && body.innerText) || "").trim();
  const shown = [].slice.call(document.querySelectorAll("*")).filter(function (el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const frame = shown.filter(function (el) { return el.matches("nav, header, aside, [role=navigation], [role=banner], [role=complementary]"); }).length;
  const alerts = shown.filter(function (el) { return el.matches("[role=alert], [role=status], [aria-live=assertive], .error, .alert, .toast"); })
    .map(function (el) { return el.innerText.trim(); }).filter(Boolean).slice(0, 5);
  const elements = body ? body.querySelectorAll("*").length : 0;
  return { text: text.slice(0, 20000), length: text.length, blank: text.length < 15 && elements < 8, frame: frame, alerts: alerts };
})()`;

/** What a page shows: its text, whether it is blank, and the app's frame (navigation, header) */
export async function shape(page: Page): Promise<PageShape> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await page.evaluate(SHAPE_SCRIPT).catch(() => null) as PageShape | null;
    if (s) return s;
    await page.waitForTimeout(500);
  }
  return { text: "", length: 0, blank: false, frame: 0, alerts: [], unread: true };
}

export const isLocal = (url: string | undefined) => {
  if (!url) return false;
  try { const h = new URL(url).hostname.replace(/^\[|\]$/g, ""); return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h); } catch { return false; }
};
