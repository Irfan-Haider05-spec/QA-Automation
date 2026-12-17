/**
 * The team's review of findings: verdicts on issues (a real problem, a false positive, not
 * applicable), the decisions runs apply before their gate, and each check's accuracy and gate.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ACCURACY_RULES } from "@qa/shared";
import { startApi, signup, addMember, sampleRun, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId: string, key: string;
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;

before(async () => {
  api = await startApi();
  o = await signup(api, "review-owner");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop API" } })).body.project.id;
  key = (await api.call("POST", `${base()}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
});
after(() => api.close());

async function upload(findings: Parameters<typeof sampleRun>[0], token = key) {
  const r = await api.call("POST", "/runner/runs", { token, body: sampleRun(findings) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
const issues = async (qs = "status=all") => (await api.call("GET", `${base()}/issues?${qs}`, { token: o.token })).body;
const idOf = async (fp: string) => (await issues()).issues.find((i: { fingerprint: string }) => i.fingerprint === fp).id as string;
const patch = (fp: string, body: object, token = o.token) => idOf(fp).then((id) => api.call("PATCH", `${base()}/issues/${id}`, { token, body }));
const decisions = async (token = key) => {
  const r = await api.call("GET", "/runner/decisions", { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const checks = async () => {
  const r = await api.call("GET", `${base()}/checks`, { token: o.token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

test("a false positive needs a reason, is ignored with it, and says who judged it", async () => {
  await upload([{ fp: "review-fp-1" }, { fp: "review-fp-2" }, { fp: "review-real-1" }, { fp: "review-na-1", plugin: "route-auth" }]);
  const before = await issues("status=open&review=unreviewed");
  assert.equal(before.unreviewed, 4);
  assert.equal(before.issues.length, 4);

  const noReason = await patch("review-fp-1", { verdict: "false_positive" });
  assert.equal(noReason.status, 400);
  assert.match(noReason.body.error.message, /Say why/);
  assert.equal((await patch("review-fp-1", { verdict: "false_positive", reason: "x", status: "known" })).status, 400, "a reason under 3 characters and a contradictory status are refused");
  assert.equal((await patch("review-fp-1", { verdict: "false_positive", reason: "The route is public by design", status: "open" })).status, 400);

  const fp = await patch("review-fp-1", { verdict: "false_positive", reason: "The route is public by design" });
  assert.equal(fp.status, 200, JSON.stringify(fp.body));
  assert.equal(fp.body.issue.verdict, "false_positive");
  assert.equal(fp.body.issue.verdictReason, "The route is public by design");
  assert.equal(fp.body.issue.status, "ignored");
  assert.equal(fp.body.issue.statusReason, "The route is public by design");
  assert.match(fp.body.issue.verdictByName, /review-owner/);
  assert.ok(fp.body.issue.verdictAt);

  const na = await patch("review-na-1", { verdict: "not_applicable", reason: "This service has no admin routes" });
  assert.equal(na.body.issue.status, "ignored");
  const real = await patch("review-real-1", { verdict: "confirmed" });
  assert.equal(real.status, 200);
  assert.equal(real.body.issue.verdict, "confirmed");
  assert.equal(real.body.issue.status, "open", "a real problem stays open");
  assert.equal(real.body.issue.verdictReason, null);

  const after = await issues("status=all&review=unreviewed");
  assert.equal(after.unreviewed, 1);
  assert.deepEqual(after.issues.map((i: { fingerprint: string }) => i.fingerprint), ["review-fp-2"]);
  assert.equal((await issues("status=all&review=reviewed")).issues.length, 3);

  const audit = await api.db.raw("select action, data from audit_events where action = 'issue.reviewed' order by created_at");
  assert.equal(audit.length, 3);
});

test("a real problem that was ignored opens again; a verdict can be removed on its own", async () => {
  assert.equal((await patch("review-fp-2", { status: "ignored", reason: "Noise from the old check" })).status, 200);
  assert.equal((await patch("review-fp-2", { verdict: "confirmed", status: "ignored", reason: "nope" })).status, 400);
  const reopened = await patch("review-fp-2", { verdict: "confirmed" });
  assert.equal(reopened.body.issue.status, "open");
  assert.equal(reopened.body.issue.statusReason, "Reviewed: a real problem");
  assert.equal((await patch("review-fp-2", { verdict: null, status: "open" })).status, 400);
  const cleared = await patch("review-fp-2", { verdict: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.issue.verdict, null);
  assert.equal(cleared.body.issue.verdictByName, null);
  assert.equal(cleared.body.issue.status, "open", "removing the verdict leaves the status as it is");
});

test("viewers can't judge issues; developers can", async () => {
  const viewer = await addMember(api, o, "viewer");
  assert.equal((await patch("review-fp-2", { verdict: "confirmed" }, viewer.token)).status, 403);
  const dev = await addMember(api, o, "developer");
  assert.equal((await patch("review-fp-2", { verdict: "confirmed" }, dev.token)).status, 200);
});

test("runs get the issues the team accepted or ignored, not open, fixed or expired ones", async () => {
  await upload([{ fp: "review-known-1" }, { fp: "review-known-old" }, { fp: "review-open-1" }]);
  await patch("review-known-1", { status: "known", reason: "Fix planned for March", until: "2999-01-01" });
  await patch("review-known-old", { status: "known", reason: "Was accepted last year", until: "2001-01-01" });
  const d = await decisions();
  const byFp = Object.fromEntries(d.issues.map((i: { fingerprint: string }) => [i.fingerprint, i]));
  assert.deepEqual(byFp["review-fp-1"], { fingerprint: "review-fp-1", status: "ignored", reason: "The route is public by design", until: null, verdict: "false_positive" });
  assert.equal(byFp["review-na-1"].verdict, "not_applicable");
  assert.deepEqual(byFp["review-known-1"], { fingerprint: "review-known-1", status: "known", reason: "Fix planned for March", until: "2999-01-01", verdict: null });
  for (const fp of ["review-known-old", "review-open-1", "review-real-1", "review-fp-2"]) assert.equal(byFp[fp], undefined, `${fp} is not a decision`);
  assert.deepEqual(d.checks, {});

  // Only with the project's key; another project's key sees its own project
  assert.equal((await api.call("GET", "/runner/decisions")).status, 401);
  assert.equal((await api.call("GET", "/runner/decisions", { token: o.token })).status, 401, "a user login is not a runner key");
  const other = await signup(api, "review-other");
  const otherProject = (await api.call("POST", `/orgs/${other.orgId}/projects`, { token: other.token, body: { name: "Other" } })).body.project.id;
  const otherKey = (await api.call("POST", `/orgs/${other.orgId}/projects/${otherProject}/api-keys`, { token: other.token, body: { name: "ci" } })).body.key;
  assert.deepEqual(await decisions(otherKey), { issues: [], checks: {} });
});

test("checks: beta ones are advisory, the project can choose, and runs get the choice", async () => {
  await upload([{ fp: "review-rl-1", plugin: "row-locking" }]);
  let c = await checks();
  assert.deepEqual(c.rules, ACCURACY_RULES);
  const by = (list: any[], p: string) => list.find((x) => x.plugin === p);
  const rl = by(c.checks, "row-locking");
  assert.equal(rl.tier, "beta");
  assert.match(rl.betaReason, /not yet measured/);
  assert.equal(rl.gate, "advisory");
  assert.equal(rl.setting, null);
  const auth = by(c.checks, "api-auth");
  assert.equal(auth.tier, "stable");
  assert.equal(auth.gate, "blocking");
  assert.ok(by(c.checks, "route-auth"), "a check that ran is listed");

  const dev = await addMember(api, o, "developer");
  assert.equal((await api.call("PUT", `${base()}/checks/row-locking`, { token: dev.token, body: { gate: "blocking" } })).status, 403);
  assert.equal((await api.call("PUT", `${base()}/checks/row%20locking`, { token: o.token, body: { gate: "blocking" } })).status, 400);
  assert.equal((await api.call("PUT", `${base()}/checks/row-locking`, { token: o.token, body: { gate: "sometimes" } })).status, 400);
  const set = await api.call("PUT", `${base()}/checks/row-locking`, { token: o.token, body: { gate: "blocking" } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.check.setting, "blocking");
  assert.equal(set.body.check.gate, "blocking");
  const admin = await addMember(api, o, "admin");
  assert.equal((await api.call("PUT", `${base()}/checks/api-fuzz`, { token: admin.token, body: { gate: "advisory" } })).status, 200);
  assert.deepEqual((await decisions()).checks, { "row-locking": "blocking", "api-fuzz": "advisory" });

  const reset = await api.call("PUT", `${base()}/checks/row-locking`, { token: o.token, body: { gate: null } });
  assert.equal(reset.body.check.setting, null);
  assert.equal(reset.body.check.gate, "advisory", "without a setting the tier decides again");
  assert.deepEqual((await decisions()).checks, { "api-fuzz": "advisory" });
  c = await checks();
  assert.equal(by(c.checks, "api-fuzz").setting, "advisory");
});

test("accuracy: noise from reviews, and a suggestion once enough are reviewed", async () => {
  // api-auth (blocking): enough reviews, mostly noise → suggest advisory
  const authFps = Array.from({ length: ACCURACY_RULES.demoteMinReviewed }, (_, i) => `review-auth-noise-${i}`);
  // row-locking (beta, advisory): enough confirmed → suggest blocking
  const rlFps = Array.from({ length: ACCURACY_RULES.promoteMinReviewed }, (_, i) => `review-rl-real-${i}`);
  await upload([...authFps.map((fp) => ({ fp })), ...rlFps.map((fp) => ({ fp, plugin: "row-locking" }))]);
  for (const fp of authFps) assert.equal((await patch(fp, { verdict: "false_positive", reason: "Public health route" })).status, 200);
  for (const fp of rlFps) assert.equal((await patch(fp, { verdict: "confirmed" })).status, 200);

  const c = (await checks()).checks;
  const auth = c.find((x: any) => x.plugin === "api-auth");
  // api-auth: fp-1, fp-2 (confirmed), real-1 (confirmed), the 5 noise, plus known/open ones
  assert.equal(auth.falsePositive, 1 + authFps.length);
  assert.equal(auth.confirmed, 2);
  assert.equal(auth.noise, (1 + authFps.length) / (3 + authFps.length));
  assert.equal(auth.suggestion, "advise");
  const rl = c.find((x: any) => x.plugin === "row-locking");
  assert.equal(rl.confirmed, rlFps.length);
  assert.equal(rl.noise, 0);
  // review-rl-1 wasn't in this full run, so it is fixed now: nothing left to review
  assert.equal(rl.unreviewed, 0);
  assert.equal(rl.suggestion, "block");
  const ra = c.find((x: any) => x.plugin === "route-auth");
  assert.equal(ra.notApplicable, 1);
  assert.equal(ra.suggestion, null, "one review is not enough to suggest anything");
});

test("another organization can't read or change this project's checks (404, so ids can't be probed)", async () => {
  const other = await signup(api, "review-intruder");
  assert.equal((await api.call("GET", `/orgs/${o.orgId}/projects/${projectId}/checks`, { token: other.token })).status, 404);
  assert.equal((await api.call("PUT", `/orgs/${o.orgId}/projects/${projectId}/checks/api-auth`, { token: other.token, body: { gate: "advisory" } })).status, 404);
  assert.equal((await api.call("GET", `/orgs/${other.orgId}/projects/${projectId}/checks`, { token: other.token })).status, 404);
});
