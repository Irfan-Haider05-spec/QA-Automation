/** Test cases as runs and the dashboard need them (packages/shared/src/test-case.ts has the rules). */
import { caseRef, TEST_CASE_RULES, type ApprovedCase, type TestCaseKind, type TestCaseSpec, type TestCaseState } from "@qa/shared";
import type { Query } from "../db/index.js";
import { conflict } from "./http.js";

/** What a run executes: approved cases, without the ones a person does */
export async function loadApprovedCases(q: Query, projectId: string): Promise<ApprovedCase[]> {
  return q<ApprovedCase>(
    `select id, number, revision, state as gate, spec from test_cases
     where project_id = $1 and state in ('advisory', 'blocking') and kind <> 'manual' order by number limit ${TEST_CASE_RULES.maxApproved}`, [projectId]);
}

export interface CaseRow {
  id: string; number: number; revision: number; state: TestCaseState; kind: TestCaseKind; title: string; spec: TestCaseSpec;
  /** Written by the Test Designer, also when a person changed it later */
  byAi: boolean; createdBy: string | null; createdAt: Date; updatedAt: Date; reviewedBy: string | null; reviewedAt: Date | null; reviewNote: string | null;
  /** Of the current revision, in counted runs */
  lastStatus: "passed" | "failed" | "skipped" | null; lastRunId: string | null; lastRunAt: Date | null; lastReason: string | null;
  passedInRow: number;
}

/** Results of the current revision in counted runs (after a fresh start), latest first */
const RESULTS = `select rc.status, rc.run_id, rc.created_at, rc.reason from run_cases rc join runs r on r.id = rc.run_id
  where rc.case_id = t.id and rc.case_revision = t.revision and (p.counted_from is null or r.created_at >= p.counted_from)`;

/** Cases with their latest result and how often in a row they passed; a skipped case wasn't tested, so it doesn't count */
export function listCases(q: Query, projectId: string, id: string | null = null): Promise<CaseRow[]> {
  return q<CaseRow>(
    `select t.id, t.number, t.revision, t.state, t.kind, t.title, t.spec, t.by_ai as "byAi", c.name as "createdBy", t.created_at as "createdAt", t.updated_at as "updatedAt",
       v.name as "reviewedBy", t.reviewed_at as "reviewedAt", t.review_note as "reviewNote",
       l.status as "lastStatus", l.run_id as "lastRunId", l.created_at as "lastRunAt", l.reason as "lastReason",
       (select count(*)::int from (
          select x.status, count(*) filter (where x.status = 'failed') over (order by x.created_at desc rows unbounded preceding) as failures
          from (${RESULTS} and rc.status <> 'skipped' order by rc.created_at desc limit ${TEST_CASE_RULES.passesToBlock}) x) y
        where y.failures = 0) as "passedInRow"
     from test_cases t join projects p on p.id = t.project_id
     left join users c on c.id = t.created_by left join users v on v.id = t.reviewed_by
     left join lateral (${RESULTS} order by rc.created_at desc limit 1) l on true
     where t.project_id = $1 and ($2::uuid is null or t.id = $2) order by t.number desc`, [projectId, id]);
}

/** Adds cases as drafts, with the next numbers. The caller holds the project's row lock and checked the titles. */
export async function addDrafts(q: Query, projectId: string, specs: TestCaseSpec[], by: { userId: string | null; ai: boolean }) {
  const [{ last, active }] = await q<{ last: number; active: number }>(
    "select coalesce(max(number), 0)::int as last, count(*) filter (where state <> 'retired')::int as active from test_cases where project_id = $1", [projectId]);
  if (active + specs.length > TEST_CASE_RULES.maxCases) throw conflict(`A project has at most ${TEST_CASE_RULES.maxCases} test cases: retire some first`);
  const out: Array<{ id: string; number: number; title: string }> = [];
  for (const [i, spec] of specs.entries()) {
    const [row] = await q<{ id: string; number: number; title: string }>(
      "insert into test_cases (org_id, project_id, number, kind, title, spec, created_by, updated_by, by_ai) values (app_org(), $1, $2, $3, $4, $5, $6, $6, $7) returning id, number, title",
      [projectId, last + i + 1, spec.kind, spec.title, JSON.stringify(spec), by.userId, by.ai]);
    out.push(row);
  }
  return out;
}

/** An issue of a case that no longer runs as it was can't be confirmed or fixed by a run: archive it, with why */
export async function archiveCaseIssue(q: Query, projectId: string, number: number, reason: string): Promise<void> {
  await q("update issues set status = 'archived', status_reason = $3, updated_at = now() where project_id = $1 and plugin = 'test-cases' and target = $2 and status = 'open'",
    [projectId, caseRef(number), reason]);
}
