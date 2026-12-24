#!/usr/bin/env node
// qa: plugin-first QA agent. Command reference lives in USAGE below (printed by `qa help`),
// so it stays correct whether run from source (tsx) or the bundled CLI.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import * as readline from "node:readline/promises";
import { loadConfig } from "./core/config.js";
import { makeLogger, type RunContext } from "./core/context.js";
import { HttpClient } from "./core/http.js";
import { AuthProvider } from "./core/auth.js";
import { runPlugins, targetNeeded } from "./core/runner.js";
import { pingUntilAwake } from "./core/wake.js";
import { exportUptimeHistory, resolveStorePath } from "./core/observation-history.js";
import { gate, loadKnownIssues, mergeKnown, triage, writeBaseline } from "./core/triage.js";
import { writeReports, type RunSummary } from "./core/report.js";
import { allowIps, ApprovedCasesSchema, checkGate, knownFromDecisions, removeRules, CloudflareError, type AllowedRule, type ApprovedCase, type Decisions } from "@qa/shared";
import { fetchAccounts, fetchCloudflareToken, fetchDecisions, fetchDeployWords, fetchTestCases, fetchWebApps, reportDeployment, uploadRun, uploadArtifacts, type UploadResult } from "./core/upload.js";
import { buildProfile, routesFromProfile } from "./core/profile.js";
import { annotations, appendFileEnv, githubContext, gitInfo, prCommentBody, setCommitStatus, statusFor, triggerFrom, upsertPrComment, writeOutputs } from "./core/github.js";
import { changedFiles, selectRoutes } from "./core/changes.js";
import { waitForChecks, type EnvironmentWords } from "./core/deploy-checks.js";
import { pushChanges, veriqFiles } from "./core/push-changes.js";
import { routeRules } from "./discovery/code-rules.js";
import { discoverRoutes } from "./discovery/express-routes.js";
import { importRoutes } from "./discovery/import.js";
import { loadPlugins } from "./core/plugin-sdk.js";
import { buildOpenApi } from "./discovery/openapi.js";
import { PLUGINS, pluginByName } from "./plugins/index.js";
import { analyseProject, detectBackend, envQaStarter, writeProjectFiles } from "./core/init-project.js";
import { convertRecording } from "./core/record-flow.js";
import { startRecorderSession } from "./core/recorder-session.js";
import type { Suite } from "./core/types.js";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", short: "c", default: "qa.config.ts" },
    suite: { type: "string", short: "s", default: "local" },
    "base-url": { type: "string" },
    "backend-dir": { type: "string" },
    "changed-from": { type: "string" },
    only: { type: "string" },
    out: { type: "string" },
    "allow-mutations": { type: "boolean" },
    baseline: { type: "boolean", default: false },
    "update-visual": { type: "boolean", default: false },
    upload: { type: "boolean", default: false },
    "platform-env": { type: "string" },
    "platform-accounts": { type: "boolean", default: false },
    "after-deploy": { type: "boolean", default: false },
    "deploy-version": { type: "string" },
    github: { type: "boolean", default: false },
    "routes-file": { type: "string" },
    verbose: { type: "boolean", short: "v", default: false },
    url: { type: "string" },
    app: { type: "string" },
    name: { type: "string" },
    channel: { type: "string" },
    path: { type: "string", default: "/health" },
    timeout: { type: "string", default: "900" },
    fresh: { type: "boolean", default: false },
    checks: { type: "string" },
    "cases-file": { type: "string" },
    "message-file": { type: "string" },
    before: { type: "string" },
    "config-file": { type: "string" },
    state: { type: "string" },
    label: { type: "string" },
    file: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    target: { type: "string" },
    outcome: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
    openapi: { type: "string" },
    project: { type: "string" },
    ci: { type: "boolean", default: false },
    action: { type: "string" },
    yes: { type: "boolean", short: "y", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const log = makeLogger(!!opt.verbose);

// Local runs: load credentials from .env.qa if present (CI passes real env vars instead)
const envFile = path.resolve(".env.qa");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const cmd = positionals[0] ?? "help";

const platform = () => {
  const url = process.env.QA_PLATFORM_URL;
  const apiKey = process.env.QA_PLATFORM_API_KEY;
  return url && apiKey ? { url, apiKey, environmentId: opt["platform-env"] ?? process.env.QA_PLATFORM_ENV } : null;
};

/** Test-account logins from the platform vault (--platform-accounts). Masked in GitHub logs. */
async function platformAccounts() {
  if (!opt["platform-accounts"] && process.env.QA_PLATFORM_ACCOUNTS !== "true") return undefined;
  const p = platform();
  if (!p?.environmentId) throw new Error("--platform-accounts needs QA_PLATFORM_URL, QA_PLATFORM_API_KEY and an environment (--platform-env or QA_PLATFORM_ENV)");
  const accounts = await fetchAccounts(p, p.environmentId);
  if (process.env.GITHUB_ACTIONS === "true") for (const a of accounts) console.log(`::add-mask::${a.secret}`);
  return accounts;
}

/**
 * The team's decisions on the dashboard (accepted and ignored issues, blocking/advisory checks),
 * applied before the gate. Without them the run still works, from the local known-issues file.
 */
async function platformDecisions(): Promise<Decisions | undefined> {
  const p = platform();
  if (!p || process.env.QA_PLATFORM_DECISIONS === "false") return undefined;
  try {
    const d = await fetchDecisions(p);
    log.info(`Team decisions from VeriQ: ${d.issues.length} accepted or ignored issue(s), ${Object.keys(d.checks).length} check setting(s)`);
    return d;
  } catch (e) {
    log.warn(`Couldn't read the team's decisions from VeriQ (${(e as Error).message}): the gate uses the local known-issues file only`);
    return undefined;
  }
}

/**
 * The approved test cases to run: from a file (hosted runs), or from the platform on staging and
 * full runs. QA_PLATFORM_CASES=false leaves them out. Without them the run still works.
 */
async function approvedCases(suite: Suite, wanted: boolean): Promise<ApprovedCase[]> {
  if (opt["cases-file"]) return ApprovedCasesSchema.parse(JSON.parse(fs.readFileSync(opt["cases-file"], "utf8")));
  const p = platform();
  if (!p || process.env.QA_PLATFORM_CASES === "false" || !(wanted || (!opt.only && ["staging", "full", "nightly"].includes(suite)))) return [];
  try {
    const cases = await fetchTestCases(p);
    if (cases.length) log.info(`Test cases from VeriQ: ${cases.length} approved`);
    return cases;
  } catch (e) {
    log.warn(`Couldn't read the approved test cases from VeriQ (${(e as Error).message}): the run goes on without them`);
    return [];
  }
}

/** A run tied to a platform environment takes its dashboards from there (QA_PLATFORM_WEB=false keeps the file's) */
async function platformWebApps() {
  const p = platform();
  if (!p?.environmentId || process.env.QA_PLATFORM_WEB === "false") return undefined;
  try {
    return await fetchWebApps(p, p.environmentId);
  } catch (e) {
    log.warn(`Couldn't read the environment's dashboards from the platform (${(e as Error).message}): using the ones in the config`);
    return undefined;
  }
}

async function setup(withDiscovery = true, tolerateDiscoveryError = false) {
  const { config, configDir, fromPlatform, webFromPlatform } = await loadConfig(opt.config!, {
    baseUrl: opt["base-url"] ?? process.env.QA_BASE_URL,
    backendDir: opt["backend-dir"] ?? process.env.QA_BACKEND_DIR,
    allowMutations: opt["allow-mutations"] ?? (process.env.QA_ALLOW_MUTATIONS === "true" ? true : undefined),
    platformAccounts: await platformAccounts(),
    platformWebApps: await platformWebApps(),
  });
  if (fromPlatform.length) log.info(`Test accounts from the platform: ${fromPlatform.join(", ")}`);
  if (webFromPlatform) log.info(`Dashboards from the platform: ${config.web.apps.map((a) => `${a.name} (${a.baseUrl}${a.loginPath}, as ${a.account || "no account"})`).join(", ")}`);
  const outDir = path.resolve(opt.out ?? "qa-out");
  fs.mkdirSync(outDir, { recursive: true });
  // Without source (hosted runner): the route list comes from a project profile
  if (config.discovery) {
    const imported = importRoutes(configDir, config.discovery);
    return { config, configDir, outDir, routes: imported.routes, fromSource: false };
  }
  if (opt["routes-file"]) {
    const routes = routesFromProfile(JSON.parse(fs.readFileSync(opt["routes-file"], "utf8")));
    log.info(`${routes.length} routes from ${path.basename(opt["routes-file"])} (no source)`);
    return { config, configDir, outDir, routes, fromSource: false };
  }
  if (config.backend.none) {
    log.info("No backend source (backend: false): checks that read routes are skipped");
    return { config, configDir, outDir, routes: [], fromSource: false };
  }
  if (!fs.existsSync(config.backend.dir)) throw new Error(`Backend dir not found: ${config.backend.dir} (set QA_BACKEND_DIR)`);
  let discovery: ReturnType<typeof discoverRoutes>;
  try {
    discovery = withDiscovery ? discoverRoutes({ backendDir: config.backend.dir, routesIndex: config.backend.routesIndex, apiPrefix: config.backend.apiPrefix, appFile: config.backend.appFile }) : { routes: [], warnings: [] };
  } catch (e) {
    if (!tolerateDiscoveryError) throw e;
    return { config, configDir, outDir, routes: [], fromSource: false, discoveryError: (e as Error).message };
  }
  for (const w of discovery.warnings) log.warn(w);
  return { config, configDir, outDir, routes: discovery.routes, fromSource: withDiscovery, discoveryError: undefined as string | undefined };
}

async function cmdDiscover() {
  const { config, configDir, outDir, routes } = await setup();
  fs.writeFileSync(path.join(outDir, "routes.json"), JSON.stringify(routes.map(({ routerFile, ...r }) => r), null, 2));
  if (config.discovery?.format === "openapi") {
    const imported = importRoutes(configDir, config.discovery);
    fs.writeFileSync(path.join(outDir, "openapi.json"), JSON.stringify(imported.document, null, 2));
    log.info(`${routes.length} imported routes; original OpenAPI contract preserved in ${path.join(outDir, "openapi.json")}`);
    return 0;
  }
  const oa = await buildOpenApi(routes, { title: `${config.project} API`, serverUrl: config.target.baseUrl, outFile: path.join(outDir, "openapi.json") });
  log.info(`${routes.length} routes → ${path.join(outDir, "routes.json")}`);
  log.info(`OpenAPI → ${oa.file} (request schemas from zod: ${oa.zodResolved}${oa.zodFailedFiles.length ? `, ${oa.zodFailedFiles.length} validation file(s) not loadable: install backend node_modules for full schemas` : ""})`);
  return 0;
}

async function cmdRun() {
  const started = Date.now();
  const suite = opt.suite as Suite;
  const { config, configDir, outDir, routes, fromSource, discoveryError } = await setup(true, true);
  config.pluginSettings ??= {};
  const registry = await loadPlugins(PLUGINS, config.plugins ?? [], configDir, config.pluginSettings);

  const names = opt.only ? opt.only.split(",").map((s) => s.trim()) : [...(config.suites[suite] ?? [])];
  const testCases = await approvedCases(suite, names.includes("test-cases"));
  // Approved cases run without a change to the repository's suites
  if (testCases.length && !opt.only && !names.includes("test-cases")) names.push("test-cases");
  if (!names?.length) throw new Error(`Suite "${suite}" has no plugins in ${opt.config}`);
  const unknown = names.filter((n) => !registry.has(n));
  if (unknown.length) throw new Error(`Unknown plugin(s): ${unknown.join(", ")}. Run "qa plugins".`);
  const plugins = names.map((n) => registry.get(n)!);
  // Route discovery only matters to checks that read routes (live checks, OpenAPI users, route-auth, validation-coverage).
  if (discoveryError) {
    const readsRoutes = plugins.filter((p) => p.layer !== "static" || p.needs?.includes("openapi") || ["route-auth", "validation-coverage"].includes(p.name));
    if (readsRoutes.length) throw new Error(discoveryError);
    log.warn(`Route discovery failed (${discoveryError}); the selected checks do not read routes, so the run continues`);
  }

  // Route selection from the git diff
  let targetRoutes = routes;
  let files: string[] | null = null;
  let selectionReason = "all routes";
  if (opt["changed-from"]) {
    files = changedFiles(config.backend.dir, opt["changed-from"]);
    const sel = selectRoutes(routes, files, config);
    targetRoutes = sel.routes;
    selectionReason = `${files.length} changed file(s), ${sel.reason}`;
  }
  log.info(`${config.project} · suite ${suite} · ${routes.length} routes discovered, ${targetRoutes.length} selected (${selectionReason})`);

  /** The API's OpenAPI document: the project's own, or one built from the routes and their validation schemas */
  const writeOpenApi = async () => {
    const file = path.join(outDir, "openapi.json");
    if (config.discovery?.format === "openapi") fs.writeFileSync(file, JSON.stringify(importRoutes(configDir, config.discovery).document, null, 2));
    else await buildOpenApi(routes, { title: `${config.project} API`, serverUrl: config.target.baseUrl, outFile: file });
    return file;
  };
  const openapiPath = plugins.some((p) => p.needs?.includes("openapi")) ? await writeOpenApi() : undefined;

  const ctx: RunContext = { suite, config, configDir, outDir, routes, targetRoutes, changedFiles: files, openapiPath, log, selectedPlugins: names, updateVisual: !!opt["update-visual"], updateBaseline: !!opt.baseline, testCases };
  let envError: string | undefined;
  if (config.target.baseUrl) {
    ctx.http = new HttpClient(config.target.baseUrl, config.target.requestsPerMinute, config.target.timeoutMs);
    ctx.auth = new AuthProvider(config, ctx.http);
    const http = ctx.http;
    const ping = targetNeeded(plugins, ctx) ? await pingUntilAwake(() => http.send({ method: "GET", path: config.backend.healthPath }), log) : undefined;
    if (!ping) log.info("No selected check uses the target API; its health check is skipped");
    else if (ping.networkError || ping.status >= 500) {
      envError = `${config.target.baseUrl}${config.backend.healthPath} → ${ping.networkError ?? `HTTP ${ping.status}`}`;
      log.warn(`Target unhealthy, live plugins skipped: ${envError}`);
      delete ctx.http; delete ctx.auth;
      config.target.baseUrl = undefined;
    }
  }

  let results = await runPlugins(plugins, ctx);
  const knownFile = path.resolve(configDir, config.knownIssuesFile);
  const decisions = await platformDecisions();
  const fromPlatform = decisions ? knownFromDecisions(decisions) : [];
  const known = () => mergeKnown(loadKnownIssues(knownFile), fromPlatform);
  results = triage(results, known());
  if (opt.baseline) {
    const n = writeBaseline(knownFile, results, loadKnownIssues(knownFile), new Set(fromPlatform.map((k) => k.fingerprint)));
    log.info(`Baseline written: ${n} known issue(s) in ${knownFile}`);
    results = triage(results, known());
  }
  const g = gate(results, config.gate.failOn, (plugin) => checkGate(plugin, config.gate, decisions?.checks));
  if (g.advisory.length) log.info(`${g.advisory.length} finding(s) at ${config.gate.failOn} or above come from advisory checks (beta, or made advisory): reported, not counted by the gate`);
  // The code could not be tested (a test account couldn't log in…): an environment problem, not code findings
  if (!envError && g.setup.length) {
    envError = g.setup.map((f) => f.title).join("; ").slice(0, 1000);
    log.warn(`The environment could not be tested: ${envError}`);
  }
  const gh = githubContext();
  const summary: RunSummary = {
    project: config.project, suite, target: ctx.http ? config.target.baseUrl : envError ? "unreachable" : undefined,
    startedAt: new Date(started).toISOString(), durationMs: Date.now() - started,
    routesTotal: routes.length, routesSelected: targetRoutes.length, selectionReason,
    requests: ctx.http?.requestCount ?? 0, results,
    gate: { failOn: config.gate.failOn, passed: g.blocking.length === 0 && !g.errors.length && !envError, blocking: g.blocking.length, envError, ...(g.advisory.length ? { advisory: g.advisory.length } : {}) },
    git: gh ? gitInfo(gh) : { sha: process.env.GITHUB_SHA, ref: process.env.GITHUB_REF_NAME, pr: process.env.QA_PR_NUMBER },
  };
  writeReports(outDir, summary);
  log.info(`Findings: ${g.all.length} total, ${g.newFindings.length} new, ${g.blocking.length} blocking (gate: ${config.gate.failOn}+)`);
  log.info(`Reports: ${path.join(outDir, "report.html")} · summary.md · report.json`);
  let uploaded: UploadResult | null = null;
  if (opt.upload) {
    const p = platform();
    if (!p) {
      log.warn("--upload needs QA_PLATFORM_URL and QA_PLATFORM_API_KEY; run not uploaded");
    } else {
      try {
        const afterDeploy = !!opt["after-deploy"];
        let deploymentId: string | undefined;
        if (afterDeploy) {
          const d = await reportDeployment(p, { environmentId: p.environmentId, sha: summary.git?.sha, ref: summary.git?.ref, version: opt["deploy-version"] ?? process.env.QA_DEPLOY_VERSION, url: config.target.baseUrl });
          deploymentId = d.id;
          log.info(`Deployment reported to the platform: ${d.id}`);
        }
        const trigger = gh ? triggerFrom(gh.eventName, afterDeploy) : afterDeploy ? "deploy" : undefined;
        // Runs that read the source also refresh the profile the hosted runner works from
        let profile: ReturnType<typeof buildProfile> | undefined;
        if (fromSource && routes.length) {
          let doc: Record<string, any> | undefined;
          try { doc = JSON.parse(fs.readFileSync(openapiPath ?? await writeOpenApi(), "utf8")); }
          catch (e: any) { log.debug(`request fields not read: ${e?.message}`); }
          let rules: ReturnType<typeof routeRules> | undefined;
          try { if (config.codeRules) rules = routeRules(routes, config.backend.dir); }
          catch (e: any) { log.debug(`rules in the code not read: ${e?.message}`); }
          profile = buildProfile(config, routes, doc, rules);
        }
        uploaded = await uploadRun(summary, { ...p, trigger, deploymentId, profile });
        log.info(`Uploaded to platform: run ${uploaded.runId} · ${uploaded.newIssues} new, ${uploaded.fixedIssues} fixed, ${uploaded.reopenedIssues} reopened issue(s)${uploaded.runUrl ? ` · ${uploaded.runUrl}` : ""}`);
        try { log.info(`Evidence uploaded: ${await uploadArtifacts(summary, outDir, uploaded.runId, p)} file(s)`); }
        catch (e) { log.warn(`Run stored, but evidence upload was incomplete: ${(e as Error).message}. Preserve the local report artifact.`); }
      } catch (e: any) {
        // The quality gate stays authoritative: an upload problem is reported, not turned into a test failure
        log.warn(`Upload failed: ${e?.message ?? e}`);
      }
    }
  }
  const code = envError ? 3 : g.blocking.length || g.errors.length ? 1 : 0;
  if (opt.github) await github(summary, { backendDir: config.backend.dir, outDir, runUrl: uploaded?.runUrl ?? null, code });
  return code;
}

/** --github: everything GitHub shows about the run. Never changes the exit code. */
async function github(summary: RunSummary, o: { backendDir: string; outDir: string; runUrl: string | null; code: number }) {
  const g = githubContext();
  if (!g) {
    log.warn("--github: not running in GitHub Actions (GITHUB_ACTIONS/GITHUB_REPOSITORY not set); skipped");
    return;
  }
  const body = prCommentBody(fs.readFileSync(path.join(o.outDir, "summary.md"), "utf8"), { runUrl: o.runUrl, ciUrl: g.runUrl });
  appendFileEnv("GITHUB_STEP_SUMMARY", body);
  for (const line of annotations(summary, { backendDir: o.backendDir, workspace: g.workspace })) console.log(line);
  writeOutputs({ "exit-code": o.code, blocking: summary.gate.blocking, "gate-passed": String(o.code === 0), "run-url": o.runUrl, "report-dir": o.outDir });
  const token = process.env.QA_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) {
    log.warn("--github: no GITHUB_TOKEN; skipped the PR comment and commit status");
    return;
  }
  if (g.prNumber && process.env.QA_GITHUB_COMMENT !== "false") {
    try {
      log.info(`PR #${g.prNumber} comment ${await upsertPrComment(g, token, body)}`);
    } catch (e: any) { log.warn(`PR comment failed: ${e?.message ?? e}`); }
  }
  if (process.env.QA_GITHUB_STATUS !== "false") {
    try {
      await setCommitStatus(g, token, { ...statusFor(summary), targetUrl: o.runUrl ?? g.runUrl });
      log.info(`Commit status "QA gate" set on ${g.sha?.slice(0, 8)}`);
    } catch (e: any) { log.warn(`Commit status failed: ${e?.message ?? e}`); }
  }
}

/** Wait until the target is healthy. With --fresh, also wait until the process started after this command did (a new deploy). */
async function cmdWaitFor() {
  const base = (opt.url ?? process.env.QA_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("--url (or QA_BASE_URL) is required");
  if (!/^\d{1,6}$/.test(String(opt.timeout)) || Number(opt.timeout) < 1) throw new Error("--timeout must be a whole number of seconds (1 or more)");
  const deadline = Date.now() + Number(opt.timeout) * 1000;
  const startedAt = Date.now();
  log.info(`Waiting for ${base}${opt.path}${opt.fresh ? " (fresh deploy)" : ""}, up to ${opt.timeout}s`);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(base + opt.path, { signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const body: any = await res.json().catch(() => ({}));
        const uptime = Number(body.uptime);
        const sinceStart = (Date.now() - startedAt) / 1000;
        if (!opt.fresh || (Number.isFinite(uptime) && uptime <= sinceStart + 30)) {
          log.info(`Ready (uptime ${Number.isFinite(uptime) ? uptime.toFixed(0) + "s" : "n/a"})`);
          return 0;
        }
        log.debug(`healthy but old process (uptime ${uptime.toFixed(0)}s), waiting for the new deploy`);
      }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 10000));
  }
  log.warn("Timed out waiting for the target");
  return 3;
}

/** Wait until the deploy checks a host posts on the pushed commit (Cloudflare, Vercel, Netlify…) have finished. */
async function cmdWaitChecks() {
  if (!opt.checks) throw new Error("--checks is required: the deploy check names or patterns to wait for");
  if (!/^\d{1,6}$/.test(String(opt.timeout)) || Number(opt.timeout) < 1) throw new Error("--timeout must be a whole number of seconds (1 or more)");
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA;
  const token = process.env.QA_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  if (!repo || !sha || !token) throw new Error("wait-checks runs in GitHub Actions: it needs GITHUB_REPOSITORY, GITHUB_SHA and a token (QA_GITHUB_TOKEN or GITHUB_TOKEN)");
  log.info(`Waiting for deploy checks matching "${opt.checks}" on ${sha.slice(0, 7)}, up to ${opt.timeout}s`);
  const started = Date.now();
  // One job per environment: the platform says which deploy checks are another environment's
  const p = platform();
  let environment: EnvironmentWords | undefined;
  if (p?.environmentId) {
    try { environment = await fetchDeployWords(p, p.environmentId); }
    catch (e) { log.warn(`Couldn't read the environment from the platform (${(e as Error).message}): waiting for every matching deploy check`); }
  }
  const result = await waitForChecks({
    checks: opt.checks, repo, sha, token, apiUrl: process.env.GITHUB_API_URL, runId: process.env.GITHUB_RUN_ID,
    timeoutMs: Number(opt.timeout) * 1000, log: (line) => log.info(line), environment,
  });
  if (result.ok) { log.info(result.message); return 0; }
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=VeriQ: deploy not ready::${result.message}`);
  else log.warn(result.message);
  if (p) {
    const buildLog = result.failed?.details_url && /^https:\/\//.test(result.failed.details_url) ? ` Build log: ${result.failed.details_url.slice(0, 300)}` : "";
    await reportProblem(p, `${result.failed ? "Your deploy failed, so nothing new was tested. " : ""}${result.message}${buildLog}`, started, true);
  }
  return 3;
}

/** A step before the test found a setup problem (the app didn't start in GitHub): report it as "Couldn't test". */
async function cmdReportProblem() {
  const file = opt["message-file"];
  if (!file) throw new Error("--message-file is required");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  const p = platform();
  if (!p) { log.warn("report-problem needs QA_PLATFORM_URL and QA_PLATFORM_API_KEY; nothing reported"); return 0; }
  await reportProblem(p, text || "The app couldn't be started in GitHub; see the job's log.", Date.now());
  return 0;
}

/**
 * The code couldn't be tested (the deploy failed, the app didn't start): tell the platform, so
 * the run shows there as "Couldn't test" with the reason (and alerts go out), not only in the
 * GitHub job's log. Opens no issues and fixes none. An upload problem is logged; the job still
 * fails on its own.
 */
async function reportProblem(p: NonNullable<ReturnType<typeof platform>>, reason: string, started: number, afterDeploy = false) {
  const envError = reason.replace(/\s+/g, " ").trim().slice(0, 1000);
  const gh = githubContext();
  const summary: RunSummary = {
    project: process.env.GITHUB_REPOSITORY ?? "project", suite: opt.suite as Suite, target: "unreachable",
    startedAt: new Date(started).toISOString(), durationMs: Date.now() - started,
    routesTotal: 0, routesSelected: 0, selectionReason: afterDeploy ? "waiting for the deploy" : "starting the app", requests: 0, results: [],
    gate: { failOn: "high", passed: false, blocking: 0, envError },
    git: gh ? gitInfo(gh) : { sha: process.env.GITHUB_SHA, ref: process.env.GITHUB_REF_NAME },
  };
  try {
    const up = await uploadRun(summary, { ...p, trigger: gh ? triggerFrom(gh.eventName, afterDeploy) : afterDeploy ? "deploy" : undefined });
    log.info(`Reported to the platform as "Couldn't test": run ${up.runId}${up.runUrl ? ` · ${up.runUrl}` : ""}`);
  } catch (e) {
    log.warn(`Couldn't report the problem to the platform: ${(e as Error).message}`);
  }
}

/** In GitHub Actions: did this push change the app, or only VeriQ's own files (then nothing new to deploy)? */
async function cmdPushChanges() {
  const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA;
  const token = process.env.QA_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  if (!repo || !sha || !token) throw new Error("push-changes runs in GitHub Actions: it needs GITHUB_REPOSITORY, GITHUB_SHA and a token (QA_GITHUB_TOKEN or GITHUB_TOKEN)");
  const result = await pushChanges({
    repo, sha, token, before: opt.before ?? "", apiUrl: process.env.GITHUB_API_URL,
    ownFiles: veriqFiles({ workflowRef: process.env.GITHUB_WORKFLOW_REF, repo, config: opt["config-file"] }),
  });
  log.info(result.appChanged
    ? `This push changed the app (${result.reason}): waiting for its deploy`
    : `This push changed ${result.reason.replace(/ changed \(/, " (")}: testing what is deployed now, without waiting for a new deploy`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `app-changed=${result.appChanged}\n`);
  return 0;
}

/**
 * The runner's public addresses as Cloudflare sees them, IPv4 and IPv6 (whichever exist): a
 * browser may reach the site over either. QA_IP_TRACE_URLS overrides the trace URLs (tests).
 */
async function runnerIps(): Promise<string[]> {
  const urls = (process.env.QA_IP_TRACE_URLS ?? "https://1.1.1.1/cdn-cgi/trace,https://[2606:4700:4700::1111]/cdn-cgi/trace").split(",").map((u) => u.trim()).filter(Boolean);
  const found = await Promise.all(urls.map(async (u) => {
    try {
      const text = await (await fetch(u, { signal: AbortSignal.timeout(5000) })).text();
      return /^ip=(.+)$/m.exec(text)?.[1]?.trim() ?? null;
    } catch { return null; }
  }));
  return [...new Set(found.filter((x): x is string => !!x && /^[0-9a-fA-F:.]{3,45}$/.test(x)))];
}

/**
 * The Cloudflare token for this run: QA_CLOUDFLARE_TOKEN (the action's cloudflare-token input),
 * otherwise the one set for the project in VeriQ. Masked in GitHub's log.
 */
async function cloudflareToken(): Promise<string | null> {
  let token = process.env.QA_CLOUDFLARE_TOKEN || null;
  const p = platform();
  if (!token && p) {
    try { token = await fetchCloudflareToken(p); }
    catch (e) { throw new CloudflareError(`VeriQ didn't give this run the project's Cloudflare token (${(e as Error).message}); the CI key needs the credentials:read scope`); }
  }
  if (token && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${token}`);
  return token;
}

/**
 * `qa cloudflare-allow --state <file>`: let this runner through Cloudflare's bot protection for
 * the run. Nothing to do without a token. Never fails the job: without it the dashboards may be
 * challenged, and the crawl then says so.
 */
async function cmdCloudflareAllow() {
  if (!opt.state) throw new Error("cloudflare-allow needs --state <file>");
  try {
    const token = await cloudflareToken();
    if (!token) { log.info("Cloudflare: no token set for this project, nothing to do"); return 0; }
    const ips = await runnerIps();
    if (!ips.length) throw new CloudflareError("couldn't find this runner's public IP");
    const r = await allowIps({ token, apiUrl: process.env.QA_CLOUDFLARE_API_URL }, ips, opt.label ?? "");
    fs.writeFileSync(opt.state, JSON.stringify({ rules: r.rules }), { mode: 0o600 });
    log.info(`Cloudflare: this runner (${ips.join(", ")}) is allowed on ${r.zones.map((z) => z.name).join(", ")} for this run${r.removedStale ? `; removed ${r.removedStale} rule(s) an earlier run left` : ""}`);
    // IP Access rules apply within seconds
    await new Promise((res) => setTimeout(res, Number(process.env.QA_CLOUDFLARE_SETTLE_MS ?? 5000)));
  } catch (e) {
    const why = e instanceof CloudflareError ? e.message : `unexpected error (${(e as Error).message})`;
    log.warn(`Cloudflare: couldn't let this runner through (${why}). The dashboards may be challenged by bot protection; the run continues.`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=VeriQ: Cloudflare not set up for this run::${why}`);
  }
  return 0;
}

/** `qa cloudflare-revoke --state <file>`: remove what cloudflare-allow added. Never fails the job. */
async function cmdCloudflareRevoke() {
  if (!opt.state) throw new Error("cloudflare-revoke needs --state <file>");
  if (!fs.existsSync(opt.state)) { log.info("Cloudflare: nothing to remove"); return 0; }
  const { rules } = JSON.parse(fs.readFileSync(opt.state, "utf8")) as { rules: AllowedRule[] };
  const token = await cloudflareToken().catch(() => null);
  if (!token) { log.warn("Cloudflare: couldn't get the token to remove this runner's access; the next run removes it once it's an hour old"); return 0; }
  const left = await removeRules({ token, apiUrl: process.env.QA_CLOUDFLARE_API_URL }, rules);
  fs.rmSync(opt.state, { force: true });
  if (left.length) log.warn(`Cloudflare: couldn't remove ${left.length} rule(s) now; the next run removes them once they're an hour old`);
  else log.info(`Cloudflare: this runner's access was removed (${rules.filter((r) => r.created).length} rule(s))`);
  return 0;
}

function cmdPlugins() {
  for (const p of PLUGINS) console.log(`${p.name.padEnd(18)} ${p.layer.padEnd(7)} ${p.description}${p.needs?.length ? `  [needs: ${p.needs.join(", ")}]` : ""}`);
  return 0;
}

async function cmdInit() {
  return doInit({ runAfter: false });
}

/** `qa setup`: the wizard — init (interactive) then the first pr run, in one command. */
async function cmdSetup() {
  return doInit({ runAfter: true });
}

async function doInit(o: { runAfter: boolean }) {
  const workDir = process.cwd();
  if (opt["backend-dir"] && opt.openapi) throw new Error("init takes --backend-dir or --openapi, not both");
  // Without either: use this folder when it holds an Express backend, otherwise an OpenAPI starter.
  let backendDir = opt["backend-dir"];
  if (!backendDir && !opt.openapi) { try { detectBackend(workDir); backendDir = "."; } catch { /* no Express backend here */ } }
  const project = opt.project ?? path.basename(path.resolve(backendDir ?? workDir));
  const setup = await analyseProject({ project, backendDir, openapi: opt.openapi, workDir });

  // Interactive only at a terminal and not with --yes; keeps CI and tests non-interactive.
  const interactive = !!process.stdin.isTTY && !opt.yes;
  if (setup.backend) {
    log.info(`Backend: ${setup.backend.dir} (routes ${setup.backend.routesIndex}, prefix "${setup.backend.apiPrefix}")`);
    log.info(`Found ${setup.routes.length} routes, roles ${setup.roles.join(", ") || "none"}, login ${setup.login?.path ?? "not found"}, ${setup.publicRoutes.length} without auth, ${setup.mongooseModels} Mongoose models`);
  } else log.info(`No backend source: the starter reads routes from ${setup.openapi}`);
  for (const w of setup.warnings) log.warn(w);

  let ci = !!opt.ci;
  let action = opt.action ?? "YOUR-ORG/qa-agent@v1";
  let baseUrl = opt["base-url"] ?? "";
  if (interactive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ask = async (q: string, def = "") => { const a = (await rl.question(def ? `${q} [${def}] ` : `${q} `)).trim(); return a || def; };
      const yn = async (q: string, defYes: boolean) => /^y/i.test(await ask(`${q} (${defYes ? "Y/n" : "y/N"})`, defYes ? "y" : "n"));
      baseUrl = await ask("Staging base URL (QA_BASE_URL), blank for now:", baseUrl);
      if (!opt.ci) ci = await yn("Add a GitHub Actions workflow for pull requests?", true);
      if (ci && !opt.action) action = await ask("Your VeriQ GitHub Action (owner/repo@ref):", "YOUR-ORG/qa-agent@v1");
    } finally { rl.close(); }
  }

  const result = writeProjectFiles(setup, { configFile: opt.config!, workDir, ci, action });
  for (const f of result.written) log.info(`Created ${path.relative(workDir, f) || f}`);
  for (const f of result.skipped) log.warn(`Kept existing ${path.relative(workDir, f)} (not overwritten)`);
  if (result.gitignore) log.info(`Added to .gitignore: ${result.gitignore.join(", ")}`);

  // In the wizard, pre-fill a gitignored .env.qa so only the passwords are left to add.
  let envReady = false;
  if (interactive) {
    const envPath = path.join(workDir, ".env.qa");
    if (fs.existsSync(envPath)) log.warn("Kept existing .env.qa (not overwritten)");
    else { fs.writeFileSync(envPath, envQaStarter(setup, baseUrl), { flag: "wx" }); log.info("Created .env.qa (fill in the account passwords; it is gitignored)"); envReady = true; }
  }

  if (ci && !opt.action && action.startsWith("YOUR-ORG/")) log.warn("Replace YOUR-ORG/qa-agent@v1 in .github/workflows/veriq.yml with your VeriQ repository and tag");
  log.info("Review the lines marked CHECK in " + (opt.config || "qa.config.ts") + ".");

  // Offer / run the first pr run (source checks, no server needed).
  let run = o.runAfter;
  if (interactive && !run) run = /^y/i.test((await ask1("Run the source checks now (qa run --suite pr)? (Y/n)", "y")));
  if (run) { opt.suite = "pr"; log.info("Running the pr suite…"); return cmdRun(); }

  if (!envReady) log.info("Next: copy .env.qa.example to .env.qa, fill it in, then run: qa run --suite pr");
  else log.info("Next: add the account passwords to .env.qa, then run: qa run --suite pr");
  return 0;
}

/** One-off TTY question outside the main prompt block. */
async function ask1(q: string, def: string): Promise<string> {
  if (!process.stdin.isTTY) return def;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { const a = (await rl.question(`${q} [${def}] `)).trim(); return a || def; } finally { rl.close(); }
}

const USAGE = `qa: plugin-first QA agent.

  qa run --suite pr|staging|full|local [options]   run a suite and write reports
  qa discover                                          write routes.json + openapi.json
  qa wait-for --url <base> [--fresh]                   wait until a deploy is live
  qa wait-checks --checks "Workers Builds: *staging*"  in GitHub Actions: wait until the host's deploy checks
                                                       on this commit have passed (comma-separated, * wildcards)
  qa report-problem --message-file <file>              send a "Couldn't test" run with that reason to the platform
                                                       (the action uses it when your app didn't start in GitHub)
  qa run --only web-crawl,web-visual --update-visual   approve current dashboard screenshots
  qa run --suite staging --upload                      also send the run to the QA platform
                                                       (QA_PLATFORM_URL, QA_PLATFORM_API_KEY, optional QA_PLATFORM_ENV)
    --platform-accounts                                take test-account logins from the platform's vault
                                                       (needs an API key with "read test-account passwords")
    --after-deploy [--deploy-version v1.2.3]           report a deployment first and link the run to it
    --routes-file routes.json                          test a deployment without the source: routes from a
                                                       project profile instead of discovery (hosted runner)
    --github                                           in GitHub Actions: job summary, annotations, sticky PR
                                                       comment, "QA gate" commit status, step outputs
                                                       (GITHUB_TOKEN; QA_GITHUB_COMMENT/QA_GITHUB_STATUS=false to skip)
  qa plugins                                           list available plugins
  qa setup                                             the wizard: asks a couple of questions, writes the config,
                                                       pre-fills .env.qa, and runs the first pr checks
  qa init [--backend-dir <dir> | --openapi <file>] [--project <name>] [--ci] [--action <owner/repo@ref>] [--yes]
                                                       set VeriQ up on a project: finds the Express routes, login
                                                       route and roles, writes qa.config.ts, .env.qa.example and
                                                       (with --ci) a pull-request workflow; never overwrites.
                                                       At a terminal it asks a few questions; --yes (or no TTY)
                                                       takes the defaults silently
  qa flow-import --app <name> --name <flow> --url <base> --out <file.mjs>
                                                       convert Playwright Test source from stdin; never overwrite
  qa uptime-export --file <history.jsonl> [--from ISO] [--to ISO] [--target "GET /health"]
                   [--outcome up|slow|down|check-error] [--limit 1-1000] [--cursor <next>]
                                                       page through stored uptime observations as JSON
  qa record --app <name> --name <flow> --url <base> --out <file.mjs> [--channel chrome]
                                                       open Inspector and a local review/paste handoff

Exit codes: 0 gate passed · 1 gate failed · 2 usage/config error · 3 target unreachable`;

function help() {
  console.log(USAGE);
  return 0;
}

async function cmdFlowImport() {
  if (!opt.app || !opt.name || !opt.url || !opt.out || !opt.out.endsWith(".mjs")) throw new Error("flow-import requires --app, --name, --url and --out <file.mjs>");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > 256_000) throw new Error("Recording exceeds 256 KB");
    chunks.push(bytes);
  }
  const converted = convertRecording(Buffer.concat(chunks).toString("utf8"), { app: opt.app, name: opt.name, baseUrl: opt.url });
  fs.writeFileSync(path.resolve(opt.out), converted.source, { flag: "wx", mode: 0o600 });
  log.info(`Flow created. Review before execution. Required inputs: ${converted.variables.join(", ") || "none"}`);
  return 0;
}

async function cmdRecord() {
  if (!opt.app || !opt.name || !opt.url || !opt.out?.endsWith(".mjs")) throw new Error("record requires --app, --name, --url and --out <file.mjs>");
  const url = new URL(opt.url);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Use an HTTP(S) URL without credentials, query or fragment");
  if (opt.channel && !["chrome", "msedge", "chromium"].includes(opt.channel)) throw new Error("Unsupported browser channel");
  const output = path.resolve(opt.out);
  if (fs.existsSync(output)) throw new Error("Output already exists; choose a new flow filename");
  const session = await startRecorderSession({ app: opt.app, name: opt.name, baseUrl: opt.url, output });
  const require = createRequire(import.meta.url);
  const cli = path.join(path.dirname(require.resolve("playwright/package.json")), "cli.js");
  const args = [cli, "codegen", "--target", "playwright-test", ...(opt.channel ? ["--channel", opt.channel] : []), opt.url];
  const child = spawn(process.execPath, args, { shell: false, windowsHide: true, stdio: "ignore" });
  let launchFailed = false;
  child.once("error", () => { launchFailed = true; session.cancel(); });
  child.once("exit", code => { if (code !== 0 && code !== null) { launchFailed = true; session.cancel(); } });
  const cancel = () => session.cancel();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  log.info(`Record in Playwright Inspector, then copy its Playwright Test code. Open ${session.url} to paste, validate and save. Ctrl+C cancels. Session expires in 15 minutes.`);
  try {
    const result = await session.done;
    if (launchFailed) throw new Error("Recorder browser could not start. Install Playwright Chromium or select --channel chrome/msedge.");
    log.info(result.saved ? `Flow saved; required inputs: ${result.variables.join(", ") || "none"}` : "Recording cancelled; no flow saved.");
    return result.saved ? 0 : 130;
  } finally {
    process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel);
    session.cancel();
    if (child.exitCode === null && child.pid) {
      if (process.platform === "win32") {
        try { execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 }); } catch { child.kill(); }
      } else child.kill("SIGTERM");
    }
  }
}

function cmdUptimeExport() {
  if (!opt.file) throw new Error("uptime-export requires --file <history.jsonl>");
  const file = resolveStorePath(process.cwd(), opt.file);
  // A mistyped path must not look like an empty history.
  if (!fs.existsSync(file)) throw new Error(`Uptime history ${opt.file} not found (paths are relative to the current folder)`);
  if (opt.limit !== undefined && !/^\d{1,4}$/.test(opt.limit)) throw new Error("--limit must be an integer from 1 to 1000");
  const page = exportUptimeHistory(file, { from: opt.from, to: opt.to, target: opt.target, outcome: opt.outcome as never, cursor: opt.cursor, limit: opt.limit === undefined ? 100 : Number(opt.limit) });
  process.stdout.write(JSON.stringify(page, null, 2) + "\n");
  return 0;
}

const commands: Record<string, () => Promise<number> | number> = { run: cmdRun, discover: cmdDiscover, "wait-for": cmdWaitFor, "wait-checks": cmdWaitChecks, "report-problem": cmdReportProblem, "push-changes": cmdPushChanges, "cloudflare-allow": cmdCloudflareAllow, "cloudflare-revoke": cmdCloudflareRevoke, plugins: cmdPlugins, init: cmdInit, setup: cmdSetup, record: cmdRecord, "flow-import": cmdFlowImport, "uptime-export": cmdUptimeExport, help };
const fn = opt.help ? help : commands[cmd];
if (!fn) {
  console.error(`Unknown command "${cmd}". Try: qa help`);
  process.exit(2);
}
// .then(fn) also turns errors thrown by synchronous commands into the "qa: message" exit 2 path.
Promise.resolve()
  .then(fn)
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`qa: ${e?.message ?? e}`);
    process.exit(2);
  });
