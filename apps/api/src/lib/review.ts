/**
 * The team's review of findings, read for runs and for the accuracy page
 * (packages/shared/src/review.ts has the rules).
 */
import { BETA_CHECKS, checkGate, checkInfo, checkTier, gateSuggestion, noiseRate, type CheckGate, type Decisions, type Verdict } from "@qa/shared";
import type { Query } from "../db/index.js";

/** Most decisions a run receives; projects with more ignored issues have bigger problems */
const MAX_DECISIONS = 50_000;

/** Issues accepted for now (not past their date) or ignored, and the checks made blocking or advisory */
export async function loadDecisions(q: Query, projectId: string): Promise<Decisions> {
  const issues = await q<{ fingerprint: string; status: "known" | "ignored"; reason: string | null; until: string | null; verdict: Verdict | null }>(
    `select fingerprint, status, status_reason as reason, to_char(status_until, 'YYYY-MM-DD') as until, verdict from issues
     where project_id = $1 and (status = 'ignored' or (status = 'known' and (status_until is null or status_until >= current_date)))
     order by fingerprint limit $2`,
    [projectId, MAX_DECISIONS],
  );
  return { issues, checks: await checkSettings(q, projectId) };
}

export async function checkSettings(q: Query, projectId: string): Promise<Record<string, CheckGate>> {
  const rows = await q<{ plugin: string; gate: CheckGate }>("select plugin, gate from check_settings where project_id = $1", [projectId]);
  return Object.fromEntries(rows.map((r) => [r.plugin, r.gate]));
}

export interface CheckAccuracy {
  plugin: string;
  name: string;
  tier: "stable" | "beta";
  betaReason: string | null;
  /** The project's choice on the dashboard, or null (the tier decides) */
  setting: CheckGate | null;
  /** What runs use unless the repository's qa.config.ts says otherwise */
  gate: CheckGate;
  issues: number;
  /** Open or accepted, and not reviewed yet */
  unreviewed: number;
  confirmed: number;
  falsePositive: number;
  notApplicable: number;
  /** Share of reviewed issues that weren't real problems; null with none reviewed */
  noise: number | null;
  /** What the reviews suggest: make it blocking, make it advisory, or nothing */
  suggestion: "block" | "advise" | null;
}

/** Every check the project ran in the last 90 days, has issues from, or has a setting for */
export async function computeAccuracy(q: Query, projectId: string): Promise<CheckAccuracy[]> {
  const counts = await q<{ plugin: string; issues: number; unreviewed: number; confirmed: number; false_positive: number; not_applicable: number }>(
    `select plugin, count(*)::int as issues,
       count(*) filter (where verdict is null and status in ('open', 'known'))::int as unreviewed,
       count(*) filter (where verdict = 'confirmed')::int as confirmed,
       count(*) filter (where verdict = 'false_positive')::int as false_positive,
       count(*) filter (where verdict = 'not_applicable')::int as not_applicable
     from issues where project_id = $1 group by plugin`,
    [projectId],
  );
  const ran = await q<{ plugin: string }>(
    `select distinct pr.plugin from plugin_results pr join runs r on r.id = pr.run_id
     where r.project_id = $1 and r.created_at > now() - interval '90 days' and pr.status in ('passed', 'failed')`,
    [projectId],
  );
  const settings = await checkSettings(q, projectId);
  const byPlugin = new Map(counts.map((c) => [c.plugin, c]));
  const plugins = [...new Set([...counts.map((c) => c.plugin), ...ran.map((r) => r.plugin), ...Object.keys(settings)])];
  return plugins
    .map((plugin) => {
      const c = byPlugin.get(plugin);
      const review = { confirmed: c?.confirmed ?? 0, falsePositive: c?.false_positive ?? 0, notApplicable: c?.not_applicable ?? 0 };
      const gate = checkGate(plugin, undefined, settings);
      return {
        plugin,
        name: checkInfo(plugin).name,
        tier: checkTier(plugin),
        betaReason: Object.hasOwn(BETA_CHECKS, plugin) ? BETA_CHECKS[plugin] : null,
        setting: settings[plugin] ?? null,
        gate,
        issues: c?.issues ?? 0,
        unreviewed: c?.unreviewed ?? 0,
        ...review,
        noise: noiseRate(review),
        suggestion: gateSuggestion(gate, review),
      };
    })
    .sort((a, b) => b.unreviewed - a.unreviewed || (b.noise ?? -1) - (a.noise ?? -1) || a.name.localeCompare(b.name));
}
