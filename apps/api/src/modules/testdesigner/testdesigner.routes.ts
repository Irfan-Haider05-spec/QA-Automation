/**
 * The Test Designer: AI that writes test cases for a project from its App Map, as drafts.
 *
 *   GET  …/test-designer              what it can write for, the latest job, and what became of its cases
 *   POST …/test-designer              { areas: [id…], notes? }: start a job
 *   POST …/test-designer/:jobId/state { state: "queued" | "cancelled" }: go on after a stop, or cancel
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { badRequest, conflict, handle, notFound, validate } from "../../lib/http.js";
import { audit, deps, loadProject, scoped } from "../../lib/context.js";
import { aiReceiver, loadAiSettings } from "../../lib/ai.js";
import { buildAppMap } from "../../lib/app-map.js";
import { DESIGN_RULES, planParts } from "../../lib/test-designer.js";
import type { Query } from "../../db/index.js";

export const TestDesignerRouter = Router({ mergeParams: true });
const MANAGE = PERMISSIONS["testCases.manage"];

const JOB = `j.id, j.status, j.notes, j.done, jsonb_array_length(j.parts) as total, j.parts->j.done->>'name' as "now", j.added, j.left_out as "leftOut", j.rules, j.error,
  j.created_at as "createdAt", j.updated_at as "updatedAt", u.name as "createdBy"`;
const latest = async (q: Query, projectId: string) => (await q(`select ${JOB} from design_jobs j left join users u on u.id = j.created_by where j.project_id = $1 order by j.created_at desc limit 1`, [projectId]))[0] ?? null;

/** Why it can't be used now, in words for whoever looks; null when it can */
async function unavailable(q: Query, req: Request): Promise<string | null> {
  const { config } = deps(req), receiver = aiReceiver(config);
  if (!receiver) return "AI isn't set up on this server yet.";
  const s = await loadAiSettings(q);
  if (!s.enabled || s.receiver !== receiver) return "AI is off for this organization. An owner or admin can turn it on in Settings.";
  return config.AI_CONTEXT_TOKENS < 8000 ? "The AI set up on this server is too small for writing test cases (AI_CONTEXT_TOKENS must be 8000 or more)." : null;
}

TestDesignerRouter.get("/", auth(), validate({}), handle(async (req, res) => {
  const out = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const [fate] = await q(
      `select count(*)::int as written, count(*) filter (where state in ('advisory', 'blocking') and revision = 1)::int as "approvedAsWritten",
         count(*) filter (where revision > 1 and state <> 'retired')::int as changed, count(*) filter (where state = 'retired')::int as retired,
         count(*) filter (where state = 'draft' and revision = 1)::int as waiting
       from test_cases where project_id = $1 and by_ai`, [req.params.projectId]);
    return { unavailable: await unavailable(q, req), areas: planParts(await buildAppMap(q, req.params.projectId)).areas, job: await latest(q, req.params.projectId), fate, rules: { maxParts: DESIGN_RULES.maxParts, maxNotes: DESIGN_RULES.maxNotes } };
  });
  res.set("cache-control", "no-store").json(out);
}));

TestDesignerRouter.post("/", auth(...MANAGE), validate({ body: z.object({ areas: z.array(z.string().min(1).max(700)).min(1).max(200), notes: z.string().trim().max(DESIGN_RULES.maxNotes).optional() }).strict() }), handle(async (req, res) => {
  const { areas, notes } = req.body as { areas: string[]; notes?: string }, { projectId } = req.params;
  const job = await scoped(req, async (q) => {
    await loadProject(q, req, projectId);
    await q("select 1 from projects where id = $1 for update", [projectId]);
    const why = await unavailable(q, req);
    if (why) throw conflict(why);
    const [busy] = await q("select 1 from design_jobs where project_id = $1 and status in ('queued', 'running')", [projectId]);
    if (busy) throw conflict("The AI is already writing test cases for this project");
    const plan = planParts(await buildAppMap(q, projectId)), wanted = new Set(areas);
    if ([...wanted].some((a) => !plan.areas.some((x) => x.id === a))) throw badRequest("The App map changed: choose again what to write test cases for");
    const blind = plan.areas.find((a) => wanted.has(a.id) && !a.parts);
    if (blind) throw badRequest(`VeriQ hasn't seen the headings and buttons of ${blind.name} yet: press Run now on the Runs tab first`);
    const parts = plan.parts.filter((p) => wanted.has(p.area));
    if (parts.length > DESIGN_RULES.maxParts) throw badRequest(`That is ${parts.length} parts, and one request takes at most ${DESIGN_RULES.maxParts}: choose fewer`);
    const [row] = await q<{ id: string }>("insert into design_jobs (org_id, project_id, created_by, notes, parts) values (app_org(), $1, $2, $3, $4) returning id", [projectId, req.user!.id, notes || null, JSON.stringify(parts)]);
    await audit(q, req, "test_designer.started", "project", projectId, { parts: parts.map((p) => p.name) });
    return { ...(await latest(q, projectId)), id: row.id };
  });
  res.status(201).json({ job });
}));

TestDesignerRouter.post("/:jobId/state", auth(...MANAGE), validate({ body: z.object({ state: z.enum(["queued", "cancelled"]) }).strict() }), handle(async (req, res) => {
  const { state } = req.body as { state: "queued" | "cancelled" }, { projectId, jobId } = req.params;
  const job = await scoped(req, async (q) => {
    await loadProject(q, req, projectId);
    await q("select 1 from projects where id = $1 for update", [projectId]);
    const [row] = await q<{ status: string }>("select status from design_jobs where id = $1 and project_id = $2 for update", [jobId, projectId]);
    if (!row) throw notFound("Job");
    if (state === "queued") {
      if (row.status !== "stopped") throw conflict("Only a job that stopped can go on");
      const why = await unavailable(q, req);
      if (why) throw conflict(why);
      const [busy] = await q("select 1 from design_jobs where project_id = $1 and status in ('queued', 'running')", [projectId]);
      if (busy) throw conflict("The AI is already writing test cases for this project");
    } else if (!["queued", "running", "stopped"].includes(row.status)) throw conflict("This job has ended already");
    await q("update design_jobs set status = $2, error = null, claim = null, heartbeat_at = null, updated_at = now() where id = $1", [jobId, state]);
    await audit(q, req, state === "queued" ? "test_designer.continued" : "test_designer.cancelled", "project", projectId);
    return latest(q, projectId);
  });
  res.json({ job });
}));
