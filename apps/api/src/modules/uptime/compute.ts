/**
 * Uptime of monitored environments, from the monitor's own checks only:
 *
 *  - availability over a window = answered checks (up or slow) / checks that said up or down.
 *    Unchecked time and 4xx answers ("error": a wrong path) count as neither.
 *  - coverage = checks made / checks expected in the window since the monitor began, so 100%
 *    over two checks is shown as two checks, not as a week of uptime.
 *  - readiness (item 36) needs READINESS_UPTIME_DAYS of checks at READINESS_UPTIME_COVERAGE.
 */
import type { Query } from "../../db/index.js";

export const READINESS_UPTIME_DAYS = 7;
export const READINESS_UPTIME_COVERAGE = 80;
const HOUR = 3_600_000, DAY = 24 * HOUR;

export interface Window { hours: number; checks: number; up: number; slow: number; down: number; errors: number; availability: number | null; coverage: number }
export interface MonitorStatus {
  environmentId: string; environmentName: string; url: string | null; verified: boolean;
  monitor: null | {
    enabled: boolean; path: string; intervalSeconds: number; slowMs: number; targetPercent: number;
    lastCheckedAt: string | null; lastOutcome: string | null; lastReason: string | null; createdAt: string;
    windows: { day: Window; week: Window; month: Window };
    latency: { p50: number | null; p95: number | null };
    days: Array<{ day: string; availability: number | null; checks: number; down: number }>;
    recent: Array<{ at: string; outcome: string; ms: number | null; status: number | null }>;
    incidents: Array<{ id: string; startedAt: string; endedAt: string | null; minutes: number; cause: string }>;
    openIncident: { startedAt: string; cause: string } | null;
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

async function window(q: Query, envId: string, hours: number, intervalSeconds: number, since: Date, now: Date): Promise<Window> {
  const from = new Date(Math.max(now.getTime() - hours * HOUR, since.getTime()));
  const [c] = await q<{ up: string; slow: string; down: string; errors: string }>(
    `select count(*) filter (where outcome = 'up') as up, count(*) filter (where outcome = 'slow') as slow,
       count(*) filter (where outcome = 'down') as down, count(*) filter (where outcome = 'error') as errors
     from uptime_samples where environment_id = $1 and at > $2 and at <= $3`, [envId, from, now]);
  const up = Number(c.up), slow = Number(c.slow), down = Number(c.down), errors = Number(c.errors);
  const checks = up + slow + down + errors, counted = up + slow + down;
  const expected = Math.max(1, Math.floor((now.getTime() - from.getTime()) / 1000 / intervalSeconds));
  return { hours, checks, up, slow, down, errors, availability: counted ? round(((up + slow) / counted) * 100) : null, coverage: Math.min(100, Math.round((checks / expected) * 100)) };
}

export async function uptimeStatus(q: Query, projectId: string, environmentId: string | null, now = new Date()): Promise<MonitorStatus[]> {
  const envs = await q<{ id: string; name: string; api_base_url: string | null; web_apps: Array<{ baseUrl: string }> | null; verified_at: Date | null }>(
    "select id, name, api_base_url, web_apps, verified_at from environments where project_id = $1 and ($2::uuid is null or id = $2) order by created_at", [projectId, environmentId]);
  const out: MonitorStatus[] = [];
  for (const e of envs) {
    const base = e.api_base_url ?? e.web_apps?.[0]?.baseUrl ?? null;
    const [m] = await q<{ enabled: boolean; path: string; interval_seconds: number; slow_ms: number; target_percent: string; last_checked_at: Date | null; last_outcome: string | null; last_reason: string | null; created_at: Date }>(
      "select enabled, path, interval_seconds, slow_ms, target_percent, last_checked_at, last_outcome, last_reason, created_at from uptime_monitors where environment_id = $1", [e.id]);
    const url = base ? base.replace(/\/+$/, "") + (m?.path ?? "/") : null;
    if (!m) { out.push({ environmentId: e.id, environmentName: e.name, url, verified: !!e.verified_at, monitor: null }); continue; }
    const iv = m.interval_seconds;
    const [day, week, month] = await Promise.all([24, 24 * 7, 24 * 30].map((h) => window(q, e.id, h, iv, m.created_at, now)));
    const [lat] = await q<{ p50: number | null; p95: number | null }>(
      `select percentile_cont(0.5) within group (order by ms) as p50, percentile_cont(0.95) within group (order by ms) as p95
       from uptime_samples where environment_id = $1 and at > $2 and outcome in ('up', 'slow') and ms is not null`, [e.id, new Date(now.getTime() - DAY)]);
    const days = await q<{ day: Date; up: string; down: string; checks: string }>(
      `select date_trunc('day', at) as day, count(*) filter (where outcome in ('up', 'slow')) as up, count(*) filter (where outcome = 'down') as down, count(*) as checks
       from uptime_samples where environment_id = $1 and at > $2 group by 1 order by 1`, [e.id, new Date(now.getTime() - 30 * DAY)]);
    const recent = await q<{ at: Date; outcome: string; ms: number | null; status: number | null }>(
      "select at, outcome, ms, status from uptime_samples where environment_id = $1 order by at desc limit 60", [e.id]);
    const incidents = await q<{ id: string; started_at: Date; ended_at: Date | null; cause: string }>(
      "select id, started_at, ended_at, cause from uptime_incidents where environment_id = $1 order by started_at desc limit 10", [e.id]);
    const open = incidents.find((i) => !i.ended_at);
    out.push({
      environmentId: e.id, environmentName: e.name, url, verified: !!e.verified_at,
      monitor: {
        enabled: m.enabled, path: m.path, intervalSeconds: iv, slowMs: m.slow_ms, targetPercent: Number(m.target_percent),
        lastCheckedAt: m.last_checked_at?.toISOString() ?? null, lastOutcome: m.last_outcome, lastReason: m.last_reason, createdAt: m.created_at.toISOString(),
        windows: { day, week, month },
        latency: { p50: lat?.p50 == null ? null : Math.round(Number(lat.p50)), p95: lat?.p95 == null ? null : Math.round(Number(lat.p95)) },
        days: days.map((d) => { const up = Number(d.up), down = Number(d.down); return { day: d.day.toISOString().slice(0, 10), checks: Number(d.checks), down, availability: up + down ? round((up / (up + down)) * 100) : null }; }),
        recent: recent.reverse().map((r) => ({ at: r.at.toISOString(), outcome: r.outcome, ms: r.ms, status: r.status })),
        incidents: incidents.map((i) => ({ id: i.id, startedAt: i.started_at.toISOString(), endedAt: i.ended_at?.toISOString() ?? null, cause: i.cause, minutes: Math.max(1, Math.round(((i.ended_at ?? now).getTime() - i.started_at.getTime()) / 60_000)) })),
        openIncident: open ? { startedAt: open.started_at.toISOString(), cause: open.cause } : null,
      },
    });
  }
  return out;
}

/** Item 36 from the monitors in scope: verified, issue, or not tested (with why) */
export function uptimeReadiness(list: MonitorStatus[]): { status: "verified" | "issue" | "not_tested"; at: string | null; checks: number; problems: Array<{ title: string; severity: string }>; reason: string } {
  const on = list.filter((s) => s.monitor?.enabled);
  if (!on.length) return { status: "not_tested", at: null, checks: 0, problems: [], reason: "No environment is monitored: turn the monitor on in the Uptime tab" };
  const problems: Array<{ title: string; severity: string }> = [];
  let qualified = 0, checks = 0, at: string | null = null;
  for (const s of on) {
    const m = s.monitor!, w = m.windows.week;
    if (m.openIncident) problems.push({ title: `${s.environmentName} is down since ${m.openIncident.startedAt.slice(0, 16).replace("T", " ")} UTC: ${m.openIncident.cause}`, severity: "critical" });
    const ageDays = (Date.parse(m.lastCheckedAt ?? m.createdAt) - Date.parse(m.createdAt)) / DAY;
    if (ageDays < READINESS_UPTIME_DAYS - 0.01 || w.coverage < READINESS_UPTIME_COVERAGE || w.availability === null) continue;
    qualified++; checks += w.checks;
    if (!at || (m.lastCheckedAt && m.lastCheckedAt > at)) at = m.lastCheckedAt;
    if (w.availability < m.targetPercent) problems.push({ title: `${s.environmentName}: ${w.availability}% available over 7 days (target ${m.targetPercent}%)`, severity: "high" });
  }
  if (problems.length) return { status: "issue", at, checks, problems, reason: "" };
  if (!qualified) return { status: "not_tested", at: null, checks: 0, problems: [], reason: `Needs ${READINESS_UPTIME_DAYS} days of checks with at least ${READINESS_UPTIME_COVERAGE}% coverage` };
  return { status: "verified", at, checks, problems: [], reason: "" };
}

/**
 * Uptime of each monitored environment over a report's period, for clients: availability from
 * checks in the period, how much of it was checked, and its incidents. No URLs.
 */
export async function uptimeForPeriod(q: Query, projectIds: string[], from: Date, to: Date) {
  if (!projectIds.length) return [];
  const rows = await q<{ project: string; environment: string; environment_id: string; target_percent: string; interval_seconds: number; created_at: Date; up: string; down: string; checks: string }>(
    `select p.name as project, e.name as environment, e.id as environment_id, m.target_percent, m.interval_seconds, m.created_at,
       count(s.*) filter (where s.outcome in ('up', 'slow')) as up, count(s.*) filter (where s.outcome = 'down') as down, count(s.*) as checks
     from uptime_monitors m join environments e on e.id = m.environment_id join projects p on p.id = m.project_id
     left join uptime_samples s on s.environment_id = m.environment_id and s.at > $2 and s.at <= $3
     where m.project_id = any($1::uuid[]) group by p.name, e.name, e.id, m.target_percent, m.interval_seconds, m.created_at order by p.name, e.name`,
    [projectIds, from, to]);
  const out = [];
  for (const r of rows) {
    const up = Number(r.up), down = Number(r.down), checks = Number(r.checks);
    const start = Math.max(from.getTime(), r.created_at.getTime());
    const expected = Math.max(1, Math.floor((to.getTime() - start) / 1000 / r.interval_seconds));
    const [inc] = await q<{ n: string; minutes: string | null }>(
      `select count(*) as n, sum(extract(epoch from (least(coalesce(ended_at, $3), $3) - greatest(started_at, $2))) / 60) as minutes
       from uptime_incidents where environment_id = $1 and started_at <= $3 and coalesce(ended_at, $3) >= $2`, [r.environment_id, from, to]);
    out.push({
      project: r.project, environment: r.environment, targetPercent: Number(r.target_percent),
      availability: up + down ? round((up / (up + down)) * 100) : null, checks, coverage: Math.min(100, Math.round((checks / expected) * 100)),
      incidents: Number(inc.n), downMinutes: Math.round(Number(inc.minutes ?? 0)),
    });
  }
  return out;
}
