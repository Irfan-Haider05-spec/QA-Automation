/**
 * Production readiness of a project.
 *
 *   GET    /orgs/:orgId/projects/:projectId/readiness?environmentId=   status of every item, with evidence
 *   PUT    /orgs/:orgId/projects/:projectId/readiness/:item            the team's mark { state, note, evidenceUrl? }
 *   DELETE /orgs/:orgId/projects/:projectId/readiness/:item            remove the mark
 *
 * "done" is refused for items VeriQ checks itself: those are verified by a run or not at all.
 */
import { Router } from "express";
import { z } from "zod";
import { PERMISSIONS, readinessItem } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { audit, loadProject, scoped } from "../../lib/context.js";
import { badRequest, handle, notFound, query, validate } from "../../lib/http.js";
import { computeReadiness, confirmExpiry } from "./compute.js";

export const ReadinessRouter = Router({ mergeParams: true });
const MARK = PERMISSIONS["readiness.mark"];

const item = (id: string) => {
  const i = readinessItem(id);
  if (!i) throw notFound("Readiness item");
  return i;
};

ReadinessRouter.get("/", auth(), validate({ query: z.object({ environmentId: z.string().uuid().optional() }).strict() }), handle(async (req, res) => {
  const { environmentId } = query<{ environmentId?: string }>(req);
  const readiness = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    if (environmentId && !(await q("select 1 from environments where id = $1 and project_id = $2", [environmentId, req.params.projectId])).length) throw notFound("Environment");
    return computeReadiness(q, req.params.projectId, environmentId ?? null);
  });
  res.set("cache-control", "no-store").json({ readiness });
}));

const markInput = z.object({
  state: z.enum(["done", "not_applicable"]),
  note: z.string().trim().min(1, "Say what is in place, or why it doesn't apply").max(1000),
  evidenceUrl: z.string().trim().max(500).regex(/^https:\/\/[^\s]+$/, "An https:// link").nullable().optional(),
}).strict();

ReadinessRouter.put("/:item", auth(...MARK), validate({ body: markInput }), handle(async (req, res) => {
  const i = item(req.params.item);
  const b = req.body as z.infer<typeof markInput>;
  if (b.state === "done" && i.mode === "auto") {
    throw badRequest(i.planned
      ? `VeriQ will check "${i.title}" itself once its check is available; until then it can only be marked not applicable`
      : i.checks.includes("platform:uptime") ? `VeriQ measures "${i.title}" with its uptime monitor: turn it on in the Uptime tab, or mark it not applicable`
      : `VeriQ checks "${i.title}" itself: run ${i.checks.filter((c) => !c.startsWith("platform:")).join(" or ") || "VeriQ"} to verify it, or mark it not applicable`);
  }
  const mark = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const [row] = await q(
      `insert into readiness_marks (org_id, project_id, item, state, note, evidence_url, marked_by, marked_at, expires_at)
       values (app_org(), $1, $2, $3, $4, $5, $6, now(), $7)
       on conflict (project_id, item) do update set state = excluded.state, note = excluded.note, evidence_url = excluded.evidence_url,
         marked_by = excluded.marked_by, marked_at = now(), expires_at = excluded.expires_at
       returning item, state, note, evidence_url as "evidenceUrl", marked_at as "at", expires_at as "expiresAt"`,
      [req.params.projectId, i.id, b.state, b.note, b.evidenceUrl ?? null, req.user!.id, b.state === "done" ? confirmExpiry() : null],
    );
    await audit(q, req, "readiness.marked", "project", req.params.projectId, { item: i.id, state: b.state });
    return row;
  });
  res.json({ mark });
}));

ReadinessRouter.delete("/:item", auth(...MARK), validate({}), handle(async (req, res) => {
  const i = item(req.params.item);
  await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const rows = await q("delete from readiness_marks where project_id = $1 and item = $2 returning id", [req.params.projectId, i.id]);
    if (!rows.length) throw notFound("Mark");
    await audit(q, req, "readiness.unmarked", "project", req.params.projectId, { item: i.id });
  });
  res.status(204).end();
}));
