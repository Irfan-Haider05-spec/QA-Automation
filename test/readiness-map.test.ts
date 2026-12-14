/**
 * The engine's side of production readiness: what a check exercised, judged from its settings and
 * outcome, and which item each finding is about.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CHECKS, READINESS } from "@qa/shared";
import { PLUGINS } from "../src/plugins/index.js";
import { applyReadiness, readinessCoverage, readinessOfFinding } from "../src/core/readiness.js";
import type { Finding, PluginResult } from "../src/core/types.js";

const result = (plugin: string, over: Partial<PluginResult> = {}): PluginResult => ({ plugin, status: "passed", durationMs: 1, findings: [], ...over });
const finding = (plugin: string, title: string, over: Partial<Finding> = {}): Finding => ({ plugin, title, target: "/x", severity: "high", category: "security", ...over });

test("every check the catalog names is a real VeriQ check", () => {
  const names = new Set(PLUGINS.map((p) => p.name));
  for (const item of READINESS) for (const c of item.checks) {
    if (!c.startsWith("platform:")) assert.ok(names.has(c), `${item.id}: ${c} is not a check`);
  }
});

test("every VeriQ check has a plain-language name and description for reports and the Readiness tab", () => {
  assert.deepEqual(PLUGINS.map((p) => p.name).filter((n) => !CHECKS[n]), []);
});

test("exercised only when the settings asked for it; nothing when skipped or errored", () => {
  assert.deepEqual(readinessCoverage(result("web-client-security"), { csrfCases: [{}] }), { csrf: 1 });
  assert.deepEqual(readinessCoverage(result("web-client-security"), { xssCases: [{}], storedXssCases: [], pages: ["/"] }), { xss: 1, "security-headers": 1 });
  assert.deepEqual(readinessCoverage(result("web-client-security"), {}), {});
  assert.deepEqual(readinessCoverage(result("auth-session"), { account: "a" }), { "session-expiry": 1 });
  assert.deepEqual(readinessCoverage(result("auth-session"), { account: "a", refresh: { path: "/r" } }), { "session-expiry": 1, "token-rotation": 1 });
  assert.deepEqual(readinessCoverage(result("tls-dns-mail"), { host: "shop.example" }), { "ssl-renewal": 1, dns: 1 });
  assert.deepEqual(readinessCoverage(result("tls-dns-mail"), { host: "shop.example", mailDomain: "shop.example" }), { "ssl-renewal": 1, dns: 1, "email-auth": 1 });
  assert.deepEqual(readinessCoverage(result("privacy-consent"), { privacyPath: "/privacy" }), { "privacy-policy": 1, "data-exposure": 1 });
  assert.deepEqual(readinessCoverage(result("health-cors"), undefined), { "health-checks": 1, cors: 1, "security-headers": 1 });
  assert.deepEqual(readinessCoverage(result("file-upload"), {}), { "upload-limits": 1 }, "a single-item check");
  assert.deepEqual(readinessCoverage(result("tenant-isolation"), undefined), { "tenant-isolation": 1 });
  assert.deepEqual(readinessCoverage(result("race-conditions", { cases: [{ name: "a", status: "passed" }, { name: "b", status: "passed" }] }), {}), { "race-conditions": 2, "row-locking": 2 }, "counts the tests it ran");
  for (const status of ["skipped", "errored"] as const) assert.deepEqual(readinessCoverage(result("health-cors", { status }), {}), {});
  // Scenarios and DB rules prove only what they are tagged with
  assert.deepEqual(readinessCoverage(result("db-checks", { cases: [{ name: "dupes", status: "passed", tags: ["readiness:unique-constraints", "nightly"] }, { name: "x", status: "passed", tags: ["readiness:not-an-item"] }] }), {}),
    { "unique-constraints": 1 });
  assert.deepEqual(readinessCoverage(result("api-scenarios", { cases: [{ name: "refund", status: "passed", tags: ["readiness:refunds"] }] }), {}), { "business-flows": 1, refunds: 1 });
  assert.deepEqual(readinessCoverage(result("sast"), {}), {}, "a code scan proves no item clean by itself");
  assert.deepEqual(readinessCoverage(result("scenario-lint"), {}), {});
});

test("each finding lands on its item: the check's own tags, its rules, its CWE, or its single item", () => {
  assert.deepEqual(readinessOfFinding(finding("api-scenarios", "API scenario failed: refund", { readiness: ["business-flows", "refunds", "nope"] })), ["business-flows", "refunds"]);
  assert.deepEqual(readinessOfFinding(finding("auth-session", "Refresh token reuse accepted")), ["token-rotation"]);
  assert.deepEqual(readinessOfFinding(finding("auth-session", "Access token still accepted after logout", { cwe: ["CWE-613"] })), ["session-expiry"]);
  assert.deepEqual(readinessOfFinding(finding("tls-dns-mail", "DMARC record missing or ambiguous")), ["email-auth"]);
  assert.deepEqual(readinessOfFinding(finding("tls-dns-mail", "Domain registration nearing expiry")), ["dns"]);
  assert.deepEqual(readinessOfFinding(finding("tls-dns-mail", "TLS certificate nearing expiry")), ["ssl-renewal"]);
  assert.deepEqual(readinessOfFinding(finding("health-cors", "CORS allows an arbitrary origin")), ["cors"]);
  assert.deepEqual(readinessOfFinding(finding("health-cors", "Missing Strict-Transport-Security")), ["security-headers"]);
  assert.deepEqual(readinessOfFinding(finding("web-client-security", "Reflected script in search", { cwe: ["CWE-79"] })), ["xss"]);
  assert.deepEqual(readinessOfFinding(finding("web-client-security", "Cross-site form submission changed data", { cwe: ["CWE-352"] })), ["csrf"]);
  assert.deepEqual(readinessOfFinding(finding("sast", "Raw SQL built from request", { cwe: ["CWE-89"] })), ["sql-injection"]);
  assert.deepEqual(readinessOfFinding(finding("sast", "Fetch of user-supplied URL", { cwe: ["cwe-918"] })), ["ssrf"]);
  assert.deepEqual(readinessOfFinding(finding("sast", "Something else", { cwe: ["CWE-1"] })), []);
  assert.deepEqual(readinessOfFinding(finding("zap-baseline", "Application error disclosure")), ["error-pages"]);
  assert.deepEqual(readinessOfFinding(finding("tenant-isolation", "Merchant B read merchant A's order")), ["tenant-isolation"]);
  assert.deepEqual(readinessOfFinding(finding("web-crawl", "Uncaught error on /orders")), ["broken-pages"]);
});

test("applyReadiness: findings tagged, and an item with a finding counts as exercised", () => {
  const r = applyReadiness(result("sast", { status: "failed", findings: [finding("sast", "Raw SQL", { cwe: ["CWE-89"] }), finding("sast", "Unrelated")] }), {});
  assert.deepEqual(r.findings.map((f) => f.readiness), [["sql-injection"], undefined]);
  assert.deepEqual(r.readiness, { "sql-injection": 1 });
  const clean = applyReadiness(result("web-client-security"), {});
  assert.equal(clean.readiness, undefined, "nothing exercised: no readiness field");
});

test("docs/READINESS.md is the catalog as it is now (regenerate with scripts/readiness-doc.ts)", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qa-rd-")), "READINESS.md");
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(root, "scripts/readiness-doc.ts"), out], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const fresh = fs.readFileSync(out, "utf8");
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  assert.equal(fs.readFileSync(path.join(root, "docs/READINESS.md"), "utf8"), fresh);
});
