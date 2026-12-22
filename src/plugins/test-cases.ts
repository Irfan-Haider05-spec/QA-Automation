/**
 * The project's approved test cases (Test cases tab on the platform; packages/shared/src/test-case.ts).
 *
 * API and database cases run on the API-scenario engine; browser cases are played step by step in
 * Chrome after logging in. What decides a case's result is only this code: nothing here guesses.
 *
 * A failure must mean the app is wrong, so everything else is told apart:
 * - the app or the test account couldn't be reached → a setup problem (category env), case skipped;
 * - the case can't run as written (two buttons match, a dashboard that isn't there) → skipped, with why;
 * - it writes, and this environment isn't disposable → skipped;
 * - a read-only case that fails once and passes on a second try → reported as flaky, not blocking.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { z } from "zod";
import { caseRef, caseWrites, describeBrowserStep, describeCase, type ApprovedCase, type BrowserCaseStep, type CaseElement, type TestCaseSpec } from "@qa/shared";
import type { RunContext } from "../core/context.js";
import { openDb, scrubDbError, type DbConn } from "../core/db.js";
import { responseEvidence, sanitizeEvidenceText } from "../core/http.js";
import type { CaseResult, Evidence, Finding, QaPlugin } from "../core/types.js";
import { login } from "../web/crawler.js";
import { chromiumLaunchOptions } from "../web/browser-options.js";
import { accountLabel } from "../web/evidence.js";
import { apiScenariosSchema, interpolate, runScenario, scenarioSpec, stepLine } from "./expanded/api-scenarios.js";
import { databaseSpec, dbQueryFor } from "./expanded/db-checks.js";

export const testCasesSettings = z.object({ database: databaseSpec.optional(), dbTimeoutMs: z.number().int().min(1000).max(600_000).default(15_000) }).strict();
type Settings = z.output<typeof testCasesSettings>;

const STEP_TIMEOUT_MS = 15_000;
const CASE_TIMEOUT_MS = 180_000;

/** passed, failed (the app is wrong), skipped (it wasn't tested), or a setup problem */
type Outcome =
  | { kind: "passed" }
  | { kind: "failed"; what: string; evidence: Evidence }
  | { kind: "skipped"; why: string }
  | { kind: "setup"; target: string; why: string };

type Of<K extends TestCaseSpec["kind"]> = Extract<TestCaseSpec, { kind: K }>;

const vars = (runId: string, i: number) => {
  const now = new Date();
  return { unique: `${runId}${i.toString(36)}`, uniqueDigits: `${String(now.getTime()).slice(-8)}${String(i % 100).padStart(2, "0")}`, now: now.toISOString(), today: now.toISOString().slice(0, 10) } as Record<string, unknown>;
};

// ─── API and database ────────────────────────────────────────────────────────

const scenarioSettings = (s: Settings) => apiScenariosSchema.parse({ files: "-", dbTimeoutMs: s.dbTimeoutMs, ...(s.database ? { database: s.database } : {}) });

async function apiCase(ctx: RunContext, s: Settings, c: ApprovedCase, spec: Of<"api">, runId: string, i: number): Promise<Outcome> {
  if (!ctx.http) return { kind: "skipped", why: "this environment has no API URL, or the API didn't answer" };
  for (const a of new Set([spec.account, ...[...spec.steps, ...spec.cleanup].map((x) => x.account)])) {
    if (!a) continue;
    if (!ctx.config.accounts[a]) return { kind: "skipped", why: `the environment has no test account "${a}"` };
    const header = await ctx.auth?.header(a).catch(() => undefined);
    if (!header) return { kind: "setup", target: `${a} API login`, why: `The test account ${a} couldn't log in to the API` };
  }
  const scenario = { ...scenarioSpec.parse({ name: spec.title, account: spec.account ?? undefined, vars: spec.vars, steps: spec.steps, cleanup: spec.cleanup }), file: caseRef(c.number) };
  const { result, state } = await runScenario(ctx, scenarioSettings(s), scenario, runId, i);
  const badCleanup = result.cleanup.filter((x) => !x.ok && !x.skipped);
  if (badCleanup.length) ctx.log.warn(`${caseRef(c.number)}: cleanup failed (${badCleanup.map(stepLine).join(", ")}): its test data may still be there`);
  if (result.status === "passed") return { kind: "passed" };
  const failed = result.steps.find((x) => !x.ok && !x.skipped);
  const errors = failed?.errors ?? [result.reason ?? "it couldn't start"];
  if (errors.some((e) => /^No response:/.test(e))) return { kind: "setup", target: "API", why: `The API gave no answer to ${failed ? stepLine(failed) : "a step"} (${errors[0].slice(13, 200)})` };
  const ev = state.evidence;
  return {
    kind: "failed",
    what: `${failed ? `Step ${result.steps.indexOf(failed) + 1} of ${spec.steps.length}, ${stepLine(failed)}${failed.status ? `, answered ${failed.status}` : ""}:\n` : ""}${errors.map((e) => `- ${sanitizeEvidenceText(e, 400)}`).join("\n")}`,
    evidence: ev ? { url: ev.res.url, status: ev.res.status || undefined, curl: ctx.http.curl(ev.req), responseSnippet: responseEvidence(ev.res) } : {},
  };
}

async function databaseCase(ctx: RunContext, s: Settings, c: ApprovedCase, spec: Of<"database">, db: () => Promise<DbConn>, runId: string, i: number): Promise<Outcome> {
  if (!s.database) return { kind: "skipped", why: "database cases run from CI, with the database set in qa.config.ts (pluginSettings, test-cases, database)" };
  try { dbQueryFor(s.database.type, spec.query); } catch (e) { return { kind: "skipped", why: `the query doesn't fit this database: ${(e as Error).message}` }; }
  try { await db(); } catch (e) { return { kind: "setup", target: "database", why: `The database couldn't be read: ${scrubDbError((e as Error).message)}` }; }
  const scenario = { ...scenarioSpec.parse({ name: spec.title, steps: [{ name: "query", db: { ...spec.query, expect: spec.expect } }] }), file: caseRef(c.number) };
  const { result } = await runScenario(ctx, scenarioSettings(s), scenario, runId, i, db);
  if (result.status === "passed") return { kind: "passed" };
  return { kind: "failed", what: (result.steps[0]?.errors ?? [result.reason ?? "failed"]).map((e) => `- ${sanitizeEvidenceText(scrubDbError(e), 400)}`).join("\n"), evidence: {} };
}

// ─── Browser ─────────────────────────────────────────────────────────────────

/** The case is wrong, not the app: it names something that is there twice */
class CaseProblem extends Error {}

function locate(page: Page, e: CaseElement, exact: boolean): Locator {
  if ("role" in e) return page.getByRole(e.role, { name: e.name, exact });
  if ("label" in e) return page.getByLabel(e.label, { exact });
  if ("placeholder" in e) return page.getByPlaceholder(e.placeholder, { exact });
  if ("text" in e) return page.getByText(e.text, { exact });
  return page.getByTestId(e.testId);
}
/** The one visible element meant: an exact match when there is one, else a partial one. Two is a problem of the case */
async function find(page: Page, e: CaseElement): Promise<Locator> {
  const visible = (exact: boolean) => locate(page, e, exact).locator("visible=true");
  await visible(false).first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS }).catch(() => { throw new Error("it isn't on the page"); });
  const exact = visible(true);
  const found = (await exact.count()) ? exact : visible(false);
  const n = await found.count();
  if (n > 1) throw new CaseProblem(`${n} elements on the page match`);
  return found;
}

async function play(page: Page, base: string, s: BrowserCaseStep): Promise<void> {
  const timeout = STEP_TIMEOUT_MS;
  switch (s.do) {
    case "open": {
      const r = await page.goto(base + s.path, { waitUntil: "domcontentloaded", timeout: 30_000 });
      if (r && r.status() >= 400) throw new Error(`the page answered ${r.status()}`);
      await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      return;
    }
    case "click": return (await find(page, s.on)).click({ timeout });
    case "fill": return (await find(page, s.on)).fill(s.value, { timeout });
    case "select": { await (await find(page, s.on)).selectOption({ label: s.option }, { timeout }); return; }
    case "check": return (await find(page, s.on)).check({ timeout });
    case "uncheck": return (await find(page, s.on)).uncheck({ timeout });
    case "press": return page.keyboard.press(s.key);
    case "see":
      return page.getByText(s.text).locator("visible=true").first().waitFor({ state: "visible", timeout }).catch(() => { throw new Error("it isn't on the page"); });
    case "notSee": {
      // After the page has settled: text that hasn't loaded yet is no proof that it's absent
      await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      for (const until = Date.now() + 5000; ;) {
        if (!(await page.getByText(s.text).locator("visible=true").count())) return;
        if (Date.now() > until) throw new Error("it is on the page");
        await page.waitForTimeout(250);
      }
    }
    case "atPath": {
      const want = new URL(base + s.path);
      return page.waitForURL((u) => u.pathname.replace(/\/$/, "") === want.pathname.replace(/\/$/, "") && (!want.search || u.search === want.search), { timeout })
        .catch(() => { throw new Error(`the page is ${new URL(page.url()).pathname}`); });
    }
  }
}

/** A read-only case may still renew the login; everything else that writes is stopped */
const RENEWS_LOGIN = /(refresh|token|session)[^/]*$/i;

async function browserCase(ctx: RunContext, c: ApprovedCase, spec: Of<"browser">, browser: () => Promise<Browser>, noLogin: Map<string, string>, runId: string, i: number): Promise<Outcome> {
  const conf = ctx.config.web.apps.find((a) => a.name === spec.app);
  if (!conf?.baseUrl) return { kind: "skipped", why: `the environment has no dashboard "${spec.app}"` };
  const app = { ...conf, account: spec.account ?? conf.account };
  if (!ctx.config.accounts[app.account]) return { kind: "skipped", why: `the environment has no test account "${app.account}"` };
  // A login that failed once in this run isn't tried again for every case (each try can take two minutes)
  const target = `${app.name} login${spec.account ? ` as ${spec.account}` : ""}`;
  const before = noLogin.get(`${app.name}|${app.account}`);
  if (before) return { kind: "setup", target, why: before };
  const base = app.baseUrl!.replace(/\/+$/, "");
  const origin = new URL(base).origin;
  const context = await (await browser()).newContext({ viewport: ctx.config.web.viewport, locale: "en-US" });
  try {
    const page = await context.newPage();
    const why = await login(page, app, ctx).catch((e: Error) => `the login page couldn't be opened (${e.message.split("\n")[0].slice(0, 200)})`);
    if (why) {
      const text = `Could not log in to the ${app.name} dashboard: ${why}`;
      noLogin.set(`${app.name}|${app.account}`, text);
      return { kind: "setup", target, why: text };
    }

    const stopped: string[] = [], errors: string[] = [], failedRequests: string[] = [];
    if (!spec.writes) {
      await context.route("**/*", (route) => {
        const r = route.request(), u = new URL(r.url());
        if (["GET", "HEAD", "OPTIONS"].includes(r.method()) || (r.method() === "POST" && RENEWS_LOGIN.test(u.pathname))) return route.continue();
        stopped.push(`${r.method()} ${u.pathname}`);
        return route.abort();
      });
    }
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 300)); });
    page.on("pageerror", (e) => errors.push(`${e.name}: ${e.message}`.slice(0, 300)));
    page.on("response", (r) => { if (r.status() >= 400 && ["fetch", "xhr"].includes(r.request().resourceType())) failedRequests.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`); });
    page.on("dialog", (d) => void d.accept().catch(() => {}));

    const values = vars(runId, i);
    Object.assign(values, interpolate(spec.vars, values) as Record<string, unknown>);
    const deadline = Date.now() + CASE_TIMEOUT_MS;
    for (const [n, raw] of spec.steps.entries()) {
      const step = { ...(interpolate(raw, values) as BrowserCaseStep), ...("path" in raw ? { path: String(interpolate(raw.path, values, true)) } : {}) } as BrowserCaseStep;
      try {
        if (Date.now() > deadline) throw new CaseProblem(`it took longer than ${CASE_TIMEOUT_MS / 60_000} minutes`);
        await play(page, base, step);
        if (new URL(page.url()).origin !== origin && page.url() !== "about:blank") throw new CaseProblem(`it left the dashboard for ${new URL(page.url()).host}`);
      } catch (e) {
        const msg = (e as Error).message.split("\n")[0].slice(0, 300);
        const at = `step ${n + 1}, ${describeBrowserStep(step)}`;
        if (e instanceof CaseProblem) return { kind: "skipped", why: `it can't run as written: ${at}: ${msg}` };
        if (stopped.length) return { kind: "skipped", why: `it is marked read-only, but the page sent ${stopped[0]}, which VeriQ stopped. If the case changes data, set "writes": true` };
        if (/net::ERR_(CONNECTION|NAME|INTERNET|ADDRESS|TIMED_OUT)/.test(msg)) return { kind: "setup", target: app.name, why: `The ${app.name} dashboard couldn't be reached (${msg})` };
        const image = `test-cases/${caseRef(c.number)}.png`;
        fs.mkdirSync(path.join(ctx.outDir, "test-cases"), { recursive: true });
        const shot = await page.screenshot({ path: path.join(ctx.outDir, image) }).then(() => true, () => false);
        return {
          kind: "failed",
          what: `Step ${n + 1} of ${spec.steps.length}, ${describeBrowserStep(step)}: ${msg}`,
          evidence: {
            url: page.url(), app: app.name, account: accountLabel(ctx.config, app), ...(shot ? { image } : {}),
            ...(errors.length ? { console: [...new Set(errors)].slice(0, 8) } : {}), ...(failedRequests.length ? { requests: [...new Set(failedRequests)].slice(0, 8) } : {}),
          },
        };
      }
    }
    return { kind: "passed" };
  } finally {
    await context.close().catch(() => {});
  }
}

// ─── The check ───────────────────────────────────────────────────────────────

const settingsOf = (ctx: RunContext): Settings => testCasesSettings.parse(ctx.config.pluginSettings?.["test-cases"] ?? {});
const readinessTags = (tags: string[]) => { const ids = tags.flatMap((t) => (t.startsWith("readiness:") ? [t.slice(10)] : [])); return ids.length ? { readiness: ids.slice(0, 10) } : {}; };

export const testCasesPlugin: QaPlugin = {
  name: "test-cases",
  layer: "api",
  description: "The project's approved test cases from the platform: API steps, dashboard journeys and database rules",
  skipReason: (ctx) => (ctx.testCases?.length ? null : "no approved test cases (Test cases tab on the platform)"),
  usesTarget: (ctx) => !!ctx.testCases?.some((c) => c.spec.kind === "api"),
  async run(ctx) {
    const s = settingsOf(ctx);
    const findings: Finding[] = [];
    const cases: CaseResult[] = [];
    const setup = new Map<string, string>(), noLogin = new Map<string, string>();
    const writesAllowed = !!(ctx.config.allowMutations && ctx.config.disposable);
    const runId = `vq${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
    let browser: Promise<Browser> | undefined, dbConn: Promise<DbConn> | undefined;
    const openBrowser = () => (browser ??= chromium.launch(chromiumLaunchOptions()));
    const db = () => (dbConn ??= openDb(s.database!, s.dbTimeoutMs));
    const run = async (c: ApprovedCase, i: number): Promise<Outcome> => {
      const { spec } = c;
      if (caseWrites(spec) && !writesAllowed) return { kind: "skipped", why: "it changes data, and this environment isn't marked disposable" };
      if (spec.kind === "api") return apiCase(ctx, s, c, spec, runId, i);
      if (spec.kind === "browser") return browserCase(ctx, c, spec, openBrowser, noLogin, runId, i);
      if (spec.kind === "database") return databaseCase(ctx, s, c, spec, db, runId, i);
      return { kind: "skipped", why: "a person does this one" };
    };
    try {
      for (const [i, c] of (ctx.testCases ?? []).entries()) {
        const ref = caseRef(c.number), started = Date.now();
        let r = await run(c, i);
        // A read-only case can safely be tried again: a failure that doesn't repeat is flaky, not a bug
        const flaky = r.kind === "failed" && !caseWrites(c.spec) && (await run(c, i)).kind === "passed";
        if (r.kind === "setup") {
          setup.set(r.target, r.why);
          r = { kind: "skipped", why: r.why };
        }
        const reason = r.kind === "skipped" ? r.why : r.kind === "failed" ? (flaky ? "failed, then passed on a second try (flaky)" : r.what) : undefined;
        cases.push({ name: c.spec.title, status: r.kind as CaseResult["status"], tags: c.spec.tags, ms: Date.now() - started, ...(reason ? { reason: reason.slice(0, 500) } : {}), testCase: { id: c.id, revision: c.revision } });
        ctx.log.info(`  ${ref} ${r.kind}${reason ? ` (${reason.split("\n")[0].slice(0, 160)})` : ""}: ${c.spec.title}`);
        if (r.kind !== "failed") continue;
        findings.push({
          plugin: this.name, severity: c.spec.severity, category: "regression", confidence: "high", gate: c.gate,
          title: `Test case failed: ${c.spec.title}`, target: ref, key: c.id,
          detail: `Expected: ${c.spec.expected}\n\n${r.what}${c.spec.why ? `\n\nWhy it matters: ${c.spec.why}` : ""}`,
          evidence: { ...r.evidence, steps: describeCase(c.spec) },
          remediation: `Fix the app so the expected result holds again. If the behaviour changed on purpose, edit ${ref} on the Test cases tab and approve it again.`,
          ...(flaky ? { flaky: true } : {}), ...readinessTags(c.spec.tags),
        });
      }
    } finally {
      await (await browser?.catch(() => undefined))?.close().catch(() => {});
      await (await dbConn?.catch(() => undefined))?.close();
    }
    for (const [target, title] of setup) findings.push({ plugin: this.name, severity: "high", category: "env", target, title });
    const count = (st: CaseResult["status"]) => cases.filter((x) => x.status === st).length;
    return { findings, cases, stats: { cases: cases.length, passed: count("passed"), failed: count("failed"), skipped: count("skipped") } };
  },
};
