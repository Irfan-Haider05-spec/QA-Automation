/**
 * "Connect GitHub repo" against a local fake of the GitHub API: App JWT and installation
 * tokens, the user's OAuth code, the sealed-box Actions secret, variables, the setup branch,
 * files and pull request, and the uninstall webhook.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import sodium from "libsodium-wrappers";
import { addMember, signup, startApi, type TestApi } from "./helpers.js";
import { loadConfig } from "../src/config.js";

const APP_ID = "424242", CLIENT_ID = "Iv1.fake", CLIENT_SECRET = "fake-client-secret";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

interface FakeRepo { full: string; installation: number; archived?: boolean; empty?: boolean; keys: { publicKey: Uint8Array; privateKey: Uint8Array }; secrets: Map<string, string>; variables: Map<string, string>; main: Map<string, string>; branches: Map<string, Map<string, string>>; from: Map<string, string>; pulls: Array<{ head: string; base: string; title: string; body: string }>; replaced: Array<{ path: string; sha: string; branch: string; message: string }> }

/** Each fake branch's head commit */
const shaOf = (branch: string) => crypto.createHash("sha1").update(branch).digest("hex");
/** A file's blob sha, as GitHub computes it */
const blobSha = (text: string) => crypto.createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** A minimal GitHub: only what VeriQ calls, with GitHub's status codes */
function fakeGitHub() {
  const repos = new Map<string, FakeRepo>();
  const users = new Map<string, number[]>(); // OAuth code → installations that GitHub account can access
  const seen: string[] = [];
  const repo = (full: string, installation: number, opts: { archived?: boolean; empty?: boolean } = {}) => {
    const r: FakeRepo = { full, installation, archived: opts.archived, empty: opts.empty, keys: sodium.crypto_box_keypair(), secrets: new Map(), variables: new Map(), main: new Map(), branches: new Map(), from: new Map(), pulls: [], replaced: [] };
    repos.set(full, r);
    return r;
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const url = new URL(req.url!, "http://x"), p = decodeURIComponent(url.pathname), auth = req.headers.authorization ?? "";
    const send = (status: number, data?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(data === undefined ? "" : JSON.stringify(data)); };
    seen.push(`${req.method} ${p} ${auth.slice(0, 20)}`);
    if (req.method === "POST" && p === "/login/oauth/access_token") {
      if (body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET || !users.has(body.code)) return send(200, { error: "bad_verification_code" });
      return send(200, { access_token: `gho_${body.code}`, token_type: "bearer" });
    }
    if (req.method === "GET" && p === "/user/installations") {
      const ids = users.get(auth.replace("Bearer gho_", "")) ?? [];
      return send(200, { total_count: ids.length, installations: ids.map((id) => ({ id, app_id: Number(APP_ID), account: { login: `acct-${id}`, type: id % 2 ? "User" : "Organization" } })) });
    }
    const appToken = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (req.method === "POST" && appToken) {
      const [h, pl, sig] = auth.replace("Bearer ", "").split(".");
      const ok = crypto.verify("RSA-SHA256", Buffer.from(`${h}.${pl}`), publicKey, Buffer.from(sig ?? "", "base64url"));
      const claims = ok ? JSON.parse(Buffer.from(pl, "base64url").toString()) : {};
      if (!ok || claims.iss !== APP_ID || claims.exp - claims.iat > 600) return send(401, { message: "A JSON web token could not be decoded" });
      return send(201, { token: `ghs_inst_${appToken[1]}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    const inst = Number(/^Bearer ghs_inst_(\d+)$/.exec(auth)?.[1] ?? 0);
    if (req.method === "GET" && p === "/installation/repositories") {
      const list = [...repos.values()].filter((r) => r.installation === inst);
      return send(200, { total_count: list.length, repositories: list.map((r) => ({ full_name: r.full, private: true, default_branch: "main", archived: !!r.archived })) });
    }
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p);
    const r = m ? repos.get(m[1]) : undefined;
    if (!m || !r || r.installation !== inst) return send(404, { message: "Not Found" });
    const rest = m[2] ?? "";
    if (req.method === "GET" && rest === "") return send(200, { full_name: r.full, private: true, default_branch: "main", archived: !!r.archived });
    if (req.method === "GET" && rest === "/actions/secrets/public-key") return send(200, { key_id: "kid-1", key: sodium.to_base64(r.keys.publicKey, sodium.base64_variants.ORIGINAL) });
    const secret = /^\/actions\/secrets\/(\w+)$/.exec(rest);
    if (req.method === "PUT" && secret) {
      if (body.key_id !== "kid-1") return send(422, { message: "Bad key id" });
      const plain = sodium.crypto_box_seal_open(sodium.from_base64(body.encrypted_value, sodium.base64_variants.ORIGINAL), r.keys.publicKey, r.keys.privateKey);
      const existed = r.secrets.has(secret[1]);
      r.secrets.set(secret[1], sodium.to_string(plain));
      return send(existed ? 204 : 201);
    }
    if (req.method === "POST" && rest === "/actions/variables") {
      if (r.variables.has(body.name)) return send(409, { message: "Already exists" });
      r.variables.set(body.name, body.value); return send(201);
    }
    const variable = /^\/actions\/variables\/(\w+)$/.exec(rest);
    if (req.method === "PATCH" && variable) { r.variables.set(variable[1], body.value); return send(204); }
    const content = /^\/contents\/(.+)$/.exec(rest);
    const ref = url.searchParams.get("ref") ?? "main";
    if (req.method === "GET" && content) {
      // Like GitHub: the file's blob sha and its content, base64 with line breaks
      const text = (ref === "main" ? r.main : r.branches.get(ref))?.get(content[1]);
      if (text === undefined) return send(404, { message: "Not Found" });
      return send(200, { path: content[1], sha: blobSha(text), encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    // The file list of a branch, and each file by its blob sha (git/trees, git/blobs)
    const tree = /^\/git\/trees\/(.+)$/.exec(rest);
    if (req.method === "GET" && tree) {
      if (r.empty) return send(409, { message: "Git Repository is empty." });
      const files = tree[1] === "main" ? r.main : r.branches.get(tree[1]);
      if (!files) return send(404, { message: "Not Found" });
      return send(200, { truncated: false, tree: [...files].map(([path, text]) => ({ path, type: "blob", sha: blobSha(text), size: Buffer.byteLength(text) })) });
    }
    const blob = /^\/git\/blobs\/([a-f0-9]{40})$/.exec(rest);
    if (req.method === "GET" && blob) {
      const text = [r.main, ...r.branches.values()].flatMap((f) => [...f.values()]).find((t) => blobSha(t) === blob[1]);
      return text === undefined ? send(404, { message: "Not Found" }) : send(200, { sha: blob[1], encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    const head = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (req.method === "GET" && head) return head[1] === "main" || r.branches.has(head[1]) ? send(200, { object: { sha: shaOf(head[1]) } }) : send(404, { message: "Not Found" });
    if (req.method === "POST" && rest === "/git/refs") {
      const name = body.ref.replace("refs/heads/", "");
      if (name === "main" || r.branches.has(name)) return send(422, { message: "Reference already exists" });
      r.branches.set(name, new Map()); r.from.set(name, body.sha); return send(201, { ref: body.ref });
    }
    if (req.method === "PUT" && content) {
      const b = r.branches.get(body.branch);
      if (!b) return send(404, { message: "Branch not found" });
      if (body.sha) r.replaced.push({ path: content[1], sha: body.sha, branch: body.branch, message: body.message });
      b.set(content[1], Buffer.from(body.content, "base64").toString("utf8")); return send(body.sha ? 200 : 201, {});
    }
    if (req.method === "POST" && rest === "/pulls") {
      r.pulls.push({ head: body.head, base: body.base, title: body.title, body: body.body });
      return send(201, { html_url: `https://github.example.test/${r.full}/pull/${r.pulls.length}` });
    }
    send(404, { message: "Not Found" });
  });
  return { server, repos, users, seen, repo };
}

let api: TestApi, gh: ReturnType<typeof fakeGitHub>;
const WEBHOOK_SECRET = "webhook-secret-for-tests";
before(async () => {
  await sodium.ready;
  gh = fakeGitHub();
  await new Promise<void>((resolve) => gh.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(gh.server.address() as AddressInfo).port}`;
  api = await startApi({
    GITHUB_APP_ID: APP_ID, GITHUB_APP_SLUG: "veriq-test", GITHUB_APP_CLIENT_ID: CLIENT_ID, GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(pem).toString("base64"), GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_API_URL: base, GITHUB_URL: base, PUBLIC_API_URL: "https://api.veriq.example.test", APP_URL: "https://veriq.example.test",
  });
});
after(async () => { await api.close(); await new Promise<void>((r) => gh.server.close(() => r())); });

async function owner() {
  const u = await signup(api, "gh");
  const project = await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Shop API", stack: "node-express" } });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  return { ...u, projectId: project.body.project.id as string };
}

/** Start → GitHub → callback, as the dashboard does it */
async function link(u: { token: string; orgId: string; projectId: string }, code: string, installations: number[]) {
  gh.users.set(code, installations);
  const start = await api.call("POST", `/orgs/${u.orgId}/github/start`, { token: u.token, body: { projectId: u.projectId } });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const state = new URL(start.body.installUrl).searchParams.get("state")!;
  return { state, start: start.body, complete: await api.call("POST", "/github/complete", { token: u.token, body: { code, state } }) };
}

const runnerCreds = (key: string, envId: string) => api.call("GET", `/runner/environments/${envId}/credentials`, { token: key });

test("GitHub config: all App settings or none, https only in production", () => {
  const base = { NODE_ENV: "test", DATABASE_URL: "pglite://memory", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: crypto.randomBytes(32).toString("base64") };
  assert.equal(loadConfig(base).GITHUB_APP_ID, undefined);
  assert.throws(() => loadConfig({ ...base, GITHUB_APP_ID: "1" }), /set all of GITHUB_APP_ID/);
  assert.throws(() => loadConfig({ ...base, GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from("not a key").toString("base64") }), /private key/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: "production", DATABASE_URL: "postgres://x/y", GITHUB_API_URL: "http://ghe.internal/api/v3" }), /https:\/\/ in production/);
});

test("linking needs the user's own GitHub sign-in, a one-time state, and owner/admin", async () => {
  const u = await owner();
  const status = await api.call("GET", `/orgs/${u.orgId}/github`, { token: u.token });
  assert.deepEqual({ enabled: status.body.enabled, slug: status.body.slug, n: status.body.installations.length }, { enabled: true, slug: "veriq-test", n: 0 });

  assert.match(status.body.githubUrl, /^http:\/\/127\.0\.0\.1:\d+$/, "the web address follows GITHUB_URL (Enterprise-ready links)");

  const { state, start, complete } = await link(u, "code-a", [1001]);
  assert.match(start.installUrl, /\/apps\/veriq-test\/installations\/new\?state=/);
  assert.match(start.authorizeUrl, /\/login\/oauth\/authorize\?client_id=Iv1\.fake&state=/);
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.deepEqual(complete.body, { orgId: u.orgId, projectId: u.projectId, linked: 1 });
  const listed = (await api.call("GET", `/orgs/${u.orgId}/github`, { token: u.token })).body.installations;
  assert.deepEqual(listed.map((i: any) => [i.installationId, i.account, i.accountType]), [[1001, "acct-1001", "User"]]);

  // The state works once, only for the user who started it
  assert.equal((await api.call("POST", "/github/complete", { token: u.token, body: { code: "code-a", state } })).status, 400);
  const other = await signup(api, "gh-other");
  const fresh = await api.call("POST", `/orgs/${u.orgId}/github/start`, { token: u.token, body: {} });
  const freshState = new URL(fresh.body.authorizeUrl).searchParams.get("state")!;
  assert.equal((await api.call("POST", "/github/complete", { token: other.token, body: { code: "code-a", state: freshState } })).status, 400);
  // An unknown code links nothing and leaks no detail
  const bad = await api.call("POST", "/github/complete", { token: u.token, body: { code: "nope", state: freshState } });
  assert.equal(bad.status, 403); assert.ok(!JSON.stringify(bad.body).includes(CLIENT_SECRET));

  // Developers see the status but can't link or connect; an expired state is refused
  const dev = await addMember(api, u, "developer");
  assert.equal((await api.call("GET", `/orgs/${u.orgId}/github`, { token: dev.token })).status, 200);
  assert.equal((await api.call("POST", `/orgs/${u.orgId}/github/start`, { token: dev.token, body: {} })).status, 403);
  const late = await api.call("POST", `/orgs/${u.orgId}/github/start`, { token: u.token, body: {} });
  await api.db.raw("update github_transactions set expires_at = now() - interval '1 second'");
  assert.equal((await api.call("POST", "/github/complete", { token: u.token, body: { code: "code-a", state: new URL(late.body.authorizeUrl).searchParams.get("state") } })).status, 400);

  // Another organization can't reach this installation's repositories
  gh.repo("acct-1001/private-app", 1001);
  assert.equal((await api.call("GET", `/orgs/${other.orgId}/github/installations/1001/repos`, { token: other.token })).status, 404);
  const repos = await api.call("GET", `/orgs/${u.orgId}/github/installations/1001/repos`, { token: u.token });
  assert.equal(repos.status, 200); assert.ok(repos.body.repos.some((r: any) => r.fullName === "acct-1001/private-app"));
  // A project can't be linked by someone outside its client scope
  assert.equal((await api.call("POST", `/orgs/${u.orgId}/github/start`, { token: u.token, body: { projectId: crypto.randomUUID() } })).status, 404);
});

test("connect sets the secret and variable, opens one setup pull request, and the key works for CI", async () => {
  const u = await owner();
  const env = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/environments`, { token: u.token, body: { name: "Staging", apiBaseUrl: "https://staging.shop.example.test" } });
  assert.equal(env.status, 201, JSON.stringify(env.body));
  const envId = env.body.environment.id;
  for (const [name, role] of [["merchantA", "MERCHANT"], ["merchantB", "MERCHANT"]]) {
    const c = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/environments/${envId}/credentials`, { token: u.token, body: { name, role, identifier: `${name}@shop.test`, secret: "pw-123456" } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
  }
  assert.equal((await link(u, "code-b", [2002])).complete.status, 200);
  const repo = gh.repo("acct-2002/shop-api", 2002);
  const staging = new Map<string, string>();
  repo.branches.set("release/staging", staging);
  const body = { installationId: 2002, repo: "acct-2002/shop-api", environmentId: envId, stagingBranch: "release/staging" };

  const res = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(res.body, { repo: "acct-2002/shop-api", baseBranch: "release/staging", pullRequestUrl: "https://github.example.test/acct-2002/shop-api/pull/1", added: [".github/workflows/qa.yml", "qa.config.ts"], updated: [], skipped: [], alreadyConfigured: false });

  // Secret: a real project key that reads this environment's accounts
  const key = repo.secrets.get("QA_PLATFORM_API_KEY")!;
  assert.match(key, /^qak_/);
  const creds = await runnerCreds(key, envId);
  assert.equal(creds.status, 200); assert.deepEqual(creds.body.credentials.map((c: any) => c.name).sort(), ["merchantA", "merchantB"]);
  assert.equal(repo.variables.get("QA_STAGING_URL"), "https://staging.shop.example.test");

  // Files on a new branch cut from staging, a pull request into staging, nothing on main or staging
  const files = repo.branches.get("veriq/setup")!;
  const workflow = files.get(".github/workflows/qa.yml")!, config = files.get("qa.config.ts")!;
  assert.match(workflow, /QA_PLATFORM_URL: https:\/\/api\.veriq\.example\.test/);
  // The action comes from this VeriQ server with the project key: no repository is named anywhere
  assert.ok(workflow.includes('"$QA_PLATFORM_URL/api/v1/runner/action.tgz"') && workflow.includes("secrets.QA_PLATFORM_API_KEY") && !/uses: [\w.-]+\/[\w.-]+@/.test(workflow.replace(/actions\/(checkout|setup-node)@v4/g, "")), "no third-party action repository in the workflow");
  assert.ok(workflow.includes(`QA_PLATFORM_ENV: ${envId}`) && workflow.includes("uses: ./.veriq-action") && workflow.includes('platform-accounts: "true"') && workflow.includes("branches: [release/staging]"));
  assert.ok(config.includes("auto: true") && config.includes('owner: "merchantA", attacker: "merchantB"') && config.includes('project: "Shop API"'));
  assert.equal(repo.main.size, 0); assert.equal(staging.size, 0);
  assert.deepEqual({ head: repo.pulls[0].head, base: repo.pulls[0].base, from: repo.from.get("veriq/setup") }, { head: "veriq/setup", base: "release/staging", from: shaOf("release/staging") });
  assert.ok(repo.pulls[0].body.includes(`https://veriq.example.test/o/${u.orgId}/projects/${u.projectId}`));
  assert.ok(repo.pulls[0].body.includes("It goes into `release/staging`, not `main`") && repo.pulls[0].body.includes("nightly suite starts once the workflow also reaches `main`"));
  assert.ok(repo.pulls[0].body.includes("The merge runs the first check right away on what is deployed now"), "the first run is announced");
  // Tokens never reach logs or responses: only the fake saw them
  assert.ok(!JSON.stringify(res.body).includes("ghs_") && !JSON.stringify(res.body).includes(key));

  // The project shows the connection; the audit log records it without the key
  const p = await api.call("GET", `/orgs/${u.orgId}/projects/${u.projectId}/github`, { token: u.token });
  assert.deepEqual({ repo: p.body.connection.repo, installationId: p.body.connection.installationId, pr: p.body.connection.pullRequestUrl }, { repo: "acct-2002/shop-api", installationId: 2002, pr: res.body.pullRequestUrl });
  const auditLog = await api.call("GET", `/orgs/${u.orgId}/audit`, { token: u.token });
  assert.ok(JSON.stringify(auditLog.body).includes("github.connected") && !JSON.stringify(auditLog.body).includes(key));

  // Reconnect: a fresh branch name, a new key in the secret, the old key retired
  const again = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(repo.pulls.length, 2); assert.match(repo.pulls[1].head, /^veriq\/setup-[a-f0-9]{6}$/);
  const newKey = repo.secrets.get("QA_PLATFORM_API_KEY")!;
  assert.notEqual(newKey, key);
  assert.equal((await runnerCreds(key, envId)).status, 401);
  assert.equal((await runnerCreds(newKey, envId)).status, 200);

  // The repository already has VeriQ's files from an earlier setup. By default the pull request
  // replaces the ones that differ (the team reviews the change); one that is the same is left
  const fresh = repo.branches.get(repo.pulls[1].head)!;
  staging.set(".github/workflows/qa.yml", "# an older VeriQ workflow\n" + "x".repeat(200)); staging.set("qa.config.ts", fresh.get("qa.config.ts")!);
  const upd = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body });
  assert.equal(upd.status, 201, JSON.stringify(upd.body));
  assert.deepEqual({ added: upd.body.added, updated: upd.body.updated, skipped: upd.body.skipped, already: upd.body.alreadyConfigured }, { added: [], updated: [".github/workflows/qa.yml"], skipped: ["qa.config.ts"], already: false });
  assert.equal(repo.pulls.length, 3);
  const replaced = repo.replaced.at(-1)!;
  assert.deepEqual([replaced.path, replaced.sha, replaced.branch], [".github/workflows/qa.yml", blobSha(staging.get(".github/workflows/qa.yml")!), repo.pulls[2].head], "replaced with the sha of the version it replaces");
  assert.equal(repo.branches.get(repo.pulls[2].head)!.get(".github/workflows/qa.yml"), fresh.get(".github/workflows/qa.yml"));
  assert.match(repo.pulls[2].body, /It replaces your current `\.github\/workflows\/qa\.yml` with VeriQ's up-to-date version\. Review the changes/);
  // Everything already up to date: nothing to change, no pull request
  staging.set(".github/workflows/qa.yml", fresh.get(".github/workflows/qa.yml")!);
  const same = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body });
  assert.deepEqual({ pr: same.body.pullRequestUrl, already: same.body.alreadyConfigured, updated: same.body.updated, skipped: same.body.skipped }, { pr: null, already: true, updated: [], skipped: [".github/workflows/qa.yml", "qa.config.ts"] });
  assert.equal(repo.pulls.length, 3);

  // A team that maintains its own files can keep them: replaceExisting false never touches them
  staging.set(".github/workflows/qa.yml", "team's own"); staging.set("qa.config.ts", "team's own");
  const done = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body: { ...body, replaceExisting: false } });
  assert.equal(done.status, 201);
  assert.deepEqual({ pr: done.body.pullRequestUrl, already: done.body.alreadyConfigured, skipped: done.body.skipped, base: done.body.baseBranch }, { pr: null, already: true, skipped: [".github/workflows/qa.yml", "qa.config.ts"], base: "release/staging" });
  assert.equal(repo.pulls.length, 3);

  // Disconnect: the repository's key stops working
  const last = repo.secrets.get("QA_PLATFORM_API_KEY")!;
  assert.equal((await api.call("DELETE", `/orgs/${u.orgId}/projects/${u.projectId}/github`, { token: u.token })).status, 204);
  assert.equal((await runnerCreds(last, envId)).status, 401);
  assert.equal((await api.call("GET", `/orgs/${u.orgId}/projects/${u.projectId}/github`, { token: u.token })).body.connection, null);
});

test("connect fails cleanly: unlinked installation, unreachable or archived repo, no stray keys", async () => {
  const u = await owner();
  const activeKeys = async () => (await api.call("GET", `/orgs/${u.orgId}/projects/${u.projectId}/api-keys`, { token: u.token })).body.apiKeys.filter((k: any) => !k.revokedAt).length;
  const connect = (installationId: number, repo: string, extra: Record<string, unknown> = {}) =>
    api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body: { installationId, repo, environmentId: null, ...extra } });

  assert.equal((await connect(3003, "acct-3003/app")).status, 404); // not linked to this org
  assert.equal((await link(u, "code-c", [3003])).complete.status, 200);
  gh.repo("acct-3003/old", 3003, { archived: true });
  gh.repo("acct-9999/elsewhere", 9999);
  const missing = await connect(3003, "acct-9999/elsewhere");
  assert.equal(missing.status, 404); assert.match(missing.body.error?.message ?? JSON.stringify(missing.body), /isn't shared with this VeriQ installation/);
  assert.equal((await connect(3003, "acct-3003/old")).status, 409);
  assert.equal((await connect(3003, "not a repo")).status, 400);
  assert.equal((await connect(3003, "acct-3003/x", { stagingBranch: "../main" })).status, 400);
  // With a staging environment the staging branch must exist: no silent pull request into production
  const env = await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/environments`, { token: u.token, body: { name: "Staging", apiBaseUrl: "https://staging.app.example.test" } });
  const noBranch = gh.repo("acct-3003/no-staging", 3003);
  const nb = await connect(3003, "acct-3003/no-staging", { environmentId: env.body.environment.id, stagingBranch: "staging" });
  assert.equal(nb.status, 400); assert.match(nb.body.error.message, /has no branch named "staging"/);
  assert.deepEqual({ secrets: noBranch.secrets.size, variables: noBranch.variables.size, pulls: noBranch.pulls.length, branches: noBranch.branches.size }, { secrets: 0, variables: 0, pulls: 0, branches: 0 });
  assert.equal(await activeKeys(), 0);

  // PR-only project (no environment): no variable, a workflow without the staging job
  const repo = gh.repo("acct-3003/fresh", 3003);
  const ok = await connect(3003, "acct-3003/fresh");
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(repo.variables.size, 0);
  assert.ok(!repo.branches.get("veriq/setup")!.get(".github/workflows/qa.yml")!.includes("staging:"));
  assert.equal(await activeKeys(), 1);
  // Without a staging branch the pull request goes into the default branch and says nothing about staging
  assert.deepEqual({ base: ok.body.baseBranch, pr: repo.pulls[0].base, from: repo.from.get("veriq/setup") }, { base: "main", pr: "main", from: shaOf("main") });
  assert.ok(repo.pulls[0].body.includes("It goes into `main`.") && !repo.pulls[0].body.includes("nightly") && !repo.pulls[0].body.includes("first check right away"), "no staging job, no first-run promise");
  // A repository that has a staging branch gets the pull request there, even for pull-request checks only
  const withStaging = gh.repo("acct-3003/with-staging", 3003);
  withStaging.branches.set("staging", new Map());
  const st = await connect(3003, "acct-3003/with-staging");
  assert.equal(st.status, 201, JSON.stringify(st.body));
  assert.deepEqual({ base: st.body.baseBranch, pr: withStaging.pulls[0].base, from: withStaging.from.get("veriq/setup") }, { base: "staging", pr: "staging", from: shaOf("staging") });
  assert.equal(await activeKeys(), 1);

  // A developer can't connect
  const dev = await addMember(api, u, "developer");
  assert.equal((await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: dev.token, body: { installationId: 3003, repo: "acct-3003/fresh", environmentId: null } })).status, 403);
});

test("a frontend project: dashboards in the config, staging waits for the host's deploy checks, no QA_STAGING_URL", async () => {
  const u = await signup(api, "gh-web");
  const project = await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Shop dashboards", stack: "web-frontend" } });
  assert.equal(project.status, 201, JSON.stringify(project.body));
  assert.equal(project.body.project.stack, "web-frontend");
  const projectId = project.body.project.id as string;
  const p = (path: string) => `/orgs/${u.orgId}/projects/${projectId}${path}`;
  assert.equal((await link({ ...u, projectId }, "code-web", [5005])).complete.status, 200);
  const repo = gh.repo("acct-5005/shop-web", 5005);
  repo.branches.set("staging", new Map());

  // A staging environment without dashboards: nothing to open, so nothing is set up and no key stays valid
  const bare = await api.call("POST", p("/environments"), { token: u.token, body: { name: "Bare", apiBaseUrl: "https://bare.shop.example.test" } });
  const refused = await api.call("POST", p("/github/connect"), { token: u.token, body: { installationId: 5005, repo: "acct-5005/shop-web", environmentId: bare.body.environment.id } });
  assert.equal(refused.status, 400); assert.match(refused.body.error.message, /Add the staging dashboards to Bare first/);
  assert.deepEqual({ secrets: repo.secrets.size, pulls: repo.pulls.length }, { secrets: 0, pulls: 0 });

  // One environment per dashboard host (one verification each), each with its own test accounts
  const mkEnv = async (name: string, webApps: object[], accounts: Array<[string, string]>) => {
    const e = await api.call("POST", p("/environments"), { token: u.token, body: { name, webApps } });
    assert.equal(e.status, 201, JSON.stringify(e.body));
    for (const [n, role] of accounts) assert.equal((await api.call("POST", p(`/environments/${e.body.environment.id}/credentials`), { token: u.token, body: { name: n, role, identifier: `${n}@shop.test`, secret: "pw-123456" } })).status, 201);
    return e.body.environment.id as string;
  };
  const adminEnv = await mkEnv("Staging admin", [{ name: "admin", baseUrl: "https://admin-staging.shop.example.test", loginPath: "/login", account: "admin" }], [["admin", "ADMIN"]]);
  const bizEnv = await mkEnv("Staging business", [{ name: "business", baseUrl: "https://business-staging.shop.example.test", loginPath: "/auth/login" }], [["owner", "OWNER"], ["admin", "ADMIN"]]);
  const connectBody = (extra: object) => ({ installationId: 5005, repo: "acct-5005/shop-web", environmentId: null, environmentIds: [adminEnv, bizEnv], ...extra });
  // Check names end up inside the workflow file: quotes and expressions are refused
  for (const bad of ["x' || 'y", "${{ secrets.X }}", "a\nb", "a\"b"]) {
    const r = await api.call("POST", p("/github/connect"), { token: u.token, body: connectBody({ deployChecks: bad }) });
    assert.equal(r.status, 400, bad);
  }
  // Runner labels end up in runs-on: anything but plain labels is refused
  for (const bad of ["self-hosted, ${{ github.actor }}", "a b", "x]", "1,2,3,4,5,6", "a\nb"]) {
    const r = await api.call("POST", p("/github/connect"), { token: u.token, body: connectBody({ runnerLabels: bad }) });
    assert.equal(r.status, 400, bad);
  }
  // An API project tests one environment
  const apiProject = await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Shop API", stack: "node-express" } });
  const two = await api.call("POST", `/orgs/${u.orgId}/projects/${apiProject.body.project.id}/github/connect`, { token: u.token, body: { installationId: 5005, repo: "acct-5005/shop-web", environmentId: null, environmentIds: [adminEnv, bizEnv] } });
  assert.equal(two.status, 404, "the environments belong to the frontend project");
  assert.equal(repo.secrets.size, 0);

  const res = await api.call("POST", p("/github/connect"), { token: u.token, body: connectBody({ deployChecks: "Workers Builds: shop-*-staging", runnerLabels: "self-hosted, veriq" }) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.baseBranch, "staging");
  assert.match(repo.secrets.get("QA_PLATFORM_API_KEY")!, /^qak_/);
  assert.equal(repo.variables.size, 0, "a frontend gets no QA_STAGING_URL: its URLs are the dashboards in qa.config.ts");

  const files = repo.branches.get("veriq/setup")!;
  const workflow = files.get(".github/workflows/qa.yml")!, config = files.get("qa.config.ts")!;
  assert.ok(workflow.includes(`wait-for-checks: "\${{ github.event_name == 'push' && 'Workers Builds: shop-*-staging' || '' }}"`), workflow);
  assert.ok(workflow.includes("  checks: read") && workflow.includes('install-browser: "true"') && workflow.includes('wait-timeout: "1800"') && workflow.includes("branches: [staging]"));
  // One staging job per environment: runs are recorded under it, and each uses its own accounts
  assert.ok(workflow.includes(`environment: [${adminEnv}, ${bizEnv}]`) && workflow.includes("QA_PLATFORM_ENV: ${{ matrix.environment }}") && workflow.includes("group: qa-staging-${{ matrix.environment }}"), workflow);
  assert.ok(!workflow.includes(`QA_PLATFORM_ENV: ${adminEnv}`), "no single environment for the whole workflow");
  // Staging and nightly on the team's own runner (a fixed IP its bot protection allows); pull requests on GitHub's
  assert.deepEqual(workflow.match(/^ {4}runs-on: .*$/gm), ["    runs-on: ubuntu-latest", "    runs-on: [self-hosted, veriq]"], workflow);
  assert.ok(!workflow.includes("wait-for-deploy") && !workflow.includes("base-url") && !workflow.includes("QA_STAGING_URL"), "no backend health wait, no API URL");
  assert.ok(config.includes("backend: false") && config.includes('staging: ["web-crawl", "web-a11y", "web-caching"]') && config.includes('pr: ["secrets"]'));
  assert.ok(config.includes(`{ name: "admin", baseUrl: "https://admin-staging.shop.example.test", loginPath: "/login", account: "admin", environment: "${adminEnv}" }`), config);
  // An app without its own account logs in with the first account of its own environment
  assert.ok(config.includes(`{ name: "business", baseUrl: "https://business-staging.shop.example.test", loginPath: "/auth/login", account: "owner", environment: "${bizEnv}" }`));
  assert.ok(config.includes("app.environment === process.env.QA_PLATFORM_ENV"));
  assert.equal(config.match(/^ {4}admin: \{/gm)?.length, 1, "an account name shared by two environments is listed once");
  assert.ok(config.includes("owner: { identifier: process.env.QA_OWNER_ID") && !/routesIndex|route-auth|api-smoke|tenantIsolation/.test(config), "accounts kept; nothing about backend routes");
  // The key reads each environment's accounts
  const key = repo.secrets.get("QA_PLATFORM_API_KEY")!;
  assert.deepEqual((await runnerCreds(key, adminEnv)).body.credentials.map((c: any) => c.name), ["admin"]);
  assert.deepEqual((await runnerCreds(key, bizEnv)).body.credentials.map((c: any) => c.name).sort(), ["admin", "owner"]);
  const text = repo.pulls[0].body;
  assert.ok(text.includes("scans every pull request for committed secrets") && text.includes("(`Workers Builds: shop-*-staging`)") && text.includes("opens the dashboards of Staging admin and Staging business") && text.includes("the staging dashboards and the test account each one logs in with"));
  assert.ok(!text.includes("QA_STAGING_URL") && !text.includes("reads your routes"));
});

test("an app that isn't hosted: the setup pull request starts it in GitHub; the environment must point there", async () => {
  const u = await signup(api, "gh-solo");
  const projectId = (await api.call("POST", `/orgs/${u.orgId}/projects`, { token: u.token, body: { name: "Solo API", stack: "node-express" } })).body.project.id as string;
  const p = (path: string) => `/orgs/${u.orgId}/projects/${projectId}${path}`;
  assert.equal((await link({ ...u, projectId }, "code-solo", [6006])).complete.status, 200);
  const repo = gh.repo("acct-6006/solo-api", 6006);
  repo.branches.set("main", new Map());
  const mk = async (name: string, apiBaseUrl: string) => (await api.call("POST", p("/environments"), { token: u.token, body: { name, apiBaseUrl } })).body.environment.id as string;
  const hosted = await mk("Staging", "https://staging.solo.example.test");
  const local = await mk("GitHub", "http://127.0.0.1:3000");
  const listed = (await api.call("GET", p("/environments"), { token: u.token })).body.environments;
  assert.deepEqual(listed.map((e: any) => [e.name, e.runsInGitHub]), [["Staging", false], ["GitHub", true]], "the dashboard is told which environment runs in GitHub");
  assert.equal((await api.call("POST", p(`/environments/${local}/credentials`), { token: u.token, body: { name: "userA", role: "USER", identifier: "a@solo.test", secret: "pw-123456" } })).status, 201);
  const app = { start: "npm start", port: 3000, seed: "npm run seed", databases: ["postgres"], secrets: ["JWT_SECRET"] };
  const body = (extra: object) => ({ installationId: 6006, repo: "acct-6006/solo-api", environmentId: local, stagingBranch: "main", app, ...extra });

  // The environment must point into GitHub's runner, on the app's port; commands stay plain text
  const away = await api.call("POST", p("/github/connect"), { token: u.token, body: body({ environmentId: hosted }) });
  assert.equal(away.status, 400); assert.match(away.body.error.message, /Staging points to https:\/\/staging\.solo\.example\.test\. When the app runs in GitHub, its URLs are http:\/\/127\.0\.0\.1:3000/);
  const port = await api.call("POST", p("/github/connect"), { token: u.token, body: body({ app: { ...app, port: 4000 } }) });
  assert.equal(port.status, 400); assert.match(port.body.error.message, /GitHub uses http:\/\/127\.0\.0\.1:3000, but the app is started on port 4000/);
  for (const bad of [{ start: "npm start ${{ secrets.X }}" }, { seed: "a\nb" }, { secrets: ["GITHUB_TOKEN"] }, { databases: ["cassandra"] }, { language: "ruby" }, { env: { PORT: "1" } }, { port: 0 }, { extra: 1 }]) {
    const r = await api.call("POST", p("/github/connect"), { token: u.token, body: body({ app: { ...app, ...bad } }) });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.deepEqual({ secrets: repo.secrets.size, pulls: repo.pulls.length }, { secrets: 0, pulls: 0 }, "nothing was set up by the refused requests");

  const res = await api.call("POST", p("/github/connect"), { token: u.token, body: body({}) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.baseBranch, "main");
  assert.match(repo.secrets.get("QA_PLATFORM_API_KEY")!, /^qak_/);
  assert.equal(repo.variables.size, 0, "no QA_STAGING_URL: the app runs on 127.0.0.1 in the job");
  const files = repo.branches.get("veriq/setup")!;
  const workflow = files.get(".github/workflows/qa.yml")!;
  assert.ok(workflow.includes("  app:\n") && !workflow.includes("  pr:\n") && !workflow.includes("  staging:\n"), workflow);
  assert.ok(workflow.includes('app-start: "npm start"') && workflow.includes('app-seed: "npm run seed"') && workflow.includes("base-url: http://127.0.0.1:3000") && workflow.includes(`QA_PLATFORM_ENV: ${local}`));
  assert.ok(workflow.includes("image: postgres:16") && workflow.includes("JWT_SECRET: ${{ secrets.JWT_SECRET }}") && workflow.includes('platform-accounts: "true"'));
  const text = repo.pulls[0].body;
  assert.ok(text.includes("your app isn't hosted yet, so every run starts it inside GitHub (`npm start` on port 3000, with a fresh PostgreSQL, filled by `npm run seed`)"), text);
  assert.ok(text.includes("Add these repository secrets before merging") && text.includes("`JWT_SECRET`") && text.includes("create them in your seed command"));
  assert.ok(!text.includes("QA_STAGING_URL") && !text.includes("Cloudflare") && !text.includes("deployed"), text);

  // VeriQ's server can't reach 127.0.0.1: hosted runs say why instead of trying
  const status = await api.call("GET", p("/hosted"), { token: u.token });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  const env = status.body.environments.find((e: any) => e.id === local);
  assert.equal(env.canRun, false);
  assert.deepEqual(env.reasons, ["GitHub runs inside GitHub (http://127.0.0.1:3000): its tests run in GitHub Actions on every pull request, push and night, not from here. No domain verification is needed."]);
  assert.match(status.body.environments.find((e: any) => e.id === hosted).reasons[0], /^Verify the domain of Staging first/, "a hosted environment still needs verification for runs from VeriQ");
});

test("detect: VeriQ reads the repository and suggests the setup, read-only, for owners and admins", async () => {
  const u = await owner();
  const p = (path: string) => `/orgs/${u.orgId}/projects/${u.projectId}${path}`;
  assert.equal((await link(u, "code-detect", [7007])).complete.status, 200);
  const repo = gh.repo("acct-7007/shop", 7007);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "shop", scripts: { build: "tsc", start: "node dist/server.js", "db:migrate": "knex migrate:latest", "db:seed": "knex seed:run" }, dependencies: { express: "4", pg: "8", knex: "3" } }),
    "src/server.ts": "app.listen(process.env.PORT || 4000);",
    "src/routes.ts": "router.get('/api/health', ok)",
    ".env.example": "DATABASE_URL=\nSTRIPE_SECRET_KEY=\n",
    "logo.png": "\u0000PNG binary",
    // Binary (NUL bytes): never read as text, so its "port" is not taken
    "src/main.ts": "\u0000\u0001 app.listen(9999)",
  };
  for (const [k, v] of Object.entries(files)) repo.main.set(k, v);
  repo.branches.set("develop", new Map([["package.json", JSON.stringify({ name: "web", scripts: { build: "vite build" }, devDependencies: { vite: "5" } })], ["src/App.tsx", "<Route path=\"/signin\" />"]]));
  const before = gh.seen.length;

  const res = await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: "acct-7007/shop" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ref, "main", "the default branch when none is given");
  assert.equal(res.body.apps.length, 1);
  const a = res.body.apps[0];
  assert.deepEqual({ framework: a.framework, stack: a.stack, start: a.start, build: a.build, migrate: a.migrate, seed: a.seed, port: a.port, readyPath: a.readyPath, databases: a.databases, secretHints: a.secretHints },
    { framework: "Express", stack: "node-express", start: "npm run start", build: "npm run build", migrate: "npm run db:migrate", seed: "npm run db:seed", port: 4000, readyPath: "/api/health", databases: ["postgres"], secretHints: ["STRIPE_SECRET_KEY"] });
  assert.equal(a.evidence.port, "src/server.ts:1");
  assert.ok(!JSON.stringify(res.body).includes("app.listen"), "no file content comes back, only what was found and where");
  const calls = gh.seen.slice(before).map((s) => s.split(" ").slice(0, 2).join(" "));
  assert.ok(calls.every((c) => c.startsWith("GET ") || c.startsWith("POST /app/installations/")), `read-only on GitHub: ${calls.filter((c) => !c.startsWith("GET "))}`);
  assert.ok(!calls.some((c) => c.includes("logo.png")), "files the detection doesn't need are not read");
  assert.equal(repo.pulls.length + repo.secrets.size + repo.branches.size, 1, "nothing was created on GitHub");

  const dev = await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: "acct-7007/shop", ref: "develop" } });
  assert.deepEqual(dev.body.apps.map((x: any) => [x.framework, x.loginPath]), [["Vite", "/signin"]]);
  assert.equal((await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: "acct-7007/shop", ref: "nope" } })).status, 404);

  gh.repo("acct-7007/empty", 7007, { empty: true });
  const empty = await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: "acct-7007/empty" } });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.apps, []);
  assert.match(empty.body.notes[0], /No package.json, composer.json or Python project file/);

  // Like the repository list: an admin may read the setup, a developer or viewer may not; another org's installation is not reachable
  const ad = await addMember(api, u, "admin");
  assert.equal((await api.call("POST", p("/github/detect"), { token: ad.token, body: { installationId: 7007, repo: "acct-7007/shop" } })).status, 200);
  for (const role of ["developer", "viewer"] as const) {
    const m = await addMember(api, u, role);
    assert.equal((await api.call("POST", p("/github/detect"), { token: m.token, body: { installationId: 7007, repo: "acct-7007/shop" } })).status, 403, role);
  }
  const other = await owner();
  assert.equal((await api.call("POST", `/orgs/${other.orgId}/projects/${other.projectId}/github/detect`, { token: other.token, body: { installationId: 7007, repo: "acct-7007/shop" } })).status, 404);
  assert.equal((await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: "acct-7007/not-shared" } })).status, 404);
  // "." and ".." would walk out of /repos/… in GitHub's API URL
  for (const bad of ["../etc", "acct-7007/..", "./x", "acct-7007/."]) {
    assert.equal((await api.call("POST", p("/github/detect"), { token: u.token, body: { installationId: 7007, repo: bad } })).status, 400, bad);
    assert.equal((await api.call("POST", p("/github/connect"), { token: u.token, body: { installationId: 7007, repo: bad, environmentId: null } })).status, 400, bad);
  }
});

test("uninstall webhook: signature required, installation forgotten everywhere", async () => {
  const u = await owner();
  assert.equal((await link(u, "code-d", [4004])).complete.status, 200);
  gh.repo("acct-4004/svc", 4004);
  assert.equal((await api.call("POST", `/orgs/${u.orgId}/projects/${u.projectId}/github/connect`, { token: u.token, body: { installationId: 4004, repo: "acct-4004/svc", environmentId: null } })).status, 201);

  const hook = (payload: unknown, sign = true, event = "installation") => {
    const raw = Buffer.from(JSON.stringify(payload));
    const sig = `sha256=${crypto.createHmac("sha256", sign ? WEBHOOK_SECRET : "wrong-secret-value").update(raw).digest("hex")}`;
    return fetch(`${api.url}/api/v1/github/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": sig }, body: raw });
  };
  assert.equal((await hook({ action: "deleted", installation: { id: 4004 } }, false)).status, 401);
  const ignored = await hook({ action: "opened" }, true, "pull_request");
  assert.deepEqual(await ignored.json(), { ok: true, ignored: true });
  const removed = await hook({ action: "deleted", installation: { id: 4004 } });
  assert.deepEqual(await removed.json(), { ok: true, removed: 1 });
  assert.equal((await api.call("GET", `/orgs/${u.orgId}/github`, { token: u.token })).body.installations.length, 0);
  assert.equal((await api.call("GET", `/orgs/${u.orgId}/projects/${u.projectId}/github`, { token: u.token })).body.connection.installationId, null);
  // Unlinking by hand works too
  assert.equal((await link(u, "code-e", [5005])).complete.status, 200);
  assert.equal((await api.call("DELETE", `/orgs/${u.orgId}/github/installations/5005`, { token: u.token })).status, 204);
  assert.equal((await api.call("DELETE", `/orgs/${u.orgId}/github/installations/5005`, { token: u.token })).status, 404);
});

test("GitHub disabled: status says so and every action explains why", async () => {
  const off = await startApi();
  try {
    const u = await signup(off, "gh-off");
    const status = await off.call("GET", `/orgs/${u.orgId}/github`, { token: u.token });
    assert.deepEqual(status.body, { enabled: false, slug: null, githubUrl: "https://github.com", installations: [] });
    const start = await off.call("POST", `/orgs/${u.orgId}/github/start`, { token: u.token, body: {} });
    assert.equal(start.status, 404); assert.match(JSON.stringify(start.body), /isn't set up on this server/);
  } finally { await off.close(); }
});
