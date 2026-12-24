/**
 * A clean run closes only the issues of the place it tested: an environment for live checks, a
 * repository for source checks. (Rewaldo: admin's page bug was "fixed" by a clean run of business.)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sampleRun, signup, startApi, type TestApi } from "./helpers.js";

let api: TestApi, o: Awaited<ReturnType<typeof signup>>, projectId = "", key = "", admin = "", business = "";
const call = (method: string, path: string, body?: unknown) => api.call(method, `/orgs/${o.orgId}/projects${path}`, { token: o.token, body });
const env = async (name: string) => (await call("POST", `/${projectId}/environments`, { name, apiBaseUrl: `https://${name}.shop.test` })).body.environment.id as string;

interface Run { env?: string; repo?: string; plugin?: string; found?: string[]; total?: number; selected?: number; status?: string; envError?: string }
async function run(r: Run) {
  const plugin = r.plugin ?? "web-crawl", base = sampleRun((r.found ?? []).map((fp) => ({ fp, plugin })), { total: r.total ?? 0, selected: r.selected });
  const results = base.results.filter((x) => x.plugin === plugin).concat(r.found?.length ? [] : [{ plugin, status: r.status ?? "passed", durationMs: 1, findings: [] }]);
  const body = { ...base, results, gate: { ...base.gate, ...(r.envError ? { envError: r.envError } : {}) }, ...(r.env ? { environmentId: r.env } : {}), ...(r.repo ? { git: { repo: r.repo, sha: "abc1234", ref: "main" } } : {}) };
  const res = await api.call("POST", "/runner/runs", { token: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body as { fixedIssues: number; reopenedIssues: number };
}
const status = async (fp: string) => ((await api.db.raw("select status from issues where project_id = $1 and fingerprint = $2", [projectId, fp])) as any[])[0]?.status;

before(async () => { api = await startApi(); o = await signup(api, "issue-scope"); });
after(() => api.close());
test.beforeEach(async () => {
  projectId = (await call("POST", "", { name: "Shop" })).body.project.id;
  key = (await call("POST", `/${projectId}/api-keys`, { name: "ci" })).body.key;
  admin = await env("admin"); business = await env("business");
});

test("a clean run of one dashboard leaves the other's bug open; its own clean run closes it", async () => {
  await run({ env: admin, found: ["admin-bug"] });
  assert.equal((await run({ env: business })).fixedIssues, 0);
  assert.equal(await status("admin-bug"), "open");
  assert.equal((await run({ env: admin, found: ["admin-bug"] })).reopenedIssues, 0, "no false regression");
  assert.equal((await run({ env: admin })).fixedIssues, 1);
  assert.equal((await run({ env: admin, found: ["admin-bug"] })).reopenedIssues, 1, "a real one is still told");
});

test("a bug on both closes once both are clean, in either order", async () => {
  for (const [first, last] of [[admin, business], [business, admin]]) {
    await run({ env: admin, found: ["both-bug"] }); await run({ env: business, found: ["both-bug"] });
    assert.equal((await run({ env: first })).fixedIssues, 0);
    assert.equal((await run({ env: last })).fixedIssues, 1);
  }
});

test("only a full run that reached the other place clears it", async () => {
  await run({ env: admin, found: ["both-bug"] }); await run({ env: business, found: ["both-bug"] });
  await run({ env: admin, total: 10, selected: 2 });
  await run({ env: admin, envError: "unreachable" });
  await run({ env: admin, status: "skipped" });
  await run({ env: admin, plugin: "web-a11y" });
  assert.equal((await run({ env: business })).fixedIssues, 0, "admin was never tested clean");
  assert.equal((await run({ env: admin })).fixedIssues, 1);
});

test("source checks: another repository's clean run closes nothing; the environment doesn't matter", async () => {
  await run({ repo: "acme/api", plugin: "secrets", found: ["leaked-key"] });
  assert.equal((await run({ repo: "acme/web", plugin: "secrets" })).fixedIssues, 0);
  assert.equal(await status("leaked-key"), "open");
  assert.equal((await run({ repo: "Acme/API", env: admin, plugin: "secrets" })).fixedIssues, 1, "the same repository, from a run with an environment");
});

test("a place that is gone or was never named holds nothing open", async () => {
  await run({ found: ["nowhere"] });
  assert.equal((await run({ env: admin })).fixedIssues, 1);
  await run({ env: admin, found: ["old-bug"] });
  await call("DELETE", `/${projectId}/environments/${admin}`);
  await api.db.raw("delete from environments where id = $1", [admin]);
  assert.equal((await run({ env: business })).fixedIssues, 1);
  await run({ env: business, found: ["here-bug"] });
  assert.equal((await run({})).fixedIssues, 0, "a run that says no environment can't speak for one");
});
