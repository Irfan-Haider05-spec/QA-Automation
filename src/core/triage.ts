import crypto from "node:crypto";
import fs from "node:fs";
import type { Finding, PluginResult, Severity } from "./types.js";
import { severityRank } from "./types.js";
import type { CheckGate } from "@qa/shared";

/**
 * Deterministic triage: stable fingerprints, dedupe, known-issue lookup.
 * The fingerprint ignores volatile parts (ids, numbers, timings) so the same
 * bug keeps the same fingerprint across runs.
 */

const normalise = (s: string) =>
  s
    .toLowerCase()
    .replace(/[0-9a-f]{24}/g, "<id>")
    .replace(/\b\d+(\.\d+)?\s*ms\b/g, "<ms>")
    .replace(/\b\d+\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();

export const fingerprintOf = (f: Finding) =>
  crypto
    .createHash("sha1")
    // A plugin-supplied key is the problem's exact identity and is used verbatim. Findings
    // without one keep the fingerprints they always had.
    .update([f.plugin, normalise(f.title), normalise(f.target), ...(f.key ? [f.key] : [])].join("|"))
    .digest("hex")
    .slice(0, 12);

const MERGED_LISTED = 20;

export interface KnownIssue {
  fingerprint: string;
  title: string;
  reason: string;
  since?: string;
  /** Optional ISO date after which the issue blocks again */
  until?: string;
}

export function loadKnownIssues(file: string): KnownIssue[] {
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return Array.isArray(data) ? data : data.issues ?? [];
}

export function triage(results: PluginResult[], known: KnownIssue[]) {
  const byFp = new Map(known.map((k) => [k.fingerprint, k]));
  const today = new Date().toISOString().slice(0, 10);
  for (const r of results) {
    const seen = new Map<string, { kept: Finding; merged: string[] }>();
    r.findings = r.findings.filter((f) => {
      f.fingerprint = fingerprintOf(f);
      const prior = seen.get(f.fingerprint);
      if (prior) {
        // An exact repeat is dropped. A different problem that happens to share the
        // fingerprint must never disappear silently or lower the gate: the kept finding
        // takes the higher severity and lists what was merged into it.
        if (severityRank(f.severity) < severityRank(prior.kept.severity)) prior.kept.severity = f.severity;
        if (prior.kept.flaky && !f.flaky) delete prior.kept.flaky;
        if ((f.detail ?? "") !== (prior.kept.detail ?? "")) prior.merged.push((f.detail ?? f.title).split("\n")[0].slice(0, 300));
        return false;
      }
      seen.set(f.fingerprint, { kept: f, merged: [] });
      const k = byFp.get(f.fingerprint);
      if (k && (!k.until || k.until >= today)) f.known = { reason: k.reason, since: k.since };
      return true;
    });
    for (const { kept, merged } of seen.values()) {
      if (!merged.length) continue;
      const listed = merged.slice(0, MERGED_LISTED).map((m) => `- ${m}`).join("\n");
      kept.detail = `${kept.detail ?? ""}\n\n${merged.length} more finding(s) with the same title and target were merged here:\n${listed}${merged.length > MERGED_LISTED ? `\n…and ${merged.length - MERGED_LISTED} more` : ""}`.trim();
    }
  }
  return results;
}

/**
 * Findings of category "env" are problems with the test setup, not with the code: a test
 * account that couldn't log in, a request that got no answer. At the gate level they make the
 * run an environment problem (`setup`) instead of blocking findings: the code was not tested.
 */
export function gate(results: PluginResult[], failOn: Severity, gateOf: (plugin: string) => CheckGate = () => "blocking") {
  const all = results.flatMap((r) => r.findings);
  // Findings of advisory checks (beta, or made advisory by the project) are reported, not counted.
  // Known findings are accepted already; setup problems say the code wasn't tested, whatever the check.
  for (const f of all) {
    if (!f.known && f.category !== "env" && (gateOf(f.plugin) === "advisory" || f.gate === "advisory")) f.advisory = true;
    else delete f.advisory;
  }
  const atGate = all.filter((f) => !f.known && !f.flaky && severityRank(f.severity) <= severityRank(failOn));
  const blocking = atGate.filter((f) => f.category !== "env" && !f.advisory);
  const advisory = atGate.filter((f) => f.advisory);
  const setup = atGate.filter((f) => f.category === "env");
  return { all, blocking, advisory, setup, errors: results.filter((r) => r.status === "errored"), newFindings: all.filter((f) => !f.known) };
}

/** Local known issues first; the team's dashboard decisions add the fingerprints the file doesn't have */
export function mergeKnown(local: KnownIssue[], fromPlatform: KnownIssue[]): KnownIssue[] {
  const seen = new Set(local.map((k) => k.fingerprint));
  return [...local, ...fromPlatform.filter((k) => !seen.has(k.fingerprint))];
}

/** Write every current finding into the known-issues file (used once when adopting the agent) */
export function writeBaseline(file: string, results: PluginResult[], existing: KnownIssue[], skip: ReadonlySet<string> = new Set()) {
  const map = new Map(existing.map((k) => [k.fingerprint, k]));
  const today = new Date().toISOString().slice(0, 10);
  for (const f of results.flatMap((r) => r.findings)) {
    // Issues the team decided on in VeriQ stay decided there, not copied into the file
    if (!f.fingerprint || map.has(f.fingerprint) || skip.has(f.fingerprint)) continue;
    map.set(f.fingerprint, {
      fingerprint: f.fingerprint,
      title: `[${f.severity}] ${f.plugin}: ${f.title} (${f.target})`,
      reason: "baseline: existed when the QA agent was adopted",
      since: today,
    });
  }
  const issues = [...map.values()].sort((a, b) => a.title.localeCompare(b.title));
  fs.writeFileSync(file, JSON.stringify({ issues }, null, 2) + "\n");
  return issues.length;
}
