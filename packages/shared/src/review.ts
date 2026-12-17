/**
 * How the team's review of findings feeds back into VeriQ:
 *
 * - A person marks an issue as a real problem, a false positive or not applicable. These
 *   verdicts measure how accurate each check is.
 * - Checks still in beta report their findings without failing the gate. A project can make
 *   any check blocking or advisory: in qa.config.ts (gate.blocking / gate.advisory), or on the
 *   dashboard. The config file wins, then the dashboard, then the check's tier.
 * - Before the gate, a run applies the issues the team accepted or ignored on the dashboard,
 *   so a false positive marked once doesn't fail the next pull request.
 */
import { z } from "zod";

export const VERDICTS = ["confirmed", "false_positive", "not_applicable"] as const;
export const VerdictSchema = z.enum(VERDICTS);
export type Verdict = z.infer<typeof VerdictSchema>;
export const VERDICT_LABELS: Readonly<Record<Verdict, string>> = {
  confirmed: "Real problem",
  false_positive: "False positive",
  not_applicable: "Not applicable",
};

export const CHECK_GATES = ["blocking", "advisory"] as const;
export const CheckGateSchema = z.enum(CHECK_GATES);
export type CheckGate = z.infer<typeof CheckGateSchema>;

/**
 * Checks in beta, with why. Their findings are reported, open issues and count in reports, but
 * don't fail the gate until reviews show they are accurate (or the project makes them blocking).
 * They read code patterns or infer from names, and haven't been measured on customer projects yet.
 */
export const BETA_CHECKS: Readonly<Record<string, string>> = {
  "outbound-calls": "Reads calls to other services from code patterns; not yet measured on customer projects.",
  "cron-monitoring": "Finds scheduled jobs and their monitors from code patterns; not yet measured on customer projects.",
  "error-tracking": "Reads the error tracker's setup from code patterns; not yet measured on customer projects.",
  "structured-logs": "Reads the logger's setup from code patterns; not yet measured on customer projects.",
  "least-privilege": "Reads permission grants from infrastructure files; not yet measured on customer projects.",
  "infra-code": "Compares deploy steps with infrastructure files by pattern; not yet measured on customer projects.",
  "release-hygiene": "Compares versions, tags and changelogs by pattern; not yet measured on customer projects.",
  "privacy-rights": "An estimate from route and handler names; not yet measured on customer projects.",
  "row-locking": "Reads balance updates from code patterns; not yet measured on customer projects.",
  "db-schema": "Infers references from column names; not yet measured on customer projects.",
};

export type CheckTier = "stable" | "beta";
export const checkTier = (plugin: string): CheckTier => (Object.hasOwn(BETA_CHECKS, plugin) ? "beta" : "stable");

/** A project's own choice in qa.config.ts */
export interface GatePolicy { blocking?: string[]; advisory?: string[] }

/** Whether a check's findings can fail the gate: the config file first, then the dashboard, then the tier */
export function checkGate(plugin: string, config?: GatePolicy, dashboard?: Readonly<Record<string, CheckGate>>): CheckGate {
  if (config?.blocking?.includes(plugin)) return "blocking";
  if (config?.advisory?.includes(plugin)) return "advisory";
  const set = dashboard && Object.hasOwn(dashboard, plugin) ? dashboard[plugin] : undefined;
  if (set) return set;
  return checkTier(plugin) === "beta" ? "advisory" : "blocking";
}

// ─── Platform → runs: the team's decisions ───────────────────────────────────

const PluginName = z.string().min(1).max(100);
export const DecisionsSchema = z.object({
  /** Issues accepted for now (known) or ignored, with the reason a person gave */
  issues: z.array(z.object({
    fingerprint: z.string().min(6).max(64),
    status: z.enum(["known", "ignored"]),
    reason: z.string().max(1000).nullable(),
    until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    verdict: VerdictSchema.nullable(),
  })).max(50_000),
  /** Checks the project made blocking or advisory on the dashboard */
  checks: z.record(PluginName, CheckGateSchema),
});
export type Decisions = z.infer<typeof DecisionsSchema>;

/** The engine's known-issue entries for the team's decisions (same shape as qa-known-issues.json) */
export function knownFromDecisions(d: Decisions): Array<{ fingerprint: string; title: string; reason: string; until?: string }> {
  return d.issues.map((i) => {
    const why = i.reason?.trim() || "no reason given";
    const label = i.status === "known" ? "Accepted in VeriQ"
      : i.verdict === "false_positive" ? "False positive (marked in VeriQ)"
      : i.verdict === "not_applicable" ? "Not applicable (marked in VeriQ)"
      : "Ignored in VeriQ";
    return { fingerprint: i.fingerprint, title: label, reason: `${label}: ${why}`, ...(i.status === "known" && i.until ? { until: i.until } : {}) };
  });
}

// ─── Accuracy ────────────────────────────────────────────────────────────────

/** When the reviews of a check are enough to suggest a change of gate */
export const ACCURACY_RULES = {
  /** An advisory check may block once this many of its issues are reviewed… */
  promoteMinReviewed: 10,
  /** …and at most this share of them were false positives or not applicable */
  promoteMaxNoise: 0.05,
  /** A blocking check is suggested advisory once this many are reviewed… */
  demoteMinReviewed: 5,
  /** …and more than this share were noise */
  demoteMinNoise: 0.2,
} as const;

export interface CheckReview { confirmed: number; falsePositive: number; notApplicable: number }

/** Share of reviewed issues that were not real problems; null with nothing reviewed */
export function noiseRate(r: CheckReview): number | null {
  const reviewed = r.confirmed + r.falsePositive + r.notApplicable;
  return reviewed ? (r.falsePositive + r.notApplicable) / reviewed : null;
}

/** "block" or "advise" when the reviews say the check's current gate is wrong, else null */
export function gateSuggestion(gate: CheckGate, r: CheckReview): "block" | "advise" | null {
  const reviewed = r.confirmed + r.falsePositive + r.notApplicable;
  const noise = noiseRate(r);
  if (noise === null) return null;
  if (gate === "advisory" && reviewed >= ACCURACY_RULES.promoteMinReviewed && noise <= ACCURACY_RULES.promoteMaxNoise) return "block";
  if (gate === "blocking" && reviewed >= ACCURACY_RULES.demoteMinReviewed && noise > ACCURACY_RULES.demoteMinNoise) return "advise";
  return null;
}
