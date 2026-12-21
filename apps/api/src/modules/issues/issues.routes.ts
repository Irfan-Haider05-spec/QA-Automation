/**
 * Issues inbox: one issue per fingerprint across runs. Triage = assign, accept as
 * known (optionally until a date), ignore with a reason, or reopen.
 * "fixed" is set by runs, not by people.
 *
 * Review = a person's verdict: a real problem, a false positive or not applicable (with why).
 * A false positive or "not applicable" also ignores the issue, so the next run doesn't fail
 * on it; a real problem that was ignored opens again. Verdicts measure each check's accuracy.
 */
import { Router } from "express";
import { z } from "zod";
import { SeveritySchema, VerdictSchema } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { badRequest, handle, notFound, query, validate } from "../../lib/http.js";
import { audit, deps, loadProject, scoped } from "../../lib/context.js";

export const IssuesRouter = Router({ mergeParams: true });

const ISSUE_COLUMNS = `i.id, i.fingerprint, i.plugin, i.severity, i.category, i.title, i.target, i.status, i.status_reason as "statusReason", i.status_until as "statusUntil",
  i.assignee_id as "assigneeId", u.name as "assigneeName", i.first_seen_at as "firstSeenAt", i.last_seen_at as "lastSeenAt", i.occurrences,
  i.first_seen_run_id as "firstSeenRunId", i.last_seen_run_id as "lastSeenRunId",
  i.verdict, i.verdict_reason as "verdictReason", i.verdict_at as "verdictAt", vu.name as "verdictByName"`;
const ISSUE_FROM = "issues i left join users u on u.id = i.assignee_id left join users vu on vu.id = i.verdict_by";

IssuesRouter.get(
  "/",
  auth(),
  validate({
    query: z.object({
      status: z.enum(["open", "known", "ignored", "fixed", "archived", "all"]).default("open"),
      /** unreviewed: no verdict yet; reviewed: with one */
      review: z.enum(["all", "unreviewed", "reviewed"]).default("all"),
      severity: SeveritySchema.optional(),
      plugin: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
  }),
  handle(async (req, res) => {
    const f = query<{ status: string; review: string; severity?: string; plugin?: string; limit: number }>(req);
    const out = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const issues = await q(
        `select ${ISSUE_COLUMNS} from ${ISSUE_FROM}
         where i.project_id = $1 and ($2 = 'all' or i.status = $2) and ($3::text is null or i.severity = $3) and ($4::text is null or i.plugin = $4)
           and ($6 = 'all' or ($6 = 'unreviewed') = (i.verdict is null))
         order by array_position(array['critical','high','medium','low','info'], i.severity), i.last_seen_at desc limit $5`,
        [req.params.projectId, f.status, f.severity ?? null, f.plugin ?? null, f.limit, f.review],
      );
      const counts = await q(`select status, severity, count(*)::int as n from issues where project_id = $1 group by status, severity`, [req.params.projectId]);
      // Open or accepted issues no one has judged yet
      const [r] = await q<{ n: number }>(`select count(*)::int as n from issues where project_id = $1 and verdict is null and status in ('open', 'known')`, [req.params.projectId]);
      return { issues, counts, unreviewed: r.n };
    });
    res.json(out);
  }),
);

IssuesRouter.get(
  "/:issueId",
  auth(),
  validate({}),
  handle(async (req, res) => {
    const issue = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const [i] = await q(`select ${ISSUE_COLUMNS} from ${ISSUE_FROM} where i.id = $1 and i.project_id = $2`, [req.params.issueId, req.params.projectId]);
      if (!i) throw notFound("Issue");
      const history = await q<{ id: string; runId: string; evidence: Record<string, unknown> | null }>(
        `select f.id, f.run_id as "runId", r.created_at as "runAt", r.suite, e.name as environment, f.detail, f.evidence
         from findings f join runs r on r.id = f.run_id left join environments e on e.id = r.environment_id where f.issue_id = $1 order by r.created_at desc limit 20`,
        [i.id],
      );
      // The latest screenshot, when the run uploaded it (an artifact bucket is configured)
      const image = typeof history[0]?.evidence?.image === "string" ? String(history[0].evidence.image).replace(/\\/g, "/") : null;
      const [shot] = image ? await q<{ name: string; object_key: string }>(
        "select name, object_key from artifacts where run_id = $1 and name = $2 and state = 'ready' and expires_at > now()", [history[0].runId, image]) : [];
      return { ...i, history, shot };
    });
    const store = deps(req).artifacts;
    const { shot, ...rest } = issue as typeof issue & { shot?: { name: string; object_key: string } };
    res.setHeader("Cache-Control", "no-store");
    res.json({ issue: { ...rest, screenshot: shot && store ? { name: shot.name, downloadUrl: await store.download(shot.object_key, shot.name) } : null } });
  }),
);

IssuesRouter.patch(
  "/:issueId",
  auth("owner", "admin", "developer"),
  validate({
    body: z
      .object({
        status: z.enum(["open", "known", "ignored"]).optional(),
        reason: z.string().trim().min(3).max(1000).optional(),
        until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        assigneeId: z.string().uuid().nullable().optional(),
        /** A person's judgement; null removes it */
        verdict: VerdictSchema.nullable().optional(),
      })
      .refine((b) => Object.keys(b).length > 0, "Nothing to update"),
  }),
  handle(async (req, res) => {
    const b = req.body;
    const notReal = b.verdict === "false_positive" || b.verdict === "not_applicable";
    if (notReal && !b.reason) throw badRequest("Say why this is a false positive or doesn't apply");
    if (notReal && b.status && b.status !== "ignored") throw badRequest("A false positive or a finding that doesn't apply is ignored; it can't be open or accepted");
    if (b.verdict === "confirmed" && b.status === "ignored") throw badRequest("A real problem can't be ignored; accept it for now instead");
    if (b.verdict === null && b.status) throw badRequest("Remove the verdict on its own");
    // A false positive is ignored with the same reason; a real problem that was ignored opens again
    if (notReal) b.status = "ignored";
    if ((b.status === "known" || b.status === "ignored") && !b.reason) throw badRequest("Give a reason when accepting or ignoring an issue");
    const issue = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      if (b.assigneeId) {
        const [m] = await q("select 1 from memberships where org_id = app_org() and user_id = $1", [b.assigneeId]);
        if (!m) throw badRequest("assigneeId is not a member of this organization");
      }
      const [i] = await q(
        `update issues set
           status = case when $9::text = 'confirmed' and $3::text is null and status = 'ignored' then 'open' else coalesce($3, status) end,
           status_reason = case when $9::text = 'confirmed' and $3::text is null and status = 'ignored' then 'Reviewed: a real problem'
             when $3::text is not null then $4 when $9::text is not null then status_reason else coalesce($4, status_reason) end,
           status_until = case when $5::boolean then $6::date when $3::text = 'open' then null else status_until end,
           assignee_id = case when $7::boolean then $8::uuid else assignee_id end,
           verdict = case when $10::boolean then $9 else verdict end,
           verdict_reason = case when $10::boolean then case when $9::text is null then null else $4 end else verdict_reason end,
           verdict_by = case when $10::boolean then case when $9::text is null then null else app_user() end else verdict_by end,
           verdict_at = case when $10::boolean then case when $9::text is null then null else now() end else verdict_at end,
           updated_at = now()
         where id = $1 and project_id = $2 returning id`,
        [req.params.issueId, req.params.projectId, b.status ?? null, b.reason ?? null, b.until !== undefined, b.until ?? null, b.assigneeId !== undefined, b.assigneeId ?? null,
          b.verdict ?? null, b.verdict !== undefined],
      );
      if (!i) throw notFound("Issue");
      await audit(q, req, b.verdict !== undefined ? "issue.reviewed" : "issue.triaged", "issue", i.id, b);
      const [full] = await q(`select ${ISSUE_COLUMNS} from ${ISSUE_FROM} where i.id = $1`, [i.id]);
      return full;
    });
    res.json({ issue });
  }),
);
