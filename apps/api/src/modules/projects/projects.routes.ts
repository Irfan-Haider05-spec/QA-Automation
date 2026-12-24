/**
 * Projects (one codebase/product under test). A member limited to some clients
 * can only see and create projects of those clients.
 */
import { Router } from "express";
import { z } from "zod";
import { auth } from "../../middleware/auth.js";
import { PERMISSIONS } from "@qa/shared";
import { zSetup } from "../setup/wizard.routes.js";
import { badRequest, handle, notFound, validate, zName } from "../../lib/http.js";
import { audit, deps, loadProject, scoped } from "../../lib/context.js";
import { projectQuota } from "../../lib/billing.js";
import type { Query } from "../../db/index.js";

export const ProjectsRouter = Router({ mergeParams: true });

const STACKS = ["node-express", "nestjs", "fastapi", "django", "laravel", "openapi-only", "web-frontend", "other"] as const;
const zProjectBody = z.object({
  name: zName,
  clientId: z.string().uuid().nullable().optional(),
  repoUrl: z.string().url().max(500).nullable().optional(),
  stack: z.enum(STACKS).optional(),
});

const PROJECT_COLUMNS = `p.id, p.name, p.client_id as "clientId", c.name as "clientName", p.repo_url as "repoUrl", p.stack, p.github_repo as "githubRepo", p.github_pr_url as "githubPrUrl", p.created_at as "createdAt", p.updated_at as "updatedAt",
  (p.setup is not null and not exists (select 1 from runs r where r.project_id = p.id and r.suite <> 'pr')) as "settingUp",
  p.counted_from as "countedFrom", p.counted_from_note as "countedFromNote", (select u.name from users u where u.id = p.counted_from_by) as "countedFromBy",
  (select json_build_object('id', r.id, 'status', r.status, 'suite', r.suite, 'createdAt', r.created_at) from runs r where r.project_id = p.id and r.created_at >= coalesce(p.counted_from, '-infinity') order by r.created_at desc limit 1) as "lastRun",
  (select coalesce(json_agg(json_build_object('id', x.id, 'status', x.status, 'suite', x.suite, 'blocking', x.blocking, 'createdAt', x.created_at) order by x.created_at), '[]'::json)
     from (select id, status, suite, blocking, created_at from runs r where r.project_id = p.id and r.created_at >= coalesce(p.counted_from, '-infinity') order by r.created_at desc limit 14) x) as "recentRuns",
  (select count(*)::int from issues i where i.project_id = p.id and i.status = 'open') as "openIssues",
  (select count(*)::int from issues i where i.project_id = p.id and i.status = 'open' and i.severity = 'critical') as "openCritical"`;

async function checkClient(q: Query, clientId: string | null | undefined, scope: string[] | null) {
  if (scope && !clientId) throw badRequest("Pick one of your clients for this project");
  if (!clientId) return;
  if (scope && !scope.includes(clientId)) throw badRequest("You can only use clients you have access to");
  const [c] = await q("select id from clients where id = $1", [clientId]);
  if (!c) throw badRequest("clientId doesn't exist in this organization");
}

ProjectsRouter.get(
  "/",
  auth(),
  validate({}),
  handle(async (req, res) => {
    const projects = await scoped(req, (q) =>
      q(`select ${PROJECT_COLUMNS} from projects p left join clients c on c.id = p.client_id where ($1::uuid[] is null or p.client_id = any($1::uuid[])) order by lower(p.name)`, [req.member!.clientIds]),
    );
    res.json({ projects });
  }),
);

ProjectsRouter.post(
  "/",
  auth("owner", "admin", "developer"),
  validate({ body: zProjectBody.extend({ setup: zSetup.optional() }) }),
  handle(async (req, res) => {
    const b = req.body;
    const project = await scoped(req, async (q) => {
      await checkClient(q, b.clientId, req.member!.clientIds);
      await projectQuota(q, deps(req).config);
      const [p] = await q("insert into projects (org_id, client_id, name, repo_url, stack, setup) values (app_org(), $1, $2, $3, coalesce($4, 'node-express'), $5) returning id", [b.clientId ?? null, b.name, b.repoUrl ?? null, b.stack ?? null, b.setup ? JSON.stringify(b.setup) : null]);
      await audit(q, req, "project.created", "project", p.id, { name: b.name });
      const [full] = await q(`select ${PROJECT_COLUMNS} from projects p left join clients c on c.id = p.client_id where p.id = $1`, [p.id]);
      return full;
    });
    res.status(201).json({ project });
  }),
);

ProjectsRouter.get(
  "/:projectId",
  auth(),
  validate({}),
  handle(async (req, res) => {
    const project = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const [p] = await q(`select ${PROJECT_COLUMNS} from projects p left join clients c on c.id = p.client_id where p.id = $1`, [req.params.projectId]);
      const environments = await q("select id, name, api_base_url as \"apiBaseUrl\", disposable, verified_at as \"verifiedAt\" from environments where project_id = $1 order by created_at", [req.params.projectId]);
      return { ...p, environments };
    });
    res.json({ project });
  }),
);

ProjectsRouter.patch(
  "/:projectId",
  auth("owner", "admin", "developer"),
  validate({ body: zProjectBody.partial() }),
  handle(async (req, res) => {
    const b = req.body;
    const project = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      if (b.clientId !== undefined) await checkClient(q, b.clientId, req.member!.clientIds);
      await q(
        `update projects set name = coalesce($2, name), repo_url = case when $3::boolean then $4 else repo_url end,
           client_id = case when $5::boolean then $6::uuid else client_id end, stack = coalesce($7, stack), updated_at = now() where id = $1`,
        [req.params.projectId, b.name ?? null, b.repoUrl !== undefined, b.repoUrl ?? null, b.clientId !== undefined, b.clientId ?? null, b.stack ?? null],
      );
      await audit(q, req, "project.updated", "project", req.params.projectId, b);
      const [p] = await q(`select ${PROJECT_COLUMNS} from projects p left join clients c on c.id = p.client_id where p.id = $1`, [req.params.projectId]);
      return p;
    });
    res.json({ project });
  }),
);

/**
 * A fresh start: the project counts its runs from now on. Earlier runs stay stored (the run list
 * shows them on request); the status ribbon, trends, readiness and reports count from now; open
 * issues from before are archived and open again if a later run finds them. Accepted, ignored and
 * fixed issues keep their status, and every review stays.
 */
ProjectsRouter.post(
  "/:projectId/fresh-start",
  auth(...PERMISSIONS["projects.freshStart"]),
  validate({ body: z.object({ note: z.string().trim().min(3, "Say why, e.g. \"New VeriQ version: start counting again\"").max(500) }).strict() }),
  handle(async (req, res) => {
    const out = await scoped(req, async (q) => {
      const p = await loadProject(q, req, req.params.projectId);
      const [row] = await q<{ counted_from: Date }>("update projects set counted_from = now(), counted_from_note = $2, counted_from_by = $3, updated_at = now() where id = $1 returning counted_from", [p.id, req.body.note, req.user!.id]);
      const archived = await q(
        "update issues set status = 'archived', status_reason = 'Found before the fresh start and not since', updated_at = now() where project_id = $1 and status = 'open' returning id",
        [p.id],
      );
      const [earlier] = await q<{ n: number }>("select count(*)::int as n from runs where project_id = $1 and created_at < $2", [p.id, row.counted_from]);
      await audit(q, req, "project.fresh_start", "project", p.id, { note: req.body.note, archivedIssues: archived.length, earlierRuns: earlier.n });
      return { countedFrom: row.counted_from, archivedIssues: archived.length, earlierRuns: earlier.n };
    });
    res.json(out);
  }),
);

/** Count every run again: archived issues open again (a later run marks them fixed if they're gone) */
ProjectsRouter.delete(
  "/:projectId/fresh-start",
  auth(...PERMISSIONS["projects.freshStart"]),
  validate({}),
  handle(async (req, res) => {
    const out = await scoped(req, async (q) => {
      const p = await loadProject(q, req, req.params.projectId);
      const [row] = await q("update projects set counted_from = null, counted_from_note = null, counted_from_by = null, updated_at = now() where id = $1 and counted_from is not null returning id", [p.id]);
      if (!row) throw notFound("Fresh start");
      const reopened = await q("update issues set status = 'open', status_reason = null, updated_at = now() where project_id = $1 and status = 'archived' and status_reason = 'Found before the fresh start and not since' returning id", [p.id]);
      await audit(q, req, "project.fresh_start_removed", "project", p.id, { reopenedIssues: reopened.length });
      return { reopenedIssues: reopened.length };
    });
    res.json(out);
  }),
);

ProjectsRouter.delete(
  "/:projectId",
  auth("owner", "admin"),
  validate({}),
  handle(async (req, res) => {
    await scoped(req, async (q) => {
      const p = await loadProject(q, req, req.params.projectId);
      await q("delete from projects where id = $1", [p.id]);
      await audit(q, req, "project.deleted", "project", p.id, { name: p.name });
    });
    res.status(204).end();
  }),
);
