/**
 * Production readiness: an item is verified only by a run that exercised it and found nothing,
 * problems come from that run's findings, the team confirms only what VeriQ cannot test, and
 * reports carry statuses but none of the team's notes or links.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { READINESS, READINESS_SIDES, checkSide, readinessSide } from "@qa/shared";
import { startApi, signup, addMember, type TestApi } from "./helpers.js";

let api: TestApi;
let o: { token: string; orgId: string };
let projectId: string, key: string, envId: string, otherEnvId: string;
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;

before(async () => {
  api = await startApi();
  o = await signup(api, "ready-owner");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop API" } })).body.project.id;
  envId = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "staging", apiBaseUrl: "https://staging.shop.example" } })).body.environment.id;
  otherEnvId = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "github", apiBaseUrl: "http://127.0.0.1:3000" } })).body.environment.id;
  key = (await api.call("POST", `${base()}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
});
after(() => api.close());

type Result = { plugin: string; status?: string; readiness?: Record<string, number>; findings?: Array<{ fp: string; title?: string; readiness?: string[]; cwe?: string[]; severity?: string }>; cases?: any[] };
async function upload(results: Result[], o2: { env?: string | null; source?: string; trigger?: string; envError?: string } = {}) {
  const body = {
    project: "Shop", suite: "staging", target: "https://staging.shop.example", startedAt: new Date().toISOString(), durationMs: 1000,
    routesTotal: 4, routesSelected: 4, selectionReason: "all", requests: 10, source: o2.source ?? "ci", ...(o2.trigger ? { trigger: o2.trigger } : {}),
    ...(o2.env === null ? {} : { environmentId: o2.env ?? envId }),
    results: results.map((r) => ({
      plugin: r.plugin, status: r.status ?? (r.findings?.length ? "failed" : "passed"), durationMs: 10, ...(r.readiness ? { readiness: r.readiness } : {}), ...(r.cases ? { cases: r.cases } : {}),
      findings: (r.findings ?? []).map((f) => ({ plugin: r.plugin, severity: f.severity ?? "high", title: f.title ?? `Finding ${f.fp}`, target: `/x/${f.fp}`, category: "security", fingerprint: `fingerprint-${f.fp}`,
        ...(f.readiness ? { readiness: f.readiness } : {}), ...(f.cwe ? { cwe: f.cwe } : {}) })),
    })),
    gate: { failOn: "high", passed: !results.some((r) => r.findings?.length), blocking: 0, ...(o2.envError ? { envError: o2.envError } : {}) },
  };
  const r = await api.call("POST", "/runner/runs", { token: key, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.runId as string;
}
const readiness = async (env?: string, token = o.token) => {
  const r = await api.call("GET", `${base()}/readiness${env ? `?environmentId=${env}` : ""}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.readiness;
};
const itemOf = (r: any, id: string) => r.items.find((i: any) => i.id === id);

test("the catalog: 103 checklist items in order, each with a way to know it, plus VeriQ's own extras", () => {
  const list = READINESS.filter((i) => i.n > 0);
  assert.deepEqual(list.map((i) => i.n), Array.from({ length: 103 }, (_, k) => k + 1));
  assert.equal(new Set(READINESS.map((i) => i.id)).size, READINESS.length, "ids are unique");
  const modes = { auto: 0, scenario: 0, team: 0 };
  for (const i of list) modes[i.mode]++;
  assert.deepEqual(modes, { auto: 63, scenario: 17, team: 23 });
  // Every item VeriQ tests names the checks that test it: none is left waiting for its check
  for (const i of READINESS) if (i.mode === "auto") assert.ok(i.checks.length > 0, `${i.id}: an auto item names its checks`);
  assert.ok(READINESS.some((i) => i.n === 0 && i.id === "tenant-isolation"));
});

// An API project without dashboards: 92 checklist items apply (the backend's and every project's)
const API_ITEMS = READINESS.filter((i) => i.n > 0 && readinessSide(i.id) !== "frontend" && readinessSide(i.id) !== "mobile").length;

test("every item has a kind of project, and the lists name real items and checks", () => {
  const ids = new Set(READINESS.map((i) => i.id));
  for (const id of READINESS_SIDES.keys()) assert.ok(ids.has(id), `${id} is a readiness item`);
  const count = (side: string) => READINESS.filter((i) => i.n > 0 && readinessSide(i.id) === side).length;
  assert.deepEqual({ backend: count("backend"), frontend: count("frontend"), both: count("both") }, { backend: 62, frontend: 11, both: 30 });
  // Each frontend item can be tested from the browser, each backend item from the API or the code
  for (const i of READINESS.filter((x) => x.mode === "auto" && readinessSide(x.id) === "frontend")) assert.ok(i.checks.some((c) => checkSide(c) === "frontend"), `${i.id}: a browser check`);
  for (const i of READINESS.filter((x) => x.mode === "auto" && readinessSide(x.id) === "backend")) assert.ok(i.checks.some((c) => checkSide(c) !== "frontend"), `${i.id}: an API or code check`);
});

test("before any run: nothing is claimed; only items for an API are listed", async () => {
  const r = await readiness();
  assert.equal(API_ITEMS, 92);
  assert.equal(r.summary.total, API_ITEMS);
  assert.deepEqual(r.scope, { stack: "node-express", sides: ["backend"], hidden: { checklist: 103 - API_ITEMS, beyond: 5 } });
  for (const frontendOnly of ["accessibility", "cookie-consent", "bundle-size", "debouncing", "broken-pages", "mobile"]) assert.equal(itemOf(r, frontendOnly), undefined, `${frontendOnly} doesn't apply to an API`);
  assert.equal(r.summary.verified, 0);
  assert.equal(r.summary.ready, 0);
  assert.equal(itemOf(r, "cors").status, "not_tested");
  assert.equal(itemOf(r, "timeouts").status, "not_tested");
  assert.equal(r.items.filter((i: { status: string }) => i.status === "coming").length, 0, "no item is waiting for its check");
  assert.equal(itemOf(r, "backups").status, "needs_evidence");
  assert.equal(itemOf(r, "refunds").status, "needs_evidence");
  assert.equal(itemOf(r, "ci-cd").status, "not_tested");
});

test("verified only by what a run exercised; a problem from the latest result of a check; per-environment evidence", async () => {
  await upload([
    { plugin: "health-cors", readiness: { "health-checks": 1, cors: 1, "security-headers": 1 } },
    { plugin: "web-client-security", readiness: { xss: 2 }, findings: [{ fp: "xss-1", title: "Reflected script in search", readiness: ["xss"], cwe: ["CWE-79"] }] },
    // A newer engine may send items this platform doesn't know; a skipped check exercised nothing
    { plugin: "deps", readiness: { dependencies: 1, "future-item": 3 } },
    { plugin: "tenant-isolation", status: "skipped", readiness: { "tenant-isolation": 1 } },
  ]);
  let r = await readiness(envId);
  assert.equal(itemOf(r, "cors").status, "verified");
  assert.deepEqual(itemOf(r, "cors").evidence.checks, [{ check: "health-cors", tests: 1 }]);
  assert.equal(itemOf(r, "xss").status, "issue");
  assert.deepEqual(itemOf(r, "xss").problems.map((p: any) => [p.title, p.accepted]), [["Reflected script in search", false]]);
  assert.equal(itemOf(r, "csrf").status, "not_tested", "web-client-security did not test CSRF in this run");
  assert.equal(itemOf(r, "dependencies").status, "verified");
  assert.equal(itemOf(r, "tenant-isolation").status, "not_tested", "a skipped check proves nothing");
  assert.equal(r.items.some((i: any) => i.id === "future-item"), false);

  // The next run of the same check found nothing: the latest result wins
  await upload([{ plugin: "web-client-security", readiness: { xss: 2 } }]);
  assert.equal(itemOf(await readiness(envId), "xss").status, "verified");

  // Another check covering the same item still has an open problem: not verified
  await upload([{ plugin: "container-iac", readiness: { dependencies: 1, "infrastructure-as-code": 1 }, findings: [{ fp: "cve-1", title: "lodash has a known vulnerability", readiness: ["dependencies"] }] }]);
  r = await readiness(envId);
  assert.equal(itemOf(r, "dependencies").status, "issue");
  assert.deepEqual(itemOf(r, "dependencies").evidence.checks.map((c: any) => c.check).sort(), ["container-iac", "deps"]);
  assert.equal(itemOf(r, "infrastructure-as-code").status, "verified");

  // Accepting the risk on the issue makes it "accepted", not verified
  const issue = (await api.call("GET", `${base()}/issues?status=open`, { token: o.token })).body.issues.find((i: any) => i.title === "lodash has a known vulnerability");
  assert.equal((await api.call("PATCH", `${base()}/issues/${issue.id}`, { token: o.token, body: { status: "known", reason: "No exploit path", until: "2099-01-01" } })).status, 200);
  assert.equal(itemOf(await readiness(envId), "dependencies").status, "accepted");

  // Evidence from another environment doesn't count here; a run with no environment counts everywhere
  await upload([{ plugin: "load-smoke", readiness: { "load-testing": 1, "connection-pooling": 1 } }], { env: otherEnvId });
  assert.equal(itemOf(await readiness(envId), "load-testing").status, "not_tested");
  assert.equal(itemOf(await readiness(otherEnvId), "load-testing").status, "verified");
  await upload([{ plugin: "secrets", readiness: { secrets: 1 } }], { env: null });
  assert.equal(itemOf(await readiness(envId), "secrets").status, "verified");
  assert.equal(itemOf(await readiness(otherEnvId), "secrets").status, "verified");
  assert.equal(itemOf(await readiness(), "load-testing").status, "verified", "all environments");
});

test("runs that couldn't test the code, and evidence older than 30 days, prove nothing", async () => {
  await upload([{ plugin: "file-upload", readiness: { "upload-limits": 1 } }], { envError: "Your deploy failed, so nothing new was tested." });
  assert.equal(itemOf(await readiness(envId), "upload-limits").status, "not_tested");
  const run = await upload([{ plugin: "pagination", readiness: { pagination: 1 } }]);
  assert.equal(itemOf(await readiness(envId), "pagination").status, "verified");
  await api.db.raw(`update runs set created_at = now() - interval '31 days' where id = '${run}'`);
  assert.equal(itemOf(await readiness(envId), "pagination").status, "not_tested");
  // An item for another kind of project shows while a run tested it, and goes when that evidence is old
  const old = await upload([{ plugin: "bundle-budget", readiness: { "bundle-size": 1 } }]);
  assert.equal(itemOf(await readiness(envId), "bundle-size").status, "verified");
  await api.db.raw(`update runs set created_at = now() - interval '31 days' where id = '${old}'`);
  assert.equal(itemOf(await readiness(envId), "bundle-size"), undefined);
});

test("VeriQ's own records: CI runs, a tested staging server, pull requests tested running", async () => {
  let r = await readiness(envId);
  assert.equal(itemOf(r, "ci-cd").status, "verified");
  assert.equal(itemOf(r, "staging").status, "verified");
  assert.equal(itemOf(r, "preview-deploys").status, "not_tested");
  // The 127.0.0.1 environment runs inside GitHub: it is not a staging server
  assert.equal(itemOf(await readiness(otherEnvId), "staging").status, "not_tested");
  await upload([{ plugin: "api-smoke", readiness: { "api-crashes": 3 } }], { trigger: "pr" });
  r = await readiness(envId);
  assert.equal(itemOf(r, "preview-deploys").status, "verified");
});

test("scenario items: a passing tagged scenario verifies, a failing one is a problem; DB rules count the same way", async () => {
  await upload([{ plugin: "api-scenarios", readiness: { "business-flows": 2, refunds: 1, "usage-limits": 1 },
    cases: [{ name: "Partial refund", status: "passed", tags: ["readiness:refunds"] }, { name: "Free plan limit", status: "failed", tags: ["readiness:usage-limits"] }],
    findings: [{ fp: "scn-1", title: "API scenario failed: Free plan limit", readiness: ["business-flows", "usage-limits"] }] }]);
  await upload([{ plugin: "db-checks", readiness: { "unique-constraints": 1 }, cases: [{ name: "No duplicate emails", status: "passed", tags: ["readiness:unique-constraints"] }] }]);
  const r = await readiness(envId);
  assert.equal(itemOf(r, "refunds").status, "verified");
  assert.equal(itemOf(r, "usage-limits").status, "issue");
  assert.equal(itemOf(r, "unique-constraints").status, "verified");
  assert.equal(itemOf(r, "business-flows").status, "issue", "a failed scenario is a failed business flow too");
});

test("team marks: confirm only what VeriQ can't test, any item not applicable, confirmations expire, every mark audited", async () => {
  const put = (item: string, body: object, token = o.token) => api.call("PUT", `${base()}/readiness/${item}`, { token, body });
  // VeriQ-checked items are verified by runs, never by a click
  const refused = await put("cors", { state: "done", note: "We checked it" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /VeriQ checks "CORS" itself: run health-cors to verify it, or mark it not applicable/);
  assert.match((await put("timeouts", { state: "done", note: "x" })).body.error.message, /VeriQ checks "Timeouts on outside calls" itself: run outbound-calls to verify it/);
  for (const bad of [{ state: "done", note: "" }, { state: "done", note: "ok", evidenceUrl: "http://wiki.internal/backups" }, { state: "maybe", note: "x" }, { state: "done", note: "x", extra: 1 }]) {
    assert.equal((await put("backups", bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await put("not-an-item", { state: "done", note: "x" })).status, 404);

  const ok = await put("backups", { state: "done", note: "Nightly snapshots to a second region", evidenceUrl: "https://wiki.example/backups" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(new Date(ok.body.mark.expiresAt).getTime() - Date.now() > 89 * 86_400_000);
  assert.equal((await put("prompt-injection", { state: "not_applicable", note: "No AI features" })).status, 200);
  assert.equal((await put("cors", { state: "not_applicable", note: "No browser clients" })).status, 200, "not applicable is allowed for any item");
  assert.equal((await put("invoices", { state: "done", note: "Stripe invoices, checked each release" })).status, 200);

  let r = await readiness(envId);
  assert.equal(itemOf(r, "backups").status, "confirmed");
  const mark = itemOf(r, "backups").mark;
  assert.deepEqual([mark.state, mark.note, mark.evidenceUrl], ["done", "Nightly snapshots to a second region", "https://wiki.example/backups"]);
  assert.match(mark.by, /^ready-owner/);
  assert.equal(itemOf(r, "prompt-injection").status, "not_applicable");
  assert.equal(itemOf(r, "cors").status, "not_applicable");
  assert.equal(itemOf(r, "invoices").status, "confirmed");
  // The API's items, and the frontend item a run tested (cross-site scripting); two marked not applicable
  assert.deepEqual(r.items.filter((i: any) => i.n > 0 && i.side === "frontend").map((i: any) => i.id), ["xss"]);
  assert.equal(r.summary.total, API_ITEMS + 1);
  assert.equal(r.summary.applicable, API_ITEMS - 1);
  assert.equal(r.summary.confirmed, 2);
  assert.equal(r.summary.ready, Math.round(((r.summary.verified + 2) / (API_ITEMS - 1)) * 100));

  // Confirmations are asked again after 90 days
  await api.db.raw(`update readiness_marks set expires_at = now() - interval '1 day' where item = 'backups'`);
  assert.equal(itemOf(await readiness(envId), "backups").status, "expired");

  // Roles: a viewer reads but cannot mark; a developer can; removing a mark
  const viewer = await addMember(api, o, "viewer");
  assert.equal((await readiness(envId, viewer.token)).summary.total, API_ITEMS + 1);
  assert.equal((await put("backups", { state: "done", note: "x" }, viewer.token)).status, 403);
  const dev = await addMember(api, o, "developer");
  assert.equal((await put("restore-test", { state: "done", note: "Restored last Tuesday" }, dev.token)).status, 200);
  assert.equal((await api.call("DELETE", `${base()}/readiness/cors`, { token: o.token })).status, 204);
  assert.equal((await api.call("DELETE", `${base()}/readiness/cors`, { token: o.token })).status, 404);
  assert.equal(itemOf(await readiness(envId), "cors").status, "verified");
  const events = (await api.call("GET", `/orgs/${o.orgId}/audit?limit=50`, { token: o.token })).body.events.filter((e: any) => e.action.startsWith("readiness."));
  assert.ok(events.length >= 6 && events.some((e: any) => e.action === "readiness.unmarked" && e.data.item === "cors"));
});

test("another organization sees nothing, and an environment of another project is refused", async () => {
  const stranger = await signup(api, "ready-stranger");
  assert.equal((await api.call("GET", `${base()}/readiness`, { token: stranger.token })).status, 404);
  assert.equal((await api.call("PUT", `${base()}/readiness/backups`, { token: stranger.token, body: { state: "done", note: "x" } })).status, 404);
  const p2 = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Other" } })).body.project.id;
  const e2 = (await api.call("POST", `/orgs/${o.orgId}/projects/${p2}/environments`, { token: o.token, body: { name: "s", apiBaseUrl: "https://other.example" } })).body.environment.id;
  assert.equal((await api.call("GET", `${base()}/readiness?environmentId=${e2}`, { token: o.token })).status, 404);
  // Marks belong to their project
  assert.equal(itemOf(await (await api.call("GET", `/orgs/${o.orgId}/projects/${p2}/readiness`, { token: o.token })).body.readiness, "backups").status, "needs_evidence");
});

test("reports carry readiness statuses, never the team's notes, links or run details; share links freeze them", async () => {
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10), to = new Date().toISOString().slice(0, 10);
  const rep = await api.call("GET", `/orgs/${o.orgId}/reports?scope=project&id=${projectId}&from=${from}&to=${to}`, { token: o.token });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  const [p] = rep.body.report.readiness;
  assert.equal(p.project, "Shop API");
  assert.equal(p.items.length, (await readiness()).items.length, "the report lists the items that apply to the project");
  const backups = p.items.find((i: any) => i.title === "Backups");
  assert.equal(backups.status, "expired");
  const restore = p.items.find((i: any) => i.title === "Restore tested");
  assert.equal(restore.status, "confirmed");
  assert.ok(restore.since);
  const text = JSON.stringify(rep.body.report.readiness);
  for (const secret of ["Nightly snapshots", "wiki.example", "Restored last Tuesday", "evidenceUrl", "runId", "issueId"]) assert.ok(!text.includes(secret), secret);
  const share = await api.call("POST", `/orgs/${o.orgId}/report-shares`, { token: o.token, body: { scope: "project", id: projectId, from, to, expiresInDays: 7 } });
  assert.equal(share.status, 201);
  const pub = await api.call("GET", `/public/reports/${share.body.token}`);
  assert.deepEqual(pub.body.report.readiness[0].summary, p.summary);
});

test("cold starts: a passing check counts only after 10 minutes without VeriQ traffic; a cold start found counts always", async () => {
  const env = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "idle", apiBaseUrl: "https://idle.shop.example" } })).body.environment.id;
  const cold = (status: string) => ({ plugin: "cold-start", status, readiness: { "cold-starts": 1 }, ...(status === "failed" ? { findings: [{ fp: "cold-1", title: "The first request takes 4.2 s; the next ones 80 ms", readiness: ["cold-starts"], severity: "medium" }] } : {}) });
  // The first run on the environment: nothing reached it before
  await upload([cold("passed")], { env });
  assert.equal(itemOf(await readiness(env), "cold-starts").status, "verified");

  // A second run right after: the app was warm, the pass is not evidence
  await api.db.raw("delete from runs where environment_id = $1", [env]);
  await upload([{ plugin: "api-smoke" }], { env });
  const warmRun = await upload([cold("passed")], { env });
  assert.equal(itemOf(await readiness(env), "cold-starts").status, "not_tested");
  const [pr] = await api.db.raw<{ readiness: unknown; stats: Record<string, string> }>("select readiness, stats from plugin_results where run_id = $1 and plugin = 'cold-start'", [warmRun]);
  assert.equal(pr.readiness, null);
  assert.match(pr.stats["not counted"], /^VeriQ reached the app 0 minute\(s\) before this run, so it wasn't idle/);

  // A recent uptime check also keeps it warm
  await api.db.raw("update runs set started_at = now() - interval '1 hour' where environment_id = $1", [env]);
  await api.db.raw("insert into uptime_samples (org_id, environment_id, at, outcome) values ($1, $2, now() - interval '2 minutes', 'up')", [o.orgId, env]);
  await upload([cold("passed")], { env });
  assert.equal(itemOf(await readiness(env), "cold-starts").status, "not_tested");

  // A cold start found counts even on a warm app
  await upload([cold("failed")], { env });
  assert.equal(itemOf(await readiness(env), "cold-starts").status, "issue");

  // After an hour of quiet, a pass is evidence
  await api.db.raw("update runs set started_at = now() - interval '1 hour' where environment_id = $1", [env]);
  await api.db.raw("delete from uptime_samples where environment_id = $1", [env]);
  await upload([cold("passed")], { env });
  assert.equal(itemOf(await readiness(env), "cold-starts").status, "verified");
});

test("the project's stack decides what is listed: a web frontend, an API with dashboards, and a stack that may be anything", async () => {
  const make = async (name: string, stack: string, env?: object) => {
    const id = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name, stack } })).body.project.id;
    if (env) assert.equal((await api.call("POST", `/orgs/${o.orgId}/projects/${id}/environments`, { token: o.token, body: env })).status, 201);
    return (await api.call("GET", `/orgs/${o.orgId}/projects/${id}/readiness`, { token: o.token })).body.readiness;
  };
  const web = await make("Storefront dashboards", "web-frontend", { name: "staging", webApps: [{ name: "admin", baseUrl: "https://admin.shop.example", loginPath: "/login" }] });
  assert.deepEqual(web.scope.sides, ["frontend"]);
  assert.equal(web.summary.total, 103 - 62);
  for (const backendOnly of ["indexes", "migrations", "cors", "payment-webhooks", "prompt-injection", "tenant-isolation"]) assert.equal(itemOf(web, backendOnly), undefined, `${backendOnly} is not a frontend's`);
  for (const id of ["accessibility", "cookie-consent", "ci-cd", "broken-pages", "dependencies"]) assert.ok(itemOf(web, id), `${id} applies to a frontend`);
  // Hints name only the checks that fit: a frontend's error pages are tested in the browser, not with API requests
  assert.deepEqual(itemOf(web, "error-pages").checks, ["web-error-states", "zap-baseline"]);
  assert.deepEqual(itemOf(web, "least-privilege").checks, ["least-privilege"]);

  const withDashboards = await make("API with dashboards", "node-express", { name: "staging", apiBaseUrl: "https://api.shop.example", webApps: [{ name: "admin", baseUrl: "https://api.shop.example/admin", loginPath: "/login" }] });
  assert.deepEqual(withDashboards.scope.sides, ["backend", "frontend"]);
  assert.equal(withDashboards.summary.total, 103);
  assert.equal(itemOf(withDashboards, "mobile"), undefined);
  assert.deepEqual(itemOf(withDashboards, "error-pages").checks, ["error-pages", "web-error-states", "zap-baseline"]);

  const anything = await make("Unknown kind", "other");
  assert.deepEqual(anything.scope, { stack: "other", sides: ["backend", "frontend", "mobile"], hidden: { checklist: 0, beyond: 0 } });
  assert.equal(anything.items.length, READINESS.length);
});
