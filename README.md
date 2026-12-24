# VeriQ QA Platform

VeriQ combines a deterministic QA engine, a multi-tenant API, a React dashboard,
and a hosted job runner. It tests APIs and web apps, imports scanner/test reports,
tracks findings across runs, and gives CI a quality gate. AI is off by default.

**Current implementation:** 82 plugins (18 original + 64 additions), OpenAPI/Postman
imports, multiple CLI authentication strategies, a versioned local plugin SDK,
private S3-compatible evidence storage, platform MFA/OIDC, configurable plan quotas,
hosted evidence, issue discussions/snapshot delivery, trends/exports, UAT sign-off, and the
supplied VeriQ green/navy branding. External integrations are optional and disabled
until configured; prices and deployment remain deferred.
Some checks wrap external report formats; registration alone is not test coverage.

- [Run and configure the 36 additions](docs/PLUGINS.md)
- [Architecture and delivery status](docs/ARCHITECTURE.md)
- [Validation results and root-cause fixes](docs/VALIDATION.md)
- [Implementation plan](docs/IMPLEMENTATION-PLAN.md)
- [Current checkpoint and remaining-work prompt](docs/REMAINING-WORK-PROMPT.md)
- [External-service and deployment acceptance](docs/OPERATIONAL-ACCEPTANCE.md)

> **Platform:** this folder also holds the QA platform. `apps/api` is the
> multi-tenant control-plane API (organizations, clients, projects, environments,
> credentials vault, runs, issues). See [apps/api/README.md](apps/api/README.md).
> The engine below uploads runs to it with `--upload`.

A plugin-first QA agent for any web API and its dashboards. It finds routes
in Express source or imports OpenAPI/Postman definitions, selects checks, runs them
against the configured API and web apps, triages
the results and posts one report with a pass/fail gate.

**The engine makes zero LLM calls.** Every check uses a deterministic tool or rule.
Infrastructure and external scanner costs depend on your setup; no AI provider
or AI usage charge is required by this engine.

```
discover routes (TS AST) → select by git diff → run plugins → triage → report + gate
```

## Original checks (18 plugins)

| Plugin | Type | What it catches |
|---|---|---|
| `route-auth` | static | Routes without `auth()` that are not on the public allowlist, privileged routes without roles, routes with no handler, routes shadowed by an earlier `/:param` route, duplicates |
| `env-drift` | static | Env vars the code reads but `.env.example` doesn't document, and likely name mismatches (`DATABASE_URL` vs `MONGODB_URI`) |
| `secrets` | static | Committed `.env` files and hard-coded keys (built-in rules plus `gitleaks` when installed) |
| `deps` | static | `npm audit` on the backend lockfile |
| `health-cors` | live | Health check, security headers, CORS rejects unknown origins and allows the dashboards; look-alike origins (`startsWith`/`endsWith`/`includes` checks), the `http://` version of an HTTPS dashboard and the `null` origin must be rejected too |
| `api-auth` | live | Every protected route returns 401 without a token or with a bad token, and 403 for a disallowed role. Confirms unprotected routes live |
| `api-smoke` | live | Every parameter-free GET with the right role: no 5xx, not slow |
| `tenant-isolation` | live | User B cannot read (or, on the CI database, edit) user A's records |
| `api-fuzz` | live | Schemathesis property-based fuzzing from an OpenAPI spec generated from the routes + zod schemas |
| `socket-fanout` | live | Socket.IO: connections without a token or with a tampered token are refused; a logged-in user connects on every instance; an event reaches the user's sockets on every instance (shared adapter, e.g. Redis); another tenant's socket doesn't receive it (`io.emit` to everyone); the per-user connection cap holds |
| `load-smoke` | live | A short burst of concurrent GETs (capped at `load.maxRps`, built in, no k6 needed): error rate, p95 latency, response times that grow under load; 429s from the rate limiter are reported separately |
| `zap-baseline` | live | Passive security scan of the API and dashboards: OWASP ZAP baseline when installed (or in Docker), otherwise built-in rules: readable `.env`/`.git`/dumps, stack traces and database errors in error responses, login cookies without Secure/HttpOnly/SameSite, version numbers in `Server`, dashboard security headers and public source maps, HTTP not redirecting to HTTPS, directory listings |
| `web-crawl` | dashboard | Logs in to the admin and business dashboards and visits every reachable page: uncaught JS errors, console errors, failed API calls (5xx, 401 after login, CORS blocks), broken assets, blank pages, pages that bounce back to login, slow pages |
| `web-a11y` | dashboard | axe-core WCAG 2 A/AA on every crawled page, grouped per rule |
| `lighthouse` | dashboard | Lighthouse (desktop) on key dashboard pages after logging in: performance score, LCP, TBT, layout shift, best practices, with the biggest savings and an HTML report per page |
| `flows` | dashboard | Scripted business flows (create an order, invite a teammate) from `qa-flows/*.ts`, logged in, in a real browser: the step that failed, a screenshot, server and console errors during the flow; flows that change data run only with `allowMutations` |
| `mobile` | mobile | Maestro flows (`qa-mobile/*.yaml`) on a device or emulator for the Flutter apps: each failed flow with Maestro's message and screenshot; account logins reach the flows as variables. Skipped when Maestro or a device isn't available |
| `web-visual` | dashboard | Screenshot of every page compared with an approved baseline (pixel diff image in the report) |
| `cold-start` | live | Runs before every other check: the first request to the API and each dashboard against the ones right after it, each on a new connection and split into DNS, connect, TLS and server time; names hosting that scales to zero (Vercel, Cloud Run, Lambda, Render, Fly.io, Heroku…) |
| `error-pages` | live | The API's answers to a missing route, a body that isn't valid JSON and an id in the wrong format: a short 4xx, never a 500, a stack trace or a database error (Node.js, Python, PHP, Java, .NET, Go, SQL and ORM errors); read-only |
| `web-caching` | dashboard | Each dashboard's own files: versioned files cached long, HTML and unversioned scripts not (else a deploy leaves users on a blank page), text compressed, a CDN in front that answers repeat requests from its cache. Skipped for an app on 127.0.0.1 |
| `web-debounce` | dashboard | Types into each search or filter box at a fast typist's pace and counts the requests sent for parts of the word |
| `pagination` | live | Each list route: page information in the answer, a page size it honours (limit, per_page, pageSize…) with a default, and a maximum (limit=100000 must not return thousands); read-only |
| `time-format` | live | Every date and time in the list answers carries a time zone (ISO 8601 with Z or an offset); flags times without one and times formatted for display; read-only |
| `idempotency` | live, configured | The writes you name sent twice at once and once more after (double click, retry), with your Idempotency-Key if any; one effect, measured by your GET. Disposable environments only |
| `webhook-replay` | live, configured | Your webhook events signed like the provider (Stripe, GitHub, Shopify, Standard Webhooks/Svix, HMAC), delivered again, twice at once and an older one late; processed once, measured by your GET. Disposable environments only |
| `ssrf` | live | Internal addresses in ten disguises sent to the URL fields you name (a public URL as the control) and to guessed URL parameters; a listener on 127.0.0.1 catches the server's requests when the API runs on the test machine |
| `ai-safety` | live, configured | Your AI endpoint: six prompt-injection forms (answers checked for a code only obedience produces), system-prompt leaks of phrases you mark, an input over the context, streaming of a long answer, and retrieval isolation between two accounts. About 11 requests a run, on your AI credits |
| `password-storage` | code + database | Passwords hashed with fast digests or weak settings in Node.js, Python and PHP code (createHash, hashlib, md5(), bcrypt cost < 10, low PBKDF2 iterations, Django/passlib/Laravel/werkzeug settings), and each password column's stored format (bcrypt cost, Argon2, scrypt, PBKDF2, unsalted digests, plain text): counts only, never a value |
| `db-schema` | database | Read from the catalog of PostgreSQL, MySQL/MariaDB, SQL Server, Oracle, SQLite or MongoDB: references without a foreign key or an index, identity columns (email, username, slug, sku…) without a unique index, duplicates (also in different letter case) and orphans already in the data, repeated and unused indexes, tables read in full, tables without a primary key; read only |
| `row-locking` | code + database | Balances, points and stock read, changed in the app and written back without a row lock or an atomic update (Node.js, Python, PHP); in the database, a rule keeping them at zero or above and rows already below zero |
| `query-load` | live + database | Statements and connections per API request, counted on the database server: N+1 (statements growing with the page size), too many statements per request, a new connection per request, connections near the limit. Needs a quiet database (the fresh one in GitHub, or staging) |
| `migrations` | code + database | The migration tool (Prisma, Knex, Sequelize, TypeORM, Drizzle, Django, Alembic, Laravel, Doctrine, SQL files, Flyway), schemas changed at start-up instead, rollbacks that are missing, empty or refuse, dropped data; on a throwaway database the latest migration is rolled back and applied again and the structure compared. Runs last |
| `outbound-calls` | code | Calls to other services without a time limit (axios, got, fetch, http.request, requests, urlopen, httpx, aiohttp, Guzzle, curl), and retries that don't grow their waits (axios-retry, tenacity, urllib3, Laravel, retry loops) or no retries at all |
| `cron-monitoring` | code | Scheduled jobs (node-cron, NestJS @Cron, Bull, Agenda, Celery beat, APScheduler, Laravel scheduler, crontab, Kubernetes CronJobs, Vercel/Render crons) without a check-in that alerts when a run is missed |
| `error-tracking` | code | No error tracker, one installed but never started, Express/NestJS/Laravel errors that never reach Sentry, errors without a release, sampled-away errors |
| `structured-logs` | code + live | Plain-text or missing loggers, console/print calls bypassing the logger, no request id (in the code or in a response) |
| `least-privilege` | code + database | Wildcard IAM, AdministratorAccess, roles/owner/editor, Owner/Contributor, cluster-admin, `write-all` or unlimited workflow tokens, `pull_request_target` running PR code, root containers; an administrator database user |
| `repo-protection` | GitHub | The main branch's rules (direct pushes, force pushes, deletion, required approvals) and its recent history (commits without a pull request, merges without an approval), read with the workflow's token |
| `release-hygiene` | code + GitHub | No version numbers, a manifest that disagrees with the latest tag, an unversioned API, no changelog or release notes, a changelog missing the latest release |
| `infra-code` | code | Deploys to infrastructure no file defines; Terraform state committed, no remote backend, unpinned providers, missing lock file, literal secrets; `:latest` images |
| `dns-health` | live | No configuration: dangling CNAMEs (takeover), unresolved hosts, one name server, no CAA, SPF/DMARC, TTLs over a day, registration expiry from RDAP |
| `privacy-rights` | code (estimate) | No account deletion (or one that only hides the account) and no data export, from route and handler names |
| `web-error-states` | dashboard | Makes the dashboard's API calls fail inside the browser (500, then no connection; the server never sees them): the page keeps its navigation, says something failed, doesn't throw, retry without pause or log the user out. Also opens an address that doesn't exist |

**Uptime** (a project's Uptime tab) is not a check in a run: VeriQ's server checks each monitored,
verified environment every minute or as set (`UPTIME_ENABLED`, `UPTIME_TICK_MS`,
`UPTIME_RETENTION_DAYS`), opens an incident after two failed checks in a row and notifies the
channels that ask for `uptime.down` / `uptime.up`. Availability counts only checked time. It
connects only to public addresses (resolved on each check, the connection pinned to the checked
address) and follows no redirects.

## Quick start: apply VeriQ to a project

This repository is the product only. It holds no project's configuration in its root:
each project gets its own `qa.config.ts`. Three ways to get there, easiest first:

> **No server or domain yet?** You don't need one. Choose
> CI setup → *Not hosted yet: start it in GitHub for each test*: every run starts the app
> inside GitHub (with a fresh database) and tests it there (see "Apps that aren't hosted yet" below). On free hosting (Vercel, Netlify,
> Cloudflare Pages, Render…) use the address it gives you as the environment's URL. Either way
> every pull request also gets the checks that read only the code.

1. **Connect GitHub repo** (no commands). In the dashboard, open the project's **CI setup**
   tab, choose **Install VeriQ on GitHub** and pick the repository. VeriQ creates the API
   key, stores it as the repository secret `QA_PLATFORM_API_KEY`, sets `QA_STAGING_URL`, and
   opens a pull request with `.github/workflows/qa.yml` and `qa.config.ts`. Review and merge.
   If the repository already has an older `qa.yml` or `qa.config.ts`, the pull request updates
   them (shown as a change you review); untick *Update VeriQ's files* to keep yours. No other
   file is touched. The server operator registers the
   GitHub App once: [`deploy/GITHUB-APP.md`](deploy/GITHUB-APP.md).
2. **`qa setup`** (one command). Asks for the staging URL, writes the config, `.env.qa` and the
   workflow, and runs the source checks: `node ../qa-agent/bin/veriq.mjs setup`
   (`--yes` for no questions). `npm run build:cli` makes `dist/veriq.mjs`, one file that runs
   without this monorepo.
3. **`qa init`** (step by step, below).

The generated `qa.config.ts` for an Express backend uses `backend: { dir: ".", auto: true }`:
the routes index, app file, API prefix, health path, login route and the routes that are
public by nature are read from the code on every run, so nothing goes stale when the code
moves. Any value set in the config wins over detection.

```bash
npm ci                                                   # in this folder (Node 20 or newer)
cd ../your-project                                       # the project to test
node ../qa-agent/bin/qa.mjs init --ci --action YOUR-ORG/qa-agent@v1
#   finds the Express routes, the login route and the roles, and writes:
#   qa.config.ts         review the lines marked CHECK
#   .env.qa.example      variable names only; copy to .env.qa and fill in (never commit .env.qa)
#   .github/workflows/veriq.yml   source checks on every pull request (with --ci)
#   .gitignore           gains .env.qa and qa-out/
node ../qa-agent/bin/qa.mjs run --suite pr               # source checks, no server needed
node ../qa-agent/bin/qa.mjs run --suite staging          # live, read-only, needs QA_BASE_URL and the accounts
open qa-out/report.html
```

`init` never overwrites a file. Without Express source it writes an OpenAPI-based starter
(`--openapi openapi.json`). Routes that are public by nature (login, health, webhooks) are
accepted; every other route without auth is listed as a commented suggestion, so it stays
reported until someone decides. A starter for business scenarios is in
[`examples/api-scenarios.yaml`](examples/api-scenarios.yaml).

Useful flags:

| Flag | Meaning |
|---|---|
| `--suite pr\|staging\|nightly\|local` | Which plugin list from `qa.config.ts` to run |
| `--only api-auth,tenant-isolation` | Run specific plugins |
| `--changed-from origin/main` | Test only routes in modules the diff touches (global files select everything) |
| `--base-url`, `--backend-dir` | Override `QA_BASE_URL` / `QA_BACKEND_DIR` |
| `--baseline` | Record every current finding as known (first adoption, see below) |
| `-v` | Debug logging |
| `--upload` | Send the run to the QA platform (`QA_PLATFORM_URL`, `QA_PLATFORM_API_KEY`, optional `QA_PLATFORM_ENV` or `--platform-env`) |

Exit codes: `0` gate passed · `1` gate failed · `2` config or usage error · `3` target unreachable.
The target is health-checked only when a selected check that will run talks to it, so a
static-only run (for example `--only secrets,code-quality`) is not failed by an unreachable
API. Likewise, route discovery problems stop a run only when a selected check reads routes.

Login body: by default the agent posts `{ identifier, password }` to `login.path` (plus
`device` for accounts that set one).
For other APIs set `login.bodyTemplate`, e.g. `{ email: "{{identifier}}", password: "{{password}}" }`.
Routes with ids: set `target.pathParams` (e.g. `{ orgId: "…" }`) so live checks and the smoke test
use real ids instead of a non-existent one.

## GitHub Action

This repository is also a GitHub Action (`action.yml`). With the platform, nobody names it:
each VeriQ server serves the action to its customers' CI (`GET /api/v1/runner/action.tgz`,
unlocked by the project's API key), and the generated workflow downloads it:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }
- name: Get VeriQ
  shell: bash
  env:
    QA_PLATFORM_API_KEY: ${{ secrets.QA_PLATFORM_API_KEY }}
  run: |
    curl -fsSL --retry 3 -H "Authorization: Bearer $QA_PLATFORM_API_KEY" "$QA_PLATFORM_URL/api/v1/runner/action.tgz" -o "$RUNNER_TEMP/veriq.tgz"
    mkdir -p .veriq-action && tar -xzf "$RUNNER_TEMP/veriq.tgz" -C .veriq-action
- uses: ./.veriq-action
  with:
    suite: pr
    platform-url: ${{ env.QA_PLATFORM_URL }}
    platform-api-key: ${{ secrets.QA_PLATFORM_API_KEY }}
```

The action always matches the server's version, and the source repository can stay private.
`npm run build:action` writes the bundle (`dist/veriq-action.tgz`); the API's Docker image
includes it.

On a pull request it tests only the routes the PR touches, posts one PR comment that
updates on every push, puts annotations on the changed lines, sets a **QA gate** commit
status linking to the run on the platform, and fails the job when the gate fails. After a
staging deploy (`after-deploy: true`, `wait-for-deploy: true`, `base-url: …`) it waits for
the new build, reports the deployment and links the run to it. A frontend has no health
endpoint that restarts, so its staging job waits for the deploy checks its host posts on the
commit instead (`wait-for-checks: "Workers Builds: *staging*"`, comma-separated, `*` wildcards;
Cloudflare Workers Builds, Vercel, Netlify…): it never waits on its own jobs, stops at once
when the deploy failed or was skipped, and needs `checks: read`. Cloudflare reports all builds of a
Worker under one name: a commit that one of them deployed is tested, also when another one failed. With `platform-environment`
each environment's job waits only for its own deploy: a check whose name has a word only
another environment of the project has (its name, dashboard names or host names, e.g.
"business" in "Workers Builds: shop-staging-business") and none of this environment's own is
skipped, so one dashboard's failed build doesn't stop another's test (if no check names the
environment, after two minutes it waits for all of them). A failed, skipped or timed-out
deploy is also uploaded to the platform as a "Couldn't test" run for that environment, with
the reason and the build log link; it opens and fixes no issues. A push that changes only
VeriQ's own files (the workflow, `qa.config.ts`, `qa-known-issues.json`), such as the merge of
the setup pull request, does not wait for a new deploy: it tests what is deployed now, so the
first run covers the code that is already live (a backend still waits for a healthy server). With `platform-accounts: true`
the test-account logins come from the platform's vault instead of CI secrets.

**Setting up a project:** with the GitHub App on the server, *New project* goes from the repository to the
first run on one page: it suggests the staging branch, apps, login pages and roles, checks each address,
takes the test accounts and opens the setup pull request. An unfinished setup can be continued.

An issue is marked fixed by a full run that no longer finds it, and only by one of the same environment
(live checks) or the same repository (code checks). Found in several, it needs a clean run of each.

**Frontend projects** (stack *Frontend / web app*): the generated `qa.config.ts` has
`backend: false` and lists the staging dashboards of the picked environments (one environment
per dashboard host, since a verification covers one host). Pull requests get the secret scan;
each push to the staging branch runs one job per environment that waits for the deploy checks,
then logs in and crawls the dashboards (`web-crawl`, `web-a11y`); nightly adds Lighthouse.
A run tied to a platform environment (`platform-environment`) takes the dashboards' URL, login
page and account from that environment each time (log line "Dashboards from the platform: …"),
so a URL changed in VeriQ needs no edit to the repository; the file's list is used for runs
without the platform, and its per-dashboard extras (`selectors`, `sourceDir`, `excludePaths`)
apply by name. `QA_PLATFORM_WEB=false` keeps the file's list.
If Cloudflare's Bot Fight Mode blocks GitHub's runners, add a Cloudflare API token once in
CI setup → *Cloudflare bot protection*. Each staging or nightly run then allows its own
runner's IP on the site's zone (an IP Access rule set to Allow) for the run and removes it
afterwards; rules left by a killed run are removed by a later run after an hour. The token is
checked with Cloudflare when saved and encrypted in the vault like test-account passwords, and
only the project's CI key reads it. For bot protection other than Cloudflare's, run those jobs
on your own runner with a fixed IP instead: CI setup → *Runner for staging and nightly* (see
[deploy/SELF-HOSTED-RUNNER.md](deploy/SELF-HOSTED-RUNNER.md)).

**Apps that aren't hosted yet** (CI setup → *Not hosted yet: start it in GitHub for each test*).
The workflow has one job, run on every pull request, every push to the chosen branch and
nightly. It starts the app inside the runner and tests it at `http://127.0.0.1:<port>`.
- **Fill in from your repository** (with the GitHub App, owners and admins): VeriQ reads the
  repository's code through the API, without changing anything or keeping any file, and suggests
  the settings: Node.js (Express, NestJS, Fastify, Koa, hapi, AdonisJS; Next.js, Nuxt, Remix,
  Angular, Astro, SvelteKit, Vite, Create React App), Python (Django, FastAPI, Flask; pip,
  Poetry, uv, Pipenv) and PHP (Laravel, Symfony, Slim). It finds the install, build, migration
  (Prisma, Knex, Sequelize, Drizzle, project scripts, Django, Alembic, Flask-Migrate, Artisan,
  Doctrine), seed, start command, port, health route, a dashboard's login page, the databases
  and the `DB_*` variables the framework reads, and names `.env.example` keys of outside
  services (Stripe, SendGrid, AWS…) as secrets to give test values. Each value shows the file
  (and line) it came from; what can't be found is listed to check. One app per workflow: in a
  repository with several, you pick which.
- The job's `services:` start the ticked databases empty for every run: PostgreSQL 16, MySQL 8,
  MariaDB 11, MongoDB 7, Redis 7, SQL Server 2022 and Oracle 23 Free (SQLite is a file, nothing
  to start; MySQL and MariaDB share port 3306, so one of them). The app gets `PORT`, their URLs
  (`DATABASE_URL`, `MONGODB_URI`, `REDIS_URL`, `ORACLE_CONNECT_STRING`…), the plain
  *Environment variables* you set (they win over the database ones) and the repository secrets
  you name, as environment variables.
- Language: Node.js is on GitHub's runner. Python apps get `actions/setup-python` (3.12) and PHP
  apps `shivammathur/setup-php` (8.3, Composer, and the extensions of the ticked databases).
- The action's `app-*` inputs do the rest, in order:
  - copy `.env.example` to `.env` if there is no `.env`;
  - install (from the lockfile unless `app-install` is set), then `app-build`, then
    `app-migrate` (the schema), then `app-seed`, which should create the environment's test
    accounts;
  - start `app-start` in the background and wait until `app-url` answers (any HTTP status);
  - test it (a pull request tests the PR's own code: for a frontend, `web-crawl` and
    `web-a11y` join the pr suite);
  - print the end of the app's output and stop it.
- If preparing, starting or answering fails, the job fails with the reason. The run is also
  uploaded as "Couldn't test" with that reason (`qa report-problem`).
- The environment's URLs are on 127.0.0.1, so it needs no domain verification. Runs from
  VeriQ's server (Run now, schedules) can't reach it and say so.
- The typed commands reach the job only as environment variables. They are checked to be one
  printable line without `${{`, and run with `bash -c`.

The workflow needs `permissions: { contents: read, pull-requests: write, statuses: write }`
(plus `checks: read` with `wait-for-checks`).
All inputs and outputs are in `action.yml`; a complete workflow is in
`workflows/qa-platform.example.yml`, and the dashboard's **CI setup** tab generates it with
your project's IDs plus a starter `qa.config.ts` (a plain object, no imports needed), or opens
it as a pull request with **Connect GitHub repo**.
`npm run test:action` builds the bundle, installs it the way the action does and tests it end
to end against fake GitHub and platform APIs.

## Hosted runs and schedules

The platform can also run the checks itself: **Run now** on a project's Runs tab, or a
**Schedule** (every night, weekdays at 09:00, every 6 hours…, in your time zone). A
hosted runner (`apps/runner`) tests the deployed environment from the project profile
that CI uploads, with the test accounts stored on the platform. It only tests domains
you've verified, never runs two jobs on one environment at once, sends write requests
only to environments marked disposable, and keeps to 120 requests a minute. See
`apps/runner/README.md`.

## Notifications and client reports

**Notifications** (organization → Notifications): Slack, email or a signed webhook when a
gate fails, passes again, a fixed issue comes back, the environment is unreachable or a
hosted run couldn't run, per project. Every channel has a "Send test" button and a
message history with retries. **Reports** (organization → Reports): pass rate, runs per
day, open/fixed/returned issues for a client or a project over any period; download as
PDF (print layout), export issues as CSV, or send the client an expiring share link that
opens without an account and contains no request details. The pass rate counts only runs
that tested the code: a run that couldn't test the environment (the target didn't answer,
a test account couldn't log in) is a setup problem, shown apart under Runs → *Couldn't
test*, opening no issue. The report lists the checks that ran and, for each open issue,
which check found it, where it is (pages and elements, or file and line) and how to fix it.

**Acceptance (UAT)** (project → Acceptance): a release is a list of acceptance criteria
(a user story or rule, optional Given/When/Then steps, a linked scenario and a run as
evidence). Owners, admins and developers record each result (passed, failed with a note,
blocked with a note); viewers can read. An owner or admin signs the release off only
when every criterion passed, or rejects it with a reason; the decision is recorded with
their name and time and locks the release until it is reopened with a reason. Every
change is in the audit log, and the report downloads as Markdown (or JSON from the API).
A criterion linked to an API scenario shows the scenario's latest uploaded result with a
link to its run; one click attaches that run as evidence. The criterion form suggests the
scenario names from recent runs.

## Production readiness

Each project's **Readiness** tab tracks a 103-item production checklist (database, performance,
reliability, security, delivery, payments, privacy, AI) plus VeriQ's own extra checks, and says
how each item is known: VeriQ's tests, the team's own tagged tests, or the team's confirmation.
- An item VeriQ checks is verified only by a run in the last 30 days that actually tested it
  and found nothing. The engine records per check which items it exercised (from its settings,
  e.g. `web-client-security` tests cross-site scripting only with XSS cases), and tags each
  finding with its item (the check's tags, its rules, the CWE).
- API scenarios and DB rules tagged `readiness:<id>` verify business items such as refunds.
- Items no tool can test (backups, postmortems) are confirmed by the team, with a note and an
  optional link, and asked again after 90 days.
- Reports and share links include the statuses, never the notes or links.

The full list, with each item's id, how it is known and today's limits, is in
[docs/READINESS.md](docs/READINESS.md) (generated from `packages/shared/src/readiness.ts`).

The **App map** tab shows what VeriQ knows about a project (routes and who may call them, each
dashboard's pages, roles and test accounts, checks that ran) and what it doesn't know yet; the same
map downloads as JSON for tools. Format and sources: [docs/APP-MAP.md](docs/APP-MAP.md).

The **Test cases** tab holds a team's own tests in one format (API steps, dashboard journeys,
database rules, manual steps), each approved by a person before it runs: [docs/TEST-CASES.md](docs/TEST-CASES.md).

**Write with AI** on that tab adds drafts written from the App map, for a person to approve:
[docs/TEST-DESIGNER.md](docs/TEST-DESIGNER.md).

VeriQ brings its own AI: the server names a model (Ollama or a hosted one), users need no key. It is
off until an organization turns it on in Settings; secrets are taken out before sending, and a log
shows what was sent: [docs/AI.md](docs/AI.md).

## Running the platform on a server

`deploy/` has everything for one server with Docker Compose: PostgreSQL, the API, the
dashboard behind nginx, automatic HTTPS with Caddy, and the optional hosted runner.
Accounts are invite-only by default (`SIGNUP_MODE`). See [`deploy/README.md`](deploy/README.md)
for setup, backups and upgrades.

## Setting it up in CI

- **Without the platform:** `qa init --ci --action <owner/repo@ref>` writes
  `.github/workflows/veriq.yml`, which runs the `pr` suite (source checks) on every pull
  request through your copy of this repository's GitHub Action.
  Live suites after a deploy are added the same way with `suite: staging` and the
  `base-url` input, with the QA accounts as repository secrets.
- **With the platform:** the dashboard's **CI setup** tab generates the workflow (or opens
  it as a pull request with **Connect GitHub repo**); the action comes from the server and
  test-account passwords stay in the platform's vault.
- This repository's own workflow (`.github/workflows/selftest.yml`) tests VeriQ itself on
  `test/fixture-api`, a fake backend with planted bugs. Its report is titled "VeriQ self-test:
  planted bugs (the gate must fail)": a failed gate there means every planted bug was found,
  and the workflow passes.

## Dashboards (Phase 2)

The three `web-*` plugins share **one** browser crawl per dashboard per run:

1. Open `<url><loginPath>` and log in through the real form with the configured
   account (e.g. admin dashboard → `admin`, customer dashboard → `userA`). Fields are
   auto-detected; set `web.apps[].selectors` if the form is unusual.
2. Visit the seed routes, every same-origin link found on each page, and (if
   `QA_ADMIN_WEB_DIR` / `QA_BUSINESS_WEB_DIR` point to a checkout of the dashboard
   repo) every absolute path in its React Router config.
3. Per page: collect errors, run axe, take a full-page screenshot.

The crawl is **read-only**: it follows links, never clicks buttons or submits forms
after login, and skips logout/delete paths (`excludePaths`). It caps at `maxPages`
per dashboard and groups `/orders/<id>` pages as `/orders/:id`.

Web plugins always run after the API plugins, because a dashboard login starts a
new session and invalidates that account's API token.

**Setup:** set the repo variables `QA_ADMIN_WEB_URL` and `QA_BUSINESS_WEB_URL`
(staging dashboard URLs), plus `QA_ADMIN_WEB_LOGIN` / `QA_BUSINESS_WEB_LOGIN` if the
login page isn't `/login`. Locally, put the same names in `.env.qa` and run
`npx playwright install chromium` once. If that download is blocked on your network,
point `QA_CHROMIUM_PATH` at an installed Chrome or Chromium instead (and add
`QA_CHROMIUM_ARGS=--no-sandbox` inside containers).

**Visual baselines:** run the workflow manually with *update_visual* ticked. It
uploads a `visual-baselines` artifact; review the screenshots, then commit the
folder into this repo as `visual-baselines/`. Baselines must come from CI (same
OS, fonts and browser), not from a laptop. Staging numbers and charts change daily,
so mask them: `canvas`, `time` and any element with `data-qa-mask` are hidden in
screenshots by default (`web.visual.mask`).

## Adopting on an existing codebase: the baseline

The first run on the current backend reports many existing issues. To start
gating new problems straight away without blocking every PR on old ones:

```bash
npm run -s qa -- run --suite nightly --baseline
git add known-issues.json && git commit -m "QA baseline"
```

Every finding gets a stable fingerprint (plugin + normalised title + route), so the
same bug keeps its fingerprint across runs. Where one route or file can have several
different problems with the same title (two Semgrep matches in one file, two query
shapes of one model, two parameterised tests), the plugin adds the exact identity, so
each stays its own finding. Findings that still share a fingerprint are never dropped
silently: the report lists them under the first one, which keeps the worst severity. Baselined issues still appear in reports,
marked **known**, but don't fail the gate. Remove an entry when it is fixed, or add
`"until": "2026-12-31"` to make an accepted issue block again after a date.

Fix the critical findings before you baseline. Don't baseline them.

## Reviewing findings: false positives, beta checks and the gate

On the platform, every issue can be reviewed as a **real problem**, a **false positive** or
**not applicable** (with why). A false positive or "not applicable" is also ignored with that
reason. Before its gate, a run reads the issues the team accepted or ignored on the platform
(`GET /runner/decisions`, with the project's API key) and treats them like entries of the
known-issues file, so a false positive marked once doesn't fail the next pull request. The
local file wins for the same fingerprint, and `--baseline` doesn't copy platform decisions into
it. Without the platform (or with `QA_PLATFORM_DECISIONS=false`) only the file counts.

Checks in **beta** (they read code patterns or infer from names, and haven't been measured on
customer projects yet: `outbound-calls`, `cron-monitoring`, `error-tracking`, `structured-logs`,
`least-privilege`, `infra-code`, `release-hygiene`, `privacy-rights`, `row-locking`,
`db-schema`) are **advisory**: their findings are reported, open issues and are marked
"advisory", but don't fail the gate. The project's **Checks** tab shows each check's reviews and
noise, suggests a change once enough reviews agree, and lets owners and admins make any check
blocking or advisory. A repository can decide too, and that wins for its runs:

```ts
gate: { failOn: "high", blocking: ["row-locking"], advisory: ["api-fuzz"] },
```

## Configuration (`qa.config.ts`)

- `publicRoutes`: routes that are meant to work without a token, as `"METHOD /path"` (globs allowed, e.g. `"GET /rules/*"`).
  Anything else without `auth()` is reported.
- `privilegedPrefixes`: route prefixes that must declare roles in `auth(...)`.
- `tenantIsolation.sharedResources`: detail routes that are intentionally readable
  across tenants. Add one only after confirming it is meant to be shared.
- `tenantIsolation.pairs`: extra list → detail pairs the auto-matcher can't infer
  (it pairs `GET /x` with `GET /x/:id` automatically).
- `globalPaths`: files whose change means "test every route".
- `suites`: which plugins run in which trigger.
- `gate.failOn`: lowest severity that fails the gate (default `high`).
- `backend: false`: a project without backend source (only dashboards or mobile apps); the checks that read backend routes are skipped. The secret scan still runs when the config sits in a git checkout (a frontend repository).
- `socket`, `load`, `zap`, `lighthouse`, `flows`, `mobile`: settings of those plugins (see the comments in `src/core/config.ts`).

## Safety rules built in

- Unauthenticated write requests are never sent to a live system. Static analysis
  reports those routes instead.
- Write requests with tokens only happen when `allowMutations` is on, which only the
  PR job enables on its throwaway database.
- Path params are filled with a non-existent ObjectId (`000…0`) unless the test
  collected a real id from the owner's own list.
- Requests are throttled under the backend limiter (120/min/IP); 429s are retried
  after `Retry-After`.
- The fuzzer skips `/auth/`, logout, delete, webhooks and payment callbacks.
- Tokens are redacted in every report (`Bearer $QA_TOKEN_USERB`).
- Response evidence never prints binary bodies or file downloads: an Excel, PDF or
  ZIP export is shown as `[Binary response not shown: Excel workbook (.xlsx), 18.3 KB…]`
  and a download as `[File download not shown: <name>, <size>…]`. Text evidence is capped
  and has emails, phone numbers, CNIC/card numbers and JWTs replaced (`<email>`, `<phone>`…),
  for every plugin. Use the finding's curl command to fetch the real response.
- Each finding carries a concrete next step (`remediation`): api-auth names the route's
  source line; the original checks have a per-check default.
- The dashboard crawler only follows links; it never clicks buttons or submits
  forms after login, and skips logout/delete paths.

## Adding a plugin

1. Create `src/plugins/<name>.ts` that exports a `QaPlugin` (`name`, `layer`, `needs`, `run(ctx)` returning `Finding[]`).
2. Register it in `src/plugins/index.ts`.
3. Add it to a suite in `qa.config.ts`.
4. Add a planted bug to `test/fixture-api` and an expectation to `test/selftest.ts`.

`ctx` gives you the discovered routes, the routes selected for this run, a throttled
HTTP client (`ctx.http`), logged-in tokens per account (`ctx.auth`) and the config.

Declare what the plugin really uses: `needs: ["baseUrl"]` when it calls the API (the CLI
then health-checks the target first). A `static` plugin that calls the API only for some
settings sets `usesTarget(ctx)`; a non-static plugin that never calls it returns `false`.

## Self-test

```bash
npx playwright install chromium     # once
npm run selftest                    # fixture API + dashboard + all non-fuzz plugins
SELFTEST_FUZZ=1 npm run selftest    # include Schemathesis (needs schemathesis or uvx)
SELFTEST_PART=main npm run selftest # only the detection checks (SELFTEST_PART=visual: only the baseline cycle)
npm run test:action                 # the GitHub Action, end to end (ACTIONLINT=/path/to/actionlint also lints generated workflows)
npm run runner:test                 # hosted runner end to end against the fixture API
npm run test:all                    # everything: engine, action, platform API, runner, dashboard browser tests
```

## Roadmap (next phases)

- Dashboard checks on every dashboard PR, using Cloudflare Pages preview deployments
- More recorded business flows per dashboard, and Maestro flows once the Flutter widgets have `Semantics` labels
