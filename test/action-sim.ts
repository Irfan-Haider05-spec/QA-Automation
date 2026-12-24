/**
 * Tests the GitHub Action (action.yml + action/run.sh) outside GitHub, as CI gets it:
 * builds the bundle the VeriQ server serves (scripts/build-action-bundle.mjs), unpacks
 * and installs it like the action's own steps do, builds a throwaway "customer repository"
 * (git, a PR branch, a plain-object qa.config.ts), fakes the GitHub REST API and the QA
 * platform, and runs the bundle's "Run QA agent" step with the environment GitHub gives it.
 *
 *   npm run test:action
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { parse } from "yaml";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FIXTURE_PORT = 4013;
let failed = 0;
const check = (ok: unknown, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failed++;
};

// ── action.yml is internally consistent ──────────────────────────────────────
const action = parse(fs.readFileSync(path.join(root, "action.yml"), "utf8"));
const declared = new Set(Object.keys(action.inputs));
const yamlText = fs.readFileSync(path.join(root, "action.yml"), "utf8");
const used = [...yamlText.matchAll(/inputs\.([a-z0-9-]+)/g)].map((m) => m[1]);
check(used.every((u) => declared.has(u)), `every inputs.* used in action.yml is declared (${[...new Set(used)].filter((u) => !declared.has(u)).join(", ") || "ok"})`);
const stepIds = new Set(action.runs.steps.map((s: any) => s.id).filter(Boolean));
const outRefs = Object.values<any>(action.outputs).map((o) => /steps\.([a-z0-9-]+)\.outputs/.exec(o.value)?.[1]);
check(outRefs.every((id) => id && stepIds.has(id)), "every output reads a step that exists");
const runStep = action.runs.steps.find((s: any) => s.id === "qa");
check(runStep?.run?.includes("action/run.sh"), "the Run step calls action/run.sh");
const runSh = fs.readFileSync(path.join(root, "action/run.sh"), "utf8");
for (const v of ["SUITE", "CONFIG", "BACKEND_DIR", "BASE_URL", "CHANGED_FROM", "PLATFORM_ACCOUNTS", "AFTER_DEPLOY", "OUT_DIR"]) {
  check(runStep.env[v] !== undefined && runSh.includes(v), `run.sh input ${v} is passed by action.yml`);
}

/** A step's env (the Run step by default) with ${{ inputs.x }} / ${{ github.workspace }} resolved like GitHub does */
function stepEnv(inputs: Record<string, string>, workspace: string, step: any = runStep) {
  const vals: Record<string, string> = Object.fromEntries(Object.entries<any>(action.inputs).map(([k, v]) => [k, String(v.default ?? "")]));
  Object.assign(vals, inputs);
  vals["github-token"] = inputs["github-token"] ?? "ghs_fake_token";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries<string>(step.env)) {
    env[k] = String(v).replace(/\$\{\{\s*inputs\.([a-z0-9-]+)\s*\}\}/g, (_, n) => vals[n] ?? "").replace(/\$\{\{\s*github\.workspace\s*\}\}/g, workspace);
  }
  return env;
}

/** Run a step's script without blocking this process (the fake servers answer from it) */
function runBash(script: string, cwd: string, env: Record<string, string>) {
  const child = spawn("bash", ["-c", script], { cwd, env });
  let out = "";
  child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
  return new Promise<{ status: number | null; out: string }>((resolve) => child.on("close", (status) => resolve({ status, out })));
}

// ── fakes ────────────────────────────────────────────────────────────────────
interface Req { method: string; url: string; auth?: string; body: any }
function fakeServer(handler: (r: Req, res: http.ServerResponse) => void) {
  const log: Req[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const r: Req = { method: req.method!, url: req.url!, auth: req.headers.authorization, body: data ? JSON.parse(data) : undefined };
      log.push(r);
      handler(r, res);
    });
  });
  return new Promise<{ url: string; log: Req[]; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, log, close: () => server.close() })),
  );
}
const json = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

const comments: Array<{ id: number; body: string }> = [{ id: 1, body: "Looks good to me" }];
/** Check runs per commit, as hosts (Cloudflare, Vercel…) and this workflow post them */
const checkRuns: Record<string, Array<{ id: number; name: string; status: string; conclusion: string | null; details_url: string }>> = {};
/** Files changed between two commits (GitHub's compare API) */
const compares: Record<string, string[]> = {};
let statusCode = 201;
const github = await fakeServer((r, res) => {
  if (r.auth !== "Bearer ghs_fake_token") return json(res, 401, { message: "Bad credentials" });
  if (r.method === "GET" && /\/issues\/7\/comments/.test(r.url)) return json(res, 200, comments);
  if (r.method === "POST" && /\/issues\/7\/comments$/.test(r.url)) { comments.push({ id: comments.length + 1, body: r.body.body }); return json(res, 201, {}); }
  const m = /\/issues\/comments\/(\d+)$/.exec(r.url);
  if (r.method === "PATCH" && m) { comments.find((c) => c.id === Number(m[1]))!.body = r.body.body; return json(res, 200, {}); }
  if (r.method === "POST" && /\/statuses\//.test(r.url)) return json(res, statusCode, statusCode < 300 ? {} : { message: "Resource not accessible by integration" });
  const cmp = /^\/repos\/acme\/shop\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(r.url);
  if (r.method === "GET" && cmp) return compares[`${cmp[1]}...${cmp[2]}`] ? json(res, 200, { files: compares[`${cmp[1]}...${cmp[2]}`].map((filename) => ({ filename })) }) : json(res, 404, { message: "Not Found" });
  const cr = /^\/repos\/acme\/shop\/commits\/([0-9a-f]+)\/check-runs\?/.exec(r.url);
  if (r.method === "GET" && cr) { const runs = checkRuns[cr[1]] ?? []; return json(res, 200, { total_count: runs.length, check_runs: runs }); }
  json(res, 404, { message: "Not Found" });
});

const KEY = "qak_test_key";
const ENV_ID = "11111111-1111-4111-8111-111111111111";
/** The environment's dashboards on the platform; until set, the platform answers 404 like a server without the endpoint */
let envWebApps: unknown[] | null = null;
/** Which deploy checks are this environment's (own) or another environment's (others) */
let envDeployWords: { own: string[]; others: string[] } | null = null;
/** The project's Cloudflare token in VeriQ (CI setup); null: none set */
let platformCloudflare: string | null = null;
/** The team's dashboard decisions; until set, the platform answers 404 like a server without the endpoint */
let platformDecisions: unknown = null;
const platform = await fakeServer((r, res) => {
  if (r.auth !== `Bearer ${KEY}`) return json(res, 401, { error: { message: "Invalid or revoked API key" } });
  if (r.method === "GET" && r.url === "/api/v1/runner/cloudflare") return json(res, 200, { token: platformCloudflare });
  if (r.method === "GET" && r.url === "/api/v1/runner/decisions" && platformDecisions) return json(res, 200, platformDecisions);
  if (r.method === "GET" && r.url === `/api/v1/runner/environments/${ENV_ID}` && (envWebApps || envDeployWords)) return json(res, 200, { environment: { id: ENV_ID, name: "staging", apiBaseUrl: null, webApps: envWebApps ?? [], deployWords: envDeployWords ?? { own: [], others: [] } } });
  if (r.method === "GET" && r.url === `/api/v1/runner/environments/${ENV_ID}/credentials`) {
    return json(res, 200, { credentials: [
      { name: "merchantA", role: "MERCHANT", identifier: "merchant-a@qa.test", device: "merchant", secret: "QaPass#1" },
      { name: "merchantB", role: "MERCHANT", identifier: "merchant-b@qa.test", device: "merchant", secret: "QaPass#2" },
      { name: "admin", role: "SUPER_ADMIN", identifier: "admin@qa.test", device: "admin", secret: "QaPass#4" },
      // A test account whose password is out of date: its dashboard can't be logged in to
      { name: "stale", role: "MERCHANT", identifier: "merchant-a@qa.test", device: "merchant", secret: "OldPass#0" },
    ] });
  }
  if (r.method === "POST" && r.url === "/api/v1/runner/deployments") return json(res, 201, { deployment: { id: "22222222-2222-4222-8222-222222222222" } });
  if (r.method === "POST" && r.url === "/api/v1/runner/runs") return json(res, 201, { runId: "33333333-3333-4333-8333-333333333333", status: r.body.gate.passed ? "passed" : "failed", newIssues: 2, fixedIssues: 0, reopenedIssues: 0, orgId: "o", projectId: "p", runUrl: "https://qa.example.com/o/o/projects/p/runs/33333333" });
  json(res, 404, { error: { message: "no route" } });
});

// ── the action, as the server delivers it ────────────────────────────────────
const build = spawnSync(process.execPath, [path.join(root, "scripts/build-action-bundle.mjs")], { encoding: "utf8" });
check(build.status === 0, `the action bundle builds ${build.status ? build.stderr.trim() : ""}`);
const actionDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-action-bundle-"));
spawnSync("tar", ["-xzf", path.join(root, "dist/veriq-action.tgz"), "-C", actionDir]);
// The action's "Install QA agent" step, verbatim
const installCmd = action.runs.steps.find((st: any) => st.name === "Install QA agent").run as string;
const install = spawnSync("bash", ["-c", installCmd], { cwd: actionDir, encoding: "utf8" });
check(install.status === 0 && fs.existsSync(path.join(actionDir, "node_modules/tsx")), `the bundle installs with the action's own step ${install.status ? install.stderr.slice(-300) : ""}`);
// The action's "Install Chromium" step, verbatim but with --dry-run (no download here). The
// filtered npm ci above links no playwright bin, and `npx playwright` failed on GitHub's runner
// ("playwright: not found"; this machine's npm resolves it anyway), so the step must not use npx.
const chromiumStep = action.runs.steps.find((st: any) => st.name === "Install Chromium");
check(chromiumStep?.["working-directory"] === "${{ github.action_path }}", "Chromium is installed from the action's own folder");
check(!fs.existsSync(path.join(actionDir, "node_modules/.bin/playwright")) && !/\bnpx\b|node_modules\/\.bin/.test(chromiumStep.run), "the Chromium step runs playwright's own CLI, not a bin link the filtered install does not create");
// A runner's PATH: node, npm and npx, but no globally installed playwright (this machine has some)
const runnerBin = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-runner-bin-"));
const nodeDir = path.dirname(process.execPath);
for (const tool of ["node", "npm", "npx"]) fs.symlinkSync(path.join(nodeDir, tool), path.join(runnerBin, tool));
const dryRun = (chromiumStep.run as string).replace(/install (--with-deps )?chromium/g, "install $1chromium --dry-run");
const chromium = spawnSync("bash", ["-c", dryRun], { cwd: actionDir, encoding: "utf8", env: { HOME: process.env.HOME ?? actionDir, PATH: `${runnerBin}:/usr/bin:/bin` } });
check(chromium.status === 0 && /chromium/i.test(chromium.stdout), `the action's Chromium install command runs in the bundle ${chromium.status ? (chromium.stderr || chromium.stdout).slice(-300) : ""}`);
// A self-hosted runner without sudo (not root, sudo asks for a password): the browser only,
// since apt can't run there; its system libraries are installed once by the runner's admin
const noSudoBin = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-runner-nosudo-"));
fs.writeFileSync(path.join(noSudoBin, "id"), "#!/bin/sh\necho 1001\n", { mode: 0o755 });
fs.writeFileSync(path.join(noSudoBin, "sudo"), "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n", { mode: 0o755 });
const noSudo = spawnSync("bash", ["-c", dryRun], { cwd: actionDir, encoding: "utf8", env: { HOME: process.env.HOME ?? actionDir, PATH: `${noSudoBin}:${runnerBin}:/usr/bin:/bin` } });
check(noSudo.status === 0 && noSudo.stdout.includes("No sudo on this runner: installing the browser only") && /chromium/i.test(noSudo.stdout) && !chromium.stdout.includes("No sudo"), `the Chromium step works on a self-hosted runner without sudo ${noSudo.status ? (noSudo.stderr || noSudo.stdout).slice(-300) : ""}`);
fs.rmSync(noSudoBin, { recursive: true, force: true });

// ── the customer's repository ────────────────────────────────────────────────
const ws = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-action-ws-"));
const git = (...args: string[]) => spawnSync("git", ["-C", ws, ...args], { encoding: "utf8" });
fs.cpSync(path.join(root, "test/fixture-api"), path.join(ws, "backend"), { recursive: true });
// A plain object: customers can't import the agent's defineConfig from their repo
fs.writeFileSync(path.join(ws, "qa.config.ts"), `export default {
  project: "Shop API",
  backend: { dir: "backend", routesIndex: "src/app/routes/index.ts", appFile: "src/app.ts", apiPrefix: "/api/v1", healthPath: "/health", envExample: ".env.example", modulesDir: "src/app/modules" },
  target: { requestsPerMinute: 1200, timeoutMs: 8000 },
  accounts: {
    merchantA: { identifier: process.env.QA_MERCHANT_A_ID, password: process.env.QA_MERCHANT_A_PASS, role: "MERCHANT", device: "merchant" },
    merchantB: { identifier: process.env.QA_MERCHANT_B_ID, password: process.env.QA_MERCHANT_B_PASS, role: "MERCHANT", device: "merchant" },
  },
  publicRoutes: ["GET /health", "POST /auth/login"],
  privilegedPrefixes: ["/admin", "/report-analytics"],
  globalPaths: ["src/app.ts"],
  suites: { pr: ["route-auth", "api-auth"], staging: ["api-auth"], nightly: ["route-auth"], local: ["route-auth"] },
  knownIssuesFile: "qa-known-issues.json",
};
`);
git("init", "-q", "-b", "main");
git("config", "user.email", "ci@example.com");
git("config", "user.name", "CI");
git("add", "-A");
git("commit", "-q", "-m", "initial");
git("checkout", "-q", "-b", "feature/admin");
const touched = fs.readdirSync(path.join(ws, "backend/src/app/modules"), { recursive: true }).map(String).find((f) => /^admin\/.*route/i.test(f.replace(/\\/g, "/")));
const touchedPath = path.join(ws, "backend/src/app/modules", touched!);
fs.appendFileSync(touchedPath, "\n// changed in this PR\n");
git("commit", "-qam", "change admin routes");
// GitHub's "origin/<base>" ref, as checkout with fetch-depth: 0 provides it
git("update-ref", "refs/remotes/origin/main", "main");

// ── run the step ─────────────────────────────────────────────────────────────
interface StepRun { code: number | null; stdout: string; outputs: Record<string, string>; summary: string }
// Async on purpose: the fake GitHub and platform servers live in this process and must keep answering
async function runStep_(inputs: Record<string, string>, event: { name: string; payload: unknown; sha: string; baseRef?: string; headRef?: string }): Promise<StepRun> {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-action-run-"));
  const files = { out: path.join(tmp, "output"), summary: path.join(tmp, "summary"), event: path.join(tmp, "event.json") };
  fs.writeFileSync(files.out, "");
  fs.writeFileSync(files.event, JSON.stringify(event.payload));
  const env: Record<string, string> = {
    PATH: process.env.PATH!, HOME: process.env.HOME ?? tmp,
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/shop", GITHUB_EVENT_NAME: event.name, GITHUB_EVENT_PATH: files.event,
    GITHUB_SHA: event.sha, GITHUB_REF_NAME: event.headRef ?? "main", GITHUB_HEAD_REF: event.headRef ?? "", GITHUB_BASE_REF: event.baseRef ?? "",
    GITHUB_RUN_ID: "987", GITHUB_SERVER_URL: "https://github.com", GITHUB_API_URL: github.url,
    GITHUB_WORKSPACE: ws, GITHUB_OUTPUT: files.out, GITHUB_STEP_SUMMARY: files.summary, GITHUB_ACTION_PATH: actionDir,
    ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
    ...stepEnv(inputs, ws),
  };
  // Use the host's native Git Bash on Windows; WSL bash cannot open Windows
  // checkout paths or execute the host Node installation. Assertions stay shared.
  const bash = process.env.QA_BASH_PATH ?? (process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "bash");
  const child = spawn(bash, [path.join(actionDir, "action/run.sh").replace(/\\/g, "/")], { cwd: actionDir, env });
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stdout += d));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const outputs = Object.fromEntries(fs.readFileSync(files.out, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { code, stdout, outputs, summary: fs.existsSync(files.summary) ? fs.readFileSync(files.summary, "utf8") : "" };
}
const gateFails = (o: Record<string, string>, inputs: Record<string, string>) => (inputs["fail-on-gate"] ?? "true") === "true" && o.code !== "0";

const fixture = spawn(process.execPath, ["--import", "tsx", path.join(root, "test/fixture-api/src/server.ts")], { env: { ...process.env, PORT: String(FIXTURE_PORT), CLIENT_URL: "http://localhost:5173" }, stdio: "ignore" });
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${FIXTURE_PORT}/health`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  const base = { "base-url": `http://127.0.0.1:${FIXTURE_PORT}`, "platform-url": platform.url, "platform-api-key": KEY, "platform-environment": ENV_ID, "platform-accounts": "true" };
  const pr = { name: "pull_request", payload: { pull_request: { number: 7, head: { sha: "headsha1234567" }, base: { ref: "main" } } }, sha: "mergesha999", baseRef: "main", headRef: "feature/admin" };

  // 1. Pull request
  const r1 = await runStep_(base, pr);
  if (r1.outputs.code !== "1") console.log(r1.stdout.slice(-3000));
  check(r1.code === 0, "run.sh itself always exits 0 (the Quality gate step decides)");
  check(r1.outputs.code === "1", `PR run: gate fails on the fixture's planted bugs (code=${r1.outputs.code})`);
  check(gateFails(r1.outputs, base), "PR run: the Quality gate step would fail the job");
  check(r1.outputs["report-dir"] === path.join(ws, "qa-out") && fs.existsSync(path.join(ws, "qa-out/report.html")), "PR run: report written to the workspace and exposed as report-dir");
  check(r1.outputs["run-url"] === "https://qa.example.com/o/o/projects/p/runs/33333333", "PR run: run-url output from the platform");
  check(/--changed-from origin\/main/.test(r1.stdout), "PR run: diffs against the PR's base branch");
  const up1 = platform.log.find((x) => x.url === "/api/v1/runner/runs")!.body;
  check(up1.trigger === "pr" && up1.git.pr === "7" && up1.git.sha === "headsha1234567" && up1.git.repo === "acme/shop" && up1.git.ciUrl === "https://github.com/acme/shop/actions/runs/987", "PR run: upload carries trigger, PR, head commit, repo and job link");
  check(up1.environmentId === ENV_ID && up1.source === "ci", "PR run: upload linked to the environment, source ci");
  check(up1.routesSelected < up1.routesTotal, `PR run: only the routes the PR touches (${up1.routesSelected}/${up1.routesTotal})`);
  check(platform.log.some((x) => x.url.endsWith("/credentials")), "PR run: test accounts fetched from the platform");
  check(r1.stdout.includes("::add-mask::QaPass#1") && r1.stdout.split("QaPass#1").length === 2, "PR run: fetched passwords are masked and never printed otherwise");
  check(/Test accounts from the platform: merchantA, merchantB, admin/.test(r1.stdout), "PR run: platform accounts filled the config");
  check(/Couldn't read the environment's dashboards from the platform \(.*404.*\): using the ones in the config/.test(r1.stdout) && !/Dashboards from the platform/.test(r1.stdout), "PR run: a platform that can't list the dashboards leaves the config's, with a warning");
  check(/::error file=backend\/src\/[^,]+,line=\d+,title=QA /.test(r1.stdout), "PR run: inline annotations point at files relative to the repo root");
  check(/Couldn't read the team's decisions from VeriQ \(.*404.*\): the gate uses the local known-issues file only/.test(r1.stdout), "PR run: a platform without decisions leaves the local known-issues file, with a warning");
  check(r1.summary.includes("<!-- qa-agent-report -->") && r1.summary.includes("Open this run on the QA platform"), "PR run: job summary with a link to the platform");
  const mine = comments.filter((c) => c.body.includes("<!-- qa-agent-report -->"));
  check(mine.length === 1 && mine[0].body.includes("https://qa.example.com/o/o/projects/p/runs/33333333"), "PR run: one PR comment, linking to the run");
  const st = github.log.find((x) => x.url.includes("/statuses/"))!;
  check(st.url.endsWith("/statuses/headsha1234567") && st.body.state === "failure" && st.body.context === "QA gate" && st.body.target_url.includes("qa.example.com"), "PR run: QA gate status on the PR's head commit, linking to the run");

  // 2. Next push to the same PR updates the comment instead of adding one
  github.log.length = 0;
  await runStep_(base, pr);
  check(comments.filter((c) => c.body.includes("<!-- qa-agent-report -->")).length === 1 && github.log.some((x) => x.method === "PATCH"), "second PR run: the same comment is updated");

  // 2b. The team marked every blocking finding of that run a false positive on the dashboard: the next run passes
  const blockingUp = up1.results.flatMap((x: any) => x.findings).filter((f: any) => !f.known && !f.flaky && !f.advisory && ["critical", "high"].includes(f.severity) && f.category !== "env");
  platformDecisions = { issues: blockingUp.map((f: any) => ({ fingerprint: f.fingerprint, status: "ignored", reason: "Planted on purpose in the fixture", until: null, verdict: "false_positive" })), checks: {} };
  platform.log.length = 0;
  const r2b = await runStep_(base, pr);
  const up2b = platform.log.find((x) => x.url === "/api/v1/runner/runs")!.body;
  const marked = up2b.results.flatMap((x: any) => x.findings).filter((f: any) => f.known?.reason?.startsWith("False positive (marked in VeriQ): Planted on purpose"));
  check(blockingUp.length > 0 && r2b.outputs.code === "0" && up2b.gate.passed && marked.length >= blockingUp.length,
    `PR run after the team's review: false positives marked on the dashboard don't fail the gate (code=${r2b.outputs.code}, ${marked.length}/${blockingUp.length} marked)`);
  check(new RegExp(`Team decisions from VeriQ: ${blockingUp.length} accepted or ignored issue\\(s\\), 0 check setting\\(s\\)`).test(r2b.stdout), "PR run: the decisions it applied are logged");
  platformDecisions = null;

  // 3. After a staging deploy
  platform.log.length = 0;
  github.log.length = 0;
  const deployInputs = { ...base, suite: "staging", "after-deploy": "true", "deploy-version": "v2.0.1" };
  const r3 = await runStep_(deployInputs, { name: "push", payload: {}, sha: "deploysha42", headRef: "staging" });
  const dep = platform.log.find((x) => x.url === "/api/v1/runner/deployments");
  const up3 = platform.log.find((x) => x.url === "/api/v1/runner/runs")?.body;
  check(dep?.body.version === "v2.0.1" && dep.body.sha === "deploysha42" && dep.body.environmentId === ENV_ID, "deploy run: deployment reported with version, commit and environment");
  check(platform.log.indexOf(dep!) < platform.log.findIndex((x) => x.url === "/api/v1/runner/runs"), "deploy run: deployment reported before the run");
  check(up3?.trigger === "deploy" && up3.deploymentId === "22222222-2222-4222-8222-222222222222", "deploy run: run linked to the deployment, trigger deploy");
  check(!github.log.some((x) => x.url.includes("/comments")), "deploy run: no PR, no comment");
  check(github.log.some((x) => x.url.endsWith("/statuses/deploysha42")), "deploy run: status on the deployed commit");
  check(!/--changed-from/.test(r3.stdout), "deploy run: no diff outside a PR (all routes)");

  // 4. Comment and status switched off; GitHub's 403 on status is a warning only
  github.log.length = 0;
  await runStep_({ ...base, comment: "false", "commit-status": "false" }, pr);
  check(github.log.length === 0, "comment=false, commit-status=false: no GitHub API calls");
  statusCode = 403;
  const r5 = await runStep_({ ...base, comment: "false" }, pr);
  check(r5.outputs.code === "1" && /Commit status failed: .*403.*permission/.test(r5.stdout), "missing statuses permission: warning, exit code unchanged");
  statusCode = 201;

  // 5. Usage problems
  const r6 = await runStep_({ ...base, config: "missing.config.ts" }, pr);
  check(r6.outputs.code === "2" && /::error title=QA Agent::Config not found/.test(r6.stdout), "missing config: code 2 with an error annotation");
  const r7 = await runStep_({ "base-url": base["base-url"], "platform-url": platform.url }, pr);
  check(/Set both platform-url and platform-api-key/.test(r7.stdout) && r7.outputs.code === "1", "URL without key: warning, run still happens, nothing uploaded");
  const r8 = await runStep_({ ...base, "changed-from": "origin/does-not-exist" }, pr);
  check(/Couldn't diff against origin\/does-not-exist/.test(r8.stdout) && r8.outputs.code === "1", "unknown diff base: warning, falls back to all routes");
  const r9 = await runStep_({ ...base, "fail-on-gate": "false" }, pr);
  check(r9.outputs.code === "1" && !gateFails(r9.outputs, { "fail-on-gate": "false" }), "fail-on-gate=false: job doesn't fail");
  const r10 = await runStep_({ ...base, "platform-api-key": "qak_wrong" }, pr);
  check(/Test accounts|platform answered 401/.test(r10.stdout) && r10.outputs.code === "2", "wrong API key with platform-accounts: stops with a clear 401 (code 2)");

  // 6. The files the dashboard's CI setup tab generates are valid
  const ci = await import("../apps/dashboard/src/lib/ci.js");
  const genDir = path.join(ws, "generated");
  fs.mkdirSync(path.join(genDir, ".github/workflows"), { recursive: true });
  fs.cpSync(path.join(root, "test/fixture-api"), genDir, { recursive: true });
  fs.writeFileSync(path.join(genDir, "qa.config.ts"), ci.configTs({ projectName: "Generated", stack: "node-express", accounts: [{ name: "merchantA", role: "MERCHANT" }, { name: "merchantB", role: "MERCHANT" }] }));
  const gen = spawnSync(process.execPath, ["--import", "tsx", path.join(root, "src/cli.ts"), "run", "-c", path.join(genDir, "qa.config.ts"), "--suite", "local", "--out", path.join(genDir, "qa-out")], { cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "" } });
  const found = Number((gen.stdout + gen.stderr).match(/(\d+) routes discovered/)?.[1] ?? 0);
  check(gen.status === 1 && found >= 19, `generated qa.config.ts loads and finds the routes (exit ${gen.status}, ${found} routes)`);
  for (const [name, opts] of [["full", { environmentId: ENV_ID, stagingBranch: "release/staging", platformAccounts: true }], ["pr-only", { environmentId: null, stagingBranch: "staging", platformAccounts: false }],
    ["not-hosted", { environmentId: ENV_ID, stagingBranch: "main", platformAccounts: true, app: { start: "npm start", port: 3000, seed: "npm run seed", databases: ["postgres", "mongodb"], secrets: ["JWT_SECRET"] } }]] as const) {
    const y = ci.workflowYaml({ platformUrl: "https://qa.example.com", ...opts } as any);
    const doc = parse(y);
    check(name === "not-hosted" ? Object.keys(doc.jobs).join() === "app" && doc.on.push.branches[0] === "main" : doc.jobs.pr && (name === "full" ? doc.jobs.staging && doc.on.push.branches[0] === "release/staging" : !doc.jobs.staging), `generated workflow (${name}) has the right jobs`);
    const withs = Object.values<any>(doc.jobs).flatMap((j) => j.steps.filter((st: any) => st.uses === "./.veriq-action").map((st: any) => st.with));
    check(withs.length && withs.every((w) => Object.keys(w).every((k) => declared.has(k))), `generated workflow (${name}) only uses inputs the action declares`);
    // Every job downloads the action from the server into .veriq before using it, and names no action repository
    const jobsOk = Object.values<any>(doc.jobs).every((j) => {
      const get = j.steps.findIndex((st: any) => st.name === "Get VeriQ"), use = j.steps.findIndex((st: any) => st.uses === "./.veriq-action");
      return get >= 0 && use > get && /\$QA_PLATFORM_URL\/api\/v1\/runner\/action\.tgz/.test(j.steps[get].run) && j.steps[get].env.QA_PLATFORM_API_KEY === "${{ secrets.QA_PLATFORM_API_KEY }}";
    });
    const repos = Object.values<any>(doc.jobs).flatMap((j) => j.steps.map((st: any) => st.uses).filter((u: string) => u && !u.startsWith("./") && !/^actions\/(checkout|setup-node)@/.test(u)));
    check(jobsOk && repos.length === 0, `generated workflow (${name}) gets the action from the server (${repos.join(", ") || "no repository named"})`);
    const actionlint = process.env.ACTIONLINT;
    if (actionlint && fs.existsSync(actionlint)) {
      const f = path.join(genDir, ".github/workflows", `qa-${name}.yml`);
      fs.writeFileSync(f, y);
      const lint = spawnSync(actionlint, [f], { encoding: "utf8" });
      check(lint.status === 0, `generated workflow (${name}) passes actionlint ${lint.stdout.trim()}`);
    }
  }

  // 7. A frontend repository: wait for the host's deploy checks, then open the dashboards
  const waitStep = action.runs.steps.find((st: any) => st.name === "Wait for the deploy checks");
  check(waitStep?.if.startsWith("inputs.wait-for-checks != ''") && action.runs.steps.indexOf(waitStep) < action.runs.steps.indexOf(runStep), "the deploy-checks step runs before the agent, only when wait-for-checks is set");
  /** The action's "Wait for the deploy checks" step, verbatim, from the bundle */
  const runWait = async (inputs: Record<string, string>, sha: string) => {
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME ?? ws, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: sha, GITHUB_RUN_ID: "987", GITHUB_API_URL: github.url, ...stepEnv(inputs, ws, waitStep) };
    const started = Date.now();
    const child = spawn("bash", ["-c", waitStep.run], { cwd: actionDir, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out, ms: Date.now() - started };
  };
  const runUploads = () => platform.log.filter((x) => x.url === "/api/v1/runner/runs").length;
  const uploadsBeforeWaits = runUploads();
  const own = (sha: string) => ({ id: 1, name: "staging", status: "in_progress", conclusion: null, details_url: `https://github.com/acme/shop/actions/runs/987/job/${sha}` });
  checkRuns["abc1234def"] = [own("a"), { id: 2, name: "Workers Builds: shop-staging", status: "completed", conclusion: "success", details_url: "https://dash.cloudflare.com/b/2" }];
  const w1 = await runWait({ "wait-for-checks": "*staging*" }, "abc1234def");
  check(w1.code === 0 && w1.out.includes("Deployed: Workers Builds: shop-staging") && w1.ms >= 14_000, `deploy checks passed: the step waits one confirming poll, never on its own job (exit ${w1.code}, ${Math.round(w1.ms / 1000)}s)`);
  checkRuns["bad1234def"] = [own("b"), { id: 3, name: "Workers Builds: shop-staging", status: "completed", conclusion: "failure", details_url: "https://dash.cloudflare.com/b/3" }];
  const w2 = await runWait({ "wait-for-checks": "Workers Builds: *staging*" }, "bad1234def");
  check(w2.code === 3 && w2.out.includes('::error title=VeriQ: deploy not ready::Deploy check "Workers Builds: shop-staging" ended with failure') && w2.ms >= 55_000 && w2.ms < 90_000, `a failed Cloudflare build waits a minute for another build of the commit, then stops the job with an error that names the check (${Math.round(w2.ms / 1000)}s)`);
  checkRuns["bad2234def"] = [own("b"), { id: 5, name: "Vercel: shop-staging", status: "completed", conclusion: "failure", details_url: "https://vercel.com/b/5" }];
  const w2b = await runWait({ "wait-for-checks": "*staging*" }, "bad2234def");
  check(w2b.code === 3 && w2b.out.includes('Deploy check "Vercel: shop-staging" ended with failure') && w2b.ms < 10_000, "a failed deploy on another host stops the job at once");
  checkRuns["bad3234def"] = [own("b"), { id: 6, name: "Workers Builds: shop-staging", status: "completed", conclusion: "success", details_url: "https://dash.cloudflare.com/b/6" }, { id: 7, name: "Workers Builds: shop-staging", status: "completed", conclusion: "failure", details_url: "https://dash.cloudflare.com/b/7" }];
  const w2c = await runWait({ "wait-for-checks": "*staging*" }, "bad3234def");
  check(w2c.code === 0 && w2c.out.includes("https://dash.cloudflare.com/b/7") && w2c.out.includes("Deployed: Workers Builds: shop-staging"), `a commit that one Cloudflare build deployed is tested although another build of it failed (exit ${w2c.code})`);
  checkRuns["0001234def"] = [{ id: 4, name: "Workers Builds: client-admin-frontend", status: "completed", conclusion: "failure", details_url: "https://dash.cloudflare.com/b/4" }];
  const w3 = await runWait({ "wait-for-checks": "Vercel", "wait-timeout": "1" }, "0001234def");
  check(w3.code === 3 && w3.out.includes('waiting for deploy checks matching "Vercel" on 0001234. Checks on this commit: Workers Builds: client-admin-frontend.'), "no matching deploy check: the timeout lists the checks that did appear");
  const w4 = await runWait({ "wait-for-checks": "*staging*", "github-token": "ghs_wrong" }, "abc1234def");
  check(w4.code === 3 && w4.out.includes('needs "checks: read"'), "a token that can't read checks fails fast with the permission to add");
  check(runUploads() === uploadsBeforeWaits, "without the platform inputs a failed deploy is only in the job's log");

  // One job per environment (Rewaldo): the business build failed, the admin build passed
  const onVeriq = { suite: "staging", "platform-url": platform.url, "platform-api-key": KEY, "platform-environment": ENV_ID };
  checkRuns["ad21234def"] = [own("c"),
    { id: 5, name: "Workers Builds: rewaldo-staging-business", status: "completed", conclusion: "failure", details_url: "https://dash.cloudflare.com/b/5" },
    { id: 6, name: "Workers Builds: rewaldo-staging-admin", status: "completed", conclusion: "success", details_url: "https://dash.cloudflare.com/b/6" }];
  envDeployWords = { own: ["admin"], others: ["business"] };
  const w5 = await runWait({ "wait-for-checks": "*staging*", ...onVeriq }, "ad21234def");
  check(w5.code === 0 && w5.out.includes('Not waiting for "Workers Builds: rewaldo-staging-business": it deploys another environment (business)') && w5.out.includes("Deployed: Workers Builds: rewaldo-staging-admin"),
    `the admin job tests the admin deploy although the business build failed (exit ${w5.code})`);
  check(runUploads() === uploadsBeforeWaits, "a passed wait reports nothing by itself (the test run does)");
  envDeployWords = { own: ["business"], others: ["admin"] };
  const w6 = await runWait({ "wait-for-checks": "*staging*", ...onVeriq }, "ad21234def");
  check(runUploads() === uploadsBeforeWaits + 1, "the failed deploy is reported once");
  const failedUp = platform.log.filter((x) => x.url === "/api/v1/runner/runs").at(-1)?.body;
  check(w6.code === 3 && w6.out.includes('::error title=VeriQ: deploy not ready::Deploy check "Workers Builds: rewaldo-staging-business" ended with failure') && w6.out.includes(`Reported to the platform as "Couldn't test"`),
    `the business job stops on its own failed build and reports it to VeriQ (exit ${w6.code})`);
  check(failedUp?.gate.envError === 'Your deploy failed, so nothing new was tested. Deploy check "Workers Builds: rewaldo-staging-business" ended with failure: not testing the previous deploy. Build log: https://dash.cloudflare.com/b/5'
    && failedUp.gate.passed === false && failedUp.results.length === 0 && failedUp.environmentId === ENV_ID && failedUp.suite === "staging" && failedUp.git.sha === "ad21234def" && failedUp.trigger === "deploy",
    `the platform gets a "Couldn't test" run for that environment with the reason and the build log, and no findings: ${JSON.stringify(failedUp?.gate)}`);
  check(!w6.out.includes(KEY), "the API key never appears in the log");
  envDeployWords = null;

  // An app that isn't hosted and didn't start in GitHub: the action's own step reports why to VeriQ
  const tellStep = action.runs.steps.find((st: any) => st.name === "Tell VeriQ the app didn't start");
  const appTemp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-app-temp-"));
  fs.writeFileSync(path.join(appTemp, "veriq-app-problem.txt"), "Your app stopped right after starting in GitHub (exit code 1). Last line of its output: Error: JWT_SECRET is not set\n");
  const tell = await runBash(tellStep.run, actionDir, { PATH: process.env.PATH!, HOME: process.env.HOME ?? ws, RUNNER_TEMP: appTemp, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/solo", GITHUB_SHA: "50101234de", GITHUB_EVENT_NAME: "pull_request", ...stepEnv({ ...onVeriq, suite: "pr" }, ws, tellStep), SUITE: "pr" });
  const appUp = platform.log.filter((x) => x.url === "/api/v1/runner/runs").at(-1)?.body;
  check(tell.status === 0 && runUploads() === uploadsBeforeWaits + 2 && appUp?.gate.envError === "Your app stopped right after starting in GitHub (exit code 1). Last line of its output: Error: JWT_SECRET is not set"
    && appUp.results.length === 0 && appUp.environmentId === ENV_ID && appUp.suite === "pr" && appUp.selectionReason === "starting the app" && appUp.trigger === "pr",
    `an app that didn't start in GitHub shows in VeriQ as "Couldn't test" with the reason (exit ${tell.status}): ${JSON.stringify(appUp?.gate)} ${tell.out}`);
  check(tellStep.if.startsWith("failure() && inputs.app-start != ''"), "the report runs only when an app step failed");
  fs.rmSync(appTemp, { recursive: true, force: true });

  // The setup merge changes only VeriQ's files: the first run tests what is deployed now
  const pushStep = action.runs.steps.find((st: any) => st.id === "push");
  const waitChecksIf = waitStep.if as string, waitDeploy = action.runs.steps.find((st: any) => st.name === "Wait for the deployment");
  check(pushStep && /github.event_name == 'push'/.test(pushStep.if) && action.runs.steps.indexOf(pushStep) < action.runs.steps.indexOf(waitStep)
    && waitChecksIf.includes("steps.push.outputs.app-changed != 'false'") && waitDeploy.env.FRESH === "${{ steps.push.outputs.app-changed == 'false' && '' || '--fresh' }}" && /\$FRESH/.test(waitDeploy.run),
    "the waits depend on what the push changed: no deploy-check wait and no fresh-process wait when only VeriQ's files changed");
  const runPush = async (before: string, sha: string) => {
    const out = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-push-")), "out");
    fs.writeFileSync(out, "");
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME ?? ws, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: sha, GITHUB_OUTPUT: out,
      GITHUB_WORKFLOW_REF: "acme/shop/.github/workflows/qa.yml@refs/heads/staging", GITHUB_API_URL: github.url,
      ...stepEnv({ "github-token": "ghs_fake_token" }, ws, { env: { ...pushStep.env, BEFORE: before } }) };
    const child = spawn("bash", ["-c", pushStep.run], { cwd: actionDir, env });
    let log = "";
    child.stdout.on("data", (d) => (log += d)); child.stderr.on("data", (d) => (log += d));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, log, output: fs.readFileSync(out, "utf8") };
  };
  compares["aaa1111...abc1234def"] = [".github/workflows/qa.yml", "qa.config.ts"];
  const setupMerge = await runPush("aaa1111", "abc1234def");
  check(setupMerge.code === 0 && setupMerge.output === "app-changed=false\n" && setupMerge.log.includes("only VeriQ's files (.github/workflows/qa.yml, qa.config.ts): testing what is deployed now"), `the setup merge tests what is deployed now (${setupMerge.output.trim() || setupMerge.log.slice(-200)})`);
  compares["aaa2222...abc1234def"] = ["qa.config.ts", "src/app.ts"];
  const appPush = await runPush("aaa2222", "abc1234def");
  check(appPush.code === 0 && appPush.output === "app-changed=true\n" && appPush.log.includes("waiting for its deploy"), "a push that changes the app waits for its deploy");
  const unknown = await runPush("aaa3333", "abc1234def");
  check(unknown.code === 0 && unknown.output === "app-changed=true\n" && unknown.log.includes("HTTP 404"), "when GitHub can't say what changed, the job waits for the deploy");

  // The generated frontend config, run by the action against the fixture dashboard. The file's
  // URL and login page are stale (the dashboard moved after the setup PR); the environment on
  // the platform has the current ones, and the run must use those
  fs.mkdirSync(path.join(ws, "web"), { recursive: true });
  fs.writeFileSync(path.join(ws, "web/qa.config.ts"), ci.configTs({ projectName: "Shop web", stack: "web-frontend", accounts: [{ name: "merchantA", role: "MERCHANT", environmentId: ENV_ID }], webApps: [{ name: "business", baseUrl: "http://127.0.0.1:9/old-web", loginPath: "/signin", environmentId: ENV_ID }] }));
  envWebApps = [{ name: "business", baseUrl: `http://127.0.0.1:${FIXTURE_PORT}/web`, loginPath: "/login.html", account: "merchantA" }];
  const runsBefore = platform.log.filter((x) => x.url === "/api/v1/runner/runs").length;
  const fe = await runStep_({ config: "web/qa.config.ts", suite: "staging", "platform-url": platform.url, "platform-api-key": KEY, "platform-environment": ENV_ID, "platform-accounts": "true", "after-deploy": "true" }, { name: "push", payload: {}, sha: "abc1234def", headRef: "staging" });
  const feRuns = platform.log.filter((x) => x.url === "/api/v1/runner/runs");
  const feUp = feRuns.length > runsBefore ? feRuns.at(-1)!.body : null;
  const byPlugin = Object.fromEntries((feUp?.results ?? []).map((r: any) => [r.plugin, r]));
  if (!feUp) console.log(fe.stdout.slice(-3000));
  check(feUp && byPlugin["web-crawl"]?.status === "failed" && byPlugin["web-a11y"] && byPlugin["web-a11y"].status !== "skipped", `frontend staging: logs in and crawls the dashboard (web-crawl ${byPlugin["web-crawl"]?.status}, web-a11y ${byPlugin["web-a11y"]?.status})`);
  check(feUp && byPlugin["web-crawl"].findings.some((f: any) => /Uncaught JavaScript error/.test(f.title)), "frontend staging: the planted JavaScript error is found");
  check(feUp?.environmentId === ENV_ID && feUp?.deploymentId && /Test accounts from the platform: merchantA/.test(fe.stdout), "frontend staging: the run is recorded under its environment and deployment, with the platform's accounts");
  check(/No backend source \(backend: false\)/.test(fe.stdout) && fe.outputs.code === "1", `frontend staging: no backend needed; the gate fails on the planted bugs (code ${fe.outputs.code})`);
  check(fe.stdout.includes(`Dashboards from the platform: business (http://127.0.0.1:${FIXTURE_PORT}/web/login.html, as merchantA)`) && !fe.stdout.includes("old-web"), "frontend staging: the dashboard URL and login page come from the platform environment, not the stale file");
  // A test account that can't log in is a setup problem: the run couldn't test the environment
  // (exit 3, env_error on the platform), not code findings that open issues
  envWebApps = [{ name: "business", baseUrl: `http://127.0.0.1:${FIXTURE_PORT}/web`, loginPath: "/login.html", account: "stale" }];
  const stale = await runStep_({ config: "web/qa.config.ts", suite: "staging", "platform-url": platform.url, "platform-api-key": KEY, "platform-environment": ENV_ID, "platform-accounts": "true", "after-deploy": "true" }, { name: "push", payload: {}, sha: "abc1234def", headRef: "staging" });
  const staleUp = platform.log.filter((x) => x.url === "/api/v1/runner/runs").at(-1)!.body;
  check(stale.outputs.code === "3" && /could not log in as "stale" at http:\/\/127\.0\.0\.1:\d+\/web\/login\.html: still on the login page after submitting; the login request POST http:\/\/127\.0\.0\.1:\d+\/api\/v1\/auth\/login answered 400 \(page says: ".*Invalid credentials"\)/.test(stale.stdout) && /The environment could not be tested: Could not log in to the business dashboard/.test(stale.stdout), `stale account: the log says why the login failed and the run exits 3 (code ${stale.outputs.code})`);
  check(/^Could not log in to the business dashboard: still on the login page/.test(staleUp.gate.envError ?? "") && staleUp.gate.blocking === 0 && staleUp.gate.passed === false, "stale account: uploaded as an environment problem with no blocking code findings");
  check(stale.stdout.includes("::error title=QA high%3A Could not log in to the business dashboard") && /::Could not log in to the business dashboard: still on the login page/.test(stale.stdout), "stale account: the annotation's message, which the job log shows, starts with the reason");
  check(stale.stdout.includes("::add-mask::OldPass#0") && stale.stdout.split("OldPass#0").length === 2, "stale account: the password is only ever masked, never printed");
  check(fs.readFileSync(path.join(root, "action.yml"), "utf8").includes(`3) echo "::error title=QA couldn't test the environment::`), "the Quality gate step names exit 3 a setup problem, not a code finding");

  // ── Cloudflare's bot protection in front of the dashboard ─────────────────
  // A stand-in for Cloudflare: its API keeps IP Access rules, and a gate in front of the fixture
  // dashboard shows the "Just a moment…" challenge unless the runner's IP (127.0.0.1) is allowed
  const CF_TOKEN = "cf_test_token_0123456789abcdefghijklmnop";
  const cfRules: Array<{ id: string; notes: string; created_on: string; configuration: { target: string; value: string } }> = [];
  const cfApi = await fakeServer((r, res) => {
    if (r.auth !== `Bearer ${CF_TOKEN}`) return json(res, 403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }] });
    const u = new URL(r.url, "http://cf");
    if (u.pathname === "/client/v4/zones") return json(res, 200, { success: true, result: [{ id: "c".repeat(32), name: "shop.test" }] });
    const m = /^\/client\/v4\/zones\/\w+\/firewall\/access_rules\/rules(?:\/(\w+))?$/.exec(u.pathname);
    if (!m) return json(res, 404, { success: false, errors: [{ code: 7003, message: "No route" }] });
    if (r.method === "GET") return json(res, 200, { success: true, result: cfRules.filter((x) => !u.searchParams.get("notes") || x.notes.includes(u.searchParams.get("notes")!)) });
    if (r.method === "POST") {
      const rule = { id: `rule${cfRules.length + 1}`.padEnd(32, "0"), notes: r.body.notes, created_on: new Date().toISOString(), configuration: r.body.configuration };
      cfRules.push(rule);
      return json(res, 200, { success: true, result: rule });
    }
    const i = cfRules.findIndex((x) => x.id === m[1]);
    if (i >= 0) cfRules.splice(i, 1);
    return json(res, 200, { success: true, result: { id: m[1] } });
  });
  const trace = await fakeServer((_r, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("fl=1\nip=127.0.0.1\nts=1\n"); });
  const guard = http.createServer((req, res) => {
    if (!cfRules.some((x) => x.configuration.value === "127.0.0.1")) {
      res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" });
      return res.end('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="challenge-running">Verify you are human</div></body></html>');
    }
    // Like Cloudflare in front of an origin: the app sees its own host and origin
    const headers = { ...req.headers, host: `127.0.0.1:${FIXTURE_PORT}`, ...(req.headers.origin ? { origin: `http://127.0.0.1:${FIXTURE_PORT}` } : {}) };
    const up = http.request({ host: "127.0.0.1", port: FIXTURE_PORT, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  await new Promise<void>((r) => guard.listen(0, "127.0.0.1", r));
  const guardUrl = `http://127.0.0.1:${(guard.address() as AddressInfo).port}`;
  envWebApps = [{ name: "business", baseUrl: `${guardUrl}/web`, loginPath: "/login.html", account: "merchantA" }];
  const feInputs = { config: "web/qa.config.ts", suite: "staging", "platform-url": platform.url, "platform-api-key": KEY, "platform-environment": ENV_ID, "platform-accounts": "true", "after-deploy": "true" };
  const pushEvent = { name: "push", payload: {}, sha: "abc1234def", headRef: "staging" };

  // Without the token the challenge stops the browser: a setup problem, as before
  const blocked = await runStep_(feInputs, pushEvent);
  check(blocked.outputs.code === "3" && blocked.stdout.includes("Cloudflare's bot check stopped the browser before the app loaded"), `bot protection without a Cloudflare token: the run couldn't test (code ${blocked.outputs.code})`);

  const steps = action.runs.steps as any[];
  const allowStep = steps.find((st) => st.name === "Let this runner through Cloudflare"), revokeStep = steps.find((st) => st.name === "Remove this runner from Cloudflare");
  const qaIndex = steps.findIndex((st) => st.id === "qa");
  const when = "inputs.suite != 'pr' && inputs.app-start == '' && (inputs.cloudflare-token != '' || inputs.platform-api-key != '')";
  check(allowStep?.if === when && revokeStep?.if === `always() && ${when}` && steps.indexOf(allowStep) === qaIndex - 1 && steps.indexOf(revokeStep) === qaIndex + 1,
    "the runner is allowed just before the QA run and removed just after it, even when the run fails; never for pull requests");
  const runner = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "qa-runner-temp-"));
  // The token comes from VeriQ (set once in CI setup); the action's cloudflare-token input overrides it
  const runCf = async (st: any, input = "") => {
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME ?? ws, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/shop", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: runner,
      QA_CLOUDFLARE_API_URL: `${cfApi.url}/client/v4`, QA_IP_TRACE_URLS: trace.url, QA_CLOUDFLARE_SETTLE_MS: "0", ...stepEnv({ "cloudflare-token": input, "platform-url": platform.url, "platform-api-key": KEY }, ws, st) };
    const child = spawn("bash", ["-c", st.run], { cwd: actionDir, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += d));
    return { code: await new Promise<number | null>((resolve) => child.on("close", resolve)), out };
  };
  const none = await runCf(allowStep);
  check(none.code === 0 && none.out.includes("Cloudflare: no token set for this project, nothing to do") && cfRules.length === 0, "no Cloudflare token in VeriQ: the step does nothing");
  platformCloudflare = CF_TOKEN;
  const allowed = await runCf(allowStep);
  check(allowed.code === 0 && allowed.out.includes(`::add-mask::${CF_TOKEN}`) && allowed.out.split(CF_TOKEN).length === 2 && allowed.out.includes("Cloudflare: this runner (127.0.0.1) is allowed on shop.test for this run") && cfRules.length === 1 && cfRules[0].notes === "veriq-run acme/shop run 77.1" && cfRules[0].configuration.target === "ip",
    `Cloudflare token: the runner's IP is allowed for the run (${allowed.out.trim().slice(-300)})`);
  const through = await runStep_(feInputs, pushEvent);
  check(!/could not log in|bot check/.test(through.stdout) && through.stdout.includes("web-a11y") && through.outputs.code === "1", `with the runner allowed, the dashboard behind bot protection is logged in and tested (code ${through.outputs.code})`);
  const revoked = await runCf(revokeStep);
  check(revoked.code === 0 && revoked.out.includes("this runner's access was removed (1 rule(s))") && cfRules.length === 0 && !fs.existsSync(path.join(runner, "veriq-cloudflare.json")), "after the run the rule is removed and nothing is left on the runner");
  check((await runCf(revokeStep)).out.includes("Cloudflare: nothing to remove"), "removing twice (or after an allow that failed) is harmless");
  // The input overrides VeriQ's token: here a wrong one
  const wrong = await runCf(allowStep, "cf_wrong_token_0123456789abcdefghijk");
  check(wrong.code === 0 && wrong.out.includes("couldn't let this runner through (Cloudflare refused GET /zones: Invalid access token (9109))") && wrong.out.includes("::warning title=VeriQ: Cloudflare not set up for this run::") && wrong.out.includes("::add-mask::cf_wrong_token") && wrong.out.split("cf_wrong_token").length === 2 && cfRules.length === 0,
    "a wrong token warns and lets the run continue; the token is only ever masked, never printed");
  platformCloudflare = null;
  fs.rmSync(runner, { recursive: true, force: true });
  guard.close(); cfApi.close(); trace.close();

  envWebApps = [{ name: "business", baseUrl: `http://127.0.0.1:${FIXTURE_PORT}/web`, loginPath: "/login.html", account: "merchantA" }];
  const fePr = await runStep_({ config: "web/qa.config.ts", suite: "pr", "platform-url": platform.url, "platform-api-key": KEY }, pr);
  const prUp = platform.log.filter((x) => x.url === "/api/v1/runner/runs").at(-1)!.body;
  const secrets = prUp.results.find((r: any) => r.plugin === "secrets");
  check(fePr.outputs.code !== "2" && secrets && secrets.status !== "skipped", `frontend pull request: the secret scan runs on the frontend's code (${secrets?.status}${secrets?.reason ? `: ${secrets.reason}` : ""})`);
  // Custom runner labels must be declared for actionlint, as a repository using them would
  fs.writeFileSync(path.join(genDir, ".github/actionlint.yaml"), "self-hosted-runner:\n  labels: [veriq]\n");
  for (const [name, opts] of [["frontend", { frontend: true, environmentId: null, environmentIds: [ENV_ID, "44444444-4444-4444-8444-444444444444"], stagingBranch: "staging", platformAccounts: true, deployChecks: "Workers Builds: shop-*" }], ["frontend-pr-only", { frontend: true, environmentId: null, stagingBranch: "staging", platformAccounts: true }], ["frontend-own-runner", { frontend: true, environmentId: null, environmentIds: [ENV_ID], stagingBranch: "staging", platformAccounts: true, runnerLabels: " self-hosted ,veriq" }]] as const) {
    const y = ci.workflowYaml({ platformUrl: "https://qa.example.com", ...opts });
    const doc = parse(y);
    const withs = Object.values<any>(doc.jobs).flatMap((j) => j.steps.filter((st: any) => st.uses === "./.veriq-action").map((st: any) => st.with));
    check(withs.length && withs.every((w) => Object.keys(w).every((k) => declared.has(k))), `generated workflow (${name}) only uses inputs the action declares`);
    if (name === "frontend") {
      const st = doc.jobs.staging;
      check(st.strategy.matrix.environment.length === 2 && st.env.QA_PLATFORM_ENV === "${{ matrix.environment }}" && doc.permissions.checks === "read" && !doc.env.QA_PLATFORM_ENV, "generated workflow (frontend): one staging job per environment, with checks: read");
      check(st["runs-on"] === "ubuntu-latest", "generated workflow (frontend): GitHub's runners by default");
      check(!/cloudflare/i.test(y), "generated workflow (frontend): nothing about Cloudflare to edit (the token is set in VeriQ)");
    } else if (name === "frontend-own-runner") {
      check(JSON.stringify(doc.jobs.staging["runs-on"]) === JSON.stringify(["self-hosted", "veriq"]) && doc.jobs.pr["runs-on"] === "ubuntu-latest" && y.includes("sudo npx playwright install-deps chromium"),
        "generated workflow (own runner): staging and nightly on the given labels, pull requests on GitHub's runners, with the one-time setup noted");
    } else check(!doc.jobs.staging && !doc.permissions.checks, "generated workflow (frontend-pr-only): pull-request checks only");
    const actionlint = process.env.ACTIONLINT;
    if (actionlint && fs.existsSync(actionlint)) {
      const f = path.join(genDir, ".github/workflows", `qa-${name}.yml`);
      fs.writeFileSync(f, y);
      const lint = spawnSync(actionlint, ["-config-file", path.join(genDir, ".github/actionlint.yaml"), f], { encoding: "utf8" });
      check(lint.status === 0, `generated workflow (${name}) passes actionlint ${lint.stdout.trim()}`);
    }
  }

} finally {
  fixture.kill();
  github.close();
  platform.close();
  fs.rmSync(ws, { recursive: true, force: true });
  fs.rmSync(actionDir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} action check(s) failed` : "\nAll action checks passed");
process.exit(failed ? 1 : 0);
