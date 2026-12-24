/**
 * The setup wizard end to end, against a local GitHub and a local site: what the repository tells
 * (branch, apps, roles), addresses checked once and saved as one environment per host, the pull
 * request with the domain's proof, and the progress until the first run.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import sodium from "libsodium-wrappers";
import { accountName, appName, configTs, detectRoles, publicDirOf, suggestBranch, suggestDeployChecks } from "@qa/shared";
import { addMember, sampleRun, signup, startApi, type TestApi } from "./helpers.js";
import { APP_ID, CLIENT_ID, CLIENT_SECRET, fakeGitHub, pem } from "./fake-github.js";

let api: TestApi, gh: ReturnType<typeof fakeGitHub>, o: Awaited<ReturnType<typeof signup>>;
const hits: string[] = [];
const site = () => http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  const ok = ["/login", "/auth/login", "/health"].includes(req.url!);
  res.writeHead(ok ? 200 : 404, { "content-type": "text/html" }); res.end(ok ? "<form></form>" : "no");
});
const sites = [site(), site()], urls: string[] = [];
const INSTALLATION = 3001, REPO = "acct-3001/shop-web";
const listen = async (s: http.Server) => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
const org = (method: string, path: string, body?: unknown, token = o.token) => api.call(method, `/orgs/${o.orgId}${path}`, { token, body });

const web = (login: string, role: string) => new Map([
  ["package.json", JSON.stringify({ name: "shop", dependencies: { vite: "5" }, scripts: { build: "vite build" } })],
  ["wrangler.jsonc", "{}"], ["public/logo.svg", "<svg/>"],
  ["src/routes.jsx", `<Route path="${login}" />`], ["src/constants/roles.js", `export const ROLES = { A: "${role}", B: "VIEWER" };`],
]);
before(async () => {
  await sodium.ready;
  gh = fakeGitHub();
  const base = await listen(gh.server);
  for (const s of sites) urls.push(await listen(s));
  api = await startApi({
    ALLOW_LOCAL_TARGETS: "true", GITHUB_APP_ID: APP_ID, GITHUB_APP_SLUG: "veriq-test", GITHUB_APP_CLIENT_ID: CLIENT_ID, GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(pem).toString("base64"), GITHUB_API_URL: base, GITHUB_URL: base, PUBLIC_API_URL: "https://api.veriq.example.test",
  });
  o = await signup(api, "wizard");
  gh.users.set("code-w", [INSTALLATION]);
  const start = await org("POST", "/github/start", {});
  const done = await api.call("POST", "/github/complete", { token: o.token, body: { code: "code-w", state: new URL(start.body.installUrl).searchParams.get("state") } });
  assert.deepEqual([done.status, done.body.projectId, done.body.linked], [200, null, 1]);
  const repo = gh.repo(REPO, INSTALLATION), files = new Map<string, string>();
  for (const [dir, m] of [["admin-dashboard-frontend", web("/login", "SUPER_ADMIN")], ["business-dashboard-frontend", web("/auth/login", "MERCHANT")]] as const) for (const [f, t] of m) files.set(`${dir}/${f}`, t);
  repo.branches.set("dev", new Map()); repo.branches.set("staging", files);
});
after(async () => { await api.close(); for (const s of [gh.server, ...sites]) s.close(); });

const setupOf = (d: any, over: object = {}) => ({
  installationId: INSTALLATION, repo: d.repo, branch: d.ref, deployChecks: d.deployChecks,
  apps: d.apps.map((a: any) => ({ dir: a.dir, name: appName(a.dir), framework: a.framework, loginPath: a.loginPath, publicDir: a.publicDir, roles: a.roles })), ...over,
});
let projectId = "";
const project = (path = "") => `/projects/${projectId}${path}`;
const create = async (setup: object, stack = "web-frontend") => {
  const r = await org("POST", "/projects", { name: "Shop web", stack, setup });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.project;
};

test("the repository tells its staging branch, apps, login pages, roles and deploy checks; no project is needed", async () => {
  const r = await org("POST", "/github/detect", { installationId: INSTALLATION, repo: REPO });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.ref, r.body.branches, r.body.deployChecks], ["staging", ["main", "dev", "staging"], "Workers Builds*"]);
  assert.deepEqual(r.body.apps.map((a: any) => [a.dir, a.loginPath, a.roles, a.publicDir]), [
    ["admin-dashboard-frontend", "/login", ["SUPER_ADMIN", "VIEWER"], "admin-dashboard-frontend/public"],
    ["business-dashboard-frontend", "/auth/login", ["MERCHANT", "VIEWER"], "business-dashboard-frontend/public"],
  ]);
  assert.equal((await org("POST", "/github/detect", { installationId: INSTALLATION, repo: REPO, ref: "nope" })).status, 404);
  const dev = await addMember(api, o, "developer");
  assert.equal((await org("POST", "/github/detect", { installationId: INSTALLATION, repo: REPO }, dev.token)).status, 403);
  const other = await signup(api, "wizard-other");
  assert.equal((await api.call("POST", `/orgs/${other.orgId}/github/detect`, { token: other.token, body: { installationId: INSTALLATION, repo: REPO } })).status, 404, "another team's installation");
  projectId = (await create(setupOf(r.body))).id;
  assert.equal((await org("GET", project())).body.project.settingUp, true);
});

test("an address that doesn't open is told and saves nothing; good ones are opened once and saved, one environment per host", async () => {
  const send = (business: string, extra: object = {}) => org("POST", project("/setup/addresses"), { addresses: [{ dir: "admin-dashboard-frontend", url: `${urls[0]}/` }, { dir: "business-dashboard-frontend", url: business }], ...extra });
  hits.length = 0;
  const bad = await send(`${urls[1]}/wrong`);
  assert.deepEqual([bad.status, bad.body.saved, bad.body.checks.map((c: any) => c.status)], [200, false, ["ok", "fail"]]);
  assert.match(bad.body.checks[1].detail, /404/); assert.doesNotMatch(bad.body.checks[1].fix, /\(Edit\)/);
  assert.equal((await org("GET", project("/environments"))).body.environments.length, 0);

  hits.length = 0;
  const presses = await Promise.all([1, 2, 3, 4, 5, 6].map(() => send(urls[1])));
  assert.deepEqual(presses.map((r) => r.status).sort(), [200, 400, 400, 400, 400, 400], "pressed again and again, it saves once");
  assert.ok(hits.every((h) => /^GET \/(auth\/)?login$/.test(h)), hits.join());
  const envs = (await org("GET", project("/environments"))).body.environments;
  assert.deepEqual(envs.map((e: any) => [e.name, e.webApps]), [
    ["staging-admin", [{ name: "admin", baseUrl: urls[0], loginPath: "/login" }]],
    ["staging-business", [{ name: "business", baseUrl: urls[1], loginPath: "/auth/login" }]],
  ]);
  const s = (await org("GET", project("/setup"))).body;
  assert.deepEqual(s.setup.apps.map((a: any) => a.environmentId), envs.map((e: any) => e.id));
  assert.deepEqual([s.connection, s.runs], [null, []]);
  assert.match((await send(urls[1])).body.error.message, /already has an address/);
});

test("the pull request carries each domain's proof; progress follows it to the first run of each environment", async () => {
  const [admin, business] = (await org("GET", project("/environments"))).body.environments;
  await api.db.raw("update environments set verified_at = now() where id = $1", [admin.id]);
  const token = ((await api.db.raw("select verification_token from environments where id = $1", [business.id])) as any[])[0].verification_token;
  const c = await org("POST", project("/github/connect"), { installationId: INSTALLATION, repo: REPO, environmentId: admin.id, environmentIds: [admin.id, business.id], stagingBranch: "staging", deployChecks: "Workers Builds*", verificationFiles: true });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const repo = gh.repos.get(REPO)!, pr = repo.branches.get("veriq/setup")!;
  const proof = "business-dashboard-frontend/public/.well-known/qa-verification.txt";
  assert.deepEqual([...pr.keys()].sort(), [".github/workflows/qa.yml", proof, "qa.config.ts"], "none for a domain that is verified already");
  assert.equal(pr.get(proof), token);
  assert.ok(repo.pulls[0].body.includes(proof));

  const at = async () => (await org("GET", project("/setup"))).body;
  assert.equal((await at()).connection.pullRequest, "open");
  repo.pulls[0].state = "closed"; assert.equal((await at()).connection.pullRequest, "closed");
  repo.pulls[0].state = "merged"; assert.equal((await at()).connection.pullRequest, "merged");

  const key = repo.secrets.get("QA_PLATFORM_API_KEY")!;
  const run = (suite: string, environmentId?: string, envError?: string) => { const s = sampleRun([{ fp: "bug-one" }]); return api.call("POST", "/runner/runs", { token: key, body: { ...s, suite, environmentId, gate: { ...s.gate, ...(envError ? { envError } : {}) } } }); };
  assert.equal((await run("pr")).status, 201);
  assert.deepEqual([(await at()).runs, (await org("GET", project())).body.project.settingUp], [[], true], "the pull request's own check is no first run");
  await run("staging", admin.id); await run("staging", business.id, "The login page didn't open");
  const s = await at();
  assert.deepEqual(new Map(s.runs.map((r: any) => [r.environmentId, [r.status, r.issues, r.envError]])), new Map([[admin.id, ["failed", 1, null]], [business.id, ["env_error", 1, "The login page didn't open"]]]));
  assert.equal((await org("GET", project())).body.project.settingUp, false);
  assert.equal((await org("DELETE", project("/setup"))).status, 204);
  assert.equal((await org("GET", project("/setup"))).status, 404);
  assert.equal((await org("GET", project("/environments"))).body.environments.length, 2, "nothing else goes");
});

test("dashboards on one host share an environment; an API's health path is the one that is opened", async () => {
  const d = (await org("POST", "/github/detect", { installationId: INSTALLATION, repo: REPO })).body;
  projectId = (await create(setupOf(d))).id;
  const r = await org("POST", project("/setup/addresses"), { anyway: true, addresses: d.apps.map((a: any) => ({ dir: a.dir, url: `${urls[0]}/${appName(a.dir)}` })) });
  assert.equal(r.body.saved, true, "saved although it didn't open, as asked");
  assert.deepEqual((await org("GET", project("/environments"))).body.environments.map((e: any) => [e.name, e.webApps.length]), [["staging", 2]]);

  projectId = (await create({ installationId: INSTALLATION, repo: REPO, branch: "main", apps: [{ dir: ".", name: "app", framework: "Express", healthPath: "/health", roles: [] }] }, "node-express")).id;
  hits.length = 0;
  const a = await org("POST", project("/setup/addresses"), { addresses: [{ dir: ".", url: urls[0] }] });
  assert.deepEqual([a.body.saved, hits], [true, ["GET /health"]]);
  const [e] = (await org("GET", project("/environments"))).body.environments;
  assert.deepEqual([e.apiBaseUrl, e.webApps], [urls[0], []]);
});

test("a backend in a folder of its own: the config points there; one at the root is as before", async () => {
  for (const [dir, repo] of [["services/api", "acct-3001/mono"], [".", "acct-3001/plain"]] as const) {
    gh.repo(repo, INSTALLATION);
    projectId = (await create({ installationId: INSTALLATION, repo, branch: "main", apps: [{ dir, name: "api", framework: "Express", roles: [] }] }, "node-express")).id;
    const c = await org("POST", project("/github/connect"), { installationId: INSTALLATION, repo, environmentId: null, verificationFiles: true });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const files = gh.repos.get(repo)!.branches.get("veriq/setup")!;
    assert.ok(files.get("qa.config.ts")!.includes(`dir: ${JSON.stringify(dir)},`));
    assert.equal(files.size, 2);
  }
});

test("a project made by hand has no setup and stays as it was; bad setups are refused; viewers change nothing", async () => {
  const p = (await org("POST", "/projects", { name: "By hand" })).body.project;
  assert.equal(p.settingUp, false);
  projectId = p.id;
  assert.equal((await org("GET", project("/setup"))).status, 404);
  assert.equal((await org("POST", project("/setup/addresses"), { addresses: [{ dir: ".", url: urls[0] }] })).status, 404);
  const base = { installationId: INSTALLATION, repo: REPO, branch: "main" }, app = { dir: ".", name: "app", framework: "x", roles: [] };
  for (const apps of [[], [{ ...app, publicDir: "../.github/workflows" }], [{ ...app, dir: "/etc" }], [app, app]]) {
    assert.equal((await org("POST", "/projects", { name: "Bad", setup: { ...base, apps } })).status, 400, JSON.stringify(apps));
  }
  projectId = (await create({ ...base, apps: [app] })).id;
  const viewer = await addMember(api, o, "viewer");
  assert.equal((await org("GET", project("/setup"), undefined, viewer.token)).status, 403);
  assert.equal((await org("POST", project("/setup/addresses"), { addresses: [{ dir: ".", url: urls[0] }] }, viewer.token)).status, 403);
  assert.equal((await org("DELETE", project("/setup"), undefined, viewer.token)).status, 403);
});

test("suggestions: branch, names, public folder and deploy checks", () => {
  assert.equal(suggestBranch(["main", "dev", "Staging"], "main"), "Staging");
  assert.equal(suggestBranch(["main", "feature/staging-fix"], "main"), "main");
  assert.deepEqual(["admin-dashboard-frontend", "apps/web", ".", "Loyalty_App"].map((d) => appName(d)), ["admin", "web", "app", "loyalty"]);
  assert.equal(appName("admin-web", ["admin"]), "admin-2");
  assert.deepEqual([accountName("ADMIN_MERCHANT"), accountName("Admin merchant", ["admin-merchant"]), accountName("123"), accountName("مدیر")], ["admin-merchant", "admin-merchant-2", "user", "user"]);
  assert.equal(publicDirOf(["web/static/x.png"], { dir: "web", framework: "SvelteKit", kind: "frontend" }), "web/static");
  assert.equal(publicDirOf(["src/a.js"], { dir: ".", framework: "Vite", kind: "frontend" }), undefined);
  assert.equal(suggestDeployChecks(["a/wrangler.toml"], ["a", "b"]), undefined, "only when every app has it");
});

test("tenant isolation compares two accounts of the same role, whatever order they were added in", () => {
  const config = (...roles: string[]) => /tenantIsolation: \{ (owner: "\w+", attacker: "\w+")/.exec(configTs({ projectName: "x", stack: "node-express", accounts: roles.map((role, i) => ({ name: `a${i}`, role })) }))![1];
  assert.equal(config("ADMIN", "MERCHANT", "merchant "), 'owner: "a1", attacker: "a2"');
  assert.equal(config("MERCHANT", "MERCHANT", "ADMIN"), 'owner: "a0", attacker: "a1"');
  assert.equal(config("ADMIN", "MERCHANT"), 'owner: "a0", attacker: "a1"', "no such pair: the first two, as before");
  assert.equal(config("ADMIN"), 'owner: "userA", attacker: "userB"');
});

test("roles: read from the usual ways code names them, never from words that aren't roles", async () => {
  const roles = (file: string, text: string) => detectRoles({ paths: [file], read: async () => text });
  assert.deepEqual(await roles("prisma/schema.prisma", "enum Role {\n  ADMIN // boss\n  USER @map(\"user\")\n}"), ["ADMIN", "USER"]);
  assert.deepEqual(await roles("src/user.model.js", "role: { type: String, enum: ['admin', 'staff'], default: 'staff' }"), ["admin", "staff"]);
  assert.deepEqual(await roles("src/user.schema.ts", 'role: z.enum(["OWNER", "CLERK"])'), ["OWNER", "CLERK"]);
  assert.deepEqual(await roles("src/roles.ts", "export enum UserRole { Admin = 'admin', Shop = 'shop owner' }"), ["admin", "shop owner"]);
  assert.deepEqual(await roles("app/roles.py", "class UserRole(str, Enum):\n    ADMIN = \"admin\"\n    USER = \"user\"\n\nX = \"other\"\n"), ["admin", "user"]);
  assert.deepEqual(await roles("src/roles.ts", 'export const ROLE_EVENTS = { a: "ROLE_CREATED", b: "ROLE_DELETED" }; export const ROLES = ["VIEW_ADMIN"];'), ["VIEW_ADMIN"]);
  assert.deepEqual(await roles("src/constants.ts", 'const role = ["button", "dialog"]; const colors = ["red"];'), []);
  assert.deepEqual(await roles("src/__tests__/roles.ts", 'const ROLES = ["ADMIN"]'), []);
});
