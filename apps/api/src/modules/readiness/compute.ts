/**
 * The production-readiness status of a project's items (packages/shared/src/readiness.ts), from
 * evidence only:
 *
 *  - A VeriQ-checked item is verified when the latest result of a check that exercised it (in a
 *    run that tested the code, within READINESS_EVIDENCE_DAYS) found nothing about it. Each check
 *    counts with its own latest result, so an old pass of one check cannot hide a newer problem
 *    found by another.
 *  - Problems are findings of those results tagged with the item: open ones make it "issue";
 *    accepted or ignored ones make it "accepted".
 *  - Team items, and scenario items without a passing tagged test, take the team's mark; a
 *    "done" mark expires after READINESS_CONFIRM_DAYS. Any item can be marked not applicable.
 *  - CI, staging and tested pull requests are verified from VeriQ's own records.
 *  - A project's fresh start: evidence from before it doesn't count.
 *  - Only items that apply to the project are listed: a web frontend doesn't get database items,
 *    an API without dashboards doesn't get accessibility (packages/shared readinessSide). An
 *    item of the other side still shows when a run tested it or the team confirmed it.
 */
import {
  CHECKS, READINESS, READINESS_CONFIRM_DAYS, READINESS_EVIDENCE_DAYS, appliesTo, checksFor, isLoopbackUrl, projectSides, readinessSide,
  type ProjectSide, type ReadinessItem, type ReadinessSide, type ReadinessStatus,
} from "@qa/shared";
import type { Query } from "../../db/index.js";
import { uptimeReadiness, uptimeStatus } from "../uptime/compute.js";

const DAY = 86_400_000;
const LIVE_CHECKS = Object.entries(CHECKS).filter(([, c]) => c.kind === "live").map(([id]) => id);

/** runId: null for evidence that isn't a run (the uptime monitor's checks) */
export interface ReadinessEvidence { runId: string | null; at: string; checks: Array<{ check: string; tests: number }> }
export interface ReadinessMark { state: "done" | "not_applicable"; note: string; evidenceUrl: string | null; by: string | null; at: string; expiresAt: string | null }
export interface ReadinessRow {
  id: string; n: number; area: ReadinessItem["area"]; title: string; what: string; mode: ReadinessItem["mode"]; limit: string | null;
  /** The kind of project the item is about */
  side: ReadinessSide;
  /** The checks that can verify it on this project */
  checks: string[]; status: ReadinessStatus;
  /** Why an item VeriQ checks isn't tested yet, when it's not just "no run yet" */
  reason?: string;
  evidence: ReadinessEvidence | null;
  problems: Array<{ issueId: string | null; title: string; severity: string; accepted: boolean }>;
  mark: ReadinessMark | null;
}

interface Latest { plugin: string; readiness: Record<string, number>; run_id: string; at: Date }

export async function computeReadiness(q: Query, projectId: string, environmentId: string | null, asOf = new Date()) {
  // What the project is (its stack, and whether an environment lists dashboards), and since when it counts its runs
  const [project] = await q<{ stack: string; web_apps: boolean; counted_from: Date | null }>(
    `select p.stack, p.counted_from, exists (select 1 from environments e where e.project_id = p.id and jsonb_array_length(e.web_apps) > 0) as web_apps from projects p where p.id = $1`, [projectId]);
  const sides: ProjectSide[] = projectSides(project?.stack, { webApps: project?.web_apps });
  // Evidence counts for 30 days, and never from before a fresh start
  const window = new Date(asOf.getTime() - READINESS_EVIDENCE_DAYS * DAY);
  const since = project?.counted_from && project.counted_from > window ? project.counted_from : window;
  const envFilter = "($4::uuid is null or r.environment_id = $4 or r.environment_id is null)";
  const args = [projectId, since, asOf, environmentId];

  // The latest result of every check that exercised something, in runs that tested the code
  const latest = await q<Latest>(
    `select distinct on (pr.plugin) pr.plugin, pr.readiness, r.id as run_id, r.created_at as at
     from plugin_results pr join runs r on r.id = pr.run_id
     where r.project_id = $1 and r.created_at >= $2 and r.created_at <= $3 and r.status <> 'env_error' and ${envFilter}
       and pr.readiness is not null
     order by pr.plugin, r.created_at desc`,
    args,
  );
  const problems = latest.length ? await q<{ run_id: string; plugin: string; readiness: string[]; title: string; severity: string; issue_id: string | null; known: boolean; issue_status: string | null }>(
    `select f.run_id, f.plugin, f.readiness, f.title, f.severity, f.issue_id, f.known, i.status as issue_status
     from findings f left join issues i on i.id = f.issue_id
     where f.run_id = any($1::uuid[]) and f.readiness is not null`,
    [[...new Set(latest.map((l) => l.run_id))]],
  ) : [];
  const own = new Set(latest.map((l) => `${l.run_id}:${l.plugin}`));

  // VeriQ's own records: CI runs, a tested non-local environment, pull requests tested running
  const [ci] = await q<{ id: string; at: Date }>(
    `select r.id, r.created_at as at from runs r where r.project_id = $1 and r.created_at >= $2 and r.created_at <= $3 and ${envFilter}
     and r.source = 'ci' and r.status <> 'env_error' order by r.created_at desc limit 1`, args);
  const envs = await q<{ id: string; api_base_url: string | null; web_apps: Array<{ baseUrl: string }> | null }>(
    "select id, api_base_url, web_apps from environments where project_id = $1 and ($2::uuid is null or id = $2)", [projectId, environmentId]);
  const servers = envs.filter((e) => ![e.api_base_url, ...(e.web_apps ?? []).map((w) => w.baseUrl)].some((u) => isLoopbackUrl(u))).map((e) => e.id);
  const [staging] = servers.length ? await q<{ id: string; at: Date }>(
    `select r.id, r.created_at as at from runs r where r.project_id = $1 and r.created_at >= $2 and r.created_at <= $3
     and r.environment_id = any($4::uuid[]) and r.status <> 'env_error' order by r.created_at desc limit 1`, [projectId, since, asOf, servers]) : [];
  const [prLive] = await q<{ id: string; at: Date }>(
    `select r.id, r.created_at as at from runs r where r.project_id = $1 and r.created_at >= $2 and r.created_at <= $3 and ${envFilter}
     and r.trigger_type = 'pr' and r.status <> 'env_error'
     and exists (select 1 from plugin_results p where p.run_id = r.id and p.status in ('passed', 'failed') and p.plugin = any($5::text[]))
     order by r.created_at desc limit 1`, [...args, LIVE_CHECKS]);
  const platform: Record<string, { id: string; at: Date } | undefined> = { "platform:ci": ci, "platform:staging": staging, "platform:pr-live": prLive };
  // The uptime monitor's last 7 days, as of now (monitoring is continuous, not a run)
  const uptime = uptimeReadiness(await uptimeStatus(q, projectId, environmentId, asOf));

  const marks = new Map((await q<{ item: string; state: "done" | "not_applicable"; note: string; evidence_url: string | null; by: string | null; marked_at: Date; expires_at: Date | null }>(
    `select m.item, m.state, m.note, m.evidence_url, u.name as by, m.marked_at, m.expires_at
     from readiness_marks m left join users u on u.id = m.marked_by where m.project_id = $1`, [projectId],
  )).map((m) => [m.item, m]));

  const all: ReadinessRow[] = READINESS.map((item) => {
    const m = marks.get(item.id);
    const mark: ReadinessMark | null = m ? { state: m.state, note: m.note, evidenceUrl: m.evidence_url, by: m.by, at: m.marked_at.toISOString(), expiresAt: m.expires_at?.toISOString() ?? null } : null;
    const base = { id: item.id, n: item.n, area: item.area, title: item.title, what: item.what, mode: item.mode, limit: item.limit ?? null, side: readinessSide(item.id), checks: checksFor(item, sides), mark };
    if (m?.state === "not_applicable") return { ...base, status: "not_applicable", evidence: null, problems: [] };

    // Evidence: platform records, or the latest result of each check that exercised the item
    const platformCheck = item.checks.find((c) => c.startsWith("platform:"));
    if (platformCheck === "platform:uptime") {
      return { ...base, status: uptime.status, reason: uptime.reason || undefined, problems: uptime.problems.map((p) => ({ issueId: null, title: p.title, severity: p.severity, accepted: false })),
        evidence: uptime.at ? { runId: null, at: uptime.at, checks: [{ check: "platform:uptime", tests: uptime.checks }] } : null };
    }
    if (platformCheck) {
      const run = platform[platformCheck];
      return { ...base, status: run ? "verified" : "not_tested", problems: [],
        evidence: run ? { runId: run.id, at: run.at.toISOString(), checks: [{ check: platformCheck, tests: 1 }] } : null };
    }
    const covering = latest.filter((l) => (l.readiness[item.id] ?? 0) > 0);
    const found = problems.filter((p) => own.has(`${p.run_id}:${p.plugin}`) && p.readiness.includes(item.id) && covering.some((c) => c.run_id === p.run_id && c.plugin === p.plugin));
    if (covering.length) {
      const newest = covering.reduce((a, b) => (b.at > a.at ? b : a));
      const evidence = { runId: newest.run_id, at: newest.at.toISOString(), checks: covering.map((c) => ({ check: c.plugin, tests: c.readiness[item.id] })) };
      const list = found.slice(0, 5).map((p) => ({ issueId: p.issue_id, title: p.title, severity: p.severity, accepted: p.known || p.issue_status === "known" || p.issue_status === "ignored" }));
      const open = found.some((p) => !(p.known || p.issue_status === "known" || p.issue_status === "ignored"));
      return { ...base, status: open ? "issue" : found.length ? "accepted" : "verified", evidence, problems: list };
    }
    if (item.mode === "auto") return { ...base, status: "not_tested", evidence: null, problems: [] };
    // Scenario and team items without test evidence: the team's confirmation
    if (m?.state === "done") return { ...base, status: m.expires_at && m.expires_at < asOf ? "expired" : "confirmed", evidence: null, problems: [] };
    return { ...base, status: "needs_evidence", evidence: null, problems: [] };
  });
  // Items of another kind of project are left out, unless a run tested one or the team confirmed it
  const items = all.filter((i) => appliesTo(i.side, sides) || i.evidence !== null || i.mark?.state === "done");

  const checklist = items.filter((i) => i.n > 0);
  const count = (list: ReadinessRow[], s: ReadinessStatus) => list.filter((i) => i.status === s).length;
  const applicable = checklist.filter((i) => i.status !== "not_applicable").length;
  return {
    asOf: asOf.toISOString(),
    environmentId,
    /** The project's stack, the kinds of project it is, and how many catalog items don't apply */
    scope: { stack: project?.stack ?? null, sides, hidden: { checklist: all.filter((i) => i.n > 0).length - checklist.length, beyond: all.filter((i) => i.n === 0).length - items.filter((i) => i.n === 0).length } },
    summary: {
      total: checklist.length, applicable,
      verified: count(checklist, "verified"), confirmed: count(checklist, "confirmed"),
      issues: count(checklist, "issue"), accepted: count(checklist, "accepted"),
      notApplicable: count(checklist, "not_applicable"), notTested: count(checklist, "not_tested"),
      needsEvidence: count(checklist, "needs_evidence"), expired: count(checklist, "expired"),
      // Share of applicable items shown to be in place: by VeriQ's tests or the team's confirmation
      ready: applicable ? Math.round(((count(checklist, "verified") + count(checklist, "confirmed")) / applicable) * 100) : 0,
      beyond: { verified: count(items.filter((i) => i.n === 0), "verified"), issues: count(items.filter((i) => i.n === 0), "issue") },
    },
    items,
  };
}
export type Readiness = Awaited<ReturnType<typeof computeReadiness>>;
export const confirmExpiry = (from = new Date()) => new Date(from.getTime() + READINESS_CONFIRM_DAYS * DAY);
