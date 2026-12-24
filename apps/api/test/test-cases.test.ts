/**
 * Test cases on the platform: added as drafts, approved by a person, blocking only after passing
 * several runs in a row, a new draft when changed; what runs receive; and that a case's issue is
 * closed only by that case passing.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ApprovedCasesSchema } from "@qa/shared";
import { addMember, sampleRun, signup, startApi, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId = "", key = "";
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;
const call = (method: string, path: string, body?: unknown, token = o.token) => api.call(method, `${base()}${path}`, { token, body });
const spec = (title: string, extra: object = {}) => ({ kind: "api", title, expected: "The total is 15", steps: [{ request: { path: "/api/v1/total" }, expect: { status: 200 } }], ...extra });
const add = async (...cases: object[]) => {
  const r = await call("POST", "/test-cases", { version: 1, cases });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.cases as Array<{ id: string; number: number; title: string }>;
};
const setState = (id: string, state: string, revision = 1, token = o.token, note?: string) => call("POST", `/test-cases/${id}/state`, { revision, state, ...(note ? { note } : {}) }, token);
const get = async (id: string) => (await call("GET", `/test-cases/${id}`)).body;

/** A run from CI with results of cases */
async function run(results: Array<{ id: string; number: number; title: string; status: "passed" | "failed" | "skipped"; revision?: number }>, environmentId?: string) {
  const body = { ...sampleRun([]), ...(environmentId ? { environmentId } : {}) } as any;
  const failed = results.filter((r) => r.status === "failed");
  body.results.push({ plugin: "test-cases", status: failed.length ? "failed" : results.every((r) => r.status === "skipped") ? "skipped" : "passed", durationMs: 50,
    cases: results.map((r) => ({ name: r.title, status: r.status, ms: 5, testCase: { id: r.id, revision: r.revision ?? 1 }, ...(r.status === "passed" ? {} : { reason: `because ${r.status}` }) })),
    findings: failed.map((r) => ({ plugin: "test-cases", severity: "high", category: "regression", title: `Test case failed: ${r.title}`, target: `TC-${r.number}`, fingerprint: `case-${r.number}` })) });
  const up = await api.call("POST", "/runner/runs", { token: key, body });
  assert.equal(up.status, 201, JSON.stringify(up.body));
}
const issueOf = async (n: number) => (await Promise.all(["open", "fixed", "archived"].map((s) => call("GET", `/issues?status=${s}`)))).flatMap((r) => r.body.issues).find((i: any) => i.target === `TC-${n}`);

before(async () => {
  api = await startApi();
  o = await signup(api, "cases");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Shop" } })).body.project.id;
  key = (await call("POST", "/api-keys", { name: "ci" })).body.key;
});
after(async () => { await api.close(); });

test("cases are added as numbered drafts, all or none; drafts never reach a run", async () => {
  const added = await add(spec("Total"), { kind: "manual", title: "Receipt prints", expected: "It prints", steps: ["Print a receipt"] });
  assert.deepEqual(added.map((c) => [c.number, c.title]), [[1, "Total"], [2, "Receipt prints"]]);
  const list = (await call("GET", "/test-cases")).body;
  assert.deepEqual(list.cases.map((c: any) => [c.number, c.state, c.kind, c.revision, c.lastStatus]), [[2, "draft", "manual", 1, null], [1, "draft", "api", 1, null]]);
  assert.equal(list.rules.passesToBlock, 3);
  // One bad case, or a title that is taken (in any case), and nothing is added
  assert.equal((await call("POST", "/test-cases", { version: 1, cases: [spec("Fine"), spec("Bad", { steps: [] })] })).status, 400);
  assert.equal((await call("POST", "/test-cases", { version: 1, cases: [spec("Fine"), spec("Secret", { steps: [{ request: { path: "/{{env.QA_HOSTED_0_PASS}}" } }] })] })).status, 400);
  const taken = await call("POST", "/test-cases", { version: 1, cases: [spec("Fine"), spec("TOTAL")] });
  assert.deepEqual([taken.status, /already called "Total"/.test(taken.body.error.message)], [409, true]);
  assert.equal((await call("POST", "/test-cases", { version: 1, cases: [spec("Twice"), spec("twice")] })).status, 409);
  assert.equal((await call("GET", "/test-cases")).body.cases.length, 2);
  assert.deepEqual((await api.call("GET", "/runner/test-cases", { token: key })).body.cases, []);
});

test("approving: the version that was read, by people who may; runs receive it without manual cases", async () => {
  const [manual, total] = (await call("GET", "/test-cases")).body.cases;
  const viewer = await addMember(api, o, "viewer"), dev = await addMember(api, o, "developer");
  assert.equal((await setState(total.id, "advisory", 1, viewer.token)).status, 403);
  assert.equal((await call("GET", "/test-cases", undefined, viewer.token)).status, 200);
  assert.equal((await setState(total.id, "blocking")).status, 409, "a draft can't block straight away");
  assert.equal((await setState(total.id, "advisory", 2)).status, 409, "not the version on file");
  const ok = await setState(total.id, "advisory", 1, dev.token, "Checked with finance");
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.testCase.state, ok.body.testCase.reviewNote, !!ok.body.testCase.reviewedBy], ["advisory", "Checked with finance", true]);
  assert.equal((await setState(manual.id, "advisory")).status, 200);
  assert.match((await setState(manual.id, "blocking")).body.error.message, /manual test case can't block/);
  const cases = ApprovedCasesSchema.parse((await api.call("GET", "/runner/test-cases", { token: key })).body.cases);
  assert.deepEqual(cases.map((c) => [c.number, c.revision, c.gate, c.spec.title]), [[1, 1, "advisory", "Total"]]);
});

test("blocking needs three passes in a row of this version, and an owner or admin", async () => {
  const total = (await call("GET", "/test-cases")).body.cases.find((c: any) => c.number === 1);
  const r = (status: "passed" | "failed" | "skipped", revision = 1) => run([{ ...total, status, revision }]);
  await r("passed"); await r("passed");
  assert.match((await setState(total.id, "blocking")).body.error.message, /after it passed 3 runs in a row; so far 2/);
  await r("failed");
  assert.equal((await get(total.id)).testCase.passedInRow, 0, "a failure starts the count again");
  await r("passed"); await r("skipped"); await r("passed");
  assert.equal((await get(total.id)).testCase.passedInRow, 2, "a skipped case wasn't tested: it neither counts nor resets");
  await r("passed", 7);
  assert.equal((await get(total.id)).testCase.passedInRow, 2, "another version's result doesn't count");
  await r("passed");
  const dev = await addMember(api, o, "developer");
  assert.equal((await setState(total.id, "blocking", 1, dev.token)).status, 403);
  assert.equal((await setState(total.id, "blocking")).body.testCase.state, "blocking");
  assert.equal((await setState(total.id, "retired", 1, dev.token)).status, 403, "nor may a developer take it off the gate");
  assert.equal((await api.call("GET", "/runner/test-cases", { token: key })).body.cases[0].gate, "blocking");
  const one = await get(total.id);
  assert.deepEqual([one.results.length, one.results[0].status, one.testCase.lastStatus], [8, "passed", "passed"]);
  assert.ok(one.results.some((x: any) => x.status === "failed" && x.reason === "because failed"));
});

test("a case's issue closes only when that case passes, not when it was skipped or only others ran", async () => {
  const [a, b] = await add(spec("Refund"), spec("Loyalty points"));
  await run([{ ...a, status: "failed" }, { ...b, status: "passed" }]);
  assert.equal((await issueOf(a.number)).status, "open");
  assert.equal((await get(a.id)).issueId, (await issueOf(a.number)).id);
  await run([{ ...a, status: "skipped" }, { ...b, status: "passed" }]);
  assert.equal((await issueOf(a.number)).status, "open");
  await run([{ ...b, status: "passed" }]);
  assert.equal((await issueOf(a.number)).status, "open");
  await run([{ ...a, status: "passed" }, { ...b, status: "passed" }]);
  assert.equal((await issueOf(a.number)).status, "fixed");
});

test("a case that failed in two environments closes once it passed in both", async () => {
  const [a, b] = await add(spec("Voucher"), spec("Coupon"));
  const envs: string[] = [];
  for (const name of ["admin", "business"]) envs.push((await call("POST", "/environments", { name, apiBaseUrl: `https://${name}.cases.test` })).body.environment.id);
  for (const e of envs) await run([{ ...a, status: "failed" }], e);
  await run([{ ...b, status: "passed" }], envs[0]); // the case itself didn't run here
  await run([{ ...a, status: "passed" }], envs[1]);
  assert.equal((await issueOf(a.number)).status, "open");
  await run([{ ...a, status: "passed" }], envs[0]);
  assert.equal((await issueOf(a.number)).status, "fixed");
});

test("changing a case makes a new version and a draft, and archives its issue; undoing a fresh start leaves that alone", async () => {
  const [c] = await add(spec("Stock"));
  await setState(c.id, "advisory");
  await run([{ ...c, status: "failed" }]);
  const same = await call("PUT", `/test-cases/${c.id}`, { revision: 1, spec: spec("Stock") });
  assert.deepEqual([same.body.testCase.revision, same.body.testCase.state], [1, "advisory"], "nothing changed: nothing to approve again");
  assert.equal((await call("PUT", `/test-cases/${c.id}`, { revision: 1, spec: spec("refund") })).status, 409);
  const changed = await call("PUT", `/test-cases/${c.id}`, { revision: 1, spec: spec("Stock", { expected: "It is 20" }) });
  assert.deepEqual([changed.body.testCase.revision, changed.body.testCase.state, changed.body.testCase.lastStatus, changed.body.testCase.reviewedBy], [2, "draft", null, null]);
  assert.equal((await call("PUT", `/test-cases/${c.id}`, { revision: 1, spec: spec("Stock", { expected: "Lost update" }) })).status, 409);
  assert.equal((await setState(c.id, "advisory", 1)).status, 409, "approving the old version is refused");
  assert.equal((await issueOf(c.number)).status, "archived");
  assert.ok(!(await api.call("GET", "/runner/test-cases", { token: key })).body.cases.some((x: any) => x.id === c.id));
  await call("POST", "/fresh-start", { note: "Cases" });
  assert.equal((await call("DELETE", "/fresh-start")).status, 200);
  assert.equal((await issueOf(c.number)).status, "archived");
});

test("a retired case frees its title and never runs; it can come back only while the title is free", async () => {
  const [c] = await add(spec("Coupons"));
  await setState(c.id, "advisory");
  assert.equal((await setState(c.id, "retired", 1, o.token, "Feature removed")).body.testCase.state, "retired");
  assert.ok(!(await api.call("GET", "/runner/test-cases", { token: key })).body.cases.some((x: any) => x.id === c.id));
  const [again] = await add(spec("Coupons"));
  assert.ok(again.number > c.number);
  assert.equal((await setState(c.id, "draft")).status, 409);
});

test("another org and another project's key can't reach a case; a forged result doesn't attach to it", async () => {
  const stranger = await signup(api, "cases-stranger");
  const total = (await call("GET", "/test-cases")).body.cases.find((c: any) => c.number === 1);
  assert.equal((await call("GET", `/test-cases/${total.id}`, undefined, stranger.token)).status, 404);
  const p2 = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Other" } })).body.project.id;
  const key2 = (await api.call("POST", `/orgs/${o.orgId}/projects/${p2}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
  assert.deepEqual((await api.call("GET", "/runner/test-cases", { token: key2 })).body.cases, []);
  assert.equal((await api.call("GET", `/orgs/${o.orgId}/projects/${p2}/test-cases/${total.id}`, { token: o.token })).status, 404);
  assert.equal((await api.call("PUT", `/orgs/${o.orgId}/projects/${p2}/test-cases/${total.id}`, { token: o.token, body: { revision: 1, spec: spec("X") } })).status, 404);
  const before = (await get(total.id)).results.length;
  const body = sampleRun([]) as any;
  body.results.push({ plugin: "test-cases", status: "passed", durationMs: 1, findings: [], cases: [{ name: "Total", status: "passed", testCase: { id: total.id, revision: 1 } }] });
  assert.equal((await api.call("POST", "/runner/runs", { token: key2, body })).status, 201);
  assert.equal((await get(total.id)).results.length, before);
});
