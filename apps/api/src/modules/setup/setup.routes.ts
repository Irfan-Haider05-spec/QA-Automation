/**
 * Check setup of an environment (Environments tab):
 *
 *   GET  …/environments/:environmentId/setup-check   the last check, with the login check's progress
 *   POST …/environments/:environmentId/setup-check   check now: the server's checks (up to ~90 s for a
 *                                                     server that is starting up) and a new login check
 *
 * The login check is a hosted job of the setup-check suite: the runner logs in to each dashboard once
 * and the result is kept on the job, not as a run.
 */
import { Router } from "express";
import { isLoopbackUrl, PERMISSIONS, SETUP_CHECK_SUITE } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { ApiError, handle, validate } from "../../lib/http.js";
import { audit, deps, loadEnvironment, scoped } from "../../lib/context.js";
import type { Query } from "../../db/index.js";
import { probe } from "../../lib/uptime.js";
import { loginRows, runnerRow, serverChecks, setupFacts, type EnvRow, type LoginJob, type SetupFacts, type SetupRow } from "../../lib/setup-check.js";

export const SetupRouter = Router({ mergeParams: true });

/** One check at a time per environment: a second press within this time gets the last result */
const MIN_INTERVAL_MS = 10_000;

/** Why no login check can run now, or null when one can */
function loginBlocker(env: EnvRow, facts: SetupFacts, runnerEnabled: boolean): string | null {
  if (!env.verified_at) return "Checked once the domain is verified.";
  if (!runnerEnabled) return "The login check needs VeriQ's hosted runner, which this server doesn't have.";
  if (!facts.creds.length) return "Checked once the environment has a test account.";
  return null;
}

async function view(q: Query, env: EnvRow & { setup_check: SetupRow[] | null; setup_checked_at: Date | null }, facts: SetupFacts, o: { allowLocal: boolean; runnerEnabled: boolean }) {
  const [job] = await q<LoginJob>(
    "select id, status, created_at, claimed_at, finished_at, error, check_result from run_jobs where environment_id = $1 and suite = $2 order by created_at desc limit 1",
    [env.id, SETUP_CHECK_SUITE]);
  const rows = env.setup_check ?? [];
  const inGitHub = !o.allowLocal && [env.api_base_url, ...(env.web_apps ?? []).map((a) => a.baseUrl)].some((u) => isLoopbackUrl(u));
  const live = rows.length && !inGitHub && rows.some((r) => r.id === "domain");
  const login = live ? loginRows(env.web_apps ?? [], job ?? null, loginBlocker(env, facts, o.runnerEnabled)) : [];
  // Grouped as a person fixes them: the domain and the API, then each dashboard (its page, its
  // account, its login), then VeriQ's side (the runner, as it is now, and screenshot storage)
  const extra = live ? [...login, runnerRow(o.runnerEnabled, facts.runnerLastAt)] : [];
  const apps = (env.web_apps ?? []).map((a) => a.name);
  const rank = (id: string) => {
    const [kind, app] = id.split(/:(.*)/s);
    const i = app === undefined ? -1 : apps.indexOf(app);
    if (i >= 0) return 10 + i * 3 + ["page", "account", "login"].indexOf(kind);
    return ({ addresses: 0, github: 0, domain: 1, api: 2, routes: 3, accounts: 4, runner: 1000, storage: 1001 } as Record<string, number>)[id] ?? 999;
  };
  const all = [...rows, ...extra].map((r, i) => ({ r, i })).sort((a, b) => rank(a.r.id) - rank(b.r.id) || a.i - b.i).map((x) => x.r);
  return {
    checkedAt: env.setup_checked_at,
    rows: all,
    summary: { fail: all.filter((r) => r.status === "fail").length, warn: all.filter((r) => r.status === "warn").length, wait: all.filter((r) => r.status === "wait").length },
    loginJob: job ? { id: job.id, status: job.status, createdAt: job.created_at, startedAt: job.claimed_at, finishedAt: job.finished_at } : null,
  };
}

SetupRouter.get(
  "/",
  auth(),
  validate({}),
  handle(async (req, res) => {
    const { config } = deps(req);
    const out = await scoped(req, async (q) => {
      const env = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
      return view(q, env, await setupFacts(q, req.params.projectId, env), { allowLocal: config.ALLOW_LOCAL_TARGETS, runnerEnabled: !!config.RUNNER_TOKEN });
    });
    res.set("cache-control", "no-store").json(out);
  }),
);

SetupRouter.post(
  "/",
  auth(...PERMISSIONS["environments.manage"]),
  validate({}),
  handle(async (req, res) => {
    const { config, artifacts } = deps(req);
    const o = { allowLocal: config.ALLOW_LOCAL_TARGETS, runnerEnabled: !!config.RUNNER_TOKEN };
    const { env, facts } = await scoped(req, async (q) => {
      const env = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
      if (env.setup_checked_at && Date.now() - new Date(env.setup_checked_at).getTime() < MIN_INTERVAL_MS) {
        throw new ApiError(429, "too_soon", "Checked a moment ago: wait a few seconds before checking again");
      }
      // Claim the moment now, so two presses don't both send requests to the site
      await q("update environments set setup_checked_at = now() where id = $1", [env.id]);
      return { env, facts: await setupFacts(q, req.params.projectId, env) };
    });
    // The requests go out with no database transaction open: a sleeping server can take a minute and a half
    const rows = await serverChecks(env, facts, { probe, allowLocal: o.allowLocal, runnerEnabled: o.runnerEnabled, storage: !!artifacts });
    const out = await scoped(req, async (q) => {
      const [fresh] = await q<EnvRow & { setup_check: SetupRow[] | null; setup_checked_at: Date | null }>(
        "update environments set setup_check = $2, setup_checked_at = now() where id = $1 returning *", [env.id, JSON.stringify(rows)]);
      const inGitHub = rows.some((r) => r.id === "github");
      let queued = false;
      if (!inGitHub && (fresh.web_apps ?? []).length && !loginBlocker(fresh, facts, o.runnerEnabled)) {
        const [busy] = await q("select id from run_jobs where environment_id = $1 and suite = $2 and status in ('queued', 'running')", [env.id, SETUP_CHECK_SUITE]);
        if (!busy) {
          await q("insert into run_jobs (org_id, project_id, environment_id, suite, trigger_type, requested_by) values (app_org(), $1, $2, $3, 'manual', $4)",
            [req.params.projectId, env.id, SETUP_CHECK_SUITE, req.user!.id]);
          queued = true;
        }
      }
      await audit(q, req, "environment.setup_checked", "environment", env.id, {
        fail: rows.filter((r) => r.status === "fail").map((r) => r.id), warn: rows.filter((r) => r.status === "warn").map((r) => r.id), loginCheckQueued: queued,
      });
      return view(q, fresh, facts, o);
    });
    res.json(out);
  }),
);
