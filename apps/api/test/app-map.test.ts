/**
 * The App Map: built from the project, its environments and accounts, the route list from CI, the
 * pages browser checks visited and the checks that ran; valid against the shared schema; with the
 * gaps that say what VeriQ doesn't know; counted runs only; no logins or passwords.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { AppMapSchema } from "@qa/shared";
import { sampleRun, signup, startApi, type TestApi } from "./helpers.js";

let api: TestApi;
let o: Awaited<ReturnType<typeof signup>>;
let projectId = "", envId = "", key = "";
const base = () => `/orgs/${o.orgId}/projects/${projectId}`;
const map = async () => {
  const r = await api.call("GET", `${base()}/app-map`, { token: o.token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return AppMapSchema.parse(r.body);
};
const profile = {
  version: 1, apiPrefix: "/api/v1", healthPath: "/health",
  login: { path: "/api/v1/auth/login", tokenPath: "data.accessToken" },
  accounts: { merchantA: { role: "MERCHANT" }, merchantB: { role: "MERCHANT" } },
  publicRoutes: ["GET /health"], privilegedPrefixes: ["/admin"],
  tenantIsolation: { owner: "merchantA", attacker: "merchantB", sharedResources: ["/api/v1/categories"], pairs: [], maxIdsPerRoute: 3 },
  cors: { allowedOrigins: [], probeOrigin: "https://evil.example" }, pathParams: {}, gateFailOn: "high",
  web: { slowMs: 3000, ignoreConsole: [], apps: [{ name: "admin", loginPath: "/sign-in", account: "boss", seedRoutes: ["/"], excludePaths: [], maxPages: 20 }] },
  routes: [
    { method: "GET", path: "/api/v1/health", apiPath: "/health", module: "system", authRequired: false, roles: [], multipart: false, middlewares: [] },
    { method: "GET", path: "/api/v1/orders", apiPath: "/orders", module: "orders", authRequired: true, roles: [], multipart: false, middlewares: ["auth"] },
    { method: "DELETE", path: "/api/v1/admin/users/:id", apiPath: "/admin/users/:id", module: "admin", authRequired: true, roles: ["SUPER_ADMIN"], multipart: false, middlewares: ["auth", "role"] },
    { method: "POST", path: "/api/v1/products/import", apiPath: "/products/import", module: "products", authRequired: true, roles: ["MERCHANT"], multipart: true, middlewares: ["auth"] },
  ],
};

before(async () => {
  api = await startApi();
  o = await signup(api, "app-map");
  projectId = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name: "Rewaldo Shop", repoUrl: "https://github.com/acme/shop" } })).body.project.id;
  key = (await api.call("POST", `${base()}/api-keys`, { token: o.token, body: { name: "ci" } })).body.key;
});
after(async () => { await api.close(); });

test("a new project: only the project, and the gap that says what to add first", async () => {
  const m = await map();
  assert.equal(m.version, 1);
  assert.equal(m.project.name, "Rewaldo Shop");
  assert.equal(m.project.repository, "https://github.com/acme/shop");
  assert.deepEqual([m.environments, m.api, m.dashboards, m.checks], [[], null, [], []]);
  assert.deepEqual(m.gaps.map((g) => g.id), ["environments"]);
});

test("environments and accounts, before any run: what's known, and the gaps", async () => {
  envId = (await api.call("POST", `${base()}/environments`, { token: o.token, body: { name: "staging", apiBaseUrl: "https://staging.shop.test",
    webApps: [{ name: "admin", baseUrl: "https://staging.shop.test/admin", loginPath: "/login", account: "boss" }] } })).body.environment.id;
  for (const [name, role] of [["merchantA", "MERCHANT"], ["boss", "ADMIN"]]) {
    assert.equal((await api.call("POST", `${base()}/environments/${envId}/credentials`, { token: o.token, body: { name, role, identifier: `${name}@shop.test`, secret: `pw-${name}-secret` } })).status, 201);
  }
  const m = await map();
  assert.deepEqual(m.environments[0].dashboards, [{ name: "admin", baseUrl: "https://staging.shop.test/admin", loginPath: "/login", account: "boss" }]);
  assert.deepEqual(m.environments[0].accounts, [{ name: "boss", role: "ADMIN" }, { name: "merchantA", role: "MERCHANT" }]);
  assert.deepEqual(m.gaps.map((g) => g.id), ["routes", "pages:admin", "runs"]);
  assert.match(m.gaps[0].fix, /Send one run from CI/);
  const text = JSON.stringify(m);
  assert.ok(!text.includes("pw-") && !text.includes("@shop.test"), "no passwords and no logins");
});

test("after a run from CI: routes with who may call them, roles, pages seen and the checks that ran", async () => {
  const run = sampleRun([]);
  run.results.push({ plugin: "web-crawl", status: "passed", durationMs: 9000, findings: [],
    pages: [{ app: "admin", path: "/orders", template: "/orders", status: 200 }, { app: "admin", path: "/orders/42", template: "/orders/:id", status: 404 }] } as any);
  const up = await api.call("POST", "/runner/runs", { token: key, body: { ...run, environmentId: envId, profile, git: { sha: "abc1234" } } });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const m = await map();
  assert.equal(m.api!.from.commit, "abc1234");
  assert.deepEqual(m.api!.counts, { total: 4, public: 1, login: 1, roles: 2 });
  assert.deepEqual(m.api!.routes.find((r) => r.path === "/api/v1/admin/users/:id"), { method: "DELETE", path: "/api/v1/admin/users/:id", module: "admin", access: "roles", roles: ["SUPER_ADMIN"], multipart: false });
  assert.deepEqual(m.api!.tenancy, { owner: "merchantA", attacker: "merchantB", sharedResources: ["/api/v1/categories"] });
  assert.deepEqual(m.roles.map((r) => [r.role, r.accounts.length, r.routes]), [["ADMIN", 1, 0], ["MERCHANT", 1, 1], ["SUPER_ADMIN", 0, 1]]);
  const admin = m.dashboards.find((d) => d.name === "admin")!;
  assert.equal(admin.loginPath, "/login", "the environment's settings come before the profile's");
  assert.deepEqual(admin.pages.map((p) => [p.path, p.template, p.status]), [["/orders", "/orders", 200], ["/orders/42", "/orders/:id", 404]]);
  assert.ok(m.checks.some((c) => c.plugin === "web-crawl" && c.name === "Dashboard crawl" && c.lastStatus === "passed"));
  // Gaps now: a role no account has, and a tenant pair whose attacker isn't a test account
  assert.deepEqual(m.gaps.map((g) => g.id), ["role:SUPER_ADMIN", "tenancy", "labels:admin"]);
  assert.match(m.gaps[1].text, /merchantB isn't a test account/);
});

test("names and types of what routes take and answer, and what pages show; the newest of each", async () => {
  const send = async (answers: object[], labels?: object) => {
    const run = sampleRun([]);
    run.results.push({ plugin: "api-smoke", status: "passed", durationMs: 5, findings: [], answers } as any);
    if (labels) run.results.push({ plugin: "web-crawl", status: "passed", durationMs: 5, findings: [], pages: [{ app: "admin", path: "/orders", template: "/orders", status: 200, labels }] } as any);
    const p = { ...profile, routes: profile.routes.map((r) => (r.apiPath === "/orders" ? { ...r, fields: [{ name: "q", in: "query", type: "string", required: false }] } : r)) };
    return api.call("POST", "/runner/runs", { token: key, body: { ...run, environmentId: envId, profile: p } });
  };
  const labels = { headings: ["Orders"], buttons: ["Filter"], fields: ["Search"], columns: ["Total"] };
  const orders = { method: "GET", path: "/api/v1/orders" };
  assert.equal((await send([{ ...orders, fields: [{ path: "old", type: "string" }] }, { method: "GET", path: "/api/v1/health", fields: [{ path: "ok", type: "boolean" }] }], labels)).status, 201);
  assert.equal((await send([{ ...orders, fields: [{ path: "data[].id", type: "string" }] }])).status, 201);
  const m = await map(), route = (p: string) => m.api!.routes.find((r) => r.path === p)!;
  assert.deepEqual(route("/api/v1/orders").fields, [{ name: "q", in: "query", type: "string", required: false }]);
  assert.deepEqual(route("/api/v1/orders").answer, [{ path: "data[].id", type: "string" }]);
  assert.deepEqual(route("/api/v1/health").answer, [{ path: "ok", type: "boolean" }], "from the run before, which still saw it");
  assert.ok(!("fields" in route("/api/v1/health")) && !("answer" in route("/api/v1/products/import")), "unknown stays unknown");
  assert.deepEqual(m.dashboards[0].pages.find((p) => p.path === "/orders")!.labels, labels);
  // Rules read from the code: CI's profile has the routes', a crawl with the code has the pages'
  const rule = { when: "amount > paid", says: "Too much", status: 400, at: "src/a.ts:1" };
  const coded = sampleRun([]);
  coded.results.push({ plugin: "web-crawl", status: "passed", durationMs: 5, findings: [], pages: [{ app: "admin", path: "/orders", template: "/orders", status: 200, rules: [rule] }] } as any);
  assert.equal((await api.call("POST", "/runner/runs", { token: key, body: { ...coded, environmentId: envId, profile: { ...profile, routes: profile.routes.map((r) => (r.apiPath === "/orders" ? { ...r, rules: [rule] } : r)) } } })).status, 201);
  const known = await map();
  assert.deepEqual([known.api!.routes.find((r) => r.path === "/api/v1/orders")!.rules, known.dashboards[0].pages.find((p) => p.path === "/orders")!.rules], [[rule], [rule]]);
  // A later run that saw the page but no labels (an older runner) doesn't hide them
  assert.equal((await send([orders].map((x) => ({ ...x, fields: [{ path: "data[].id", type: "string" }] })), { headings: [], buttons: [], fields: [], columns: [] })).status, 201);
  const later = await map();
  assert.deepEqual(later.dashboards[0].pages.find((p) => p.path === "/orders")!.labels, labels);
  assert.deepEqual(later.dashboards[0].pages.find((p) => p.path === "/orders")!.rules, [rule], "the hosted runner has no code, and hides nothing");
  assert.ok(m.gaps.every((g) => !g.id.startsWith("labels:")));
  // A value sent along isn't kept
  assert.equal((await send([{ ...orders, fields: [{ path: "data[].id", type: "string", value: "42-secret" }] }])).status, 201);
  assert.deepEqual((await api.db.raw("select 1 from plugin_results where answers::text like '%42-secret%'")), []);
});

test("a fresh start: earlier runs' pages and checks leave the map", async () => {
  assert.equal((await api.call("POST", `${base()}/fresh-start`, { token: o.token, body: { note: "App map check" } })).status, 200);
  const m = await map();
  assert.deepEqual([m.checks.length, m.dashboards[0].pages.length], [0, 0]);
  assert.ok(m.project.countedFrom);
  assert.ok(m.gaps.some((g) => g.id === "runs"));
  assert.ok(m.api, "the route list stays: it describes the code, not a run");
});

test("download as a file; another org's user can't read it", async () => {
  const r = await fetch(`${api.url}/api/v1${base()}/app-map?download=1`, { headers: { authorization: `Bearer ${o.token}` } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-disposition"), 'attachment; filename="rewaldo-shop-app-map.json"');
  assert.equal(AppMapSchema.parse(await r.json()).project.name, "Rewaldo Shop");
  assert.equal((await api.call("GET", `${base()}/app-map?x=1`, { token: o.token })).status, 400);
  assert.equal((await api.call("GET", `/orgs/${o.orgId}/projects/00000000-0000-4000-8000-000000000000/app-map`, { token: o.token })).status, 404, "a project that isn't there");
  const stranger = await signup(api, "app-map-stranger");
  assert.equal((await api.call("GET", `${base()}/app-map`, { token: stranger.token })).status, 404);
});
