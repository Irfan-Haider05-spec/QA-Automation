/**
 * A project's fresh start: runs before it stay stored but stop counting (run list, status ribbon,
 * trends, readiness, reports); open issues from before are archived and open again, as new, if a
 * later run finds them; decisions and reviews stay. Undoing it counts every run again.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApi, signup, addMember, sampleRun, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId: string, key: string;
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;
const get = async (p: string) => { const r = await api.call("GET", `${base()}${p}`, { token: o.token }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

before(async () => {
  api = await startApi();
  o = await signup(api, "fresh-owner");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop API" } })).body.project.id;
  key = (await api.call("POST", `${base()}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
});
after(() => api.close());

async function upload(findings: Parameters<typeof sampleRun>[0], extra: object = {}) {
  const body: any = sampleRun(findings);
  Object.assign(body, extra);
  const r = await api.call("POST", "/runner/runs", { token: key, body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const corsRun = { results: [{ plugin: "health-cors", status: "passed", durationMs: 5, readiness: { cors: 1 }, findings: [] }], gate: { failOn: "high", passed: true, blocking: 0 } };

test("before: the old runs, their issues and their evidence count", async () => {
  await upload([{ fp: "fresh-old-a" }, { fp: "fresh-old-b" }, { fp: "fresh-kept" }]);
  await upload([], corsRun);
  const id = (await get("/issues?status=all")).issues.find((i: any) => i.fingerprint === "fresh-kept").id;
  assert.equal((await api.call("PATCH", `${base()}/issues/${id}`, { token: o.token, body: { verdict: "false_positive", reason: "Public by design" } })).status, 200);
  const p = (await get("")).project;
  assert.equal(p.recentRuns.length, 2);
  assert.equal(p.countedFrom, null);
  assert.equal((await get("/readiness")).readiness.items.find((i: any) => i.id === "cors").status, "verified");
});

test("only owners and admins start fresh, and they say why", async () => {
  const dev = await addMember(api, o, "developer");
  assert.equal((await api.call("POST", `${base()}/fresh-start`, { token: dev.token, body: { note: "New VeriQ version" } })).status, 403);
  const short = await api.call("POST", `${base()}/fresh-start`, { token: o.token, body: { note: "x" } });
  assert.equal(short.status, 400);
  const stranger = await signup(api, "fresh-stranger");
  assert.equal((await api.call("POST", `${base()}/fresh-start`, { token: stranger.token, body: { note: "New VeriQ version" } })).status, 404);
});

test("a fresh start: earlier runs are hidden but kept, open issues archived, decisions kept, old evidence no longer counts", async () => {
  const r = await api.call("POST", `${base()}/fresh-start`, { token: o.token, body: { note: "New VeriQ version: start counting again" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.archivedIssues, r.body.earlierRuns], [2, 2]);

  const p = (await get("")).project;
  assert.ok(p.countedFrom);
  assert.equal(p.countedFromNote, "New VeriQ version: start counting again");
  assert.match(p.countedFromBy, /^fresh-owner/);
  assert.deepEqual([p.recentRuns, p.lastRun, p.openIssues], [[], null, 0]);

  const runs = await get("/runs");
  assert.deepEqual([runs.runs.length, runs.earlierRuns], [0, 2]);
  assert.equal(runs.countedFrom, p.countedFrom);
  assert.equal((await get("/runs?earlier=true")).runs.length, 2, "the earlier runs can still be shown");

  assert.equal((await get("/issues?status=open")).issues.length, 0);
  const archived = (await get("/issues?status=archived")).issues;
  assert.deepEqual(archived.map((i: any) => i.fingerprint).sort(), ["fresh-old-a", "fresh-old-b"]);
  assert.equal(archived[0].statusReason, "Found before the fresh start and not since");
  const kept = (await get("/issues?status=ignored")).issues;
  assert.deepEqual(kept.map((i: any) => [i.fingerprint, i.verdict]), [["fresh-kept", "false_positive"]], "a reviewed false positive stays decided");
  assert.equal((await api.call("GET", "/runner/decisions", { token: key })).body.issues.length, 1);

  assert.equal((await get("/readiness")).readiness.items.find((i: any) => i.id === "cors").status, "not_tested", "evidence from before the fresh start doesn't count");
  assert.equal((await get("/runs/trends?days=7")).days.reduce((n: number, d: any) => n + d.runs, 0), 0);
  const day = new Date().toISOString().slice(0, 10);
  const report = (await api.call("GET", `/orgs/${o.orgId}/reports?scope=project&id=${projectId}&from=${day}&to=${day}`, { token: o.token })).body.report;
  assert.equal(report.totals.runs, 0);

  const audit = await api.db.raw<{ data: any }>("select data from audit_events where action = 'project.fresh_start'");
  assert.deepEqual(audit.map((a) => [a.data.archivedIssues, a.data.earlierRuns]), [[2, 2]]);
});

test("after it: runs count again; an archived issue found again is new, not a regression; one not found stays archived", async () => {
  const up = await upload([{ fp: "fresh-old-a" }, { fp: "fresh-new" }]);
  assert.deepEqual([up.newIssues, up.reopenedIssues, up.fixedIssues], [2, 0, 0]);
  const issues = (await get("/issues?status=all")).issues;
  const by = (fp: string) => issues.find((i: any) => i.fingerprint === fp);
  assert.deepEqual([by("fresh-old-a").status, by("fresh-old-a").statusReason], ["open", "Found again after the fresh start"]);
  assert.equal(by("fresh-old-b").status, "archived", "a full run doesn't mark an archived issue fixed");
  assert.equal(by("fresh-new").status, "open");
  const p = (await get("")).project;
  assert.deepEqual([p.recentRuns.length, p.openIssues], [1, 2]);
  await upload([], corsRun);
  assert.equal((await get("/readiness")).readiness.items.find((i: any) => i.id === "cors").status, "verified");
  const day = new Date().toISOString().slice(0, 10);
  assert.equal((await api.call("GET", `/orgs/${o.orgId}/reports?scope=project&id=${projectId}&from=${day}&to=${day}`, { token: o.token })).body.report.totals.runs, 2);
});

test("starting fresh again moves the point to now: runs since the first one are hidden too, open issues archived", async () => {
  const before = (await get("")).project.countedFrom;
  await new Promise((r) => setTimeout(r, 20));
  const r = await api.call("POST", `${base()}/fresh-start`, { token: o.token, body: { note: "Test login fixed: count from here" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.archivedIssues, r.body.earlierRuns], [2, 4]);
  assert.ok(new Date(r.body.countedFrom) > new Date(before));
  const p = (await get("")).project;
  assert.deepEqual([p.countedFromNote, p.recentRuns.length, p.openIssues], ["Test login fixed: count from here", 0, 0]);
  assert.equal((await get("/runs")).earlierRuns, 4);
  assert.equal((await get("/issues?status=archived")).issues.length, 3);
  assert.equal((await get("/readiness")).readiness.items.find((i: any) => i.id === "cors").status === "verified", false, "evidence from before the new point no longer counts");
});

test("undoing it counts every run again and opens the archived issues", async () => {
  const r = await api.call("DELETE", `${base()}/fresh-start`, { token: o.token });
  assert.equal(r.status, 200);
  assert.equal(r.body.reopenedIssues, 3);
  const p = (await get("")).project;
  assert.deepEqual([p.countedFrom, p.countedFromNote, p.recentRuns.length], [null, null, 4]);
  assert.equal((await get("/runs")).earlierRuns, 0);
  assert.equal((await get("/issues?status=archived")).issues.length, 0);
  assert.equal((await api.call("DELETE", `${base()}/fresh-start`, { token: o.token })).status, 404);
});
