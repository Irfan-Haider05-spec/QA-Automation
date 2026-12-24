import type { ApiKeyScope, CodeRule, HostedSuite, NotifyEvent, ProjectSetup, Role, Severity, IssueStatus, RunTrigger, TestCaseKind, TestCaseSpec, TestCaseState } from "@qa/shared";
export type { ApiKeyScope, HostedSuite, NotifyEvent, Role, Severity, IssueStatus, RunTrigger };

export interface User { id: string; email: string; name: string; emailVerified?: boolean }
export interface OrgSummary { id: string; name: string; role: Role; clientIds: string[] | null }
export interface Org extends OrgSummary { createdAt: string; counts: { members: number; clients: number; projects: number } }
export interface Client { id: string; name: string; createdAt: string; projectCount: number }
export type RunStatus = "passed" | "failed" | "env_error";
export interface RunMini { id: string; status: RunStatus; suite: string; blocking?: number; createdAt: string }
export interface Project {
  id: string; name: string; clientId: string | null; clientName: string | null; repoUrl: string | null; stack: string;
  createdAt: string; updatedAt: string; lastRun: RunMini | null; recentRuns: RunMini[]; openIssues: number; openCritical: number;
  githubRepo?: string | null; githubPrUrl?: string | null;
  /** Started in the setup wizard and no run yet */
  settingUp?: boolean;
  /** A fresh start: runs count from this moment; earlier runs are hidden by default */
  countedFrom: string | null; countedFromNote: string | null; countedFromBy: string | null;
  environments?: Array<{ id: string; name: string; apiBaseUrl: string | null; disposable: boolean; verifiedAt: string | null }>;
}
export interface GitHubInstallation { installationId: number; account: string; accountType: "User" | "Organization"; createdAt: string }
export interface GitHubStatus { enabled: boolean; slug: string | null; githubUrl: string; installations: GitHubInstallation[] }
export interface GitHubRepo { fullName: string; private: boolean; defaultBranch: string; archived: boolean }
export interface GitHubConnection { repo: string; installationId: number | null; pullRequestUrl: string | null; connectedAt: string }
/** added: new files; updated: VeriQ files the repository had in an older version; skipped: left as they were */
export interface GitHubConnectResult { repo: string; baseBranch: string; pullRequestUrl: string | null; added: string[]; updated?: string[]; skipped: string[]; alreadyConfigured: boolean }
export interface WebApp { name: string; baseUrl: string; loginPath: string; account?: string }
export interface Environment {
  id: string; projectId: string; name: string; apiBaseUrl: string | null; webApps: WebApp[]; disposable: boolean;
  domain: string | null; verifiedAt: string | null; createdAt: string;
  /** Its URLs are on 127.0.0.1: the app runs inside GitHub for each CI run (no domain to verify) */
  runsInGitHub?: boolean;
}
export interface Verification {
  verified: boolean; verifiedAt: string | null;
  instructions: null | { domain: string; dns: { type: string; name: string; value: string }; file: { url: string; content: string }; httpAllowed: boolean; sharedHost: string | null };
}
export interface Credential { id: string; name: string; role: string; identifier: string; device: string | null; createdAt: string; updatedAt: string; lastUsedAt: string | null }
export interface ApiKey { id: string; name: string; prefix: string; scopes: ApiKeyScope[]; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
export interface Run {
  id: string; environmentId: string | null; suite: string; source: string; status: RunStatus; target: string | null; startedAt: string; durationMs: number;
  routesTotal: number; routesSelected: number; selectionReason: string; fullCoverage: boolean; requests: number; gateFailOn: Severity; blocking: number;
  newIssues: number; fixedIssues: number; envError: string | null; git: GitInfo | null; createdAt: string;
  evidenceStatus: "pending" | "complete" | "failed" | "not_stored"; evidenceError: string | null;
  trigger: RunTrigger | null; deploymentId: string | null; deployment: { id: string; sha: string | null; ref: string | null; version: string | null; url: string | null; createdAt: string } | null;
}
export interface GitInfo { sha?: string; ref?: string; pr?: string; repo?: string; ciUrl?: string }
export interface Deployment {
  id: string; environmentId: string | null; environmentName: string | null; sha: string | null; ref: string | null; version: string | null; url: string | null;
  description: string | null; source: string; createdAt: string; lastRun: { id: string; status: RunStatus; blocking: number; createdAt: string } | null;
}
export interface PluginResult { plugin: string; status: "passed" | "failed" | "skipped" | "errored"; reason: string | null; durationMs: number; stats: Record<string, unknown> | null; findingCount: number }
export interface Finding {
  id: string; plugin: string; severity: Severity; category: string; title: string; detail: string | null; target: string; fingerprint: string;
  evidence: Record<string, any> | null; known: boolean; issueId: string | null; issueStatus: IssueStatus | null;
}
export interface RunDetail extends Run { plugins: PluginResult[]; findings: Finding[]; artifacts?: Array<{ id: string; name: string; size: number; expiresAt: string; downloadUrl: string | null }> }
export interface Issue {
  id: string; fingerprint: string; plugin: string; severity: Severity; category: string; title: string; target: string; status: IssueStatus;
  statusReason: string | null; statusUntil: string | null; assigneeId: string | null; assigneeName: string | null; firstSeenAt: string; lastSeenAt: string;
  occurrences: number; firstSeenRunId: string | null; lastSeenRunId: string | null;
  /** A person's review: a real problem, a false positive or not applicable */
  verdict: Verdict | null; verdictReason: string | null; verdictAt: string | null; verdictByName: string | null;
}
export type Verdict = "confirmed" | "false_positive" | "not_applicable";
export type CheckGate = "blocking" | "advisory";
/** A check's reviews on a project and whether it may fail the gate (GET …/checks) */
export interface CheckAccuracy {
  plugin: string; name: string; tier: "stable" | "beta"; betaReason: string | null; setting: CheckGate | null; gate: CheckGate;
  issues: number; unreviewed: number; confirmed: number; falsePositive: number; notApplicable: number; noise: number | null; suggestion: "block" | "advise" | null;
}
/** A test case (Test cases tab); results are of its current version, in counted runs */
export interface TestCase {
  id: string; number: number; revision: number; state: TestCaseState; kind: TestCaseKind; title: string; spec: TestCaseSpec;
  /** Written by the Test Designer */
  byAi: boolean; createdBy: string | null; createdAt: string; updatedAt: string; reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null;
  lastStatus: "passed" | "failed" | "skipped" | null; lastRunId: string | null; lastRunAt: string | null; lastReason: string | null; passedInRow: number;
}
export interface TestCaseDetail {
  testCase: TestCase; issueId: string | null;
  results: Array<{ status: "passed" | "failed" | "skipped"; reason: string | null; revision: number; durationMs: number | null; runId: string; at: string; environment: string | null }>;
}

/** The Test Designer (Test cases tab): what it can write for, its latest job, and what became of its cases */
export interface DesignArea { id: string; kind: "api" | "page"; name: string; app: string | null; size: number; known: number; rules: number; parts: number }
export interface DesignRule { rule: string; part: string; from: "code" | "team" | "map"; code?: CodeRule }
export interface DesignJob {
  id: string; status: "queued" | "running" | "stopped" | "cancelled" | "done"; notes: string | null; done: number; total: number; now: string | null; added: number;
  leftOut: Array<{ title: string; part: string; why: string }>; rules: DesignRule[]; error: string | null; createdAt: string; updatedAt: string; createdBy: string | null;
}
export interface TestDesigner {
  /** Why it can't be used now */
  unavailable: string | null; areas: DesignArea[]; job: DesignJob | null;
  fate: { written: number; approvedAsWritten: number; changed: number; retired: number; waiting: number };
  rules: { maxParts: number; maxNotes: number };
}

/** Check setup (Environments tab): one row per thing an environment needs, with its fix */
export type SetupStatus = "ok" | "warn" | "fail" | "info" | "wait";
export interface ProjectSetupState {
  setup: ProjectSetup;
  /** Once the pull request is open; pullRequest is null when GitHub couldn't be asked */
  connection: { repo: string; pullRequestUrl: string | null; connectedAt: string; pullRequest: "open" | "merged" | "closed" | null } | null;
  /** The latest run of each environment since then */
  runs: Array<{ id: string; environmentId: string | null; status: RunStatus; envError: string | null; createdAt: string; issues: number }>;
}
export interface SetupRow { id: string; title: string; status: SetupStatus; detail: string; fix?: string; where?: "edit" | "verify" | "accounts" | "ci" | "uptime" | "server" }
export interface SetupCheck {
  checkedAt: string | null; rows: SetupRow[]; summary: { fail: number; warn: number; wait: number };
  loginJob: { id: string; status: "queued" | "running" | "done" | "error" | "cancelled"; createdAt: string; startedAt: string | null; finishedAt: string | null } | null;
}
export interface IssueOccurrence { id: string; runId: string; runAt: string; suite: string; environment: string | null; detail: string | null; evidence: Record<string, any> | null }
/** screenshot: a signed link to the latest screenshot, when the run uploaded it */
export interface IssueDetail extends Issue { history: IssueOccurrence[]; screenshot: { name: string; downloadUrl: string } | null }
export interface Member { userId: string; name: string; email: string; role: Role; clientIds: string[] | null; joinedAt: string }
export interface Invite { id: string; email: string; role: Role; clientIds: string[] | null; expiresAt: string; createdAt: string }
export interface AuditEvent { id: string; action: string; entityType: string; entityId: string | null; data: any; createdAt: string; actorUserId: string | null; actorName: string | null; actorApiKeyId: string | null }

export type JobStatus = "queued" | "running" | "done" | "cancelled" | "error";
export interface Job {
  id: string; environmentId: string; environmentName: string; scheduleId: string | null; suite: HostedSuite; trigger: "manual" | "schedule" | "deploy";
  status: JobStatus; cancelRequested: boolean; attempts: number; runnerId: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
  runId: string | null; error: string | null; requestedBy: string | null; run: { status: RunStatus; blocking: number; newIssues: number } | null;
}
export interface Schedule {
  id: string; environmentId: string; environmentName: string; suite: HostedSuite; cron: string; timezone: string; enabled: boolean;
  nextRunAt: string | null; lastRunAt: string | null; lastError: string | null; createdAt: string;
  lastJob: { id: string; status: JobStatus; runId: string | null; runStatus: RunStatus | null; createdAt: string } | null;
}
export interface EnvReadiness { id: string; name: string; canRun: boolean; api: boolean; web: boolean; reasons: string[] }
export interface HostedStatus {
  enabled: boolean;
  profile: { routesCount: number; uploadedAt: string; git: GitInfo | null; authRoutes: number; accounts: Array<{ name: string; role: string }> } | null;
  environments: EnvReadiness[];
}

export interface Channel {
  id: string; name: string; kind: "slack" | "email" | "webhook"; recipients: string[] | null; targetHint: string | null; events: NotifyEvent[];
  projectIds: string[] | null; includeLocal: boolean; enabled: boolean; lastDeliveryAt: string | null; lastError: string | null; createdAt: string;
}
export interface Delivery { id: string; event: NotifyEvent; status: "queued" | "sending" | "sent" | "failed"; attempts: number; lastError: string | null; createdAt: string; sentAt: string | null; nextAttemptAt: string; projectName: string | null; runUrl: string | null }

type SevCounts = Record<Severity, number>;

// ─── Production readiness ───
/** "coming" (a check still being built) appears only in share-link reports frozen before every check existed */
export type ReadinessStatus = "verified" | "issue" | "accepted" | "confirmed" | "expired" | "not_applicable" | "not_tested" | "coming" | "needs_evidence";
export type ReadinessMode = "auto" | "scenario" | "team";
export interface ReadinessSummary {
  total: number; applicable: number; verified: number; confirmed: number; issues: number; accepted: number; notApplicable: number;
  notTested: number; coming?: number; needsEvidence: number; expired: number; ready: number; beyond: { verified: number; issues: number };
}
export interface ReadinessItemStatus {
  id: string; n: number; area: string; title: string; what: string; mode: ReadinessMode; limit: string | null; checks: string[];
  /** The kind of project the item is about */
  side: "backend" | "frontend" | "both" | "mobile";
  status: ReadinessStatus;
  /** runId null: measured by the uptime monitor, not a run */
  evidence: { runId: string | null; at: string; checks: Array<{ check: string; tests: number }> } | null;
  reason?: string;
  problems: Array<{ issueId: string | null; title: string; severity: Severity; accepted: boolean }>;
  mark: { state: "done" | "not_applicable"; note: string; evidenceUrl: string | null; by: string | null; at: string; expiresAt: string | null } | null;
}
export interface Readiness {
  asOf: string; environmentId: string | null; summary: ReadinessSummary; items: ReadinessItemStatus[];
  /** What the project is (from its stack) and how many catalog items don't apply to it */
  scope: { stack: string | null; sides: Array<"backend" | "frontend" | "mobile">; hidden: { checklist: number; beyond: number } };
}

export interface Report {
  version: 1; org: { name: string }; scope: { type: "project" | "client"; id: string; name: string }; period: { from: string; to: string }; generatedAt: string;
  /** tested: runs that reached the environment (absent in share links made before it was added) */
  totals: { projects: number; runs: number; tested?: number; passed: number; failed: number; envErrors: number; passRate: number | null; openIssues: number; openBySeverity: SevCounts; newIssues: number; fixedIssues: number; regressions: number };
  days: Array<{ date: string; passed: number; failed: number; envError: number }>;
  projects: Array<{ id: string; name: string; clientName: string | null; runs: number; passed: number; passRate: number | null; lastRun: { status: RunStatus; at: string } | null; open: SevCounts; accepted: number; newInPeriod: number; fixedInPeriod: number; regressions: number }>;
  /** Production readiness at the end of the period: statuses only (absent in older share links) */
  /** Uptime of monitored environments over the period (absent in older share links) */
  uptime?: Array<{ project: string; environment: string; targetPercent: number; availability: number | null; checks: number; coverage: number; incidents: number; downMinutes: number }>;
  readiness?: Array<{ project: string; summary: ReadinessSummary; items: Array<{ n: number; area: string; title: string; status: ReadinessStatus; mode: ReadinessMode; limit: string | null; problems: number; since: string | null }> }>;
  /** The checks that ran in the period (absent in older share links) */
  checks?: Array<{ plugin: string; name: string; how: string; kind: "live" | "source"; ran: number; skipped: number }>;
  openIssues: Array<{
    project: string; title: string; severity: Severity; target: string; status: "open" | "accepted"; acceptedUntil: string | null; acceptedReason: string | null; firstSeenAt: string; occurrences: number;
    check?: string; where?: { pages: string[]; elements: string[]; file: string | null; fix: string | null };
  }>;
  fixedIssues: Array<{ project: string; title: string; severity: Severity; target: string; fixedAt: string }>;
}
export interface ReportShare { id: string; scopeType: "project" | "client"; scopeId: string; scopeName: string; from: string; to: string; expiresAt: string; revokedAt: string | null; viewCount: number; lastViewedAt: string | null; createdAt: string; createdBy: string | null }

export type UatStatus = "untested" | "passed" | "failed" | "blocked";
export type UatReleaseStatus = "open" | "signed_off" | "rejected";
export interface UatRelease {
  id: string; name: string; description: string | null; status: UatReleaseStatus;
  decidedBy: string | null; decidedByName: string | null; decidedAt: string | null; decisionNote: string | null;
  createdBy: string | null; createdByName: string | null; createdAt: string; updatedAt: string;
  counts: { total: number; untested: number; passed: number; failed: number; blocked: number };
}
/** A scenario name from the project's uploaded runs with its latest result. */
export interface UatScenario { name: string; status: "passed" | "failed" | "skipped"; tags: string[]; runId: string; at: string }
export interface UatCriterion {
  id: string; position: number; title: string; steps: string | null; scenario: string | null; status: UatStatus; note: string | null;
  evidenceRunId: string | null; evidenceRunStatus: RunStatus | null; evidenceRunAt: string | null;
  testedBy: string | null; testedByName: string | null; testedAt: string | null; updatedAt: string;
  /** Latest uploaded result of the linked scenario (automated evidence), if any. */
  automatedStatus: "passed" | "failed" | "skipped" | null; automatedRunId: string | null; automatedAt: string | null;
}

export type UptimeOutcome = "up" | "slow" | "down" | "error";
export interface UptimeWindow { hours: number; checks: number; up: number; slow: number; down: number; errors: number; availability: number | null; coverage: number }
export interface UptimeMonitor {
  enabled: boolean; path: string; intervalSeconds: number; slowMs: number; targetPercent: number;
  lastCheckedAt: string | null; lastOutcome: UptimeOutcome | null; lastReason: string | null; createdAt: string;
  windows: { day: UptimeWindow; week: UptimeWindow; month: UptimeWindow };
  latency: { p50: number | null; p95: number | null };
  days: Array<{ day: string; availability: number | null; checks: number; down: number }>;
  recent: Array<{ at: string; outcome: UptimeOutcome; ms: number | null; status: number | null }>;
  incidents: Array<{ id: string; startedAt: string; endedAt: string | null; minutes: number; cause: string }>;
  openIncident: { startedAt: string; cause: string } | null;
}
export interface UptimeEnvironment { environmentId: string; environmentName: string; url: string | null; verified: boolean; monitor: UptimeMonitor | null }
