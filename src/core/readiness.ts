/**
 * Which production-readiness items a check exercised in this run, and which item each finding
 * is about (packages/shared/src/readiness.ts has the items).
 *
 * Exercised means the check ran tests for the item, judged from its settings: web-client-security
 * with only CSRF cases has not tested cross-site scripting, so it does not count towards "xss".
 * A skipped or errored check exercised nothing. Findings are matched by, in order: tags the check
 * set itself (API scenarios, DB rules tagged readiness:<id>), the check's own rules below, the
 * finding's CWE, and the check's single item.
 */
import { isReadinessId, READINESS, READINESS_TAG } from "@qa/shared";
import type { Finding, PluginResult } from "./types.js";

type Settings = Record<string, any>;
const has = (s: Settings, ...keys: string[]) => keys.some((k) => Array.isArray(s[k]) ? s[k].length > 0 : s[k] !== undefined && s[k] !== null && s[k] !== "");

/** Items a check exercised, given its settings, for checks that cover several items */
const COVERS: Record<string, (s: Settings) => string[]> = {
  "web-client-security": (s) => [
    ...(has(s, "xssCases", "storedXssCases") ? ["xss"] : []),
    ...(has(s, "csrfCases", "jsonCsrfCases") ? ["csrf"] : []),
    ...(has(s, "redirectCases", "clientRedirectCases") ? ["open-redirects"] : []),
    ...(has(s, "pages") ? ["security-headers"] : []),
  ],
  "auth-session": (s) => ["session-expiry", ...(has(s, "refresh") ? ["token-rotation"] : [])],
  "tls-dns-mail": (s) => [...(has(s, "host") ? ["ssl-renewal", "dns"] : []), ...(has(s, "mailDomain") ? ["email-auth"] : [])],
  "privacy-consent": (s) => [...(has(s, "privacyPath") ? ["privacy-policy"] : []), ...(has(s, "trackerHosts") ? ["cookie-consent"] : []), "data-exposure"],
  "health-cors": () => ["health-checks", "cors", "security-headers"],
  "links-seo": () => ["seo", "images"],
  lighthouse: () => ["images"],
  "zap-baseline": () => ["error-pages", "security-headers"],
  "web-error-states": () => ["error-boundaries", "error-pages"],
  // Evidence per tested case (tags): a guessed parameter or an unconfigured part proves nothing
  ssrf: () => [],
  "ai-safety": () => [],
  // Each case says which item it tested; a database or code that wasn't there is no evidence
  "password-storage": () => [],
  "db-schema": () => [],
  "row-locking": () => [],
  "query-load": () => [],
  migrations: () => [],
  "outbound-calls": () => [],
  "cron-monitoring": () => [],
  "error-tracking": () => [],
  "structured-logs": () => [],
  "least-privilege": () => [],
  "repo-protection": () => [],
  "release-hygiene": () => [],
  "infra-code": () => [],
  "dns-health": () => [],
  "privacy-rights": () => [],
  "container-iac": () => ["dependencies", "infrastructure-as-code"],
  "race-conditions": () => ["race-conditions", "row-locking"],
  "load-smoke": () => ["load-testing", "connection-pooling"],
  "load-stress": () => ["load-testing", "connection-pooling"],
  "api-fuzz": () => ["input-validation", "api-crashes"],
  "api-scenarios": () => ["business-flows"],
  // Only tagged rules and scenarios count for these: see the case tags below
  "db-checks": () => [],
  "test-cases": () => [],
  sast: () => [],
};

/** Finding rules of checks that cover several items: [title pattern, item] */
const FINDINGS: Record<string, Array<[RegExp, string]>> = {
  "auth-session": [[/refresh/i, "token-rotation"], [/./, "session-expiry"]],
  "tls-dns-mail": [[/\b(SPF|DKIM|DMARC|MX|BIMI)\b/i, "email-auth"], [/registration|record|CAA|DNS/i, "dns"], [/TLS|certificate/i, "ssl-renewal"]],
  "privacy-consent": [[/tracker|consent/i, "cookie-consent"], [/privacy/i, "privacy-policy"], [/./, "data-exposure"]],
  "health-cors": [[/CORS|origin/i, "cors"], [/health/i, "health-checks"], [/./, "security-headers"]],
  "links-seo": [[/image/i, "images"], [/./, "seo"]],
  lighthouse: [[/image/i, "images"]],
  "zap-baseline": [[/stack trace|error message|exception|debug|database error|disclos/i, "error-pages"], [/header|cookie|policy|frame|sniff|transport/i, "security-headers"]],
  "container-iac": [[/misconfig|dockerfile|terraform|kubernetes|helm|cloudformation|IaC/i, "infrastructure-as-code"], [/./, "dependencies"]],
  "load-smoke": [[/./, "load-testing"]],
  "load-stress": [[/./, "load-testing"]],
  "race-conditions": [[/./, "race-conditions"]],
  "api-fuzz": [[/./, "api-crashes"]],
  "web-client-security": [[/localStorage|mixed-content|integrity/i, "security-headers"]],
  "api-scenarios": [[/./, "business-flows"]],
  "web-error-states": [[/missing page|not-found/i, "error-pages"], [/./, "error-boundaries"]],
};

/** CWE → item, for findings of any check (code scans in particular) */
const CWE: Record<string, string> = {
  "CWE-89": "sql-injection", "CWE-943": "sql-injection", "CWE-564": "sql-injection",
  "CWE-79": "xss", "CWE-80": "xss", "CWE-352": "csrf", "CWE-918": "ssrf",
  "CWE-434": "upload-limits", "CWE-22": "upload-limits", "CWE-613": "session-expiry",
  "CWE-20": "input-validation", "CWE-601": "open-redirects", "CWE-532": "log-secrets",
  "CWE-521": "password-policy", "CWE-798": "secrets", "CWE-259": "secrets",
  "CWE-916": "password-hashing", "CWE-759": "password-hashing", "CWE-760": "password-hashing", "CWE-328": "password-hashing", "CWE-256": "password-hashing",
  "CWE-295": "ssl-renewal", "CWE-770": "rate-limiting", "CWE-307": "rate-limiting",
  "CWE-863": "least-privilege", "CWE-285": "least-privilege", "CWE-639": "tenant-isolation",
  "CWE-362": "race-conditions", "CWE-345": "webhook-signatures", "CWE-347": "webhook-signatures",
  "CWE-200": "data-exposure", "CWE-598": "data-exposure", "CWE-319": "security-headers", "CWE-353": "security-headers", "CWE-922": "security-headers",
  "CWE-209": "error-pages", "CWE-1104": "dependencies", "CWE-937": "dependencies",
};

/** The items each check is listed under in the catalog */
const BY_CHECK = new Map<string, string[]>();
for (const item of READINESS) for (const c of item.checks) BY_CHECK.set(c, [...(BY_CHECK.get(c) ?? []), item.id]);
/** Checks listed under exactly one item: everything they test and find is about it */
const singleItem = (plugin: string) => { const items = BY_CHECK.get(plugin) ?? []; return items.length === 1 && !COVERS[plugin] ? items[0] : null; };

const tagged = (tags: string[] | undefined) => (tags ?? []).flatMap((t) => { const m = READINESS_TAG.exec(t); return m && isReadinessId(m[1]) ? [m[1]] : []; });

/** Items this result exercised, with how many tests did so */
export function readinessCoverage(r: PluginResult, settings: Settings | undefined): Record<string, number> {
  if (r.status !== "passed" && r.status !== "failed") return {};
  const out: Record<string, number> = {};
  const add = (id: string, n: number) => { if (isReadinessId(id) && n > 0) out[id] = (out[id] ?? 0) + n; };
  const count = Math.max(1, (r.cases ?? []).filter((c) => c.status !== "skipped").length);
  const covers = COVERS[r.plugin];
  if (covers) for (const id of covers(settings ?? {})) add(id, count);
  else for (const id of BY_CHECK.get(r.plugin) ?? []) add(id, count);
  // A skipped case tested nothing: its tags are no evidence
  for (const c of r.cases ?? []) if (c.status !== "skipped") for (const id of tagged(c.tags)) add(id, 1);
  return out;
}

/** Items a finding is about */
export function readinessOfFinding(f: Finding): string[] {
  // A problem with the test set-up (a dashboard login that failed) says nothing about an item
  if (f.category === "env") return [];
  const own = (f.readiness ?? []).filter(isReadinessId);
  if (own.length) return [...new Set(own)];
  const rule = FINDINGS[f.plugin]?.find(([re]) => re.test(f.title));
  if (rule) return [rule[1]];
  const byCwe = [...new Set((f.cwe ?? []).flatMap((c) => CWE[c.toUpperCase()] ?? []))];
  if (byCwe.length) return byCwe;
  const single = singleItem(f.plugin);
  return single ? [single] : [];
}

/** Fill readiness on a finished result and its findings (the runner calls this for every check) */
export function applyReadiness(r: PluginResult, settings: Settings | undefined): PluginResult {
  const findings = r.findings.map((f) => { const ids = readinessOfFinding(f); return ids.length ? { ...f, readiness: ids } : f; });
  const coverage = readinessCoverage(r, settings);
  // A finding about an item means the item was exercised, whatever the settings said
  for (const f of findings) for (const id of f.readiness ?? []) coverage[id] = Math.max(coverage[id] ?? 0, 1);
  return { ...r, findings, ...(Object.keys(coverage).length ? { readiness: coverage } : {}) };
}
