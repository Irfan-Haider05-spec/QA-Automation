/**
 * Uptime monitoring of a project's environments.
 *
 *   GET    /orgs/:orgId/projects/:projectId/uptime                     every environment, its monitor and results
 *   PUT    /orgs/:orgId/projects/:projectId/uptime/:environmentId      turn on or change { enabled, path, intervalSeconds, slowMs, targetPercent }
 *   DELETE /orgs/:orgId/projects/:projectId/uptime/:environmentId      stop monitoring and forget its checks
 *   POST   /orgs/:orgId/projects/:projectId/uptime/:environmentId/check  check now (at most every 10 s)
 *
 * A monitor needs a verified environment that isn't on this machine (127.0.0.1): VeriQ's server
 * can't reach an app running inside GitHub's runner.
 */
import { Router } from "express";
import { z } from "zod";
import { PERMISSIONS, isLoopbackUrl } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { audit, deps, loadEnvironment, loadProject, scoped } from "../../lib/context.js";
import { ApiError, badRequest, handle, notFound, validate } from "../../lib/http.js";
import { checkMonitor, monitorUrl } from "../../lib/uptime.js";
import { uptimeStatus } from "./compute.js";

export const UptimeRouter = Router({ mergeParams: true });
const MANAGE = PERMISSIONS["uptime.manage"];

UptimeRouter.get("/", auth(), validate({}), handle(async (req, res) => {
  const environments = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    return uptimeStatus(q, req.params.projectId, null);
  });
  res.set("cache-control", "no-store").json({ environments });
}));

const settings = z.object({
  enabled: z.boolean().default(true),
  path: z.string().trim().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,300}$/, "A path starting with /, such as /health").default("/"),
  intervalSeconds: z.number().int().min(60, "At least every 60 seconds").max(3600).default(60),
  slowMs: z.number().int().min(100).max(30_000).default(2000),
  targetPercent: z.number().min(50).max(100).default(99.9),
}).strict();

UptimeRouter.put("/:environmentId", auth(...MANAGE), validate({ body: settings }), handle(async (req, res) => {
  const b = req.body as z.infer<typeof settings>, config = deps(req).config;
  const out = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const env = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
    const url = monitorUrl(env, b.path);
    if (!url) throw badRequest(`Add an API or dashboard URL to ${env.name} first`);
    // ALLOW_LOCAL_TARGETS (dev and tests only): VeriQ and the site share one machine
    if (!config.ALLOW_LOCAL_TARGETS && isLoopbackUrl(url)) throw badRequest(`${env.name} runs on this machine (${url}): VeriQ's server can't reach it. Monitor a hosted environment instead`);
    if (!env.verified_at) throw new ApiError(400, "not_verified", `Verify ${env.name}'s domain first (Environments tab): VeriQ only monitors sites their owner has verified`);
    const [row] = await q<{ created: boolean }>(
      `insert into uptime_monitors (environment_id, org_id, project_id, enabled, path, interval_seconds, slow_ms, target_percent, created_by)
       values ($1, app_org(), $2, $3, $4, $5, $6, $7, $8)
       on conflict (environment_id) do update set enabled = excluded.enabled, path = excluded.path, interval_seconds = excluded.interval_seconds,
         slow_ms = excluded.slow_ms, target_percent = excluded.target_percent, updated_at = now(),
         next_check_at = case when excluded.enabled and not uptime_monitors.enabled then now() else uptime_monitors.next_check_at end
       returning (xmax = 0) as created`,
      [env.id, req.params.projectId, b.enabled, b.path, b.intervalSeconds, b.slowMs, b.targetPercent, req.user!.id]);
    await audit(q, req, row.created ? "uptime.created" : "uptime.updated", "environment", env.id, { ...b, url });
    return { created: row.created, status: (await uptimeStatus(q, req.params.projectId, env.id))[0] };
  });
  res.status(out.created ? 201 : 200).json({ environment: out.status });
}));

UptimeRouter.delete("/:environmentId", auth(...MANAGE), validate({}), handle(async (req, res) => {
  await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const env = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
    const [gone] = await q("delete from uptime_monitors where environment_id = $1 returning 1", [env.id]);
    if (!gone) throw notFound("Uptime monitor");
    await q("delete from uptime_samples where environment_id = $1", [env.id]);
    await q("delete from uptime_incidents where environment_id = $1", [env.id]);
    await audit(q, req, "uptime.deleted", "environment", env.id, {});
  });
  res.status(204).end();
}));

UptimeRouter.post("/:environmentId/check", auth(...MANAGE), validate({}), handle(async (req, res) => {
  const config = deps(req).config;
  const out = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const env = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
    const [m] = await q<{ last_checked_at: Date | null }>("select last_checked_at from uptime_monitors where environment_id = $1", [env.id]);
    if (!m) throw notFound("Uptime monitor");
    if (m.last_checked_at && Date.now() - m.last_checked_at.getTime() < 10_000) throw new ApiError(429, "too_soon", "Checked less than 10 seconds ago: wait a moment");
    const r = await checkMonitor(q, env.id, config);
    if (!r) throw badRequest((await q<{ last_reason: string }>("select last_reason from uptime_monitors where environment_id = $1", [env.id]))[0].last_reason);
    return { check: { outcome: r.outcome, status: r.status, ms: r.ms, reason: r.reason }, status: (await uptimeStatus(q, req.params.projectId, env.id))[0] };
  });
  res.json({ check: out.check, environment: out.status });
}));
