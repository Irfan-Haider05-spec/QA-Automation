/**
 * CI downloads the VeriQ action from the server (GET /runner/action.tgz) with the project's
 * API key: no repository to name, and nothing for anyone without a key.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { signup, startApi, type TestApi } from "./helpers.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriq-bundle-"));
const bundlePath = path.join(dir, "veriq-action.tgz");
const apis: TestApi[] = [];
after(async () => { for (const a of apis) await a.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function projectKey(api: TestApi) {
  const u = await signup(api, "bundle");
  const p = (await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Shop" } })).body.project.id;
  const k = await api.call("POST", `/orgs/${u.orgId}/projects/${p}/api-keys`, { token: u.token, body: { name: "CI" } });
  return { u, p, key: k.body.key as string, keyId: k.body.apiKey.id as string };
}
const get = (api: TestApi, key?: string, headers: Record<string, string> = {}) =>
  fetch(`${api.url}/api/v1/runner/action.tgz`, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } });

test("the action downloads only with a project API key, unchanged and cacheable", async () => {
  const bytes = crypto.randomBytes(4096);
  fs.writeFileSync(bundlePath, bytes);
  const api = await startApi({ ACTION_BUNDLE_PATH: bundlePath });
  apis.push(api);
  const { u, p, key, keyId } = await projectKey(api);

  assert.equal((await get(api)).status, 401, "no key, no action");
  assert.equal((await get(api, "qak_not_a_real_key")).status, 401);

  const r = await get(api, key);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/gzip");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  assert.equal(r.headers.get("x-veriq-action-sha256"), sha);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes), "the bytes on disk, as they are");

  const again = await get(api, key, { "if-none-match": r.headers.get("etag")! });
  assert.equal(again.status, 304, "an unchanged action isn't sent twice");

  // A rebuilt bundle is picked up without a restart
  const rebuilt = crypto.randomBytes(2048);
  fs.writeFileSync(bundlePath, rebuilt);
  fs.utimesSync(bundlePath, new Date(), new Date(Date.now() + 5000));
  assert.ok(Buffer.from(await (await get(api, key)).arrayBuffer()).equals(rebuilt));

  // A revoked key stops working here too
  assert.equal((await api.call("DELETE", `/orgs/${u.orgId}/projects/${p}/api-keys/${keyId}`, { token: u.token })).status, 204);
  assert.equal((await get(api, key)).status, 401);
});

test("a server without the bundle says how to build it", async () => {
  const api = await startApi({ ACTION_BUNDLE_PATH: path.join(dir, "missing.tgz") });
  apis.push(api);
  const { key } = await projectKey(api);
  const r = await get(api, key);
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.error.code, "action_unavailable");
  assert.match(body.error.message, /npm run build:action/);
});
