/**
 * Check setup against a local site: each row and its fix, the login check as a hosted job that
 * stores no run, the waits before verification, roles, and the pause between two checks.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { addMember, signup, startApi, type TestApi } from "./helpers.js";
import { SETUP_LIMITS, loginCheckFrom, loginFix, loginRows, serverChecks } from "../src/lib/setup-check.js";
import { probe } from "../src/lib/uptime.js";

const RUNNER_TOKEN = "setup-check-runner-token-for-tests-0123456789";
let api: TestApi, site: http.Server, siteUrl = "";
let o: Awaited<ReturnType<typeof signup>>;
let projectId = "";
const saved = { ...SETUP_LIMITS };
const runner = (method: string, path: string, body?: unknown) => api.call(method, path, { body, token: RUNNER_TOKEN, headers: { "x-runner-id": "setup-runner" } });
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;

before(async () => {
  Object.assign(SETUP_LIMITS, { slowMs: 300, probeTimeoutMs: 3000, slowLoginMs: 25_000 });
  site = http.createServer(async (req, res) => {
    if (req.url === "/api/health") { await new Promise((r) => setTimeout(r, 500)); res.writeHead(200); return res.end("ok"); }
    if (req.url === "/admin/login") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<form></form>"); }
    if (req.url === "/shield/login") { res.writeHead(403, { "cf-mitigated": "challenge", "content-type": "text/html" }); return res.end("<title>Just a moment...</title>"); }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  api = await startApi({ RUNNER_TOKEN, ALLOW_LOCAL_TARGETS: "true" });
  o = await signup(api, "setup-owner");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop" } })).body.project.id;
});
after(async () => {
  Object.assign(SETUP_LIMITS, saved);
  await api.close();
  site.close();
});

const check = (envId: string) => api.call("POST", `${base()}/environments/${envId}/setup-check`, { token: o.token });
const row = (rows: any[], id: string) => rows.find((r) => r.id === id);

test("an environment without addresses: one row that says what to add", async () => {
  const env = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "empty" } })).body.environment;
  const r = await check(env.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.rows.map((x: any) => [x.id, x.status, x.where]), [["addresses", "fail", "edit"]]);
});

let envId = "";
test("before verification: the domain row fails, live rows wait, no request reaches the site and no login check is queued", async () => {
  let hits = 0;
  const count = () => { hits++; };
  site.on("request", count);
  const env = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "staging", apiBaseUrl: `${siteUrl}/api`, webApps: [
    { name: "admin", baseUrl: `${siteUrl}/admin`, loginPath: "/login", account: "admin-acc" },
    { name: "biz", baseUrl: `${siteUrl}/biz`, loginPath: "/login" },
    { name: "shield", baseUrl: `${siteUrl}/shield`, loginPath: "/login" },
  ] } })).body.environment;
  envId = env.id;
  const r = await check(envId);
  site.off("request", count);
  assert.equal(r.status, 200);
  const rows = r.body.rows;
  assert.equal(row(rows, "domain").status, "fail");
  assert.equal(row(rows, "domain").where, "verify");
  assert.deepEqual(["api", "page:admin", "page:biz", "page:shield"].map((id) => row(rows, id).status), ["wait", "wait", "wait", "wait"]);
  assert.equal(row(rows, "account:admin").status, "fail", "no test account yet");
  assert.equal(row(rows, "login:admin").detail, "Checked once the domain is verified.");
  assert.equal(row(rows, "routes").status, "warn", "API checks need a route list from CI");
  assert.equal(row(rows, "runner").status, "info");
  assert.equal(row(rows, "storage").status, "warn");
  assert.equal(r.body.loginJob, null);
  assert.equal(hits, 0, "nothing is sent to an unverified site");
});

test("a second check right away is refused; viewers can read the result but not check", async () => {
  const again = await check(envId);
  assert.equal(again.status, 429);
  const viewer = await addMember(api, o, "viewer");
  assert.equal((await api.call("POST", `${base()}/environments/${envId}/setup-check`, { token: viewer.token })).status, 403);
  const seen = await api.call("GET", `${base()}/environments/${envId}/setup-check`, { token: viewer.token });
  assert.equal(seen.status, 200);
  assert.equal(row(seen.body.rows, "domain").status, "fail");
});

test("verified, with accounts: each page and the API are checked and the login check is queued as a job that isn't a run", async () => {
  await api.db.raw("update environments set verified_at = now(), setup_checked_at = null where id = $1", [envId]);
  for (const [name, role] of [["admin-acc", "ADMIN"], ["merchant", "MERCHANT"]]) {
    assert.equal((await api.call("POST", `${base()}/environments/${envId}/credentials`, { token: o.token, body: { name, role, identifier: `${name}@shop.test`, secret: `pw-${name}` } })).status, 201);
  }
  const r = await check(envId);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = r.body.rows;
  assert.equal(row(rows, "domain").status, "ok");
  assert.equal(row(rows, "api").status, "warn", "answered after the slow limit: a sleeping server");
  assert.equal(row(rows, "api").where, "uptime");
  assert.equal(row(rows, "page:admin").status, "ok");
  assert.deepEqual([row(rows, "page:biz").status, row(rows, "page:biz").where], ["fail", "edit"]);
  assert.match(row(rows, "page:biz").detail, /answered 404/);
  assert.deepEqual([row(rows, "page:shield").status, row(rows, "page:shield").where], ["fail", "ci"]);
  assert.match(row(rows, "page:shield").fix, /Bot Fight Mode/);
  assert.equal(row(rows, "account:admin").detail, "admin logs in as admin-acc (role ADMIN).");
  assert.equal(row(rows, "account:biz").status, "warn", "two accounts and none picked: the first is used");
  assert.equal(r.body.loginJob.status, "queued");
  assert.equal(row(rows, "login:admin").status, "wait");
  assert.match(row(rows, "login:admin").detail, /Waiting for VeriQ's runner/);
  assert.ok(r.body.summary.fail >= 2);
  // Not in the run queue
  assert.equal((await api.call("GET", `${base()}/jobs`, { token: o.token })).body.jobs.length, 0);
});

test("the runner logs in with the account picked per dashboard; the result shows per dashboard and no run is stored", async () => {
  const claimed = await runner("POST", "/hosted/jobs/claim");
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  assert.equal(claimed.body.job.suite, "setup-check");
  assert.equal(claimed.body.environment.webApps.find((w: any) => w.name === "admin").account, "admin-acc");
  const running = (await api.call("GET", `${base()}/environments/${envId}/setup-check`, { token: o.token })).body;
  assert.equal(running.loginJob.status, "running");
  assert.match(row(running.rows, "login:biz").detail, /^Logging in now/);
  const report = {
    project: "Shop", suite: "staging", startedAt: new Date().toISOString(), durationMs: 40_000, routesTotal: 0, routesSelected: 0, selectionReason: "only", requests: 0,
    gate: { failOn: "high", passed: false, blocking: 0, envError: "login" }, source: "hosted",
    results: [{ plugin: "setup-login", status: "failed", durationMs: 40_000,
      cases: [{ name: "admin login", status: "passed", ms: 31_000 }, { name: "biz login", status: "failed", ms: 2_000 }, { name: "shield login", status: "failed", ms: 1_000 }],
      findings: [
        { plugin: "setup-login", severity: "high", category: "env", fingerprint: "setup-biz", target: "biz login", title: `Could not log in to the biz dashboard: still on the login page after submitting; the login request POST ${siteUrl}/api/login answered 401 (page says: "Invalid credentials")` },
        { plugin: "setup-login", severity: "high", category: "env", fingerprint: "setup-shield", target: "shield login", title: "Could not log in to the shield dashboard: Cloudflare's bot check stopped the browser before the app loaded." },
      ] }],
  };
  const done = await runner("POST", `/hosted/jobs/${claimed.body.job.id}/complete`, { run: report });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { status: "done", runId: null });
  const after = (await api.call("GET", `${base()}/environments/${envId}/setup-check`, { token: o.token })).body;
  assert.equal(after.loginJob.status, "done");
  assert.deepEqual([row(after.rows, "login:admin").status, row(after.rows, "login:admin").where], ["warn", "uptime"], "31 s: the API was starting up");
  assert.deepEqual([row(after.rows, "login:biz").status, row(after.rows, "login:biz").where], ["fail", "accounts"]);
  assert.match(row(after.rows, "login:biz").detail, /answered 401/);
  assert.match(row(after.rows, "login:biz").fix, /under Test accounts/);
  assert.equal(row(after.rows, "login:shield").where, "ci");
  // Each dashboard's rows together, VeriQ's side last
  const ids = after.rows.map((x: any) => x.id);
  assert.deepEqual(ids, ["domain", "api", "routes", "page:admin", "account:admin", "login:admin", "page:biz", "account:biz", "login:biz", "page:shield", "account:shield", "login:shield", "runner", "storage"], "each dashboard's rows together, VeriQ's side last");
  assert.equal(row(after.rows, "runner").status, "ok", "the runner has now worked for this team");
  assert.equal((await api.call("GET", `${base()}/runs`, { token: o.token })).body.runs.length, 0, "a setup check stores no run");
  assert.ok(!JSON.stringify(after).includes("pw-"), "no password anywhere");
});

test("the server's checks, without the API: a site that runs in GitHub, an API that is down", async () => {
  const deps = { probe, allowLocal: false, runnerEnabled: true, storage: true };
  const facts = { creds: [], profile: null, runnerLastAt: null };
  const github = await serverChecks({ id: "e", name: "ci", domain: null, verified_at: null, api_base_url: "http://127.0.0.1:3000", web_apps: [] }, facts, deps);
  assert.deepEqual(github.map((r) => [r.id, r.status]), [["github", "info"]]);
  const down = await serverChecks({ id: "e", name: "s", domain: "127.0.0.1:1", verified_at: new Date(), api_base_url: "http://127.0.0.1:1", web_apps: [] }, facts, { ...deps, allowLocal: true });
  assert.deepEqual([row(down, "api").status, row(down, "api").where], ["fail", "edit"]);
  assert.match(row(down, "api").detail, /Connection refused/);
});

test("login results and fixes from the browser's reasons", () => {
  const apps = [{ name: "a", baseUrl: "https://x" }];
  assert.deepEqual(loginCheckFrom({ results: [{ plugin: "setup-login", status: "skipped", reason: "No test account", cases: [], findings: [] }] }), { apps: [] });
  assert.equal(loginRows(apps, { id: "j", status: "error", created_at: new Date(), claimed_at: null, finished_at: null, error: "The runner stopped responding", check_result: null }, null)[0].status, "fail");
  assert.equal(loginRows(apps, { id: "j", status: "done", created_at: new Date(), claimed_at: null, finished_at: null, error: null, check_result: { apps: [{ name: "a", ok: true, ms: 2000, reason: null }] } }, null)[0].detail, "Logged in, in 2.0 s.");
  assert.match(loginFix("still on the login page: the login request POST https://api/x got no answer in 120 s. The API may be asleep or starting up"), /Uptime/);
  assert.match(loginFix("login form fields not found (set web.apps[].selectors in qa.config.ts)"), /login path/);
});
