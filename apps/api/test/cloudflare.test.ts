/**
 * A project's Cloudflare token: checked with Cloudflare before it is saved, encrypted, never
 * shown again, and handed only to the project's own CI key so each run can let its runner
 * through Cloudflare's bot protection.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { startApi, signup, addMember, type TestApi } from "./helpers.js";

const TOKEN = "cf_project_token_0123456789abcdefghijklmn";
const READONLY = "cf_readonly_token_0123456789abcdefghijkl";
let api: TestApi;
let cf: http.Server;
const cfCalls: string[] = [];
let o: Awaited<ReturnType<typeof signup>>;
let projectId: string;
const base = () => `/orgs/${o.orgId}/projects/${projectId}/cloudflare`;

before(async () => {
  // Cloudflare: TOKEN sees rewaldo.com and can write rules; READONLY can only read
  cf = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      cfCalls.push(`${req.method} ${req.url}`);
      const send = (status: number, j: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${TOKEN}` && auth !== `Bearer ${READONLY}`) return send(403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }] });
      if (req.url!.startsWith("/client/v4/zones?")) return send(200, { success: true, result: [{ id: "z".repeat(32), name: "rewaldo.com" }] });
      if (req.method === "GET") return send(200, { success: true, result: [] });
      if (auth === `Bearer ${READONLY}`) return send(403, { success: false, errors: [{ code: 10000, message: "Authentication error" }] });
      if (req.method === "POST") return send(200, { success: true, result: { id: "r".repeat(32), notes: JSON.parse(body).notes, configuration: JSON.parse(body).configuration } });
      return send(200, { success: true, result: { id: "r".repeat(32) } });
    });
  });
  await new Promise<void>((r) => cf.listen(0, "127.0.0.1", r));
  api = await startApi({ CLOUDFLARE_API_URL: `http://127.0.0.1:${(cf.address() as AddressInfo).port}/client/v4` });
  o = await signup(api, "cloudflare");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Rewaldo web", stack: "web-frontend" } })).body.project.id;
});
after(async () => { await api.close(); cf.close(); });

test("saving a token: checked with Cloudflare (it can create and remove a rule), then only its zones are shown", async () => {
  assert.deepEqual((await api.call("GET", base(), { token: o.token })).body.cloudflare, { configured: false, zones: [], setAt: null });
  const bad = await api.call("PUT", base(), { token: o.token, body: { token: "cf_wrong_token_0123456789abcdefghijklm" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error.message, /This token can't be used: Cloudflare refused GET \/zones: Invalid access token \(9109\)/);
  const ro = await api.call("PUT", base(), { token: o.token, body: { token: READONLY } });
  assert.equal(ro.status, 400);
  assert.match(ro.body.error.message, /can't create IP Access rules on rewaldo\.com \(give it Firewall Services Edit\)/);
  assert.equal((await api.call("PUT", base(), { token: o.token, body: { token: "not a token" } })).status, 400);

  cfCalls.length = 0;
  const ok = await api.call("PUT", base(), { token: o.token, body: { token: TOKEN } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.cloudflare.configured, true);
  assert.deepEqual(ok.body.cloudflare.zones, ["rewaldo.com"]);
  // The check made a rule for a documentation-only address and removed it
  assert.ok(cfCalls.some((c) => c.startsWith("POST ")) && cfCalls.some((c) => c.startsWith("DELETE ")));
  for (const r of [ok, await api.call("GET", base(), { token: o.token })]) assert.equal(JSON.stringify(r.body).includes(TOKEN), false, "never shown again");
  const raw = await api.db.raw(`select cloudflare_token_blob from projects where id = '${projectId}'`);
  assert.ok(raw[0].cloudflare_token_blob && !String(raw[0].cloudflare_token_blob).includes(TOKEN), "stored encrypted");
  const events = await api.db.raw(`select action, data from audit_events where org_id = '${o.orgId}' and action like 'cloudflare.%'`);
  assert.deepEqual(events.map((e: any) => e.action), ["cloudflare.token_set"]);
  assert.equal(JSON.stringify(events).includes(TOKEN), false);
});

test("a CI run gets the token with its project's key only; developers and other projects don't", async () => {
  const key = async (pid: string, scopes?: string[]) => (await api.call("POST", `/orgs/${o.orgId}/projects/${pid}/api-keys`, { token: o.token, body: { name: "ci", ...(scopes ? { scopes } : {}) } })).body.key as string;
  const ci = await key(projectId, ["runs:write", "credentials:read"]);
  const r = await api.call("GET", "/runner/cloudflare", { token: ci });
  assert.equal(r.status, 200);
  assert.equal(r.body.token, TOKEN);
  // A key that can't read secrets can't read this one either
  assert.equal((await api.call("GET", "/runner/cloudflare", { token: await key(projectId, ["runs:write"]) })).status, 403);
  // Another project of the same organization has no token
  const other = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Other" } })).body.project.id;
  assert.deepEqual((await api.call("GET", "/runner/cloudflare", { token: await key(other, ["runs:write", "credentials:read"]) })).body, { token: null });
  assert.equal((await api.call("GET", "/runner/cloudflare", { token: o.token })).status, 401, "a user's session is not a CI key");
  const fetched = await api.db.raw(`select count(*)::int as n from audit_events where org_id = '${o.orgId}' and action = 'cloudflare.token_fetched'`);
  assert.equal(fetched[0].n, 1);
});

test("only owners and admins change it; removing it stops runs from getting it", async () => {
  const dev = await addMember(api, o, "developer");
  assert.equal((await api.call("GET", base(), { token: dev.token })).status, 200, "developers see whether it's set");
  assert.equal((await api.call("PUT", base(), { token: dev.token, body: { token: TOKEN } })).status, 403);
  assert.equal((await api.call("DELETE", base(), { token: dev.token })).status, 403);
  const del = await api.call("DELETE", base(), { token: o.token });
  assert.equal(del.status, 204);
  assert.deepEqual((await api.call("GET", base(), { token: o.token })).body.cloudflare, { configured: false, zones: [], setAt: null });
  const key = (await api.call("POST", `/orgs/${o.orgId}/projects/${projectId}/api-keys`, { token: o.token, body: { name: "ci2", scopes: ["runs:write", "credentials:read"] } })).body.key;
  assert.deepEqual((await api.call("GET", "/runner/cloudflare", { token: key })).body, { token: null });
});
