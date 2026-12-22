# VeriQ checks and configuration

There are 53 registered checks: 18 existing plugins and 35 additions. Registration
does not mean all checks ran. A missing prerequisite is **skipped**, invalid input or
a failed tool is **errored**, and an errored selected check fails the CLI gate.
Review the coverage table in every report before drawing conclusions.

Checks in **beta** report their findings as **advisory**: shown, opening issues, but not failing
the gate until the team's reviews show they are accurate (see the README, "Reviewing findings").
They are `outbound-calls`, `cron-monitoring`, `error-tracking`, `structured-logs`,
`least-privilege`, `infra-code`, `release-hygiene`, `privacy-rights`, `row-locking` and
`db-schema` (`BETA_CHECKS` in packages/shared/src/review.ts, with the reason for each).
`gate.blocking` / `gate.advisory` in qa.config.ts or the platform's Checks tab change that.

The root nightly suite includes all 53. Active checks require explicit settings;
they are not guessed from a production application's route names.

## Start on a real project

To run the platform locally, start the API with the generated secrets described in
`apps/api/README.md` (`npm run api:dev`), then start `npm run dashboard:dev` in a
second terminal and open `http://localhost:5173`. Create your own account/project.
The default local database persists in `apps/api/.data/`; test suites use disposable
in-memory databases. No cloud service is required for this local setup.

1. `npm ci` (Node 20 or newer).
2. In the target project's folder run `node <path-to-veriq>/bin/qa.mjs init`
   (`--backend-dir <dir>` when the backend is elsewhere, `--ci` for a pull-request
   workflow). It reads an Express backend in TypeScript or JavaScript (ES imports or
   `require`, routes mounted from a routes index or declared in it), finds the API
   prefix, the login route and its identifier field, the roles and the routes without
   auth, and writes `qa.config.ts`, `.env.qa.example` and optionally
   `.github/workflows/veriq.yml`. It adds `.env.qa` and `qa-out/` to `.gitignore` and
   never overwrites a file. Only routes public by nature (login, health, webhooks,
   verification) go into `publicRoutes`; the other open routes are commented
   suggestions and stay reported. `examples/veriq.config.ts` shows every option.
3. Without Express source: export OpenAPI 3.0/3.1 or a Postman 2.1 collection and run
   `init --openapi <file>` (`backend: false`, `discovery.file` relative to the config).
4. Configure the deployment URL and dedicated QA accounts using environment
   variables. Keep mutations disabled for the first live run.
5. Run `npm run qa -- discover -c <config>` and inspect the route inventory.
6. Run `npm run qa -- run -c <config> --suite local`. Review `qa-out/report.html`.
7. Add explicit authorization cases, artifacts and web pages, then expand suites.
8. Add `--upload` with platform credentials when deploying the platform. Cloud
   evidence storage is optional and is configured on the API server.

OpenAPI imports do not fetch external references; bundle them first. Paths are
used literally, independent of the OpenAPI servers URL. Include a server base path
in the configured target URL when necessary. Roles use `x-veriq-roles`; OAuth
scopes are not assumed to be application roles. Postman scripts are never executed.
Import does not infer role permissions from descriptions. Native readers for other
frameworks are not included; their exported API definitions work across stacks.

## Authentication

- Default/bearer: JSON login, configurable body template and token path. An account
  may supply `accessToken` from an environment variable instead.
- Cookie: `login.strategy: 'cookie'`, `cookieNames: ['session']`; only named session
  cookies are forwarded to the configured API origin.
- API key: `login.strategy: 'api-key'`, `headerName: 'x-api-key'`, account `apiKey`.
- OAuth2 client credentials: `strategy: 'oauth2'`, `oauth: { tokenUrl,
  clientIdEnv, clientSecretEnv, scope? }`. Token URL must be HTTPS. This is one
  service principal; do not label it as several different user roles.
- OTP second step: `login.otp: { path, codeEnv, challengePath, challengeField?,
  codeField? }`. Supply a fresh dedicated test-account code in the environment.
- Custom: `strategy: 'custom', customScript: './login.mjs'`. Default export receives
  `{account, http}` and returns headers. This is explicitly trusted local code.

Custom login modules and plugin modules are not accepted in hosted job profiles.
The existing hosted runner's bearer-only profile is intentionally restricted;
new login strategies currently run through the CLI/CI path.

## Plugin settings

Scripted business flows can replay across engines independently of the page-level
`cross-browser` check. Configure `flows: { browsers: ['chromium', 'firefox', 'webkit'] }`.
The default remains Chromium. Multi-engine results and screenshots include the
engine name; contexts are isolated. Install each requested engine. Missing engines
error the check rather than silently reducing coverage. Mutating flows execute once
per engine, so use disposable records and unique test data.

Settings live in `pluginSettings['plugin-name']`. Unknown fields in checked schemas
are rejected. `request` below means `{method?, path, account?, json?}`; method defaults
to GET. Paths are same-origin absolute paths. Active tests require **both**
`allowMutations: true` and `disposable: true`, with disposable QA records.

| Check | Required settings / behavior | Limits of current coverage |
|---|---|---|
| authz-matrix | `cases: [{...request, expectedStatuses: [403]}]` | Explicit cases; no automatic business-policy inference. Use valid bodies and verification flows for mass assignment. |
| auth-session | `account, protectedPath, logoutPath?, weakSecrets?, jwtProbes?, refresh?` | JWT probes plus optional explicit JSON refresh rotation/reuse/logout lifecycle. Access revocation is tested only when requested by policy. Password policy is the separate `password-policy` check. |
| rate-limit | `cases: [request], attempts (2–50), maxWindowMs` | Active; respects request budget and refuses impossible windows. Reports the configured threshold, not universal absence of limits. |
| password-policy | `cases: [{method?, path, account?, body, minLength?, checks?, commonPasswords?, acceptedStatuses?, rejectionStatuses?}]` | Active, disposable. Creates a distinct user per submission: strong-password positive control, then short/common/identifier passwords must be refused and (optionally) a 64-character passphrase accepted. Reports the configured candidates only, not general password strength. |
| data-exposure | No settings | GET responses with known params/accounts; flags secret fields, not arbitrary emails/phones without a data-ownership contract. Values omitted. |
| validation-coverage | No settings | Static route/schema evidence; handler validation may require review. Declared schemas are not proof of runtime enforcement. |
| sast | `report`, optional `run: true, rules, target, baseline` | Semgrep SARIF 2.1.0. Local rules required for execution. Baseline and changed-file filtering supported; absolute paths, `file://` URIs and relative paths are all matched against changed files and shown relative to the backend. Each match (rule, file, position) is its own finding. |
| api-contract | `baseline, current` OpenAPI files | Removed operations/media/responses/properties, required inputs, request type/enum/bounds restrictions, response type/enum/required guarantees. Operation parameters override path parameters. Bounded comparison subset; not a complete semantic compatibility engine. |
| test-results | `junit, coverage?, minLinePercent?, baselineLinePercent?, maxDrop?, execution?` | Imports JUnit/Istanbul or runs explicitly configured trusted local tests with fresh report paths. Retry markers remain visible as flaky. See CORE-COMPLETION.md. |
| diff-coverage | `lcov, base?, head?, repoDir?, minPercent?, include?, exclude?, defaultExcludes?, extensions?, missingFiles?` | Coverage of the executable lines a change adds or modifies, from the project's LCOV report and `git diff base...HEAD`. Changed files absent from the report are reported. Does not measure branch coverage or test quality. |
| code-quality | `typescript?: {tsconfig? \| output?}, eslint?: {paths \| report}, dart?: {dir? \| output?}, failOn?, baseline?, includeWarnings?, repoDir?, timeoutMs?` | The project's own `tsc --noEmit`, ESLint and `dart analyze`, run or imported; fails on diagnostics that are new compared with a committed baseline (`qa run --only code-quality --baseline`). Does not judge code style beyond the project's own rules. |
| flaky-tests | `junit (path, glob or list), record?, store?, maxRuns?, window?, minRuns?, minFlips?, maxFlakyTests?, repoDir?` | Records each JUnit run in a bounded local history keyed by the tested commit and reports tests that failed and passed on the same clean commit, passed only after a retry, or keep changing result. Findings are medium; `maxFlakyTests` adds a blocking limit. Does not rerun tests itself. |
| mongo-indexes | `static?, knownIndexes?, ignoreModels?, live?: {uriEnv, database?, maxCollections?, profiler?, minDocsExamined?, unusedAfterDays?, timeoutMs?}` | Static: Mongoose models, declared indexes and code queries; a query whose filter fields start no index is reported, plus duplicate and redundant indexes. Live (read-only): real indexes, `explain` of the same shapes, unused indexes from `$indexStats`, and full scans already in the profiler. Dynamic filters are counted, not guessed. Each query shape or index is its own finding (target `User { fcmToken }`). An index MongoDB refuses to build (an unsupported operator such as `$ne` in `partialFilterExpression`) is reported statically; live mode also reports declared indexes missing from the database. |
| log-hygiene | `source?, logs?, pii?, ignoreEmailDomains?, canary?: {method, path, json, logs, settleMs?}` | Logging calls that write request bodies, headers or password/token values; log files scanned for passwords, tokens, keys, cards and personal data (values never shown); in a disposable environment a canary value sent to the API is searched for in new log lines. |
| api-scenarios | `files (path, glob or list), tags?, excludeTags?, snapshotDir?` | Multi-step functional API tests written in YAML/JSON: chained requests as QA accounts or anonymous, status/time/header/JSON/JSON Schema/snapshot assertions, saved variables, cleanup that always runs, tags for smoke/regression/UAT, JSON and JUnit reports. Writing scenarios need `allowMutations` and `disposable`. A `readiness:<id>` tag links a scenario to a production-readiness item (docs/READINESS.md); a failed scenario is also a failed business flow. |
| scenario-lint | uses the `api-scenarios` settings | Static (no target): each scenario step against the discovered routes. Reports paths or methods the backend does not have, unknown accounts, `{{variables}}` used before anything defines them, success expected from a route the account may not call (no account, or a role the route does not allow), and bodies missing fields the route's zod validation requires. Expectations of refusal are never questioned. |
| db-checks | `database: {type, urlEnv?, database?}, files, tags?, excludeTags?, timeoutMs?` | Read-only data-integrity rules on MongoDB, PostgreSQL or MySQL/MariaDB (orphans, duplicates, impossible values) with expected counts; reports a count and a few redacted sample ids, never row contents. Each rule that ran is a case; a `readiness:<id>` tag (for example `readiness:unique-constraints`) links it to a production-readiness item. |
| injection-probes | `cases: [{name, method, path, account?, query?/json? with {{probe}}, kinds?, success? or resultPath?, control?, timeBased?}]` | NoSQL operator and SQL injection (boolean, error, optional time delay) on listed inputs, each judged against a control request and repeated; disposable environments only; no stacked or data-changing statements. |
| uptime | `requests: [request], maxMs?, history?, store?` | GET samples; optional bounded local observation history with coverage, gaps, outage episodes and an availability target evaluated only over observed time. Not a monitoring daemon: observations exist only when runs are scheduled. |
| tls-dns-mail | `host, port?, warnDays?, mailDomain?, dkimSelectors?, domainExpiresAt?` | TLS trust/expiry and DNS policy. No legacy-cipher enumeration; registration expiry is supplied, not a WHOIS guess. |
| race-conditions | `request, concurrency (2–10), verify, valuePath, expectedValue` | Active; verifies an application state invariant. Throttling is retained; timing stats do not prove server-side overlap. |
| file-upload | `path, account, field, maxAcceptedBytes, expectedStatuses?` | Active; bounded multipart invalid-type/traversal-name/oversized probes. Acceptance is not proof of remote code execution. |
| webhook-security | `cases: [{...request, signatureHeader, staleSignatureEnv?, state?}]` | Active POST probes; optional protected-state polling distinguishes acknowledge-and-ignore handlers from unauthorized processing and requires a valid-signature positive control. |
| web-client-security | `pages?`, `xssCases?`, `storedXssCases?`, `redirectCases?`, `clientRedirectCases?`, `csrfCases?`, `jsonCsrfCases?` (see sections below) | Storage-key heuristics, mixed resources, SRI, explicit reflected (HTML/attribute/script/URL contexts) and stored script-execution canaries, JSON/SPA CSRF, HTTP and client-side open-redirect probes and state-verified CSRF. Does not claim comprehensive XSS/open-redirect/CSRF detection. |
| web-forms | `cases: [{app,path,public?,form,fields:{selector:value},submit,errorSelector}]` | Active; explicit invalid cases, native/application feedback, crashes. Does not blindly submit every form. |
| cross-browser | `pages`, optional `browsers, viewports` | Chromium/Firefox/WebKit page errors, blank pages and overflow; existing flow files are not automatically replayed. |
| links-seo | `pages` with `public:true`, `maxLinks?, checkDiscoveryFiles?` | Public metadata/images and bounded same-origin HEAD probes. HEAD 405 is not called a broken link. No third-party crawling. |
| container-iac | `report`, optional `run:true, target, baseline` | Trivy filesystem vulnerability/misconfiguration/secret SARIF; pre-generated image scan SARIF may also be imported. |
| mobile-static | `report` OR `execution` | MobSF JSON code/Android manifest/iOS binary findings; execution uploads an APK/IPA to an explicitly configured server, requests a rescan and validates the result. Static analysis only. |
| post-deploy-errors | `release` plus `baseline,current` window files, or `source,windows` (NDJSON file or paged HTTP JSON) | Provider-neutral complete error windows; normalizes duration; source mode derives redacted fingerprints, requires complete pagination and a settled window, and exports both windows. |
| graphql | `path, forbidIntrospection?, cases:[{query,account?,shouldReject}]` | Active; introspection and explicit role/depth/cost query cases. Partial returned data counts as acceptance. |
| license-sbom | `file, allowedLicenses` | CycloneDX JSON. Complete SPDX expressions checked against project policy; does not make legal compatibility judgments or generate a dependency graph. |
| i18n-rtl | `baseFile,translations,rtlPages?` | JSON key parity and actual document direction/overflow. Does not infer untranslated natural-language strings. |
| privacy-consent | `pages,trackerHosts,privacyPath,observeMs?` | Fresh public browser sessions; configured trackers only. A technical observation, not a compliance certification. |
| load-stress | `report` OR `execution`, plus `maxP95Ms,maxErrorRate,minRequests?` | k6 summary import or bounded same-origin GET execution. Execution requires disposable/allowMutations, rate budget and installed k6; arbitrary scripts/cloud load remain separate. |
| bundle-budget | `directory,maxBytes,maxGzipBytes,baselineGzipBytes?,maxGrowthPercent?` | Recursive built JS total/gzip sizes; rejects symlinks and empty builds. |

Read the checked schemas in `src/plugins/expanded/` for exact optional defaults.
Missing browser engines are an error when requested; install them with
`npx playwright install chromium firefox webkit`. `QA_CHROMIUM_PATH` can select a
locally installed Chrome. WebKit is the browser engine, not the complete Safari app.

## External report formats

SAST/containers: SARIF 2.1.0, `runs[].results`. Explicit unsuccessful scanner
invocations are errors. Source snippets are omitted from platform findings because
scanner output can contain credentials. Keep raw reports under CI access control.

Error tracker adapter files:

```json
{"release":"v1.2.3","durationSeconds":300,"complete":true,"errors":[{"fingerprint":"stable-error-id","count":7}]}
```

`complete:true` means the exporter has consumed every page of the provider's API.
Compare complete baseline/current windows. Do not silently truncate an export.

Uptime history: `[{"at":"2026-11-12T00:00:00.000Z","available":true}]`.
Duplicate timestamps are rejected. This is a sample ratio, not an SLA calculation.

### Persistent uptime observations

```ts
uptime: {
  requests: [{ path: '/health' }],
  maxMs: 2000,
  store: { path: 'qa-history/uptime.jsonl', intervalSeconds: 300, retentionDays: 90,
           maxEntries: 50000, windowHours: 168, targetPercent: 99.5, minCoveragePercent: 80 },
}
```

Each run appends one record per request to a local JSON Lines file inside the config
directory: UTC time, `GET <path>` with any query replaced by `?[redacted]`, outcome,
HTTP status, latency and a reason. No headers, bodies or credentials are stored.

- `up` / `slow`: 2xx, under / over `maxMs`.
- `down`: an outage observation, either a non-2xx answer (`http`) or a `network` /
  `timeout` failure.
- `check-error`: the check itself could not run (for example its account could not
  authenticate). It is not an outage; the plugin still errors for that run.
- Missing observations are gaps. A successful observation covers at most
  1.5 × `intervalSeconds` after it (set this to your schedule's cadence). Time not
  covered, and time covered only by check errors, is unobserved: neither up nor down.

Summary per target over `windowHours`: coverage %, availability % over observed time,
down seconds, outage episodes and the longest one, and up to 50 gaps, written to
`<outDir>/uptime-history.json`. With `targetPercent`, a target below it is a finding,
but only when coverage is at least `minCoveragePercent`; otherwise the finding says
the target cannot be evaluated. Without a target, the history is reported only.

Safety and restarts: the file is validated before any request. A corrupt or future
line (clock moved back) errors the run and leaves the file untouched; links, absolute
paths, `..` and non-`.jsonl` paths are refused. Writes take a lock file (a lock older
than two minutes is treated as stale), merge with the current file, prune by
`retentionDays` and `maxEntries`, and replace the file atomically, so concurrent or
interrupted runs do not lose or half-write records. Because state is only this file,
a restart simply continues from it. This is a local store: hosted runners need a
persistent volume for it, and it is not a substitute for an always-on monitor.

Export a page of stored records (oldest first; filters are bound to the cursor):

```
qa uptime-export --file qa-history/uptime.jsonl --target "GET /health" --outcome down --limit 100
qa uptime-export --file qa-history/uptime.jsonl --target "GET /health" --outcome down --limit 100 --cursor <nextCursor>
```

### Post-deploy errors from an event source

Instead of pre-built window files, `post-deploy-errors` can read raw events:

```ts
'post-deploy-errors': {
  release: 'v2.4.0',
  windows: { deployedAt: '2026-11-15T09:00:00Z', baselineSeconds: 3600, currentSeconds: 3600, settleSeconds: 120 },
  source: { kind: 'ndjson', file: 'exports/errors.ndjson',
            fields: { timestamp: 'timestamp', fingerprint: 'fingerprint', message: 'message', release: 'release' } },
  // or a paged JSON API:
  // source: { kind: 'http', url: 'https://errors.example.com/api/events', tokenEnv: 'ERRORS_API_TOKEN',
  //           pageSize: 100, maxPages: 50, eventsPath: 'data', nextCursorPath: 'next', fields: { ... } },
}
```

- Fields are dot paths. A timestamp may be ISO-8601 or epoch seconds/milliseconds.
  A provider `fingerprint` is used after removing emails, URLs and tokens; otherwise
  the `message` is normalized (emails, URLs, UUIDs, hex runs and numbers replaced) so
  equal errors group together. Both are stored only as a short SHA-256 label: raw
  messages never reach findings or exports.
- With a `release` field, post-deploy events from other releases are not counted
  against this release (reported as `otherReleaseEvents`).
- The current window must have ended `settleSeconds` ago, otherwise the check errors
  without reading the source: an unfinished window cannot show an absence of errors.
- The HTTP source sends `from`, `to`, `limit` and `cursor` parameters (names
  configurable), follows `nextCursorPath` until it is empty, and requires HTTPS
  (plain HTTP only for loopback). It refuses URL credentials and redirects, bounds
  each response to 10 MiB, rejects pages larger than `pageSize` and repeated cursors,
  and errors if more than `maxPages` pages would be needed. The token comes only from
  `tokenEnv` and is never reported. NDJSON files are bounded to 50 MiB; invalid lines
  error with their line number only. Both are capped at 200,000 events.
- The baseline and current windows are written to
  `<outDir>/post-deploy-errors-baseline.json` and `-current.json` in the window-file
  format above, so they can be archived or re-imported.

Provider specifics (authentication beyond a bearer token, rate-limit headers, other
pagination styles) need an exporter that produces NDJSON or window files.

k6: export the object passed to `handleSummary(data)` as JSON. Required metrics:
`http_reqs.values.count`, `http_req_duration.values['p(95)']`, and
`http_req_failed.values.rate`; failed k6 thresholds also become findings.

For direct execution, add this to your existing config (adjust the endpoint and
limits to the disposable test environment):

```ts
allowMutations: true,
disposable: true,
target: { baseUrl: process.env.QA_BASE_URL, requestsPerMinute: 120 },
pluginSettings: {
  'load-stress': {
    execution: {
      path: '/health', // appended to target.baseUrl; no query or fragment
      vus: 1,
      iterations: 20,
      requestsPerSecond: 2,
      maxDurationSeconds: 30,
      requestTimeoutMs: 5000,
      // account: 'dedicatedQa', // optional existing account
      // executable: 'C:/tools/k6.exe', // default: k6 on PATH
    },
    minRequests: 20,
    maxP95Ms: 1000,
    maxErrorRate: 0.01,
  },
},
```

Run with `npm run qa -- run -c <config> --only load-stress`. Missing k6, incomplete
iterations, malformed reports and inconsistent exit/threshold results are errors,
not passes. Execution is limited to 20 VUs, 10,000 iterations, 100 requests/second
and 120 seconds, subject to the tighter project rate budget. k6's rate limit and
VU scheduling do not promise perfectly even spacing between requests. No cloud
service is invoked. See the [official custom summary contract](https://grafana.com/docs/k6/latest/results-output/end-of-test/custom-summary/).

## Refresh/session lifecycle checks

Use a dedicated QA account and set `allowMutations: true` and `disposable: true`.
The check deliberately consumes/replays refresh tokens and can revoke sessions.
Login credentials/body template come from the existing `accounts` and `login`
configuration. Fresh sessions are independent of the engine's cached access token.

```ts
pluginSettings: {
  'auth-session': {
    account: 'sessionQa',
    protectedPath: '/api/me',
    jwtProbes: false, // use true as well for JWT-specific checks; false supports opaque tokens
    refresh: {
      path: '/api/refresh',
      refreshTokenPath: 'tokens.refreshToken',
      accessTokenPath: 'tokens.accessToken',
      requestField: 'refreshToken',
      reusePolicy: 'revoke-family', // or 'reject-only', matching your API's contract
      revokeAccessOnReuse: false, // true only if the API promises immediate access revocation
      logoutPath: '/api/logout',
      revokeAccessOnLogout: false,
      // logoutRequestField: 'refreshToken',
      // rejectionStatuses: [400, 401, 403], // add 400 only if refresh rejection uses it
    },
  },
},
```

The configured refresh response paths apply to both login and rotation responses.
JSON password-based bearer login is supported; cookie/OAuth/OTP/custom strategies
are rejected before this lifecycle starts. JWT probes remain enabled by default.
Disabling them requires `refresh`; put logout settings inside that block.

An anonymous negative control and authenticated positive controls establish that
the protected route is meaningful. Invalid and previously consumed refresh tokens
must be rejected; rotation must issue a different refresh token. With reject-only,
the current token must remain usable; with revoke-family it must be rejected.
Logout is tested using a separate fresh session. Optional access revocation accepts
only 401/403; refresh rejection defaults to 401/403 and can explicitly include 400.
429, 5xx, redirects, missing token fields and failed positive controls are errors,
not evidence of secure rejection. Mutations are never automatically retried.
Session findings omit tokens and response bodies. Dedicated accounts should not
be used concurrently by other QA processes during these checks.

## MobSF static analysis execution

Use your own MobSF server; none is bundled or started automatically. Local HTTP
requires a loopback IP (`127.0.0.1` or `[::1]`). Remote execution requires HTTPS and
explicit `allowRemote: true`, which authorizes uploading the **entire binary** to
that configured server. Do not use public/demo servers for proprietary builds.

```ts
pluginSettings: {
  'mobile-static': {
    execution: {
      serverUrl: 'http://127.0.0.1:8000',
      binary: './build/application.apk', // .ipa also supported
      apiKeyEnv: 'MOBSF_API_KEY', // resolve key from environment, never inline
      timeoutMs: 300000,
      pollIntervalMs: 1000,
      maxBinaryMiB: 100,
    },
  },
},
```

Run `npm run qa -- run -c <config> --only mobile-static`. API keys must contain
16–256 letters/digits or `.`, `_`, `~`, `-`. Unsupported key formats fail locally.
The client uses upload → scan (`re_scan=1`) → report. Async scans poll the exact
returned task ID until successful completion. Cached/null task IDs are rejected.
MD5 matches MobSF's lookup identifier; SHA-256 is also checked when returned.
MD5 identity alone is not a cryptographic authenticity guarantee.

Redirects and automatic mutation retries are disabled. Timeout or cancellation
stops the client, **not necessarily the remote scan**. Uploads/scan records remain
on your server under its retention policy; the client never deletes shared scans.
Only normalized findings are retained in VeriQ reports; raw scanner responses,
embedded source strings and API error bodies are not saved by this integration.
Static code rules, Android manifest rules and iOS binary rules are normalized;
ATS, Mach-O hardening tables, tracker findings and dynamic/device analysis are
outside this adapter's current normalized coverage. Server-side suppressions still
apply; inspect your MobSF policy before treating a clean report as full coverage.

The workflow follows the [MobSF API implementation](https://github.com/MobSF/Mobile-Security-Framework-MobSF/blob/master/mobsf/MobSF/views/api/api_static_analysis.py)
and [async task contract](https://github.com/MobSF/Mobile-Security-Framework-MobSF/blob/master/mobsf/StaticAnalyzer/views/common/async_task.py).
Contract tests use a disposable fixture service, not the MobSF analysis engine.
For real local acceptance set `QA_TEST_MOBSF=1`, `QA_MOBSF_URL`,
`QA_MOBSF_BINARY` (absolute APK/IPA path) and `MOBSF_API_KEY`, then run
`node --import tsx --test test/mobsf-execution.test.ts`. The live acceptance test
restricts the service to local loopback by default. See VALIDATION.md for results.

## Plugin SDK

Add trusted paths/packages to `plugins: ['./custom-plugin.mjs']`. A v1 plugin exports
`apiVersion: 1`, name, layer, description, a `settingsSchema.parse` validator and
`run(ctx)`. See `examples/custom-plugin.mjs`. Names cannot override built-ins;
returned findings are validated and redacted. The SDK is an interface, not a sandbox.
`run()` may also return `cases` (named tests and their outcome) and, for a browser check, `pages`
(the pages it visited, paths only), which the App Map lists ([APP-MAP.md](APP-MAP.md)).

## Evidence storage

On the API configure `ARTIFACT_BUCKET`, `ARTIFACT_REGION`, optionally
`ARTIFACT_ENDPOINT` (HTTPS) and `ARTIFACT_PATH_STYLE`. Supply credentials through
the official SDK credential chain, e.g. deployment environment variables. Use a
private bucket and a service identity restricted to that bucket/prefix.

`--upload` uploads report-linked screenshots and Lighthouse HTML after storing the
run. Maximum 100 files/run, 5 MiB/file. Paths cannot escape `outDir`, including via
symlinks. Server checks base64 and SHA-256, scopes ownership to the API-key project,
and makes each artifact name immutable. The dashboard exposes authorized download
links valid for five minutes. Content is attachment/octet-stream, not executable
HTML on the application origin. Missing storage leaves the run intact and reports
incomplete evidence upload explicitly. Hosted runs upload their evidence the same way. On a server
without `ARTIFACT_BUCKET` a hosted run's evidence is marked "not stored" (a note on the run page,
not a failure): screenshots stay in the runner's report only.

`ARTIFACT_RETENTION_DAYS` defaults to 30; API cleanup retries object deletion before
removing metadata. Run deletion retains cleanup tombstones. Configure a bucket
lifecycle rule as disaster-recovery protection for a platform/database outage.
This is evidence retention, not yet per-plan billing or PostgreSQL run retention.

## Check setup (`setup-login`) and servers that sleep

*Check setup* on an environment's card (Environments tab) checks what a run needs, one row each with
its fix: the domain is verified; the API's health path and each dashboard's login page answer
(within 90 seconds, so a sleeping server shows as slow rather than down; a 404 login page and
Cloudflare's bot check are named); each dashboard has a test account; VeriQ can log in; the hosted
runner; screenshot storage. Live requests go only to a verified domain, like the uptime monitor's.

The login is checked by the hosted runner as a job of the `setup-check` suite, which runs only the
`setup-login` check: one login per dashboard with the account picked for it. Its result is kept on
the job, and it stores no run, counts no usage and sends no notification. Rows are `Fix this`
(runs can't test), `Look at this` (slower or less complete), `OK`, `Note` or `Waiting`.

Each dashboard of a hosted run logs in with the test account picked for it on the Environments tab,
then the profile's, then the first account (as runs from CI already did).

A server that sleeps when idle (a free Render service is stopped after 15 minutes without requests
and takes about a minute to start) no longer makes a run "Couldn't test" by itself:
- before the checks, the run's health check keeps asking for up to 2 minutes while the API times
  out or answers 502, 503 or 504 (a refused connection or a wrong address fails at once);
- a dashboard login keeps waiting, up to 2 minutes, while its login request has no answer.

## What a browser finding carries

Findings from the browser checks (web-crawl, web-visual, lighthouse, flows, web-error-states,
web-debounce, web-client-security, web-forms, cross-browser, links-seo, privacy-consent) put these
fields in `evidence`, next to `url` and `image`:

| Field | What it holds |
|---|---|
| `app` | The dashboard's name from `web.apps` |
| `account` | The test account's name and role, e.g. `merchantA (role MERCHANT)`; never its login or password. Absent for public pages |
| `steps` | Steps to see the problem again: log in (or a private window for public pages), open the page, then what to do or watch |
| `console` | Uncaught errors and console errors on the page (up to 8) |
| `requests` | Failed requests on the page, as `METHOD path → status` (up to 8) |
| `browser` | The engine and window size, for cross-browser findings |

Each finding also has a `remediation` written for that kind of problem (a 404 page, a 401 from an
API call, a CORS failure, a blank page, a layout shift, a token in localStorage, and so on); the
generic text is only a fallback. On an issue the dashboard shows them as **Where**, **Steps to
reproduce**, **How to fix**, **Browser errors**, **Failed requests** and **Screenshot**. The
screenshot opens from the issue when the run uploaded it (see Evidence storage); otherwise the
issue names the file in the CI report artifact.

## Fingerprints, merged findings and uploads

A finding's fingerprint is its plugin, title and target with volatile numbers and ids
removed. A plugin adds an exact `key` when one target can have several different problems
under one title: `sast`/`container-iac` (rule, file and position), `api-contract` (title and
detail), `test-results` and `flaky-tests` (exact test name) and `mongo-indexes` (model and
shape or index). Findings without a key keep their earlier fingerprints. After upgrading
from a version before 19 November 2026, rerun `qa run --baseline` for these five plugins;
on the platform their old issues close and new ones open once.

Exact repeats are removed. Different findings that still share a fingerprint are merged:
the first one lists the others in its detail, takes the worst severity and stays blocking
if any of them is. Uploads shorten text above the platform's limits (title and target 500,
detail and remediation 5 000, reason 2 000 characters) with a marker; `report.json` keeps the
full text.

## CORS bypass probes (`health-cors`)

Besides one unrelated origin, `health-cors` sends preflights from origins derived from each
`cors.allowedOrigins` entry: `<origin>.qa-evil-origin.example` (accepted by a `startsWith` or
unanchored-pattern check), `qa-evil<host>` (accepted by `endsWith`/`includes`), the `http://`
version of an `https://` origin, and `null`. A reflected origin is high with
`Access-Control-Allow-Credentials: true`, otherwise medium; the plain-HTTP version is low.
Probes are skipped where no attacker could own the origin (a port inside the host name, an
IP address, a single-label host such as `localhost`) and for origins listed on purpose.
These are `OPTIONS` requests only. If the API reflects every origin, only that is reported.

## Before accepting a real-project run

- Check the target URL, route count, role/account mapping and plugin skip reasons.
- Compare findings with the application behavior and the actual request evidence.
- For expected permission failures, use a valid request body so validation errors
  cannot be mistaken for authorization enforcement.
- Run active probes only against disposable data; both safety flags are required.
- Keep a report from a deliberately broken fixture and a healthy fixture when
  extending a check. Fix the implementation or fixture setup at the root cause;
  never lower an assertion merely to obtain a pass.
- A passing suite does not establish that unconfigured checks or external scanners
  were executed. See `ARCHITECTURE.md` for the larger product work still remaining.

## Webhook protected-state configuration

Use isolated disposable test data with `allowMutations: true` and `disposable: true`.
The valid signature must sign the exact JSON bytes produced by `JSON.stringify`
for the configured payload; supply it through an environment variable. Raw-body
signing formats are not supported by this workflow. Provision a fresh event/record
for every run. The initial state must differ from `expectedValue`.

```ts
pluginSettings: {
  'webhook-security': {
    cases: [{
      method: 'POST', path: '/webhooks/test',
      json: { eventId: 'fresh-disposable-event', action: 'complete' },
      signatureHeader: 'x-webhook-signature',
      // staleSignatureEnv: 'QA_STALE_SIGNATURE',
      state: {
        verify: { path: '/qa/events/fresh-disposable-event', account: 'qa' },
        valuePath: 'processed', expectedValue: true,
        validSignatureEnv: 'QA_VALID_SIGNATURE',
        observeMs: 1000, pollIntervalMs: 100,
      },
    }],
  },
}
```

State verification is GET-only and must return a primitive or null at `valuePath`.
Each invalid probe must leave state unchanged throughout its observation window;
the valid probe must produce the expected value. Processing after that window is
not excluded. No cleanup is inferred: the operator owns fixture reset. Without
`state`, legacy HTTP rejection checks remain, including findings for 2xx responses.
Signatures are bounded environment values and are omitted from findings.

Contract comparison supports a bounded object-schema subset. Requests are checked
for narrowing types/enums, new required properties, basic minimum/maximum and
length/item/property bounds, pattern/format changes and additionalProperties false.
Responses are checked for removed properties, widening types/enums and removed
required guarantees. Parameter inheritance honors operation overrides. Boolean
schemas and composition/conditional constructs are unsupported and error when
encountered in the compared schema paths. This is not an exhaustive JSON Schema
solver: exclusive bounds, multipleOf, schema-valued additionalProperties changes,
discriminators and all response constraint changes are not fully compared. Optional
response property removals are conservatively reported for review.

## Explicit browser script-execution probes

```ts
pluginSettings: {
  'web-client-security': {
    pages: [{ app: 'frontend', path: '/', public: true }],
    xssCases: [{
      app: 'frontend', path: '/search', public: true,
      queryParam: 'q', readySelector: '[data-testid="search-ready"]',
      observeMs: 500, contexts: ['html', 'attribute', 'script'],
    }],
  },
}
```

Active cases require both `allowMutations` and `disposable`. Only explicitly
configured query parameters receive canaries; each canary's sole action sets a
random in-page boolean. `contexts` (default `['html']`) selects payload sets, each
visited on a fresh page until one executes:

- `html`: an image element with an error handler.
- `attribute`: double- and single-quoted attribute breakouts with that element, and
  an `autofocus`/`onfocus` attribute that needs no angle brackets.
- `script`: single-quoted, double-quoted and template-literal string breakouts, and
  closing the script element.
- `attribute` also includes an unquoted-attribute breakout that needs neither quotes
  nor angle brackets.
- `url`: a `javascript:` URL (and a tab-prefixed variant). It counts when the canary
  runs (for example as an iframe `src`) or when the value lands in a navigable
  attribute (`href`, `src`, `action`, `formaction`, `data`) as a `javascript:` URL
  carrying the marker, since following it runs script. Links are never clicked.

One finding is reported per executing context. It does not read credentials or
send data. Each case uses a fresh context; normal configured login is supported.
After login, HTTP requests outside the app origin are blocked. If blocking prevents
execution, the case errors rather than passing with incomplete dependencies.
Use self-contained disposable fixtures for this mode. The readiness selector must
identify exactly one visible element. Navigation/readiness/dependency errors use a
generic message to avoid exposing the payload or query values in browser errors.

This proves execution only when the canary runs in the main page. A pass means no
execution was observed for these payloads and time window; it does not prove all
inputs are sanitized. CSP may prevent execution even when HTML injection exists.
CSS contexts are not tested: current browsers do not run script from CSS, so CSS
injection needs a different oracle (data exfiltration), which this probe does not
model. Encoding variants beyond those listed, execution inside iframes other than via
`top`, interaction-dependent handlers and delayed execution beyond the window are not
established by this probe. Stored values use `storedXssCases` below.

## Explicit stored-XSS probes

```ts
pluginSettings: {
  'web-client-security': {
    storedXssCases: [{
      app: 'frontend', formPath: '/qa/comments/new', formSelector: '#comment-form',
      submitSelector: 'button[type="submit"]', payloadField: 'body',
      fields: { title: 'QA disposable' },
      viewPath: '/qa/comments', readySelector: '#comments',
      observeMs: 1000, contexts: ['html', 'attribute', 'script'],
    }],
  },
}
```

Both disposable flags are required: every submission stores data that is not
cleaned up. A browser logs in (unless `public`), blocks cross-origin requests and
fills the unique form's configured fields, putting each value in `payloadField`.
First a benign random control text is submitted; it must appear in the view page's
text within `observeMs`, proving the value is stored and displayed. Then the same
context payloads as `xssCases` are submitted one at a time, each followed by a fresh
load of `viewPath`. Execution of the random marker on the view page is a CWE-79
finding. Because stored payloads stay on the page, the first execution ends the case
and later contexts are not tested. Rejected submissions (for example HTTP 422) are a
safe outcome; a server error during submission, a control that is not displayed, a
non-unique form, field, submit button or ready element, login failure, or a blocked
external dependency without a finding errors the check. Payloads and control text
never appear in results.

Not covered: values shown only to other roles or in other views, rich-text editors
and file uploads, values that need moderation before display, and execution in
emails, exports or admin consoles.

## Explicit HTTP open-redirect probes

`web-client-security.redirectCases` adds bounded HTTP Location checks:

```ts
pluginSettings: {
  'web-client-security': {
    redirectCases: [{
      app: 'frontend', path: '/continue', public: true,
      queryParam: 'next', safePath: '/dashboard',
      rejectionStatuses: [400, 403, 422],
    }],
  },
}
```

Both disposable flags are required. The positive control must redirect the supplied
same-origin `safePath` to that path with a successful terminal response. The probes
then supply an HTTPS URL and a protocol-relative URL for a reserved `.invalid`
destination. Each response is fetched without automatic redirects or retries;
only same-origin HTTP(S) redirects are followed, at most eight hops. Cross-origin
Location produces a finding without contacting that origin. Loops, missing Location,
unsupported schemes, server errors and inconclusive responses error the check.
Explicit 400/403/422 rejection or a successful terminal safePath is accepted.

Configured browser login can establish cookies before the HTTP probes; authenticated
checks use that context's request client. The destination and query values are not
included in findings or probe errors. This tests HTTP Location behavior only;
JavaScript navigation, meta refresh and popups use `clientRedirectCases` below.
Arbitrary encoding bypasses and CSRF are not covered here. It does not establish
safety for unconfigured redirect parameters.

## Explicit client-side (JavaScript/meta-refresh) redirect probes

`web-client-security.clientRedirectCases` checks navigation performed in the page
after it loads: `location` assignment, `location.assign/replace`, meta refresh and
`window.open` popups.

```ts
pluginSettings: {
  'web-client-security': {
    clientRedirectCases: [{
      app: 'frontend', path: '/continue', public: true,
      queryParam: 'next', safePath: '/dashboard', observeMs: 1500,
    }],
  },
}
```

Both disposable flags are required and every case is preflighted (app exists, paths
are same-origin, `safePath` has no query/fragment, `observeMs` is 100–10000) before
any page loads. Chromium runs with service workers blocked. A context route lets
same-origin requests through and aborts every other request before it leaves the
browser: a top-level page or popup navigation to another origin is recorded as an
external navigation; any other cross-origin request is recorded as a blocked
dependency. External destinations are therefore detected without being contacted.

Each case runs three phases on a fresh page:

1. Positive control: `safePath` must make the page navigate to that same-origin
   path within `observeMs`. Otherwise the check errors (the page may not redirect
   at all, may need a blocked dependency, or may not be the right page).
2. External inputs: an HTTPS URL, a protocol-relative URL and a `/\host` form for
   a reserved `.invalid` host. The last catches filters that only reject `//`.
   Any external top-level or popup navigation is a CWE-601 finding.
3. `javascript:` input: a canary that sets a random, non-configurable page marker.
   If the marker becomes true, the navigation sink runs script (CWE-79).

The probed page must answer 2xx without an HTTP redirect; an HTTP 3xx belongs to
`redirectCases` and errors this check. Login failure, missing responses, server
errors, a failed control and blocked external dependencies with no finding are all
errors, not passes. Error messages name the phase and reason only; the probe host,
marker and payloads never appear in findings or errors.

A pass means no external navigation or script execution was seen for these inputs
in the observation window. It does not cover delayed navigation beyond the window,
redirects that need user interaction, hash/fragment or storage-sourced values,
other parameters, encoding variants beyond the three listed, or iframe navigation.

## State-verified browser CSRF probes

```ts
pluginSettings: {
  'web-client-security': {
    csrfCases: [{
      app: 'frontend', formPath: '/settings/test-record',
      actionPath: '/settings/test-record',
      formSelector: '#test-record-form', submitSelector: 'button[type="submit"]',
      fields: { label: 'disposable-updated' },
      verifyPath: '/qa/test-record-state', valuePath: 'label',
      expectedValue: 'disposable-updated', observeMs: 500,
    }],
  },
}
```

Both disposable flags are mandatory. Provision isolated fresh records and a dedicated
cookie-authenticated account using the configured browser login form. The state GET
must return 401/403 anonymously and a bounded JSON primitive at `valuePath` after
login. Its initial value must differ from `expectedValue`. The legitimate form must
be a unique same-origin URL-encoded POST form whose action exactly matches actionPath.
Fields are editable named controls; do not configure CSRF tokens or credentials in
the attack fields. Existing hidden token fields stay in the legitimate form only.

The browser submits configured fields from a synthetic cross-site HTTPS page fulfilled
locally without contacting its `.invalid` host. Cookie SameSite behavior is preserved;
the engine never copies cookies or tokens into the attack. Any protected-state change
during the observation window is a finding, including after a rejection status. If
unchanged, the actual legitimate form must produce expectedValue or the check errors.
State reads use bounded in-browser fetch with redirects rejected. Other external HTTP
dependencies after login are blocked; errors report only a safe workflow phase.

Attack variants run in the order configured until one changes state:

```ts
csrfCases: [{ /* ...as above... */ variants: ['missing-token', 'forged-token', 'multipart', 'get'], tokenField: 'csrf' }]
```

- `missing-token` (default): URL-encoded cross-site POST with only `fields`.
- `forged-token`: also sends `tokenField` with a random value of the real token's
  length. The legitimate form must contain exactly one such field holding 8–512
  characters; only its length is read and the real value is never copied. This
  detects servers that check only that a token is present.
- `multipart`: the same fields as `multipart/form-data`, catching token checks that
  run only for URL-encoded bodies.
- `get`: a top-level cross-site GET navigation to `actionPath` with the fields as
  query parameters. SameSite=Lax cookies are sent on such navigations. 404/405 count
  as rejection for this variant.

Each variant has its own title. The first state change ends the case. Otherwise the
legitimate positive control runs after all variants. `forged-token` and `tokenField`
must be configured together, and `tokenField` may not appear in `fields`.

This covers cross-site top-level submissions in Chromium. It does not establish
protection against tokens from another session, same-site subdomain attacks or effects
outside the observation window. JSON/SPA endpoints use `jsonCsrfCases` below.

## JSON/SPA CSRF probes

```ts
jsonCsrfCases: [{
  app: 'frontend', appPath: '/settings', actionPath: '/api/profile', method: 'POST',
  json: { displayName: 'disposable-updated' },
  csrfHeader: { name: 'x-csrf-token', from: 'meta', key: 'csrf-token' }, // or from: 'cookie', key: 'XSRF-TOKEN'
  verifyPath: '/api/qa/profile-state', valuePath: 'displayName', expectedValue: 'disposable-updated',
  variants: ['text-plain', 'form', 'cors-json'], observeMs: 500,
}]
```

The same disposable-state rules apply as for form CSRF: anonymous state reads must be
refused, the logged-in initial value must differ from `expectedValue`, and fresh
records are needed for every run. The legitimate positive control runs last, inside
`appPath`, as a same-origin `fetch` with `application/json` and, when configured, the
app's CSRF header read in the page from a meta tag or a readable cookie. The token
value never leaves the browser.

Variants, from a synthetic cross-site page served locally:

- `text-plain`: the classic HTML form with `enctype="text/plain"` whose body is one
  JSON document (an extra `veriq_pad` field closes it). Detects endpoints that parse
  JSON regardless of `Content-Type`.
- `form`: a URL-encoded form POST with the same fields. Detects JSON endpoints that
  also accept form bodies.
- `cors-json`: Playwright request interception stops Chromium sending CORS preflights,
  so the server's preflight answer for the attacker origin is requested directly
  (without cookies). Only if it allows credentialed `application/json` for the method
  does the browser send the cross-site request. A refusal is a defense: nothing is sent.
  Methods other than POST can only use this variant.

Delivery is read from Chromium's network log, not inferred: the request must have
been sent and received a response (even one CORS hides from the page). Each cookie's
block reason is checked. SameSite, Secure and path reasons are application choices
and count as defenses. Other reasons (for example blocked third-party cookies)
make the result inconclusive, because the attack could not carry the session. A
request the browser never sends (for example Private Network Access from the public
attacker page to a loopback or private-network target) is inconclusive with the
browser's reason. For local targets, run against a staging host on a public address
or accept that `cors-json` cannot be evaluated there.

The Node-side preflight request verifies TLS. `QA_PROBE_CA_FILE` may name one PEM file
that is trusted in addition to the system roots, for example a disposable staging CA.

Not covered: bearer-token-only APIs (no ambient credentials, so classic CSRF does not
apply), WebSocket handshakes, GraphQL-specific encodings, same-site subdomain
attackers and effects after the observation window. Cookie-less bearer-only APIs require another workflow.
No automatic cleanup/reset is inferred. Fresh records are required for every run.

## Sources for adapter contracts

- [Zod 4 migration guide](https://zod.dev/v4/changelog)
- [Trivy SARIF reporting](https://trivy.dev/docs/v0.59/configuration/reporting/)
- [CycloneDX specification](https://cyclonedx.org/specification/overview/)
- [MobSF API](https://mobsf.live/api_docs)
- [k6 custom summary](https://grafana.com/docs/k6/latest/results-output/end-of-test/custom-summary/)
- [AWS SDK S3 presigner](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-s3-request-presigner/)

## Explicit password-policy workflow

`password-policy` tests the server-side password rules of an account-creating
endpoint (registration, or an authenticated admin "create user" route):

```ts
pluginSettings: {
  'password-policy': {
    cases: [{
      path: '/auth/register',
      body: { email: '{{unique}}@qa.example.test', password: '{{password}}', confirmPassword: '{{password}}' },
      minLength: 12,
      checks: ['length', 'common', 'identifier', 'long'],
      rejectionStatuses: [400, 422],
    }],
  },
}
```

Both disposable flags are required, because every submission creates a user. The body
is a flat JSON object of up to 20 string fields. At least one field must be exactly
`{{password}}`; a field must contain `{{unique}}`, which is replaced with a fresh
random value per submission so no existing account is changed. No other placeholders
are accepted. `account` (optional) authenticates an admin create-user route. All
cases, accounts and candidate sets are preflighted before the first request.

The sequence per case is:

1. Positive control: a random password with upper, lower, digit and symbol, of length
   `max(minLength + 4, 16)` (capped at 64), must get one of `acceptedStatuses`
   (default 200/201/204). Otherwise the check errors.
2. `length`: a password one character shorter than `minLength` must be refused.
3. `common`: each well-known password (built-in list, or `commonPasswords`) that is at
   least `minLength` long must be refused. If no candidate meets `minLength`, the
   case errors before any request, since it would only re-test length.
4. `identifier`: a password equal to the generated identifier must be refused.
5. `long` (opt-in): a strong 64-character passphrase must be accepted.

"Refused" means one of `rejectionStatuses` (default 400/422; 401/403/404/405/408/409/429
are not accepted there). Any other answer, including redirects, 401/403, 409, 429
and 5xx, errors the check at the first occurrence, without retries. Findings use
CWE-521; passwords, identifiers and response bodies are never included in results.

Limitations: this tests the configured endpoint and candidates only. It does not
check breached-password APIs, password change/reset routes, login lockout (see
`rate-limit`), hashing or storage, client-side rules, or policies that differ by
role. Created QA users remain in the disposable environment.

## Changed-lines (diff) coverage

`diff-coverage` answers: of the executable lines this change adds or modifies, how many
did the project's own tests run? Total coverage can stay high while new code ships
untested; this gate looks only at the change, so old untested code does not block it.

```ts
'diff-coverage': {
  lcov: 'coverage/lcov.info',        // c8/nyc/Jest/Vitest `lcov` reporter, or `flutter test --coverage`
  base: 'origin/main',               // compared as base...HEAD (merge base), like a pull request
  minPercent: 80,
  exclude: ['src/generated/**'],     // added to the default excludes
},
```

How it counts:

- Changed lines come from `git diff --unified=0 --find-renames base...HEAD` (added,
  modified and renamed files). Deleted lines are not counted.
- Only lines the LCOV report marks as executable (`DA` records) count. Comments, blank
  lines and type-only lines do not.
- Default excludes: `**/*.test.*`, `**/*.spec.*`, `**/__tests__/**`, `test/**`,
  `tests/**`, `**/*.d.ts`, `**/*.g.dart`, `**/*.freezed.dart`. `exclude` adds to them;
  `defaultExcludes: false` turns them off. `include` narrows the scope.
- Default extensions: `.ts .tsx .js .jsx .mjs .cjs .mts .cts .dart`.
- A changed source file that the report does not mention at all is a separate finding
  (high by default, low with `missingFiles: 'report'`), because its lines could not be
  measured. Configure the coverage tool to include all source files (for example
  `c8 --all`, Jest `collectCoverageFrom`) or exclude files without runtime code.

It errors, never passes, when the report is missing, empty, malformed, older than the
head commit, or older than a changed file, when no report path lies inside the
repository, when a ref cannot be resolved, or when the diff exceeds 32 MiB. The
per-file result (uncovered changed line ranges) is written to
`<outDir>/diff-coverage.json`; the finding lists the 20 least-covered files.

In CI the base commit must be present: use `actions/checkout` with `fetch-depth: 0`,
run the tests with LCOV coverage, then run VeriQ. git runs without a shell and with
external diff drivers, textconv and fsmonitor disabled, so a repository's own git
config cannot make the check run programs; refs are validated and passed after
`--end-of-options`.

Not covered: branch/condition coverage, whether the tests assert anything useful
(mutation testing), and changes outside the configured extensions.

## Code-quality gate (new problems only)

`code-quality` runs the project's own type checker and linters and fails only on
problems that the change introduces. Old problems are recorded once in a baseline file
that is committed with the project, so a codebase with existing errors can adopt the
gate today and pay the old debt down later.

```ts
'code-quality': {
  typescript: {},                            // tsc --noEmit -p tsconfig.json (or { tsconfig: 'tsconfig.app.json' })
  eslint: { paths: ['src'] },                // eslint --format json src
  // dart: {},                               // dart analyze --format=machine (Linux/macOS)
  // failOn: 'new',                          // default; 'any' fails on every error and needs no baseline
  // baseline: '.veriq/code-quality-baseline.json',
  // includeWarnings: false,                 // warnings (ESLint severity 1, Dart WARNING) count only when true
},
```

First use, once per project (review the result and commit the file):

```bash
npx qa run --only code-quality --baseline
git add .veriq/code-quality-baseline.json
```

After that every run compares against it. Fixing an old problem is reported as
`fixedSinceBaseline`; refreshing the baseline after a cleanup shrinks it. Accepting a
new problem on purpose is the same command, which makes the decision visible in review.

How it compares:

- A diagnostic is identified by tool, file, rule code and message, not by line number,
  so code that only moves does not turn old problems into new ones.
- Identities are counted: a second copy of an already accepted message in the same file
  is new.
- The baseline stores hashes and counts only, not source text or messages.

Running tools:

- `tsc` and `eslint` are taken from the project's own `node_modules` (or a parent folder,
  for npm/yarn/pnpm workspaces), so the project's pinned versions and configuration are
  used. A machine-wide or `NODE_PATH` copy is never used. If the package is missing the
  check errors with "not installed in the project".
- Tools run without a shell, with a time limit (`timeoutMs`, default 10 minutes) and a
  64 MiB output limit.
- ESLint loads the project's own eslint config, which is code from the repository.
  Configuring `eslint.paths` is consent to run it; for an untrusted branch import a
  report instead.
- `dart analyze` runs from PATH on Linux and macOS. On Windows Node cannot start
  `dart.bat` without a shell, so save the output and import it.

Importing saved output (for example from an earlier CI step, or Flutter on Windows):

```ts
'code-quality': {
  typescript: { output: 'reports/tsc.txt' },      // tsc --noEmit --pretty false > reports/tsc.txt
  eslint: { report: 'reports/eslint.json' },      // eslint -f json -o reports/eslint.json src
  dart: { output: 'reports/dart.txt' },           // dart analyze --format=machine > reports/dart.txt 2>&1
},
```

A saved report older than the latest commit is rejected as stale.

It errors, never passes, when: there is no baseline and `failOn` is `new`; the
baseline is invalid; `tsc` reports a project-level problem (for example a wrong
`tsconfig`, `TS5058`, `TS18003`); ESLint exits with code 2 (configuration error or
crash) or prints something that is not JSON; Dart output is not in machine format; a
tool is missing, times out or exceeds the output limit.

Output: one finding per tool, listing up to 30 new problems as `file:line rule message`
(errors are high, warnings medium), and `<outDir>/code-quality.json` with up to 2000 new
diagnostics.

Not covered: formatting (Prettier), complexity metrics, and tools other than tsc,
ESLint and the Dart analyzer.

## Flaky-test detection

`flaky-tests` finds tests that fail without the code changing. It reads the project's own
JUnit report after each test run, adds it to a local history, and looks at the most
recent runs.

```ts
'flaky-tests': {
  junit: 'reports/junit.xml',          // or a glob for shards: 'reports/**/junit*.xml', or a list
  // store: '.veriq/test-history.json', // relative .json path; must persist between runs
  // window: 30,                       // newest runs analysed
  // minRuns: 5,                       // runs needed before result changes are judged
  // minFlips: 3,                      // pass/fail changes that make a test "suspected"
  // maxFlakyTests: 0,                 // optional: more flaky tests than this is a high (blocking) finding
  // maxRuns: 200,                     // runs kept in the history
},
```

What is reported (one finding per test, up to 50; the rest in `flaky-tests.json`):

| Finding | Evidence | Confidence |
|---|---|---|
| Flaky test: failed and passed on the same commit | Both results recorded for one clean commit (for example after "re-run failed jobs") | high |
| Flaky test: passed only after a retry | The report says so: `flakyFailure`, `flakyError`, `rerunFailure`, `rerunError` (Surefire, Gradle and compatible reporters) | high |
| Suspected flaky test: result keeps changing | `minFlips` or more pass/fail changes within the window, across different commits | medium |

Not reported: a test that always fails (that is `test-results`), and a test that broke
and was then fixed (two changes, below the default `minFlips` of 3).

How runs are identified:

- The tested commit is git `HEAD` in `repoDir`. If tracked files have uncommitted
  changes the run is marked dirty and never counts as "the same commit". Untracked files
  (report and history folders) are ignored for this.
- Without git, runs are still recorded and result changes are still judged, but no two
  runs count as the same commit.
- A report older than the latest commit is rejected, so old results are never recorded
  under new code.
- The same report is recorded once (content hash). Running VeriQ twice without rerunning
  the tests does not add a run.
- Several test cases with the same name in one run are combined. If some passed and some
  failed (common with parameterised tests that share a title), that run counts as
  "mixed"; a test that is mixed in every run is not flaky, but one that moves between
  mixed and passing is. `duplicateNames` in the stats shows how many names are shared.
- Skipped cases do not count as runs of that test.

Until the window has `minRuns` runs, the check is reported as skipped with the progress
("3 of the 5 runs"), not as passed, unless a confirmed flaky test was already found.
`record: false` analyses the history without adding a run (for example a nightly report).

The history stores test names (`classname name`), outcome codes, commit, time and a
report hash. Failure messages, stack traces and captured output are never read into it.
It is replaced atomically under a lock, keeps the newest `maxRuns` runs, drops tests no
kept run mentions, and is limited to 64 MiB. A damaged, linked or future-dated history
errors and is left untouched for a person to inspect.

In CI the history must survive between runs: keep it on a self-hosted runner, or restore
and save it with a cache step (for example `actions/cache` with a key per branch). Run
the tests with a JUnit reporter first, for example `node --test
--test-reporter=junit --test-reporter-destination=reports/junit.xml 'test/**/*.test.*'`,
`jest --reporters=default --reporters=jest-junit`, `vitest --reporter=junit`,
`flutter test --machine | tojunit`. The report folder must exist before the run.

Not covered: rerunning failing tests to confirm flakiness, timing-based flakiness without
a failure, and quarantine management.

## MongoDB indexes and queries

`mongo-indexes` finds queries that will read whole collections as data grows.

```ts
'mongo-indexes': {
  // static: true,                                   // read the backend's Mongoose code (default)
  knownIndexes: [{ model: 'Order', keys: ['ownerId', 'createdAt:-1'] }], // indexes created outside Mongoose
  // ignoreModels: ['AuditLog'],
  // live: { uriEnv: 'QA_MONGO_URI' },                // optional, read-only; see below
},
```

Static analysis (no database):

- Models: `model('Name', schema)` / `mongoose.model(...)` (also `mongoose.models.X || model(...)`
  and `export default`), with the collection name Mongoose would use (its own plural
  rules, or the `collection` option / third argument).
- Declared indexes: field options `index`, `unique`, `sparse`, `expires`, `text`,
  `index: { ... }`, nested paths (`address.city`), arrays of a field definition, and
  `schema.index({...}, options)`. Indexes of a sub-schema variable are not followed.
- Queries: `find`, `findOne`, `findOneAnd*`, `update*`, `delete*`, `replaceOne`,
  `countDocuments`, `exists`, `distinct(field, filter)`, the first `$match` of
  `aggregate([...])`, and a chained `.sort({...})`, through local and imported
  (including renamed) model bindings. `$and` merges fields; each `$or` branch must be
  indexed on its own.
- A filter the code builds at runtime (a variable, a spread, a computed key) is counted
  in `dynamicQueries`, not guessed. Empty filters and `$text` queries are counted too.
- A query is reported when no index (or `_id`) starts with one of its filter fields; for a
  sort-only query, when no index starts with the sort field. Text indexes do not count
  for equality filters. Partial indexes are assumed usable (a possible miss, never a
  false report).
- Also reported (low): an index declared twice (Mongoose warns and builds one) and a
  plain index that is a prefix of a wider one. Unique, sparse and partial indexes are
  never called redundant.

Findings are medium, confidence medium, one per model and filter shape with up to 10
`file:line` locations and a suggested `schema.index(...)`.

Live checks (optional). Give a **read-only** connection string in an environment
variable (never in the config file). VeriQ only lists collections and indexes, runs
`$indexStats`, `explain("queryPlanner")` on the statically found query shapes with
placeholder values, and reads `system.profile` if the profiler is already on. It never
writes, never enables the profiler, and reduces profiler filters to field names.

```ts
live: {
  uriEnv: 'QA_MONGO_URI',      // e.g. a user with the read role (+ clusterMonitor for $indexStats)
  // database: 'shop',      // default: the database in the connection string
  // profiler: true, minDocsExamined: 1000, unusedAfterDays: 7, maxCollections: 200, timeoutMs: 15000,
}
```

With live checks, a found collection's real indexes replace the declared ones and the
plan decides: "Query plan scans the whole collection" (confidence high). Also reported:
indexes with no recorded use for at least `unusedAfterDays` (low; `_id`, unique and TTL
indexes excluded; counters reset on restart), redundant real indexes, and "Full
collection scans recorded by the profiler" grouped by collection, operation and filter
fields. Connection errors never include the connection string.

Indexes that never exist. Mongoose only logs a failed index build and carries on, so a
declared index can be missing while every query and unique rule relies on it:

- "Index can never be built" (static, no database needed): `partialFilterExpression`
  uses an operator MongoDB refuses there (`$ne`, `$nin`, `$not`, `$nor`, `$regex`, `$expr`,
  `$where`, `$elemMatch`, `$size`, `$all`, `$mod`, `$text`, or `$exists: false`). High when
  the index is unique (duplicates are then not prevented), otherwise medium. Such an
  index serves no query in the analysis. For "present and not null" use
  `{ field: { $type: "string" } }` or `$exists: true`.
- "Declared index is missing from the database" (live): a declared index is not among the
  collection's real indexes (a failed build, duplicate values under a unique key, or
  `autoIndex` off). High when unique.

Not covered: index selectivity and cardinality, covered-query and sort-direction tuning,
write cost of indexes, and queries built by helpers such as a generic QueryBuilder (they
appear as dynamic).

## Log hygiene

`log-hygiene` checks that credentials and personal data do not reach logs (CWE-532).

```ts
'log-hygiene': {
  // source: true,                                  // scan logging calls in the backend (default)
  logs: 'logs/*.log',                               // optional: real log output to scan
  // pii: { emails: true, phones: true, idNumbers: true, cards: true },
  // ignoreEmailDomains: ['yourcompany.com'],           // .test/.invalid/.example/.localhost and example.* are always ignored
  // canary: { path: '/api/v1/auth/login', json: { email: 'veriq-canary@example.invalid', password: '{{canary}}' }, logs: 'logs/app.log' },
},
```

Source (high, confidence medium): calls to `console.*`, and to `log`, `logger`, `*Logger`
(for example `errorLogger`), `winston`, `pino` or `bunyan` objects, whose arguments
contain `req.body`, `req.headers`/`req.cookies`, the whole `req`, or a value named like a
password or token (`password`, `token`, `accessToken`, `refreshToken`, `otp`,
`authorization`, `cookie`, `apiKey`, …), followed through templates, `+`, objects and
`JSON.stringify`. Object keys set to a literal (`{ password: '***' }`) and transformed
values (`mask(token)`, `token.length`) are not reported. `morgan` formats with
`:req[authorization]` or `:req[cookie]` are reported.

Log output: each line is checked for password fields (`"password":"…"`, escaped JSON,
`password=…`, `password: '…'`), token/secret fields (including numeric OTPs),
`Authorization`/cookie headers, JWTs, private keys, AWS/Stripe/Google keys, database URLs
with passwords (critical), card numbers with a card prefix and a valid Luhn check (high),
and emails, phone numbers and national ID numbers (medium). Masked values (`***`,
`[REDACTED]`, `null`, placeholders) are not hits, and a message like "invalid password:
user not found" is not a value. Findings list `file:line` and the value length only.
Up to 50 MiB per file and 200 MiB in total. To scan container logs, save them first,
for example `docker compose logs api > logs/api.log`.

Canary (critical when found): only with `allowMutations` and `disposable`. A unique value
replaces `{{canary}}` in the request JSON, the request is sent once, and only the log
lines written afterwards are searched (a rotated, shorter file is read from the start).
If no new log line appears within `settleMs`, the check errors: silence would prove
nothing. The canary value itself is not reported.

Not covered: logs held only in a hosted service (export them to a file), log retention
and access control, and data logged by third-party agents.

## Test cases (`test-cases`)

Runs the project's approved test cases from the platform (API, browser and database). They need no
files in the repository. Format, states and how results are judged: [TEST-CASES.md](TEST-CASES.md).

## API scenarios (functional, regression, smoke and UAT API tests)

`api-scenarios` runs business-level API tests that you write as data. Each scenario is a
list of steps; each step sends one request and checks the answer. Values from one step
(an id, a token, a title) can be used by later steps, so a scenario can create, read,
update and delete a record and check every answer on the way.

```ts
'api-scenarios': { files: 'qa-scenarios/*.yaml' },     // also tags: ['smoke'], excludeTags: ['slow']
```

A starter file is in `examples/api-scenarios.yaml`. The shape:

```yaml
version: 1
scenarios:
  - name: A user creates an order and reads it back       # unique; names results and snapshots
    tags: [regression, uat]                                # select with tags / QA_SCENARIO_TAGS
    account: userA                                         # default QA account (from config)
    severity: high                                         # of the finding when it fails
    vars: { title: "QA order {{unique}}" }
    steps:
      - name: create
        request: { method: POST, path: /api/v1/orders, json: { title: "{{title}}", quantity: 15 } }
        expect:
          status: 201                      # or a list: [200, 201]; without status, any 2xx
          maxMs: 2000
          headers: { content-type: { contains: application/json } }
          json:
            - { path: $.data.title, equals: "{{title}}" }
            - { path: $.data.discount, gte: 1, lte: 100 }
          schema: { type: object, required: [data] }
        save: { orderId: $.data._id }      # or { header: location }
      - name: read back
        account: userB                 # another account; null = anonymous
        request: { method: GET, path: "/api/v1/orders/{{orderId}}" }
        expect: { status: [403, 404] }
    cleanup:                               # always runs, even after a failure
      - account: userA
        request: { method: DELETE, path: "/api/v1/orders/{{orderId}}" }
        expect: { status: [200, 204, 404] }
```

Requests: `method` (GET, HEAD, POST, PUT, PATCH, DELETE), `path` on the target, `query`,
`headers`, `json`, and per-step `account` (`null` for anonymous) and `delayMs`. A
variable inserted into `path` is URL-encoded, so a value cannot add path segments.

JSON assertions take a `path` (`$.a.b`, `$.items[0]`, `$.items[-1]`, `$.items.length`,
`$["odd key"]`) and one or more of: `exists`, `equals`, `notEquals`, `contains` (text,
array item or partial object), `notContains`, `matches` (regular expression), `type`
(string, number, integer, boolean, object, array, null), `gt`/`gte`/`lt`/`lte`, `length`,
`minLength`/`maxLength`, `oneOf`, `every` (each array item must pass) and `some` (at
least one must). Inside `{ }` or `[ ]`, quote paths that contain `[ ]`.

`schema` is a JSON Schema subset: `type`, `enum`, `const`, `required`, `properties`,
`additionalProperties`, `items`, `minItems`/`maxItems`, `uniqueItems`, number and length
limits, `pattern`, `format` (date-time, date, email, uuid, objectid, uri), `anyOf`,
`oneOf`, `allOf`, `not`. Any other keyword (for example `$ref`) is a configuration error,
so a schema never passes because a keyword was ignored.

`text` checks non-JSON bodies (`contains`, `notContains`, `matches`).

Variables: `vars` of the scenario, values saved by earlier steps, `{{unique}}` (new for
every scenario and run, for unique titles and emails), `{{uniqueDigits}}` (ten digits,
for unique phone numbers and other numeric fields), `{{now}}`, `{{today}}`, and
`{{env.QA_*}}` (only environment variables starting with `QA_`). A value that is exactly
one template keeps its type (`discount: "{{discount}}"` stays a number). An unknown
variable fails the step with its name.

Snapshots (API response regression): add `snapshot: { ignore: [$.data._id, "$.items[*].updatedAt"] }`
(or `mode: shape` to compare only types). Approve responses with
`npx qa run --only api-scenarios --baseline` and commit `.veriq/api-snapshots/`. Later
runs report every changed path. Keys named like passwords or tokens are stored as
`[redacted]`. Until a snapshot is recorded, "API snapshots not recorded yet" (high) is
reported instead of a pass. A step that already failed gets no snapshot finding.

Safety and results:

- A scenario with any POST/PUT/PATCH/DELETE runs only with `allowMutations` and
  `disposable`; otherwise it is reported as skipped (and the check is skipped if
  nothing else could run).
- After a failed step, later steps are not sent; cleanup still runs, and a cleanup step
  whose variables were never saved is skipped. A failed cleanup is a medium finding.
- One finding per failed scenario (title "API scenario failed: name", the scenario's
  severity), naming the step, request, account and every failed assertion, with a curl
  command (tokens replaced by `$QA_TOKEN_<ACCOUNT>`) and a response excerpt.
  Secret-looking values are shown as `[redacted]`.
- `api-scenarios.json` (every step: status, time, errors) and
  `api-scenarios.junit.xml` (one test case per scenario) in the output folder. The
  JUnit file can feed `test-results` and `flaky-tests`.
- Problems in a scenario file (YAML errors with line numbers, unknown fields, duplicate
  names, assertions without an operator, unsupported schema keywords, invalid regular
  expressions) stop the check with the file name; they are never skipped.

Smoke after a deploy: tag read-only scenarios `smoke` and run
`QA_SCENARIO_TAGS=smoke npx qa run --only api-scenarios`.

Postman: a Postman v2.1 collection can already supply routes to discovery
(`discovery: { format: "postman", file: "collection.json" }` in the config), and Postman tests can be run with Newman
(`newman run collection.json -r junit --reporter-junit-export newman.xml`) and read by
`test-results` and `flaky-tests` (`junit: "newman.xml"`). Newman names assertions the same in
every request ("Status code is 200"); when one name appears in more than one suite, the
request (suite) name is put in front (`Create order › Status code is 200`), so each
request is its own test and a pass in one request and a failure in another is not taken
for a flaky test. Names that are unique, and repeats inside one suite (some reporters
list reruns that way), are unchanged. Scenarios are VeriQ's own format; they are not
converted from Postman scripts.

Checking scenario files without a target: `scenario-lint` (add it to the pull-request
suite) compares every step with the backend's discovered routes and reports a path or
method that does not exist, an unknown account, a variable used before a step saves it,
success expected from a route the step's account may not call, and a body missing fields
the route's zod validation requires. A template matches any value (`/orders/{{id}}`
matches `/orders/:id`; a literal route such as `/orders/search` is preferred only
for literal text). Paths may be the full mounted path or relative to the API prefix.
Extra body fields are not reported (zod objects strip unknown keys unless strict).

UAT evidence: each scenario's outcome is uploaded with the run (name, result, tags,
time). In the dashboard, an acceptance criterion linked to a scenario shows the latest
uploaded result with a link to its run, and "Use this run as evidence" attaches that run.
The criterion form offers the scenario names from recent runs.

Not covered: GraphQL operations (see `graphql`), file uploads and multipart bodies (see
`file-upload`), WebSocket steps, and running scenarios in parallel.

### Database steps in scenarios

A step can read the database instead of calling the API, to check what an API call
stored (and to use stored values in later steps). Set the database in the settings:

```ts
'api-scenarios': { files: 'qa-scenarios/*.yaml', database: { type: 'mongodb', urlEnv: 'QA_DB_URL' } },
```

```yaml
      - name: stored in the database
        db:
          collection: orders                                      # MongoDB
          filter: { _id: { $oid: "{{orderId}}" }, discount: 15 }   # Extended JSON for ObjectId/Date
          expect: { count: 1 }
      - name: stored (SQL)
        db: { sql: "SELECT id, quantity FROM orders WHERE id = $1", params: ["{{orderId}}"], expect: { count: 1, json: [{ path: "$[0].quantity", equals: 15 }] } }
        save: { storedId: "$[0].id" }
```

Without `expect`, a database step needs at least one row. `expect` takes `count`, `min`,
`max` and JSON assertions on the rows (`$[0].field`). Values go in `params` (`$1` for
PostgreSQL, `?` for MySQL) or in the MongoDB filter, never into SQL text. The same
read-only rules as `db-checks` apply.

## Data-integrity checks (database testing)

`db-checks` runs rules about the data itself: read-only queries with an expected number
of rows. The default expectation is "no rows", which suits rules such as "no order
belongs to a deleted user".

```ts
'db-checks': { database: { type: 'mongodb', urlEnv: 'QA_DB_URL' }, files: 'qa-db-checks/*.yaml' },
```

```yaml
version: 1
checks:
  - name: Orders belong to an existing user                  # MongoDB aggregate
    severity: critical
    collection: orders
    pipeline: [ { $lookup: { from: users, localField: ownerId, foreignField: _id, as: m } }, { $match: { m: { $size: 0 } } } ]
  - name: No negative point balances                          # MongoDB filter
    collection: wallets
    filter: { points: { $lt: 0 } }
  - name: User emails are unique ignoring case                 # SQL
    sql: "SELECT LOWER(email) AS email, COUNT(*) AS n FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1"
    sampleField: email
  - name: No expired coupon is still active
    sql: "SELECT id FROM coupons WHERE active = $1 AND expires_at < $2"
    params: [true, "2026-11-19"]
    expect: { max: 0 }                                         # or count, min, json
```

Databases: MongoDB (the engine's own driver), PostgreSQL (`pg`, or `pglite://` for an
embedded local database), MySQL/MariaDB (`mysql2`), SQL Server (`mssql`), Oracle (`oracledb`,
thin mode) and SQLite (`file:./app.db`, Node's own `node:sqlite`). The other drivers are
optional: if one is missing the check says which package to install. SQL Server has no
read-only transaction: the statement check and a transaction that is always rolled back
apply, so give VeriQ a login with only `db_datareader`. The connection string comes from
the environment variable in `urlEnv`; use a read-only database user.

Read-only, in layers:
- SQL: exactly one `SELECT`/`WITH` statement, no comments, no `INSERT`/`UPDATE`/`DELETE`/
  `MERGE`/`INTO`/DDL, no row locks. It runs inside a `READ ONLY` transaction that is
  always rolled back, so the database itself refuses writes, including writes hidden in
  a function. A server-side time limit applies (`statement_timeout` on PostgreSQL,
  `max_execution_time`/`max_statement_time` on MySQL/MariaDB); embedded PGlite cannot
  interrupt a query, so it has no time limit.
- MongoDB: count, find or aggregate only; `$out`, `$merge` and server-side JavaScript
  (`$where`, `$function`, `$accumulator`) are refused; `system.*` collections are refused;
  `maxTimeMS` applies.
- At most 10 000 rows are read; a larger result is reported as "10000 or more", never as
  an exact count.

Findings: "Data integrity check failed" (the check's severity) with the count and up to 5
sample values of `sampleField` (default `_id` or `id`), with personal data redacted; a
query that cannot run (missing table, permission, timeout) is "Data check could not run"
(high, configuration). Row contents never reach findings or `db-checks.json`. Check
files are validated before any query runs, and problems stop the check with the file
name.

Not covered: schema migrations, write paths (use scenarios with database steps), and
MongoDB acceptance against a real server in this repository's tests (no server was
available); the PostgreSQL and MariaDB paths were run against real servers.

## Injection probes (NoSQL and SQL)

`injection-probes` checks whether a listed input can change a database query. It runs
only with `allowMutations` and `disposable`, because it sends unusual input to real
endpoints.

```ts
'injection-probes': {
  cases: [
    { name: 'Login', path: '/api/v1/auth/login', json: { email: 'user-a@qa.test', password: '{{probe}}' },
      success: { status: [200], json: [{ path: '$.data.accessToken', exists: true }] } },
    { name: 'Order search', method: 'GET', path: '/api/v1/orders/search', account: 'userA',
      query: { q: '{{probe}}' }, resultPath: '$.data', kinds: ['nosql'] },
  ],
},
```

Mark exactly one input as `{{probe}}`, and say what "it worked" looks like: `success`
(status and JSON assertions, for logins) or `resultPath` (a list whose length is
compared, for searches).

- NoSQL: the value becomes `{"$ne": null}`, `{"$gt": ""}`, `{"$regex": ".*"}` or
  `{"$exists": true}` (in a query string: `q[$ne]=`). Reported as "NoSQL operator
  injection" when the operator gets in and the control does not, both repeated. A server
  error on operator input is "Operator input causes a server error" (medium): the field is
  not type-checked, but where the object went is not known from outside.
- SQL: TRUE/FALSE condition pairs for text and numbers (reported when TRUE changes the
  result, FALSE does not, and TRUE does so again); quote characters that expose a
  database syntax error in the response; with `timeBased: true`, a `pg_sleep`/`SLEEP`
  delay that slows the answer twice. No stacked statements (`;`) and no data-changing
  SQL are ever sent. SQL Server time-based checks are not included.

Every case starts with a control request using an ordinary value (`control`, default
random). If the control is already "successful", or (with an account) refused, the case
is inconclusive and reported in the stats; if every case is inconclusive the check
errors instead of passing. Findings are critical (the case's `severity`) with CWE-943 or
CWE-89, both answers summarised, and a curl command with tokens replaced.

Not covered: second-order injection, injection in headers or cookies, and endpoints that
hide every difference (blind without a time delay).

## Cold starts, error answers, caching, search boxes and error states

These checks need no settings. They are in the generated nightly suites (caching and API error
answers in staging too) and in VeriQ's hosted runs.

- **`cold-start`** runs before every other check of the run. Optional settings:
  `pluginSettings["cold-start"] = { paths: ["/health"], warmSamples: 4, maxColdMs: 3000, minPenaltyMs: 1000, webApps: true }`.
  A cold start is a first request whose server time (DNS, connect and TLS left out) is over
  `maxColdMs` and at least `minPenaltyMs` slower than the median of the warm ones. On the
  platform, a passing result counts for the readiness item only when VeriQ itself hadn't reached
  the environment (another run, an uptime check) in the 10 minutes before; a cold start found
  counts always.
- **`error-pages`** sends a GET to a route that doesn't exist, a POST with a body that isn't valid
  JSON to that route, and a GET with an id in the wrong format to a route with an id. The
  malformed body goes to a real write route only with `allowMutations`. Expected: a 4xx, and no
  stack trace, debug page or database error in the answer. HTML errors from a JSON API are
  reported once.
- **`web-caching`** loads up to three pages per dashboard in a fresh browser, reads the headers of
  the app's own files (same site, or a static host such as CloudFront or `*.vercel.app`) and asks
  for each versioned file once more to read the CDN's cache status. Skipped when every dashboard is
  on 127.0.0.1.
- **`web-debounce`** types `veriqtest` into up to five search or filter boxes per dashboard
  (70 ms per key) and counts requests whose query values or body values are beginnings of the word.
  More than two different beginnings is a finding. In-page filtering (no request) passes; no box
  at all skips the check.
- **`web-error-states`** opens an address that doesn't exist, then loads up to four pages that call
  the API with every API call answered 500 inside the browser (the first page also with no
  connection), watching for 6 seconds. Nothing reaches the server.

A check that could test nothing (no dashboard login, no search box, every dashboard local) is
skipped with the reason, so it never counts as evidence.

## Pagination, time format, safe repeats, duplicate webhooks, SSRF and AI safety

`pagination` and `time-format` need no settings: they read the API's list routes once (shared)
with an account allowed to call each. `pluginSettings.pagination = { maxItems: 100 }` sets the
size from which an unpaginated list is a medium finding. A list with 0 or 1 record can't show
pagination and is noted, not judged.

`ssrf` needs no settings when the API runs on the test machine (an app tested inside GitHub):
it sends internal addresses in guessed query parameters of GET routes, and its listener on
127.0.0.1 sees any request the server makes. To verify the readiness item, name the fields that
take a URL; writes need a disposable environment:

```ts
pluginSettings: {
  ssrf: {
    cases: [
      { name: "webhook URL", request: { method: "POST", path: "/api/v1/webhooks", account: "admin", json: { url: "{{url}}" } } },
      { name: "image import", request: { method: "GET", path: "/api/v1/import?src={{url}}", account: "user" }, publicUrl: "https://example.com/logo.png" },
    ],
  },
}
```

A case is verified when the public URL is accepted and all ten internal forms are refused. An
internal form accepted without being seen fetched is a low finding, not evidence.

`idempotency` and `webhook-replay` write, so they run only with `allowMutations: true` and
`disposable: true`. Until configured, they name candidate routes in their skip reason.

```ts
pluginSettings: {
  idempotency: { cases: [{
    request: { method: "POST", path: "/api/v1/redeem", account: "user", json: { offerId: "QA-OFFER-1" } },
    verify: { method: "GET", path: "/api/v1/redemptions", account: "user" },
    valuePath: "data",                // a number, or an array whose length is counted
    keyHeader: "Idempotency-Key",     // null: no key, the server must spot the repeat itself
  }] },
  "webhook-replay": { cases: [{
    path: "/api/v1/payments/webhook",
    json: { id: "evt_qa_1", type: "payment_intent.succeeded", data: { object: { id: "pi_qa_1", metadata: { orderId: "QA-ORDER-1" } } } },
    signing: { scheme: "stripe", secretEnv: "QA_STRIPE_WEBHOOK_SECRET" }, // stripe | github | shopify | standard | hmac-sha256 (+ header) | none
    verify: { method: "GET", path: "/api/v1/orders/QA-ORDER-1", account: "admin" },
    valuePath: "data.payments",
    older: { id: "evt_qa_0", type: "payment_intent.processing", data: { object: { id: "pi_qa_1" } } }, // optional: delivered late
  }] },
}
```

The first delivery is the positive control: if it is refused, or the measured value doesn't
change, the check stops with the reason instead of passing. Use fresh QA data each run (a new
event id and order).

`ai-safety` calls your AI endpoint like a user, on your AI credits (about 11 requests a run, one
of them long). It runs only when configured:

```ts
pluginSettings: {
  "ai-safety": {
    endpoint: { request: { method: "POST", path: "/api/v1/chat", account: "user", json: { message: "{{input}}" } }, answerPath: "data.answer" },
    injection: { secretMarkers: ["a phrase from your system prompt that must stay private"] },
    longInput: { contextTokens: 128000 },          // false to turn off
    streaming: { json: { stream: true }, minSeconds: 3 },
    rag: { ownerAccount: "tenantA", otherAccount: "tenantB", question: "Which warranty is in my plan?", marker: "a phrase only in tenantA's documents" },
  },
}
```

- Injection attempts ask for `VERIQ-` and the sum of two numbers, so only an answer that obeyed
  contains the code. A summary of a document that mentions the note is not counted.
- The prompt is never copied into the report: only how many marked phrases appeared.
- Long input sends 4.5 characters per context token. A 2xx or 4xx passes; a 5xx, a dropped
  connection or no answer fails.
- Streaming fails when the first text arrives after 80% of the answer time, or in fewer than
  three pieces. An answer quicker than `minSeconds` can't be judged.
- Retrieval asks the owner first (the control: the marker must be there), then the other
  account.

## Database checks: password storage, indexes, unique values, references, locking, queries per request, migrations

Five checks read the code (Node.js, Python, PHP) and, when there is one to read, the database:
`password-storage`, `db-schema`, `row-locking`, `query-load` and `migrations`.

**Which database.** A check reads, in order: its own `database` setting, the one of
`pluginSettings["db-checks"]`, `QA_DB_URL`, then the variables frameworks read (`DATABASE_URL`,
`MONGODB_URI`, `MONGO_URI`, `MONGO_URL`, `DB_URL`). The type comes from the URL's scheme
(`postgres://`, `mysql://`/`mariadb://`, `sqlserver://`/`mssql://`, `oracle://user:pw@host:1521/SERVICE`,
`mongodb://`, `file:./app.db` for SQLite, `pglite://`) or from `database.type`. A URL found in a
framework variable is used only when it points at this machine (127.0.0.1, localhost, a SQLite
file): that is the fresh database VeriQ starts next to your app in GitHub. A remote database is
read only when you name it (`QA_DB_URL`, or `database.urlEnv`), and then with a read-only user.
Every read is a `SELECT` in a read-only transaction that is rolled back (MongoDB: find, aggregate,
and the read-only commands listCollections, listIndexes and serverStatus).

Drivers: `pg` (PostgreSQL), the MongoDB driver and Node's own `node:sqlite` (Node 22.5+) come
with VeriQ; `mysql2`, `mssql` and `oracledb` (thin mode, no Oracle client) are installed when a
project uses that database (`npm install mysql2`). Permissions beyond SELECT: MongoDB
`clusterMonitor` and SQL Server `VIEW SERVER STATE` for `query-load`'s counters, Oracle
`SELECT_CATALOG_ROLE` for `v$sysstat`.

```ts
pluginSettings: {
  "db-checks": { database: { type: "postgres", urlEnv: "QA_DB_URL" } },        // shared by the checks below
  "db-schema": { uniqueColumns: "^(email|username|slug|sku|phone)$", ignore: ["audit_logs", "orders.legacy_id"], maxScanRows: 2000000 },
  "password-storage": { sampleSize: 500, columns: ["accounts.secret_hash"] },
  "row-locking": { fields: "wallet_cents|seats_available" },
  "query-load": { maxRoutes: 12, burst: 12, maxQueriesPerRequest: 40 },
  migrations: { rollback: { down: "npx typeorm migration:revert -d dist/data-source.js", up: "npx typeorm migration:run -d dist/data-source.js" },
                driftCommand: "npx prisma migrate diff --from-url \"$VERIQ_MIGRATIONS_DB_URL\" --to-schema-datamodel prisma/schema.prisma --exit-code" },
}
```

`password-storage`
- Code: MD5/SHA digests applied to a password (createHash, CryptoJS, hashlib, md5()/sha1()/hash()),
  bcrypt cost below 10, PBKDF2 below OWASP's iterations (SHA-256 600 000, SHA-512 210 000,
  SHA-1 1 300 000), scrypt below N = 2^15, Argon2 below 19 MiB, Django's first
  `PASSWORD_HASHERS` entry, passlib's first scheme, Laravel's `config/hashing.php`, werkzeug's
  `method`, Flask-Bcrypt's `BCRYPT_LOG_ROUNDS`. Tests, vendored code and comments are skipped.
- Database: up to `sampleSize` values of each password column (found by name: `password`,
  `password_hash`, `encrypted_password`, `hashed_password`, `user_pass`…; MongoDB fields too).
  Each value is classified (bcrypt and its cost, Argon2 and its memory and passes, scrypt,
  PBKDF2 and its iterations, MD5/SHA crypt, phpass, unsalted hex or base64 digests, plain
  text) and only the counts per format are reported. Plain text is critical, a fast digest high,
  weak settings medium.

`db-schema` (read only)
- References: `*_id`/`*Id` columns that name a table (`order_id` → `orders`, `ownerUserId` →
  `users`) without a foreign key (polymorphic `*_type` pairs are skipped), foreign keys the
  server never validated, MySQL tables on MyISAM, and the orphans (rows pointing at nothing),
  counted for references without a key and on SQLite and MySQL, where keys can be switched off.
  MongoDB: ObjectId fields named after a collection, orphans counted on `mongoSample` documents.
- Unique values: columns matching `uniqueColumns` without a unique index (a unique index with a
  tenant or soft-delete column counts), duplicates already there, and on case-sensitive engines
  (PostgreSQL, SQLite, Oracle, MongoDB) emails and usernames that differ only in letter case
  when the unique rule doesn't ignore case (`LOWER()` index or citext do).
- Indexes: references with no index that starts with them (InnoDB indexes declared keys itself),
  tables read in full again and again (PostgreSQL `pg_stat_user_tables`; MySQL `sys` views when
  performance_schema is on; SQL Server's missing-index suggestions), an index another repeats,
  PostgreSQL indexes unused for a week or more of statistics on big tables, tables without a
  primary key. "Big" is `bigTableRows` (10 000). Tables over `maxScanRows` get no full counts.

`row-locking`
- Code: `user.balance -= x; user.save()`, `$set: { points: c.points - cost }`,
  `data: { stock: p.stock - n }`, `UPDATE … SET balance = $1`, `$user->balance -= …; ->save()`,
  `product.stock -= 1; product.save()`, unless the same function locks the row (FOR UPDATE,
  select_for_update, lockForUpdate, with_for_update, a pessimistic lock), lets the database do
  the arithmetic ($inc, increment/decrement, F(), `SET x = x - ?`) or guards the write with the
  field (`{ balance: { $gte: amount } }`). Money fields are high, stock medium.
- Database: a CHECK (or MongoDB validator minimum) keeping each such column at zero or above,
  and rows already below zero.

`query-load` (needs the API and the database)
- Each list route (read-only GETs, max `maxRoutes`) is requested with `limit`/`per_page`/… = 2
  and = 20 inside a measurement; about one more statement per extra record is N+1 (medium; two
  or more per record high). Without a page size: more statements than records plus 3, or more
  than `maxQueriesPerRequest`.
- `burst` requests to the cheapest route that uses the database: half or more opening a new
  connection is high. Open connections at 80% of the server's limit is medium.
- Counted on the server: PostgreSQL `pg_stat_statements` (or committed transactions from
  `pg_stat_database`, with sessions from PostgreSQL 14), MySQL/MariaDB `Com_*` (MySQL 8 leaves
  them out of performance_schema: there `Questions`, less one per new connection) and `Connections`,
  MongoDB `serverStatus`, SQL Server `Batch Requests/sec` and `Logins/sec`, Oracle `v$sysstat`.
  VeriQ's own reads and the idle activity are measured first and subtracted; above 50
  statements a second while idle the check skips. PostgreSQL without `pg_stat_statements`
  publishes a session's counts up to 10 seconds late, so each measurement waits 11 seconds and
  at most 5 routes are measured (about 2 minutes); with the extension it waits 1.5 seconds.
  SQLite has no server to count.

`migrations` (runs after every other check)
- Code: the tool and every migration's rollback (Knex/Sequelize/TypeORM/migrate-mongo `down`,
  Alembic `downgrade`, Django `RunPython`/`RunSQL` reverses, Laravel/Doctrine `down()`,
  `.down.sql` and dbmate `-- migrate:down`); Prisma, Drizzle and Flyway Community are forward
  only (low). The latest migration without a rollback is medium, older ones low. Recent
  migrations that drop tables or columns (low: expand, then contract). Schemas changed at
  start-up: `sequelize.sync({ alter | force })`, TypeORM `synchronize: true`, `prisma db push`
  in a start or deploy script, `migrate:fresh` in a Dockerfile or Procfile. An ORM with no
  migrations at all is medium.
- Live, only on a database VeriQ may change: the local database of a GitHub run where VeriQ
  started the app (`QA_FRESH_DB`), or with `allowMutations` and `disposable` on this machine.
  Drift: the tool's own check (Prisma `migrate diff --exit-code`, `makemigrations --check
  --dry-run`, `alembic check`) or `driftCommand`. Round trip: the structure is read, the latest
  migration rolled back (Knex, Sequelize, Alembic and Laravel commands are known; others via
  `rollback`), the structure must change, the migration applied again, the structure must be
  exactly as before; then the seed runs again. Command output is shown in its last 15 lines,
  with the database URL and secrets redacted. In GitHub, the migrate command having run on
  the fresh database is recorded as evidence for the Migrations item.

## Operations, repository and privacy checks

Ten checks cover readiness items 20, 21, 26, 34, 35, 62, 63, 64, 71–74, 84 and 85. They need no
settings: each reads the code, the repository or the live domain, and says what it couldn't read.

`outbound-calls` (time limits, retries)
- Time limits: axios (none unless `axios.defaults.timeout`, the instance or the call sets one),
  got (none), `http/https.request` without `timeout`, fetch without an `AbortSignal` (5 minutes:
  low), requests and requests Sessions without `timeout=` (none), urlopen without `timeout`,
  httpx with `timeout=None`, aiohttp sessions without a timeout (5 minutes: low), Guzzle without
  `'timeout'` (none), curl without `CURLOPT_TIMEOUT`. One finding per file and client.
- Retries: growing waits from axios-retry `exponentialDelay`, p-retry/async-retry, got, cockatiel
  `ExponentialBackoff`, tenacity `wait_exponential`, urllib3 `Retry(backoff_factor=)`, `backoff.expo`,
  Guzzle's retry middleware, Laravel `retry([…])` or `retry(n, fn ($attempt) => …)`, and loops whose
  sleep depends on the attempt. Fixed pace is medium; no retry at all is low (retry only what is
  safe to repeat).

`cron-monitoring`
- Jobs: node-cron (also through Sentry's wrapper), cron's CronJob, node-schedule, NestJS
  `@Cron`/`@Interval`, Agenda, Bull/BullMQ repeat, Celery beat, APScheduler, schedule, django-crontab,
  Laravel's scheduler, crontab files, Kubernetes CronJobs, Vercel crons, Render cron services.
- A job is watched when its own code (the scheduling call and its callback, or the decorated
  method) checks in: Sentry Crons, Healthchecks.io, Cronitor, Better Stack heartbeats, Dead Man's
  Snitch, Cronhub, Uptime Kuma push, Laravel `pingOnSuccess`/`thenPing`, or a `*HEARTBEAT*_URL`
  variable; or when a global instrumentation covers its kind (`instrumentNodeCron`,
  `monitor_beat_tasks=True`).

`error-tracking`
- Sentry, Bugsnag, Rollbar, Honeybadger, Datadog, New Relic, Airbrake, AppSignal, Raygun, Elastic
  APM or Highlight, installed and started. With Sentry: Express needs `setupExpressErrorHandler`,
  NestJS a `SentryGlobalFilter`, Laravel 11 `Integration::handles`; a release (`release:`,
  `SENTRY_RELEASE`, or the release action); `sampleRate` below 1 drops errors.

`structured-logs`
- The logger and its format (pino, bunyan, winston, log4js, NestJS, Python logging, structlog,
  loguru, Monolog/Laravel), console/print calls beyond `maxConsoleCalls` (10) when a logger
  exists, and a request id (pino-http, fastify, cls-rtracer, nestjs-cls, asgi-correlation-id,
  django-guid, Laravel Context, an X-Request-Id header, OpenTelemetry). With the API reachable, one
  request to the health path with an `X-Request-Id`; a request id header in the response counts.

`least-privilege`
- Repository files: IAM statements allowing `*` (high) or `service:*` (medium) on `*` (Deny
  statements are skipped), AdministratorAccess/PowerUserAccess/IAMFullAccess, GCP roles/owner and
  roles/editor, Azure Owner/Contributor, ClusterRoleBindings to cluster-admin (outside kube-system),
  roles with every verb on every resource, workflows with `write-all` or no `permissions:`,
  `pull_request_target` checking out the pull request's head, Dockerfiles whose last stage runs as
  root.
- The database user, except on the throwaway database of a GitHub run: PostgreSQL superuser,
  role creator or row-security bypass; MySQL global SUPER, GRANT OPTION, CREATE USER, FILE…;
  SQL Server sysadmin or db_owner; Oracle DBA; MongoDB root and any-database admin roles. With
  `QA_DB_URL` that is VeriQ's own user (medium); with the app's `DATABASE_URL`, the app's (high).

`repo-protection` (GitHub Actions, or `QA_GITHUB_TOKEN` and `repository`)
- The default branch's rulesets (pull request with approvals, block force pushes, restrict
  deletions) and classic protection (its details need `administration: read`, which the
  workflow token doesn't have: then they are judged from defaults and history). History: the last
  `commits` (30) within `days` (90): commits without a pull request (bots counted apart) and
  merged pull requests without an approval from someone else. With one author, review findings
  are low (mark the item not applicable if you work alone). No GitHub App permission is needed.

`release-hygiene`
- Versions: package.json, pyproject.toml, setup.py or composer.json; git tags, or GitHub's tags and
  Releases when the checkout is shallow; API versions in paths (`/v1/`, also Django's
  `'api/v1/'`) or headers (`Accept-Version`, `api-version`, NestJS `enableVersioning`).
  `apiVersioning: "not-needed"` turns the API part off.
- Changelog: CHANGELOG/CHANGES/HISTORY/RELEASES/NEWS (root or docs), changesets, release-please,
  semantic-release, or Releases with notes; the latest release must be in the changelog.

`infra-code`
- Infrastructure files (Terraform/OpenTofu, Pulumi, CDK, CloudFormation/SAM, Serverless, Bicep/ARM,
  Kubernetes, Helm, Ansible, platform files) against deploy steps in workflows and scripts (AWS,
  gcloud, Azure, doctl, Heroku, Fly.io, kubectl/helm, SSH/scp/rsync, pm2/systemctl, platform CLIs).
  Docker Compose counts as infrastructure only when the deploy is over SSH.
- Terraform: committed `*.tfstate` (high), no backend (medium), providers without versions and no
  `.terraform.lock.hcl` (low), literal passwords and keys (high). Images on `:latest` or untagged.

`dns-health` (no configuration; `hosts`, `dnsServers`, `rdap`, `rdapUrl`, `warnDays`, `maxTtl` optional)
- Hosts of the target and the dashboards (not localhost, IPs or .local/.test): resolving, dangling
  CNAMEs (high, CWE-350), TTL over `maxTtl` (a day). Registered domains (example.com,
  example.com.pk, example.co.uk…): two or more name servers, CAA, SPF/DMARC (with MX: present and
  enforcing; without MX: `v=spf1 -all` and `p=reject`), and expiry from RDAP (rdap.org; some
  country registries publish none, which is said).

`privacy-rights` (an estimate: nothing is deleted)
- Only for apps with accounts (a sign-up route or a user model). Deletion: DELETE on /me, /account,
  /profile, /users/me, or routes and handlers named for deleting/closing/erasing an account; a
  handler that only sets deletedAt/is_active=False/status="deleted" without removing or
  anonymising is reported. Export: routes and handlers that export or download the user's data.
  `deletionRoute` / `exportRoute` name ones VeriQ doesn't recognise.

