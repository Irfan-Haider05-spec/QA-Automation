# Production readiness

The **Readiness** tab of a project shows, for a 103-item production checklist, what is shown to be in place and by whom. Reports for clients carry the same statuses (never the team's notes or links).

## How an item is known

- **VeriQ checks it.** Verified only when a run in the last 30 days actually tested the item (the check ran tests for it; a check that was skipped, or not configured for that item, proves nothing) and found no problem. Each check counts with its latest result, so an old pass of one check cannot hide a newer problem found by another. Runs that couldn't test the code ("Couldn't test") prove nothing. The team can mark such an item *not applicable*, never *in place*.
- **VeriQ's monitor.** Uptime is measured by VeriQ's server, which checks each monitored (verified) environment from outside every minute or as set. It is verified when the last 7 days were at least 80% checked and availability met the environment's target, and is a problem while the environment is down or below its target. Availability counts only checked time.
- **Your test.** Business rules only your own tests can prove. Tag an API scenario or a DB rule with `readiness:<id>`: a passing one verifies the item, a failing one is a problem. Without such a test the team can confirm it.
- **Team confirms.** No outside tool can test it (backups, postmortems, feature flags). The team says what is in place, optionally with an https evidence link; the confirmation is asked again after 90 days.

Statuses: Verified by VeriQ · Problem found · Accepted risk (the problem's issue is accepted or ignored) · Confirmed by the team · Confirmation expired · Not applicable · Not tested yet · Needs your test or confirmation.

"Shown in place" = (verified + confirmed) ÷ applicable items. VeriQ's own extra checks ("Beyond the checklist") are listed separately and not counted in it.

## Database and data

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 1 | Indexes | `indexes` | VeriQ: Database structure (`db-schema`), Database indexes (`mongo-indexes`) |  |
| 2 | No N+1 queries | `n-plus-one` | VeriQ: Queries per request (`query-load`) | List routes VeriQ can call; counted on a quiet database (the fresh one in GitHub, or staging) |
| 3 | Connection pooling | `connection-pooling` | VeriQ: Queries per request (`query-load`), Load (`load-smoke`), Load test (`load-stress`) |  |
| 4 | Migrations | `migrations` | VeriQ: Migrations (`migrations`) |  |
| 5 | Migration rollback | `migration-rollback` | VeriQ: Migrations (`migrations`) | The round trip runs on a throwaway database, with Knex, Sequelize, Alembic, Laravel or a configured command |
| 6 | Backups | `backups` | Team confirms |  |
| 7 | Restore tested | `restore-test` | Team confirms |  |
| 8 | Transactions | `transactions` | Your test (`readiness:transactions` tag) or team confirms |  |
| 9 | Race conditions | `race-conditions` | VeriQ: Race conditions (`race-conditions`) |  |
| 10 | Locking for balances and stock | `row-locking` | VeriQ: Balances under concurrency (`row-locking`), Race conditions (`race-conditions`) |  |
| 11 | Unique values enforced | `unique-constraints` | VeriQ: Database structure (`db-schema`), Data integrity (`db-checks`) |  |
| 12 | No orphaned records | `foreign-keys` | VeriQ: Database structure (`db-schema`), Data integrity (`db-checks`) |  |
| 13 | Recoverable deletes | `soft-deletes` | Team confirms |  |
| 14 | Pagination | `pagination` | VeriQ: Pagination (`pagination`) | List routes VeriQ can call without parameters |

## Performance and infrastructure

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 15 | Times stored in UTC | `timezones` | VeriQ: Time format (`time-format`) | Times in the API's list answers; how the database stores them is not read |
| 16 | Caching | `caching` | Team confirms |  |
| 17 | Fresh data after changes | `cache-invalidation` | Your test (`readiness:cache-invalidation` tag) or team confirms |  |
| 18 | Load tested | `load-testing` | VeriQ: Load (`load-smoke`), Load test (`load-stress`) |  |
| 19 | Cold starts | `cold-starts` | VeriQ: Cold starts (`cold-start`) | Counts only after 10 minutes without VeriQ traffic; other visitors may have kept the app warm |
| 20 | Timeouts on outside calls | `timeouts` | VeriQ: Calls to other services (`outbound-calls`) | Read from the code: calls through clients VeriQ doesn't know aren't seen |
| 21 | Retries with backoff | `retries` | VeriQ: Calls to other services (`outbound-calls`) | Read from the code |
| 22 | Safe repeats | `idempotency` | VeriQ: Safe repeats (`idempotency`) | The writes you name, on a disposable environment |
| 23 | Queues for heavy work | `queues` | Team confirms |  |
| 24 | Background jobs | `background-jobs` | Team confirms |  |
| 25 | Failed jobs kept | `dead-letter` | Team confirms |  |
| 26 | Scheduled jobs watched | `cron-monitoring` | VeriQ: Scheduled jobs watched (`cron-monitoring`) | Jobs scheduled in the code and deployment files; a scheduler's dashboard (Heroku Scheduler, cloud schedulers) isn't read |
| 27 | Incoming webhooks handled | `webhooks` | Your test (`readiness:webhooks` tag) or team confirms |  |
| 28 | Duplicate webhooks safe | `webhook-retries` | VeriQ: Duplicate webhooks (`webhook-replay`) | The webhook events you name, signed by VeriQ, on a disposable environment |
| 29 | Debounced inputs | `debouncing` | VeriQ: Search boxes (`web-debounce`) | Search and filter boxes on the pages the crawl reaches |
| 30 | Autoscaling | `autoscaling` | Team confirms |  |
| 31 | Static files cached at the edge | `cdn` | VeriQ: Caching and CDN (`web-caching`) | The dashboards' own files, on hosted environments |
| 32 | Optimized images | `images` | VeriQ: Performance (Lighthouse) (`lighthouse`), Links and SEO (`links-seo`) |  |
| 33 | JavaScript bundle size | `bundle-size` | VeriQ: Bundle size (`bundle-budget`) |  |
| 34 | Error tracking | `error-tracking` | VeriQ: Error tracker (`error-tracking`), Errors after a release (`post-deploy-errors`) |  |
| 35 | Structured logs | `structured-logs` | VeriQ: Structured logs (`structured-logs`) |  |
| 36 | Uptime monitored | `uptime` | VeriQ: the uptime monitor | VeriQ's monitor of verified environments; needs 7 days of checks |

## Reliability

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 37 | Alerts | `alerts` | Team confirms |  |
| 38 | Health endpoint | `health-checks` | VeriQ: Health, headers and CORS (`health-cors`) |  |
| 39 | UI survives errors | `error-boundaries` | VeriQ: Error states (`web-error-states`) | API failures simulated in the browser on up to 4 pages per dashboard |
| 40 | Friendly error pages | `error-pages` | VeriQ: API error answers (`error-pages`), Error states (`web-error-states`), Passive security scan (`zap-baseline`) |  |
| 41 | Status page | `status-page` | Team confirms |  |
| 42 | One-step rollback | `rollbacks` | Team confirms |  |
| 43 | Feature flags | `feature-flags` | Team confirms |  |
| 44 | Kill switches | `kill-switches` | Team confirms |  |
| 45 | Circuit breakers | `circuit-breakers` | Your test (`readiness:circuit-breakers` tag) or team confirms |  |
| 46 | Fallbacks | `fallbacks` | Your test (`readiness:fallbacks` tag) or team confirms |  |
| 47 | Postmortems | `postmortems` | Team confirms |  |
| 103 | Disaster recovery drills | `dr-drills` | Team confirms |  |

## Security

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 48 | Input validation | `input-validation` | VeriQ: Input validation (code) (`validation-coverage`), API fuzzing (`api-fuzz`), Form validation (`web-forms`) |  |
| 49 | SQL and NoSQL injection | `sql-injection` | VeriQ: Injection (`injection-probes`) | Inputs listed in injection-probes; code scans add findings |
| 50 | Cross-site scripting | `xss` | VeriQ: Browser security (`web-client-security`) | Pages and inputs listed in web-client-security |
| 51 | Cross-site request forgery | `csrf` | VeriQ: Browser security (`web-client-security`) | Forms and endpoints listed in web-client-security |
| 52 | CORS | `cors` | VeriQ: Health, headers and CORS (`health-cors`) |  |
| 53 | Server-side request forgery | `ssrf` | VeriQ: Server-side request forgery (`ssrf`) | Verified on the URL fields you name; guessed parameters are probed when the API runs on the test machine |
| 54 | Password hashing | `password-hashing` | VeriQ: Password storage (`password-storage`) |  |
| 55 | Sessions expire | `session-expiry` | VeriQ: Sessions and tokens (`auth-session`) |  |
| 56 | Token rotation | `token-rotation` | VeriQ: Sessions and tokens (`auth-session`) | When refresh settings are configured in auth-session |
| 57 | Minimal OAuth scopes | `oauth-scopes` | Your test (`readiness:oauth-scopes` tag) or team confirms |  |
| 58 | Two-factor sign-in | `two-factor` | Team confirms |  |

## Delivery and workflow

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 59 | Webhook signatures | `webhook-signatures` | VeriQ: Webhook signatures (`webhook-security`) |  |
| 60 | Upload limits | `upload-limits` | VeriQ: Upload limits (`file-upload`) |  |
| 61 | Dependencies kept safe | `dependencies` | VeriQ: Dependencies (`deps`), Containers and infrastructure (`container-iac`), Licenses (`license-sbom`) | npm audit; other ecosystems through Trivy |
| 62 | Least privilege | `least-privilege` | VeriQ: Least privilege (`least-privilege`), API access control (`api-auth`), Route security (code) (`route-auth`), Access rules (`authz-matrix`) | Cloud console users, access keys and staff accounts outside the repository are for the team to confirm |
| 63 | Protected main branch | `branch-protection` | VeriQ: Branch protection and reviews (`repo-protection`) | Read in GitHub Actions with the workflow's token (or QA_GITHUB_TOKEN) |
| 64 | Code review | `code-review` | VeriQ: Branch protection and reviews (`repo-protection`) | Read in GitHub Actions with the workflow's token (or QA_GITHUB_TOKEN) |
| 65 | Automated tests | `tests` | VeriQ: Test results (`test-results`), Changed-line coverage (`diff-coverage`), Flaky tests (`flaky-tests`) |  |
| 66 | CI/CD | `ci-cd` | VeriQ: CI runs |  |
| 67 | Staging | `staging` | VeriQ: a tested staging environment | VeriQ sees that one is tested, not how closely it mirrors production |
| 68 | Separate dev and prod | `dev-prod-separation` | Team confirms |  |
| 69 | Pull requests tested running | `preview-deploys` | VeriQ: pull requests tested running |  |
| 70 | Seed data | `seed-data` | Team confirms |  |
| 71 | Versioning | `versioning` | VeriQ: Versions and changelog (`release-hygiene`) |  |
| 72 | Changelog | `changelog` | VeriQ: Versions and changelog (`release-hygiene`) |  |
| 73 | Infrastructure as code | `infrastructure-as-code` | VeriQ: Infrastructure in code (`infra-code`), Containers and infrastructure (`container-iac`) | Cloud accounts aren't read: resources made by hand next to the code aren't seen |
| 74 | DNS | `dns` | VeriQ: DNS (`dns-health`), Certificates, DNS and email (`tls-dns-mail`) |  |
| 75 | TLS certificates | `ssl-renewal` | VeriQ: Certificates, DNS and email (`tls-dns-mail`) |  |

## Email, payments and billing

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 76 | Email authentication (SPF, DKIM, DMARC) | `email-auth` | VeriQ: Certificates, DNS and email (`tls-dns-mail`) | When a mail domain is configured in tls-dns-mail |
| 77 | Payments confirmed by webhook | `payment-webhooks` | Your test (`readiness:payment-webhooks` tag) or team confirms |  |
| 78 | Failed payments | `failed-payments` | Your test (`readiness:failed-payments` tag) or team confirms |  |
| 79 | Refunds | `refunds` | Your test (`readiness:refunds` tag) or team confirms |  |
| 80 | Proration | `proration` | Your test (`readiness:proration` tag) or team confirms |  |
| 81 | Sales tax and VAT | `tax` | Your test (`readiness:tax` tag) or team confirms |  |
| 82 | Invoices | `invoices` | Your test (`readiness:invoices` tag) or team confirms |  |
| 83 | Plan limits | `usage-limits` | Your test (`readiness:usage-limits` tag) or team confirms |  |

## User data and privacy

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 84 | Account deletion | `account-deletion` | VeriQ: Account deletion and data export (`privacy-rights`) | An estimate from route and handler names; nothing is deleted |
| 85 | Data export | `data-export` | VeriQ: Account deletion and data export (`privacy-rights`) | An estimate from route and handler names |
| 86 | Privacy policy | `privacy-policy` | VeriQ: Privacy and consent (`privacy-consent`) |  |
| 87 | Cookie consent | `cookie-consent` | VeriQ: Privacy and consent (`privacy-consent`) |  |
| 88 | Privacy-safe analytics | `analytics` | Your test (`readiness:analytics` tag) or team confirms |  |
| 89 | Accessibility | `accessibility` | VeriQ: Accessibility (`web-a11y`) |  |
| 90 | SEO basics | `seo` | VeriQ: Links and SEO (`links-seo`) |  |

## AI features

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| 91 | Prompt injection | `prompt-injection` | VeriQ: AI safety (`ai-safety`) | Your AI endpoint, when configured; six injection forms and the phrases you mark private |
| 92 | AI cost per user | `token-costs` | Team confirms |  |
| 93 | AI spend caps | `spend-caps` | Team confirms |  |
| 94 | Long inputs handled | `context-limits` | VeriQ: AI safety (`ai-safety`) | Your AI endpoint, when configured |
| 95 | Model fallback | `model-fallbacks` | Team confirms |  |
| 96 | Streamed answers | `streaming` | VeriQ: AI safety (`ai-safety`) | Your AI endpoint, when configured |
| 97 | AI provider limits | `provider-rate-limits` | Your test (`readiness:provider-rate-limits` tag) or team confirms |  |
| 98 | AI evaluations | `evals` | Your test (`readiness:evals` tag) or team confirms |  |
| 99 | Grounded answers | `hallucination` | Your test (`readiness:hallucination` tag) or team confirms |  |
| 100 | Embeddings | `embeddings` | Team confirms |  |
| 101 | AI retrieval respects access | `rag-isolation` | VeriQ: AI safety (`ai-safety`) | A question and a marker from one account's documents, asked by another account |
| 102 | AI answer caching | `ai-caching` | Team confirms |  |

## Beyond the checklist

| # | Item | id | How it's known | Limits today |
|---|---|---|---|---|
| + | Tenant isolation | `tenant-isolation` | VeriQ: Tenant isolation (`tenant-isolation`) |  |
| + | No committed secrets | `secrets` | VeriQ: Committed secrets (code) (`secrets`) |  |
| + | No sensitive data in responses | `data-exposure` | VeriQ: Data exposure (`data-exposure`), Privacy and consent (`privacy-consent`) |  |
| + | Security headers | `security-headers` | VeriQ: Health, headers and CORS (`health-cors`), Passive security scan (`zap-baseline`), Browser security (`web-client-security`) |  |
| + | Rate limiting | `rate-limiting` | VeriQ: Rate limiting (`rate-limit`) |  |
| + | No secrets in logs | `log-secrets` | VeriQ: Secrets in logs (`log-hygiene`) |  |
| + | Password policy | `password-policy` | VeriQ: Password policy (`password-policy`) |  |
| + | No open redirects | `open-redirects` | VeriQ: Browser security (`web-client-security`) |  |
| + | API without server errors | `api-crashes` | VeriQ: API smoke test (`api-smoke`), API fuzzing (`api-fuzz`) |  |
| + | Dashboards without errors | `broken-pages` | VeriQ: Dashboard crawl (`web-crawl`) |  |
| + | Business flows | `business-flows` | VeriQ: Business flows (`flows`), API scenarios (`api-scenarios`) |  |
| + | Cross-browser | `cross-browser` | VeriQ: Cross-browser (`cross-browser`) |  |
| + | No unintended visual changes | `visual-regression` | VeriQ: Visual changes (`web-visual`) |  |
| + | Real-time events | `realtime` | VeriQ: Real-time events (`socket-fanout`) |  |
| + | Mobile app | `mobile` | VeriQ: Mobile flows (`mobile`), Mobile build scan (`mobile-static`) |  |
| + | No breaking API changes | `api-contract` | VeriQ: API compatibility (`api-contract`) |  |
| + | Configuration documented | `config-drift` | VeriQ: Environment variables (code) (`env-drift`) |  |
| + | Code quality | `code-quality` | VeriQ: Code quality (`code-quality`) |  |

