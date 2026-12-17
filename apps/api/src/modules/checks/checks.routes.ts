/**
 * How accurate each check is on a project, and which checks may fail the gate.
 *
 *   GET /orgs/:orgId/projects/:projectId/checks           every check with its reviews, noise and gate
 *   PUT /orgs/:orgId/projects/:projectId/checks/:plugin   { gate: "blocking" | "advisory" | null }  (null: follow the tier)
 *
 * The dashboard's choice reaches CI runs (GET /runner/decisions) and hosted runs (the job's
 * decisions). A repository's qa.config.ts (gate.blocking / gate.advisory) still wins there.
 */
import { Router } from "express";
import { z } from "zod";
import { ACCURACY_RULES, CheckGateSchema, PERMISSIONS } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { audit, loadProject, scoped } from "../../lib/context.js";
import { badRequest, handle, validate } from "../../lib/http.js";
import { computeAccuracy } from "../../lib/review.js";

export const ChecksRouter = Router({ mergeParams: true });

const PLUGIN = /^[a-z0-9][a-z0-9_.:-]{0,99}$/i;

ChecksRouter.get("/", auth(), validate({}), handle(async (req, res) => {
  const checks = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    return computeAccuracy(q, req.params.projectId);
  });
  res.set("cache-control", "no-store").json({ checks, rules: ACCURACY_RULES });
}));

ChecksRouter.put("/:plugin", auth(...PERMISSIONS["checks.manage"]), validate({ body: z.object({ gate: CheckGateSchema.nullable() }).strict() }), handle(async (req, res) => {
  const plugin = req.params.plugin;
  if (!PLUGIN.test(plugin)) throw badRequest("Not a check name");
  const gate = (req.body as { gate: "blocking" | "advisory" | null }).gate;
  const check = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    if (gate === null) await q("delete from check_settings where project_id = $1 and plugin = $2", [req.params.projectId, plugin]);
    else await q(
      `insert into check_settings (org_id, project_id, plugin, gate, updated_by, updated_at) values (app_org(), $1, $2, $3, $4, now())
       on conflict (project_id, plugin) do update set gate = excluded.gate, updated_by = excluded.updated_by, updated_at = now()`,
      [req.params.projectId, plugin, gate, req.user!.id],
    );
    await audit(q, req, "check.gate_set", "project", req.params.projectId, { plugin, gate });
    return (await computeAccuracy(q, req.params.projectId)).find((c) => c.plugin === plugin) ?? null;
  });
  res.json({ check });
}));
