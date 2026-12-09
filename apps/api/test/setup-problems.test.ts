/**
 * Setup problems (a test account that couldn't log in, a request that got no answer) are not
 * code issues: such a run couldn't test the environment, opens no issue and doesn't count in
 * the pass rate. Issues say how they were found, where they are and how to fix them.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startApi, signup, sampleRun, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId: string;
let key: string;
const today = new Date().toISOString().slice(0, 10);
const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);

const LOGIN = { plugin: "web-crawl", severity: "high", category: "env", title: "Could not log in to the admin dashboard: Cloudflare's bot check stopped the browser", target: "admin login", fingerprint: "login-admin1",
  detail: 'Account "test-admin" at https://test-admin.example.test/auth/login. No pages were checked.', evidence: { url: "https://test-admin.example.test/auth/login" } };
const A11Y = { plugin: "web-a11y", severity: "medium", category: "quality", title: "Buttons must have discernible text (critical)", target: "admin a11y:button-name", fingerprint: "a11y-button1",
  detail: "Where: the admin dashboard, on 2 of 9 page(s) checked: /users, /settings",
  remediation: "Fix any of the following: Element does not have inner text that is visible to screen readers. Rule button-name: https://dequeuniversity.com/rules/axe/4.10/button-name",
  evidence: { url: "https://test-admin.example.test/users", pages: ["/users", "/settings"], elements: [{ selector: "header > button.menu", html: '<button class="menu"><svg/></button>', page: "/users" }] } };

/** A frontend staging run: web-crawl and web-a11y results with the given findings */
function webRun(findings: any[], envError?: string) {
  const run = sampleRun([]);
  const by = (p: string) => findings.filter((f) => f.plugin === p);
  run.results = ["web-crawl", "web-a11y"].map((plugin) => ({ plugin, status: by(plugin).length ? "failed" : "passed", durationMs: 100, findings: by(plugin) }));
  const blocking = findings.filter((f) => f.category !== "env" && ["critical", "high"].includes(f.severity)).length;
  run.gate = { failOn: "high", passed: !blocking && !envError, blocking, ...(envError ? { envError } : {}) } as any;
  return run;
}
const upload = async (findings: any[], envError?: string) => {
  const r = await api.call("POST", "/runner/runs", { token: key, body: webRun(findings, envError) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};

before(async () => {
  api = await startApi();
  o = await signup(api, "setup-problems");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop web" } })).body.project.id;
  key = (await api.call("POST", `/orgs/${o.orgId}/projects/${projectId}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
});
after(async () => { await api.close(); });

test("a run that couldn't log in is env_error and opens no issue; its finding stays on the run as a setup problem", async () => {
  const up = await upload([LOGIN], LOGIN.title);
  assert.equal(up.status, "env_error");
  assert.equal(up.newIssues, 0);
  const run = (await api.call("GET", `/orgs/${o.orgId}/projects/${projectId}/runs/${up.runId}`, { token: o.token })).body.run;
  assert.equal(run.envError, LOGIN.title);
  assert.deepEqual(run.findings.map((f: any) => [f.category, f.issueId]), [["env", null]]);
  const issues = (await api.call("GET", `/orgs/${o.orgId}/projects/${projectId}/issues?status=all`, { token: o.token })).body.issues;
  assert.equal(issues.length, 0);
});

test("a setup problem next to real findings: the real ones open issues, the run still couldn't fully test", async () => {
  const up = await upload([LOGIN, A11Y], LOGIN.title);
  assert.equal(up.status, "env_error");
  assert.equal(up.newIssues, 1);
  const issues = (await api.call("GET", `/orgs/${o.orgId}/projects/${projectId}/issues?status=all`, { token: o.token })).body.issues;
  assert.deepEqual(issues.map((i: any) => i.fingerprint), ["a11y-button1"]);
  // A later clean run with the login working: a passing test run
  assert.equal((await upload([A11Y])).status, "passed");
});

test("report: the pass rate counts only runs that tested; checks run; where and how to fix, without URLs or markup", async () => {
  const rep = (await api.call("GET", `/orgs/${o.orgId}/reports?scope=project&id=${projectId}&from=${weekAgo}&to=${today}`, { token: o.token })).body.report;
  assert.equal(rep.totals.runs, 3);
  assert.equal(rep.totals.envErrors, 2);
  assert.equal(rep.totals.tested, 1);
  assert.equal(rep.totals.passRate, 100, "1 of the 1 runs that tested passed; the 2 that couldn't test aren't counted");
  assert.equal(rep.projects[0].passRate, 100);
  // Only runs that tested count the checks they ran
  assert.deepEqual(rep.checks.map((c: any) => [c.plugin, c.name, c.kind, c.ran]), [["web-a11y", "Accessibility", "live", 1], ["web-crawl", "Dashboard crawl", "live", 1]]);
  assert.match(rep.checks[0].how, /axe-core/);
  const issue = rep.openIssues[0];
  assert.equal(issue.check, "Accessibility");
  assert.deepEqual(issue.where, { pages: ["/users", "/settings"], elements: ["header > button.menu"], file: null, fix: A11Y.remediation });
  const text = JSON.stringify(rep);
  for (const leak of ["test-admin.example.test", "<button", "test-admin\"", "Could not log in"]) assert.equal(text.includes(leak), false, `report must not contain ${leak}`);
});

test("migration 018: earlier login-failed runs become env_error and their untouched issues go", async () => {
  // Data as the platform stored it before: a failed run whose only blocking finding is a login
  // failure, with an issue for it; a second such issue someone commented on; and a real failure.
  const up = await upload([LOGIN]);
  const realFail = await upload([{ ...A11Y, severity: "high", fingerprint: "a11y-high1", target: "admin a11y:x" }]);
  const sql = (s: string) => api.db.raw(s);
  await sql(`update runs set status = 'failed', env_error = null, blocking = 1, new_issues = 2 where id = '${up.runId}'`);
  const mk = async (fp: string) => (await sql(`insert into issues (org_id, project_id, fingerprint, plugin, severity, category, title, target, status, first_seen_run_id, last_seen_run_id)
    values ('${o.orgId}', '${projectId}', '${fp}', 'web-crawl', 'high', 'env', 'Could not log in', 'admin login', 'open', '${up.runId}', '${up.runId}') returning id`))[0].id as string;
  const untouched = await mk("login-old-1");
  const discussed = await mk("login-old-2");
  await sql(`update findings set issue_id = '${untouched}' where run_id = '${up.runId}'`);
  await sql(`insert into issue_comments (org_id, issue_id, body) values ('${o.orgId}', '${discussed}', 'Checking the Cloudflare settings')`);

  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations/018_setup_problems.sql");
  // As migrations run: as the schema owner (on real PostgreSQL api.db.raw is the owner, exec the restricted app role)
  for (const stmt of fs.readFileSync(file, "utf8").split(/;\s*\n/).map((x) => x.trim()).filter((x) => x.replace(/--.*$/gm, "").trim())) await sql(stmt);

  const runs = await sql(`select id, status, env_error, blocking, new_issues from runs where id in ('${up.runId}', '${realFail.runId}')`);
  const old = runs.find((r: any) => r.id === up.runId);
  assert.deepEqual([old.status, old.blocking, old.new_issues], ["env_error", 0, 1]);
  assert.equal(old.env_error, LOGIN.title);
  assert.equal(runs.find((r: any) => r.id === realFail.runId).status, "failed", "a real failure stays failed");
  const left = await sql(`select fingerprint from issues where project_id = '${projectId}' and category = 'env' order by fingerprint`);
  assert.deepEqual(left.map((r: any) => r.fingerprint), ["login-old-2"], "the issue someone commented on stays");
  const f = await sql(`select issue_id from findings where run_id = '${up.runId}'`);
  assert.deepEqual(f.map((r: any) => r.issue_id), [null], "the finding stays on the run");
});
