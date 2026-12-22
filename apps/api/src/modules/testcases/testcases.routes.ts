/**
 * A project's test cases (packages/shared/src/test-case.ts has the format and the states):
 *
 *   GET  …/test-cases               every case, with its latest result
 *   POST …/test-cases               add cases, as drafts: { version: 1, cases: [...] } (all or none)
 *   GET  …/test-cases/:caseId       one case with its results
 *   PUT  …/test-cases/:caseId       { revision, spec }: change it; a new revision, a draft again
 *   POST …/test-cases/:caseId/state { revision, state, note? }: approve, make blocking, take back, retire
 *
 * `revision` is the one the person was looking at: approving a case that changed meanwhile is refused.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { can, caseRef, PERMISSIONS, TEST_CASE_RULES, TEST_CASE_STATES, TestCaseFileSchema, TestCaseSpecSchema, type TestCaseSpec, type TestCaseState } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { ApiError, conflict, handle, notFound, validate } from "../../lib/http.js";
import { audit, loadProject, scoped } from "../../lib/context.js";
import type { Query } from "../../db/index.js";
import { archiveCaseIssue, listCases } from "../../lib/test-cases.js";

export const TestCasesRouter = Router({ mergeParams: true });
const MANAGE = PERMISSIONS["testCases.manage"];

/** Changes to a project's cases go one at a time: numbers, titles and limits stay right */
async function lockProject(q: Query, req: Request) {
  await loadProject(q, req, req.params.projectId);
  await q("select 1 from projects where id = $1 for update", [req.params.projectId]);
}
interface Row { id: string; number: number; revision: number; state: TestCaseState; kind: string; title: string; spec: TestCaseSpec }
async function current(q: Query, req: Request, revision: number): Promise<Row> {
  const [row] = await q<Row>("select id, number, revision, state, kind, title, spec from test_cases where id = $1 and project_id = $2", [req.params.caseId, req.params.projectId]);
  if (!row) throw notFound("Test case");
  if (row.revision !== revision) throw conflict(`${caseRef(row.number)} was changed since you opened it: read the new version first`);
  return row;
}
/** The first title that another case of the project already has */
async function takenTitle(q: Query, projectId: string, titles: string[], except: string | null = null): Promise<string | null> {
  const lower = titles.map((t) => t.toLowerCase());
  const twice = titles.find((_, i) => lower.indexOf(lower[i]) !== i);
  if (twice) return twice;
  const [row] = await q<{ title: string }>("select title from test_cases where project_id = $1 and state <> 'retired' and lower(title) = any($2::text[]) and ($3::uuid is null or id <> $3) limit 1", [projectId, lower, except]);
  return row?.title ?? null;
}
const titleTaken = (t: string) => conflict(`Another test case is already called "${t}": give each its own title`);
const one = async (q: Query, req: Request, id: string) => (await listCases(q, req.params.projectId, id))[0];

TestCasesRouter.get("/", auth(), validate({}), handle(async (req, res) => {
  const cases = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    return listCases(q, req.params.projectId);
  });
  res.set("cache-control", "no-store").json({ cases, rules: TEST_CASE_RULES });
}));

TestCasesRouter.post("/", auth(...MANAGE), validate({ body: TestCaseFileSchema }), handle(async (req, res) => {
  const specs = (req.body as z.output<typeof TestCaseFileSchema>).cases;
  const cases = await scoped(req, async (q) => {
    await lockProject(q, req);
    const taken = await takenTitle(q, req.params.projectId, specs.map((s) => s.title));
    if (taken) throw titleTaken(taken);
    const [{ last, active }] = await q<{ last: number; active: number }>(
      "select coalesce(max(number), 0)::int as last, count(*) filter (where state <> 'retired')::int as active from test_cases where project_id = $1", [req.params.projectId]);
    if (active + specs.length > TEST_CASE_RULES.maxCases) throw conflict(`A project has at most ${TEST_CASE_RULES.maxCases} test cases: retire some first`);
    const out: Array<{ id: string; number: number; title: string }> = [];
    for (const [i, spec] of specs.entries()) {
      const [row] = await q<{ id: string; number: number; title: string }>(
        `insert into test_cases (org_id, project_id, number, kind, title, spec, created_by, updated_by) values (app_org(), $1, $2, $3, $4, $5, $6, $6) returning id, number, title`,
        [req.params.projectId, last + i + 1, spec.kind, spec.title, JSON.stringify(spec), req.user!.id]);
      out.push(row);
    }
    await audit(q, req, "test_case.added", "project", req.params.projectId, { cases: out.map((c) => caseRef(c.number)) });
    return out;
  });
  res.status(201).json({ cases });
}));

TestCasesRouter.get("/:caseId", auth(), validate({}), handle(async (req, res) => {
  const out = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const testCase = await one(q, req, req.params.caseId);
    if (!testCase) throw notFound("Test case");
    const results = await q(
      `select rc.status, rc.reason, rc.case_revision as revision, rc.duration_ms as "durationMs", rc.run_id as "runId", rc.created_at as "at", e.name as environment
       from run_cases rc join runs r on r.id = rc.run_id left join environments e on e.id = r.environment_id where rc.case_id = $1 order by rc.created_at desc limit 20`, [testCase.id]);
    const [issue] = await q<{ id: string }>("select id from issues where project_id = $1 and plugin = 'test-cases' and target = $2 and status in ('open', 'known') order by last_seen_at desc limit 1", [req.params.projectId, caseRef(testCase.number)]);
    return { testCase, results, issueId: issue?.id ?? null };
  });
  res.set("cache-control", "no-store").json(out);
}));

TestCasesRouter.put("/:caseId", auth(...MANAGE), validate({ body: z.object({ revision: z.number().int().positive(), spec: TestCaseSpecSchema }).strict() }), handle(async (req, res) => {
  const { revision, spec } = req.body as { revision: number; spec: TestCaseSpec };
  const testCase = await scoped(req, async (q) => {
    await lockProject(q, req);
    const row = await current(q, req, revision);
    const [{ same }] = await q<{ same: boolean }>("select spec = $2::jsonb as same from test_cases where id = $1", [row.id, JSON.stringify(spec)]);
    if (same && row.state !== "retired") return one(q, req, row.id);
    if (await takenTitle(q, req.params.projectId, [spec.title], row.id)) throw titleTaken(spec.title);
    await q(`update test_cases set spec = $2, title = $3, kind = $4, revision = revision + 1, state = 'draft', reviewed_by = null, reviewed_at = null, review_note = null,
      updated_by = $5, updated_at = now() where id = $1`, [row.id, JSON.stringify(spec), spec.title, spec.kind, req.user!.id]);
    await archiveCaseIssue(q, req.params.projectId, row.number, `${caseRef(row.number)} was changed; the new version decides once it's approved`);
    await audit(q, req, "test_case.changed", "test_case", row.id, { case: caseRef(row.number), revision: row.revision + 1, was: row.state });
    return one(q, req, row.id);
  });
  res.json({ testCase });
}));

TestCasesRouter.post(
  "/:caseId/state",
  auth(...MANAGE),
  validate({ body: z.object({ revision: z.number().int().positive(), state: z.enum(TEST_CASE_STATES), note: z.string().trim().min(1).max(1000).optional() }).strict() }),
  handle(async (req, res) => {
    const { revision, state, note } = req.body as { revision: number; state: TestCaseState; note?: string };
    const testCase = await scoped(req, async (q) => {
      await lockProject(q, req);
      const row = await current(q, req, revision);
      const ref = caseRef(row.number);
      if (row.state === state) return one(q, req, row.id);
      // What can fail the gate is decided by whoever may decide it for whole checks, in both directions
      if ((state === "blocking" || row.state === "blocking") && !can(req.member!.role, "checks.manage")) throw new ApiError(403, "forbidden", "Only an owner or admin can change whether a test case blocks");
      if (state === "blocking") {
        if (row.kind === "manual") throw conflict("A manual test case can't block: a person does it, not a run");
        if (row.state !== "advisory") throw conflict(`Approve ${ref} first: it runs as advisory before it can block`);
        const { passedInRow } = await one(q, req, row.id);
        if (passedInRow < TEST_CASE_RULES.passesToBlock) throw conflict(`${ref} can block after it passed ${TEST_CASE_RULES.passesToBlock} runs in a row; so far ${passedInRow}`);
      }
      if (state === "advisory" && row.kind !== "manual") {
        const [{ n }] = await q<{ n: number }>("select count(*)::int as n from test_cases where project_id = $1 and state in ('advisory', 'blocking') and kind <> 'manual' and id <> $2", [req.params.projectId, row.id]);
        if (n >= TEST_CASE_RULES.maxApproved) throw conflict(`At most ${TEST_CASE_RULES.maxApproved} test cases can run: retire some first`);
      }
      if (row.state === "retired" && await takenTitle(q, req.params.projectId, [row.title], row.id)) throw titleTaken(row.title);
      await q("update test_cases set state = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4 where id = $1", [row.id, state, req.user!.id, note ?? null]);
      if (state === "retired" || state === "draft") await archiveCaseIssue(q, req.params.projectId, row.number, `${ref} ${state === "retired" ? "was retired" : "is a draft again"}: it no longer runs`);
      await audit(q, req, "test_case.state", "test_case", row.id, { case: ref, revision, from: row.state, to: state, note: note ?? null });
      return one(q, req, row.id);
    });
    res.json({ testCase });
  }),
);
