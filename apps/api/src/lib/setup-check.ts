/**
 * Check setup: everything an environment needs before a run can test it, one row each, with the
 * fix in plain words. The server checks what it can itself (addresses, domain, test accounts,
 * whether the API and the login pages answer, the runner, screenshot storage); whether VeriQ can
 * log in is checked by the hosted runner in a browser (a job of the setup-check suite).
 *
 * Live requests go only to a verified domain, like the uptime monitor's: GETs of the API's health
 * path and each login page, to the address that was checked, without following redirects.
 */
import { isLoopbackUrl } from "@qa/shared";
import type { Query } from "../db/index.js";
import type { Probe, ProbeResult } from "./uptime.js";

export type SetupStatus = "ok" | "warn" | "fail" | "info" | "wait";
/** where: the part of the app that has the fix (the dashboard turns it into a link) */
export type SetupWhere = "edit" | "verify" | "accounts" | "ci" | "uptime" | "server";
export interface SetupRow { id: string; title: string; status: SetupStatus; detail: string; fix?: string; where?: SetupWhere }

export const SETUP_LIMITS = {
  /** A first answer slower than this means a server that sleeps when idle (or a very slow one) */
  slowMs: 10_000,
  /** How long the server check waits for an answer: long enough for a free Render service to start */
  probeTimeoutMs: 90_000,
  /** A login slower than this was waiting for an API that was starting up */
  slowLoginMs: 25_000,
};

export interface SetupDeps { probe: Probe; allowLocal: boolean; runnerEnabled: boolean; storage: boolean }
export interface WebApp { name: string; baseUrl: string; loginPath?: string; account?: string }
export interface EnvRow { id: string; name: string; domain: string | null; verified_at: Date | null; api_base_url: string | null; web_apps: WebApp[] | null }

const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);
const join = (base: string, path: string) => base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);

const SLEEPS = "The server probably sleeps when idle (free hosting such as Render stops a service after 15 minutes without requests). VeriQ waits up to 2 minutes for it, but runs are slower and a very slow start can still fail.";
const KEEP_AWAKE = "Keep it awake: turn on Uptime for this environment (a check every few minutes), or use a plan that doesn't sleep.";
const BOT_FIX = "Turn off Cloudflare's Bot Fight Mode for this site, or let VeriQ through: CI setup → Cloudflare bot protection.";

export function apiRow(url: string, r: ProbeResult): SetupRow {
  const title = "The API answers";
  if (r.challenge) return { id: "api", title, status: "fail", detail: `${url}: ${r.reason}.`, fix: BOT_FIX, where: "ci" };
  if (r.outcome === "down") {
    return { id: "api", title, status: "fail", detail: `${url}: ${r.reason}.`,
      fix: "Check that the API is deployed and the URL is right (Edit). A server that sleeps when idle may need a second try: open the URL once, then check again.", where: "edit" };
  }
  const answered = `${url} answered${r.status ? ` ${r.status}` : ""} in ${secs(r.ms ?? 0)}.`;
  if ((r.ms ?? 0) > SETUP_LIMITS.slowMs) return { id: "api", title, status: "warn", detail: `${answered} ${SLEEPS}`, fix: KEEP_AWAKE, where: "uptime" };
  // A 404 or 401 at the health path still proves the server is up: a run's health check accepts it
  return { id: "api", title, status: "ok", detail: answered };
}

export function loginPageRow(app: WebApp, url: string, r: ProbeResult): SetupRow {
  const id = `page:${app.name}`, title = `The ${app.name} login page opens`;
  if (r.challenge) return { id, title, status: "fail", detail: `${url}: ${r.reason}. A browser test is stopped there.`, fix: BOT_FIX, where: "ci" };
  if (r.outcome === "down") return { id, title, status: "fail", detail: `${url}: ${r.reason}.`, fix: "Check that the dashboard is deployed and its URL is right (Edit).", where: "edit" };
  if (r.status === 404) {
    return { id, title, status: "fail", detail: `${url} answered 404 (not found).`,
      fix: "Fix the login path of this dashboard (Edit). If the path is right, the host must serve the app's index.html for every path (the SPA fallback).", where: "edit" };
  }
  if (r.status === 401 || r.status === 403) return { id, title, status: "fail", detail: `${url} answered ${r.status}: the login page itself needs a login or blocks visitors.`, fix: "The login page must open for anyone. Check the host's access rules (a password-protected preview, an IP allowlist).", where: "edit" };
  if (r.outcome === "error") return { id, title, status: "warn", detail: `${url}: ${r.reason}.` };
  const opened = `${url} answered ${r.status} in ${secs(r.ms ?? 0)}.`;
  if ((r.ms ?? 0) > SETUP_LIMITS.slowMs) return { id, title, status: "warn", detail: `${opened} ${SLEEPS}`, fix: KEEP_AWAKE, where: "uptime" };
  return { id, title, status: "ok", detail: opened };
}

/** The account each dashboard logs in with: the one picked for it, else the first test account (as runs do) */
export function loginAccount(app: WebApp, creds: Array<{ name: string; role: string }>) {
  if (app.account) return creds.find((c) => c.name === app.account) ?? null;
  return creds[0] ?? null;
}

/** What the checks need from the database, read before any request goes out (no transaction is held open meanwhile) */
export interface SetupFacts { creds: Array<{ name: string; role: string }>; profile: { healthPath?: string } | null; runnerLastAt: Date | null }
export async function setupFacts(q: Query, projectId: string, env: { id: string }): Promise<SetupFacts> {
  const creds = await q<{ name: string; role: string }>("select name, role from credentials where environment_id = $1 order by name", [env.id]);
  const [p] = await q<{ profile: { healthPath?: string } }>("select profile from project_profiles where project_id = $1", [projectId]);
  const [last] = await q<{ at: Date | null }>("select max(coalesce(heartbeat_at, finished_at)) as at from run_jobs where runner_id is not null");
  return { creds, profile: p?.profile ?? null, runnerLastAt: last?.at ?? null };
}

export async function serverChecks(env: EnvRow, facts: SetupFacts, d: SetupDeps): Promise<SetupRow[]> {
  const { creds, profile } = facts;
  const apps = env.web_apps ?? [];
  const urls = [env.api_base_url, ...apps.map((a) => a.baseUrl)].filter(Boolean) as string[];
  if (!urls.length) {
    return [{ id: "addresses", title: "Addresses", status: "fail", detail: `${env.name} has no API URL and no dashboard yet.`, fix: "Edit the environment and add the API URL, a dashboard's URL, or both.", where: "edit" }];
  }
  if (!d.allowLocal && urls.some((u) => isLoopbackUrl(u))) {
    return [{ id: "github", title: "Runs inside GitHub", status: "info",
      detail: `${env.name} uses ${urls.find((u) => isLoopbackUrl(u))}: the app runs inside GitHub's runner for each CI run, so VeriQ's server can't reach it. Setup problems show in the GitHub job's log and on the run's page as "Couldn't test".` }];
  }
  const rows: SetupRow[] = [];
  const verified = !!env.verified_at;
  rows.push(verified
    ? { id: "domain", title: "Domain ownership", status: "ok", detail: `${env.domain} is verified.` }
    : { id: "domain", title: "Domain ownership", status: "fail", detail: `VeriQ tests only sites you've proven you control, and ${env.domain} isn't verified yet. The live checks below wait for it.`, fix: "Verify the domain: add the DNS record or the route shown under Domain verification on this environment.", where: "verify" });

  for (const app of apps) {
    const acc = loginAccount(app, creds);
    const id = `account:${app.name}`, title = `A test account for ${app.name}`;
    if (!creds.length) rows.push({ id, title, status: "fail", detail: `${env.name} has no test account, so VeriQ can't log in to ${app.name}.`, fix: "Add the account VeriQ should log in with under Test accounts on this environment.", where: "accounts" });
    else if (!acc) rows.push({ id, title, status: "fail", detail: `${app.name} is set to log in as ${app.account}, which isn't a test account of ${env.name}.`, fix: "Add that account under Test accounts, or pick another one for this dashboard (Edit).", where: "accounts" });
    else if (!app.account && creds.length > 1) rows.push({ id, title, status: "warn", detail: `${app.name} logs in as ${acc.name} (role ${acc.role}), the first test account, because none is picked for it.`, fix: "Pick the account for this dashboard (Edit), so each dashboard logs in with an account that can use it.", where: "edit" });
    else rows.push({ id, title, status: "ok", detail: `${app.name} logs in as ${acc.name} (role ${acc.role}).` });
  }
  if (env.api_base_url) {
    if (!profile) rows.push({ id: "routes", title: "The API's route list", status: "warn", detail: "API checks need the list of the API's routes, which comes from a run in CI. Until then only dashboards are tested here.", fix: "Send one run from CI: the CI setup tab has the workflow.", where: "ci" });
    if (!creds.length && !apps.length) rows.push({ id: "accounts", title: "Test accounts", status: "warn", detail: "No test accounts: only API checks that need no login will run.", fix: "Add at least one test account (two from different tenants for tenant-isolation checks).", where: "accounts" });
  }

  if (verified) {
    const probes: Array<Promise<SetupRow>> = [];
    if (env.api_base_url) {
      const url = join(env.api_base_url, profile?.healthPath ?? "/health");
      probes.push(d.probe(url, { slowMs: SETUP_LIMITS.slowMs, timeoutMs: SETUP_LIMITS.probeTimeoutMs, allowPrivate: d.allowLocal }).then((r) => apiRow(url, r)));
    }
    for (const app of apps) {
      const url = join(app.baseUrl, app.loginPath || "/login");
      probes.push(d.probe(url, { slowMs: SETUP_LIMITS.slowMs, timeoutMs: SETUP_LIMITS.probeTimeoutMs, allowPrivate: d.allowLocal }).then((r) => loginPageRow(app, url, r)));
    }
    rows.push(...(await Promise.all(probes)));
  } else {
    if (env.api_base_url) rows.push({ id: "api", title: "The API answers", status: "wait", detail: "Checked once the domain is verified." });
    for (const app of apps) rows.push({ id: `page:${app.name}`, title: `The ${app.name} login page opens`, status: "wait", detail: "Checked once the domain is verified." });
  }

  rows.push(d.storage
    ? { id: "storage", title: "Screenshots", status: "ok", detail: "Screenshots of hosted runs are kept, so issues can show them." }
    : { id: "storage", title: "Screenshots", status: "warn", detail: "This VeriQ server has no evidence storage, so screenshots of hosted runs aren't kept (findings and issues are complete).", fix: "Ask whoever runs this VeriQ server to set ARTIFACT_BUCKET (S3, Cloudflare R2 or another S3-compatible bucket).", where: "server" });
  return rows;
}

/** The runner's row is worked out when the check is shown: it changes as the runner works */
export function runnerRow(runnerEnabled: boolean, lastAt: Date | null): SetupRow {
  if (!runnerEnabled) {
    return { id: "runner", title: "VeriQ's runner", status: "warn", detail: "This VeriQ server has no hosted runner, so Run now, schedules and the login check aren't available here. Runs come from CI.",
      fix: "Ask whoever runs this VeriQ server to start the hosted runner (RUNNER_TOKEN), or run the checks from CI.", where: "server" };
  }
  return lastAt
    ? { id: "runner", title: "VeriQ's runner", status: "ok", detail: `The hosted runner last worked on a run of this team ${ago(lastAt)}.` }
    : { id: "runner", title: "VeriQ's runner", status: "info", detail: "The hosted runner hasn't run anything for this team yet. The login check shows whether it picks up work." };
}

function ago(at: Date) {
  const m = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60_000));
  return m < 1 ? "less than a minute ago" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

/** The login check's result as stored on its job: one entry per dashboard */
export interface LoginCheck { apps: Array<{ name: string; ok: boolean; ms: number | null; reason: string | null }> }

/** From the engine's report of a setup-check job (already redacted by the engine) */
export function loginCheckFrom(run: { results: Array<{ plugin: string; status: string; reason?: string; cases?: Array<{ name: string; status: string; ms?: number }>; findings: Array<{ target: string; title: string }> }> }): LoginCheck {
  const r = run.results.find((x) => x.plugin === "setup-login");
  if (!r) return { apps: [] };
  return {
    apps: (r.cases ?? []).map((c) => {
      const name = c.name.replace(/ login$/, "");
      const f = r.findings.find((x) => x.target === `${name} login`);
      const reason = c.status === "passed" ? null : (f?.title.replace(/^Could not log in to the .+? dashboard: /, "") ?? r.reason ?? "The login failed").slice(0, 600);
      return { name, ok: c.status === "passed", ms: typeof c.ms === "number" ? c.ms : null, reason };
    }),
  };
}

export interface LoginJob { id: string; status: string; created_at: Date; claimed_at: Date | null; finished_at: Date | null; error: string | null; check_result: LoginCheck | null }

/** The login rows: from the latest login check, or why there is none */
export function loginRows(apps: WebApp[], job: LoginJob | null, notQueued: string | null): SetupRow[] {
  return apps.map((app) => {
    const id = `login:${app.name}`, title = `VeriQ can log in to ${app.name}`;
    if (!job) return { id, title, status: "wait", detail: notQueued ?? "Not checked yet." };
    if (job.status === "queued") return { id, title, status: "wait", detail: "Waiting for VeriQ's runner to pick up the login check. If this lasts more than a few minutes, the runner may be stopped." };
    if (job.status === "running") return { id, title, status: "wait", detail: "Logging in now (up to 2 minutes when the API is starting up)…" };
    if (job.status === "cancelled") return { id, title, status: "wait", detail: "The login check was cancelled. Check again." };
    if (job.status === "error") return { id, title, status: "fail", detail: `The login check couldn't run: ${job.error ?? "the runner stopped"}.`, fix: "Check again. If it keeps failing, the runner's log says why.", where: "server" };
    const a = job.check_result?.apps.find((x) => x.name === app.name);
    if (!a) return { id, title, status: "wait", detail: "This dashboard wasn't part of the last login check. Check again." };
    if (!a.ok) return { id, title, status: "fail", detail: `Couldn't log in: ${a.reason}`, fix: loginFix(a.reason ?? ""), where: loginWhere(a.reason ?? "") };
    const took = a.ms ?? 0;
    return took > SETUP_LIMITS.slowLoginMs
      ? { id, title, status: "warn", detail: `Logged in, after ${secs(took)}: the API was probably starting up. ${SLEEPS}`, fix: KEEP_AWAKE, where: "uptime" }
      : { id, title, status: "ok", detail: `Logged in, in ${secs(took)}.` };
  });
}

/** The fix for a failed login, from the reason the browser gave */
export function loginFix(reason: string): string {
  if (/Cloudflare/i.test(reason)) return BOT_FIX;
  if (/answered 40[13]|invalid|incorrect|wrong/i.test(reason)) return "The test account's login or password doesn't match this environment: fix it under Test accounts.";
  if (/asleep or starting up|got no answer/i.test(reason)) return `The API didn't answer the login. ${KEEP_AWAKE} If the API refused the dashboard's origin (CORS), allow it on the API.`;
  if (/form fields not found/i.test(reason)) return "The login page has no email and password fields where VeriQ looks: check the login path (Edit), or set the selectors in qa.config.ts.";
  if (/couldn't be opened|ERR_|timeout/i.test(reason)) return "The login page didn't load in the browser. Check that the dashboard is deployed and its URL is right (Edit).";
  return "Open the login page yourself and log in with the same test account: what you see is what VeriQ saw.";
}
const loginWhere = (reason: string): SetupWhere => (/Cloudflare/i.test(reason) ? "ci" : /answered 40[13]|invalid|incorrect|wrong/i.test(reason) ? "accounts" : /asleep|got no answer/i.test(reason) ? "uptime" : "edit");
