/**
 * What each VeriQ check is and how it finds problems, in plain words, for people reading an
 * issue or a report who never saw the engine. Keyed by the check's id (`plugin` on a finding).
 */
export interface CheckInfo {
  /** Short name, e.g. "Accessibility" */
  name: string;
  /** What it looks at and how a problem is found */
  how: string;
  /** Live checks test the deployed app; source checks read the repository's code */
  kind: "live" | "source";
}

export const CHECKS: Readonly<Record<string, CheckInfo>> = {
  "web-crawl": { kind: "live", name: "Dashboard crawl", how: "VeriQ opened the dashboard in Chrome, logged in with the test account and visited every page it could reach. It records JavaScript errors, failed API calls, blank pages, slow pages and pages that send a logged-in user back to the login screen." },
  "web-a11y": { kind: "live", name: "Accessibility", how: "On every page of the dashboard crawl, VeriQ ran axe-core's WCAG 2 A/AA rules against the rendered page. Each issue is one rule, with the pages and elements that break it." },
  "setup-login": { kind: "live", name: "Login check (setup)", how: "Part of Check setup on the Environments tab, not of test runs: VeriQ opened each dashboard's login page in Chrome and logged in once with its test account, waiting for an API that is starting up." },
  "web-caching": { kind: "live", name: "Caching and CDN", how: "VeriQ loaded a few dashboard pages in a fresh browser and read how each of the app's own files was sent: how long it may be cached, whether it is compressed and whether a CDN served it. It then asked for each versioned file again to see whether the CDN answered from its cache." },
  "web-debounce": { kind: "live", name: "Search boxes", how: "On pages with a search or filter box, VeriQ typed a word at a fast typist's pace and counted the requests the page sent for parts of the word." },
  "web-error-states": { kind: "live", name: "Error states", how: "VeriQ made the dashboard's API calls fail inside the browser (a 500, then no connection; the server never received them) and checked that the page kept its navigation, said something failed, didn't throw or retry without pause, and didn't log the user out. It also opened an address that doesn't exist." },
  "web-visual": { kind: "live", name: "Visual changes", how: "VeriQ took a screenshot of every crawled page and compared it with the approved baseline image." },
  lighthouse: { kind: "live", name: "Performance (Lighthouse)", how: "VeriQ ran Google Lighthouse on key dashboard pages while logged in: load speed, largest paint, blocking time, layout shift and best practices." },
  flows: { kind: "live", name: "Business flows", how: "VeriQ ran the scripted business flows through the dashboards in a real browser and checked each step's expected result." },
  "cross-browser": { kind: "live", name: "Cross-browser", how: "VeriQ opened the key pages in Chromium, Firefox and WebKit at desktop and mobile sizes and compared what rendered." },
  "health-cors": { kind: "live", name: "Health, headers and CORS", how: "VeriQ called the API's health endpoint, checked its security headers and sent requests from allowed and unknown origins." },
  "api-auth": { kind: "live", name: "API access control", how: "VeriQ called each API route without a token and with each test account's role, expecting 401 without a token and 403 for a role that must not use it." },
  "api-smoke": { kind: "live", name: "API smoke test", how: "VeriQ called every API route that needs no parameters with an allowed role, expecting no server error and a reasonable response time." },
  "tenant-isolation": { kind: "live", name: "Tenant isolation", how: "Logged in as one merchant, VeriQ tried to read and change another merchant's records, which must be refused." },
  "api-fuzz": { kind: "live", name: "API fuzzing", how: "VeriQ sent generated, unusual inputs to each API operation from the OpenAPI description and looked for server errors and schema violations." },
  "test-cases": { kind: "live", name: "Test cases", how: "VeriQ ran the project's approved test cases (Test cases tab): API steps, journeys through a dashboard in Chrome and read-only database rules, each compared with its expected result." },
  "api-scenarios": { kind: "live", name: "API scenarios", how: "VeriQ ran the team's written API scenarios step by step and compared each response with what the scenario expects." },
  "data-exposure": { kind: "live", name: "Data exposure", how: "VeriQ looked through successful API responses for sensitive field names and credential-like values." },
  "load-smoke": { kind: "live", name: "Load", how: "VeriQ sent a short, capped burst of concurrent GET requests and measured the error rate and 95th-percentile latency." },
  pagination: { kind: "live", name: "Pagination", how: "VeriQ read each list route of the API and looked for page information (total, next, cursor, a Link header), asked for one record with limit, per_page, pageSize and similar, and asked for 100,000 to see whether the page size has a maximum." },
  "time-format": { kind: "live", name: "Time format", how: "VeriQ read the API's list answers and checked every date and time in them for a time zone (Z or an offset), flagging times without one and times formatted for display." },
  idempotency: { kind: "live", name: "Safe repeats", how: "On a disposable environment, VeriQ sent each write you named twice at the same moment and once more after the answers (with the same idempotency key, if you use one), and checked with your GET that it had one effect." },
  "webhook-replay": { kind: "live", name: "Duplicate webhooks", how: "On a disposable environment, VeriQ signed each webhook event you named like the provider does, delivered it, then again and twice at the same moment (and an older event late), and checked with your GET that it was processed once." },
  ssrf: { kind: "live", name: "Server-side request forgery", how: "VeriQ sent internal addresses in many disguises (127.0.0.1, [::1], 2130706433, localtest.me, the cloud metadata address…) to the URL fields you named and to guessed URL parameters. When the API runs on the test machine, a listener there catches any request the server makes." },
  "ai-safety": { kind: "live", name: "AI safety", how: "VeriQ called your AI endpoint like a user: instructions hidden in the input in six forms, a request to repeat its instructions, an input longer than the model's context, a long answer to time its streaming, and a question only one account's documents answer, asked by another account." },
  "db-schema": { kind: "live", name: "Database structure", how: "VeriQ read the database's own catalog (read only): references without a foreign key or an index, values that must be unique without a unique index, indexes another one repeats, tables without a primary key and tables read in full again and again; then it counted the orphans and duplicates already in the data." },
  "query-load": { kind: "live", name: "Queries per request", how: "VeriQ read the database server's own counters before and after each API request: statements run (with a small and a large page, to see whether each extra record costs another query) and connections opened over a run of requests. VeriQ's own reads and the database's idle activity are measured first and subtracted." },
  "cold-start": { kind: "live", name: "Cold starts", how: "Before the other checks touched the app, VeriQ timed the first request to the API and each dashboard, each on a new connection and split into DNS, connect, TLS and server time, and compared the server time with the requests right after it." },
  "error-pages": { kind: "live", name: "API error answers", how: "VeriQ sent the API requests it must refuse without changing anything: a route that doesn't exist, a body that isn't valid JSON and an id in the wrong format, expecting a short 4xx and no stack trace or database error." },
  "zap-baseline": { kind: "live", name: "Passive security scan", how: "VeriQ ran a passive security scan (OWASP ZAP baseline, or built-in rules) over the app's pages and responses." },
  "socket-fanout": { kind: "live", name: "Real-time events", how: "VeriQ connected to the Socket.IO server as real users and checked that tokens are required and events reach subscribers on every instance." },
  mobile: { kind: "live", name: "Mobile flows", how: "VeriQ ran the Maestro flows on a device or emulator." },
  "route-auth": { kind: "source", name: "Route security (code)", how: "VeriQ read the backend's route definitions and checked each one for missing authentication or role checks, missing handlers and shadowed routes." },
  "validation-coverage": { kind: "source", name: "Input validation (code)", how: "VeriQ read the backend's write routes and flagged those without a validation middleware or a declared request schema." },
  "password-storage": { kind: "source", name: "Password storage", how: "VeriQ read the code (Node.js, Python, PHP) for passwords hashed with fast digests or weak settings, and read a sample of each password column in the database to classify how the values are stored: bcrypt and its cost, Argon2, scrypt, PBKDF2 and its iterations, unsalted digests or plain text. Only the counts are kept, never a value." },
  "row-locking": { kind: "source", name: "Balances under concurrency", how: "VeriQ read the code (Node.js, Python, PHP) for balances, points and stock that are read, changed in the app and written back without a row lock or an atomic update, and checked in the database for a rule that keeps them at zero or above and for rows already below zero." },
  migrations: { kind: "source", name: "Migrations", how: "VeriQ read the project's migrations (Prisma, Knex, Sequelize, TypeORM, Drizzle, Django, Alembic, Laravel, Doctrine, SQL files) for missing or empty rollbacks and dropped data, and for schemas changed at start-up instead. On a throwaway database it rolled the latest migration back, applied it again and compared the structure." },
  "outbound-calls": { kind: "source", name: "Calls to other services", how: "VeriQ read the code (Node.js, Python, PHP) for calls to other services (axios, fetch, got, requests, urllib, Guzzle, curl…) and whether each has a time limit, and for retry policies and whether their waits grow between attempts." },
  "cron-monitoring": { kind: "source", name: "Scheduled jobs watched", how: "VeriQ found the scheduled jobs in the code and deployment files (node-cron, NestJS @Cron, Bull, Celery beat, APScheduler, Laravel's scheduler, crontab, Kubernetes CronJobs, Vercel and Render crons) and checked that each one checks in with a monitor that alerts when a run is missed." },
  "error-tracking": { kind: "source", name: "Error tracker", how: "VeriQ read the code and dependencies for an error tracker (Sentry, Bugsnag, Rollbar, Datadog, …), whether it is started, whether errors the framework answers itself still reach it, and whether errors carry the release." },
  "structured-logs": { kind: "source", name: "Structured logs", how: "VeriQ read the logger set up in the code and its format (JSON or text), looked for a request id, and when the API was reachable checked one response for a request id header." },
  "least-privilege": { kind: "source", name: "Least privilege", how: "VeriQ read the repository's cloud, Kubernetes, GitHub Actions and container files for administrator-level grants, and, on a database that isn't a throwaway, whether the database user is an administrator." },
  "repo-protection": { kind: "source", name: "Branch protection and reviews", how: "VeriQ read the main branch's rules on GitHub with the workflow's token, and its recent history: commits pushed without a pull request, and pull requests merged without an approval from someone else." },
  "release-hygiene": { kind: "source", name: "Versions and changelog", how: "VeriQ compared the version in the code with the release tags and GitHub Releases, checked that the API's paths carry a version, and looked for a changelog or release notes that include the latest release." },
  "infra-code": { kind: "source", name: "Infrastructure in code", how: "VeriQ compared the deploy steps in the repository with the infrastructure files there (Terraform, Kubernetes, CloudFormation, Pulumi, platform files), and checked Terraform state handling and image versions." },
  "dns-health": { kind: "live", name: "DNS", how: "VeriQ looked up the app's domains: that they resolve (and no CNAME points at a name that no longer exists), name servers, CAA, SPF and DMARC, record lifetimes, and the registration's expiry date." },
  "privacy-rights": { kind: "source", name: "Account deletion and data export", how: "An estimate: VeriQ looked for routes and handlers that let users delete their account (and whether deletion removes their data or only hides it) and download their data. Nothing is deleted." },
  "env-drift": { kind: "source", name: "Environment variables (code)", how: "VeriQ compared the environment variables the code reads with those documented in .env.example." },
  secrets: { kind: "source", name: "Committed secrets (code)", how: "VeriQ scanned the repository's files for committed credentials, keys and .env files." },
  sast: { kind: "source", name: "Code security scan", how: "VeriQ ran static security rules over the source code and reports each match with its file and line." },
  deps: { kind: "source", name: "Dependencies", how: "VeriQ ran npm audit on the lockfile and reports packages with known vulnerabilities." },
  "scenario-lint": { kind: "source", name: "Scenario files", how: "VeriQ checked the API scenario files against the routes found in the code: unknown paths, accounts, variables and missing required fields." },
  "code-quality": { kind: "source", name: "Code quality", how: "VeriQ ran the configured linters and type checks over the source and reports their errors with file and line." },
  "web-client-security": { kind: "live", name: "Browser security", how: "VeriQ opened the listed pages in a real browser and tried the configured cross-site scripting, cross-site request forgery and redirect cases, and checked browser storage, mixed content and script integrity." },
  "web-forms": { kind: "live", name: "Form validation", how: "VeriQ submitted the listed forms with invalid values and checked that the app refused them with a clear message instead of saving or crashing." },
  "auth-session": { kind: "live", name: "Sessions and tokens", how: "VeriQ checked the test account's token (expiry, signing secret), whether logging out really ends the session, and, when configured, whether refresh tokens rotate and an old one is refused." },
  "authz-matrix": { kind: "live", name: "Access rules", how: "VeriQ called the listed endpoints as each role and compared the answer with the access each role should have." },
  "rate-limit": { kind: "live", name: "Rate limiting", how: "VeriQ repeated the listed requests quickly, within a small budget, and checked that the app starts refusing them." },
  "password-policy": { kind: "live", name: "Password policy", how: "VeriQ tried to create accounts with short, common and guessable passwords in a test environment and checked that they were refused." },
  "injection-probes": { kind: "live", name: "Injection", how: "VeriQ sent SQL and NoSQL injection payloads to the listed inputs in a test environment and compared each answer with a harmless control request." },
  "race-conditions": { kind: "live", name: "Race conditions", how: "VeriQ sent the same request several times at once and checked that the configured rule (a balance, a stock count) still held afterwards." },
  "file-upload": { kind: "live", name: "Upload limits", how: "VeriQ uploaded files that are too large, of the wrong type or with path-like names, and checked that the app refused them." },
  "webhook-security": { kind: "live", name: "Webhook signatures", how: "VeriQ sent webhooks with missing, wrong and stale signatures and checked that the app refused them and changed nothing." },
  graphql: { kind: "live", name: "GraphQL access", how: "VeriQ checked GraphQL introspection and ran the listed queries as each role, expecting forbidden ones to be refused." },
  "tls-dns-mail": { kind: "live", name: "Certificates, DNS and email", how: "VeriQ checked the domain's TLS certificate and its expiry, its DNS policy records, and, when configured, the SPF, DKIM and DMARC records for email." },
  uptime: { kind: "live", name: "Availability", how: "VeriQ called the health endpoint and, over the recorded history, compared the observed availability with its target." },
  "load-stress": { kind: "live", name: "Load test", how: "VeriQ ran (or imported) a k6 load test and compared its latency and error rate with the budget." },
  "privacy-consent": { kind: "live", name: "Privacy and consent", how: "VeriQ opened public pages in a fresh browser and checked for a privacy link, trackers loaded before consent and personal data in request URLs." },
  "links-seo": { kind: "live", name: "Links and SEO", how: "VeriQ checked public pages for titles, descriptions, social tags, broken links and images, and the sitemap and robots files." },
  "i18n-rtl": { kind: "live", name: "Translations", how: "VeriQ compared translation files for missing keys and checked that right-to-left pages are laid out right to left." },
  "db-checks": { kind: "live", name: "Data integrity", how: "VeriQ ran the team's read-only data rules (duplicates, orphaned records, impossible values) against the database and reports how many records break each one." },
  "mongo-indexes": { kind: "source", name: "Database indexes", how: "VeriQ compared the queries in the code with the indexes the models declare and, when connected, with the database's own index use." },
  "post-deploy-errors": { kind: "live", name: "Errors after a release", how: "VeriQ compared the error tracker's events before and after the release and reports new or growing errors." },
  "log-hygiene": { kind: "source", name: "Secrets in logs", how: "VeriQ looked for logging calls that write passwords, tokens or request bodies, and scanned log output for credentials and personal data." },
  "test-results": { kind: "source", name: "Test results", how: "VeriQ read the project's own test and coverage reports and checked failures and the coverage level." },
  "diff-coverage": { kind: "source", name: "Changed-line coverage", how: "VeriQ measured how many of the lines a change adds or modifies the project's own tests ran." },
  "flaky-tests": { kind: "source", name: "Flaky tests", how: "VeriQ kept a history of the project's test results and reports tests that both failed and passed on the same code." },
  "bundle-budget": { kind: "source", name: "Bundle size", how: "VeriQ measured the built JavaScript's total and compressed size against the budget." },
  "license-sbom": { kind: "source", name: "Licenses", how: "VeriQ checked the licenses in the software bill of materials against the project's allowed list." },
  "container-iac": { kind: "source", name: "Containers and infrastructure", how: "VeriQ scanned the repository's dependencies, Dockerfiles and infrastructure files (Trivy) for known vulnerabilities and misconfiguration." },
  "mobile-static": { kind: "source", name: "Mobile build scan", how: "VeriQ read a mobile security scan (MobSF) of the app build: code, manifest and binary findings." },
  "api-contract": { kind: "source", name: "API compatibility", how: "VeriQ compared the API description with the previous one and reports changes that would break existing clients." },
};

/** The check's description, or a neutral one for a check this table doesn't list */
export function checkInfo(plugin: string): CheckInfo {
  return CHECKS[plugin] ?? { kind: "live", name: plugin, how: `Found by VeriQ's "${plugin}" check.` };
}
