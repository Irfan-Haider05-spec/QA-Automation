/**
 * Phase 4 checks: calls to other services, scheduled jobs, error tracking, logs, least privilege,
 * branch protection and reviews, versions and changelog, infrastructure in code, DNS, and account
 * deletion and data export.
 *
 * Code rules run on fixture projects in Node.js, Python and PHP. repo-protection and
 * release-hygiene talk to a fake GitHub API (GITHUB_API_URL), dns-health to a small DNS server
 * and an RDAP server started here. The database part of least-privilege runs on PGlite, and on
 * PostgreSQL and MySQL/MariaDB when QA_TEST_PG_URL / QA_TEST_MYSQL_URL are set.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import dgram from "node:dgram";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { loadConfig } from "../src/core/config.js";
import type { RunContext } from "../src/core/context.js";
import { HttpClient } from "../src/core/http.js";
import { runPlugins } from "../src/core/runner.js";
import type { PluginResult, QaPlugin, RouteInfo } from "../src/core/types.js";
import { blankComments, type CodeFile } from "../src/core/code-scan.js";
import { outboundCallsPlugin, scanCalls, scanRetries } from "../src/plugins/outbound-calls.js";
import { cronMonitoringPlugin } from "../src/plugins/cron-monitoring.js";
import { errorTrackingPlugin } from "../src/plugins/error-tracking.js";
import { structuredLogsPlugin } from "../src/plugins/structured-logs.js";
import { leastPrivilegePlugin } from "../src/plugins/least-privilege.js";
import { repoProtectionPlugin } from "../src/plugins/repo-protection.js";
import { releaseHygienePlugin } from "../src/plugins/release-hygiene.js";
import { infraCodePlugin } from "../src/plugins/infra-code.js";
import { dnsHealthPlugin, registeredDomain } from "../src/plugins/dns-health.js";
import { privacyRightsPlugin } from "../src/plugins/privacy-rights.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "veriq-phase4-"));
let base: RunContext;
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const project = (name: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) write(`${name}/${f}`, t); return path.join(root, name); };
const run = async (p: QaPlugin, c: RunContext) => (await runPlugins([p], c))[0];
const titles = (r: PluginResult) => r.findings.map((f) => `${f.severity} ${f.title}`).sort();
const file = (rel: string, text: string): CodeFile => { const lang = rel.endsWith(".py") ? "py" : rel.endsWith(".php") ? "php" : "js"; return { rel, lang, text: blankComments(text, lang) }; };

function ctx(o: { dir?: string; configDir?: string; settings?: Record<string, unknown>; routes?: RouteInfo[]; baseUrl?: string; noBackend?: boolean } = {}): RunContext {
  const config = structuredClone(base.config);
  config.backend = { ...config.backend, dir: o.dir ?? path.join(root, "empty"), none: o.noBackend ?? false };
  config.pluginSettings = o.settings ?? {};
  config.target = { ...config.target, pathParams: {}, baseUrl: o.baseUrl ?? "" };
  config.web = { ...config.web, apps: [] };
  return { ...base, config, configDir: o.configDir ?? o.dir ?? path.join(root, "empty"), routes: o.routes ?? [], targetRoutes: o.routes ?? [],
    http: o.baseUrl ? new HttpClient(o.baseUrl, 60_000, 10_000) : undefined, auth: { header: async () => ({}), accountForRoles: () => undefined, secretValues: () => [] } } as unknown as RunContext;
}
const route = (method: string, p: string): RouteInfo => ({ method, path: p, apiPath: p, module: "x", authRequired: true, roles: [], multipart: false, middlewares: [], source: { file: "x", line: 1 }, order: 0, routerFile: "x" } as RouteInfo);
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

before(async () => {
  const { config } = await loadConfig("test/fixture.config.ts", {});
  base = { config, configDir: root, outDir: path.join(root, "out"), suite: "local", routes: [], targetRoutes: [], selectedPlugins: [], changedFiles: null, updateVisual: false, log: { info() {}, warn() {}, debug() {} } } as unknown as RunContext;
  fs.mkdirSync(path.join(root, "empty"), { recursive: true });
  for (const k of ["QA_DB_URL", "DATABASE_URL", "GITHUB_REPOSITORY", "GITHUB_TOKEN", "QA_GITHUB_TOKEN", "GITHUB_API_URL", "QA_FRESH_DB"]) delete process.env[k];
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// ─────────────────────────── calls to other services ───────────────────────────

test("time limits: calls without one are found in Node.js, Python and PHP; calls with one, defaults and clients that have their own pass", () => {
  const calls = scanCalls([
    file("a.ts", `import axios from "axios";\nexport const a = () => axios.get(url);\nexport const b = () => axios.get(url, { timeout: 5000 });\nconst api = axios.create({ baseURL: x });\nconst ok = axios.create({ timeout: 3000 });\nexport const c = () => fetch(url);\nexport const d = () => fetch(url, { signal: AbortSignal.timeout(5000) });\nimport https from "https";\nhttps.get(url, (r) => r);\n// axios.get(commented)`),
    file("b.ts", `import got from "got";\nawait got(url);\nawait got.post(url, { timeout: { request: 1000 } });`),
    file("c.py", `import requests, urllib.request\nrequests.get(url)\nrequests.post(url, json=x, timeout=10)\ns = requests.Session()\ns.get(url)\nurllib.request.urlopen(url)\nurllib.request.urlopen(url, timeout=5)\nhttpx.get(url)\nhttpx.get(url, timeout=None)`),
    file("d.php", `<?php\nuse GuzzleHttp\\Client;\n$c = new Client(['base_uri' => $u]);\n$ok = new Client(['timeout' => 10]);\n$h = curl_init($u);\nHttp::get($u);`),
  ]);
  assert.deepEqual(calls.filter((c) => !c.limited).map((c) => `${c.file}:${c.line} ${c.client} ${c.severity}`), [
    "a.ts:2 axios medium", "a.ts:4 axios instance medium", "a.ts:6 fetch low", "a.ts:9 https.get medium",
    "b.ts:2 got medium",
    "c.py:2 requests medium", "c.py:5 requests Session medium", "c.py:6 urlopen medium", "c.py:9 httpx medium",
    "d.php:3 Guzzle medium", "d.php:5 curl medium",
  ]);
  assert.equal(scanCalls([file("e.ts", `import axios from "axios";\naxios.defaults.timeout = 8000;\naxios.get(u);`)]).filter((c) => !c.limited).length, 0, "a default time limit covers the calls");
});

test("retries: growing waits pass; fixed pace is found in each language; a retry loop that sleeps a constant is found", () => {
  const r = scanRetries([
    file("a.ts", `import axiosRetry from "axios-retry";\naxiosRetry(axios, { retries: 3, retryDelay: axiosRetry.exponentialDelay });\naxiosRetry(other, { retries: 3 });`),
    file("b.py", `from tenacity import retry, wait_exponential, stop_after_attempt\n@retry(wait=wait_exponential(multiplier=1), stop=stop_after_attempt(3))\ndef a(): pass\n@retry(stop=stop_after_attempt(3))\ndef b(): pass\nadapter = HTTPAdapter(max_retries=Retry(total=3, backoff_factor=0.5))  # requests.adapters`),
    file("c.php", `<?php\nHttp::retry(3, 100)->get($u);\nHttp::retry([100, 400, 1600])->get($u);\nHttp::retry(3, fn ($attempt) => $attempt * 100)->get($u);`),
    file("e.ts", `const re = /\\bConstantBackoff\\b/;\nretry(handleAll, { backoff: new ConstantBackoff(50) });`),
    file("d.ts", `for (let attempt = 0; attempt < 5; attempt++) {\n  try { return await fetch(url); } catch { await new Promise((r) => setTimeout(r, 1000)); }\n}\nfor (let attempt = 0; attempt < 5; attempt++) {\n  try { return await fetch(url); } catch { await new Promise((r) => setTimeout(r, 2 ** attempt * 100)); }\n}`),
  ]).map((x) => `${x.file}:${x.line} ${x.how} ${x.growing ? "grows" : "fixed"}`);
  assert.deepEqual(r, ["a.ts:2 axios-retry grows", "a.ts:3 axios-retry fixed", "b.py:2 tenacity grows", "b.py:4 tenacity fixed", "b.py:6 urllib3 Retry grows",
    "c.php:2 Laravel Http retry fixed", "c.php:3 Laravel Http retry grows", "c.php:4 Laravel Http retry grows", "e.ts:2 cockatiel ConstantBackoff fixed", "d.ts:1 a retry loop fixed", "d.ts:4 a retry loop grows"]);
});

test("outbound-calls: one finding per file and client, readiness for both items; no retries is low; no calls skips", async () => {
  const dir = project("calls", { "package.json": "{}", "src/pay.ts": `import axios from "axios";\nexport const a = () => axios.post(u);\nexport const b = () => axios.get(u);`, "src/ok.ts": `export const c = () => fetch(u, { signal: AbortSignal.timeout(3000) });` });
  const r = await run(outboundCallsPlugin, ctx({ dir }));
  assert.deepEqual(titles(r), ["low Failed outside calls are never retried", "medium src/pay.ts: 2 axios calls without a time limit"]);
  assert.match(r.findings.find((f) => f.title.includes("axios"))!.detail!, /Lines 2, 3/);
  assert.deepEqual(r.readiness, { timeouts: 1, retries: 1 });
  const none = await run(outboundCallsPlugin, ctx({ dir: project("nocalls", { "a.ts": "export const x = 1;" }) }));
  assert.equal(none.status, "skipped");
});

// ─────────────────────────── scheduled jobs ───────────────────────────

test("cron-monitoring: jobs in Node.js, Python, PHP, crontab and Kubernetes; check-ins recognised; a global instrumentation covers its jobs", async () => {
  const dir = project("cron", {
    "src/jobs.ts": `import cron from "node-cron";\ncron.schedule("0 * * * *", cleanup);\ncron.schedule("*/5 * * * *", async () => {\n  await sync();\n  await fetch(process.env.HEARTBEAT_URL!);\n});`,
    "src/nest.ts": `@Cron("0 3 * * *")\nasync nightly() { await this.report(); }`,
    "app/tasks.py": `app.conf.beat_schedule = {\n  'expire': {'task': 'shop.expire', 'schedule': 300},\n}\nsentry_sdk.init(dsn=x, integrations=[CeleryIntegration(monitor_beat_tasks=True)])`,
    "app/Console/Kernel.php": `<?php\n$schedule->command('points:expire')->daily();\n$schedule->command('reports:send')->hourly()->pingOnSuccess(env('HC_URL'));`,
    "deploy/crontab": "0 2 * * * /app/backup.sh\n30 2 * * * /app/backup.sh && curl -fsS https://hc-ping.com/abc\n",
    "k8s/jobs.yaml": "apiVersion: batch/v1\nkind: CronJob\nmetadata:\n  name: purge\nspec:\n  schedule: \"0 4 * * *\"\n",
  });
  const r = await run(cronMonitoringPlugin, ctx({ dir }));
  assert.deepEqual(titles(r), ["medium app/Console/Kernel.php: 1 scheduled job with no check-in", "medium deploy/crontab: 1 scheduled job with no check-in", "medium k8s/jobs.yaml: 1 scheduled job with no check-in",
    "medium src/jobs.ts: 1 scheduled job with no check-in", "medium src/nest.ts: 1 scheduled job with no check-in"]);
  assert.match(r.findings.find((f) => f.title.startsWith("src/jobs.ts"))!.detail!, /line 2: node-cron \(0 \* \* \* \*\)/);
  assert.ok(r.cases!.some((c) => c.name === "app/tasks.py: 1 job(s), 1 with a check-in" && c.status === "passed"), JSON.stringify(r.cases));
  assert.equal(r.readiness?.["cron-monitoring"], 6);
  const covered = await run(cronMonitoringPlugin, ctx({ dir: project("cron2", { "a.ts": `import * as Sentry from "@sentry/node";\nimport cron from "node-cron";\nconst c = Sentry.cron.instrumentNodeCron(cron);\nc.schedule("0 * * * *", job, { name: "job" });` }) }));
  assert.equal(covered.status, "passed", JSON.stringify(covered.cases));
});

// ─────────────────────────── error tracking ───────────────────────────

test("error-tracking: none, installed but not started, Express and NestJS without Sentry's handler, no release, sampled errors; a full setup passes", async () => {
  const t = async (name: string, files: Record<string, string>) => titles(await run(errorTrackingPlugin, ctx({ dir: project(`et-${name}`, files) })));
  assert.deepEqual(await t("none", { "package.json": JSON.stringify({ dependencies: { express: "4" } }), "a.ts": "app.listen(3000);" }), ["medium Crashes don't reach an error tracker"]);
  assert.deepEqual(await t("idle", { "package.json": JSON.stringify({ dependencies: { "@sentry/node": "8" } }), "a.ts": "x();" }), ["medium Sentry is installed but never started"]);
  assert.deepEqual(await t("express", { "package.json": JSON.stringify({ dependencies: { "@sentry/node": "8", express: "4" } }), "a.ts": `import * as Sentry from "@sentry/node";\nSentry.init({ dsn: process.env.SENTRY_DSN, sampleRate: 0.25 });\nimport express from "express";` }),
    ["low Errors aren't tied to a release", "low Only 25% of errors are sent", "medium Express answers errors before Sentry sees them"]);
  assert.deepEqual(await t("nest", { "package.json": JSON.stringify({ dependencies: { "@sentry/nestjs": "8", "@nestjs/core": "10" } }), "main.ts": `Sentry.init({ dsn: x, release: process.env.GIT_SHA });` }), ["medium NestJS answers errors before Sentry sees them"]);
  assert.deepEqual(await t("good", { "package.json": JSON.stringify({ dependencies: { "@sentry/node": "8", express: "4" } }), "a.ts": `Sentry.init({ dsn: process.env.SENTRY_DSN, release: process.env.SENTRY_RELEASE });\nimport express from "express";\nSentry.setupExpressErrorHandler(app);` }), []);
  assert.deepEqual(await t("py", { "requirements.txt": "sentry-sdk[django]==2.1\nDjango==5\n", "settings.py": `sentry_sdk.init(dsn=os.environ["SENTRY_DSN"], release=os.environ.get("GIT_SHA"))` }), []);
  assert.deepEqual(await t("laravel", { "composer.json": JSON.stringify({ require: { "sentry/sentry-laravel": "^4", "laravel/framework": "^11" } }), "bootstrap/app.php": "<?php return Application::configure()->withExceptions(function ($e) {})->create();", ".env.example": "SENTRY_LARAVEL_DSN=\nSENTRY_RELEASE=" }),
    ["medium Laravel's exception handler doesn't pass errors to Sentry"]);
});

// ─────────────────────────── logs ───────────────────────────

test("structured-logs: plain-text and missing loggers, console calls, request ids in code or in the response", async () => {
  const t = async (name: string, files: Record<string, string>, baseUrl?: string) => run(structuredLogsPlugin, ctx({ dir: project(`log-${name}`, files), baseUrl }));
  assert.deepEqual(titles(await t("none", { "package.json": "{}", "a.ts": "console.log('started');" })), ["medium A request can't be followed through the logs", "medium The backend has no logger: it prints"]);
  assert.deepEqual(titles(await t("winston", { "package.json": JSON.stringify({ dependencies: { winston: "3" } }), "log.ts": "createLogger({ format: format.simple() });\napp.use((req, res, next) => { req.id = req.headers['x-request-id']; next(); });" })), ["medium Logs are plain text (winston)"]);
  assert.deepEqual(titles(await t("pino", { "package.json": JSON.stringify({ dependencies: { pino: "9", "pino-http": "10" } }), "log.ts": "app.use(pinoHttp());" })), []);
  // JSON lines the app writes itself are structured logs
  assert.deepEqual(titles(await t("lines", { "package.json": "{}", "observe.ts": "res.setHeader('x-request-id', id);\nconsole.log(JSON.stringify({ time, level, requestId: id }));" })), []);
  assert.deepEqual(titles(await t("py", { "requirements.txt": "python-json-logger\n", "log.py": "import logging\nfrom pythonjsonlogger import jsonlogger\nh.setFormatter(jsonlogger.JsonFormatter())" })), ["medium A request can't be followed through the logs"]);
  assert.deepEqual(titles(await t("php", { "composer.json": JSON.stringify({ require: { "laravel/framework": "^11" } }), "config/logging.php": "<?php return ['channels' => ['stack' => ['driver' => 'stack']]];", "app/x.php": "<?php Log::info('x');" })),
    ["medium A request can't be followed through the logs", "medium Logs are plain text (Laravel (Monolog))"]);
  // A response that carries a request id is evidence the app has one
  const server = http.createServer((req, res) => res.writeHead(200, { "x-request-id": String(req.headers["x-request-id"] ?? "generated") }).end("ok"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const r = await t("live", { "package.json": JSON.stringify({ dependencies: { pino: "9" } }), "a.ts": "logger.info('x');" }, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.deepEqual(titles(r), []);
    assert.match(r.cases![0].name, /live: responses carry x-request-id \(the id VeriQ sent\)/);
  } finally { server.close(); }
});

// ─────────────────────────── least privilege ───────────────────────────

test("least-privilege: wildcard IAM, managed admin policies, GCP and Azure roles, cluster-admin, workflow tokens, pull_request_target and root containers", async () => {
  const dir = project("lp", {
    "infra/iam.tf": `resource "aws_iam_policy" "app" {\n  policy = jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }] })\n}\nresource "aws_iam_role_policy_attachment" "a" { policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess" }\ndata "aws_iam_policy_document" "s3" {\n  statement {\n    actions = ["s3:*"]\n    resources = ["*"]\n  }\n}\nresource "google_project_iam_member" "m" {\n  role = "roles/editor"\n  member = "serviceAccount:x"\n}\nresource "azurerm_role_assignment" "r" { role_definition_name = "Contributor" }`,
    "infra/deny.json": JSON.stringify({ Statement: [{ Effect: "Deny", Action: "*", Resource: "*" }] }),
    "k8s/rbac.yaml": "kind: ClusterRoleBinding\nmetadata:\n  name: app\nroleRef:\n  kind: ClusterRole\n  name: cluster-admin\n---\nkind: Role\nrules:\n  - verbs: [\"*\"]\n    resources: [\"*\"]\n",
    ".github/workflows/ci.yml": "on: push\npermissions: write-all\njobs: {}\n",
    ".github/workflows/open.yml": "on: push\njobs: {}\n",
    ".github/workflows/pr.yml": "on:\n  pull_request_target:\npermissions:\n  contents: read\njobs:\n  t:\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n",
    ".github/workflows/fine.yml": "on: push\npermissions:\n  contents: read\njobs: {}\n",
    "Dockerfile": "FROM node:22\nCOPY . .\nCMD [\"node\", \"main.js\"]\n",
    "api/Dockerfile": "FROM node:22 AS build\nRUN npm ci\nFROM node:22-slim\nUSER node\nCMD [\"node\", \"main.js\"]\n",
  });
  const r = await run(leastPrivilegePlugin, ctx({ dir, configDir: dir }));
  assert.deepEqual(titles(r), [
    "high .github/workflows/pr.yml: pull_request_target runs the pull request's code with write access",
    "high infra/iam.tf: AdministratorAccess is attached",
    "high infra/iam.tf: a policy allows every action on every resource",
    "high infra/iam.tf: roles/editor is granted",
    "high k8s/rbac.yaml: a binding grants cluster-admin",
    "high k8s/rbac.yaml: a role allows every verb on every resource",
    "low .github/workflows/open.yml: the workflow doesn't limit its token",
    "low Dockerfile: the container runs as root",
    "medium .github/workflows/ci.yml: the workflow's token can write everywhere",
    "medium infra/iam.tf: a policy allows s3:* on every resource",
    "medium infra/iam.tf: the Contributor role is assigned",
  ]);
  assert.ok(r.findings.every((f) => f.readiness?.[0] === "least-privilege"));
});

test("least-privilege: the database user — an administrator is found on PGlite; a throwaway database is not judged", async () => {
  const dir = path.join(root, "lpdb"); fs.mkdirSync(dir, { recursive: true });
  const lite = new PGlite(path.join(root, "lp-pglite")); await lite.exec("CREATE TABLE t (id int)"); await lite.close();
  const r = await withEnv({ QA_DB_URL: `pglite://${path.join(root, "lp-pglite")}` }, () => run(leastPrivilegePlugin, ctx({ dir, configDir: dir })));
  assert.deepEqual(titles(r), ["medium The database user VeriQ was given is an administrator"]);
  assert.match(r.findings[0].detail!, /superuser/);
  const fresh = await withEnv({ QA_DB_URL: `pglite://${path.join(root, "lp-pglite")}`, QA_FRESH_DB: "true" }, () => run(leastPrivilegePlugin, ctx({ dir, configDir: dir })));
  assert.deepEqual(titles(fresh), []);
});

for (const [name, envName] of [["PostgreSQL", "QA_TEST_PG_URL"], ["MySQL/MariaDB", "QA_TEST_MYSQL_URL"]] as const) {
  test(`least-privilege on ${name}: an administrator is found, a read-only user passes`, { skip: process.env[envName] ? false : `set ${envName}` }, async () => {
    const dir = path.join(root, "lpdb"); fs.mkdirSync(dir, { recursive: true });
    const admin = await withEnv({ QA_DB_URL: process.env[envName] }, () => run(leastPrivilegePlugin, ctx({ dir, configDir: dir })));
    assert.deepEqual(titles(admin), ["medium The database user VeriQ was given is an administrator"]);
    let ro: string, drop: () => Promise<void>;
    if (name === "PostgreSQL") {
      const pg = (await import("pg")).default;
      const c = new pg.Client({ connectionString: process.env[envName] }); await c.connect();
      await c.query("DROP ROLE IF EXISTS veriq_p4_ro"); await c.query("CREATE ROLE veriq_p4_ro LOGIN PASSWORD 'ro-pw-1'");
      const u = new URL(process.env[envName]!); u.username = "veriq_p4_ro"; u.password = "ro-pw-1"; ro = u.toString();
      drop = async () => { await c.query("DROP ROLE IF EXISTS veriq_p4_ro"); await c.end(); };
    } else {
      const mysql = await import("mysql2/promise" as string);
      const c = await mysql.createConnection({ uri: process.env[envName] });
      await c.query("DROP USER IF EXISTS 'veriq_p4_ro'@'%'"); await c.query("CREATE USER 'veriq_p4_ro'@'%' IDENTIFIED BY 'ro-pw-1'");
      const dbName = new URL(process.env[envName]!).pathname.slice(1) || "mysql";
      await c.query(`GRANT SELECT ON \`${dbName}\`.* TO 'veriq_p4_ro'@'%'`);
      const u = new URL(process.env[envName]!); u.username = "veriq_p4_ro"; u.password = "ro-pw-1"; ro = u.toString();
      drop = async () => { await c.query("DROP USER IF EXISTS 'veriq_p4_ro'@'%'"); await c.end(); };
    }
    try {
      const r = await withEnv({ QA_DB_URL: ro }, () => run(leastPrivilegePlugin, ctx({ dir, configDir: dir })));
      assert.deepEqual(titles(r), [], JSON.stringify(r.cases));
      assert.ok(r.cases!.some((c) => /^database user \(QA_DB_URL\): /.test(c.name) && c.status === "passed"), JSON.stringify(r.cases));
    } finally { await drop(); }
  });
}

// ─────────────────────────── a fake GitHub ───────────────────────────

interface Repo { rules: unknown[]; protected: boolean; protection: number | object; commits: Array<{ sha: string; login: string; bot?: boolean; pr?: number }>; pulls: Record<number, { author: string; approvedBy?: string[] }>; tags?: string[]; releases?: Array<{ tag_name: string; body: string | null }> }
async function fakeGitHub(repo: Repo) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    seen.push(u.pathname);
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== "Bearer gh-test-token") return json(401, { message: "Bad credentials" });
    const p = u.pathname.replace(/^\/repos\/acme\/shop/, "");
    if (p === "") return json(200, { default_branch: "main" });
    if (p === "/rules/branches/main") return json(200, repo.rules);
    if (p === "/branches/main") return json(200, { name: "main", protected: repo.protected });
    if (p === "/branches/main/protection") return typeof repo.protection === "number" ? json(repo.protection, { message: "x" }) : json(200, repo.protection);
    if (p === "/commits") return json(200, repo.commits.map((c) => ({ sha: c.sha.padEnd(40, "0"), author: { login: c.login, type: c.bot ? "Bot" : "User" }, commit: { message: "m", author: { name: c.login } } })));
    let m = /^\/commits\/(\w+)\/pulls$/.exec(p);
    if (m) { const c = repo.commits.find((x) => x.sha.padEnd(40, "0") === m![1]); return json(200, c?.pr ? [{ number: c.pr, merged_at: "2026-12-01T00:00:00Z", base: { ref: "main" }, user: { login: repo.pulls[c.pr].author, type: "User" } }] : []); }
    m = /^\/pulls\/(\d+)\/reviews$/.exec(p);
    if (m) return json(200, (repo.pulls[Number(m[1])].approvedBy ?? []).map((login) => ({ state: "APPROVED", user: { login, type: "User" } })));
    if (p === "/tags") return json(200, (repo.tags ?? []).map((name) => ({ name })));
    if (p === "/releases") return json(200, (repo.releases ?? []).map((r) => ({ ...r, draft: false })));
    json(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise((r) => server.close(r)) };
}
const GH = (url: string) => ({ GITHUB_API_URL: url, GITHUB_REPOSITORY: "acme/shop", QA_GITHUB_TOKEN: "gh-test-token" });

test("repo-protection: an unprotected branch with direct pushes; bots aren't counted; one author makes the review finding low", async () => {
  const gh = await fakeGitHub({ rules: [], protected: false, protection: 404, commits: [{ sha: "a1", login: "irfan" }, { sha: "a2", login: "irfan" }, { sha: "a3", login: "release-bot[bot]", bot: true }], pulls: {} });
  try {
    const r = await withEnv(GH(gh.url), () => run(repoProtectionPlugin, ctx()));
    assert.deepEqual(titles(r), ["high main is not protected", "low Pull requests into main can merge without an approval", "medium 2 of the last 3 commits on main were pushed without a pull request"]);
    assert.match(r.findings.find((f) => f.title.startsWith("2 of"))!.detail!, /a100000 by irfan, a200000 by irfan\. \(1 by bots, not counted\.\)/);
    assert.deepEqual(r.readiness, { "branch-protection": 1, "code-review": 1 });
  } finally { await gh.close(); }
});

test("repo-protection: a ruleset requiring an approved pull request, blocking force pushes and deletion, with every merge approved, passes", async () => {
  const gh = await fakeGitHub({ rules: [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "pull_request", parameters: { required_approving_review_count: 1 } }], protected: true, protection: 403,
    commits: [{ sha: "b1", login: "ali", pr: 7 }, { sha: "b2", login: "sara", pr: 8 }], pulls: { 7: { author: "ali", approvedBy: ["sara"] }, 8: { author: "sara", approvedBy: ["ali"] } } });
  try {
    const r = await withEnv(GH(gh.url), () => run(repoProtectionPlugin, ctx()));
    assert.deepEqual(titles(r), []);
    assert.equal(r.status, "passed");
  } finally { await gh.close(); }
});

test("repo-protection: classic protection whose details can't be read, a self-approved merge, force pushes allowed when readable", async () => {
  const unread = await fakeGitHub({ rules: [], protected: true, protection: 403, commits: [{ sha: "c1", login: "ali", pr: 3 }, { sha: "c2", login: "sara", pr: 4 }], pulls: { 3: { author: "ali", approvedBy: ["ali"] }, 4: { author: "sara", approvedBy: ["ali"] } } });
  try {
    const r = await withEnv(GH(unread.url), () => run(repoProtectionPlugin, ctx()));
    assert.deepEqual(titles(r), ["medium 1 of 2 recently merged pull requests had no approving review", "medium Pull requests into main can merge without an approval", "medium main accepts direct pushes"]);
    assert.match(r.findings.find((f) => f.title === "main accepts direct pushes")!.detail!, /needs administration: read/);
  } finally { await unread.close(); }
  const readable = await fakeGitHub({ rules: [], protected: true, protection: { allow_force_pushes: { enabled: true }, allow_deletions: { enabled: false }, required_pull_request_reviews: { required_approving_review_count: 2 } },
    commits: [{ sha: "d1", login: "ali", pr: 5 }, { sha: "d2", login: "sara", pr: 6 }], pulls: { 5: { author: "ali", approvedBy: ["sara"] }, 6: { author: "sara", approvedBy: ["ali"] } } });
  try {
    const r = await withEnv(GH(readable.url), () => run(repoProtectionPlugin, ctx()));
    assert.deepEqual(titles(r), ["high main can be force-pushed"]);
  } finally { await readable.close(); }
});

test("repo-protection: without a token or repository it skips; a refused token skips with the status", async () => {
  assert.match((await run(repoProtectionPlugin, ctx())).reason!, /No repository/);
  assert.match((await withEnv({ GITHUB_REPOSITORY: "acme/shop" }, () => run(repoProtectionPlugin, ctx()))).reason!, /No GitHub token/);
  const gh = await fakeGitHub({ rules: [], protected: false, protection: 404, commits: [], pulls: {} });
  try { assert.match((await withEnv({ ...GH(gh.url), QA_GITHUB_TOKEN: "wrong" }, () => run(repoProtectionPlugin, ctx()))).reason!, /refused \(401\)/); }
  finally { await gh.close(); }
});

// ─────────────────────────── versions and changelog ───────────────────────────

const git = (dir: string, ...args: string[]) => { const r = spawnSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };

test("release-hygiene: no versions or changelog; a manifest behind its tags; a stale changelog; an unversioned API; a tidy project passes", async () => {
  const bare = project("rel-bare", { "package.json": JSON.stringify({ name: "x", version: "1.0.0" }), "src/app.ts": "app.get('/orders', h);" });
  git(bare, "init", "-q");
  assert.deepEqual(titles(await run(releaseHygienePlugin, ctx({ dir: bare }))), ["low The API's paths carry no version", "medium Releases carry no version numbers", "medium Releases don't say what changed"]);

  const tagged = project("rel-tagged", { "package.json": JSON.stringify({ name: "x", version: "1.2.0" }), "CHANGELOG.md": "# Changelog\n\n## 1.2.0\n- fixes\n", "src/app.ts": "router.get('/api/v1/orders', h);" });
  git(tagged, "init", "-q"); git(tagged, "add", "."); git(tagged, "commit", "-qm", "init"); git(tagged, "tag", "v1.2.0"); git(tagged, "tag", "v1.4.0");
  assert.deepEqual(titles(await run(releaseHygienePlugin, ctx({ dir: tagged }))), ["low package.json says 1.2.0; the latest release is v1.4.0", "medium The latest release (v1.4.0) isn't in the changelog"]);

  const tidy = project("rel-tidy", { "package.json": JSON.stringify({ name: "x", version: "2.0.1" }), "CHANGELOG.md": "## 2.0.1\n", "src/app.ts": "router.get('/api/v2/orders', h);" });
  git(tidy, "init", "-q"); git(tidy, "add", "."); git(tidy, "commit", "-qm", "init"); git(tidy, "tag", "v2.0.1");
  const r = await run(releaseHygienePlugin, ctx({ dir: tidy }));
  assert.deepEqual(titles(r), []);
  assert.deepEqual(r.readiness, { versioning: 1, changelog: 1 });
});

test("release-hygiene: a shallow checkout reads tags and releases from GitHub; releases without notes are found", async () => {
  const dir = project("rel-gh", { "pyproject.toml": "[project]\nname = 'x'\nversion = \"3.1.0\"\n", "app/urls.py": "path('api/v1/orders/', views.orders)" });
  const gh = await fakeGitHub({ rules: [], protected: false, protection: 404, commits: [], pulls: {}, tags: ["v3.1.0", "v3.0.0"], releases: [{ tag_name: "v3.1.0", body: "" }, { tag_name: "v3.0.0", body: null }] });
  try {
    const r = await withEnv(GH(gh.url), () => run(releaseHygienePlugin, ctx({ dir })));
    assert.deepEqual(titles(r), ["medium Releases don't say what changed"]);
    assert.match(r.cases![0].name, /latest release v3\.1\.0 \(GitHub tags, 2 GitHub release\(s\)\)/);
  } finally { await gh.close(); }
});

// ─────────────────────────── infrastructure in code ───────────────────────────

test("infra-code: deploys over SSH with nothing in code; Terraform state, backend, providers, lock file and literal secrets; :latest images", async () => {
  const byHand = project("iac-hand", { ".github/workflows/deploy.yml": "on: push\njobs:\n  d:\n    steps:\n      - run: ssh deploy@1.2.3.4 'cd app && git pull && pm2 reload all'\n" });
  assert.deepEqual(titles(await run(infraCodePlugin, ctx({ dir: byHand, configDir: byHand }))), ["medium The app is deployed to infrastructure that isn't in code"]);
  const tf = project("iac-tf", {
    "infra/main.tf": "terraform {\n  required_providers {\n    aws = {\n      source = \"hashicorp/aws\"\n    }\n  }\n}\nresource \"aws_db_instance\" \"db\" {\n  password = \"SuperSecret123\"\n}\n",
    "infra/terraform.tfstate": "{}",
    "k8s/app.yaml": "apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: acme/shop:latest\n        - name: side\n          image: acme/side:1.4.2\n",
  });
  assert.deepEqual(titles(await run(infraCodePlugin, ctx({ dir: tf, configDir: tf }))), [
    "high Terraform state is committed: infra/terraform.tfstate", "high infra/main.tf: password is written in the file",
    "low Terraform providers without a version: aws", "low Terraform's lock file isn't committed", "low k8s/app.yaml: image acme/shop:latest has no fixed version",
    "medium Terraform keeps its state on one machine",
  ]);
  const compose = project("iac-compose", { "docker-compose.yml": "services:\n  api:\n    build: .\n    image: shop-api\n  worker:\n    image: shop-api\n  cache:\n    image: redis\n  cache2:\n    image: redis\n" });
  assert.deepEqual(titles(await run(infraCodePlugin, ctx({ dir: compose, configDir: compose }))).filter((t) => t.includes("image")), ["low docker-compose.yml: image redis has no fixed version"], "built images aren't pulled; one finding per image");
  const good = project("iac-good", { "fly.toml": "app = 'shop'\n", ".github/workflows/deploy.yml": "on: push\njobs:\n  d:\n    steps:\n      - run: flyctl deploy --remote-only\n" });
  const r = await run(infraCodePlugin, ctx({ dir: good, configDir: good }));
  assert.deepEqual(titles(r), []);
  assert.deepEqual(r.readiness, { "infrastructure-as-code": 1 });
});

// ─────────────────────────── DNS ───────────────────────────

type Rec = { type: "A" | "AAAA" | "CNAME" | "NS" | "MX" | "TXT" | "CAA"; value: string; ttl?: number };
const TYPES: Record<string, number> = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };
const encName = (n: string) => Buffer.concat([...n.replace(/\.$/, "").split(".").filter(Boolean).map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
function rdata(r: Rec): Buffer {
  if (r.type === "A") return Buffer.from(r.value.split(".").map(Number));
  if (r.type === "AAAA") return Buffer.alloc(16, 1);
  if (r.type === "CNAME" || r.type === "NS") return encName(r.value);
  if (r.type === "MX") return Buffer.concat([Buffer.from([0, 10]), encName(r.value)]);
  if (r.type === "TXT") return Buffer.concat([Buffer.from([r.value.length]), Buffer.from(r.value)]);
  const [tag, value] = r.value.split(" "); return Buffer.concat([Buffer.from([0, tag.length]), Buffer.from(tag), Buffer.from(value)]);
}
/** A DNS server for one zone: answers from the table, NXDOMAIN for names it doesn't know */
async function fakeDns(zone: Record<string, Rec[]>) {
  const sock = dgram.createSocket("udp4");
  sock.on("message", (msg, rinfo) => {
    let i = 12; const labels: string[] = [];
    while (msg[i]) { labels.push(msg.subarray(i + 1, i + 1 + msg[i]).toString()); i += msg[i] + 1; }
    const qname = labels.join(".").toLowerCase(), qtype = msg.readUInt16BE(i + 1);
    const question = msg.subarray(12, i + 5);
    const recs = zone[qname];
    let answers = (recs ?? []).filter((r) => TYPES[r.type] === qtype);
    // An address query on an alias: the CNAME, then the target's records
    if (!answers.length && (qtype === 1 || qtype === 28)) { const c = recs?.find((r) => r.type === "CNAME"); if (c) answers = [c, ...(zone[c.value] ?? []).filter((r) => TYPES[r.type] === qtype)]; }
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(recs ? 0x8180 : 0x8183, 2); header.writeUInt16BE(1, 4); header.writeUInt16BE(answers.length, 6);
    const body = answers.map((r) => { const d = rdata(r); const owner = r.type === "CNAME" || !answers.some((a) => a.type === "CNAME") ? Buffer.from([0xc0, 0x0c]) : encName(answers[0].value);
      const fixed = Buffer.alloc(10); fixed.writeUInt16BE(TYPES[r.type], 0); fixed.writeUInt16BE(1, 2); fixed.writeUInt32BE(r.ttl ?? 300, 4); fixed.writeUInt16BE(d.length, 8);
      return Buffer.concat([owner, fixed, d]); });
    sock.send(Buffer.concat([header, question, ...body]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => sock.bind(0, "127.0.0.1", r));
  return { server: `127.0.0.1:${sock.address().port}`, close: () => sock.close() };
}

test("dns-health: dangling CNAMEs, unresolved hosts, long TTLs, one name server, no CAA, mail records, and registration expiry from RDAP", async () => {
  assert.deepEqual(["api.shop.com", "a.b.shop.com.pk", "shop.co.uk", "x.io"].map(registeredDomain), ["shop.com", "shop.com.pk", "shop.co.uk", "x.io"]);
  const dns = await fakeDns({
    "api.shop.com": [{ type: "A", value: "93.184.215.14", ttl: 172800 }],
    "old.shop.com": [{ type: "CNAME", value: "shop-old.herokuapp.example" }],
    "shop.com": [{ type: "NS", value: "ns1.dns.example" }, { type: "MX", value: "mx.mail.example" }, { type: "TXT", value: "v=spf1 include:_spf.mail.example ~all" }],
    "_dmarc.shop.com": [{ type: "TXT", value: "v=DMARC1; p=none" }],
    "app.good.com": [{ type: "A", value: "93.184.215.15" }],
    "good.com": [{ type: "NS", value: "ns1.dns.example" }, { type: "NS", value: "ns2.dns.example" }, { type: "CAA", value: "issue letsencrypt.org" }, { type: "TXT", value: "v=spf1 -all" }],
    "_dmarc.good.com": [{ type: "TXT", value: "v=DMARC1; p=reject" }],
  });
  const soon = new Date(Date.now() + 10 * 86400_000).toISOString();
  const rdap = http.createServer((req, res) => {
    if (req.url === "/domain/shop.com") return res.writeHead(200, { "content-type": "application/rdap+json" }).end(JSON.stringify({ events: [{ eventAction: "expiration", eventDate: soon }] }));
    if (req.url === "/domain/good.com") return res.writeHead(200).end(JSON.stringify({ events: [{ eventAction: "expiration", eventDate: "2030-01-01T00:00:00Z" }] }));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => rdap.listen(0, "127.0.0.1", r));
  const rdapUrl = `http://127.0.0.1:${(rdap.address() as AddressInfo).port}/domain/`;
  try {
    const bad = await run(dnsHealthPlugin, ctx({ baseUrl: "https://api.shop.com", settings: { "dns-health": { hosts: ["api.shop.com", "old.shop.com", "missing.shop.com"], dnsServers: [dns.server], rdapUrl } } }));
    assert.deepEqual(titles(bad), [
      "high missing.shop.com doesn't resolve",
      "high old.shop.com points at shop-old.herokuapp.example, which no longer exists",
      "low api.shop.com's records are cached for 48 hours",
      "low shop.com has no CAA record",
      "low shop.com's DMARC policy only monitors (p=none)",
      "medium shop.com has only one name server",
      "medium shop.com's registration expires in 9 day(s)",
    ]);
    assert.ok(bad.findings.find((f) => f.title.includes("no longer exists"))!.cwe?.includes("CWE-350"));
    const good = await run(dnsHealthPlugin, ctx({ baseUrl: "https://app.good.com", settings: { "dns-health": { dnsServers: [dns.server], rdapUrl } } }));
    assert.deepEqual(titles(good), []);
    assert.match(good.cases![0].name, /good\.com: expires 2030-01-01/);
    assert.deepEqual(good.readiness, { dns: 1 });
    const local = await run(dnsHealthPlugin, ctx({ baseUrl: "http://127.0.0.1:3000" }));
    assert.equal(local.status, "skipped");
  } finally { dns.close(); rdap.close(); }
});

// ─────────────────────────── account deletion and data export ───────────────────────────

test("privacy-rights (estimates): deletion and export found by route or handler; a deletion that only hides the account; no accounts skips", async () => {
  const signup = route("POST", "/api/v1/auth/register");
  const none = await run(privacyRightsPlugin, ctx({ dir: project("pr-none", { "a.ts": "export const x = 1;" }), routes: [signup, route("GET", "/api/v1/orders/export")] }));
  assert.deepEqual(titles(none), ["low Users can't download their data (estimate)", "medium Users can't delete their account (estimate)"]);
  assert.ok(none.findings.every((f) => f.confidence === "low"));
  const routes = await run(privacyRightsPlugin, ctx({ dir: path.join(root, "empty"), routes: [signup, route("DELETE", "/api/v1/users/me"), route("GET", "/api/v1/me/export-data")] }));
  assert.deepEqual(titles(routes), []);
  assert.deepEqual(routes.readiness, { "account-deletion": 1, "data-export": 1 });
  const soft = await run(privacyRightsPlugin, ctx({ dir: project("pr-soft", {
    "app/views.py": "class User(AbstractUser):\n    pass\n\ndef delete_account(request):\n    request.user.is_active = False\n    request.user.save()\n\ndef export_user_data(request):\n    return JsonResponse(serialize(request.user))\n",
    "src/Http/AccountController.php": "<?php\nclass AccountController {\n  public function destroyAccount(Request $r) {\n    $r->user()->forceDelete();\n  }\n}\n" }) }));
  assert.deepEqual(titles(soft), ["low Account deletion only hides the account (estimate)"]);
  assert.match(soft.findings[0].target, /app\/views\.py:4/);
  const noAccounts = await run(privacyRightsPlugin, ctx({ dir: project("pr-noacc", { "a.ts": "app.get('/status', h);" }), routes: [route("GET", "/status")] }));
  assert.equal(noAccounts.status, "skipped");
});
