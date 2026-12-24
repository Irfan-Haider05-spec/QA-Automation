/**
 * Turning an uploaded run into issues.
 *
 * - Every finding belongs to one issue per (project, fingerprint).
 * - New fingerprint → new issue (status "known" if the engine's baseline already knew it).
 * - A "fixed" issue that appears again is reopened (regression).
 * - A "known" issue whose until-date has passed is reopened.
 * - An issue archived by the project's fresh start that appears again opens again, as new.
 * - An open issue is marked fixed only by a run with full route coverage in which
 *   its plugin actually ran and did not report it. Partial (diff-selected) PR runs
 *   and skipped/errored plugins never close issues.
 * - A run speaks only for what it tested. An issue of a live check stays open while it was found in
 *   another environment that no later run cleared; one of a source check, in another repository.
 * - A test case's issue closes only when that case itself ran and passed: a skipped case
 *   (no test account, data it may not change) says nothing.
 * - Setup problems (category "env": a test account that couldn't log in, a request that got
 *   no answer) are kept on the run but open no issue: they say nothing about the code.
 */
import { checkInfo, isReadinessId, type RunUpload } from "@qa/shared";
import type { Query } from "../../db/index.js";
import { recordRunUsage, type BillingConfig } from "../../lib/billing.js";

/** Readiness item ids this platform knows (a newer engine may send more); null when none */
const readinessIds = (ids: string[] | undefined) => { const known = [...new Set((ids ?? []).filter(isReadinessId))]; return known.length ? known : null; };
/** What a check exercised, limited to known items; null when nothing */
function readinessCoverage(pr: { status: string; readiness?: Record<string, number> }) {
  if (pr.status !== "passed" && pr.status !== "failed") return null;
  const known = Object.entries(pr.readiness ?? {}).filter(([id, n]) => isReadinessId(id) && n > 0);
  return known.length ? JSON.stringify(Object.fromEntries(known)) : null;
}

/** A cold start is only seen after a pause: this long without VeriQ reaching the environment */
export const COLD_START_IDLE_MS = 10 * 60_000;

/**
 * When the run's cold-start check passed, whether the app had really been idle: no other VeriQ
 * run and no uptime check on the environment in the 10 minutes before. Returns why not, or null.
 * (A cold start that was found counts either way: a slow first request is a problem when warm too.)
 */
async function warmBefore(q: Query, run: RunUpload, runId: string): Promise<string | null> {
  const cold = run.results.find((p) => p.plugin === "cold-start");
  if (!cold || cold.status !== "passed" || !cold.readiness?.["cold-starts"]) return null;
  if (!run.environmentId) return "The run has no environment, so VeriQ can't tell whether the app had been idle";
  const start = new Date(run.startedAt);
  const [last] = await q<{ at: Date | null }>(
    `select greatest(
       (select max(r.started_at + r.duration_ms * interval '1 millisecond') from runs r where r.environment_id = $1 and r.id <> $2 and r.started_at < $3),
       (select max(s.at) from uptime_samples s where s.environment_id = $1 and s.at < $3)) as at`, [run.environmentId, runId, start]);
  if (!last?.at || start.getTime() - last.at.getTime() >= COLD_START_IDLE_MS) return null;
  const minutes = Math.max(0, Math.round((start.getTime() - last.at.getTime()) / 60_000));
  return `VeriQ reached the app ${minutes} minute(s) before this run, so it wasn't idle: a cold start counts after ${COLD_START_IDLE_MS / 60_000} minutes without VeriQ traffic`;
}

export interface IngestResult {
  runId: string;
  status: "passed" | "failed" | "env_error";
  newIssues: number;
  fixedIssues: number;
  reopenedIssues: number;
  findings: number;
  newIssueIds: string[];
  reopenedIssueIds: string[];
}

export async function ingestRun(q: Query, projectId: string, apiKeyId: string | null, run: RunUpload, billing?: BillingConfig): Promise<IngestResult> {
  await recordRunUsage(q, run.durationMs, apiKeyId === null, billing);
  const status = run.gate.envError ? "env_error" : run.gate.passed && !run.results.some((p) => p.status === "errored") ? "passed" : "failed";
  const fullCoverage = run.routesSelected >= run.routesTotal;
  const [r] = await q<{ id: string }>(
    `insert into runs (org_id, project_id, environment_id, api_key_id, suite, source, status, target, started_at, duration_ms, routes_total, routes_selected,
       selection_reason, full_coverage, requests, gate_fail_on, blocking, env_error, git, trigger_type, deployment_id)
     values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) returning id`,
    [
      projectId, run.environmentId ?? null, apiKeyId, run.suite, run.source, status, run.target ?? null, run.startedAt, run.durationMs,
      run.routesTotal, run.routesSelected, run.selectionReason, fullCoverage, run.requests, run.gate.failOn, run.gate.blocking,
      run.gate.envError ?? null, run.git ? JSON.stringify(run.git) : null, run.trigger ?? (run.deploymentId ? "deploy" : null), run.deploymentId ?? null,
    ],
  );
  const runId = r.id;

  let newIssues = 0;
  let reopenedIssues = 0;
  let findingCount = 0;
  const seen = new Set<string>();
  const newIssueIds: string[] = [];
  const reopenedIssueIds: string[] = [];

  const warm = await warmBefore(q, run, runId);
  for (const pr of run.results) {
    // A passing cold-start check on a warm app is a measurement, not evidence of item 19
    const judged = warm && pr.plugin === "cold-start"
      ? { ...pr, readiness: Object.fromEntries(Object.entries(pr.readiness ?? {}).filter(([id]) => id !== "cold-starts")), stats: { ...pr.stats, "not counted": warm } }
      : pr;
    await q(
      "insert into plugin_results (org_id, run_id, plugin, status, reason, duration_ms, stats, finding_count, readiness, pages, answers) values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
      [runId, pr.plugin, pr.status, pr.reason ?? null, pr.durationMs, judged.stats ? JSON.stringify(judged.stats) : null, pr.findings.length, readinessCoverage(judged), pr.pages?.length ? JSON.stringify(pr.pages) : null, pr.answers?.length ? JSON.stringify(pr.answers) : null],
    );
    if (pr.cases?.length) {
      // One statement per check: names, outcomes and tags of every scenario it ran.
      await q(
        `insert into run_cases (org_id, project_id, run_id, plugin, name, status, tags, duration_ms, reason, case_id, case_revision)
         select app_org(), $1, $2, $3, x.name, x.status, coalesce(array(select jsonb_array_elements_text(x.tags)), '{}'), x.ms, x.reason, t.id, case when t.id is null then null else x.revision end
         from jsonb_to_recordset($4::jsonb) as x(name text, status text, tags jsonb, ms integer, reason text, "caseId" uuid, revision integer)
         left join test_cases t on t.id = x."caseId" and t.project_id = $1`,
        [projectId, runId, pr.plugin, JSON.stringify(pr.cases.map((c) => ({ name: c.name, status: c.status, tags: c.tags ?? [], ms: c.ms ?? null, reason: c.reason ?? null, caseId: c.testCase?.id ?? null, revision: c.testCase?.revision ?? null })))],
      );
    }
    for (const f of pr.findings) {
      if (seen.has(f.fingerprint)) continue;
      seen.add(f.fingerprint);
      findingCount++;
      const evidence = { ...f.evidence, veriq: { confidence: f.confidence, cwe: f.cwe, owasp: f.owasp, remediation: f.remediation, flaky: f.flaky ?? false, advisory: f.advisory ?? false } };
      if (f.flaky || f.category === "env") {
        // Keep transient failures and setup problems visible on the run without opening or
        // reopening issues. Their fingerprints remain seen so such a run cannot mark a real issue fixed.
        await q("insert into findings (org_id, run_id, plugin, severity, category, title, detail, target, fingerprint, evidence, known) values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9, false)",
          [runId, f.plugin, f.severity, f.category, f.title, f.detail ?? null, f.target, f.fingerprint, JSON.stringify(evidence)]);
        continue;
      }
      const [issue] = await q<{ id: string; inserted: boolean; reopened: boolean; returned: boolean }>(
        `with prev as (select status, status_until from issues where project_id = $1 and fingerprint = $2)
         insert into issues (org_id, project_id, fingerprint, plugin, severity, category, title, target, status, status_reason, first_seen_run_id, last_seen_run_id)
         values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
         on conflict (project_id, fingerprint) do update set
           severity = excluded.severity, category = excluded.category, title = excluded.title, target = excluded.target,
           last_seen_run_id = excluded.last_seen_run_id, last_seen_at = now(), occurrences = issues.occurrences + 1, updated_at = now(),
           reopened_at = case when issues.status = 'fixed' then now() else issues.reopened_at end,
           fixed_at = case when issues.status = 'fixed' then null else issues.fixed_at end,
           status = case
             when issues.status = 'fixed' then 'open'
             when issues.status = 'archived' then excluded.status
             when issues.status = 'known' and issues.status_until is not null and issues.status_until < current_date then 'open'
             else issues.status end,
           status_reason = case
             when issues.status = 'fixed' then 'Regression: found again after being fixed'
             when issues.status = 'archived' then coalesce(excluded.status_reason, case when issues.plugin = 'test-cases' then 'Found again' else 'Found again after the fresh start' end)
             when issues.status = 'known' and issues.status_until is not null and issues.status_until < current_date then 'Accepted-until date passed'
             else issues.status_reason end
         returning id, (xmax = 0) as inserted,
           (select p.status = 'fixed' or (p.status = 'known' and p.status_until is not null and p.status_until < current_date) from prev p) as reopened,
           (select p.status = 'archived' from prev p) as returned`,
        [projectId, f.fingerprint, f.plugin, f.severity, f.category, f.title, f.target, f.known ? "known" : "open", f.known ? f.known.reason : null, runId],
      );
      // An issue archived by a fresh start and found again is new since the fresh start, not a regression
      if (issue.inserted || issue.returned) { newIssues++; newIssueIds.push(issue.id); }
      else if (issue.reopened) { reopenedIssues++; reopenedIssueIds.push(issue.id); }
      await q(
        "insert into findings (org_id, run_id, issue_id, plugin, severity, category, title, detail, target, fingerprint, evidence, known, readiness) values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        [runId, issue.id, f.plugin, f.severity, f.category, f.title, f.detail ?? null, f.target, f.fingerprint, JSON.stringify(evidence), !!f.known, readinessIds(f.readiness)],
      );
    }
  }

  let fixedIssues = 0;
  const ranPlugins = run.results.filter((p) => p.status === "passed" || p.status === "failed").map((p) => p.plugin);
  if (fullCoverage && !run.gate.envError && ranPlugins.length) {
    // Where a run looked: source checks read a repository, live checks test an environment. Null (a run
    // without either, a deleted environment) is no place of its own, so anything clears it.
    const source = ranPlugins.filter((p) => checkInfo(p).kind === "source");
    const place = (r: string) => `(case when i.plugin = any($5::text[]) then lower(${r}.git->>'repo') else ${r}.environment_id::text end)`;
    const fixed = await q(
      `with this as (select id, environment_id, git from runs where id = $4)
       update issues i set status = 'fixed', status_reason = 'Not found in a full run', updated_at = now(), fixed_at = now()
       where i.project_id = $1 and i.status = 'open' and i.plugin = any($2::text[]) and not (i.fingerprint = any($3::text[]))
         and (i.plugin <> 'test-cases' or i.target in (select 'TC-' || t.number from run_cases rc join test_cases t on t.id = rc.case_id where rc.run_id = $4 and rc.status = 'passed'))
         and not exists (
           select 1 from findings f join runs r on r.id = f.run_id, this
           where f.issue_id = i.id and ${place("r")} is distinct from ${place("this")} and ${place("r")} is not null
             and not exists (
               select 1 from runs later join plugin_results p on p.run_id = later.id and p.plugin = i.plugin and p.status in ('passed', 'failed')
               where later.project_id = $1 and later.created_at > r.created_at and ${place("later")} = ${place("r")} and later.full_coverage and later.env_error is null
                 and (i.plugin <> 'test-cases' or exists (select 1 from run_cases rc join test_cases t on t.id = rc.case_id where rc.run_id = later.id and rc.status = 'passed' and i.target = 'TC-' || t.number))))
       returning i.id`,
      [projectId, ranPlugins, [...seen], runId, source],
    );
    fixedIssues = fixed.length;
  }

  await q("update runs set new_issues = $2, fixed_issues = $3 where id = $1", [runId, newIssues, fixedIssues]);
  return { runId, status, newIssues, fixedIssues, reopenedIssues, findings: findingCount, newIssueIds, reopenedIssueIds };
}
