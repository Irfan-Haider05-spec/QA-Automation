/**
 * Core contracts shared by the orchestrator and every plugin.
 * A plugin wraps one tool or one check and returns Finding objects.
 * Nothing in here calls a language model.
 */
import type { AnswerField, CodeRule, PageLabels } from "@qa/shared";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];
export const severityRank = (s: Severity) => SEVERITY_ORDER.indexOf(s); // 0 = worst

/** full: every check, started by hand. nightly: its name in configs made before 25 December 2026 */
export type Suite = "pr" | "staging" | "full" | "nightly" | "local";
export type Layer = "static" | "api" | "web" | "security" | "perf";

/** One HTTP route found in the backend source. */
export interface RouteInfo {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Full path as mounted, e.g. /api/v1/promo-merchant/:id */
  path: string;
  /** Path relative to the API prefix, e.g. /promo-merchant/:id (used in config allowlists) */
  apiPath: string;
  module: string;
  authRequired: boolean;
  roles: string[];
  multipart: boolean;
  validation?: { file: string; exportName: string; key: string };
  middlewares: string[];
  source: { file: string; line: number };
  /** Index of this route inside its router, used for shadowing analysis */
  order: number;
  routerFile: string;
}

export interface Evidence {
  url?: string;
  curl?: string;
  status?: number;
  responseSnippet?: string;
  file?: string;
  line?: number;
  log?: string;
  /** Screenshot or diff image, relative to the report folder */
  image?: string;
  /** Pages of a dashboard the problem appears on (paths, ids replaced by :id) */
  pages?: string[];
  /** Elements on those pages that show it: CSS selector, the element's markup, the page */
  elements?: Array<{ selector: string; html?: string; page?: string }>;
  /** Reference page for the rule that was broken */
  docsUrl?: string;
  /** Dashboard (web app) the problem is on, and the test account VeriQ was logged in as (its key and role, never a login) */
  app?: string;
  account?: string;
  /** What a person does to see the problem themselves */
  steps?: string[];
  /** Browser errors and failed requests seen on the page (redacted, shortened) */
  console?: string[];
  requests?: string[];
  /** Browser engine and window width, when the check used more than one */
  browser?: string;
}

export interface Finding {
  plugin: string;
  severity: Severity;
  title: string;
  detail?: string;
  /** Route or file the finding is about; part of the fingerprint */
  target: string;
  /**
   * Exact identity of the problem when title + target alone are not unique (for example a
   * scanner rule matching twice in one file, or two removed parameters of one operation).
   * Used verbatim in the fingerprint; never shown and not uploaded.
   */
  key?: string;
  category: "regression" | "security" | "config" | "performance" | "env" | "quality";
  evidence?: Evidence;
  /** Filled by triage */
  fingerprint?: string;
  known?: { reason: string; since?: string };
  confidence?: "high" | "medium" | "low";
  cwe?: string[];
  owasp?: string[];
  remediation?: string;
  flaky?: boolean;
  /** Filled by the gate: the check is in beta or the project made it advisory, so this is reported but not counted */
  advisory?: boolean;
  /** Set by test-cases: the state a person gave this case decides, not only the check as a whole */
  gate?: "advisory" | "blocking";
  /** Production-readiness items this finding is about (src/core/readiness.ts fills it) */
  readiness?: string[];
}

/** One named test a check ran (an API scenario), for evidence such as UAT criteria. */
export interface CaseResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  tags?: string[];
  ms?: number;
  /** Why it was skipped, or what failed */
  reason?: string;
  /** The platform's test case this is, and the revision that ran */
  testCase?: { id: string; revision: number };
}

export interface PluginResult {
  plugin: string;
  status: "passed" | "failed" | "skipped" | "errored";
  reason?: string;
  durationMs: number;
  findings: Finding[];
  stats?: Record<string, number | string>;
  /** Named tests the check ran and their outcome (at most 2000). */
  cases?: CaseResult[];
  /** Production-readiness items this run exercised, with how many tests did so */
  readiness?: Record<string, number>;
  /** Pages a browser check visited (at most 1000): the App Map lists them. Paths and labels, never content */
  pages?: VisitedPage[];
  /** Names and types in the answers of GET routes (at most 500), for the App Map */
  answers?: RouteAnswer[];
}

export interface VisitedPage { app: string; path: string; template: string; status?: number; labels?: PageLabels; rules?: CodeRule[] }
export interface RouteAnswer { method: "GET"; path: string; fields: AnswerField[] }

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  debug(msg: string): void;
}

export interface QaPlugin {
  /** SDK major version. Local plugins execute with the same privileges as the CLI. */
  apiVersion?: 1;
  name: string;
  layer: Layer;
  description: string;
  /** Requirements the runner checks before calling run() */
  /** backendDir: backend source to read routes from; source: any checked-out code (a frontend repository counts) */
  needs?: Array<"baseUrl" | "accounts" | "backendDir" | "source" | "openapi" | "webApps">;
  /** Return a string to skip with that reason, or null to run */
  skipReason?(ctx: import("./context.js").RunContext): string | null;
  /**
   * Whether this run of the plugin talks to the target API (decides whether the CLI
   * health-checks the target first). Default: it declares the baseUrl need, or its layer
   * is not "static". Set it when the answer depends on settings or differs from the default.
   */
  usesTarget?(ctx: import("./context.js").RunContext): boolean;
  /** Only explicitly read-only checks may implement confirmation. Never rerun a write/flow implicitly. */
  confirm?(ctx: import("./context.js").RunContext, finding: Finding): Promise<"confirmed" | "cleared" | "inconclusive">;
  run(ctx: import("./context.js").RunContext): Promise<Finding[] | { findings: Finding[]; stats?: PluginResult["stats"]; cases?: CaseResult[]; pages?: VisitedPage[]; answers?: RouteAnswer[] }>;
}

/** Throw from run() when a plugin finds out only while running that it can't run here (e.g. no device) */
export class SkipError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SkipError";
  }
}
