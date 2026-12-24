/**
 * The uptime monitor against a local site: checks and their outcomes, incidents after two failed
 * checks, notifications, availability over observed time only, readiness item 36, roles and the
 * rules that keep the monitor on verified sites.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { addMember, signup, startApi, type TestApi } from "./helpers.js";
import { withContext } from "../src/db/index.js";
import { probe, uptimeTick, type Probe } from "../src/lib/uptime.js";
import { uptimeReadiness } from "../src/modules/uptime/compute.js";

let api: TestApi, site: http.Server, siteUrl = "";
let mode: "up" | "down" | "slow" = "up";
const config = { ALLOW_LOCAL_TARGETS: true, APP_URL: "https://veriq.example.test", UPTIME_RETENTION_DAYS: 90 };

before(async () => {
  site = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      if (mode === "down") { res.writeHead(503); return res.end("down"); }
      if (mode === "slow") await new Promise((r) => setTimeout(r, 300));
      res.writeHead(200, { "content-type": "application/json" }); return res.end('{"ok":true}');
    }
    if (req.url === "/moved") { res.writeHead(301, { location: "https://elsewhere.example/" }); return res.end(); }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  api = await startApi({ ALLOW_LOCAL_TARGETS: "true", ALLOW_PRIVATE_WEBHOOKS: "true", APP_URL: config.APP_URL });
});
after(async () => { await api.close(); site.close(); });

async function project(label: string) {
  const u = await signup(api, label);
  const projectId = (await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Shop API", stack: "node-express" } })).body.project.id as string;
  const envId = (await api.call("POST", `/orgs/${u.orgId}/projects/${projectId}/environments`, { token: u.token, body: { name: "Production", apiBaseUrl: siteUrl } })).body.environment.id as string;
  const p = (s: string) => `/orgs/${u.orgId}/projects/${projectId}${s}`;
  return { ...u, projectId, envId, p };
}
const verify = (envId: string) => api.db.raw("update environments set verified_at = now() where id = $1", [envId]);
const due = () => api.db.raw("update uptime_monitors set next_check_at = now() - interval '1 second'");

test("a check: 2xx is up, over the limit is slow, 5xx or no answer is down, 4xx is a wrong path; redirects aren't followed", async () => {
  const o = { slowMs: 200, timeoutMs: 2000, allowPrivate: true };
  mode = "up";
  assert.equal((await probe(`${siteUrl}/health`, o)).outcome, "up");
  mode = "slow";
  const slow = await probe(`${siteUrl}/health`, o);
  assert.equal(slow.outcome, "slow"); assert.match(slow.reason!, /over 200 ms/);
  mode = "down";
  assert.deepEqual({ ...(await probe(`${siteUrl}/health`, o)), ms: 0 }, { outcome: "down", status: 503, ms: 0, reason: "HTTP 503" });
  mode = "up";
  const missing = await probe(`${siteUrl}/nope`, o);
  assert.equal(missing.outcome, "error"); assert.match(missing.reason!, /Answers 404: use a path that returns 200/);
  assert.equal((await probe(`${siteUrl}/moved`, o)).status, 301, "a redirect is an answer; it isn't followed");
  assert.equal((await probe("http://127.0.0.1:1/health", o)).reason, "Connection refused");
  // Without ALLOW_LOCAL_TARGETS, private and local addresses are refused before connecting
  const priv = await probe(`${siteUrl}/health`, { ...o, allowPrivate: false });
  assert.deepEqual([priv.outcome, priv.reason, priv.status], ["error", "127.0.0.1 points to a private or local address", null]);
  assert.equal((await probe("http://veriq-no-such-host.invalid/", o)).outcome, "down");
  // By name, as every real site is: an address in the URL skips the lookup
  const named = siteUrl.replace("127.0.0.1", "localhost");
  assert.notEqual(named, siteUrl);
  assert.equal((await probe(`${named}/nope`, o)).status, 404);
  assert.match((await probe(`${named}/nope`, { ...o, allowPrivate: false })).reason!, /private or local/);
  net.setDefaultAutoSelectFamily(false);
  try { assert.equal((await probe(`${named}/nope`, o)).status, 404, "with address-family selection off"); } finally { net.setDefaultAutoSelectFamily(true); }
});

test("turning a monitor on needs a verified, reachable environment and the right role", async () => {
  const u = await project("up-rules");
  const off = await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health" } });
  assert.equal(off.status, 400); assert.match(off.body.error.message, /Verify Production's domain first/);
  await verify(u.envId);
  for (const bad of [{ path: "health" }, { intervalSeconds: 30 }, { targetPercent: 101 }, { path: "/x\ny" }, { extra: 1 }]) {
    assert.equal((await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: bad })).status, 400, JSON.stringify(bad));
  }
  const viewer = await addMember(api, u, "viewer");
  assert.equal((await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: viewer.token, body: { path: "/health" } })).status, 403);
  const dev = await addMember(api, u, "developer");
  const on = await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: dev.token, body: { path: "/health", targetPercent: 99.5 } });
  assert.equal(on.status, 201, JSON.stringify(on.body));
  assert.deepEqual([on.body.environment.url, on.body.environment.monitor.targetPercent, on.body.environment.monitor.intervalSeconds], [`${siteUrl}/health`, 99.5, 60]);
  assert.equal((await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: dev.token, body: { path: "/health", targetPercent: 99.9 } })).status, 200);
  assert.equal((await api.call("GET", u.p("/uptime"), { token: viewer.token })).body.environments[0].monitor.targetPercent, 99.9, "viewers can see uptime");
  // Another org can't reach it
  const other = await project("up-other");
  assert.equal((await api.call("PUT", `/orgs/${other.orgId}/projects/${other.projectId}/uptime/${u.envId}`, { token: other.token, body: {} })).status, 404);
  const audit = (await api.call("GET", `/orgs/${u.orgId}/audit`, { token: u.token })).body;
  assert.ok(JSON.stringify(audit).includes("uptime.created") && JSON.stringify(audit).includes("uptime.updated"));
});

test("the monitor: checks are recorded, two failures open an incident and notify, an answer closes it", async () => {
  const u = await project("up-incident");
  await verify(u.envId);
  const ch = await api.call("POST", `/orgs/${u.orgId}/notifications`, { token: u.token, body: { name: "Ops", kind: "webhook", url: "https://hooks.example.test/veriq", events: ["uptime.down", "uptime.up"] } });
  assert.equal(ch.status, 201, JSON.stringify(ch.body));
  assert.equal((await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health" } })).status, 201);
  const deliveries = async () => (await api.db.raw<{ event: string; payload: any }>("select event, payload from notification_deliveries order by created_at")).filter((d) => d.payload.project.id === u.projectId);

  mode = "up";
  let t = await uptimeTick(api.db, config);
  assert.ok(t.checked >= 1);
  mode = "down";
  await due(); await uptimeTick(api.db, config);
  let s = (await api.call("GET", u.p("/uptime"), { token: u.token })).body.environments[0].monitor;
  assert.equal(s.lastOutcome, "down");
  assert.equal(s.openIncident, null, "one failed check is not an outage");
  assert.equal((await deliveries()).length, 0);
  await due(); t = await uptimeTick(api.db, config);
  assert.ok(t.down >= 1);
  s = (await api.call("GET", u.p("/uptime"), { token: u.token })).body.environments[0].monitor;
  assert.equal(s.openIncident.cause, "HTTP 503");
  const [down] = await deliveries();
  assert.equal(down.event, "uptime.down");
  assert.deepEqual([down.payload.uptime.url, down.payload.uptime.cause, down.payload.environment], [`${siteUrl}/health`, "HTTP 503", "Production"]);
  assert.equal(down.payload.uptime.link, `${config.APP_URL}/o/${u.orgId}/projects/${u.projectId}/uptime`);
  assert.equal(down.payload.uptime.startedAt, s.incidents[0].startedAt, "the incident starts at the first failed check");
  await due(); await uptimeTick(api.db, config);
  assert.equal((await deliveries()).length, 1, "still down: no second message");

  mode = "up";
  await due(); await uptimeTick(api.db, config);
  s = (await api.call("GET", u.p("/uptime"), { token: u.token })).body.environments[0].monitor;
  assert.equal(s.openIncident, null);
  assert.ok(s.incidents[0].endedAt);
  const up = (await deliveries())[1];
  assert.equal(up.event, "uptime.up");
  assert.ok(up.payload.uptime.minutes >= 1);
  assert.deepEqual([s.windows.day.up, s.windows.day.down, s.windows.day.availability], [2, 3, 40]);
  assert.equal(s.recent.length, 5);
  assert.equal(s.latency.p50 !== null, true);
});

test("check now, a wrong path counts as neither up nor down, and a monitor that is turned off isn't checked", async () => {
  const u = await project("up-now");
  await verify(u.envId);
  await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/wrong" } });
  mode = "up";
  const now = await api.call("POST", u.p(`/uptime/${u.envId}/check`), { token: u.token });
  assert.equal(now.status, 200, JSON.stringify(now.body));
  assert.equal(now.body.check.outcome, "error");
  assert.equal(now.body.environment.monitor.windows.day.availability, null, "no up or down check yet");
  assert.equal((await api.call("POST", u.p(`/uptime/${u.envId}/check`), { token: u.token })).status, 429, "at most every 10 seconds");

  await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health", enabled: false } });
  const before = Number((await api.db.raw<{ n: string }>("select count(*) as n from uptime_samples where environment_id = $1", [u.envId]))[0].n);
  await due(); await uptimeTick(api.db, config);
  assert.equal(Number((await api.db.raw<{ n: string }>("select count(*) as n from uptime_samples where environment_id = $1", [u.envId]))[0].n), before);

  // Verification lost: the monitor pauses and says why
  await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health", enabled: true } });
  await api.db.raw("update environments set verified_at = null where id = $1", [u.envId]);
  await due(); await uptimeTick(api.db, config);
  const s = (await api.call("GET", u.p("/uptime"), { token: u.token })).body.environments[0].monitor;
  assert.match(s.lastReason, /Paused: verify the environment's domain/);

  assert.equal((await api.call("DELETE", u.p(`/uptime/${u.envId}`), { token: u.token })).status, 204);
  assert.equal((await api.call("GET", u.p("/uptime"), { token: u.token })).body.environments[0].monitor, null);
  assert.equal(Number((await api.db.raw<{ n: string }>("select count(*) as n from uptime_samples where environment_id = $1", [u.envId]))[0].n), 0);
});

test("readiness 36: verified after 7 days of covered checks above target; below target or down is an issue; little data is not tested", async () => {
  const u = await project("up-ready");
  await verify(u.envId);
  await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health", intervalSeconds: 3600, targetPercent: 99 } });
  const item = async () => (await api.call("GET", u.p("/readiness"), { token: u.token })).body.readiness.items.find((i: any) => i.id === "uptime");
  let it = await item();
  assert.equal(it.status, "not_tested");
  assert.match(it.reason, /Needs 7 days of checks/);

  // One perfect day is not a week: still not tested
  await withContext(api.db, { orgId: u.orgId }, (q) => q(
    "insert into uptime_samples (org_id, environment_id, at, outcome) select app_org(), $1, now() - make_interval(hours => h), 'up' from generate_series(1, 23) h", [u.envId]));
  await api.db.raw("update uptime_monitors set created_at = now() - interval '1 day', last_checked_at = now() where environment_id = $1", [u.envId]);
  it = await item();
  assert.equal(it.status, "not_tested", "100% over one day is not evidence of a week");
  assert.match(it.reason, /Needs 7 days of checks with at least 80% coverage/);
  await api.db.raw("delete from uptime_samples where environment_id = $1", [u.envId]);

  // Eight days of hourly checks, all up
  const fill = (downEvery: number) => withContext(api.db, { orgId: u.orgId }, (q) => q(
    `insert into uptime_samples (org_id, environment_id, at, outcome, status, ms)
     select app_org(), $1, now() - make_interval(hours => h), case when $2 > 0 and h % $2 = 0 then 'down' else 'up' end, 200, 80 from generate_series(1, 192) h`, [u.envId, downEvery]));
  await fill(0);
  await api.db.raw("update uptime_monitors set created_at = now() - interval '8 days', last_checked_at = now() where environment_id = $1", [u.envId]);
  it = await item();
  assert.equal(it.status, "verified", JSON.stringify(it));
  assert.deepEqual([it.evidence.runId, it.evidence.checks[0].check], [null, "platform:uptime"]);
  assert.equal(it.evidence.checks[0].tests, 167, "the 7-day window: checks after its start");

  // One check in ten down: 90% < 99%
  await api.db.raw("delete from uptime_samples where environment_id = $1", [u.envId]);
  await fill(10);
  it = await item();
  assert.equal(it.status, "issue");
  assert.match(it.problems[0].title, /^Production: 9\d\.\d+% available over 7 days \(target 99%\)$/);

  // "Done" can't be claimed for it: the monitor measures it
  const mark = await api.call("PUT", u.p("/readiness/uptime"), { token: u.token, body: { state: "done", note: "We have Pingdom" } });
  assert.equal(mark.status, 400); assert.match(mark.body.error.message, /uptime monitor: turn it on in the Uptime tab/);

  assert.equal(uptimeReadiness([]).status, "not_tested");
});

test("client reports: availability over the period, how much was checked and the incidents, without the URL", async () => {
  const u = await project("up-report");
  await verify(u.envId);
  await api.call("PUT", u.p(`/uptime/${u.envId}`), { token: u.token, body: { path: "/health", intervalSeconds: 3600, targetPercent: 99 } });
  await api.db.raw("update uptime_monitors set created_at = now() - interval '3 days' where environment_id = $1", [u.envId]);
  await withContext(api.db, { orgId: u.orgId }, async (q) => {
    await q(`insert into uptime_samples (org_id, environment_id, at, outcome) select app_org(), $1, now() - make_interval(hours => h), case when h in (5, 6) then 'down' else 'up' end from generate_series(1, 48) h`, [u.envId]);
    await q("insert into uptime_incidents (org_id, environment_id, started_at, ended_at, cause) values (app_org(), $1, now() - interval '6 hours', now() - interval '4 hours', 'HTTP 503')", [u.envId]);
  });
  const day = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
  const rep = await api.call("GET", `/orgs/${u.orgId}/reports?scope=project&id=${u.projectId}&from=${day(3)}&to=${day(0)}`, { token: u.token });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  const [row] = rep.body.report.uptime;
  assert.deepEqual({ ...row, coverage: row.coverage > 0 }, { project: "Shop API", environment: "Production", targetPercent: 99, availability: 95.833, checks: 48, coverage: true, incidents: 1, downMinutes: 120 });
  assert.ok(!JSON.stringify(rep.body.report).includes(siteUrl), "no URL in a client report");
});
