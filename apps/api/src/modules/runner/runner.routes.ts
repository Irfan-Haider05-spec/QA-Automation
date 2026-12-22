/**
 * Endpoints for runners (CLI, GitHub Action, hosted runner), authenticated with
 * a project API key instead of a user login.
 *
 *   POST /runner/runs                                upload a finished run
 *   POST /runner/deployments                         "this version is now live" (before a post-deploy run)
 *   GET  /runner/environments/:id/credentials        test-account passwords, for keys with credentials:read
 *   GET  /runner/test-cases                          the project's approved test cases, to run with the suite
 *   GET  /runner/decisions                           issues the team accepted or ignored, checks made blocking or advisory
 */
import { Router, type Request } from "express";
import { DeploymentUploadSchema, RunUploadSchema } from "@qa/shared";
import { authApiKey } from "../../middleware/auth.js";
import { ApiError, handle, notFound, validate } from "../../lib/http.js";
import { audit, deps, scoped } from "../../lib/context.js";
import type { Query } from "../../db/index.js";
import { ingestRun } from "./ingest.js";
import { loadDecisions } from "../../lib/review.js";
import { loadApprovedCases } from "../../lib/test-cases.js";
import { actionBundle } from "../../lib/action-bundle.js";
import { queueRunNotifications } from "../../lib/notify/events.js";

export const RunnerRouter = Router();

async function assertEnvironment(q: Query, projectId: string, environmentId: string | undefined) {
  if (!environmentId) return;
  const [e] = await q("select id from environments where id = $1 and project_id = $2", [environmentId, projectId]);
  if (!e) throw notFound("Environment");
}

const touchKey = (q: Query, req: Request) => q("update api_keys set last_used_at = now() where id = $1", [req.runner!.apiKeyId]);

/**
 * The VeriQ GitHub Action, for workflows to download and run as `uses: ./.veriq`. Needs the
 * project's API key, so only customers of this server get it and no repository is named.
 */
RunnerRouter.get(
  "/action.tgz",
  authApiKey("runs:write"),
  validate({}),
  handle(async (req, res) => {
    const bundle = actionBundle(deps(req).config);
    if (!bundle) throw new ApiError(503, "action_unavailable", "This VeriQ server has no action bundle yet. The operator builds it with `npm run build:action` (the Docker image includes it).");
    res.set({ etag: bundle.etag, "cache-control": "private, no-cache", "x-veriq-action-sha256": bundle.sha256 });
    if (req.get("if-none-match") === bundle.etag) return void res.status(304).end();
    res.type("application/gzip").send(bundle.data);
  }),
);

RunnerRouter.post(
  "/runs",
  authApiKey("runs:write"),
  validate({ body: RunUploadSchema }),
  handle(async (req, res) => {
    const runner = req.runner!;
    const out = await scoped(req, async (q) => {
      await assertEnvironment(q, runner.projectId, req.body.environmentId);
      if (req.body.deploymentId) {
        const [d] = await q("select id from deployments where id = $1 and project_id = $2", [req.body.deploymentId, runner.projectId]);
        if (!d) throw notFound("Deployment");
      }
      const result = await ingestRun(q, runner.projectId, runner.apiKeyId, { ...req.body, source: req.body.source === "hosted" ? "ci" : req.body.source }, deps(req).config);
      if (req.body.profile) {
        // Latest route list + non-secret config, for hosted runs
        await q(
          `insert into project_profiles (project_id, org_id, profile, routes_count, git, api_key_id, uploaded_at) values ($1, app_org(), $2, $3, $4, $5, now())
           on conflict (project_id) do update set profile = excluded.profile, routes_count = excluded.routes_count, git = excluded.git, api_key_id = excluded.api_key_id, uploaded_at = now()`,
          [runner.projectId, JSON.stringify(req.body.profile), req.body.profile.routes.length, req.body.git ? JSON.stringify(req.body.git) : null, runner.apiKeyId],
        );
      }
      await queueRunNotifications(q, {
        projectId: runner.projectId, environmentId: req.body.environmentId ?? null, result, suite: req.body.suite, source: req.body.source,
        trigger: req.body.trigger ?? (req.body.deploymentId ? "deploy" : null), blocking: req.body.gate.blocking, envError: req.body.gate.envError ?? null,
        git: req.body.git, appUrl: deps(req).config.APP_URL,
      });
      await touchKey(q, req);
      await audit(q, req, "run.uploaded", "run", result.runId, { suite: req.body.suite, status: result.status, newIssues: result.newIssues, fixedIssues: result.fixedIssues });
      return result;
    });
    const appUrl = deps(req).config.APP_URL;
    const { newIssueIds: _n, reopenedIssueIds: _r, ...summary } = out;
    res.status(201).json({
      ...summary,
      projectId: runner.projectId,
      orgId: runner.orgId,
      runUrl: appUrl ? `${appUrl}/o/${runner.orgId}/projects/${runner.projectId}/runs/${out.runId}` : null,
    });
  }),
);

/** Applied by the run before its gate, so an issue ignored on the dashboard doesn't fail the next pull request */
RunnerRouter.get(
  "/decisions",
  authApiKey("runs:write"),
  validate({}),
  handle(async (req, res) => {
    const decisions = await scoped(req, async (q) => {
      const d = await loadDecisions(q, req.runner!.projectId);
      await touchKey(q, req);
      return d;
    });
    res.set("cache-control", "no-store").json(decisions);
  }),
);

RunnerRouter.get(
  "/test-cases",
  authApiKey("runs:write"),
  validate({}),
  handle(async (req, res) => {
    const cases = await scoped(req, async (q) => {
      const list = await loadApprovedCases(q, req.runner!.projectId);
      await touchKey(q, req);
      return list;
    });
    res.set("cache-control", "no-store").json({ cases });
  }),
);

RunnerRouter.post(
  "/deployments",
  authApiKey("runs:write"),
  validate({ body: DeploymentUploadSchema }),
  handle(async (req, res) => {
    const runner = req.runner!;
    const b = req.body;
    const deployment = await scoped(req, async (q) => {
      await assertEnvironment(q, runner.projectId, b.environmentId);
      const [d] = await q(
        `insert into deployments (org_id, project_id, environment_id, api_key_id, sha, ref, version, url, description, source)
         values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning id, environment_id as "environmentId", sha, ref, version, url, description, source, created_at as "createdAt"`,
        [runner.projectId, b.environmentId ?? null, runner.apiKeyId, b.sha ?? null, b.ref ?? null, b.version ?? null, b.url ?? null, b.description ?? null, b.source],
      );
      await touchKey(q, req);
      await audit(q, req, "deployment.reported", "deployment", d.id, { sha: b.sha, version: b.version, environmentId: b.environmentId });
      return d;
    });
    res.status(201).json({ deployment });
  }),
);

type EnvRow = { name: string; api_base_url: string | null; web_apps: Array<{ name: string; baseUrl: string }> | null };

/** The words an environment is known by: its name, its dashboards' names and host names */
function envWords(e: EnvRow): Set<string> {
  const text = [e.name, ...(e.web_apps ?? []).flatMap((w) => [w.name, host(w.baseUrl)]), host(e.api_base_url)].join(" ");
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}
const host = (url: string | null | undefined) => { try { return url ? new URL(url).hostname : ""; } catch { return ""; } };

/**
 * For a job that waits on deploy checks: words only this environment has (own) and words only
 * the project's other environments have (others), so a check such as "Workers Builds:
 * shop-staging-business" is recognised as the business environment's and the admin job doesn't
 * wait for it.
 */
export function deployWords(e: EnvRow, siblings: EnvRow[]): { own: string[]; others: string[] } {
  const mine = envWords(e);
  const theirs = new Set(siblings.flatMap((x) => [...envWords(x)]));
  return { own: [...mine].filter((w) => !theirs.has(w)).sort(), others: [...theirs].filter((w) => !mine.has(w)).sort() };
}

/**
 * The environment's dashboards for a CI run: the platform is where they are edited, so a run
 * uses the current URLs and login pages without a change to qa.config.ts. A dashboard without
 * its own account logs in with the environment's first test account.
 */
RunnerRouter.get(
  "/environments/:environmentId",
  authApiKey("runs:write"),
  validate({}),
  handle(async (req, res) => {
    const runner = req.runner!;
    const environment = await scoped(req, async (q) => {
      const [e] = await q<{ id: string; name: string; api_base_url: string | null; web_apps: Array<{ name: string; baseUrl: string; loginPath?: string; account?: string }> | null }>(
        "select id, name, api_base_url, web_apps from environments where id = $1 and project_id = $2", [req.params.environmentId, runner.projectId]);
      if (!e) throw notFound("Environment");
      const [first] = await q<{ name: string }>("select name from credentials where environment_id = $1 order by created_at, name limit 1", [e.id]);
      const siblings = await q<EnvRow>("select name, api_base_url, web_apps from environments where project_id = $1 and id <> $2", [runner.projectId, e.id]);
      await touchKey(q, req);
      return {
        id: e.id, name: e.name, apiBaseUrl: e.api_base_url,
        webApps: (e.web_apps ?? []).map((w) => ({ name: w.name, baseUrl: w.baseUrl, loginPath: w.loginPath || "/login", account: w.account || first?.name || null })),
        deployWords: deployWords(e, siblings),
      };
    });
    res.set("cache-control", "no-store").json({ environment });
  }),
);

/**
 * The project's Cloudflare token for a CI run, which allows its own runner's IP for the run and
 * removes it afterwards. Null when none is set. Read with the key that reads test accounts.
 */
RunnerRouter.get(
  "/cloudflare",
  authApiKey("credentials:read"),
  validate({}),
  handle(async (req, res) => {
    const runner = req.runner!;
    const { vault } = deps(req);
    const token = await scoped(req, async (q) => {
      const [p] = await q<{ cloudflare_token_blob: string | null }>("select cloudflare_token_blob from projects where id = $1", [runner.projectId]);
      await touchKey(q, req);
      if (!p?.cloudflare_token_blob) return null;
      await audit(q, req, "cloudflare.token_fetched", "project", runner.projectId, { apiKeyId: runner.apiKeyId });
      return vault.decrypt(p.cloudflare_token_blob, `${runner.orgId}:cloudflare:${runner.projectId}`);
    });
    res.set("cache-control", "no-store").json({ token });
  }),
);

RunnerRouter.get(
  "/environments/:environmentId/credentials",
  authApiKey("credentials:read"),
  validate({}),
  handle(async (req, res) => {
    const runner = req.runner!;
    const { vault } = deps(req);
    const credentials = await scoped(req, async (q) => {
      await assertEnvironment(q, runner.projectId, req.params.environmentId);
      const rows = await q<{ id: string; name: string; role: string; identifier: string; device: string | null; secret_blob: string }>(
        "select id, name, role, identifier, device, secret_blob from credentials where environment_id = $1 order by name",
        [req.params.environmentId],
      );
      if (rows.length) await q("update credentials set last_used_at = now() where environment_id = $1", [req.params.environmentId]);
      await touchKey(q, req);
      // Which accounts were handed out, never the secrets
      await audit(q, req, "credentials.fetched", "environment", req.params.environmentId, { accounts: rows.map((r) => r.name) });
      return rows.map((r) => ({ name: r.name, role: r.role, identifier: r.identifier, device: r.device, secret: vault.decrypt(r.secret_blob, `${runner.orgId}:${r.id}`) }));
    });
    res.set("cache-control", "no-store").json({ credentials });
  }),
);
