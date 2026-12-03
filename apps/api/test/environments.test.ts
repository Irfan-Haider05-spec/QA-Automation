/**
 * Environments and domain-ownership verification.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApi, signup, addMember, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId: string;
let target: http.Server;
let targetUrl: string;
let served = "";
/** How the stand-in server answers the verification URL when it has no code to serve as-is */
let mode: "file" | "redirect" | "html" = "file";

before(async () => {
  api = await startApi();
  o = await signup(api, "env");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Web" } })).body.project.id;
  // A stand-in for the customer's staging server
  target = http.createServer((req, res) => {
    if (req.url === "/.well-known/qa-verification.txt" && mode === "redirect") { res.writeHead(302, { location: "/login" }); res.end(); return; }
    if (req.url === "/.well-known/qa-verification.txt" && mode === "html") { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><html><body>App</body></html>"); return; }
    if (req.url === "/.well-known/qa-verification.txt" && served) { res.end(served); return; }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
});
after(async () => { await api.close(); target.close(); });

const envPath = () => `/orgs/${o.orgId}/projects/${projectId}/environments`;

test("verify via /.well-known file; wrong content is rejected", async () => {
  const e = await api.call("POST", envPath(), { token: o.token, body: { name: "staging", apiBaseUrl: `${targetUrl}/api`, webApps: [{ name: "admin", baseUrl: `${targetUrl}/admin` }] } });
  assert.equal(e.status, 201, JSON.stringify(e.body));
  const id = e.body.environment.id;
  const ins = await api.call("GET", `${envPath()}/${id}/verification`, { token: o.token });
  assert.equal(ins.body.verified, false);
  served = "wrong-token";
  const fail = await api.call("POST", `${envPath()}/${id}/verify`, { token: o.token });
  assert.equal(fail.status, 422);
  served = ins.body.instructions.file.content;
  const ok = await api.call("POST", `${envPath()}/${id}/verify`, { token: o.token });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.method, "file");
  // Changing the host resets verification
  const moved = await api.call("PATCH", `${envPath()}/${id}`, { token: o.token, body: { apiBaseUrl: "https://elsewhere.example.com", webApps: [] } });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.environment.verifiedAt, null);
});

test("a failed check says what the server answered, for each common mistake", async () => {
  const e = await api.call("POST", envPath(), { token: o.token, body: { name: "diagnose", apiBaseUrl: `${targetUrl}/v1` } });
  assert.equal(e.status, 201, JSON.stringify(e.body));
  const id = e.body.environment.id;
  const token = (await api.call("GET", `${envPath()}/${id}/verification`, { token: o.token })).body.instructions.file.content;
  const verify = () => api.call("POST", `${envPath()}/${id}/verify`, { token: o.token });
  const checks = async () => { const r = await verify(); assert.equal(r.status, 422, JSON.stringify(r.body)); return r.body.error.details.checks as { file: string; dns: string }; };

  served = ""; mode = "file";
  const missing = await checks();
  assert.match(missing.file, /answered 404 \(not found\): the route isn't in the deployed app yet/);
  assert.match(missing.dns, /No TXT record named _qa-verify\.127\.0\.0\.1 yet/);
  assert.match((await verify()).body.error.message, /^Not verified yet\. .*404/, "the summary leads with the file result");
  mode = "redirect";
  assert.match((await checks()).file, /redirects to \/login/);
  mode = "html";
  assert.match((await checks()).file, /answered with a web page instead of the code/);
  mode = "file"; served = "hello world";
  assert.match((await checks()).file, /answered, but with "hello world" instead of the code/);
  // The DNS-style value pasted into the route by mistake is accepted: it still proves the code
  served = `qa-verify=${token}`;
  const ok = await verify();
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.method, "file");
  served = "";
});

test("shared hosting domains are recognised, so only the route is offered", async () => {
  const hostOf = async (name: string, apiBaseUrl: string) => {
    const e = await api.call("POST", envPath(), { token: o.token, body: { name, apiBaseUrl } });
    assert.equal(e.status, 201, JSON.stringify(e.body));
    return (await api.call("GET", `${envPath()}/${e.body.environment.id}/verification`, { token: o.token })).body.instructions.sharedHost;
  };
  assert.equal(await hostOf("render", "https://test-backend-code.onrender.com/"), "onrender.com");
  assert.equal(await hostOf("vercel", "https://shop-git-main.vercel.app"), "vercel.app");
  assert.equal(await hostOf("own", "https://api.example.com"), null);
  assert.equal(await hostOf("lookalike", "https://notonrender.com"), null, "a suffix only counts at a dot boundary");
});

test("http verification is refused unless explicitly allowed", async () => {
  const strict = await startApi({ ALLOW_HTTP_VERIFICATION: "false" });
  try {
    const u = await signup(strict, "strict");
    const p = (await strict.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "P" } })).body.project.id;
    const e = (await strict.call("POST", `/orgs/${u.orgId}/projects/${p}/environments`, { token: u.token, body: { name: "s", apiBaseUrl: targetUrl } })).body.environment;
    served = e ? "" : "";
    const ins = await strict.call("GET", `/orgs/${u.orgId}/projects/${p}/environments/${e.id}/verification`, { token: u.token });
    served = ins.body.instructions.file.content;
    const r = await strict.call("POST", `/orgs/${u.orgId}/projects/${p}/environments/${e.id}/verify`, { token: u.token });
    assert.equal(r.status, 422);
    assert.match(r.body.error.message, /https/);
  } finally {
    await strict.close();
  }
});

test("one host per environment; only admins mark environments disposable", async () => {
  const two = await api.call("POST", envPath(), { token: o.token, body: { name: "mixed", apiBaseUrl: "https://a.example.com", webApps: [{ name: "w", baseUrl: "https://b.example.com" }] } });
  assert.equal(two.status, 400);
  assert.equal(two.body.error.code, "multiple_domains");
  const d = await addMember(api, o, "developer");
  assert.equal((await api.call("POST", envPath(), { token: d.token, body: { name: "pr-db", apiBaseUrl: "https://pr.example.com", disposable: true } })).status, 403);
  assert.equal((await api.call("POST", envPath(), { token: d.token, body: { name: "pr-db", apiBaseUrl: "https://pr.example.com" } })).status, 201);
  assert.equal((await api.call("POST", envPath(), { token: o.token, body: { name: "ci", apiBaseUrl: "https://ci.example.com", disposable: true } })).status, 201);
});
