/**
 * Production readiness: the things a team should have in place before real users arrive, in
 * VeriQ's own words, and how each one is known to be true.
 *
 *   auto      VeriQ checks it. Verified only when a run actually exercised it (a check ran its
 *             tests for this item) and found nothing; a team can mark it not applicable but can
 *             never mark it done.
 *   scenario  Only the team's own tests can prove it (business rules such as refunds). Verified
 *             by an API scenario or DB rule tagged `readiness:<id>` that passed, or confirmed by
 *             the team with a link to its evidence.
 *   team      No outside tool can test it (backups, postmortems, feature flags). The team
 *             confirms it, with a note or evidence link; a confirmation expires after 90 days.
 *
 * `checks` lists the VeriQ checks that can verify an auto item; `platform:*` entries are
 * verified from VeriQ's own records (CI runs, environments). `limit` says honestly where today's
 * checks stop; `planned` marks an auto item whose check is not available yet.
 */

export const READINESS_AREAS = {
  data: "Database and data",
  performance: "Performance and infrastructure",
  reliability: "Reliability",
  security: "Security",
  delivery: "Delivery and workflow",
  billing: "Email, payments and billing",
  privacy: "User data and privacy",
  ai: "AI features",
  beyond: "Beyond the checklist",
} as const;
export type ReadinessArea = keyof typeof READINESS_AREAS;
export type ReadinessMode = "auto" | "scenario" | "team";

export interface ReadinessItem {
  id: string;
  /** Position in the 103-item checklist; 0 for VeriQ's own extra items */
  n: number;
  area: ReadinessArea;
  title: string;
  /** What has to be true, in one sentence */
  what: string;
  mode: ReadinessMode;
  checks: string[];
  limit?: string;
}

const auto = (n: number, id: string, area: ReadinessArea, title: string, what: string, checks: string[], limit?: string): ReadinessItem =>
  ({ id, n, area, title, what, mode: "auto", checks, ...(limit ? { limit } : {}) });
const scenario = (n: number, id: string, area: ReadinessArea, title: string, what: string): ReadinessItem =>
  ({ id, n, area, title, what, mode: "scenario", checks: ["api-scenarios", "db-checks", "test-cases"] });
const team = (n: number, id: string, area: ReadinessArea, title: string, what: string): ReadinessItem =>
  ({ id, n, area, title, what, mode: "team", checks: [] });
const extra = (id: string, title: string, what: string, checks: string[]): ReadinessItem =>
  ({ id, n: 0, area: "beyond", title, what, mode: "auto", checks });

export const READINESS: readonly ReadinessItem[] = [
  // ── Database and data ──
  auto(1, "indexes", "data", "Indexes", "Queries that filter or sort often are backed by an index, so they stay fast as tables grow.", ["db-schema", "mongo-indexes"]),
  auto(2, "n-plus-one", "data", "No N+1 queries", "A page or API call fetches related data in a few queries, not one query per row.", ["query-load"], "List routes VeriQ can call; counted on a quiet database (the fresh one in GitHub, or staging)"),
  auto(3, "connection-pooling", "data", "Connection pooling", "Database connections are reused, not opened per request.", ["query-load", "load-smoke", "load-stress"]),
  auto(4, "migrations", "data", "Migrations", "Every schema change is a versioned migration that runs on a fresh database.", ["migrations"]),
  auto(5, "migration-rollback", "data", "Migration rollback", "A migration can be undone, and applying it again works.", ["migrations"], "The round trip runs on a throwaway database, with Knex, Sequelize, Alembic, Laravel or a configured command"),
  team(6, "backups", "data", "Backups", "Automatic backups run on a schedule and are stored away from the database."),
  team(7, "restore-test", "data", "Restore tested", "A backup has been restored onto a separate server and the app worked on it."),
  scenario(8, "transactions", "data", "Transactions", "Writes that belong together either all happen or none do."),
  auto(9, "race-conditions", "data", "Race conditions", "Two users acting on the same record at the same moment cannot break it.", ["race-conditions"]),
  auto(10, "row-locking", "data", "Locking for balances and stock", "Balances and stock counts stay correct when updated concurrently.", ["row-locking", "race-conditions"]),
  auto(11, "unique-constraints", "data", "Unique values enforced", "Values that must be unique (emails, usernames) cannot be duplicated, even by a race.", ["db-schema", "db-checks"]),
  auto(12, "foreign-keys", "data", "No orphaned records", "Related records stay linked; deleting one does not leave broken references.", ["db-schema", "db-checks"]),
  team(13, "soft-deletes", "data", "Recoverable deletes", "Data that may be needed again is marked deleted rather than erased."),
  auto(14, "pagination", "data", "Pagination", "List endpoints return pages, never every record at once.", ["pagination"], "List routes VeriQ can call without parameters"),

  // ── Performance and infrastructure ──
  auto(15, "timezones", "performance", "Times stored in UTC", "The server stores and returns times with a time zone; only the screen converts to local time.", ["time-format"], "Times in the API's list answers; how the database stores them is not read"),
  team(16, "caching", "performance", "Caching", "Data read often is cached so the database is not asked every time."),
  scenario(17, "cache-invalidation", "performance", "Fresh data after changes", "After a change, nobody keeps seeing the old value from a cache."),
  auto(18, "load-testing", "performance", "Load tested", "The app has been put under realistic concurrent traffic and stays within its error and latency budget.", ["load-smoke", "load-stress"]),
  auto(19, "cold-starts", "performance", "Cold starts", "The first request after an idle period answers within an acceptable time.", ["cold-start"], "Counts only after 10 minutes without VeriQ traffic; other visitors may have kept the app warm"),
  auto(20, "timeouts", "performance", "Timeouts on outside calls", "Calls to other services give up after a set time instead of hanging the request.", ["outbound-calls"], "Read from the code: calls through clients VeriQ doesn't know aren't seen"),
  auto(21, "retries", "performance", "Retries with backoff", "Failed outside calls are retried with growing waits, not hammered.", ["outbound-calls"], "Read from the code"),
  auto(22, "idempotency", "performance", "Safe repeats", "Sending the same request twice (a double click on Pay) has the effect of sending it once.", ["idempotency"], "The writes you name, on a disposable environment"),
  team(23, "queues", "performance", "Queues for heavy work", "Slow work is queued so users get an answer at once."),
  team(24, "background-jobs", "performance", "Background jobs", "Emails, PDFs and media processing run outside the request."),
  team(25, "dead-letter", "performance", "Failed jobs kept", "Jobs that keep failing are kept for inspection and replay, not lost."),
  auto(26, "cron-monitoring", "performance", "Scheduled jobs watched", "A scheduled job that stops running raises an alert.", ["cron-monitoring"], "Jobs scheduled in the code and deployment files; a scheduler's dashboard (Heroku Scheduler, cloud schedulers) isn't read"),
  scenario(27, "webhooks", "performance", "Incoming webhooks handled", "Events from payment and auth providers update the app as intended."),
  auto(28, "webhook-retries", "performance", "Duplicate webhooks safe", "The same webhook delivered twice, or late, is processed once.", ["webhook-replay"], "The webhook events you name, signed by VeriQ, on a disposable environment"),
  auto(29, "debouncing", "performance", "Debounced inputs", "Typing in a search box does not send a request per key press.", ["web-debounce"], "Search and filter boxes on the pages the crawl reaches"),
  team(30, "autoscaling", "performance", "Autoscaling", "Capacity grows with traffic spikes and shrinks afterwards."),
  auto(31, "cdn", "performance", "Static files cached at the edge", "Scripts, styles and images are served with long-lived caching from a CDN.", ["web-caching"], "The dashboards' own files, on hosted environments"),
  auto(32, "images", "performance", "Optimized images", "Images are compressed, correctly sized and in modern formats.", ["lighthouse", "links-seo"]),
  auto(33, "bundle-size", "performance", "JavaScript bundle size", "The frontend's JavaScript stays within its size budget.", ["bundle-budget"]),
  auto(34, "error-tracking", "performance", "Error tracking", "Crashes reach an error tracker with stack traces, and new errors after a release are noticed.", ["error-tracking", "post-deploy-errors"]),
  auto(35, "structured-logs", "performance", "Structured logs", "Logs are machine-readable and carry a request id, so one request can be followed.", ["structured-logs"]),
  auto(36, "uptime", "performance", "Uptime monitored", "The app's availability is measured from outside and stays above its target.", ["platform:uptime"], "VeriQ's monitor of verified environments; needs 7 days of checks"),

  // ── Reliability ──
  team(37, "alerts", "reliability", "Alerts", "Error spikes and resource exhaustion page someone."),
  auto(38, "health-checks", "reliability", "Health endpoint", "A health endpoint answers quickly and says whether the app and its database are ready.", ["health-cors"]),
  auto(39, "error-boundaries", "reliability", "UI survives errors", "When one part of a page fails, the rest of the page keeps working.", ["web-error-states"], "API failures simulated in the browser on up to 4 pages per dashboard"),
  auto(40, "error-pages", "reliability", "Friendly error pages", "Missing pages and server errors show a clear page, never a stack trace.", ["error-pages", "web-error-states", "zap-baseline"]),
  team(41, "status-page", "reliability", "Status page", "Users can see the system's status during an outage."),
  team(42, "rollbacks", "reliability", "One-step rollback", "A bad release can be replaced by the previous one quickly."),
  team(43, "feature-flags", "reliability", "Feature flags", "New features can be turned on gradually or off without a release."),
  team(44, "kill-switches", "reliability", "Kill switches", "An expensive or failing feature can be switched off at once."),
  scenario(45, "circuit-breakers", "reliability", "Circuit breakers", "Calls to a failing service stop quickly instead of piling up."),
  scenario(46, "fallbacks", "reliability", "Fallbacks", "When a service is down, core screens still work with cached or default data."),
  team(47, "postmortems", "reliability", "Postmortems", "Every outage gets a written, blameless review with follow-up actions."),

  // ── Security ──
  auto(48, "input-validation", "security", "Input validation", "Every write route validates its input on the server.", ["validation-coverage", "api-fuzz", "web-forms"]),
  auto(49, "sql-injection", "security", "SQL and NoSQL injection", "User input can never change a database query.", ["injection-probes"], "Inputs listed in injection-probes; code scans add findings"),
  auto(50, "xss", "security", "Cross-site scripting", "User text is escaped wherever it is shown, so it can never run as script.", ["web-client-security"], "Pages and inputs listed in web-client-security"),
  auto(51, "csrf", "security", "Cross-site request forgery", "Another site cannot make a logged-in user's browser change data.", ["web-client-security"], "Forms and endpoints listed in web-client-security"),
  auto(52, "cors", "security", "CORS", "Only the app's own origins may call the API from a browser.", ["health-cors"]),
  auto(53, "ssrf", "security", "Server-side request forgery", "A URL a user supplies can never make the server reach internal addresses.", ["ssrf"], "Verified on the URL fields you name; guessed parameters are probed when the API runs on the test machine"),
  auto(54, "password-hashing", "security", "Password hashing", "Passwords are stored only as strong hashes (bcrypt, scrypt or Argon2).", ["password-storage"]),
  auto(55, "session-expiry", "security", "Sessions expire", "Tokens expire, and logging out really ends the session.", ["auth-session"]),
  auto(56, "token-rotation", "security", "Token rotation", "Refresh tokens are rotated and a reused old one is refused.", ["auth-session"], "When refresh settings are configured in auth-session"),
  scenario(57, "oauth-scopes", "security", "Minimal OAuth scopes", "Sign-in with Google or GitHub asks only for the access the app needs."),
  team(58, "two-factor", "security", "Two-factor sign-in", "Users, and at least admins, can protect their account with a second factor."),

  // ── Delivery and workflow ──
  auto(59, "webhook-signatures", "delivery", "Webhook signatures", "Webhooks without a valid signature are refused.", ["webhook-security"]),
  auto(60, "upload-limits", "delivery", "Upload limits", "Uploads are limited in size and type, and file names cannot escape their folder.", ["file-upload"]),
  auto(61, "dependencies", "delivery", "Dependencies kept safe", "No dependency with a known serious vulnerability, and licenses match the project's policy.", ["deps", "container-iac", "license-sbom"], "npm audit; other ecosystems through Trivy"),
  auto(62, "least-privilege", "delivery", "Least privilege", "Each role can reach only what it needs.", ["least-privilege", "api-auth", "route-auth", "authz-matrix"], "Cloud console users, access keys and staff accounts outside the repository are for the team to confirm"),
  auto(63, "branch-protection", "delivery", "Protected main branch", "The main branch cannot be pushed to directly or force-pushed.", ["repo-protection"], "Read in GitHub Actions with the workflow's token (or QA_GITHUB_TOKEN)"),
  auto(64, "code-review", "delivery", "Code review", "Changes reach the main branch only through a reviewed pull request.", ["repo-protection"], "Read in GitHub Actions with the workflow's token (or QA_GITHUB_TOKEN)"),
  auto(65, "tests", "delivery", "Automated tests", "The project's own tests pass, cover changed lines and are not flaky.", ["test-results", "diff-coverage", "flaky-tests"]),
  auto(66, "ci-cd", "delivery", "CI/CD", "Every change is tested automatically before it ships.", ["platform:ci"]),
  auto(67, "staging", "delivery", "Staging", "A separate environment is tested before production.", ["platform:staging"], "VeriQ sees that one is tested, not how closely it mirrors production"),
  team(68, "dev-prod-separation", "delivery", "Separate dev and prod", "Development and production never share databases, keys or buckets."),
  auto(69, "preview-deploys", "delivery", "Pull requests tested running", "Each pull request's code is tested while running, before it is merged.", ["platform:pr-live"]),
  team(70, "seed-data", "delivery", "Seed data", "A script fills an empty database with sample data and test accounts."),
  auto(71, "versioning", "delivery", "Versioning", "Releases and the API carry clear version numbers.", ["release-hygiene"]),
  auto(72, "changelog", "delivery", "Changelog", "Each release says what changed.", ["release-hygiene"]),
  auto(73, "infrastructure-as-code", "delivery", "Infrastructure as code", "Servers and cloud resources are defined in files and checked for misconfiguration.", ["infra-code", "container-iac"], "Cloud accounts aren't read: resources made by hand next to the code aren't seen"),
  auto(74, "dns", "delivery", "DNS", "The domain resolves correctly, its policy records are sound and its registration is not about to lapse.", ["dns-health", "tls-dns-mail"]),
  auto(75, "ssl-renewal", "delivery", "TLS certificates", "The certificate is valid and not close to expiry.", ["tls-dns-mail"]),

  // ── Email, payments and billing ──
  auto(76, "email-auth", "billing", "Email authentication (SPF, DKIM, DMARC)", "Mail from the domain is authenticated, so it does not land in spam.", ["tls-dns-mail"], "When a mail domain is configured in tls-dns-mail"),
  scenario(77, "payment-webhooks", "billing", "Payments confirmed by webhook", "A subscription changes only when the payment provider confirms it, not on a redirect."),
  scenario(78, "failed-payments", "billing", "Failed payments", "A declined card is retried, the user is told, and access follows a clear grace period."),
  scenario(79, "refunds", "billing", "Refunds", "Full and partial refunds work and remove paid access when they should."),
  scenario(80, "proration", "billing", "Proration", "Upgrades and downgrades mid-period are charged fairly."),
  scenario(81, "tax", "billing", "Sales tax and VAT", "Tax is calculated for the customer's location."),
  scenario(82, "invoices", "billing", "Invoices", "Every payment produces a correct, downloadable invoice."),
  scenario(83, "usage-limits", "billing", "Plan limits", "A plan's limits are enforced; a free account cannot use paid capacity."),

  // ── User data and privacy ──
  auto(84, "account-deletion", "privacy", "Account deletion", "Users can delete their account, and their personal data goes with it.", ["privacy-rights"], "An estimate from route and handler names; nothing is deleted"),
  auto(85, "data-export", "privacy", "Data export", "Users can download their personal data.", ["privacy-rights"], "An estimate from route and handler names"),
  auto(86, "privacy-policy", "privacy", "Privacy policy", "Public pages link to a privacy policy and terms.", ["privacy-consent"]),
  auto(87, "cookie-consent", "privacy", "Cookie consent", "Tracking starts only after the visitor agrees.", ["privacy-consent"]),
  scenario(88, "analytics", "privacy", "Privacy-safe analytics", "Analytics tracks funnels without sending personal data."),
  auto(89, "accessibility", "privacy", "Accessibility", "Pages meet WCAG 2 A/AA: keyboard use, contrast, labels for screen readers.", ["web-a11y"]),
  auto(90, "seo", "privacy", "SEO basics", "Public pages have titles, descriptions, social tags and a sitemap.", ["links-seo"]),

  // ── AI features ──
  auto(91, "prompt-injection", "ai", "Prompt injection", "User input cannot override the AI's instructions or make it reveal what it must not.", ["ai-safety"], "Your AI endpoint, when configured; six injection forms and the phrases you mark private"),
  team(92, "token-costs", "ai", "AI cost per user", "AI usage is measured per user so the feature stays profitable."),
  team(93, "spend-caps", "ai", "AI spend caps", "The AI provider account has a hard monthly limit."),
  auto(94, "context-limits", "ai", "Long inputs handled", "Inputs beyond the model's context are trimmed or refused cleanly, not a server error.", ["ai-safety"], "Your AI endpoint, when configured"),
  team(95, "model-fallbacks", "ai", "Model fallback", "A slow or failing AI provider is replaced by a backup."),
  auto(96, "streaming", "ai", "Streamed answers", "Long AI answers stream as they are produced.", ["ai-safety"], "Your AI endpoint, when configured"),
  scenario(97, "provider-rate-limits", "ai", "AI provider limits", "Bursts that hit the provider's rate limit are queued and retried, not shown as errors."),
  scenario(98, "evals", "ai", "AI evaluations", "Prompt or model changes are checked against a fixed set of real examples."),
  scenario(99, "hallucination", "ai", "Grounded answers", "AI answers are checked against sources or a schema before they are shown."),
  team(100, "embeddings", "ai", "Embeddings", "Semantic search and recommendations use embeddings where they help."),
  auto(101, "rag-isolation", "ai", "AI retrieval respects access", "AI search and answers only use documents the asking user may see.", ["ai-safety"], "A question and a marker from one account's documents, asked by another account"),
  team(102, "ai-caching", "ai", "AI answer caching", "Repeated questions are answered from a cache."),
  team(103, "dr-drills", "reliability", "Disaster recovery drills", "The team has practised restoring the app, its secrets, DNS and data."),

  // ── Beyond the checklist: what VeriQ also proves ──
  extra("tenant-isolation", "Tenant isolation", "One customer can never read or change another customer's records.", ["tenant-isolation"]),
  extra("secrets", "No committed secrets", "No credentials, keys or .env files are committed to the repository.", ["secrets"]),
  extra("data-exposure", "No sensitive data in responses", "API responses never include password hashes, tokens or keys.", ["data-exposure", "privacy-consent"]),
  extra("security-headers", "Security headers", "Responses carry the security headers browsers need.", ["health-cors", "zap-baseline", "web-client-security"]),
  extra("rate-limiting", "Rate limiting", "Login and other abusable endpoints limit repeated attempts.", ["rate-limit"]),
  extra("log-secrets", "No secrets in logs", "Passwords, tokens and personal data never reach the logs.", ["log-hygiene"]),
  extra("password-policy", "Password policy", "Short, common or guessable passwords are refused at sign-up.", ["password-policy"]),
  extra("open-redirects", "No open redirects", "Links and redirects cannot send users to an attacker's site.", ["web-client-security"]),
  extra("api-crashes", "API without server errors", "API routes answer without server errors, even to unusual input.", ["api-smoke", "api-fuzz"]),
  extra("broken-pages", "Dashboards without errors", "Every page a user can reach loads without script errors, failed calls or blank screens.", ["web-crawl"]),
  extra("business-flows", "Business flows", "The team's key journeys (sign up, order, pay) pass end to end.", ["flows", "api-scenarios"]),
  extra("cross-browser", "Cross-browser", "Key pages work in Chromium, Firefox and WebKit, on desktop and mobile sizes.", ["cross-browser"]),
  extra("visual-regression", "No unintended visual changes", "Pages look as approved; changes are reviewed.", ["web-visual"]),
  extra("realtime", "Real-time events", "Live updates require a login and reach every user on every server.", ["socket-fanout"]),
  extra("mobile", "Mobile app", "The mobile app's flows pass and its build has no known weaknesses.", ["mobile", "mobile-static"]),
  extra("api-contract", "No breaking API changes", "Changes to the API do not break existing clients.", ["api-contract"]),
  extra("config-drift", "Configuration documented", "Every environment variable the code reads is documented.", ["env-drift"]),
  extra("code-quality", "Code quality", "Type checks and linters pass, with no new problems.", ["code-quality"]),
];

const BY_ID = new Map(READINESS.map((i) => [i.id, i]));
export const readinessItem = (id: string) => BY_ID.get(id);
export const isReadinessId = (id: string) => BY_ID.has(id);
/** The tag that links an API scenario or a DB rule to an item: readiness:<id> */
export const READINESS_TAG = /^readiness:([a-z0-9-]+)$/;

/** Statuses an item can have in a readiness report */
export const READINESS_STATUSES = {
  verified: "Verified by VeriQ",
  issue: "Problem found",
  accepted: "Accepted risk",
  confirmed: "Confirmed by the team",
  expired: "Confirmation expired",
  not_applicable: "Not applicable",
  not_tested: "Not tested yet",
  needs_evidence: "Needs the team's test or confirmation",
} as const;
export type ReadinessStatus = keyof typeof READINESS_STATUSES;
/** A team confirmation stays valid this long */
export const READINESS_CONFIRM_DAYS = 90;
/** Evidence older than this no longer counts */
export const READINESS_EVIDENCE_DAYS = 30;

// ─── Which kind of project an item applies to ────────────────────────────────

/**
 * backend: an API, its database and server-side work. frontend: dashboards and web pages.
 * both: any project (delivery, monitoring, the team's practices). mobile: a mobile app.
 */
export type ReadinessSide = "backend" | "frontend" | "both" | "mobile";
export type ProjectSide = Exclude<ReadinessSide, "both">;

const FRONTEND_ITEMS = [
  "debouncing", "cdn", "images", "bundle-size", "error-boundaries", "xss", "privacy-policy", "cookie-consent", "analytics", "accessibility", "seo",
  "open-redirects", "broken-pages", "cross-browser", "visual-regression",
];
const BOTH_ITEMS = [
  "cold-starts", "error-tracking", "uptime", "alerts", "error-pages", "status-page", "rollbacks", "feature-flags", "kill-switches", "fallbacks",
  "postmortems", "dr-drills", "csrf", "session-expiry", "oauth-scopes", "two-factor", "dependencies", "least-privilege", "branch-protection",
  "code-review", "tests", "ci-cd", "staging", "dev-prod-separation", "preview-deploys", "versioning", "changelog", "infrastructure-as-code",
  "dns", "ssl-renewal", "secrets", "security-headers", "business-flows", "config-drift", "code-quality",
];
export const READINESS_SIDES: ReadonlyMap<string, ReadinessSide> = new Map<string, ReadinessSide>([
  ...FRONTEND_ITEMS.map((id) => [id, "frontend"] as const),
  ...BOTH_ITEMS.map((id) => [id, "both"] as const),
  ["mobile", "mobile"],
]);
/** The kind of project an item applies to; everything not listed above is about a backend */
export const readinessSide = (id: string): ReadinessSide => READINESS_SIDES.get(id) ?? "backend";

/** Checks that look at dashboards in a browser, or at a mobile app; the rest of a check list is about a backend or any project */
const FRONTEND_CHECKS = new Set(["web-crawl", "web-a11y", "web-caching", "web-debounce", "web-error-states", "web-visual", "lighthouse", "flows", "cross-browser",
  "web-client-security", "web-forms", "privacy-consent", "links-seo", "bundle-budget"]);
const MOBILE_CHECKS = new Set(["mobile", "mobile-static"]);
const ANY_CHECKS = new Set(["deps", "secrets", "sast", "code-quality", "test-results", "diff-coverage", "flaky-tests", "release-hygiene", "repo-protection",
  "infra-code", "least-privilege", "dns-health", "tls-dns-mail", "error-tracking", "cold-start", "zap-baseline", "container-iac", "license-sbom",
  "post-deploy-errors", "env-drift", "test-cases"]);
export const checkSide = (check: string): ReadinessSide =>
  check.startsWith("platform:") || ANY_CHECKS.has(check) ? "both" : FRONTEND_CHECKS.has(check) ? "frontend" : MOBILE_CHECKS.has(check) ? "mobile" : "backend";

/**
 * What a project is, from its stack: a web frontend is tested in a browser; an API stack is a
 * backend, with dashboards too when one of its environments lists some; Django and Laravel apps
 * usually render pages as well; "other" may be anything.
 */
export function projectSides(stack: string | null | undefined, o: { webApps?: boolean } = {}): ProjectSide[] {
  if (stack === "web-frontend") return ["frontend"];
  if (stack === "django" || stack === "laravel") return ["backend", "frontend"];
  if (stack === "other" || !stack) return ["backend", "frontend", "mobile"];
  return o.webApps ? ["backend", "frontend"] : ["backend"];
}
export const appliesTo = (side: ReadinessSide, sides: readonly ProjectSide[]) => side === "both" || sides.includes(side);
/** The checks of an item that fit the project (all of them when none fit) */
export function checksFor(item: ReadinessItem, sides: readonly ProjectSide[]): string[] {
  const fit = item.checks.filter((c) => appliesTo(checkSide(c), sides));
  return fit.length ? fit : item.checks;
}
