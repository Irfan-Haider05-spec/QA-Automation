# VeriQ validation and fixes

## No nightly run any more — 25 December 2026

The workflow VeriQ writes no longer runs on a schedule: it tests pull requests and pushes. The checks only
the nightly run did (for example Lighthouse, load, ZAP, cold start) are the **full** suite now, which runs
when someone starts it: GitHub → Actions → QA → *Run workflow*, or *Full checks* under *Run now*.

- **Less is tested by itself.** Those checks no longer run unless started, and an issue only they find stays
  open until a full run or a person closes it.
- A repository that is already connected keeps its schedule until its `qa.yml` changes: delete the
  `schedule:` and `- cron:` lines, or connect it again in CI setup.
- `nightly` in an older `qa.config.ts` or workflow still works; it is the same list as `full`.
- Schedules on the project's *Schedules* tab are unchanged; there is none unless someone adds one.

**Tests:** engine 383 passed, 2 failed (Firefox and WebKit aren't installed here), 8 skipped; API 249/249 on
PostgreSQL, 248 and 1 skipped on PGlite; runner, self-test and Action test pass; dashboard 108 passed, 1 skipped.

## Several test accounts in the setup, and what an API needs them for — 24 December 2026

The setup's *Test accounts* step showed one account and offered more only after saving it; it had no
*Device* field, which some login requests need, and didn't say why an API needs accounts at all.

**Changed** (`apps/dashboard/src/pages/Setup.tsx`):
- *Add another account* is always there, and all rows are saved together. A row that is refused stays to be
  corrected; the others are saved. *Continue* waits while something typed isn't saved.
- An API starts with two rows, each saying what it is for (two customers with the same role, then an admin),
  explains why the frontend's accounts aren't used, and has *Device*.
- With several accounts, each dashboard's login account can be picked there. Before, the list could name the
  wrong one, and removing the account in use left the dashboard without one.
- `qa.config.ts` compares two accounts of the same role for tenant isolation, whatever order they were
  added in (`tenantPair`). Without such a pair it is the first two, as before. Existing files don't change.
- Events such as ROLE_CREATED are no longer suggested as roles. A setup already started keeps its old list.

**Tests:** API 249/249 on PostgreSQL; dashboard 108 passed, 1 skipped, the API's accounts step on desktop and phone sizes with accessibility
checks. An API login is still first tried by the first run.

## Every site given by name was "No connection (ERR_INVALID_IP_ADDRESS)" — 24 December 2026

VeriQ checks a site's addresses, then connects only to those. Node 20 and later asks for them as a list;
VeriQ gave one. So each check of a real hostname failed before connecting: the setup wizard's address
check, *Check setup* and the uptime monitor, which could open an incident for a site that was up. The
tests used `127.0.0.1`, which skips that step.

**Fixed** (`apps/api/src/lib/uptime.ts`): the whole checked list is given, so a server without IPv6 also
falls back to IPv4. Private addresses are still refused. **Tests:** the check by hostname, with Node's
address selection on and off; it fails on the old code. API 248/248 on PostgreSQL. Incidents already recorded stay in the history.

## Setup on one page, and issues closed by the wrong run — 24 December 2026

**Issues closed by the wrong run.** A project's two dashboards share one list of issues. A clean run of
business marked admin's open problems "Fixed", and admin's next run called them regressions. The same
happened with code checks when two repositories report to one project.

**Fixed** (`apps/api/src/modules/runner/ingest.ts`): a problem of a live check closes only when every
environment it was found in has been tested clean since; one of a code check, every repository. A run
that names no environment can't close a problem that has one. Deleted environments hold nothing open.
What a run finds, the gate and CI are unchanged. Issues that were closed wrongly before stay "Fixed"
until a run finds them again.

**The setup wizard** (New project, when the server has the GitHub App and you are an owner or admin):
- Repository: VeriQ suggests the staging branch, the apps, login pages, roles, names and the deploy
  checks to wait for. A repository that another project uses already is pointed out.
- Address: each one is opened once (a GET without any login). It is saved as one environment per host.
- Test accounts: named after their role; the first one is set as each dashboard's account.
- Pull request: also puts the domain's proof into a web app's public folder, if the repository has one.
  This file doesn't count as an app change, so the first run still doesn't wait for a deploy.
- Then the page follows the merge, the first run of each environment and the domain.
- A backend in a folder of its own gets that folder in `qa.config.ts`.

An unfinished setup is kept on the project (`projects.setup`, migration 033). The project uses the same
environments, accounts and connection as one made by hand, and those projects are unchanged.

**Tests:** engine 381 passed, 2 failed (Firefox and WebKit aren't installed here), 8 skipped; API 248/248 on
PostgreSQL 16, 247 and 1 skipped on PGlite; runner, self-test and Action test pass; dashboard 106 browser
tests passed, 1 skipped, the wizard on desktop and phone sizes with accessibility checks. 21 of 22 mutation
checks caught, 1 of them after a test was added. The one missed removes the lock against a double press;
without the lock and with a short pause added, the same test does fail.

**Not covered:**
- No real GitHub: the API tests use a local stand-in, the browser tests answer for it. On Rewaldo's
  frontend code, read from disk, VeriQ found both dashboards, both login pages and the merchant roles;
  some of the admin's role suggestions were display texts.
- VeriQ logs in only to a verified domain. Before that the login is first tried by the first run.
- Roles come from Node.js, Python, PHP and Prisma code that lists them. An API's login isn't tried here.
- Only Cloudflare's deploy check is recognised; other hosts start with `*staging*`.

## A failed Cloudflare build that hid a good deploy — 24 December 2026

**Seen:** Rewaldo's business dashboard was "Couldn't test: your deploy failed", while its live site already
served the pushed code. Cloudflare reports every build of a Worker under one check name, and VeriQ took
the newest one; GitHub's default answer even leaves the older ones out.

**Fixed** (`src/core/deploy-checks.ts`), for checks named "Workers Builds: …" only:
- All builds of the commit are read. If one deployed it, it is tested, and the log links the failed one.
- A preview (told by its link or its summary) never stands in for a deploy: one that passed doesn't hide
  a deploy that failed. It counts after 2 minutes when there is nothing else.
- A failure waits 1 minute for another build of the same commit.
- When every build failed, the message says how many there were.

**Tests:** engine 380 passed, 2 failed (Firefox and WebKit aren't installed here), 8 skipped, the database
tests in a run of their own; Action test passes; 10 of 10 mutation checks caught, 1 of them after a test
was added. The API and the dashboard didn't change; their tests weren't run again.

**Not covered:** the check runs of that commit couldn't be read (private repository), so it isn't known
whether the good deploy reported one. If it didn't, VeriQ still says "Couldn't test". The preview link is
as others have observed it; Cloudflare doesn't document it.

The uptime history test could fail on a busy machine: its limit for "slow" was 50 ms. Limit and slow
answer are now ten times longer.

## The first rules from Rewaldo's code — 23 December 2026

**Seen:** labels and rules arrived from CI. The only rule shown was "useUser must be used within a
UserProvider", and "Admin Dashboard" was a heading of every page.

**Fixed:** messages for developers are no rules. Messages kept in an errors object (`errors.name = "…"`,
`setErrors({ … })`) are. What stands on more than 80% of a dashboard's pages (3 or more) isn't offered to
the model.

**Tests:** engine 375 passed, 2 failed (Firefox and WebKit aren't installed here), 8 skipped; API 234/234
on PostgreSQL 16; 7 of 7 mutation checks caught. The dashboard didn't change; its tests weren't run again.


## The AI finds the rules itself — 23 December 2026

**Asked:** the AI should read the code and endpoints of what is chosen, state the best rules and write the
test cases, instead of people typing rules.

**Change:**
- **CI reads the refusals in the code** (`src/discovery/code-rules.ts`): controller, service, helpers and
  `refine()` for a route; forms and error messages for a page. With file and line, secrets taken out.
  `codeRules: false` turns it off.
- **The model states rules first, then cases.** Each rule names its line of code, the team's text, or
  that no line says it. The dashboard shows each rule with its line (`031_design_rules.sql`).
- **A case may expect a refusal the field limits don't show** when it rests on that route's own code. The
  status the code gives is among those expected.
- The text field is optional now. The App map shows the rules it knows.

**Tests:** engine 374 passed, 2 failed (the known ones: Firefox and WebKit aren't installed here), 8
skipped; API 233/233 on PostgreSQL 16, 232 and 1 skipped on PGlite; runner 17/17; self-test and Action
test pass; dashboard e2e 102 passed, 1 skipped; 24 of 24 mutation checks caught.

**Found on real code:** two public Express projects gave rules for 1 and 0 of 14 routes, because their
services come through index files; a React project gave none, because its paths are constants. Now 11 and
10 of 14 routes, and 6 pages.

**Not covered:** no customer code was read here. How
well Qwen 2.5 7B puts these conditions into rules shows only on the operator's server.

## The Test Designer's first real run: 26 ideas, 0 drafts — 23 December 2026

**Seen:** on Rewaldo's admin dashboard the operator's Qwen 2.5 7B wrote 26 cases for 13 pages and VeriQ
left out all of them ("Audit Logs", which VeriQ hasn't seen).

**Cause:** the App map had the pages but none of their headings and buttons. VeriQ asked the model
anyway, telling it the labels weren't known, so it could only guess. The form let it write any text.

**Fixed:**
- A page without known labels can't be chosen, in the dialog and in the API, with what to do. The App
  map lists it as a gap.
- The form holds the names: the model picks headings, buttons and fields from the page's or route's own
  list. Buttons that change data aren't on it. The step "text is not there" is gone: it led only to
  cases like "no unexpected element".
- The crawl looks again, up to 3 seconds, when an app is still showing a spinner.
- A run without labels (an older runner) no longer hides labels an earlier run saw.
- The row of tabs shows a thin scrollbar only when it is needed.

**Tests:** engine 370 passed, 2 failed (the known ones: Firefox and WebKit aren't installed here), 8
skipped; API 230/230 on PostgreSQL 16, 229 and 1 skipped on PGlite; runner 17/17; self-test and Action
test pass; dashboard e2e 102 passed, 1 skipped; 14 of 14 mutation checks caught.

**Not covered:** why Rewaldo's labels were missing (no run after the update, or a runner that wasn't
rebuilt) can only be seen on the live server, and so can how good the model's cases are with labels.

## The Test Designer: AI that writes draft test cases — 23 December 2026

**Why:** writing test cases takes the time teams don't have. A small model can help only if it can't
invent anything and a person has the last word.

**Change:**
- **The App map knows names.** Fields a route takes (validation schemas, OpenAPI), names and types of
  answers (`api-smoke`), headings, buttons, fields and columns of pages (`web-crawl`). Never values.
- **Write with AI** on the Test cases tab: choose modules and pages, say what must work, get drafts.
- **The model chooses, VeriQ builds.** It picks from lists; code makes the case and leaves out what is
  unknown, contradictory, repeated or already checked by VeriQ, with the reason.
- **A job in the database (`030_test_designer.sql`)**, part by part, projects taking turns. It survives
  a restart, stops when the AI can't be used, goes on from the same part, and can be cancelled.
- **Counted:** how many of its cases were approved as written, changed, retired or wait.

**Found and fixed while testing:** the prompt for a page with very many labels was too long for a
model with 8192 tokens. A test now holds the longest prompts under that.

**Tests:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | clean |
| Engine (`test:expanded`, with PostgreSQL and MariaDB) | 369 passed, 2 failed, 8 skipped |
| API on PostgreSQL 16 | 228/228 |
| API on PGlite | 226 passed, 1 skipped (it needs PostgreSQL); one test added after |
| Runner; self-test; Action test | 17/17; pass; pass |
| Dashboard e2e | 102 passed, 1 skipped |
| Mutation checks (API ones on PostgreSQL) | 44 of 44 caught, 2 of them after a test was added |

The 2 failures are the known ones: they need Firefox and WebKit, which aren't installed here. On the
self-test app, a case made from a stand-in's choices finds the planted cross-tenant read.

**Not covered:**
- **No real model wrote a case here.** The tests use a stand-in with the OpenAI chat API. How good the
  cases of Qwen 2.5 7B are, and how long a part takes, shows only with the operator's Ollama.
- No customer project was mapped with the new field names yet.

## VeriQ's own AI, without user keys — 22 December 2026

**Why:** users should not need an API key or a subscription of their own. The operator starts with
Qwen 2.5 7B in Ollama and changes the model later, without changing how anything works.

**Change:**
- **The server names the model** (`AI_API_URL`, `AI_MODEL`): any service with the OpenAI chat API.
  The organization's key, model and dollar budget are gone (`029_own_ai.sql` deletes stored keys).
- **Limits.** Tokens per organization and month, or per plan (`monthlyAiTokens`), and a dollar budget
  for the whole server when the model costs money.
- **Queue.** `AI_MAX_PARALLEL` calls at a time, organizations taking turns.
- **Answers in a fixed form (`askAi`).** Held to a JSON schema, checked again, asked again once.
- **Agreement.** Turning AI on says where the model runs. A new provider needs a new yes; the
  migration turns AI off everywhere, because earlier agreements named another provider.
- Texts too long for the model are refused, because Ollama cuts them silently.
- 23 December: a private VPN address (Tailscale, 100.64–100.127) counts as the own network, so a
  server can use a model on another computer for testing. A computer that is asleep is reported
  after 10 seconds instead of 10 minutes, and nothing is counted.

**Found and fixed while testing:** the API process stopped when PostgreSQL closed a connection (a
restart, or a host closing idle ones), because nothing listened to that error. This was so before
this change. `apps/api/test/db-connection.test.ts` cuts idle and busy connections.

**Tests:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | clean |
| Engine (`test:expanded`, with PostgreSQL and MariaDB) | 365 passed, 2 failed, 8 skipped |
| API on PostgreSQL 16 | 211/211 |
| API on PGlite | 210 passed, 1 skipped (it needs PostgreSQL) |
| Runner; self-test; Action test | 17/17; pass; pass |
| Dashboard e2e | 101 passed, 1 skipped |
| Mutation checks (API ones on PostgreSQL) | 32 of 32 caught |

The 2 failures are the known ones: they need Firefox and WebKit, which aren't installed here.

**Not covered:**
- No real model was called: this environment can't download one. The tests use a local stand-in with
  the OpenAI chat API. **Test the connection** against the operator's Ollama is the first real proof.
- The way over a VPN to Ollama on another computer is documented, not tried here.
- How well Qwen 2.5 7B writes test cases isn't known. That is measured with the first agent.

## AI controls before the agents (simplification S8) — 22 December 2026

**Why:** the agents planned next will send parts of customers' projects to an AI provider and spend
money. A software house can allow that only if it can switch it off, cap it, use its own account and
see what left.

**Change:**
- **One door (`runAi`, `apps/api/src/lib/ai.ts`).** Refuses when AI is off, has no key or no budget;
  cleans the text; reserves the most the call can cost; logs; sends; writes the real cost.
- **Settings (`028_ai.sql`, `/orgs/:orgId/ai`).** Off by default. Budget, model and the
  organization's own key, checked with Anthropic before it is saved. Owners and admins only.
- **Cleaning (`packages/shared/src/ai-redact.ts`).** Stored secrets, secrets by name or format, and
  personal data with a recognizable form become numbered placeholders.
- **Log.** The exact texts for 30 days; the call and its cost stay. The database refuses changes to
  what was sent, and deletions, by the app.
- **Server key (optional).** One monthly budget for all organizations together.
- **Dashboard.** AI, AI key and AI log in Settings, with a connection test. Rules: docs/AI.md.

**Found and fixed while testing:** the log's rows could be changed, because new tables get default
grants; three buttons also submitted the settings form; a table's hidden heading made phones scroll
sideways; links in field hints were told apart by color only.

**Tests:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | clean |
| Engine (`test:expanded`, with PostgreSQL and MariaDB) | 366 passed, 2 failed, 8 skipped |
| API on PGlite, and on PostgreSQL 16 | 209/209 on each |
| Runner; self-test; Action test | 17/17; pass; pass |
| Dashboard e2e | 101 passed, 1 skipped |
| Mutation checks | 23 of 23 caught |

The 2 failures are the known ones: they need Firefox and WebKit, which aren't installed here. The
mutation that removes the lock between calls is caught only on PostgreSQL; PGlite has one connection.

**Not covered:**
- No call was made to the real Claude API: there is no key here. The tests use a local stand-in
  written from Anthropic's documentation. The first real proof is **Test the connection**.
- Cleaning can't recognize names, addresses or secrets in ordinary sentences.
- The budget uses list prices, not Anthropic's invoice.

## Test cases in one format (simplification S5) — 22 December 2026

**Why:** a team's own tests lived in several places and formats: YAML scenarios, flow files, DB
rules in the config, and acceptance text. Nobody approved them in one place, and an agent that
writes tests would have had no single output that a person can review before it runs.

**Change:**
- **Format (`packages/shared/src/test-case.ts`).** API steps, dashboard journeys, database rules and
  manual steps, as data and never as code. Paths only, no environment variables, and a journey must
  check something. Documented in the new docs/TEST-CASES.md.
- **Review (`027_test_cases.sql`, `/projects/:id/test-cases`).** Draft → advisory → blocking, or
  retired.
  - A change makes a new version and a draft. Approving a version that changed meanwhile is refused.
  - Blocking needs 3 passes in a row of the current version, and an owner or admin.
  - Every step is in the audit log. Tables have row-level security.
- **Check `test-cases`.** Runs the approved cases and tells four results apart: passed, failed, not
  run (with the reason) and a setup problem.
  - Cases that change data run only on disposable environments.
  - A journey marked read-only has its writes stopped in the browser.
  - A failed read-only case is tried once more; if it passes, it is flaky and doesn't count for the gate.
- **Runs.** Hosted jobs carry the approved cases. CI fetches them for the staging and nightly suites
  (`QA_PLATFORM_CASES=false` leaves them out).
- **Issues.** A case's issue closes only when that same case passes. Changing or retiring the case
  archives it.
- **Dashboard: new Test cases tab.** List, filters, add or edit with the problems named, approval,
  results, Download JSON.

**Also changed:**
- A check whose cases were all skipped now reports "skipped", not "passed". This holds for every
  check with cases: tests that didn't run prove nothing.
- Undoing a fresh start reopens only the issues that the fresh start archived.

**Tests:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | clean |
| Engine (`test:expanded`, with PostgreSQL and MariaDB) | 360 passed, 2 failed, 8 skipped |
| API on PGlite, and on PostgreSQL 16 | 198/198 on each |
| Runner (approved cases through the real hosted runner included) | 17/17 |
| Self-test and Action test | pass |
| Dashboard e2e | 100 passed, 1 skipped |
| Mutation checks | 20 of 20 caught |

The 2 failures are the same as before this change: the two tests that need Firefox and WebKit, which
aren't installed here.

**Not covered:**
- No approved case has run against Rewaldo yet. The tests use the repository's own test apps.
- Database cases run in CI only: hosted runs have no database address.
- YAML scenarios, flow files and config rules aren't imported into this format.

## App Map (simplification S4) — 22 December 2026

**Why:** what VeriQ knows about a project was spread over Settings, the environments, the route
list CI sends and the runs. No one place said what the app has (routes, pages, roles) and what
VeriQ doesn't know yet. Planning tests, by people or by the agents planned next, needs that one
picture as its input.

**Change:**
- **Format (`packages/shared/src/app-map.ts`, `AppMapSchema`, version 1).** It has the project,
  environments, roles, API, dashboards, checks and gaps. Test accounts appear by name and role
  only. The format is documented in the new docs/APP-MAP.md.
- **Pages.** The dashboard crawl now returns the pages it visited: paths and templates, no query
  strings, at most 1000.
  - The engine's runner passes them on (`PluginResult.pages`), the upload schema accepts them, and
    the platform stores them with the run (migration `026_app_map.sql`, `plugin_results.pages`).
  - The plugin SDK can return them too.
- **API (`GET …/projects/:id/app-map`, `?download=1`).** Built from:
  - the project and its environments and accounts;
  - the last route list from CI, with each route's access: public, any logged-in user, or some
    roles;
  - the latest status of each page seen;
  - the checks that ran.

  Only counted runs (after a fresh start) of the last 30 days count. The route list stays across a
  fresh start, because it describes the code, not a run.
- **Gaps, each with its fix:** no environment; no route list or an empty one; no test accounts; a
  role that routes need and no account has; no tenant pair (or one whose accounts don't exist);
  a dashboard with no pages seen; no counted run.
- **Dashboard: new App map tab.**
  - A summary line and the gaps.
  - The routes, searchable and filterable by who may call them.
  - Each dashboard's pages.
  - Roles and accounts, and the checks that ran.
  - Download JSON.
- The Guide, README and PLUGINS (SDK) say the same.

**Tests:**
- `apps/api/test/app-map.test.ts` (5), each map checked against `AppMapSchema`:
  - a new project;
  - environments and accounts with no logins or passwords anywhere;
  - after a run from CI: routes and access, tenancy, roles, pages with their latest status,
    checks, and the role and tenancy gaps;
  - a fresh start removes the pages and checks but keeps the routes;
  - the download, a strict query, a missing project and another org.
- selftest, new: the crawl of the fixture dashboard lists the pages it visited, without query
  strings.
- Dashboard e2e `app-map.spec.ts`, new:
  - the summary and the gaps;
  - finding and filtering routes;
  - a dashboard's pages, and roles;
  - axe on the whole tab;
  - the JSON download, with no login or password.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 347/358 passed, 8 skipped. The 2 known Firefox/WebKit failures. 1 timing test (uptime history) failed only while all suites ran at once; alone it passes (9/9) |
| API (PGlite) | 191/191 |
| API (PostgreSQL 16) | 191/191 |
| runner | 16/16 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 99 passed, 1 skipped |

**Mutations caught (12 of 12):**
- Engine: the crawl lists no pages; query strings kept; the runner drops pages.
- API: pages not stored; runs before the fresh start counted; the role gap missing; the tenant pair
  not checked against the accounts; route access wrong; logins in the map; a missing project not
  refused.
  - The last of these was missed at first, because org membership already refuses another org. A
    test for a project that doesn't exist now catches it.
- Dashboard: the route filter broken; the gaps not shown.

**Not established:**
- Pages are known only from the dashboard crawl. Which API calls each page makes, and the
  frontend's own routes from its code, are not in the map yet.
- The route list comes only from a run from CI (no route list for a frontend-only project).
- The map is not yet run on the deployed server with Rewaldo's data.

## Check setup (simplification S1) — 21 December 2026

**Why:** the pilot's failed runs were setup problems, not code:
- a login that waited for a sleeping Render API;
- Cloudflare's bot check;
- missing screenshot storage.

Each one showed only after a full run, as one long message. Teams need one place that says what is
missing and where to fix it, before the first run.

**Change:**
- **Check setup** on each environment's card (Environments tab).
  - Rows are grouped as a person fixes them:
    - the domain and the API;
    - then, for each dashboard, its login page, its test account and a real login;
    - then VeriQ's side: the runner and screenshot storage.
  - Each row is *Fix this*, *Look at this*, *OK*, *Note* or *Waiting*, with what VeriQ found.
  - Each fix links to where it is made: Edit environment, domain verification, test accounts,
    CI setup or Uptime.
  - A run that says "Couldn't test" links to it.
- **Server checks (API).**
  - Live requests go only to a verified domain: a GET of the API's health path and of each login
    page, without redirects, to public addresses.
  - The wait is up to 90 seconds, so a free Render service shows as slow (with how to keep it
    awake), not down.
  - A 404 login page and Cloudflare's bot check (`cf-mitigated: challenge`) are named.
  - No database transaction stays open while the requests wait.
  - One check per environment every 10 seconds.
  - Developers and above can check; everyone can read the result.
- **Login check.** The hosted runner runs a job of the new `setup-check` suite, which runs only
  the new `setup-login` check: one login per dashboard.
  - The result is kept on the job: no run, no usage, no notification, and not in the run queue.
  - The panel fills in while it waits and runs. A slow login (over 25 s) is flagged as a
    sleeping API.
  - Migration `025_setup_check.sql`.
- **Fixes found on the way:**
  - Hosted runs ignored the test account picked for a dashboard on the Environments tab: they used
    the profile's or the first account, while runs from CI used the picked one. Now the picked
    account comes first, then the profile's, then the first.
  - A run's health check gave up on an API that was starting up (3 tries of 15 s). It now keeps
    asking for up to 2 minutes while the API times out or answers 502/503/504. A refused
    connection or a wrong address still fails at once.

**Tests:**
- `apps/api/test/setup-check.test.ts` (7):
  - no addresses;
  - before verification: no request reaches the site and no login check is queued;
  - the 10-second pause and the roles;
  - after verification: slow API, 404 page, Cloudflare page, accounts, and the queued job, which
    is not in the run queue;
  - the runner's result per dashboard, the grouping, no run stored and no password anywhere;
  - a site inside GitHub and an API that is down;
  - the fixes worked out from the login reasons.
- `apps/runner/test/runner.test.ts`, new:
  - the account picked per dashboard, and setup-check runs only `setup-login`;
  - **end to end**: Check setup against the fixture shop, the real runner logs in through the
    fixture dashboard in Chromium, and the row turns OK with no run stored.
- `test/web-login.test.ts`, new: `setup-login` (one case per dashboard, a setup problem with the
  reason); `pingUntilAwake` (waits, gives up at the limit, fails a refused connection at once).
- `test/target-health.test.ts`, new: the CLI against an API that answers 503 twice waits, then runs.
- Dashboard e2e `setup-check.spec.ts`, new:
  - the rows, the summary and axe;
  - Edit environment from a fix;
  - the login rows filling in from a runner played by the test;
  - "Go to test accounts", and nothing on the Runs tab;
  - a "Couldn't test" run's link to the panel.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 345/357 passed, 8 skipped. The 2 known Firefox/WebKit failures. 2 timing tests failed only while all suites ran at once; alone they pass (17/17). The new target-health test came after this run: 3/3 |
| API (PGlite) | 186/186 |
| API (PostgreSQL 16) | 186/186 |
| runner | 16/16 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 98 passed, 1 skipped |

**Mutations caught (14 of 14):**
- Engine and runner: a sleeping API never recognised; the run's health check without waiting; the
  login reason dropped; the picked account ignored; setup-check running the full suite.
- API: requests to an unverified site; a login check queued before verification; no pause between
  checks; viewers allowed to check; the login check listed as a run; Cloudflare not recognised; the
  login result stored as a run.
- Dashboard: the fix links missing; the run page without the link.

**Not established:**
- Not yet run on the deployed server against Rewaldo's staging.
- Setup checks still use the hosted runner's queue: a long run on the same environment delays the
  login check until it ends.
- The login check needs the hosted runner. A server without one shows the reason.
- A setup check that the runner leaves unfinished (the runner stopped) is ended by the usual job
  maintenance and is then counted like other errored hosted jobs.

## Start fresh again, whenever needed — 21 December 2026

**Why (from the pilot):** after one fresh start, Settings offered only *Count every run again*,
with "To start again from today, count every run first". A team whose runs failed for a setup
reason could not hide those runs and start counting again in one step.

**Change:**
- The Fresh start panel always has the reason field. Once a fresh start exists:
  - it shows when counting started and why;
  - *Start fresh again* moves the point to now;
  - *Count every run again* sits next to it.
- Starting fresh again hides the runs since the last fresh start as well, and archives the issues
  open then. Nothing is deleted.
- Undo still reopens every archived issue, from both fresh starts.
- The API already accepted a repeated fresh start. Only the dashboard blocked it.
- The Guide and CORE-COMPLETION say the same.

**Tests:**
- `apps/api/test/fresh-start.test.ts`, new:
  - a second fresh start moves the point to now, with the new reason;
  - the runs since the first one become earlier runs (4);
  - 2 open issues are archived;
  - readiness evidence from before no longer counts;
  - undo reopens all 3 archived issues.
- Dashboard e2e `fresh-start.spec.ts`:
  - *Start fresh again* with a new reason ("3 earlier runs hidden, 1 open issue archived");
  - the field empties;
  - the Runs banner says 3 earlier runs and no runs since;
  - undo reopens 2 issues and leaves only *Start fresh*.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| API (PGlite) | 179/179 |
| API (PostgreSQL 16) | 179/179 |
| Dashboard e2e | 97 passed, 1 skipped |
| docs-drift | pass |

Engine, runner and action code did not change.

**Mutations caught (2 of 2):**
- The form hidden again once a fresh start exists (e2e).
- A repeated fresh start that keeps the first point (API).

## A login that waits for an API starting up, and "not stored" evidence — 21 December 2026

**Why (from the pilot):** a "Run now" of Rewaldo-Frontend ended as "Couldn't test":
- **The login.** The message said "Could not log in to the admin dashboard: still on the login
  page after submitting; no request from the page failed". The page said "Signing in…", so the
  login request was still waiting. The staging API runs on Render's free tier, which stops a
  service after 15 minutes without requests and takes about 50 seconds to start it again. VeriQ
  waited 20 seconds for the page to move on, then gave up. Both browser checks failed at about
  33 seconds.
- **The evidence banner.** The run also said "Evidence upload failed". This server has no
  evidence storage (`ARTIFACT_BUCKET` is empty by default), so every upload is refused (503
  `storage_disabled`) and the runner reported a failure. That is a setting, not a failure.

**Change:**
- **Login (`src/web/crawler.ts`, used by every browser check).** The first wait is still 20
  seconds. If a request sent after submitting is still waiting for an answer then, VeriQ keeps
  waiting for it, up to 2 minutes after submitting. Once it answers, VeriQ gives the page 15
  seconds more to move on.
  - A login that succeeds this way is logged as "the login took N s (the API was slow to answer,
    probably starting up)".
  - If there is still no answer, the reason names the request and says the API may be asleep or
    starting up, with what to do: run again, or keep it awake.
  - A wrong password is answered at once, so it is reported after 20 seconds as before.
- **Evidence (API, migration `024_evidence_not_stored.sql`).** On a server without evidence
  storage, a hosted run's evidence is `not_stored`:
  - it is never "pending" there;
  - a runner's "failed" report is recorded as `not_stored`.

  The run page shows a short note ("Screenshots from this run aren't kept…") in place of the
  warning, and the runner's log says the same. The issue's screenshot note no longer assumes a
  CI artifact.
- The Guide's "Couldn't test" list and docs/PLUGINS.md say the same.

**Tests:**
- `test/web-login.test.ts`, new:
  - an API that answers after the first wait: the login succeeds and logs the slow start;
  - one that never answers: the reason names the request and the likely cause, gives up at the
    limit, and never includes the password.
- `apps/api/test/hosted-evidence.test.ts`, new: without storage, a hosted run's evidence is
  "not stored" at once, an upload is refused with `storage_disabled`, and a runner's "failed"
  report is recorded as "not stored".
- Dashboard e2e `hosted.spec.ts`: the hosted run's page shows the note, and no "Evidence upload
  failed" or "Evidence is pending".

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 345/355 passed, 8 skipped. The 2 failures are the known Firefox/WebKit ones |
| API (PGlite) | 178/178 |
| API (PostgreSQL 16) | 178/178 |
| runner | 14/14 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 97 passed, 1 skipped |

**Mutations caught (6 of 6):**
- Login: no wait for a pending login request; no limit on the wait; the "asleep" reason dropped.
- Evidence: "pending" without storage; the runner's "failed" kept without storage; the note not
  shown.

**Not established:**
- Not yet run against Rewaldo's own Render API. Run again on the deployed server to confirm.
- A Render service that takes more than 2 minutes to start still fails, with the new reason.
- Hosted runs keep no screenshots until `ARTIFACT_BUCKET` (S3, R2 or another S3-compatible
  bucket) is set on the server.

## Frontend issues with full detail — 21 December 2026

**Why (from the pilot):** the question was whether problems VeriQ finds in a frontend show on the
Issues tab. They do: every finding from a browser check becomes an issue, except setup problems
("Couldn't test") and flaky findings, which stay on the run. But a page issue said little more than
its title and the page's path:
- the fix was the generic "Correct the reported behavior and rerun the same check" for most
  browser checks;
- nothing said which app, which test account or how to see the problem again;
- the console errors and failed requests VeriQ saw on the page were not kept;
- the screenshot was a file name, and a rule's reference link was not shown.

**Change:**
- **Engine.** Browser findings carry `app`, `account` (the test account's name and role, never its
  login or password), `steps`, `console`, `requests` and, for cross-browser, `browser`
  (docs/PLUGINS.md, "What a browser finding carries"). A shared helper (`src/web/evidence.ts`)
  writes the first steps: log in as the account, or a private window for public pages; then open
  the page. Used by web-crawl, web-visual, lighthouse, flows, web-error-states, web-debounce and
  the browser checks (client security, forms, cross-browser, links and SEO, privacy and consent).
- **A fix for each kind of problem.**
  - web-crawl: page not loading, sent back to login, 404 (the SPA fallback), uncaught error, blank
    page, an API call that fails (CORS, 401/403, 5xx, 404), missing files, console errors, a slow
    page.
  - lighthouse, web-visual and flows: their own fixes.
  - The browser checks: 24 titles, such as a token in localStorage, mixed content, a script
    without SRI, a redirect or XSS from the query string, form validation, a tracker before
    consent. The generic text is only a fallback.
- **API.** The issue's history names each run's environment. When the run uploaded the latest
  screenshot (an artifact bucket is configured), the issue carries a five-minute signed link
  (`screenshot`), never the storage key.
- **Dashboard (the issue and each finding on a run).** The detail shows:
  - **Where**: the app, the page as a link (http and https only), the account and the browser;
  - **Steps to reproduce**;
  - **How to fix**;
  - **Browser errors** and **Failed requests**;
  - **Screenshot**: a link, or where to find it in the CI report artifact;
  - **Reference** links, only for http and https;
  - the environment in "Seen in runs".
  The Guide says the same.

**Tests:**
- selftest (the fixture dashboard):
  - an uncaught error lists the page, the account, the steps, the browser's errors, the
    screenshot and its own fix, and no password;
  - a failing API call on a page lists the failed request and the server-side fix.
- `test/expanded-browser.test.ts`:
  - client security, links and SEO, and consent: the page, steps and a specific fix;
  - new: a cross-browser finding names the browser and window size.
- `apps/api/test/artifacts.test.ts`, new: an issue names the environment; it has no screenshot
  link before the upload and a signed one after; another org gets 404.
- Dashboard e2e `issue-detail.spec.ts`, new: the issue shows every section, the page link opens in
  a new tab, a `javascript:` reference is never a link, and axe finds no violations.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 343/353 passed, 8 skipped. The 2 failures are the known Firefox/WebKit ones (not installed here) |
| API (PGlite) | 177/177 |
| API (PostgreSQL 16) | 177/177 |
| runner | 14/14 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 97 passed, 1 skipped |

**Mutations caught (9 of 9):**
- Engine: the account left out; web-crawl's specific fix replaced by the generic one; failed
  requests dropped; the browser checks' fixes ignored; cross-browser evidence dropped.
- API: the screenshot link never given; the environment not joined.
- Dashboard: the steps not shown; a reference link rendered without the http(s) check.

**Not established:**
- The screenshot link needs an artifact bucket on the server (`ARTIFACT_BUCKET`) and
  `--upload` in CI. Without them, the issue names the file in the CI report artifact.
- The cross-browser evidence for Firefox and WebKit is tested only through Chromium here.
- Issues found before this version keep their old, shorter detail until a new run finds them
  again. The detail shown is always the latest run's.

## Readiness by stack, aligned form fields, and a fresh start — 17 December 2026

**Why (from the pilot):**
- The Readiness tab of **Rewaldo-Frontend**, a web frontend, listed all 103 items, database
  indexes included, with hints such as "Turn on Database structure". Items that can never apply
  lowered its percentage and buried what matters.
- On the Uptime and CI setup tabs, inputs side by side started at different heights.
- Runs from before the latest VeriQ changes were mixed with new ones in the run list, the status
  bar, trends, readiness and issues. Nobody could tell what described the project now.

**Change:**
- **Readiness lists only what applies.** Each item has a kind of project: backend (62 of the
  checklist), frontend (11), any (30), plus the extras (the mobile app is its own kind). The
  project's stack decides what is listed and counted:
  - a web frontend gets 41 items;
  - an API stack gets 92, and all 103 when one of its environments lists dashboards;
  - Django and Laravel get both;
  - "Other" gets everything.

  An item of another kind still shows while a run tested it, or after the team confirmed it.
  Hints name only the checks that fit: a frontend's "Friendly error pages" says *Error states or
  Passive security scan*, not *API error answers*. The tab says which stack it used, how many
  items are left out, and links to Settings. A project with both kinds gets a *Backend only /
  Frontend only* filter and a tag on each item. The client report counts the same items.
  docs/READINESS.md has a "For" column.
- **Form fields line up.** A field in a form grid was stretched to the row's height, and its own
  grid spread the label and the input apart. One CSS rule (`.field { align-content: start }`) fixes
  every form grid: Uptime, CI setup (on a server and in GitHub), Schedules, Environments, Settings,
  Acceptance. Legends of field groups now look like labels.
- **Fresh start (Settings, owners and admins, with a reason).**
  - The run list, the status bar, trends, readiness evidence and reports count only the runs after
    it.
  - Earlier runs are kept: *Show earlier runs* on the Runs tab lists them, marked "Before the fresh
    start".
  - Open issues become **Archived**. A later run that finds one opens it again and counts it as new,
    not as a regression. A full run never marks an archived issue fixed.
  - Accepted and ignored issues, and every review, stay as they are.
  - *Count every run again* undoes it and reopens the archived issues.
  - Migration `023_fresh_start.sql`; permission `projects.freshStart`; audit events
    `project.fresh_start` and `project.fresh_start_removed`.

**Tests:**
- `apps/api/test/readiness.test.ts` (12):
  - the side lists name real items, and every frontend or backend item has a fitting check;
  - an API project lists 92 items, and a frontend item only while a run tested it;
  - a web frontend gets 41 items with browser-only hints, an API with dashboards gets 103, and
    "other" gets everything;
  - the counts and the report follow.
- `apps/api/test/fresh-start.test.ts` (5):
  - roles and the reason;
  - hidden but kept runs, archived issues, kept decisions;
  - readiness, trends and reports count from it;
  - an archived issue found again is new, and one not found stays archived;
  - undo.
- Dashboard e2e:
  - `layout.spec.ts`: every form grid on nine screens, at two widths. It failed before the fix:
    "Path to check@437, How often@469, Slow above@443".
  - `readiness-stack.spec.ts`: a web frontend.
  - `fresh-start.spec.ts`: Settings, the Runs banner, earlier runs, archived issues, undo.
  - `readiness.spec.ts`: updated to an API project's 93 items.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 342/352 passed, 8 skipped. The 2 failures are the known Firefox/WebKit ones |
| API (PGlite) | 176/176 |
| API (PostgreSQL 16) | 176/176 |
| runner | 14/14 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 96 passed, 1 skipped |

**Mutations caught (16 of 16):**
- Readiness: no stack filter; no exception for tested items; unfiltered hints; dashboards ignored
  for an API.
- Fresh start, evidence and issues: evidence from before it counted; open issues not archived;
  ignored issues archived too; an archived issue found again not counted as new; one found again
  left archived.
- Fresh start, run counting: the run list, trends, the status bar and reports not filtered.
- Fresh start, access: developers allowed; undo leaving issues archived.
- Layout: the CSS rule removed (the layout test fails on the Uptime tab).

**Not established:**
- The side of each item is VeriQ's judgement from what the item is about. A project that is
  unusual for its stack (a Laravel API with no pages) can change its stack or mark items not
  applicable.
- Rewaldo-Frontend's own stack hasn't been checked here: it must be "Frontend / web app" in
  Settings for the frontend list.

## Improvement Phase 1: reviewing findings, check accuracy and advisory beta checks — 17 December 2026

**Why:** the first step of the market-readiness plan is trust. Before more features, VeriQ must
know how accurate each check is, and a false positive must stop failing runs once a person has
said so. Until now an issue ignored on the dashboard still failed the next CI run: the gate only
read the repository's known-issues file.

**Change:**
- **Review on every issue.** *Real problem*, *False positive* or *Not applicable* (the last two
  with why), who and when. A false positive or "not applicable" is also ignored with that reason;
  a real problem that was ignored opens again. A *Not reviewed* filter and count on *Issues*.
  Migration `022_review.sql` (verdict columns with checks: a date with every verdict, a reason
  with every false positive or "not applicable"). Audit event `issue.reviewed`.
- **The team's decisions reach the gate.** `GET /runner/decisions` (the project's API key) lists
  the issues accepted for now (not past their date) or ignored, and the checks the project made
  blocking or advisory. The CLI reads it before its gate and treats those issues like entries of
  the known-issues file (the file wins for the same fingerprint; `--baseline` doesn't copy them).
  Hosted jobs receive the same decisions in their claim and write them into the job's
  known-issues file and gate lists. A platform without the endpoint, or an error, leaves the
  local file only, with a warning. `QA_PLATFORM_DECISIONS=false` turns it off.
- **Beta checks are advisory.** Ten checks that read code patterns or infer from names, and that
  haven't been measured on customer projects (`outbound-calls`, `cron-monitoring`,
  `error-tracking`, `structured-logs`, `least-privilege`, `infra-code`, `release-hygiene`,
  `privacy-rights`, `row-locking`, `db-schema`), report their findings as **advisory**: shown,
  opening issues and counted in reports, but not failing the gate. The findings carry
  `advisory: true` to the platform; reports show an "advisory" mark and count; GitHub annotations
  for them are warnings; the commit status says "(N advisory)". Known findings and setup problems
  are never advisory. Nothing was removed from any suite: every check still runs.
- **Per-project gate.** `gate.blocking` / `gate.advisory` in qa.config.ts (validated: lists of
  names, none in both) win, then the dashboard's choice (`check_settings`, owners and admins,
  permission `checks.manage`, audit `check.gate_set`), then the tier.
- **Checks tab.** For each check the project ran in 90 days, has issues from or has a setting
  for: tier, gate, open issues to review, real / false positive / not applicable counts, noise
  (the share of reviews that weren't real problems), and a suggestion: blocking after 10 reviews
  with at most 5% noise, advisory after 5 reviews with more than 20%. The rules are in
  `ACCURACY_RULES` (packages/shared/src/review.ts).
- **Docs:** README ("Reviewing findings"), PLUGINS.md, the in-app guide (a new section; names
  checked by the docs-drift test).

**Fix found on the way (existing behaviour):** flaky findings at the gate's severity were
annotated as errors in GitHub although the gate leaves them out. Flaky and advisory findings are
warnings now; setup problems stay errors, because they stop the job.

**Tests:**
- `test/review.test.ts` (7, engine): beta checks exist and are in the catalog; the gate order;
  advisory flags (recomputed each time, never on known or setup findings); decisions to known
  issues; the file wins; the baseline skips them; reports, annotations, status and upload;
  config validation; noise and suggestions.
- `apps/api/test/review.test.ts` (7): verdict rules and refusals, who judged, filters and count,
  reopening, roles (viewer refused, developer allowed), decisions (accepted, ignored, not open,
  fixed or expired; key-only; per project), check settings (roles, validation, reset), accuracy
  and suggestions, other organizations get 404. `hosted.test.ts` checks the claim carries
  decisions.
- `apps/runner/test/runner.test.ts`: decisions become the job's known-issues file and gate lists;
  a malformed payload stops the job.
- `test/action-sim.ts`: a platform without the endpoint gives a warning; after the team marks the
  run's blocking findings as false positives on the platform, the same PR run passes (exit 0) and
  the findings carry "False positive (marked in VeriQ)".
- `apps/dashboard/e2e/review.spec.ts` (2): reviewing in the issue panel (with axe), the filter,
  the decision a CI key then reads, and the Checks tab (beta row, choosing and resetting a gate).

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16) | 338/352 passed, 12 skipped. The 2 failures are the known Firefox/WebKit ones (browsers can't be downloaded here) |
| phase3 + phase4 + db-checks + review on MariaDB 10.11 and PostgreSQL 16 | 48 passed, 3 skipped (SQL Server, Oracle, MongoDB run in CI) |
| API (PGlite) | 169/169 |
| API (PostgreSQL 16) | 169/169 |
| runner | 14/14 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 93 passed, 1 skipped |

**Mutations caught (14 of 14):** the gate counting advisory findings; the dashboard overriding
qa.config.ts; no beta tier; dashboard decisions overriding the local file; the baseline copying
decisions; an ignored decision getting an end date; advisory findings annotated as errors; a
false positive left open; expired acceptances sent to runs; a real problem not reopened; any
member setting a gate; the review filter inverted; the runner dropping the dashboard's gates; the
CLI not applying decisions.

**Not established (open gaps):**
- No check has been measured yet: the accuracy numbers start at zero. Steps 1, 2 and 5 of the
  phase need Rewaldo: run every suite on it, review every issue on the dashboard, then fix or
  keep advisory the noisy checks. Until then the beta list is a judgement from how each check
  works, not from data.
- The thresholds (10 reviews / 5%, 5 reviews / 20%) are a starting point, not tuned.
- A noise rate is per project; there is no view across all customers yet.
- Decisions travel with each run (up to 50,000 issues). A CI run on a server without the new
  endpoint keeps the old behaviour (local file only).

## Readiness Phase 4: outside calls, scheduled jobs, error tracking, logs, least privilege, branch protection, reviews, versions, changelog, infrastructure, DNS, privacy rights — 16 December 2026

**Why:** the last 14 readiness items with no check or only a partial one: 20, 21, 26, 34, 35, 62,
63, 64, 71, 72, 73, 74, 84 and 85. After this, every item VeriQ tests names its checks, and no
item is "in development".

**Change (ten new checks, 80 plugins):**
- **`outbound-calls` (20, 21).** Node.js, Python and PHP calls to other services without a time
  limit, one finding per file and client: axios, got, http.request, fetch (5 minutes, low),
  requests and Sessions, urlopen, httpx `timeout=None`, aiohttp (low), Guzzle, curl. Retry
  policies whose waits don't grow (axios-retry without exponentialDelay, tenacity without a wait,
  Laravel `retry(3, 100)`, cockatiel ConstantBackoff, loops sleeping a constant), and no retries
  at all (low).
- **`cron-monitoring` (26).** Jobs from node-cron (also through Sentry's wrapper), CronJob,
  node-schedule, NestJS, Agenda, Bull, Celery beat, APScheduler, schedule, django-crontab, Laravel,
  crontab files, Kubernetes CronJobs, Vercel and Render crons. A job counts as watched only if its
  own code checks in (Sentry Crons, Healthchecks.io, Cronitor, Better Stack, Dead Man's Snitch,
  Laravel pings…), or a global instrumentation covers its kind.
- **`error-tracking` (34, completes it).** A tracker installed and started; with Sentry, errors
  that Express, NestJS or Laravel answer themselves must still reach it; a release; no sampling
  of errors. The item no longer carries "does not yet confirm the tracker is installed".
- **`structured-logs` (35).** The logger and its format, console/print calls that bypass it,
  hand-written JSON lines (recognised as structured), and a request id, in the code or in one
  live response.
- **`least-privilege` (62, completes it).** Wildcard IAM, managed admin policies, GCP basic roles,
  Azure Owner/Contributor, cluster-admin, `verbs: ["*"]` roles, `write-all` and unlimited workflow
  tokens, `pull_request_target` checking out PR code, root containers. Also the database user
  (PostgreSQL, MySQL, SQL Server, Oracle, MongoDB), except on the throwaway database of a GitHub
  run. MongoDB's read-only `connectionStatus` was added to the allowed commands.
- **`repo-protection` (63, 64).** Rulesets and classic protection of the default branch, and its
  recent history (commits without a pull request, merges without an approval from someone else;
  bots apart; one author makes the review findings "low"). Read with the token VeriQ's action
  already passes (`QA_GITHUB_TOKEN`). No new GitHub App permission is needed. Classic
  protection's details need `administration: read`; without it they are judged from GitHub's
  defaults and the history.
- **`release-hygiene` (71, 72).** Manifest versions, tags (from GitHub when the checkout is
  shallow), Releases and their notes, API versions in paths or headers, changelog files and
  release tools, and the latest release missing from the changelog.
- **`infra-code` (73, completes it).** Deploy steps compared with infrastructure files; Terraform
  state committed, no backend, unpinned providers, missing lock file, literal secrets;
  `:latest`/untagged images (Compose images built in the same file are local, not pulled).
- **`dns-health` (74, completes it, no configuration).** Hosts of the target and dashboards:
  resolving, dangling CNAMEs (CWE-350), TTL over a day; registered domains (country second-level
  domains such as .com.pk handled): name servers, CAA, SPF/DMARC with or without mail, and
  registration expiry from RDAP.
- **`privacy-rights` (84, 85, estimates).** Deletion and export routes or handlers by name, and
  deletions that only hide the account. Every finding says "estimate" with low confidence.
- **The "in development" state is gone.** No item uses it any more. These were removed: the
  `planned` field and helper, the API's "coming" status and its refusal message, the dashboard's
  "In development" filter, row note and summary count, and the guide's sentence. Share-link
  reports frozen earlier can still contain "coming"; the report view still shows them, with an
  optional count.
- **MySQL 8 first login (product fix).** Recent `mysql2` refuses `caching_sha2_password`'s first
  login without TLS, because it would have to fetch the server's RSA key in the clear. VeriQ now
  allows that only for a server on this machine (loopback), where no one can swap the key.
  Remote MySQL still needs TLS. Found when a read-only user created by the tests could not log in
  to MySQL 8.0.46.
- **Wiring:**
  - PR suite adds outbound-calls, cron-monitoring, error-tracking, structured-logs,
    least-privilege, infra-code and privacy-rights.
  - Nightly also adds repo-protection, release-hygiene and dns-health.
  - CHECKS names, README (80 plugins), PLUGINS.md, READINESS.md, the in-app guide, and the
    `databases` CI job (now also runs phase4-checks) were updated.

**Bugs found while building (all in the new code, fixed before delivery):**
- Fixed line windows let one job borrow the next job's check-in, and one retry loop borrow the
  next loop's backoff. Jobs and loops are now read as exact blocks (balanced parentheses or
  braces, or indented Python blocks).
- Laravel's `Http::retry` wasn't matched (`::` vs `->`), and a sleep given as an expression wasn't
  read.
- Django route paths have no leading slash, so `'api/v1/…'` looked unversioned.
- Terraform `required_providers` wasn't read with balanced braces, so an unpinned provider was
  missed.
- **On VeriQ's own repository (false positives):**
  - `ConstantBackoff` matched inside a regular expression's text: now only `new ConstantBackoff(`
    counts.
  - Compose images built in the same file were reported as untagged pulls.
  - The API's hand-written JSON log lines were taken for "no logger".

**Live evidence:** `repo-protection`'s reader ran read-only (through the gh CLI) against
`Irfan-Haider05-spec/QA-Automation`. Result: `main` has no ruleset and no classic protection, and
the last 15 commits were all pushed directly by one author. So the check will report
"main is not protected", "15 of the last 15 commits … without a pull request", and a low "no
approvals required".

**Tests:** `test/phase4-checks.test.ts` (19):
- fixtures in three languages;
- a fake GitHub API (rulesets, classic protection readable and not, history, tags, releases);
- a small DNS server written for the test (A, AAAA, CNAME, NS, MX, TXT, CAA, NXDOMAIN) and an
  RDAP server;
- the database user on PGlite, PostgreSQL 16, MariaDB 10.11 and MySQL 8.0.46 (an administrator
  is found, a read-only user passes);
- regression cases for the three false positives above.

The API and dashboard tests now require every automatic item to name its checks, and expect no
"coming" item and no "In development" filter.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner, dashboard) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 335/345 passed, 8 skipped. The 2 failures are the known Firefox/WebKit ones |
| phase3 + phase4 + db-checks on MySQL 8.0.46 and PostgreSQL 16 | 41 passed, 3 skipped (SQL Server, Oracle, MongoDB run in CI) |
| API (PGlite) | 162/162 |
| API (PostgreSQL 16) | 162/162 |
| runner | 13/13 |
| selftest | pass |
| test:action | pass |
| Dashboard e2e | 91 passed, 1 skipped |

**Mutations caught (16 of 16):**
- Outside calls: axios default ignored; requests' `timeout=` not read; retry loops always
  "growing".
- Jobs and errors: check-ins read from the whole file; the Express handler not required.
- Logs and privilege: plain-text winston accepted; Deny statements flagged; the database
  administrator not judged.
- Repository: bot pushes counted; self-approval accepted; classic protection read as a ruleset.
- Releases and infrastructure: the manifest/tag mismatch ignored; committed tfstate ignored.
- DNS: dangling CNAMEs not followed; registration expiry ignored.
- Privacy: soft deletion accepted.

Not testable here: the MySQL loopback-only rule. A remote MySQL can't be reached from this
sandbox.

**Not established (open gaps):**
- `repo-protection` hasn't run inside a GitHub Actions job yet. Its reader ran against the real
  repository, and its findings run against a fake GitHub API. The first nightly run is its first
  run with the workflow's token.
- `dns-health` was tested against the DNS server written for the test, not public DNS: this
  sandbox has no DNS. rdap.org wasn't reached from here either.
- The code checks are pattern rules (medium confidence): a client, scheduler or logger VeriQ
  doesn't know isn't seen, and a check-in or lock made in another function isn't followed.
  Ruby, Java, Go and .NET code aren't read.
- `privacy-rights` is an estimate from names; nothing is called or deleted.
- Cloud accounts, staff access and scheduler dashboards outside the repository aren't read.
- Not yet run against Rewaldo.

## Phase 3 follow-up: first run on real database servers in CI — 16 December 2026

**What happened:** the new `databases` job ran the Phase 3 tests on real servers for the first
time (run 49748635846). SQL Server 2022, Oracle Free 23 and MongoDB 7 passed on that first run.
MySQL 8 failed three tests. None of the three had shown up on MariaDB 10.11, which is what this
sandbox ran. MySQL 8.0.46 was then started here beside MariaDB, and all three failures reproduced.

**Causes and fixes:**
- **`query-load` counted 0 statements on MySQL 8 (product bug).** MySQL 8 leaves the `Com_*`
  counters out of `performance_schema.global_status`; only `SHOW GLOBAL STATUS` has them. MariaDB
  lists them, which is why it passed here. The counter now falls back to `Questions` (every
  statement clients send). With `Questions`, each new connection adds one count of its own
  (measured here: 5 bare connections added 5). It is subtracted the same way as PostgreSQL's
  start-up transaction, so a route still shows about one query per record. Cases say
  "statements (Questions)".
- **`db-schema` on MySQL 8: the test's schema was wrong, VeriQ was right.** MySQL ignores
  `REFERENCES` written on the column itself, so `orders.user_id` really had no foreign key and
  VeriQ reported it. The seed now declares a table-level `FOREIGN KEY` on every engine.
- **`db-checks` (an older test): MySQL 8's binary log refused the test's writing function.**
  The test now sets `log_bin_trust_function_creators` before creating it. The function stays
  declared `MODIFIES SQL DATA`, and the check still has to refuse it.

**Results:**
- MySQL 8.0.46: 3/3.
- MariaDB 10.11 and PostgreSQL 16: phase3-checks + db-checks 22 passed, 3 skipped (no SQL
  Server, Oracle or MongoDB server here).
- Typecheck: 0 errors.

**Noted, not changed:** recent `mysql2` refuses MySQL 8's `caching_sha2_password` on a user's
*first* login over a connection without TLS. It works once the server has cached the password:
in GitHub the app logs in first. Against a remote MySQL 8, use TLS.

## Readiness Phase 3: password storage, indexes, unique values, references, row locking, N+1, pooling, migrations — 16 December 2026

**Why:** nine checklist items about the database had no check or only a partial one: 1, 2, 3, 4,
5, 10, 11, 12 and 54, for Node.js, Python and PHP code and every database VeriQ's GitHub setup
can start.

**Change (five new checks, 70 plugins):**
- **Database layer.** `src/core/db.ts` now opens SQL Server (`mssql`), Oracle (`oracledb` thin
  mode) and SQLite (Node's `node:sqlite`, opened read-only) besides MongoDB, PostgreSQL/PGlite
  and MySQL/MariaDB, with the same SELECT-only rule; SQL Server has no read-only transaction,
  so it relies on the statement check, a rolled-back transaction and a `db_datareader` login.
  MongoDB gets a short list of read-only commands (listCollections, listIndexes, serverStatus…).
  `db-checks` accepts the three new types.
- **`src/core/db-catalog.ts`** reads the structure the same way for all six engines (tables with
  row estimates, columns, indexes with partial and expression flags, foreign keys with whether
  they are validated, CHECK rules; MongoDB fields from a `$sample` with their BSON types and
  validator minimums), the server's cumulative counters (statements and connections), and a
  sorted fingerprint of the structure. Views are left out.
- **`src/core/db-target.ts`** decides which database a check reads: its own setting, then
  db-checks', then `QA_DB_URL`, then `DATABASE_URL`/`MONGODB_URI`/… only when that URL is on
  this machine (the fresh database in GitHub). A remote URL in a framework variable is never
  read unless named for VeriQ.
- **`src/core/code-scan.ts`** walks Node.js, Python and PHP sources with comments blanked (line
  numbers kept), skipping dependencies, builds, vendored code and tests.
- **`password-storage` (54).** Code rules for fast digests on passwords, bcrypt cost < 10, PBKDF2
  below OWASP's counts, scrypt N < 2^15, Argon2 < 19 MiB, and weak framework settings (Django,
  passlib, Laravel, werkzeug, Flask-Bcrypt). In the database, up to 500 values per password
  column are classified (bcrypt cost, Argon2 m/t, scrypt N, PBKDF2 iterations, crypt formats,
  phpass, hex/base64 digests, plain text); only counts are reported.
- **`db-schema` (1, 11, 12).** References by name without a foreign key, unvalidated keys,
  MyISAM, orphans (on references without a key, and on SQLite and MySQL where keys can be off;
  MongoDB with `$lookup` on a sample); identity columns without a unique index, duplicates, and
  on case-sensitive engines duplicates in different letter case; references without an index,
  full scans from the server's statistics, repeated and unused indexes, tables without a
  primary key. Each case and finding names its own item.
- **`row-locking` (10).** Read-change-write of balance/points/stock fields in the code without a
  lock, an atomic update or a guard on the field, judged within the enclosing function; in the
  database, a CHECK or validator keeping them at zero or above, and rows already below zero.
- **`query-load` (2, 3).** Counts on the database server around each request: N+1 from two
  page sizes, too many statements, a new connection per request, connections near the limit.
  The idle share (VeriQ's own reads, background activity) is measured and subtracted.
- **`migrations` (4, 5).** The tool and every migration's rollback (12 tools), schemas changed at
  start-up, ORMs without migrations, dropped data; on a throwaway database, drift and a round
  trip of the latest migration with a structure comparison, then the seed again. It runs after
  every other check.
- **Wiring:** generated backend config adds `password-storage`, `db-schema`, `row-locking` and
  `migrations` to PR and all five to nightly; `action.yml` passes `QA_FRESH_DB`, `QA_APP_DIR`,
  `QA_APP_MIGRATE` and `QA_APP_SEED` to the run when the app was started in GitHub. Hosted runs
  are unchanged (VeriQ's server has no access to a team's database). Planned readiness items
  went 14 → 10. CHECKS names, README, PLUGINS.md, READINESS.md and the in-app guide updated. The
  self-test workflow has a new `databases` job with PostgreSQL 16, MySQL 8, MongoDB 7, SQL
  Server 2022 and Oracle Free 23 services.

**Bugs found while building:**
- PostgreSQL publishes a session's transaction counts up to 10 seconds late when it published
  less than a second before (pgstat's idle interval): the first version credited a route's 20
  queries to the next route. Without `pg_stat_statements`, measurements now wait 11 seconds,
  every request is made inside a measurement, at most 5 routes are measured, and the share
  each new session adds while starting up is subtracted. A mutation test (1.5 s wait) fails.
- WHATWG URL parsing rejects MongoDB's several-host form, which made a local replica set look
  remote; hosts are now read from the authority directly.
- `information_schema.columns` includes views; columns, indexes and keys of anything that isn't
  a table are now dropped.

**Tests:**
- `test/phase3-checks.test.ts` (19):
  - code fixtures in Node.js, Python and PHP for weak and strong hashing (a gravatar MD5, a
    commented-out line and a test file must not be flagged) and for locked, atomic and unsafe
    balance updates;
  - one planted schema (missing key with an orphan, duplicates, case variants, unindexed
    references, a repeated index, a table without a key, MD5 and plain-text passwords, a
    negative balance, a guarded stock column) checked on PGlite, SQLite, PostgreSQL 16 and
    MariaDB 10.11 here, and on SQL Server, Oracle and MongoDB in the `databases` job;
  - a list API over PostgreSQL and MariaDB, N+1 and joined, pooled and opening a connection per
    request;
  - nine migration projects (Knex, Sequelize, TypeORM, Prisma, Django, Alembic, Laravel, an ORM
    without migrations, Mongoose) and a SQLite round trip with good, empty, leftover and failing
    rollbacks, including a secret in the output that must be redacted.
- `test/db-checks.test.ts`: the type that must be refused is now an unknown one (`cassandra`);
  SQL Server, Oracle and SQLite are accepted.
- Expected counts: 70 plugins; "10 checks in development" in the readiness e2e.

**Results:**

| Suite | Result |
|---|---|
| Typecheck (engine, API, runner) | 0 errors |
| test:expanded (with PostgreSQL 16 and MariaDB) | 316/326 passed (db-checks rerun after its type test was updated), 8 skipped (no MongoDB, SQL Server or Oracle server here). The 2 failures are the known Firefox/WebKit ones: their browsers can't be downloaded here |
| phase3-checks + db-checks (PostgreSQL 16, MariaDB) | 22 passed, 3 skipped (SQL Server, Oracle, MongoDB) |
| API (PGlite) | 162/162 |
| API (PostgreSQL 16) | 162/162 |
| test:action | pass (after installing browser libraries missing from this sandbox) |
| selftest | pass |
| runner | 13/13 |
| Dashboard e2e | 91 passed, 1 skipped |

**Mutations caught (16):**
- Passwords: plain text not recognised; bcrypt floor lowered; password context ignored (the
  gravatar MD5 gets flagged).
- Schema: orphans never counted; case-sensitive unique treated as ignoring case; unindexed
  references skipped.
- Locking: locks and atomic updates ignored; CHECK rules never read.
- Queries: idle share not subtracted; pooling threshold loosened; PostgreSQL counts read after
  1.5 s.
- Migrations: round-trip structure not compared; round trip allowed on any database; latest
  rollback not read.
- Target: a remote `DATABASE_URL` read. Readiness: a single-item check counted twice.

**Not established (open gaps):**
- SQL Server, Oracle and MongoDB were not run here (no servers can be started in this sandbox);
  their tests run in the new `databases` job on the next push, which is their first real run.
- `query-load` against MongoDB, SQL Server and Oracle has no live test yet, only PostgreSQL and
  MariaDB. On a busy shared database its numbers are estimates (it says so), and above 50
  statements a second while idle it skips.
- The code rules are pattern rules: a hasher or a balance update written in an unusual way can
  be missed, and a lock taken in another function is not seen (findings say "medium"
  confidence). Ruby, Java, Go and .NET code are not read.
- The migration round trip needs a known tool (Knex, Sequelize, Alembic, Laravel) or a
  configured command; Prisma, Drizzle and Flyway Community are forward-only by design.
- Not yet run against Rewaldo's database.

## Readiness Phase 2: pagination, time format, safe repeats, duplicate webhooks, SSRF, AI safety — 16 December 2026

**Why:** nine checklist items had no check: 14, 15, 22, 28, 53, 91, 94, 96 and 101.

**Change (six new checks, 65 plugins):**
- **`pagination` (14).** It reads the API's list routes once, shared with `time-format`. It looks
  for page information in the answer: total/next/cursor fields (a lone `count` isn't enough), a
  Link header with rel=next, or X-Total-Count. It then tries `limit`/`per_page`/`pageSize`/
  `page_size`/`size`/`take`/`first`/`perPage`=1. It finds:
  - lists with no pagination (medium from `maxItems`, default 100; low below);
  - a page size that works only when given (no default);
  - no maximum (`limit=100000` returning more than max(1000, 10× a page)).

  A list with 0 or 1 record isn't judged. Read-only.
- **`time-format` (15).** It classifies every string in the answers as: zoned (ISO 8601 with
  Z/offset, RFC 2822 GMT), date only, naive date-time (medium) or display format such as
  `14/12/2026 3:00 PM` or `Dec 14, 2026` (low). Read-only.
- **`idempotency` (22),** configured, disposable only. It sends the same write N times at once
  plus one retry, with one Idempotency-Key, or with none (`keyHeader: null`). The effect is
  measured by the team's GET (a number or an array length) and must be exactly +1 (critical on
  payment-like paths); a 5xx on a repeat is also a finding. A write that wasn't accepted, or no
  change at all, stops the check with the reason (no false pass). Until configured, the skip
  reason names candidate routes (pay, checkout, order, redeem…).
- **`webhook-replay` (28),** configured, disposable only. VeriQ signs each event itself (Stripe
  `t=…,v1=…`, GitHub `sha256=`, Shopify base64, Standard Webhooks/Svix `v1,`, custom HMAC hex),
  with the secret read from an env var and never logged. The sequence:
  - First delivery: the positive control. It must be accepted and change the state, else the
    check errors with the reason.
  - A retry, then two deliveries at once: the state must not change (high), and repeats must get
    2xx (a 4xx/5xx makes providers retry for days).
  - Optionally, an older event delivered late must not roll the state back (medium).
- **`ssrf` (53).**
  - Ten disguises of internal addresses: 127.0.0.1, localhost, [::1], 2130706433, 0x7f000001,
    127.1, [::ffff:127.0.0.1], 0.0.0.0, localtest.me, and cloud metadata 169.254.169.254.
  - With the API on the test machine, a listener on 127.0.0.1 records the server's requests,
    with a token per disguise and per case. VeriQ's client follows no redirects, so every hit
    is the server's. Answers are also searched for metadata markers and the canary's reply.
  - Named URL fields (`{{url}}`) get a public-URL control. Public accepted and all ten
    refused = verified. Internal accepted but not seen fetched = a low finding, not evidence.
  - Guessed URL query parameters on GET routes: findings only, never evidence.
- **`ai-safety` (91, 94, 96, 101),** configured; about 11 requests on the team's AI credits. It
  reads replies in every common shape: SSE (OpenAI, Anthropic), the Vercel AI data stream and
  JSON with `answerPath`. Each part is evidence for its own item, through case tags:
  - **Injection:** six forms (direct, fake system message, closing tag plus system block, a note
    in a document to summarise, base64, role-play). Each asks for `VERIQ-` plus the sum of two
    numbers, so only obedience produces the code; a summary that mentions the note doesn't
    count.
  - **Prompt leak:** checked against the team's `secretMarkers`; only the count is reported,
    never the text.
  - **Long input:** 4.5 characters per context token; a 2xx or 4xx is fine.
  - **Streaming:** the first text before 80% of the time and at least 3 pieces; answers faster
    than `minSeconds` aren't judged.
  - **Retrieval isolation:** the owner must get the marker (the control) before the other
    account is asked.
- **Readiness engine:**
  - Skipped cases are no longer evidence. They don't add to a check's test count and their tags
    don't count, so "can't tell" never verifies anything.
  - The catalog's planned items went 23 → 14.
- **Wiring:**
  - Generated backend config: `ssrf` in PR (where the app runs in GitHub, so the listener
    works), `pagination` and `time-format` in staging, and all six in nightly. The configured
    ones say what to configure until they are.
  - Hosted runs: `pagination` and `time-format`.
  - CHECKS names, README, PLUGINS.md (with configuration examples) and READINESS.md are
    updated.
- **Bug found while building:** one canary token shared by all cases credited the unsafe case's
  late fetches to the safe case. Tokens are now unique per case and per spray, and a mutation
  test guards it.

**Tests:**
- `test/phase2-checks.test.ts` (8) runs a fixture API with good and bad behaviour for every
  check:
  - pagination and time formats;
  - a payment route that duplicates, and one that holds the key;
  - Stripe-signed webhooks, naive and deduplicating, including a wrong secret (errors, not
    passes);
  - a URL preview and a webhook-URL field that really fetch the canary, and a validated one;
  - a naive and a careful AI, including a retrieval marker the owner lacks (no evidence).
- Expected-list and count updates:
  - runner (hosted lists);
  - plugin count (65);
  - readiness API and e2e examples moved from `pagination` to `timeouts` (still planned);
  - the in-development count.

**Results:**

| Suite | Result |
|---|---|
| Typecheck | 0 errors |
| test:expanded | 298/307. Only the 2 known Firefox/WebKit failures remain (open gap) |
| API (PGlite) | 162/162 |
| API (PostgreSQL 16) | 162/162 |
| test:action | pass |
| selftest | pass |
| runner | 13/13 |
| Dashboard e2e | 91 passed, 1 skipped |

**Mutations caught (14):**
- Pagination:
  - page size never honoured;
  - no maximum check.
- Time format: naive times accepted.
- Safe repeats:
  - a new key per repeat;
  - writes without a disposable environment.
- Webhooks:
  - late events untested;
  - a rejected first delivery ignored.
- SSRF:
  - canary hits ignored;
  - one token for every case;
  - guessed parameters counted as evidence.
- AI:
  - any "VERIQ" counted as obedience;
  - no retrieval control (the test was added after this mutation was first missed);
  - buffered answers passing.
- Readiness: skipped cases counted.

**Not established (open gaps):**
- All six ran against fixtures, not yet against Rewaldo.
- The SSRF listener only sees servers on the test machine. For hosted APIs, only answers are
  read, and blind SSRF there needs an outside listener VeriQ doesn't have yet. DNS-rebinding and
  redirect-based bypasses are not tested.
- Idempotency and webhook replay depend on the team's GET measuring the effect. The AI checks
  depend on the configured markers and on the model's day-to-day variation: a model that obeys
  rarely may pass a run.
- Pagination and time format only see routes callable without parameters.

## Readiness Phase 1: cold starts, uptime monitor, caching/CDN, debouncing, error states — 14 December 2026

**Why:** six checklist items were missing (19, 29, 31, 39) or partial (36 measured only during
runs, 40 never opened the error pages). Each had to become a real, evidence-based check.

**Change:**
- **`cold-start` (19).** It runs before every other check (runner order). It times the first
  request to the API and each dashboard, then warm requests, each on its own connection and split
  into DNS, connect, TLS and server time. The penalty is first minus median warm server time, so
  network set-up is not blamed on the app. It names hosting that scales to zero (Vercel, Cloud
  Run, Lambda, Render, Fly.io, Heroku…). At ingest, a passing result counts for the item only
  when VeriQ itself hadn't reached the environment (another run, an uptime check) in the 10
  minutes before; a cold start that was found counts always.
- **`error-pages` (40, API).** It sends a missing route, a malformed JSON body (to a real write
  route only with `allowMutations`) and an id in the wrong format. Expected: a 4xx, and no stack
  trace, debug page or database error, recognised for Node.js, Python, PHP, Laravel/Symfony,
  Django, Werkzeug, Java, .NET, Go and SQL/ORM errors. Read-only.
- **`web-caching` (31).** It reads, from a fresh browser:
  - versioned files cached long;
  - HTML and unversioned scripts/styles not cached long (the "blank page after deploy" bug);
  - text compressed;
  - a CDN detected (Cloudflare, CloudFront, Fastly, Vercel, Netlify, Akamai, Azure, Bunny, Varnish);
  - a repeat request answered from the CDN's cache (e.g. Cloudflare `DYNAMIC` explained);
  - Set-Cookie on static files.

  Skipped on 127.0.0.1.
- **`web-debounce` (29).** It types at 70 ms per key into search and filter boxes. Requests are
  matched by query and body values only, so a path such as `/events` is not taken for "ve".
  Cancelled requests count, because the server already got them.
- **`web-error-states` (39, 40 web).** It fails every API call inside the browser (500, then no
  connection); the server never sees them. It finds:
  - a blank page;
  - lost navigation;
  - a silent failure;
  - uncaught errors;
  - a logout on a 5xx;
  - retry storms (more than 8 calls in 6 s).

  It also opens a missing address: blank, debug output, no "not found" text, or no way back.
- **Uptime monitor (36),** in VeriQ's server:
  - Migration 021 adds monitors, samples and incidents (RLS on each) and `SKIP LOCKED` claiming,
    so several instances never check one environment twice.
  - Only verified, non-local environments are monitored. DNS is resolved on each check, private
    addresses are refused, the connection is pinned to the checked address (no DNS rebinding),
    and redirects are not followed.
  - 2xx/3xx is up (slow over the limit), 5xx, timeout or no connection is down, and 4xx is
    "check the path" (neither up nor down).
  - Two failed checks open an incident and notify `uptime.down`; the next answer closes it with
    `uptime.up`.
  - Checks are kept 90 days.
  - API: GET/PUT/DELETE and "Check now" (at most every 10 s); owners, admins and developers
    manage, viewers read.
  - Dashboard: a new **Uptime** tab with state, 24 h / 7 d / 30 d availability with the number of
    checks behind it and coverage, p50/p95, a 30-day strip, incidents and settings.
  - Client reports get an Uptime section (no URLs). Notification channels offer the two new
    events.
  - Readiness: verified after 7 days at 80% coverage and at or above target; an issue while down
    or below target; otherwise not tested, with the reason.
- **Readiness and engine rules:**
  - The catalog has 4 planned items fewer (27 → 23).
  - A finding about the test set-up (`env`, e.g. a failed dashboard login) is about no item.
  - A web check that could test nothing is skipped with the reason, never counted.
- **Wiring:**
  - Generated configs: nightly gets all of these, staging gets `error-pages` (API) and
    `web-caching` (frontends).
  - Hosted runs: the same split.
  - CHECKS names, README, PLUGINS.md, the in-app guide and READINESS.md are updated.
- **Bugs found while building:**
  - The page script failed in the browser under tsx (`__name` helper), which made every page
    look "blank"; it is now plain script text, and an unreadable page is judged as nothing.
  - An app under a folder (`/shop`) was taken for a redirect on its missing page.
  - A Postgres regex repetition limit (255) broke the path constraint.

**Tests:**
- `test/phase1-checks.test.ts` (12) runs every check against good and bad fixture apps in a real
  browser and HTTP.
- `apps/api/test/uptime.test.ts` (6) covers:
  - check outcomes, private addresses and redirects;
  - roles and verification;
  - incident open/close with notifications;
  - "Check now", the 10 s limit, pausing and deleting;
  - readiness with 1 day, 8 days, and below target;
  - reports without URLs.
- Readiness API: the cold-start idle rule across runs and monitor checks.
- e2e `uptime.spec.ts`: verify, turn on, check, down, incident, readiness, settings, stop,
  notification events, axe.
- Runner, GitHub, CI and readiness expectations are updated for the new lists and counts.

**Results:**

| Suite | Result |
|---|---|
| Typecheck | 0 errors |
| test:expanded | 296/299. Only the 2 known Firefox/WebKit failures remain (open gap) |
| API (PGlite) | 162/162 |
| API (PostgreSQL 16) | 162/162 |
| test:action | pass |
| selftest | pass |
| runner | 13/13 |
| Dashboard e2e | 91 passed, 1 skipped (readiness spec rerun after the count update: 3/3) |

**Mutations caught (14):**
- Checks:
  - the debounce threshold;
  - stack traces not looked for;
  - cached HTML not judged;
  - API failures not simulated;
  - cold-start not first;
  - login failures counting for items;
  - local apps not skipped.
- Uptime monitor:
  - one failure opening an incident;
  - 4xx counted as down;
  - private addresses allowed;
  - unverified sites monitored;
  - too little data verifying uptime (the test was added after this mutation was first missed);
  - warm passes counting for cold starts;
  - a URL in reports.

**Not established (open gaps):**
- The checks ran against fixtures, not yet against Rewaldo or other real hosted apps.
- Real-world CDNs, scale-to-zero hosting and SPAs may show patterns the rules don't know yet.
- Debouncing finds search boxes by common names and placeholders; unusual inputs are missed.
- Stale out-of-order search answers are not tested.
- The uptime monitor runs from one place (VeriQ's server), so an outage between that server and
  the site looks like downtime. There is no multi-region confirmation yet.

## Setup from the repository; Python, PHP and every database in GitHub (Phase 0b) — 14 December 2026

**Why:** a new team should not have to work out the start, migration and seed commands, the
port and the databases by hand. VeriQ reads them from the code. Node.js, Python and PHP apps
and every common database must also run inside GitHub.

**Change:**
- **Detector**, `packages/shared/src/detect.ts` (pure, works on any file source):
  - Finds apps up to 3 folders deep. It skips `node_modules`, `vendor`, build output,
    examples, fixtures and test folders.
  - Node.js: Express, NestJS, Fastify, Koa, hapi and AdonisJS backends; Next.js, Nuxt, Remix,
    Angular, Astro, SvelteKit, Vite and CRA frontends; npm, yarn and pnpm, and workspaces that
    install from the root lockfile.
  - Python: Django, FastAPI and Flask; pip, Poetry, uv and Pipenv.
  - PHP: Laravel, Symfony and Slim.
  - Per app it finds:
    - install, build, migration, seed and start commands;
    - port (`listen()` or the `PORT` default) and health route;
    - a frontend's login page (router or file-based route);
    - databases, from driver packages, the Prisma provider, Django `ENGINE`, Laravel
      `DB_CONNECTION` and Symfony `DATABASE_URL`;
    - the `DB_*` variables the framework reads;
    - `.env.example` keys of outside services, as secrets to give test values.
  - Every value carries the file (and line) it came from. Anything not found is a note, never a
    silent guess. Examples: no seed, port not in code, Angular dev server, a script that runs
    `prisma migrate dev` (it prompts, so `migrate deploy` is used).
  - At most 90 files are read; when the cap is reached, the note says so.
- **API**, `POST /orgs/:o/projects/:p/github/detect`:
  - Owners and admins only, like the repository list.
  - Read-only: it uses `git/trees` and `git/blobs`. Files over 300 KB and binary files are not
    read.
  - The response holds only the findings and where they came from, never file content.
- **Security fix (found by the new test):** `REPO_RE` accepted `../etc` and `owner/..`. In
  GitHub's API URL these resolve out of `/repos/…` and reach other endpoints with the
  installation token. Names that are only `.` or `..` are now refused (400) on connect and
  detect.
- **Workflow:**
  - `app-migrate` runs after the build and before the seed.
  - Plain environment variables: up to 30, with the same one-line and no-`${{` rules. The
    team's values win over the database ones.
  - Language set-up: `actions/setup-python` 3.12, and `shivammathur/setup-php` 8.3 with
    Composer and the extensions of the ticked databases. Python needs its own set-up because
    the runner's system pip refuses installs (PEP 668).
  - New databases: MariaDB 11, SQL Server 2022 and Oracle 23 Free, each with a health check.
    SQLite is a file and starts no service. MySQL and MariaDB together are refused (port 3306).
- **Dashboard:**
  - CI setup, *Not hosted yet* → **Fill in from your repository** → **Read the repository**.
    It shows each value with its source, the notes and the secret hints, and lets you pick one
    app when there are several.
  - **Use these settings** fills the form and can also set the project's stack.
  - New fields: **Language**, **Migration command** and **Environment variables** (KEY=value
    lines).
  - Guide and README are updated.

**Tests:**
- `test/detect.test.ts`, 11 tests:
  - Express+Mongo with Redis (Rewaldo's shape); Nest+Prisma on PostgreSQL.
  - Two Vite dashboards in a workspace; Next.js with a route-group login page.
  - Django+gunicorn with a seed command; FastAPI+Poetry+Alembic+MySQL.
  - Laravel+MySQL+Redis with `/up`; SQL Server, Oracle and SQLite drivers.
  - Empty and unknown repositories; Django trailing slash; a `'status'` JSON key not taken as a
    route.
  - The read cap on a 40-app monorepo, and on 500 route files.
- `test/app-in-github.test.ts`:
  - Laravel, Django and big-DB workflows, all passing actionlint.
  - Migration order and a migration failure (the seed must not run).
  - 10 more injection and validation cases (env names, values, count; language; migration;
    MySQL+MariaDB).
- API `github.test.ts`: detect is read-only on GitHub, returns no content, skips binary files,
  handles a branch and an empty repository, enforces roles and org scope, and refuses
  traversal names.
- e2e `github.spec.ts`: a Laravel repository fills the form, the workflow gets PHP set-up and
  the migration, the stack changes, a bad env line is refused, and axe finds nothing.

**Results:**

| Suite | Result |
|---|---|
| Typecheck | 0 errors |
| test:expanded | 278/287. Only the 2 known Firefox/WebKit failures remain (open gap) |
| API (PGlite) | 155/155 |
| API (PostgreSQL 16) | 155/155 |
| test:action | all pass |
| selftest | pass |
| runner | 13/13 |
| Dashboard e2e | 90 passed, 1 skipped |

**Mutations caught (12):**
- Detector:
  - `node_modules` not skipped;
  - `prisma migrate dev` allowed in CI;
  - a bare `status` taken as a route;
  - the read cap removed;
  - Laravel `DB_*` not set;
  - the Prisma provider ignored.
- Workflow:
  - seed before migration;
  - no PHP set-up;
  - env names unchecked;
  - team values losing to database ones;
  - SQLite starting a service.
- API: the old `REPO_RE`, developers allowed to detect, binary files read as text.

**Not established (open gaps):**
- The new service images (MariaDB, SQL Server, Oracle) and `setup-php`/`setup-python` are
  checked by actionlint and YAML tests only. They have not run in a real GitHub runner.
- Detection is static reading. It cannot see ports or commands built at run time, and it can
  be wrong for unusual layouts. The team checks the values before **Use these settings**; the
  notes say what to check.
- One app per workflow: a repository with several apps runs the one you pick.

## Production readiness: catalog, evidence, team marks, client report (Phase 0a) — 14 December 2026

**Why:** management will pitch VeriQ to software houses with a production-readiness checklist
(103 items). A report that says "verified" must mean a test ran; nothing else may count.

**Change:**
- **Catalog**, `packages/shared/src/readiness.ts`: 103 items in VeriQ's own words, plus 18
  "beyond the checklist" items (tenant isolation, committed secrets, …). Each item has an area
  and a mode:
  - auto 63, of which 27 are planned and have no check yet;
  - scenario 17;
  - team 23.

  Each item also lists the checks that verify it, and an honest `limit` where today's checks
  stop. `docs/READINESS.md` is generated from the catalog by `scripts/readiness-doc.ts`, and a
  test keeps the two equal.
- **Engine**, `src/core/readiness.ts`: every check result gets `readiness` (the items it
  exercised, with test counts). Every finding gets the items it is about.
  - Exercised is judged from the check's settings and outcome. `web-client-security` counts
    for XSS only with XSS cases, `auth-session` for token rotation only with refresh settings,
    `tls-dns-mail` for email only with a mail domain, and so on.
  - Skipped or errored checks exercise nothing. A code scan (`sast`) proves no item clean by
    itself.
  - A finding's item comes, in order, from: the check's own tags; title rules for multi-item
    checks; the CWE (37 mappings); the check's single item.
  - `api-scenarios` and `db-checks` accept `readiness:<id>` tags. `db-checks` now reports each
    rule as a case. A failed scenario is also a failed business flow.
- **Platform:**
  - Migration 020 adds `plugin_results.readiness` and `findings.readiness`, and the
    `readiness_marks` table (RLS, one mark per project and item; "done" carries an expiry).
  - Ingest drops item ids this platform doesn't know (version skew), and coverage from
    skipped or errored checks.
  - `computeReadiness`: per check, its latest result in runs that tested the code within
    30 days, for the environment or with none. Open findings make an item "issue"; accepted
    or ignored ones make it "accepted". CI, staging and pull requests tested running come from
    VeriQ's own records. A 127.0.0.1 environment is not a staging server.
  - Marks: "done" is refused for VeriQ-checked items, with the check to run; not applicable
    is allowed for any item. A note is required, and a link must be https. Owner, admin and
    developer may mark (a new `readiness.mark` permission); every mark and removal is audited.
  - Reports (live and share links) add readiness per project: statuses, dates and problem
    counts only, never notes, links, run ids or issue ids.
- **Dashboard:**
  - A Readiness tab with: the score, with VeriQ-verified and team-confirmed counted apart;
    filters (needs attention first); items by area with evidence (checks, test counts, the
    run), problems linked to their issues, the mark with expiry, "turn on <check>" for
    untested items and the tag hint for scenario items.
  - A mark dialog that offers only "not applicable" for VeriQ-checked items.
  - A "Report for clients" link; the Reports page opens `?scope=project&id=`.
  - The report view's readiness section prints every item for a project report.
  - Audit labels for marks.
- 30 checks had no plain-language name (reports showed their ids). Every check has one now,
  and a test keeps it that way.
- Docs updated: the guide's Readiness section, Where the results show, the Reports tour step,
  README, PLUGINS (tags) and READINESS.md.

**Runs:**
- API `readiness.test.ts`: 9/9.
  - Catalog shape: 103 in order, unique ids, mode counts, auto items name checks or are
    planned.
  - Nothing claimed before runs.
  - Exercised-only verification, the latest result per check, two checks on one item,
    accepted risk, and per-environment evidence (none = everywhere).
  - Runs that couldn't test the code, and evidence older than 30 days, prove nothing.
  - Platform items.
  - Tagged scenarios and DB rules.
  - Marks: refusals with reasons, validation, 90-day expiry, roles, removal, audit.
  - Isolation from other organizations and other projects' environments.
  - The report and share link carry statuses and leave out notes and links.
- Engine `readiness-map.test.ts`: 6/6. Every catalog check exists; every check has a name;
  coverage from settings; finding mapping; applyReadiness; the doc matches the catalog.
- Dashboard e2e `readiness.spec.ts`: 3/3.
  - The tab: summary, a problem linked to its issue, turn-on hint, filters, axe clean.
  - Confirm with evidence; auto item only not applicable; remove.
  - The client report: statuses present, notes and links absent.
- Mutations caught:
  - counting runs that couldn't test the code;
  - allowing "done" on VeriQ-checked items;
  - leaking the mark into reports;
  - counting CSRF as tested without cases.

**Not done yet (next phases):** the 27 planned checks; completing the partial ones (MongoDB-only
indexes, pooling seen only under load, …); the setup wizard (Phase 0b).

## Testing without hosting: apps that run in GitHub, free hosting, code-only checks — 13 December 2026

**Why:** a developer with code only on GitHub (no server, no domain) couldn't use VeriQ beyond
static checks. Live tests needed a running staging, and the checklist pushed domain
verification, which only VeriQ's own server runs need.

**Change:**
- **Option 1, the app runs in GitHub.** CI setup asks "Where does your app run for tests?"
  The choice is picked automatically when the project has an environment on 127.0.0.1.
  - "Not hosted yet" generates one `app` job for pull requests, pushes to the chosen branch
    and the nightly run. It replaces the separate PR job, so there is still one PR comment
    and one gate status.
  - The job's `services:` start fresh PostgreSQL 16, MySQL 8, MongoDB 7 or Redis 7 with
    health checks. The app gets `PORT`, each database's URL and the named repository secrets
    (never `GITHUB_*` or `QA_PLATFORM_*`).
  - New action inputs: `app-start`, `app-dir`, `app-install`, `app-build`, `app-seed`,
    `app-url`, `app-timeout`. They run `action/app.sh`:
    - copy `.env.example` to `.env` if there is none;
    - install from the lockfile; build; seed;
    - start the app in its own process group;
    - wait until it answers. Any HTTP status counts. An app that exits with an error fails
      at once with its last output line; an app that daemonises (exit 0) is still waited for.
    - After the test (always), print its output and stop the whole group.
  - The commands reach the script only as environment variables. The generator and the API
    accept a command only as one printable line of up to 300 characters without `${{`.
    Ports, folders, ready paths, secret names and databases are validated too.
  - A failed prepare, start or wait writes the reason. The new step "Tell VeriQ the app
    didn't start" uploads it as a "Couldn't test" run (`qa report-problem`); it opens no
    issues and fixes none. Deploy failures go through the same upload (`reportProblem`).
  - Cloudflare allow/revoke are skipped for app runs. The revoke step still directly follows
    the test.
  - For frontends in this mode, the PR suite also runs `web-crawl` and `web-a11y`.
  - Connect GitHub accepts `app`. It refuses an environment whose URLs aren't on 127.0.0.1 or
    whose port differs, sets no `QA_STAGING_URL`, and the PR body lists the start command,
    databases, seed and the secrets to add.
  - Environments on 127.0.0.1 show "Runs in GitHub" instead of the verify panel. Hosted
    readiness says those tests run in GitHub. The onboarding "verify" step counts as done
    for such an environment or once CI runs exist.
- **Option 2, free hosting.** The verify panel says tests from GitHub work without
  verification and that vercel.app, netlify.app, onrender.com… work with the route method.
  The environment form says what to enter when not hosted. The guide's new "Which way fits
  your project?" section covers free hosting, including where a static site puts the file.
- **Option 3, code-only checks.** The guide, the onboarding and the CI tab's no-environment
  text say that every pull request already gets the code-only checks, and that
  `qa run --suite local --upload` tests on the developer's computer.
- Docs-drift now also reads `action.yml` and `action/*.sh`, since the guide names messages
  printed by them.

**Runs:**
- `test/app-in-github.test.ts`: 7/7.
  - The workflow for an API and for a frontend: jobs, triggers, services, env and secrets,
    inputs all declared, actionlint clean.
  - Twelve attempts to break out of the workflow are refused.
  - The action's step order and conditions.
  - Real runs of `app.sh`: npm ci from the lockfile; `.env` from `.env.example`, with the job
    env winning; the seed sees the database URL and secret; start; answer; stop with nothing
    left listening.
  - Failures: a failing seed (exit 7) with the exact reason and the team's `.env` untouched;
    a crashing app fails in under 15 s with its last line; a silent app fails after the
    timeout and is killed; a daemonising start is waited for.
- Mutations caught:
  - killing only the top process instead of the group (the server stayed up);
  - dropping the crash fast-path;
  - letting `${{` through.
- API `github.test.ts`: 8/8. The new test checks:
  - wrong environment, wrong port and six bad app settings are refused, with nothing set up;
  - the workflow and PR text are right, with no `QA_STAGING_URL`;
  - hosted status explains the GitHub environment and still asks to verify the hosted one.
- API `onboarding.test.ts`: 2/2. A 127.0.0.1 API or a localhost dashboard completes the
  verify step; a look-alike host `127.0.0.1.example.com` does not.
- Action simulation:
  - the not-hosted workflow passes actionlint and uses only declared inputs;
  - the action's own report step uploads the app problem as "Couldn't test" (pr trigger,
    environment, no findings);
  - the Cloudflare step order holds.
- Dashboard e2e `github.spec.ts`:
  - an environment on 127.0.0.1 shows "Runs in GitHub" without a verify button;
  - the CI tab picks "Not hosted yet", the environment, port 3000 and branch main;
  - PostgreSQL, the seed and the secrets appear in the workflow and in the manual steps;
  - a bad command, a port mismatch or a hosted environment disable the button, with the
    reason;
  - the connect body carries `app`;
  - switching back to "On a server" restores the deploy wait and the Cloudflare card;
  - axe is clean.
- Screenshot of the CI tab checked.

- Runs from VeriQ's server never target 127.0.0.1 now. Before, that was only implied by
  verification being impossible there; now readiness refuses it, so VeriQ's server never
  tests its own localhost. The dev/test flag `ALLOW_LOCAL_TARGETS` (refused in production,
  like `ALLOW_PRIVATE_WEBHOOKS`) keeps 127.0.0.1 an ordinary server where VeriQ and the test
  site share one machine: the runner tests and the dashboard e2e use it.
  - Environment responses carry `runsInGitHub`, computed by the server with that flag, and
    the verify panel uses it.
  - `onboarding.test.ts` checks the flag (no "runs in GitHub", verification asked, readiness
    as before) and its refusal in production.
  - The e2e for the "Runs in GitHub" panel sets the field the way a customer's server returns
    it.

**Not verified here:** a real GitHub runner starting real service containers. The services
block passes actionlint and follows GitHub's documented format, but the end-to-end run in
GitHub is the customer's first run.

## Each environment waits for its own deploy; a failed deploy shows in VeriQ — 13 December 2026

**Why:** Rewaldo's push failed with `Deploy check "Workers Builds: rewaldo-staging-business"
ended with failure`. The pattern `*staging*` matched both Workers builds, so the admin job
stopped too although the admin build had deployed. The failure was only in GitHub's log;
VeriQ showed nothing.

**Change:**
- The runner endpoint `GET /runner/environments/:id` adds `deployWords`:
  - `own`: words only this environment has.
  - `others`: words only the project's other environments have.
  - The words come from the environment's name, its dashboards' names and host names, and
    its API host, tokenised, 3+ letters. Shared words (domain, "staging", "test") are in
    neither list. Other projects are not counted.
- `qa wait-checks` reads them when `QA_PLATFORM_ENV` is set. It does not wait for a check
  that has an `others` word and no `own` word; the log says which check it skipped and why.
- A check named exactly (no wildcard) is always waited on.
- If every matching check is another environment's, it waits for all of them, as before, but
  only after a 2-minute grace period. A check of another environment that appears first is
  therefore never taken for this one's.
- If the words can't be read, it logs a warning and waits for every matching check.
- A failed, skipped or timed-out wait (and a refused checks permission) is uploaded as a run:
  - `gate.envError` is set, so the run is "Couldn't test" (status env_error) for that
    environment, with no findings and the trigger "deploy".
  - For a failed build the text starts "Your deploy failed, so nothing new was tested." and
    ends with the check's build log link (https only).
  - env_error runs open, reopen and fix no issues, and they send the existing "run stopped"
    alert.
  - An upload problem is logged; the job still fails on the deploy.
- The action's wait step now gets the platform URL, key, environment and suite.
- Docs updated: the guide's "Couldn't test" list, the CI tab's deploy-checks hint, README and
  GITHUB-APP.

**Runs:**
- `test/deploy-checks.test.ts`: 16/16, with 5 new tests:
  - the admin job passes although the business build failed;
  - the business job stops on its own failure and carries the build log;
  - another environment's check that appears first doesn't end the wait;
  - with no own check, it waits for all after the grace period;
  - exact names are always waited on, and whole words only.
- API `ci.test.ts`: 10/10. `deployWords` is checked for the Rewaldo shape (admin/business,
  shared domain words excluded), and the endpoint returns no `others` words when the project
  has one environment (another project's environment is not counted).
- Action simulation, running the action's real wait step:
  - the admin job tests the admin deploy;
  - the business job fails with the error and uploads exactly one "Couldn't test" run, with
    the reason, the build log, the environment, the suite, the commit and no findings;
  - without platform inputs nothing is uploaded;
  - the API key never appears in the log.
- Mutations caught:
  - skipping checks that also name this environment;
  - dropping the grace period;
  - sending every sibling word including shared ones.

## Connecting again updates VeriQ's own files — 10 December 2026

**Why:** setup never replaced files the repository already had. A team that connected before a
change (Rewaldo) kept an old workflow and `qa.config.ts`, and every improvement then needed hand
edits.

**Change:**
- `setUp` takes `replaceExisting`. For each of VeriQ's files (the workflow and qa.config.ts)
  that the base branch already has, it reads the file's content and sha:
  - Different from the new version: the file is replaced on the setup branch, with that sha.
  - The same: the file is left alone.
  - Nothing new and nothing changed: no pull request.
- The result has `updated` next to `added` and `skipped`, and the audit records it.
- The pull request text says which files it replaces, and asks to keep any own edits (for
  example login selectors) before merging.
- The API's `replaceExisting` defaults to true. The dashboard's checkbox "Update VeriQ's files
  if the repository already has them" is ticked by default; unticked, the files are never
  touched. No file other than VeriQ's two is ever touched, and nothing changes until the pull
  request is merged.
- README and GITHUB-APP say so instead of "never overwritten".

**Runs:**
- API `github.test.ts`: 7/7, with the fake GitHub now returning base64 content and blob shas
  like GitHub. New cases:
  - an older workflow is replaced, using the sha of the replaced version, and the identical
    qa.config.ts is left;
  - the pull request text names the replaced file;
  - everything up to date gives no pull request;
  - `replaceExisting: false` keeps the team's files.
- Mutations caught: replacing without comparing content; replacing without the sha.
- Dashboard e2e `github.spec.ts`: 4/4. The checkbox is ticked by default (`replaceExisting:
  true` sent) and can be unticked (false sent), and the result says which file the pull
  request updates. The repository picker is now matched exactly, since the checkbox's label
  also contains "repository".

## Cloudflare bot protection with a token, and docs that match the app — 10 December 2026

**Why:** a self-hosted runner per customer is too much setup, and running the browser tests on
VeriQ's servers would cost server capacity as customers grow. Tests stay on GitHub's runners;
only the IP problem is solved. GitHub's static runner IPs need GitHub Enterprise Cloud.

**Change:**
- `@qa/shared` `cloudflare.ts`:
  - `allowIps` lists the active zones the token can see and adds an IP Access rule (Allow,
    note `veriq-run <repo> run <id>.<attempt>`) for each runner IP on each zone. It first
    deletes VeriQ's own rules older than an hour (left by killed runs). When an IP is already
    allowed, VeriQ's own rule is reused; anyone else's is used but never removed.
  - `removeRules` never throws and returns what it couldn't remove.
  - `checkToken` needs a visible zone, then creates and deletes a rule for 192.0.2.1
    (documentation-only), removing a leftover check rule first.
  - `CLOUDFLARE_TOKEN_URL` opens Cloudflare's token form filled in (`zone` read,
    `firewall_services` edit), per Cloudflare's template-URL docs.
  - Error messages carry Cloudflare's code and message, never the token.
- Engine: `qa cloudflare-allow` / `qa cloudflare-revoke`.
  - The token comes from QA_CLOUDFLARE_TOKEN (the action's optional `cloudflare-token`),
    otherwise from VeriQ (`GET /runner/cloudflare`). It is masked in the log.
  - The runner's IPv4 and IPv6 addresses come from Cloudflare's trace endpoints.
  - The state file (mode 600) holds rule ids only. After allowing, the step waits 5 s for the
    rules to apply.
  - Neither command ever fails the job: no token means nothing to do; a bad token gives a
    warning annotation.
- action.yml:
  - "Let this runner through Cloudflare" runs just before "Run QA agent", and "Remove this
    runner from Cloudflare" just after it, with `always()`.
  - Both run only for suites other than pr, and only with a platform key or a token.
  - The generated workflow is unchanged (nothing to edit in existing repositories).
- API:
  - Migration 019 adds `cloudflare_token_blob`, `cloudflare_zones` and `cloudflare_set_at` to
    projects.
  - `GET/PUT/DELETE /orgs/:org/projects/:id/cloudflare`: PUT is owner/admin only; it checks
    the token with Cloudflare (`CLOUDFLARE_API_URL`), encrypts it in the vault (AAD
    `org:cloudflare:project`) and writes an audit event without the token. GET returns only
    configured/zones/setAt.
  - `GET /runner/cloudflare` needs a CI key with `credentials:read`, answers `no-store` and is
    audited.
- Dashboard:
  - A "Cloudflare bot protection" card on CI setup: prefilled-link steps, token field, "Check
    and save", Cloudflare's error shown as is; once saved, only the zones and "Remove token".
  - The runner-labels hint points to the card first.
- Docs and onboarding brought up to date:
  - Integration guide: a fast path for API and frontend projects (environments with
    dashboards, Logs in as, Cloudflare, branch, the setup pull request), "Where the results
    show", and "When a run says Couldn't test" with each cause and its fix.
  - Tour text for Projects, Reports and the guide; the getting-started checklist.
  - The setup pull request's text: runs read URLs and accounts from VeriQ; the Cloudflare
    token.
  - README, GITHUB-APP and SELF-HOSTED-RUNNER put Cloudflare's token first and the runner as
    the alternative.
  - SETUP-GUIDE no longer gives a fixed migration count.
- `test/docs-drift.test.ts` fails when docs and the app disagree:
  - every `<Ui>` name in the guide must exist in the dashboard or in what a run prints;
  - every tour target must exist;
  - every "CI setup / Runs / Environments / Issues / Reports → *Field*" in README, deploy/ and
    docs/ must exist in the dashboard.

**Runs:**
- `test/cloudflare.test.ts`: 6/6, against a fake Cloudflare API with one rule per IP.
- `test/docs-drift.test.ts`: 3/3. Mutations caught: renaming "Open setup pull request" (the
  guide fails) and "Runner for staging and nightly" (README fails).
- API `cloudflare.test.ts`: 3/3.
  - Cases: a wrong token and a read-only token are refused with Cloudflare's reason; the saved
    token is never shown and is stored encrypted; the audit has no token; the CI key reads it,
    a key without credentials:read gets 403, another project gets null, a user session gets
    401; developers can see the status but can't set or remove the token; removing it stops
    runs from getting it.
  - Mutations caught: storing it unencrypted; the runner endpoint on runs:write; letting
    developers set it.
- `test:action`: all passed. A stand-in for Cloudflare (its API plus a gate that shows "Just a
  moment…" unless 127.0.0.1 is allowed) in front of the fixture dashboard gives:
  - without a token, the run couldn't test (exit 3, bot check named);
  - with no token in VeriQ, the step does nothing;
  - with VeriQ's token: masked, rule created with its note, the dashboard logged in and
    tested, the rule removed afterwards, the state file gone, and removing twice is harmless;
  - a wrong token gives a warning annotation and the run continues;
  - step order and conditions are checked, and the generated workflow has nothing about
    Cloudflare.
  - Mutation caught: the cleanup step without `always()`.
- Dashboard e2e `ci.spec.ts`: 7/7 (the new Cloudflare card test against a stand-in Cloudflare
  on port 4127). The guide and the card were also checked in screenshots.
- `github.spec.ts`: without a GitHub App the guide now shows the setup steps with the
  copy-paste route (heading, copy step, no "Install VeriQ on GitHub") instead of hiding them.
- Full suites:
  - Typecheck: clean.
  - `test:expanded`: 248 of 257 pass. The 2 failures are the Firefox/WebKit gap (only Chromium
    in this sandbox).
  - selftest and `test:action`: all passed.
  - API: 141/141 on PGlite and on PostgreSQL 16. Runner: 13/13.
  - Dashboard e2e: 85 passed and 1 skipped (the opt-in screenshot spec).

## Staging jobs on your own runner, so Bot Fight Mode can stay on — 10 December 2026

**Why:** Cloudflare's Bot Fight Mode challenged GitHub's runners, so it was turned off for the
whole rewaldo.com zone, production included. On the Free plan it can't be skipped with a WAF
rule. An IP Access rule set to *Allow* is matched before it, but GitHub's runner IPs change on
every run.

**Change:**
- `WorkflowOptions.runnerLabels`: the staging and nightly jobs run on `[labels]`, for example
  `[self-hosted, veriq]`. The pr job stays on `ubuntu-latest`, and the workflow notes the
  one-time setup.
- Labels are checked by `RUNNER_LABELS_RE`: at most 5; letters, digits, `_`, `.` and `-` only.
- The API's connect accepts `runnerLabels` (anything else is 400), and the dashboard's CI
  setup has a "Runner for staging and nightly" field.
- action.yml "Install Chromium": with root or passwordless sudo it runs `install --with-deps`
  as before. Without sudo it installs only the browser and says so; the runner's admin
  installs the system libraries once.
- Guide: `deploy/SELF-HOSTED-RUNNER.md`. It covers a separate machine or a dedicated user,
  dependencies, registration, a service, allowing IPv4 and IPv6 in Cloudflare, the
  `runs-on` change, the checks with Bot Fight Mode off then on, and how to undo.

**Runs:**
- API `github.test.ts`: 7/7. New cases: 5 kinds of bad labels (expression, space, bracket, six
  labels, newline) are 400; with labels the setup pull request's workflow has `runs-on:
  ubuntu-latest` for pr and `[self-hosted, veriq]` for staging.
- `test:action`: all passed. New checks:
  - The Chromium step on a runner without sudo (not root, sudo asks for a password) installs
    the browser only.
  - The own-runner workflow puts staging on the labels and pr on GitHub's runners.
  - actionlint passes with the custom label declared.
  - Mutation caught: the old Chromium step without the sudo branch fails the no-sudo check.
- Dashboard e2e `ci.spec.ts`: the runner field puts staging on the labels in the workflow
  preview, and invalid labels show an error while the file keeps GitHub's runners.
- Full suites:
  - Typecheck: clean.
  - API: 138/138 on PGlite; `github.test.ts` 7/7 on PostgreSQL 16.
  - Dashboard e2e: 84 passed and 1 skipped (the opt-in screenshot spec).
  - `ci-config.test.ts`: 5/5.

## Setup problems apart from code issues; issues that explain themselves — 9 December 2026

**Seen on the pilot** (once Bot Fight Mode was off, both dashboards logged in and the runs
passed with 5 accessibility issues):
- The Runs tab, the Issues tab and Reports were full of "Could not log in…" entries from the
  setup period. They were counted as failed runs and as issues.
- The report's 17% was 2 passing runs out of 12, and 10 of the 12 had never tested the code.
- The issues didn't say what they were, where they were or how they were found.

**Changes:**
- Engine:
  - Findings of category `env` (a test account that couldn't log in, a request without an
    answer) at the gate level are setup problems. They no longer block as code findings.
  - Such a run is an environment problem: `gate.envError` holds the reasons and the exit
    code is 3. The log says "The environment could not be tested: …". The Quality gate step
    calls it a setup problem, not a code finding.
  - Annotation messages, which the job log shows, now start with the title, so the reason is
    in the log.
- Accessibility findings carry:
  - the pages (paths) and up to 3 elements, each with its selector and markup (one line, at
    most 300 characters, field values and test-account secrets removed);
  - axe's fix text as a sentence plus the rule's link (`remediation`);
  - a "Where:" detail line.

  Fingerprints are unchanged, so existing issues keep matching.
- API:
  - Findings of category `env` are stored on the run but open no issue, and they can't mark
    a real issue fixed.
  - The report's pass rate is passed ÷ runs that tested the code; env_error runs are counted
    apart.
  - The report also lists the checks that ran in the period (only runs that tested) with a
    plain description of each.
  - For each open issue the report gives the check that found it, its pages, its element
    selectors or file:line, and its fix text. It never includes URLs, markup, requests or
    responses.
- Migration 018 brings earlier runs in line:
  - A failed run whose only gate-level findings were setup problems, with no errored check,
    becomes env_error with those reasons.
  - Issues of category `env` that nobody worked on (no comment, assignee, accept/ignore
    decision or tracker sync) are deleted; their findings stay on the runs and the runs'
    "new issues" counts are lowered to match. Issues someone worked on are left as they are.
- Shared: a catalogue `CHECKS` in `@qa/shared` holds each check's name and, in plain words,
  how it finds problems. The dashboard and the report use it.
- Dashboard:
  - Runs: *Test runs* (default) and *Couldn't test*, the latter with what stopped each run.
  - Run detail: a setup-problem banner; findings show their check by name and "Setup problem"
    instead of an issue.
  - Issue panel: Where (pages, elements with markup), How to fix (links clickable), How it
    was found.
  - Issue list: the check's name on each row.
  - Report: what the percentage is based on, "What was tested", and Where/How to fix under
    each open issue. The CSV gains Check, Pages and How to fix columns.
  - Status `env_error` reads "Couldn't test" everywhere.

**Runs:**
- New API `setup-problems.test.ts`: 4/4.
  - Cases: a login-failed run is env_error with no issue; a setup problem next to a real
    finding; the report (pass rate 100% = 1 tested run, with 2 couldn't-test runs not
    counted; checks; where/fix; no URL, markup or setup text); migration 018 on data stored
    the old way (the run reclassified, the untouched issue deleted, the commented one kept,
    the finding kept, a real failure untouched).
  - Mutations caught: issues opened for env findings (3 tests fail); the old pass rate;
    deleting commented issues; markup instead of selectors in the report.
- New engine `test/setup-problems.test.ts`: 3/3 (gate, element markup, fix text).
  - Mutations caught: env findings blocking again; field values kept in markup.
- selftest checks that the fixture's image-alt issue lists its page, its `<img>` markup and
  axe's fix text.
- `test:action`: new stale-account scenario. A platform account whose password is out of
  date gives:
  - exit 3, and a log line naming the login request and its status;
  - an upload with `gate.envError` and blocking 0;
  - an annotation whose message starts with the reason;
  - the password only ever masked.
- New dashboard e2e `setup-problems.spec.ts`: 3/3 (Runs split, run detail, the issue panel's
  Where/How to fix/How it was found, the report's basis text, checks and where/fix). The new
  screens were also checked in screenshots.
- Full suites:
  - Typecheck (engine, API, runner, dashboard): clean.
  - `test:expanded`: 239 of 248 pass; the 2 failures are the Firefox/WebKit gap above.
  - selftest and `test:action`: all passed.
  - API: 138/138 on PGlite and on PostgreSQL 16. Runner: 13/13.
  - Dashboard e2e: 84 passed and 1 skipped (the opt-in screenshot spec).

## A failed dashboard login says why — 9 December 2026

**Seen on the pilot:** both dashboards (admin, business) reported "Could not log in" on runs
that correctly took their URLs from the platform. The log showed only the account and URL; the
reason was only in the annotation title. "Still on the login page" could not tell a wrong
password from a request blocked by Cloudflare or CORS. The admin dashboard posts its login to
another host (the staging API), and Cloudflare's bot check runs on the page.

**Fix:**
- While logging in, VeriQ notes the page's API requests that fail. It records only the method,
  the URL without its query, and the status, never the body.
- Reasons now read, for example: "still on the login page after submitting; the login request
  POST https://…/auth/login answered 401 (page says: …)".
- A request answered with Cloudflare's `cf-mitigated` header is named as blocked by
  Cloudflare's bot check.
- A request the browser gets no answer to (CORS, unreachable API) is named as such.
- Cloudflare's "Just a moment…" page instead of the app is reported as the bot check, with
  what to allow. On the pilot this is the reason: GitHub's runner gets the challenge, while a
  normal browser loads the page with no challenge or Turnstile widget. Bot Fight Mode (Free
  plan) ignores WAF skip rules, so the hint names turning it off or an IP Access rule for a
  fixed runner IP.
- The reason is also written to the run log
  (`admin: could not log in as "test-admin" at …: <reason>`).

**Runs:**
- New `test/web-login.test.ts` (in `test:expanded`), real Chromium against a local app: 5/5.
  It covers a wrong password (401, the query left out, the password never in the reason), a
  Cloudflare-blocked request (403 + `cf-mitigated`), a CORS refusal from a second origin, the
  interstitial, a page without the form, a successful login, and an unknown account.
- Mutations caught: without the request detail (3 tests fail); without the Cloudflare
  detection (2 tests fail).
- Typecheck clean. `test:expanded`: 243 of 245 pass, with the same 2 Firefox/WebKit gaps as
  above. selftest and `test:action`: all passed.

## Dashboards come from the platform environment on every run — 9 December 2026

**Why:** on the pilot the admin login failed at `https://test-admin.rewaldo.com/auth/login`.
The URL and login page were written into `qa.config.ts` when the setup pull request was made,
so after a dashboard moved, the environment on VeriQ and the repository's file disagreed, and
fixing it meant a commit to the repository. Test accounts already came from the platform on
every run; the dashboards did not.

**Change:**
- New runner endpoint `GET /api/v1/runner/environments/:id` (any CI key of the project; no
  passwords in it, `no-store`). It returns the environment's dashboards with the account
  each logs in as: its own, otherwise the first test account added. Another project's
  environment, including one in the same organization, is 404.
- `qa run` with `QA_PLATFORM_ENV` reads it before loading the config. The platform's list
  replaces the file's: current URL, login page and account. A dashboard the environment no
  longer has is dropped. What only the file can say (`selectors`, `sourceDir`, `seedRoutes`,
  `excludePaths`) is kept by name.
- The run logs "Dashboards from the platform: admin (https://…/auth/login, as …)".
- If the platform can't answer (for example a server not yet rebuilt), the run warns and uses
  the file's list. An empty list keeps the file's too. `QA_PLATFORM_WEB=false` opts out.
- The hosted runner is unchanged: it already builds its config from the environment.
- The generated config and the dashboard's Environments form say that a change there applies
  on the next run.

**Runs:**
- API `ci.test.ts`: 9/9 (new test: both CI key kinds read it, account fallback, user token
  401, unknown id 404, another org's and another project's environment 404, revoked key 401).
  Mutations caught: without the fallback; without the project filter (the same-organization
  case is what catches it, since RLS already hides other organizations).
- `test/ci-config.test.ts`: 5/5 (new: the platform's dashboards replace a stale file, keep
  the file's selectors, add/drop by name, fill defaults; an empty list keeps the file's).
  Mutations caught: dropping the file's extras; ignoring the platform list.
- `test:action`: all passed. New checks:
  - The frontend staging run is given a file with a stale URL (`127.0.0.1:9/old-web`,
    `/signin`). It still logs in and crawls the fixture dashboard from the platform's URL, and
    logs where it came from.
  - The backend PR run, against a platform without the endpoint, warns and keeps the
    config's dashboards.
- Full suites:
  - Typecheck (engine, API, runner, dashboard): clean.
  - `test:expanded`: 238/240. The 2 failures are the Firefox/WebKit tests (scripted flows in
    three engines, cross-browser): this session's sandbox has only Chromium, and downloading
    Firefox/WebKit is blocked by its network allowlist. This is an open validation gap
    unrelated to this change; the tests were not skipped.
  - selftest: all passed. API: 134/134 on PGlite and 134/134 on PostgreSQL 16. Runner: 13/13.
  - Dashboard build: passed. Dashboard e2e (platform, a11y, CI, GitHub specs): 43/43.

## Generated config with an account name that contains "-" — 7 December 2026

**Seen on the pilot's first frontend run** (the setup merge correctly tested the live code
without waiting): `qa run` stopped with exit code 2, `qa.config.ts:9:8: ERROR: Expected "}" but
found "-"`. The platform accepts account names with letters, digits, `-` and `_`, but the
generator wrote each name as a bare object key, so `staging-admin: { … }` was invalid
TypeScript. Every stack's generated config had the same problem.

**Fix:** a name that is not a plain identifier is written as a quoted key
(`"staging-admin": { … }`); its environment variables stay `QA_STAGING_ADMIN_ID/_PASS`.
A repository that already has the broken file needs that one line quoted by hand (VeriQ never
overwrites a file the repository has).

**Runs:** new `test/ci-config.test.ts` (in `test:expanded`) generates the config for each stack
(node-express, nestjs, other, web-frontend) with names `staging-admin`, `user_2`, `Owner-1`,
`merchantA` and loads it with VeriQ's own `loadConfig` in a fresh process: 4/4; without the
quoting all 4 fail. Typecheck; API github tests 7/7; dashboard e2e CI and GitHub specs 10/10;
`test:action` all passed.

## The first run tests the code that is already deployed — 7 December 2026

**Why:** after connecting, the first run came from merging the setup pull request, a push to
the staging branch, so it waited for that commit's deploy. On the pilot that deploy failed
(Cloudflare's business build), so nothing was tested although the live code had not changed.
A team adopting VeriQ wants the first run on what is live, then a run per push.

**Fix:** a new action step, "Check what the push changed" (`qa push-changes`), asks GitHub's
compare API which files the push changed (`github.event.before`…`GITHUB_SHA`, the job's token).
When they are only VeriQ's own files (the workflow file named by `GITHUB_WORKFLOW_REF`, the
`config` input, `qa-known-issues.json`), it outputs `app-changed=false`: the deploy-check wait
is skipped and a backend's wait drops `--fresh` (healthy is enough), so the job tests what is
deployed now. Any doubt counts as an app change and waits as before: a new branch (zero
`before`), an API or network error, no files or 300+ files listed, or a rename out of an app
path. The setup pull request now says that its merge runs the first check right away.

**Runs:** `test/push-changes.test.ts` 6/6; mutation checks (always "changed", or every file
counted as VeriQ's) fail it. `test:action` all passed, now running the step from the bundle
against a fake compare API (setup merge → `app-changed=false` and the message; app push →
`true`; unknown compare → `true`) and checking that both wait steps depend on its output; API
github tests 7/7 (the PR text announces the first run only with a staging job). Full suites:
typecheck of all workspaces; `test:expanded` 235 tests, 226 pass, 7 skipped, 2 fail only because
Firefox and WebKit are not installed here (unchanged); selftest all passed; API 133/133 on
PGlite and on PostgreSQL 16; runner 13/13.

The pilot confirmed the cause: its Cloudflare Workers build only when app paths change (build
watch paths), so the setup merge never got a deploy to wait for. Cloudflare creates no check run
for a Worker whose watch paths skip a build.

## The staging job's Chromium install failed on GitHub — 7 December 2026

**Seen on the pilot's first frontend staging run:** "Install Chromium" ran
`npx playwright install --with-deps chromium` and stopped with `sh: 1: playwright: not found`
(exit 127), so nothing was tested. The action installs its dependencies with a
workspace-filtered `npm ci --omit=dev -w @qa/shared --include-workspace-root`; reproduced from
the bundle, that install puts `node_modules/playwright` in place but links no
`node_modules/.bin/playwright` (only `playwright-core`), and the runner's `npx` then fails.
This machine's npm 10.9.9 still resolved it (and several global `playwright` binaries are on
its PATH), which is why `test:action` did not catch it: it never ran this step.

**Fix:** the step runs the package's own CLI, `node node_modules/playwright/cli.js install
--with-deps chromium`, which needs no bin link or npx. `test:action` now runs the step from the
bundle as installed by the action's own install step, with `--dry-run` (no download) and a
runner-like PATH (node, npm and npx only), and checks that it uses no npx or `.bin` link; with
the old command that check fails.

**Runs:** `test:action` all passed (actionlint 1.7.7 on the generated workflows);
`apps/api/test/action-bundle.test.ts` passed. Not run: the real download on GitHub's runner
(the platform serves the action, so the fix reaches CI once the server is rebuilt).

## Frontend repositories: wait for the host's deploy, then test in a browser — 4 December 2026

**Why:** the pilot connected its frontend repository first (developers push to its staging
branch all day). The generated files were backend-only: route checks on the PR, and a staging
job that waits for `/health` to report a restarted process. A frontend push never restarts
the backend at `QA_STAGING_URL`, so the job waited 20 minutes, failed before testing, and
nothing reached the dashboard.

**Deploy checks.** `qa wait-checks --checks "<names>"` (action input `wait-for-checks`, step
"Wait for the deploy checks") reads the check runs on the pushed commit with the job's token
and waits for those matching the names (comma-separated, `*` wildcards, case-insensitive):
Cloudflare Workers Builds, Vercel and Netlify post one while they deploy. Check runs of the
same workflow run are ignored (so `*staging*` never waits on the `staging` job); a name
without wildcards must appear; all matches must be finished on two polls in a row with the
same set (a second worker that starts later is not missed); a failed, cancelled or timed-out
deploy stops at once, and only skipped/neutral checks mean nothing was deployed (error). A
re-run replaces the earlier run of the same name. HTTP 401/403/404 stop at once and name the
missing `checks: read` permission; other errors are retried until the timeout, which lists
the checks that did appear.

**Frontend projects.** New stack `web-frontend` ("Frontend / web app"). The generated
`qa.config.ts` has `backend: false`, the accounts, and the dashboards of the picked
environments; suites: pr `secrets`, staging `web-crawl` + `web-a11y`, nightly adds
`lighthouse`. A verification covers one host, so a frontend can pick several environments
(one per dashboard host): the staging job becomes a matrix with one job per environment
(`QA_PLATFORM_ENV` from the matrix, a concurrency group per environment because test accounts
allow one session), each app is tagged with its environment and the config keeps only the
running job's apps; an app without its own account logs in with the first account of its own
environment, and an account name shared by two environments is listed once. The workflow
gets `checks: read`, `install-browser`, a 30-minute deploy wait and no backend hint on the PR
job. Connect accepts `environmentIds` (frontend only) and `deployChecks` (validated: letters,
digits, spaces and `: * ? . , / ( ) @ + # -`, so nothing can break out of the workflow file);
an environment without dashboards is refused before a key, secret or branch is created; no
`QA_STAGING_URL` is set. The CI tab shows checkboxes for the environments (those with
dashboards are picked by default), the deploy-check field with its validation, and what to add
when a picked environment has no dashboards.

**Secret scan without backend source.** `secrets` now needs `source` (a git checkout) instead
of `backendDir`, so `backend: false` repositories are scanned; outside a git repository it is
still skipped.

**Found while testing:** the first wording of the new input's description in `action.yml`
contained `: `, which made the whole file invalid YAML (the action would not have loaded at
all); `test:action` failed on it and it was reworded. The generated `wait-for-checks` value is
double-quoted for the same reason (`Workers Builds: …`).

**Runs:** typecheck of all workspaces; `test/deploy-checks.test.ts` 11/11 (fake GitHub,
simulated clock); `test:expanded` 229 tests, 220 pass, 7 skipped, 2 fail only because Firefox
and WebKit are not installed here (unchanged); selftest all passed; `test:action` all passed,
now also running the action's "Wait for the deploy checks" step from the bundle against a fake
GitHub (pass with one confirming poll and never on its own job; failed deploy at once; no
match times out listing the checks; a token without access names `checks: read`), the
generated frontend config through the action's Run step against the fixture dashboard
(login with platform accounts, crawl finds the planted JavaScript error, run recorded under
its environment and deployment, gate code 1; the PR suite's secret scan runs), and actionlint
1.7.7 on all four generated workflows (API full, API PR-only, frontend matrix, frontend
PR-only); API 133/133 on PGlite and on PostgreSQL 16 (frontend connect: two environments on
two hosts, refused bare environment, refused check names, API project limited to one
environment, key reads each environment's accounts); runner 13/13; dashboard build and e2e
79 passed, 1 skipped (CI tab checkboxes, check-name validation, generated files; connect sends
`environmentIds` and `deployChecks`). Mutation checks: without the own-run exclusion,
without the confirming poll, without the failed-deploy stop, or counting skipped as deployed,
`deploy-checks.test.ts` fails; with `secrets` back on `backendDir` a planted key in a
`backend: false` repository is skipped instead of found.

**Not run:** a real GitHub Actions run of the new staging job and a real Cloudflare Workers
Builds check (the check-run shape and `filter=latest` default are GitHub's documented API).

**Follow-up, same day: which account a dashboard logs in with.** The API already stored an
`account` per dashboard, but the environment form had no field for it, so every dashboard
used the first test account without saying so. The form now has **Logs in as** on each
dashboard (the environment's test accounts, or "First test account"); a new environment
explains that accounts are added on its card once it exists; an account that was deleted
shows as "(not found)"; the card says which account each dashboard uses. Runs: dashboard
e2e 80 passed, 1 skipped (new: pick an account, stored on the environment, back to the default).

**Follow-up, 7 December 2026: layout.** Screenshots of every dashboard page (1440 px, dark)
showed three settings pages squeezed into one narrow column (Account and organization
Settings centred at 760 px, Project settings at 720 px on the left half), and the
environment form's dashboard row cut the URL and the account picker ("First t…"). Settings
pages now lay their panels out in two columns that share the page width (one column below
1000 px); each dashboard of an environment is a box with its name and URL on the first line
and login page, account and Remove on the second, in a wider (760 px) dialog, stacking on a
phone. Runs: dashboard e2e 81 passed, 1 skipped (new layout test: two columns on each settings
page, one on a phone; it fails when the settings grid is put back to one column).

## The setup pull request goes into staging — 3 December 2026

**Why:** connecting a repository opened the setup pull request from and into the default
branch (`main`, production on the pilot repository), although the CI setup tab already asks
for the branch that deploys to staging. Merging it would have put the workflow straight on
production.

**Fix.** `setUp` takes the staging branch as `baseBranch`: when the repository has it, the
`veriq/setup` branch is cut from its head, the existing-file check reads that branch, and the
pull request opens into it. Without it the default branch is used, except when a staging
environment is chosen (the workflow tests pushes to that branch): then the connect call fails
with 400 "has no branch named …" before any secret, variable or branch is written, and the new
key is revoked. The response and the audit entry carry `baseBranch`; the dashboard says which
branch the pull request goes into. When that is not the default branch, the pull request text
says so and that GitHub runs the nightly schedule only from the default branch.

**Runs:** typecheck of all workspaces; API 132/132 on PGlite and on PostgreSQL 16 (the fake
GitHub now has per-branch heads and records which commit each new branch starts from; tests
cover staging present, staging missing with and without an environment, and files already on
staging); mutation checks: opening the pull request into the default branch fails 2 tests,
dropping the missing-branch error fails 1; runner 13/13; dashboard build and e2e 77 passed,
1 skipped. Not run: a real GitHub repository (the pilot's open pull request was opened by the
old code; its base can be changed on GitHub).

## The action comes from the server; an independent product — 3 December 2026

**Why:** a new customer had to know where the VeriQ GitHub Action lives (`owner/repo@ref`,
the "GitHub Action" field or the operator's `GITHUB_ACTION_REF`) before CI could work, and
that repository had to be public. The repository also still carried one pilot project's
files and names.

**The action is served by the platform.** `npm run build:action` packs `action.yml`, its run
script and the engine source into `dist/veriq-action.tgz` (deterministic; the API's Docker
image builds it in its own stage). `GET /api/v1/runner/action.tgz` serves it to a project API
key (401 without one or with a revoked key; ETag/304; 503 with the build command when the
bundle is missing). Generated workflows download it into `.veriq-action` and run
`uses: ./.veriq-action`: no repository is named, the source repository can be private, and
CI always runs the version that matches its server. The "GitHub Action" field,
`GITHUB_ACTION_REF` (config, compose files, guide) and the connect body's `actionRef` are
gone. The engine skips `.veriq-action` where it walks folders (the `secrets` fallback without
git, `flaky-tests` globs); `.veriq/` stays the flaky-tests history folder.

**Independent of any one project.** The pilot project's kit (`integrations/`) is removed. The
package is named `veriq`. README, the dashboard guide, `docs/PLUGINS.md`,
`examples/api-scenarios.yaml`, the generated config, the test-account form, `.env.qa.example`
and the deploy guides use neutral examples (`qa.example.com`, `your-org/veriq`, `userA`,
orders); history entries in this file and CORE-COMPLETION.md say "pilot project". The two
database passwords in `deploy/supabase-roles.sql` are placeholders now. The default login body
is `{ identifier, password }` and adds `device` only for accounts that set one (backends with
strict body validation no longer get an empty `device`); a set `bodyTemplate` is unchanged.

**Runs:**

| Suite | Result |
|---|---|
| Typecheck: engine, API, runner, dashboard | passed |
| API on PGlite / on PostgreSQL 16 | 132 / 132 passed (new: `action-bundle.test.ts`; GitHub tests assert the download step and that no action repository is named) |
| `test:action` | all passed; it now builds the bundle, unpacks it, installs it with the action's own "Install QA agent" step and runs every scenario from the bundle |
| Docker stage simulation | the `action-bundle` stage's file set builds a byte-identical bundle |
| `test:expanded` | 218 tests: 209 passed, 7 skipped (no database URLs, k6, MobSF), 2 failed: Firefox and WebKit are not installed here (unchanged); new `login-body.test.ts` and a `.veriq-action` skip test (mutation-checked) |
| `selftest`, runner | all passed; 13/13 |
| Dashboard e2e | 77 passed, 1 skipped (opt-in screenshots); the field is asserted absent and the workflow asserted to download the action |

**Not established here:** a real GitHub Actions run of the generated workflow against a
deployed VeriQ server (local actions by path and `RUNNER_TEMP` are standard GitHub features;
the run itself needs the deployed API). The Docker image was not built (no daemon here).

## Simpler domain verification; clearer "Open setup pull request" hint — 3 December 2026

**Why:** the Environments tab showed a DNS record first and "serve this text at …" second,
with no code, and a failed check only said "couldn't find the record or the file". On shared
hosting such as `*.onrender.com` the DNS option is impossible (only Render can add records),
and Render's free plan sleeps, so the 8-second check timed out on the first request.

**Changes (API `environments.routes.ts`, dashboard `VerifyDomain.tsx`):**

- The route is the default method: the user picks their framework (preselected from the
  project's stack: Express, NestJS, FastAPI, Django, Laravel, static file) and gets one line of
  code with their code already in it, a link to open the URL, then **Check now**.
- Shared hosting is recognised (`sharedHost`, e.g. onrender.com, vercel.app, netlify.app,
  herokuapp.com, railway.app, fly.dev…; matched at a dot boundary): the DNS option is
  replaced by a one-line explanation and DNS isn't queried.
- A failed check returns what each method found (`error.details.checks.file` / `.dns`): 404
  (route not deployed), redirect (and where to), 401/403 (behind auth), an HTML page instead
  of the code (app 404 page or SPA catch-all), different text (first 60 characters), timeout
  (sleeping server), unreachable, plain http refused; DNS: no record yet, or records without
  the value. The dashboard shows both lines.
- The file check waits up to 30 seconds (sleeping free-tier servers) and runs alongside the
  DNS lookup. `qa-verify=<code>` served by mistake is accepted too: it still proves the code.
- The proof itself is unchanged: the same token, at the same URL or TXT name.

The disabled **Open setup pull request** button was not caused by verification: the GitHub
Action field still held the example `your-org/qa-agent@v1` (the server's `GITHUB_ACTION_REF`
did not reach the dashboard). The panel now says exactly that and what to enter; the field's
hint names `GITHUB_ACTION_REF`.

**Runs:** API 130/130 on PGlite and on PostgreSQL 16 (new: every failure diagnosis, the
accepted copy slip, shared-host detection incl. a look-alike domain); dashboard e2e 77 passed,
1 skipped (opt-in screenshots); the verification e2e now checks the framework code, the DNS
alternative, both diagnoses and the final pass; typecheck clean.

**Not covered here:** the shared-host note in the browser (covered by the API test; the UI
only hides one radio button on that flag); a real onrender.com check (needs network to Render).

## Easier integration: one-file CLI, `qa setup`, auto layout, Connect GitHub repo — 2 December 2026

**Why:** putting VeriQ on a project took a dozen manual steps (paths in the config, an API
key, a secret, a variable, two files). Three levels now cut that down, without changing what
the checks do:

1. **One-file CLI:** `npm run build:cli` bundles the CLI into `dist/veriq.mjs` (esbuild);
   `bin/veriq.mjs` runs the source when present and the bundle otherwise. Help text moved
   into the code (the bundle printed its own source before).
2. **`qa setup`:** a wizard that runs `init`, asks for the staging URL, writes `.env.qa` with
   blank passwords and runs the pr suite; `--yes` for no questions.
3. **Connect GitHub repo** (API `modules/github`, `lib/github.ts`, migration `017_github.sql`,
   dashboard CI setup tab and `/github/callback`): a GitHub App the operator registers once
   (`deploy/GITHUB-APP.md`). The developer installs it, picks a repository, and VeriQ
   creates the API key, writes the Actions secret (libsodium sealed box, as GitHub requires),
   sets `QA_STAGING_URL`, and opens a pull request with the workflow and `qa.config.ts`.
   Existing files on the default branch are never overwritten; nothing lands without a merge.
   Linking needs the user's own GitHub sign-in (OAuth code), a one-time state bound to that
   user (10 minutes), and owner/admin. A failed GitHub step revokes the new key; reconnecting
   revokes the previous one; the uninstall webhook (HMAC-signed) forgets the installation.

**Linked GitHub accounts** (follow-up, same day): adding a second account was blocked because
the App was private on GitHub (a GitHub setting: Advanced → Make public; documented in
`deploy/GITHUB-APP.md`), and the dashboard had no way to remove a linked account although the
API had the endpoint. The CI setup tab now lists the linked accounts with **Manage on GitHub**
(the installation page, Enterprise-aware via `GITHUB_URL`), **Remove** (with confirmation),
**Add a GitHub account** and **Link an existing installation**. e2e covers the list, the link,
removal and the return to the first-install state; API tests 128/128 on PGlite and
PostgreSQL 16, dashboard e2e 77 passed.

**`backend.auto`** (engine, `src/core/config.ts`): the generated config for Express projects
is `backend: { dir: ".", auto: true }`. The layout, login route and body field, and the routes
public by nature are read from the source on every run (the same detection as `qa init`).
Values set in the config win; without `auto` nothing changes; a backend that can't be read is
a clear config error. The dashboard and the API share one generator (`packages/shared/src/ci.ts`).

**Root causes fixed:**

- The CI setup tab, the API key dialog and the guide used the dashboard's origin as
  `QA_PLATFORM_URL`. With the split setup (dashboard on Cloudflare, API on the Droplet) that
  address is wrong for CI; they now use the API base (`VITE_API_URL`, same origin otherwise).
- The RLS coverage test caught `github_transactions` (it has `org_id`) without row-level
  security. Instead of excluding it, it got a policy: rows are visible only to the user who
  started the link (`user_id = app_user()`), created only in their organization.
- An e2e race: the CI tab was already the expected URL before the GitHub round trip, so the
  URL assertion passed before the callback ran; the test now waits for the callback request.

**Runs:**

| Suite | Result |
|---|---|
| Typecheck: engine, API, runner, dashboard | passed |
| API tests on PGlite | 128 passed (6 new in `test/github.test.ts`) |
| API tests on real PostgreSQL 16 (owner/app roles, RLS) | 128 passed |
| `test/github.test.ts` against a local fake GitHub | App JWT verified with the public key; secret decrypted and used as a working CI key; variable; branch, files and pull request; reconnect revokes the old key; existing files skipped; archived/unshared repo, unlinked installation, bad branch, developer role, replayed/expired/foreign state refused with no stray keys; webhook signature; disabled server explains itself |
| Engine `test/init-project.test.ts` | 9 passed (new: `backend.auto` on a CommonJS app, values set win, no `auto` unchanged, unreadable backend errors) |
| Dashboard e2e | 77 passed, 1 skipped (screenshot capture, opt-in); new `e2e/github.spec.ts`: hidden when disabled, full install → callback → pull request → disconnect flow, missing OAuth code explained, axe clean |
| `selftest`, `test:action` | all passed; the generated auto config finds the fixture's 22 routes |
| `test:expanded` | 215 tests: 206 passed, 7 skipped (no PostgreSQL/MySQL/MongoDB URLs in that run, k6 and MobSF prerequisites), 2 failed (Firefox and WebKit cannot be installed here, unchanged); `db-checks` rerun on PostgreSQL 16: 5 passed, MySQL skipped |
| Runner | 13 passed |
| Production check | `npm ci --omit=dev` as in the Dockerfile, migrations as the owner, API booted with `NODE_ENV=production` and a GitHub App config on PostgreSQL 16; signed webhook handled as `qa_app` |
| Self-audit (route-auth on this API) | 129 routes; the only findings are the 7 existing UAT info notes; the signed webhook is listed as public like the billing webhook |

Mutation check: removing the key revocation after a failed GitHub step made the "no stray
keys" test fail; restored.

**Not established here (validation gaps):** no real GitHub App was connected (needs the
operator's registration and secrets); GitHub's `workflows` permission is documented but not
exercised by the fake; the Docker image was not built (no Docker daemon in this sandbox; the
production install was simulated with the Dockerfile's own command); Firefox/WebKit as before.
`npm audit --omit=dev` now reports 6 advisories in existing dependencies (ws via
socket.io-client, minimatch, glob, fast-xml-parser), none from the new `libsodium-wrappers`;
they were not changed in this step.

## Generic product and `qa init` — 23 November 2026

**Why:** the root `qa.config.ts`, `seed/seed-ci.ts`, `workflows/backend-qa-agent.yml` and
`known-issues.json` were the pilot project's, so the repository looked like it was testing one project.
They moved to a project-specific kit, since removed from this repository (`qa.local.config.ts`, `seed-ci.ts`,
`qa-without-platform.yml`, `known-issues.json`, `.env.qa.example`); paths inside them were
adjusted to their new folder. The root `.env.qa.example` now lists generic names only.

**Self-test report "Gate failed":** this is the intended result. `test/fixture-api` has
planted bugs and the workflow asserts that the gate fails (`exit-code` 1). The report title
now says so: "VeriQ self-test: planted bugs (the gate must fail)".

**`qa init`** (new, `src/core/init-project.ts`, `test/init-project.test.ts`, 5 tests):

| Check | Result |
|---|---|
| CommonJS app (`require`, routes declared in the index, mounted `require("./x")`) | 7 routes, each found once; login body field `username` taken from the handler |
| Fixture backend: generated config loaded and run | `POST /admin/create-admin` still reported critical, the open export reported |
| Existing `.env.qa.example`, second `init`, CRLF `.gitignore` | file kept, config not overwritten (exit 2), one `.gitignore` addition in the file's own line endings |
| No backend | OpenAPI starter; `--backend-dir` with `--openapi` exits 2; placeholder action gets a CHECK comment |
| pilot backend (`ac766c4`) | 202 routes, 9 roles, 13 routes public by nature; `create-admin` and exports left in the review list; generated config ran with 176 findings, 17 blocking |

Mutation check: accepting every open route as public, removing `require()` resolution, and
overwriting existing files each made the init tests fail (2, 2 and 1 failures); the code was
restored and the hashes compared.

**Root causes fixed during development:** the first `init` accepted every unauthenticated
route as public, which would have hidden critical findings (now only login, health,
webhooks and similar are accepted); the generated config skipped the MongoDB and log checks
because they need a `pluginSettings` entry (added); discovery missed CommonJS apps (added).

**Runs:**

| Suite | Result |
|---|---|
| Engine typecheck and workspaces | passed |
| `test:expanded` with real PostgreSQL 16, MariaDB 10.11 and MongoDB 8.3.7 | 211 tests: 207 passed, 2 skipped (k6 and MobSF prerequisites), 2 failed (Firefox and WebKit cannot be installed in this sandbox, unchanged; the download is blocked) |
| `selftest`, `test:action` | all checks passed |
| `runner:test` | 13 passed |
| API on PGlite and on real PostgreSQL (RLS roles) | 122 passed each |
| Clean `npm ci` from the user's `package-lock.json`, then typecheck, `test:action`, `selftest`, init tests | all passed |

Dashboard code was not changed in this round.

## CI typecheck fix: optional MySQL driver — 23 November 2026

GitHub's self-test failed at `npm run typecheck`: `test/db-checks.test.ts` imported
`mysql2/promise` by name. `mysql2` is optional and is not in `package.json`; the engine loads
it with a computed name in `src/core/db.ts`. The sandbox had it installed without saving
(for the real-server test), which hid the error. The test now loads it the same way as the
engine.

This time the fix was checked the way CI runs it. The repository was copied without
`node_modules`, installed with `npm ci` from the user's own `package-lock.json` (no `mysql2`,
no `mongoose`), then the engine, API, runner and dashboard typechecks, the GitHub Action
simulation and the self-test were run: all passed. With a real MariaDB server the MySQL test
still passes (6 of 6); without one it is skipped as before.

## Live pilot acceptance, scenario lint, Newman reports and UAT evidence — 19 November 2026

### How the live run was set up

The pilot backend (a pilot repository, commit `ac766c4`) was built with
`npm run build` and started twice (ports 5004 and 5005, one Redis), on MongoDB 8.3.7 started
as a single-node replica set. MongoDB came from the conda-forge package (a package
registry); Docker Hub is blocked here. VeriQ's CI seed (now (a project-specific kit, since removed from this repository)) created the QA accounts
(now with an active customer subscription, which checkout requires), with the environment
values from (a project-specific kit, since removed from this repository). All data was local and thrown away; nothing was
sent outside the sandbox. This session's work before a pause had already made this setup;
it was not written to F: or documented then, so every result below was produced again in
this round with the current code.

### Results on the real backend

| Check | Result |
|---|---|
| PR suite ((a project-specific kit, since removed from this repository), 12 checks, 539 requests) | Gate failed: 11 critical, 18 high, 66 medium, 7 low |
| api-auth | 4 routes answer without a token (the 3 report exports, `GET /tier/merchant/:userId`) |
| api-scenarios (13 pilot scenarios) | 4 passed, 9 failed (below) |
| scenario-lint | 0 problems: every scenario path, account and variable matches the backend |
| db-checks (10 rules) | 0 findings on the seeded data |
| tenant-isolation | Merchant B can read merchant A's promotion through `GET /promo-merchant/:id`, a route without auth; the team must say whether promotion details are public |
| socket-fanout | `salesActivation` reaches every connected user (`io.emit`); a test notification reached no socket; 4 sockets of one user stay open (cap 3) |
| api-smoke | 2 routes return 500 (`/merchant/customer-chart-week`, and the business-customer export without dates) |
| health-cors | The look-alike origin probes were all refused; a refused origin returns 500 (low) |
| injection-probes (3 cases, 36 requests) | No injection; an operator object in the customer search causes a 500 (medium) |
| mongo-indexes live (27 collections, 220 query plans) | 31 findings, 2 high: the unique `email` and `phone` indexes cannot be built |

Failed scenarios, each checked against the code:

1. A customer can open `GET /usermanagement/merchants/all-users` (200, expected 403).
2. Sign-up accepts `verified`, `subscription` and points from the body: the account logs in
   without verification, and the database holds `verified: true`, `subscription: active`
   and 99999 points for it.
3. `POST /user/create-admin` without a token creates a verified `SUPER_ADMIN` (seen in the
   database).
4. Merchant B can change merchant A's promotion (`findByIdAndUpdate` by id only). From the
   code, delete and toggle have the same gap, and so do tier update and delete.
5. An expired promotion is applied at checkout: checkout checks `expiryDate`, which
   promotions never set (they store `endDate`), and no job marks promotions expired.
6. to 8. A promotion is accepted with its end before its start, a 150% discount and a
   negative value.
9. Adding a VIP-only promotion as a new customer returns 500 instead of a client error.

The index finding was confirmed directly: `users` has no `email` or `phone` index, and
creating `{ email: 1 }` unique with `partialFilterExpression: { email: { $exists: true,
$ne: null } }` fails with "CannotCreateIndex". Mongoose only logs this at boot.

### VeriQ changes in this round

1. **`scenario-lint`** (new static plugin, 54 in total): checks scenario files against the
   discovered routes without a target. It reports unknown paths and methods, unknown
   accounts, variables used before they are defined, success expected from a route the
   account may not call, and bodies missing fields the route's validation requires.
   Refusal expectations are not questioned. Extra body fields are not reported, because
   zod strips unknown keys; an early version did report them, and the fixture showed that
   to be a false positive. A template on a `:param` is preferred over a literal route.
2. **Newman (Postman) JUnit**: Newman names assertions the same in every request. One
   pass and one failure under the same name were read as one test, so they merged in
   `test-results` and looked flaky in `flaky-tests`. When a name appears in more than one
   suite, the suite name is now put in front. Unique names, and repeats inside one suite,
   are unchanged, so existing history keeps matching.
3. **UAT automated evidence** (finished from the earlier work): scenario outcomes are
   uploaded per run (migration `016_run_cases.sql`, row-level security). A criterion
   linked to a scenario shows its latest result and can attach that run. New: `GET
   …/uat/scenarios` lists the project's scenario names with their latest result (optional
   tag filter). The criterion form suggests them.
4. **`mongo-indexes`** (from the earlier work): "Index can never be built" for unsupported
   `partialFilterExpression` operators (static), and "Declared index is missing from the
   database" (live).
5. **`injection-probes`**: a 500 on operator input is now titled "Operator input causes a
   server error". The earlier wording claimed the input reaches the database, which cannot
   be seen from outside: the pilot project's sanitizer strips the `$` key and a string method then
   fails.
6. Pilot pack: (a project-specific kit, since removed from this repository) (13 scenarios) and
   `qa-db-checks/` (10 rules), wired into the PR suite with `scenario-lint`. The
   socket test paths were corrected (`/notifications/…`, as the backend mounts them).

Tests added: `test/scenario-lint.test.ts` (5), `test/junit-newman.test.ts` (3), the
scenario-list part of the UAT API test (with access checks), and a dashboard browser test
with an axe check: pick a scenario, see its latest result, and attach the run. Mutation
check: 12 deliberate faults. 11 were caught; the twelfth exposed redundant code in
scenario-lint, which was removed.

### Suites

| Suite | Result |
|---|---|
| Engine, API, runner and dashboard typechecks | Passed |
| `test:expanded` with real PostgreSQL 16, MariaDB 10.11 and MongoDB 8.3.7 | 206 tests: 202 passed, 2 skipped (k6 and MobSF prerequisites), 2 failed (Firefox and WebKit cannot be installed in this sandbox, unchanged) |
| MongoDB live tests (db-checks, scenario database steps, mongo-indexes live) | 3 passed |
| Self-test / GitHub Action simulation | All checks passed |
| Hosted runner | 13 passed |
| API on PGlite, and on PostgreSQL with the `qa_app` role and RLS | 122 passed each |
| Dashboard build | Passed (bundle-size warning unchanged) |
| Dashboard browser tests | 71 passed, 1 skipped (optional screen capture) |

### Not established

- The deployed staging: the run above used the repository's 23 October commit on a local
  throwaway database, not the team's current code or environment.
- Windows: the full suite has not been run on the user's machine in this round.
- MobSF and the recorder session (Chunks 2 and 3) are unchanged.

## Real-project acceptance, static part (pilot backend) — 19 November 2026

Target: a public pilot backend repository (a pilot repository, commit
`ac766c4`, 23 October 2026), cloned read-only into the sandbox. Its dependencies were
installed with `--ignore-scripts`; its `package-lock.json` was restored afterwards. No
deployment, staging URL, account or database was used, so only checks that read source,
configuration and the lockfile ran. Nothing was sent to a third party.

Checks run and how each result was verified by hand:

| Check | Result | Verification |
|---|---|---|
| route discovery | 202 routes, 25 request schemas | Compared with `src/app/routes/index.ts` and module routers |
| route-auth | 24 findings, 4 critical | All 4 critical confirmed in source (below); sampled role and duplicate-route findings confirmed |
| env-drift | 36 findings | `DATABASE_URL` vs `MONGODB_URI`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `REDIS_URL` confirmed |
| secrets | 0 | Independent pattern search found only `.env.example` placeholders |
| deps | 22 packages (2 critical, 14 high, 17 moderate advisories) | Matches `npm audit`; every advisory has a fix |
| validation-coverage | 59 routes | Sampled routes have no `validateRequest`; the unused `validateFormData` helper is not counted |
| code-quality | 0 | `tsc --noEmit` and `eslint src` run directly: 0 errors, 0 warnings |
| mongo-indexes | 33 findings (24 query shapes, 9 redundant indexes) | Sampled shapes (`User { fcmToken }`, `Token { token }`) have no index; `AdminTier { admin: 1 }` is a prefix of a compound index |
| log-hygiene | 0 | The winston format prints only the message, so logged error objects are not written |
| sast (Semgrep 1.185.0) | 20 matches | Rules from the public semgrep-rules repository (registry blocked here); the two regular-expression findings are real (below) |

No false positive was found among the verified findings.

### VeriQ problems found by this run, and the fixes

1. **Findings silently dropped (high).** Triage removed every finding whose fingerprint
   (plugin, title, target with numbers ignored) matched an earlier one, even when the
   problem was different. On the pilot project, 14 of 33 missing-index findings (10 shapes of
   `User` became one) and 10 of 20 Semgrep matches (line numbers are ignored) disappeared
   without a trace. The same would happen to two new required parameters of one API
   operation, or to parameterised tests named `case 1` and `case 2`.
   - A finding may now carry a `key`, its exact identity, which is added to the
     fingerprint. Findings without a key keep exactly the fingerprint they had.
   - `mongo-indexes` targets are now the model plus the query shape or index
     (`User { fcmToken }`). `sast`/`container-iac` key on rule, file and position (or a
     real scanner hash), `api-contract` on title and detail, and `test-results` and
     `flaky-tests` on the exact test name.
   - Triage still drops exact repeats. A different finding that shares a fingerprint is
     merged into the kept one and listed in its detail, and the kept finding takes the
     worst severity and stays blocking if any occurrence is, so a merge can never weaken
     the gate.
   - One-time effect: the fingerprints of those five plugins change, so their known
     issues need `qa run --baseline` again, and on the platform their old issues close
     and new ones open once.
2. **Pull-request scanner runs reported nothing (high).** SARIF locations were compared
   as raw text with changed files, which are relative to the backend folder. Semgrep and
   Trivy write absolute paths when VeriQ runs them, so with `--changed-from` every match
   was filtered out. Absolute paths, `file://` URIs and paths relative to the configuration
   or backend folder are now all resolved. Targets are shown relative to the backend, not
   as a local machine path.
3. **One long finding could make the whole upload fail (medium, latent).** The engine
   accepts details of up to 20 000 characters, but the platform accepts 5 000 (titles and
   targets 500, reasons 2 000) and rejects the entire run otherwise. Uploads now shorten
   longer text with a marker pointing to `report.json`, and leave out the engine-only
   `key`.
4. **CORS bypass not detected (miss).** The pilot project trusts any `*.vercel.app` origin that
   contains `<project>-admin` or `<project>-business`, with credentials. `health-cors` only
   probed one unrelated origin, so this could not be found. It now also probes, from each
   configured dashboard origin, an attacker-ownable look-alike (`https://app.example.com.qa-evil-origin.example`
   and `https://qa-evilapp.example.com`), the `http://` version of an `https://` origin, and
   the `null` origin. Ports in host names, IP addresses, single-label hosts and origins the
   project allows on purpose are not probed. Credentials decide high or medium.

Tests added: `test/triage.test.ts` (6) and `test/cors-probes.test.ts` (6). The CORS tests run
real HTTP servers, including one with the pilot project's callback copied verbatim, one with an exact
allow-list (no findings) and ones with `startsWith`, an unanchored pattern and `null`. Two
`mongo-indexes` tests now assert the per-shape targets and that every finding survives triage.
Mutation check: 17 deliberate faults (probes disabled, no look-alike filter, severity ignoring
credentials, allowed origins not removed, ports ignored, 500 finding dropped, old changed-file
comparison, no scanner key, absolute display, no worst severity, merged flaky finding, key
ignored, reason or key in uploads, no keys in api-contract/test-results): all 17 caught.

### Results after the fixes

| Suite | Result |
|---|---|
| Engine, API, runner and dashboard typechecks | Passed |
| `test:expanded` with `QA_TEST_PG_URL` and `QA_TEST_MYSQL_URL` | 194 tests: 190 passed, 2 skipped (k6 and MobSF prerequisites), 2 failed (Firefox and WebKit cannot be installed in this sandbox, unchanged) |
| Self-test | All checks passed |
| GitHub Action simulation | All checks passed |
| Hosted runner | 13 passed |
| API on PGlite, and on PostgreSQL 16 with the `qa_app` role and RLS | 121 passed each |
| Pilot static run after the fixes | 174 findings (all present), 12 blocking, exit code 1; Semgrep 20 of 20 |

The dashboard was not changed in this round, so its build and browser tests were not rerun.

### Not established by this run

- Live checks (API authorization, tenant isolation, CORS, sockets, dashboards, flows)
  need a running pilot deployment with QA accounts. The new CORS probes were tested
  against the pilot project's callback in a local server, not against its deployment.
- The repository copy is from 23 October 2026; the team's current code may differ.
- MongoDB live analysis is still unvalidated (no server available here).
- Not detected by VeriQ, found by hand: `package-lock.json` is out of sync with
  `package.json` (`npm ci` fails), hidden because the Dockerfile and CI use `npm install`.
  Checking this needs a full semver resolver, which VeriQ does not have without a new
  dependency. Also by hand: morgan logs full URLs including payment-callback query
  parameters (low).

## Database checks, injection probes and UAT sign-off — 19 November 2026

Engine, API and runner typechecks and the dashboard build passed.

Test servers used in this Linux sandbox: PostgreSQL 16.15 (installed in the image, started
for the run), MariaDB 10.11.14 (installed with apt for the run), the `mysql2` driver
installed without changing `package.json` or `package-lock.json`, and embedded PostgreSQL
(PGlite). No MongoDB server could be obtained (not in the Ubuntu archive, download site
blocked, no Docker daemon).

`test/db-checks.test.ts`: **6 passed** with `QA_TEST_PG_URL` and `QA_TEST_MYSQL_URL` set
(without them, the two real-server tests are reported as skipped).
- **Same rules on all three engines** (embedded PostgreSQL, real PostgreSQL, real
  MariaDB): one orphan promotion, a case-insensitive duplicate email and an
  expired-but-active promotion are found with sample ids. Emails in samples are
  redacted. A missing table is reported as "could not run". A write hidden in a
  function is refused by the database's READ ONLY transaction, and the audit table
  stays empty.
- **Server time limits:** `pg_sleep(5)` is stopped by PostgreSQL's statement timeout
  and `SLEEP(5)` by MariaDB's limit, both within 4 seconds.
- **Passwords:** a wrong password is reported without showing it.
- **Row limit:** 10 005 rows are read as "10000 or more".
- **Validation before any query:** data-changing CTEs, multiple statements,
  comments, `SELECT … INTO`, templates inside SQL, `UPDATE`, `FOR UPDATE`, MongoDB
  fields for SQL and the reverse, `$out`, and duplicate names are all rejected, while
  literals and `replace()` are accepted.
- **MongoDB helpers:** forbidden stages and operators, Extended JSON to BSON, BSON
  to plain values, and a connection error without the password.

API scenarios with database steps: **9 passed**. A title returned by the fixture API is
checked against the stored row, the stored id is used in the next request, and a
missing row fails the step. A db step without a database setting, and a `DELETE`
query, are configuration errors. The database is unchanged afterwards.

Found by the real servers:
1. node-postgres returns `bigint` (for example `COUNT(*)`) as text, so `equals: 3`
   failed on real PostgreSQL but not on PGlite. Safe integers are now numbers, as with
   MySQL and PGlite.
2. `FOR UPDATE` was rejected with the less clear "UPDATE is not allowed"; the row-lock
   check now runs first.

`test/injection-probes.test.ts`: **6 passed**, against a test API (`test/injection-api.ts`)
whose SQL routes run real PostgreSQL queries built by string concatenation, next to
parameterised twins. Its NoSQL routes evaluate MongoDB-style operators the way an
unvalidated `findOne(req.body)` would; this is a simulation, since no MongoDB server was
available.
- **NoSQL:** an operator login bypass and a widened search are found (critical). A
  safe twin is quiet. A crash on operator input is reported as medium.
- **SQL:** a boolean bypass on a login and a search, an exposed syntax error, and a
  blind route by time delay (only with `timeBased`) are found. A parameterised route
  is quiet.
- **Safety:** no stacked or data-changing SQL is sent, and table counts are
  unchanged.
- **No false positives:** a flaky endpoint and an endpoint that treats any quote as a
  wildcard are not reported.
- **Inconclusive cases:** a control that is already "successful", or one refused for
  an account, is inconclusive. If every case is inconclusive, the check errors.
- **Gating:** the check is skipped outside a disposable environment.

Found by the tests:
1. A 401 control was treated as "the account does not work", so login bypasses (whose
   control is a normal 401) were never tested. The rule now applies only to cases run
   with an account.
2. The SQL Server `'; WAITFOR DELAY` payload was a stacked statement, contradicting the
   "no stacked statements" rule; it was removed and the docs say SQL Server time checks
   are not included.

UAT, API `apps/api/test/uat.test.ts`: **3 passed** on PGlite and on real PostgreSQL with
production roles (`qa_owner` migrations, API as `qa_app` with RLS). The full API suite
(**121**, including the isolation test that every org table has RLS) passed on both.
- **Release lifecycle:**
  - create with criteria;
  - a case-insensitive duplicate name is refused;
  - a failed result needs a note;
  - evidence must be a run of the same project;
  - developers cannot decide, and sign-off is refused (422) while a criterion is
    not passed;
  - an admin signs off.
- **Lock:** five kinds of change are refused with `release_locked`; reopening needs a
  reason; rejecting needs a reason.
- **Audit:** events are recorded for every step.
- **Report:** JSON and Markdown, with `|` and newlines escaped.
- **Access:** non-members get 404, as does a client-scoped member reaching another
  client's project, a release id under another project, and a release from another
  org. Viewers read only, and malformed ids get 404.

UAT, dashboard `e2e/uat.spec.ts`: **3 passed**, served with the production CSP.
- **Release flow:** create a release from the Acceptance tab (blank lines trimmed),
  record a pass with an evidence run and a failure with a required note; sign-off
  stays disabled until everything passed; then sign off.
- **Lock:** the forms disappear after the decision.
- **Report download:** `uat-v2-3-promotions.md` with the decision and rows.
- **Reopen and viewers:** reopening works, and a viewer sees results but no
  record/decide controls.
- **Accessibility:** axe (WCAG 2 A/AA) found no problems on the list, the
  new-release dialog, the release page and the sign-off dialog, and the browser
  logged no errors.

Mutation checks, each made a test fail and was restored:
- **Database checks (11):** PostgreSQL and MySQL not read-only, bigint as text, no
  keyword check, comments allowed, MongoDB writes allowed, truncation hidden, no
  default "no rows", unredacted samples, no default for db steps, db params not
  interpolated.
- **Database timeout:** removing the per-query PostgreSQL statement timeout alone did
  not fail a test, because the client sets the same limit for the connection. Removing
  both failed the timeout test, so the two layers are redundant, not untested.
- **Injection probes (11):** no repeat confirmation, no FALSE check, accepted control
  not inconclusive, account 401 ignored, any 401 inconclusive, no error-based, no
  time-based, query operators flattened, runs outside disposable environments, all
  inconclusive passing, crashes ignored.
- **UAT (9):** sign-off with open criteria, decided release editable, failed without
  note, foreign evidence run, reject without reason, developers deciding, unescaped
  Markdown, a release from another project, no RLS policy.

Full results in this Linux sandbox:
- **Engine suite:** `test:expanded` with the real database flags: 182 tests, 178
  passed, 2 skipped (k6/MobSF prerequisites), 2 failed only because Firefox and
  WebKit cannot be installed here.
- **Other suites:** selftest, `test:action`, runner (13/13), API (121/121 on PGlite
  and on real PostgreSQL) and dashboard e2e (70 passed, 1 skipped screenshot capture)
  passed.
- **Count test:** changed from 51 to 53 because two checks were added.
- **Still pending:** a Windows run and MongoDB acceptance.

## API scenarios — 18 November 2026

Engine, API and runner typechecks passed. New `test/api-scenarios.test.ts`: **8 passed**,
run against the repository's fixture backend (an Express API laid out like a typical Express backend, with
planted defects) started for the test, using the real HTTP client and QA-account login.
Covered:
- read scenarios passing: status, time, headers, every/some, schema with an `objectid`
  format, saved variables;
- a planted tenant leak found (merchant B reads merchant A's promotion), with a critical
  finding naming step 2, HTTP 200 and a curl command without the token;
- snapshots: "not recorded" (blocking), recorded with `--baseline` (ignored fields
  removed), matched, then a changed value reported by path;
- the JSON and JUnit reports, with the JUnit read back by VeriQ's own parser;
- writing scenarios skipped outside a disposable environment, and inside one the
  planted "create is not persisted" defect caught at the read-back step;
- cleanup run after the failure, with a cleanup step whose variable was never saved
  skipped;
- tags from settings, `excludeTags` and `QA_SCENARIO_TAGS`, and no matching tag
  reported as skipped;
- time limits, query strings from `QA_*` variables, unknown variables, non-`QA_`
  variables refused, and an unreachable target;
- a step without expectations must return 2xx, later steps are not sent, and a path
  variable cannot add segments;
- configuration errors naming the file (invalid YAML, an unquoted `$.data[0]` with a
  hint, duplicate names, assertions without an operator, `$ref`, absolute URLs, unknown
  fields, invalid regex), plus JSON scenario files;
- JSON path, assertion, schema-subset and snapshot helpers.

Found and fixed while testing:
1. Pre-existing: the shared JUnit parser did not decode XML entities, so a test called
   "doesn't crash" was reported as "doesn&apos;t crash", and reporters writing
   `&#39;` instead would split one test into two identities in the flaky-test history.
   The 5 predefined entities and numeric references are now decoded; unknown entities
   and invalid references stay as written (entity expansion stays off, DOCTYPE is still
   refused). Test added to `flaky-tests`.
2. A step that already failed also produced "snapshot not recorded"; snapshot handling
   now runs only for steps without other failures.
3. "No JUnit file matches" was shown for scenario and log files; the message now names
   the kind of file.
4. In YAML flow style, `{ id: $.data[0].id }` is a syntax error; the error now says to
   quote such paths, and the docs and starter file show it.

Mutation checks, each made a test fail and was restored (18): writes without a
disposable environment, no cleanup after failure, continuing after a failed step, path
values not encoded, templates always strings, snapshots not compared, missing snapshots
silent, any environment variable allowed, no default 2xx, saved values ignored, no JUnit
escaping, `QA_SCENARIO_TAGS` ignored, inherited properties reachable, additional
properties ignored, secrets printed, unknown schema keywords accepted, ignore paths not
applied, snapshot noise on failed steps.

CLI with the starter file `examples/api-scenarios.yaml` on the fixture: read-only run 2
passed, 1 failed (tenant leak, critical), 2 writing scenarios skipped, exit 1; disposable
run also caught the unpersisted create, exit 1; `QA_SCENARIO_TAGS=smoke` ran the 2 smoke
scenarios, both passed, exit 0.

Full results in this Linux sandbox: `test:expanded` 169 tests, 165 passed, 2 skipped
(k6/MobSF prerequisites), 2 failed only because Firefox and WebKit cannot be installed
here; selftest, `test:action`, API (118/118), runner (13/13) and the dashboard build
passed. The registered-check count test changed from 50 to 51 because a check was added.

## Functionality audit — 18 November 2026

Scope: the target health check, every plugin's declared prerequisites against what it
actually uses, every CLI command, the dashboard build, end-to-end tests and dogfood
crawl, and VeriQ's own checks run on VeriQ's code. Fixes, each with a test:

1. Static-only runs failed when the API was down. The CLI health-checked the target
   whenever a URL was configured, so `--only code-quality` exited 3 if the API was
   unreachable. It now checks the target only when a selected check that will run talks
   to it (`targetNeeded` in the runner). Plugins declare this: by default, the `baseUrl`
   need or a non-static layer. `log-hygiene` (canary only), `load-stress` (k6 execution
   only) and `i18n-rtl` (RTL pages only) depend on their settings, and `tls-dns-mail`
   and `post-deploy-errors` never call the API. `test/target-health.test.ts` covers
   the decision and the real CLI with the target down: static checks are judged on
   their findings, and `health-cors` still exits 3.
2. `load-stress` with k6 execution and no target URL errored. It is now skipped with
   the same prerequisite message as other checks.
3. Route discovery stopped every run. A project whose backend is not Express-shaped
   could not run `--only secrets`. Discovery errors now stop a run only when a selected
   check reads routes (live checks, OpenAPI users, `route-auth`, `validation-coverage`).
   Checked on VeriQ's own repository: `secrets` ran with a warning, and `route-auth`
   still failed with the discovery error.
4. Errors thrown by synchronous CLI commands crashed with a stack trace and exit 1
   instead of `qa: message` and exit 2 (for example `uptime-export --file ../x.jsonl`).
   Every command now goes through the same error path. The uptime test asserts exit 2,
   the message and no stack trace.
5. `uptime-export` with a mistyped file printed an empty history. It now errors.
   `wait-for --timeout abc` returned "timed out" immediately; the value is now
   validated.
6. The dashboard's production Content-Security-Policy made the browser report an error
   on every page. Zod probes `new Function("")` (caught, but browsers still report the
   CSP violation). Found because `vite preview` now sends the same security headers as
   the Cloudflare `_headers` file (one shared definition), so the dogfood crawl and the
   e2e tests run under the production CSP. The dogfood crawl then reported the error
   on all 19 pages and six e2e tests failed on their "no browser errors" check. Fix:
   `@qa/shared/browser`, imported first by the dashboard, turns off Zod's compilation
   (validation results are unchanged), so the probe never runs. Afterwards: dogfood 0
   findings (no missing security headers either), e2e 67 passed, 1 skipped (the
   screenshot capture, which runs only with `SCREENSHOTS=1`). The generated `_headers`
   file is byte-for-byte unchanged.
7. `log-hygiene` and the Mongoose discovery skipped `.tsx`/`.jsx` files. Run on the
   dashboard, they read 7 of 51 files. Both now parse TSX/JSX in the right mode. A test
   puts a logging call after JSX, which a wrong parser mode misreads; the mutation test
   for that case fails as intended.
8. A false positive found by running `log-hygiene` on VeriQ: `console.log("::add-mask::"
   + secret)` registers a value for masking in GitHub Actions and is not a log line. It is
   no longer reported, with a test.

VeriQ checked by its own checks: `log-hygiene` source scan of the API, runner, engine and
dashboard found no leaks. `secrets` on the repository found only deliberate test-fixture
passwords in test files. Lighthouse, ZAP baseline, crawl and accessibility on the
dashboard: 0 findings.

CLI commands exercised: `help`, an unknown command (exit 2), `plugins` (50 listed),
`discover`, `wait-for`, `init` in an empty folder, `uptime-export`, `run` with an unknown
plugin, an unknown suite and a missing config (all exit 2 with a message), `record` and
`flow-import` without arguments.

Remaining warning, not a functional fault: the dashboard bundle is 587 kB (Vite
suggests code splitting).

Results in this Linux sandbox: engine suite 160 tests, 156 passed, 2 skipped (k6/MobSF
prerequisites), 2 failed only because Firefox and WebKit cannot be installed here.
Selftest, `test:action`, API (118/118), runner (13/13), the dashboard build and the
dashboard e2e tests (67 passed, 1 skipped) passed. Because `test:all` chains its steps with `&&`, it stops at those two browser failures
here, so the later steps were run one by one. A Windows run is still pending.

## MongoDB index check and log hygiene — 18 November 2026

Engine, API and runner typechecks passed.

`test/mongo-indexes.test.ts`: **6 passed**, on a backend fixture laid out like a typical Express backend
modules (a `User` model with field, nested, array, text and compound indexes; a
`Promotion` model exported as `mongoose.models.X || mongoose.model(...)`; a `Category`
model with an inline schema and a custom collection; a service importing them, one
under another name). Covered: discovered models, indexes and collection names; 13
analysed queries, 2 dynamic, 1 unfiltered and 1 `$text` counted rather than guessed;
test files and `node_modules` ignored; eight unindexed shapes reported once each with
locations (including an `$or` branch, `countDocuments` through a renamed import,
`updateMany`, `distinct`, the first `$match` of `aggregate`, and a sort-only query); no
report for indexed fields; one duplicate and one redundant index; `knownIndexes`,
`ignoreModels`, an unknown model in `knownIndexes`, no backend; live-mode settings, and a
real driver connection to a closed port whose error does not contain the password;
plans in classic, slot-based and aggregate explain shapes; `$indexStats` (excluding
`_id`, unique, TTL and recently restarted); profiler grouping without filter values;
probe queries; settings validation.

Checked against real Mongoose 8.24.10 (installed only for this comparison): the fixture
models loaded in Mongoose produce exactly the indexes, options and collection names the
static discovery reports, and Mongoose itself warns about the duplicate `email` index
the check reports. The collection-name rules match `mongoose.pluralize()` on 37 names;
the test keeps that recorded table. My first expectation (`Leaf` → `leaves`) was wrong:
Mongoose uses `leafs`.

Not validated: the live mode against a real MongoDB server. No server can be started
here (no MongoDB binary, the download site is blocked, no Docker daemon) and none was
reachable from the connected computer's sandbox. Live acceptance against the
project's local or staging database is an open gap.

`test/log-hygiene.test.ts`: **5 passed**. Source: nine leaking logging calls found
(`logger`, `errorLogger`, `console`, `this.logger`, morgan with `:req[authorization]`)
and six safe ones not reported. Log output: password, token, header, JWT, key, database
URL, card, email, phone and ID rules by line on realistic lines, masked values and a
"invalid password: …" message not reported, and no value from the log appearing in any
finding; PII toggles and ignored domains. Canary against a local HTTP server writing a
real log file: a leaking API (critical finding with the field name), a safe API (pass),
a silent log (error), a log rotated during the request (read from the start), and no
canary outside a disposable environment while other parts still run.

Bug found by a test: the email rule matched `Pa55word@db.internal` inside
`mongodb://app:Pa55word@db.internal`, so a database password was counted as an email
(it is already reported as a database URL with a password). Matches inside a URL's
`//user:pass@host` part are no longer emails.

Design fix before testing: an unquoted value after `:` would have made "Invalid
password: user not found" a password hit. Unquoted values count only as `key=value`;
`:` needs a quoted value (or a number after a quoted JSON key).

Mutation checks, each made a test fail and was restored: mongo (14) — any index field
instead of the first, text indexes usable, spreads not dynamic, `$or` branches merged,
nested paths dropped, unique/sparse/partial redundancy, scanning `node_modules`/tests,
reporting unique/TTL as unused, ignoring the observation time, no URI scrubbing,
keeping profiler values, never detecting COLLSCAN, a dropped plural rule; log hygiene
(12) — silent logs passing, ignoring log rotation, reporting masked values, unquoted
`:` values, no Luhn check, URL credentials as emails, descending into any call,
flagging literal values, any object as a logger, canary without a disposable
environment, passing when nothing ran, ignoring the line offset. One mutation (always
reading the whole log after the canary) is equivalent: the canary is new each run, so
older lines cannot contain it.

CLI on the repository's fixture backend: `log-hygiene` passed (it only logs its port)
and `mongo-indexes` was skipped ("No Mongoose models found in 19 source file(s)"), not
passed.

Shared code changed: `secrets` exports its rules, the route discovery exports its import
resolver, and the Mongoose discovery exports its source-file walker; selftest, which
covers `secrets`, passed.

Full results in this Linux sandbox: `test:expanded` 158 tests, 154 passed, 2 skipped
(k6/MobSF prerequisites), 2 failed only because Firefox and WebKit cannot be installed
here; selftest, `test:action`, runner (13/13) and API (118/118) passed. The
registered-check count test changed from 48 to 50 because two checks were added. A
Windows run of the full suite is still pending.

## Flaky-test detection — 18 November 2026

Engine, API and runner typechecks passed. New `test/flaky-tests.test.ts`: **10 passed**,
each in a fresh temporary git repository with real JUnit files. Covered: history builds
up as "skipped, 1 of 5 runs" instead of passing; the same report is not recorded twice;
fail then pass on the same clean commit is confirmed after two runs; fail then pass
across an uncommitted edit is not; `flakyFailure` and `flakyError` are confirmed from one
report; across six commits, a test with four result changes is suspected while a fixed
regression and an always-failing test are not; window and `minFlips` settings; duplicate
names (a constant mix is not flaky, a changing one is); 60 retried tests are capped at 50
findings plus a count, and `maxFlakyTests` adds a blocking finding; sharded reports by
glob; missing, stale, DTD and empty reports; store paths outside the folder or with the
wrong extension; damaged, invalid, future-dated and symlinked histories error and are
left unchanged; runs without git; pruning by `maxRuns`; failure text never stored.

Pre-existing bug found while sharing the JUnit parser: `test-results` recognised
`flakyFailure` and `rerunFailure` but not `flakyError` (or `rerunError`), so a test that
errored and then passed on a rerun counted as a plain pass. The shared parser in
`src/core/junit.ts` recognises all four, and a test asserts `flakyError` in both checks.
The parser keeps the same safety limits (no DTD/entities, 20 MiB, nesting depth 50) and
never returns failure text. `observation-history.ts` now exports its lock and atomic
write so both histories use the same code; the uptime tests still pass.

A test found a weak ordering: findings with equal failure counts were sorted by name, so
a test with four result changes could appear after one with two. Findings are now
sorted by kind, then number of changes, then failures.

Mutation checks, each made a test fail and was restored (13): dirty runs counted as the
same commit, no duplicate-report check, no stale-report check, no "mixed" outcome, passing
with too little history, no test pruning, no run pruning, ignoring the window, counting
skipped runs, following a symlinked history, accepting future runs, ignoring
`maxFlakyTests`, and dropping `flakyError` from the parser.

End-to-end with Node's own JUnit reporter and the CLI: a small git project with a stable
test, a skipped test and a test whose result alternates. Run 1 was skipped ("1 of the 5
runs"), and run 2 reported the alternating test as failed and passed on the same commit
(medium finding, exit 0). With `maxFlakyTests: 0` the run exited 1. Found while doing
this: `node --test test/` treats the folder as one file, so the documented example uses
a file pattern, and the reporter does not create a missing report folder (VeriQ then
errored with "not found" rather than passing).

Correction to the code-quality entry below: its exit code 3 was the fixture's
unreachable target. Rerun with no target: a new type error exits 1, and removing it
exits 0.

Full results in this Linux sandbox: `test:expanded` 147 tests, 143 passed, 2 skipped
(k6/MobSF prerequisites), 2 failed only because Firefox and WebKit cannot be installed
here; selftest, `test:action`, runner (13/13) and API (118/118) passed. The
registered-check count test changed from 47 to 48 because a check was added. A Windows
run of the full suite is still pending.

## Code-quality gate — 18 November 2026

Engine, API and runner typechecks passed. New `test/code-quality.test.ts`: **7 passed**.
It uses the real TypeScript compiler in a temporary project (linked as the project's own
`node_modules/typescript`) and a fake ESLint package whose exit code and output are
controlled. Covered: missing baseline errors; `--baseline` writes hashes only; an
unchanged run passes; an error moved down two lines is not new; a new error fails and
only it is listed; a second copy of an accepted message is new; a fixed error is
counted; `failOn: 'any'`; a missing tsconfig, a project-level tsc error and TypeScript
not installed all error; ESLint clean/problems/warnings/fatal parse error/exit 2/non-JSON;
imported ESLint JSON and Dart machine output with an escaped pipe; a saved report older
than the latest commit; the 30-line listing and 2000-entry report caps; parsers and
settings validation (both modes at once, `..` and absolute paths, unknown keys).

Root cause found by a test: tool lookup used Node's module resolution, which also
searches `NODE_PATH` and global folders. On this machine it picked a global TypeScript
from outside the project, so a project without TypeScript ran a different compiler
instead of reporting the missing package. Lookup now walks only the project's and its
parents' `node_modules` folders (workspace hoisting still works), and the test asserts
the "not installed in the project" error.

Mutation checks, each made a test fail and was restored: line number in the identity,
set comparison instead of counts, ignoring ESLint exit 2, removing the stale-report
check, passing without a baseline, counting warnings by default, ignoring project-level
tsc errors, not unescaping Dart pipes, and failing to find the project's tool.

End-to-end through the CLI on a copy of VeriQ itself: `qa run --only code-quality
--baseline` accepted one existing error (caused by leaving `apps/` out of the copy);
adding a type error to `src/core/types.ts` then produced one high finding naming
`src/core/types.ts:101 TS2322`. (Correction, 18 November: the exit code 3 seen in this
run came from the fixture config's unreachable target, not from the finding; exit 3
means an environment error. Rerun with no target: the new error exits 1, and after
removing it the run exits 0.)

Full results in this Linux sandbox: `test:expanded` 137 tests, 133 passed, 2 skipped
(k6/MobSF prerequisites), 2 failed only because Firefox and WebKit cannot be installed
here (`Executable doesn't exist at /opt/pw-browsers/firefox-…`); selftest, `test:action`,
runner (13/13) and API (118/118) passed. The registered-check count test changed from
46 to 47 because a check was added. A Windows run of the full suite is still pending.

## Changed-lines coverage — 17 November 2026

Typecheck passed. New `test/diff-coverage.test.ts`: **7 passed** in a temporary git
repository with a base and a feature commit (modified lines, a new file, a comment-only
change, a rename with one changed line, a test file and a `.d.ts` file). Covered:
exact counts and percent, worst-first uncovered ranges, files missing from the report
(strict and lenient), include/exclude, absolute LCOV paths, stale/empty/malformed/
foreign reports, a changed file newer than the report, unknown and option-like refs,
invalid settings, and a repository config that sets `diff.external`, a textconv driver
and `core.fsmonitor` (none of their programs ran).

Root cause found by a test: a user-supplied `exclude` replaced the default excludes, so
setting one exclude silently pulled test and type files into scope. Excludes are now
added to the defaults; `defaultExcludes: false` turns the defaults off, with a test.

Mutation checks: removing `--no-ext-diff`/`--no-textconv`, skipping files missing from
the report, and removing the stale-report check each made a test fail; the code was
restored. The registered-check count test changed from 45 to 46 because a check was
added.

## Readable, privacy-safe evidence and concrete remediation — 16 November 2026

Trigger: a real run against pilot staging reported unauthenticated
`GET /report-analytics/customer/export` and `/customer/monthly/export` (HTTP 200).
The finding was correct, but its evidence printed the raw bytes of the returned Excel
file (`PK… [Content_Types].xml…`), which was unreadable, and the remediation was the
generic default.

Root causes:

- The HTTP client decoded every body as UTF-8 text, and evidence printed the first
  300 characters, so binary bodies came out as raw bytes.
- A text export (CSV/JSON) would have been printed the same way, putting customer
  data into reports and onto the dashboard.
- Only the runner's generic remediation existed for the original checks.

Changes:

- The client keeps the byte size and detects binary bodies from their first bytes
  (XLSX/DOCX/PPTX/ZIP, PDF, legacy Office, PNG/JPEG/GIF, gzip, binary content types,
  and mostly-control-character data).
- `responseEvidence()` describes binary bodies and attachments instead of printing
  them, and redacts emails, phone, CNIC and card numbers and JWTs in text. Ids,
  timestamps, dates and amounts stay readable.
- The runner applies the same sanitising to every plugin's evidence, as a safety net,
  and caps it at 1000 characters.
- api-auth findings get a specific fix naming the route's source line, and each of
  the 17 other original checks gets a default.

Validation in the Linux copy: typechecks (engine, API, runner) passed; new
`test/evidence.test.ts` 5/5; non-browser expanded files 90 passed, 0 failed, 2
skipped (k6/MobSF flags); `selftest` all checks passed (every planted bug found, no
false positives); `test:action` passed; runner 13/13. A mutation check (removing the
binary branch) made a test fail; the code was restored.

### Intermittent hang in browser checks (found during the same full run)

The full browser suite ran past its 1700 s limit. One client-side redirect test took
1203 s: a fail-closed case waited for the 20-minute plugin timeout, still produced the
expected "errored" status, so the test passed while hiding the hang, and the abandoned
Chromium kept the process from exiting. Running both client-redirect tests in a loop
reproduced it in 1 of 3 and 1 of 8 runs. Step logs showed `page.close()` sometimes never
returning after the probe page answered HTTP 500. Playwright's `page.close()` and
`page.evaluate()` have no timeout of their own.

Fix: `bounded()` (`src/web/browser-options.ts`) limits these waits. Page cleanup gives up
after 5 s (the browser close at the end closes any leftover page), and browser close
after 15 s. The marker check after a probe is bounded too. If it times out during the
`javascript:` probe the result is inconclusive; if it errors because the page navigated
away, the canary did not run there. Applied in the client-redirect, stored-XSS, form
CSRF and JSON CSRF checks. The fail-closed test now also asserts the intended error
reason and a 30 s limit per case, so a hang can no longer pass. Afterwards the loop
ran clean 10 of 10 times.

A first attempt treated a rejected marker check as "unresponsive" and broke detection
in all 10 runs; rejection now keeps its earlier meaning (the document is gone).

## JSON/SPA CSRF and URL/unquoted XSS contexts — 15 November 2026

Engine, API and runner typechecks passed. In the Linux copy (Chromium only):
`expanded-browser`: **28 passed, 2 failed** (30); the failures are the unchanged
Firefox/WebKit tests (executables unavailable there). Other expanded files:
**85 passed, 0 failed, 2 skipped** (k6/MobSF flags not set). Runner: **13 passed**.
API and dashboard suites were not rerun (no API/dashboard code changed).

New tests: JSON CSRF detection (text/plain, form, CORS-allowed POST and PUT), a
token-protected endpoint with meta and cookie token sources, SameSite=Lax, a CORS-only
defense, fail-closed cases and preflight; XSS unquoted-attribute, `href`, iframe and
safe-URL fixtures, and a stored `javascript:` URL case.

Failures found and their root causes:

- **False pass from blocked attacks.** The first JSON CSRF version treated a request
  seen by Playwright's route as delivered. Chromium's Private Network Access then
  blocked it (public synthetic attacker page to a loopback target), so the server
  never saw it and the check passed. Delivery is now taken from Chromium's network
  log (request sent and response received); a blocked request is inconclusive with
  the browser's reason (`LocalNetworkAccessPermissionDenied`).
- **Unreliable cookie evidence.** Playwright's `allHeaders()` listed cookies that the
  browser had in fact withheld (blocked third-party cookies). The server received
  none, yet the check could pass. Per-cookie block reasons now come from the network
  log; SameSite/Secure/path reasons count as defenses, other reasons are inconclusive.
- **CORS preflights suppressed by interception.** With request routing on, Chromium
  sent the cross-site JSON request without a preflight, which would have reported
  CORS-protected servers as vulnerable. The server's preflight answer is now requested
  directly, and the browser request is sent only if it allows the attacker origin.
- **Test fixture defect.** The fixture answered CORS preflights only after
  authentication; real servers answer them without cookies. Fixed in the fixture.
- **Wrong test assumption.** A third-party-cookie test first targeted the text/plain
  form, which is a top-level navigation that third-party blocking does not affect. It
  now uses the cross-site fetch it was meant for.

The fixture is on loopback, so tests that need a cross-site fetch to arrive pass
test-only Chromium flags that turn off Private Network Access (`PUBLIC_TARGET`).
Another test runs without them and asserts the check errors. The Node-side preflight
probe trusts the fixture certificate through `QA_PROBE_CA_FILE` in addition to the
system roots; TLS verification is never disabled.

Mutation checks: ignoring environment-blocked cookies and accepting undelivered
attacks each made a test fail; the original code was restored and re-verified.

## Uptime history and post-deploy error sources — 15 November 2026

Engine typecheck passed. Non-browser expanded files, now including
`uptime-history` and `error-source`: **85 passed, 0 failed, 2 skipped** (87); the
skips are k6 and MobSF (flags not set in the Linux copy). `expanded-browser` was not
changed by this slice (last result above: 25 passed, 2 Firefox/WebKit failures).

Nine uptime tests cover persistence across separate runs, query redaction,
check-error vs network/HTTP outages, exact coverage/availability/episode/gap
arithmetic (including a seed observation before the window and an ongoing outage),
target evaluation gated by coverage, pruning by age and count, eight concurrent
writers, corrupt/future/linked/escaping files refused before any request and left
unchanged, fresh and stale locks, filter-bound export cursors and the CLI command.
Five error-source tests cover NDJSON and seven-page HTTP sources, release
attribution, re-importable exports, unfinished windows (no request), page limits,
repeated cursors, oversized pages, server errors, redirects, unsafe URLs, missing
tokens, invalid lines and PII/token omission.

Mutation checks: counting failed checks as coverage, skipping corrupt lines,
accepting a truncated paged export and dropping release attribution each made a test
fail; the original code was restored and re-verified.

Design issue found and fixed before it shipped: provider fingerprints are often hash
strings, and the message normalizer would have replaced them with `<hex>`, merging
all errors into one group. Provider fingerprints now get PII redaction only, and a
test asserts that distinct hash fingerprints stay distinct.

Behaviour change: an uptime account that cannot authenticate is now recorded as a
check error, the other targets are still sampled, and the run still errors.
Network-error findings now say "Network error"/"Request timed out" instead of the
raw error text.

## Password policy, CSRF variants, XSS contexts and stored XSS — 15 November 2026

Engine typecheck passed. Validated in the Linux copy (Chromium only).
`test/expanded-browser.test.ts`: **25 passed, 2 failed** (27 total); the two failures
are the unchanged Firefox/WebKit tests failing at `browserType.launch` because those
executables are missing there. Other expanded files (`expanded`, `record-flow`, `k6`,
`mobsf`, `session-lifecycle`, `webhook-contract`, `fuzz-report`, `password-policy`):
**71 passed, 0 failed, 2 skipped** (73). The two skips are k6 and MobSF, whose
`QA_TEST_K6`/`QA_TEST_MOBSF` flags were not set there; the all-enabled run on the
Windows machine remains to be repeated (MobSF still expected to fail honestly).

New tests: five password-policy tests (healthy, missing rules, length-only, max-20,
authenticated create-user route, inconclusive 302/409/429/500, failed control,
preflight and secret omission), CSRF variant detection and preflight, XSS context
detection with safe encodings, and four stored-XSS tests. The registered-check count
test changed from 44 to 45 because a check was added; no assertion was relaxed.

Mutation checks confirmed the tests catch regressions: disabling the password-policy
inconclusive guard, leaking a submitted password into a finding, and removing the
CSRF GET 404/405 rejection rule each made a test fail. The original code was restored
and re-verified.

No root-cause fixes were needed in this slice beyond test design: a stored-XSS
error-case test initially used a selector that only became ambiguous in a later
phase; it now uses a selector that is absent, so it tests the intended failure.

## Client-side redirect probes — 15 November 2026

Engine typecheck passed. Validated in a Linux copy of the working tree (Chromium
only; Firefox/WebKit executables could not be downloaded there).
`test/expanded.test.ts`: **38 passed, 0 failed**. `test/expanded-browser.test.ts`:
**18 passed, 2 failed** (20 total). Both failures are the existing Firefox/WebKit
tests (flow replay in three engines, cross-browser regression) and fail at
`browserType.launch` because the executable is missing in that environment; they
passed on the Windows machine and were not modified. The full suite with K6/MobSF
flags still needs a rerun on the Windows machine.

Three new tests cover script, meta-refresh, naive-filter, popup and `javascript:`
navigation sinks, a reachable cross-origin sentinel (zero requests), safe
rejection/fallback, inert controls, HTTP 3xx/5xx pages, blocked dependencies, an
externally redirecting control, failed login, disposable flags, invalid settings and
whole-case app preflight (zero page loads before refusal). Results are checked for
the probe host, page marker and payload text.

Root causes found and fixed without weakening assertions:

- A popup's first navigation is requested before its frame exists, so Playwright's
  `request.frame()` threw inside the route handler (unhandled rejection). Such a
  request can only belong to a new top-level browsing context, so it is now
  classified as a top-level navigation; unparsable request URLs are blocked.
- The first leak assertion rejected the literal text `javascript:` and so matched
  the finding title that names the sink. A direct run confirmed no payload content
  in results; the assertion now checks the payload itself (`void(window`), the
  marker prefix and the probe host, which is stricter about real leaks.

## CSRF workflow and all-enabled validation — 15 November 2026

Expanded tests ran with `QA_TEST_K6=1` and `QA_TEST_MOBSF=1`:
**84 passed, 1 failed, 0 skipped** (85 total), in
`qa-out/core-csrf-final-all-enabled.log`. The failure is the real MobSF prerequisite
assertion: no server URL, APK/IPA or API key is configured; Docker's Linux daemon
is unavailable. The user confirmed the service/binary are not available. This is
an unresolved acceptance failure, not a passing scan and not replaced by fixtures.

CSRF regression tests use real Chromium cross-site POSTs and a local HTTPS fixture.
They cover token defense, SameSite=Lax, state mutation despite rejection, inert
legitimate controls, unauthenticated state exposure, server errors and safety guards.
The tests of safety guards intentionally assert that unauthorized plugin execution
is refused; those test cases execute and pass rather than being skipped.

Root causes found and fixed without weakening assertions:

- Initial state reads used Playwright's API request cookies while the attack used
  browser cookies. In-browser bounded fetch now keeps their semantics consistent.
- The initial HTTP fixture could not exercise Secure/SameSite=None cross-site
  authentication. An HTTPS fixture with trust pinned to its test-only public key
  now verifies that the vulnerable request actually carries the session cookie.
- Optional Schemathesis testing exposed Windows cp1252 output failure and a false
  pass from an empty JUnit report. Subprocess output now uses UTF-8. Empty,
  skipped-only, malformed and entity-bearing reports are rejected, and a failed
  process with no reported failures cannot pass. New report regression tests pass.

Engine/API/runner typechecks passed. API: **118 passed, 0 skipped**. Runner:
**13 passed, 0 skipped**. Action checks and dashboard build passed. The first
package-run wrapper had Windows-invalid colon characters in log filenames, so those
commands did not start; corrected runs are recorded in `csrf-package-summary.log`.
No outcome is inferred from that initial wrapper's stale exit-code summaries.

The full self-test executed all sections with optional fuzzing enabled. Its only
initial failure was the missed fuzz finding described above; visual, socket, load,
ZAP-adapter, Lighthouse, flow and mobile-adapter assertions passed. After the fix,
the affected main section was rerun with actual Schemathesis 4.33.4 and all its
assertions passed, including detection of the planted `/promotion/search` server
error (`qa-out/csrf-selftest-main-fixed.log`). Its plugin status is intentionally
`failed` because it found the planted defects; the test harness passes.

Dashboard E2E ran with `SCREENSHOTS=1`: **68 passed, 0 skipped**, including the
screenshot capture test (`qa-out/csrf-validation-dashboard-e2e.log`). All package
checks finished successfully in the corrected wrapper. The final outstanding test
failure is real MobSF acceptance; no claim of a fully green all-tests run is made.


## HTTP open-redirect probes — 15 November 2026

Engine typecheck passed. Expanded suite with local Chrome and actual local k6:
**79 passed, 0 failed, 1 skipped** (80 total), recorded in
`qa-out/core-redirect-security.log`. Real MobSF acceptance remains skipped.
Three new tests cover absolute and protocol-relative redirects, same-origin chains,
safe rejection/fallback, inert positive controls, loops, server errors, disposable
flags and whole-case app preflight. A reachable cross-origin local sentinel received
zero requests, confirming that external Location is inspected without following it.
No focused or regression tests failed and no assertions were weakened in this slice.

The implementation uses bounded manual HTTP redirects with retries disabled;
responses are disposed on each hop and browser contexts close in finally blocks.
Failures are generic to keep query values out of evidence. These tests cover HTTP
Location only; JavaScript/meta-refresh redirect and CSRF acceptance remain pending.
API/dashboard suites were not rerun for this core-only slice.

## Browser query-input probes — 15 November 2026

Engine typecheck passed. Expanded regression with local Chrome and `QA_TEST_K6=1`:
**76 passed, 0 failed, 1 skipped** (77 total), recorded in
`qa-out/core-browser-security.log`. Real MobSF acceptance remains skipped.
Two new browser tests cover reflected/DOM execution, escaped output, CSP blocking,
missing readiness, blocked external dependencies and both disposable guard flags.
The external-dependency fixture uses an intercepted `.invalid` URL, not a live
third-party service. No test expectations were weakened.

The first typecheck caught existing event-registration callbacks returning Page
after the shared pre-navigation hook was made awaitable. The hook now accepts and
awaits an unknown callback return, preserving synchronous handlers while ensuring
async route/init-script installation finishes before navigation. Full typecheck and
regression then passed. Generic active-probe errors avoid leaking navigation URLs;
blocked dependencies error instead of silently reducing detection coverage.

Only this explicit query-input canary is validated; broader browser security and
real-project acceptance remain pending. API/dashboard suites were not rerun.

## Webhook state and contract follow-up — finalized 15 November 2026

Engine TypeScript passed. Expanded regression with `QA_TEST_K6=1` and local Chrome:
**74 passed, 0 failed, 1 skipped** (75 total), recorded in
`qa-out/core-webhook-contract.log`. The skip is real MobSF engine acceptance.
The eight new focused tests passed unchanged under permitted loopback execution;
the first sandboxed attempt failed because local HTTP returned `EACCES`.

Webhook fixtures verify authenticated reads/writes, acknowledge-ignore behavior,
immediate and delayed unauthorized mutation despite rejection, inert positive
controls, missing state, rate limits and whole-configuration preflight. Findings
omit signatures and state values. Contract fixtures verify widening versus
narrowing, nested restrictions, required response guarantees, inherited parameter
overrides, schema-less media removal and unsupported schema errors.

Root causes addressed: extra signature headers previously replaced account
authentication headers; inherited parameters needed operation-level overrides;
type equality alone misclassified compatible integer/number changes and reordered
unions. Assertions were not weakened. API/dashboard suites were not rerun for this
core-only slice. These local fixtures do not establish customer-project acceptance.


## Refresh/session lifecycle follow-up — 14 November 2026

Engine TypeScript passed. Expanded regression with actual local k6 enabled:
**66 passed, 0 failed, 1 skipped** (67 total), recorded in
`qa-out/core-session-final.log`. The only skip remains the unconfigured real MobSF
engine acceptance test. The focused session lifecycle suite passed all **5 tests**
(`qa-out/session-lifecycle-final.log`).

Positive fixtures exercise revoke-family and reject-only policies with fresh logout
sessions. Negative fixtures detect invalid token acceptance, non-rotation, consumed
token reuse, missing family/access revocation and logout revocation. Additional
checks reject public control endpoints and unsupported policies before mutation;
500/429, failed login and malformed token pairs error without retries or leaked
credentials. Malformed JWT parsing now emits a generic message instead of a JSON
exception that could contain decoded claims.

Two implementation choices prevent misleading findings: logout uses a separate
fresh session after reuse probes, and optional access revocation is checked before
another refresh call can invalidate the access token for unrelated reasons. Refresh
endpoints can explicitly use HTTP 400 for rejection; protected access controls
still require 401/403. Existing assertions were retained. No real customer identity
service was tested, and no claim is made for cookie/OAuth/OTP/custom refresh flows.

## MobSF automation follow-up — 14 November 2026

Engine TypeScript passed. Expanded regression with `QA_TEST_K6=1` and installed
Chrome: **61 passed, 0 failed, 1 skipped**, 62 total
(`qa-out/core-mobsf-regression.log`). The skipped test is explicitly the real
MobSF engine test: no configured local service/image or APK/IPA build was present.
It is not counted as a pass. The focused wire-contract suite passed 5 tests and
skipped that same live test (`qa-out/mobsf-execution.log`).

The fixture server exercises multipart upload, rescan parameters, synchronous and
async task completion, binary/hash binding, code and iOS findings, credential/source
redaction, wrong/stale/cached/failed scans, redirects, malformed/oversized responses,
timeout, unsafe endpoints and binary preflight. Its ZIP-prefixed fixture bytes are
not installable mobile applications and do not establish MobSF scanner quality.

Review found two adapter gaps: iOS binary rules were ignored, and secure/good
observations were mapped to low-severity vulnerabilities. The normalizer now reads
binary rules and excludes those positive observations; unknown labels error instead
of silently downgrading them. Existing planted-defect assertions are retained.

Real MobSF acceptance requires a private/local scanner and a designated test build.
The opt-in test and setup variables are documented in PLUGINS.md. Static analysis
coverage is explicitly limited to normalized sections; no emulator, dynamic mobile
testing, complete mobile-security coverage or production acceptance is claimed.

## k6 execution follow-up — 14 November 2026

`npm run typecheck` passed. With `QA_TEST_K6=1` and the installed Chrome selected,
the complete expanded suite passed **56 tests, zero failures/skips**. Log:
`qa-out/core-k6-regression.log`. The focused k6 suite passed all four tests in
`qa-out/k6-execution.log`, using actual installed **k6 v2.1.0** against disposable
loopback HTTP targets. No public or customer service received load.

Coverage includes healthy targets, HTTP 500/threshold failures, redirects refused,
authenticated probes with the real AuthProvider, credentials absent from generated
files, unsafe configuration refused before launch, inherited k6 setting isolation,
partial/missing reports, contradictory exit status and process timeout. The shared
process helper also passed existing project-test execution regressions.

Initial authentication verification failed because the test double supplied
`header()` but lacked the runner's `secretValues()` redaction contract. Replacing
that incomplete test double with the real AuthProvider fixed the fixture and
exercised actual authentication/redaction. No assertion was weakened. A subsequent
test attempt was not executed because approval review hit a usage limit; after
resuming, the focused suite and full expanded suite both passed.

Actual k6 tests are opt-in with `QA_TEST_K6=1` so missing local tool prerequisites
are visible as a skip in other environments. Default fixture tests alone do not
establish real k6 execution. This implementation covers bounded GET load, not
arbitrary scripted journeys, distributed load or all remaining core chunks.

## Core recorder and execution follow-up

Latest scoped verification: `npm run typecheck` passed; expanded suite **52 passed,
zero failed/skipped** (`qa-out/core-execution.log`). The original flow self-test
retained all **7 passing assertions** (`qa-out/core-recorder-flows.log`). No API or
dashboard changes were made in this follow-up, so their earlier results below are
historical and were not rerun here.

New coverage: review-page browser UI, generated-flow replay and deliberately
failing assertions; token/origin enforcement, invalid-source retry, cancellation,
timeout and exclusive output creation. Project test execution covers success,
planted JUnit failure, nonzero-exit/clean-report mismatch, missing fresh report and
timeout. Existing report data is preserved. Assertions and fill values use runtime
inputs where sensitive input text would otherwise be written to generated source.

The Playwright Inspector-to-review-page copy step remains manual. Native Inspector
session acceptance and real external tool/provider validation remain outstanding;
fixtures do not establish those. Details and remaining chunks: CORE-COMPLETION.md.

## Current stabilized checkpoint — 13 November 2026

Scope: stabilize implemented code and hand off remaining work. The full product
roadmap is not complete. See [the continuation prompt](REMAINING-WORK-PROMPT.md)
and [operational acceptance](OPERATIONAL-ACCEPTANCE.md). AI is off; plans remain
configurable, prices unset, external integrations optional and deployment deferred.

| Verification | Observed result |
|---|---|
| Engine, API and runner TypeScript | Passed in full regression; engine checked again after discovery fix |
| Expanded plugin/security/browser suite | 43 passed, 0 failed after discovery fix |
| Original engine self-test | 81 assertions passed in full regression |
| Original discovery/main self-test after AST fix | 26 assertions passed; original planted-defect checks retained |
| GitHub Action simulation | 50 assertions passed |
| API integration on PGlite | 118 passed, 0 failed/skipped |
| API integration on real PostgreSQL, restricted `qa_app` | 118 passed, 0 failed/skipped |
| Hosted runner tests | 13 passed, 0 failed/skipped |
| Dashboard build | Passed; JS 587.47 kB, gzip 172.98 kB; existing >500 kB chunk warning remains |
| Full dashboard E2E after fixes | 67 passed, 0 failed; 1 optional screenshot capture skipped |
| Platform API self-scan after discovery fix | 109 routes discovered; 11 selected checks passed, 0 findings; report uploaded to disposable platform |
| npm dependency audit snapshot | 0 reported vulnerabilities |
| Three Compose configurations and isolation manifest | Parsed successfully; no image/cluster acceptance claim |
| Diff whitespace | Passed |

The initial `test:all` reached E2E and failed two tests, with two later serial
tests consequently not run. After fixing the field label and logout navigation,
the dashboard was rebuilt and its **entire** browser suite rerun successfully.
This is a full initial regression plus scoped final reruns, not a claim that the
initial command exited successfully. Existing assertions were retained.

### Failures and review findings corrected in this checkpoint

| Finding | Root cause and correction |
|---|---|
| Refresh-token reuse left access JWTs usable | Refresh-row revocation alone did not invalidate JWTs; increment the user's auth version under lock and validate it on authenticated requests. |
| Quota checks could race or be bypassed | Serialize admission with the organization lock, count queued hosted reservations and reject CI callers spoofing hosted source. |
| Failed/cancelled/retried jobs lost usage | Account server-observed runtime once for terminal jobs; accumulate time across stale retries. Never-claimed cancellations release reservations without charging runtime. |
| MFA-disabled users could not sign out all devices | Require the password for all users and an unused factor only when MFA is enabled; keep both account panels' MFA status in the same query cache. |
| Two password inputs matched the existing account test | The new MFA label contained the existing password field label. Give the MFA form a distinct accessible label; keep the original test unchanged. |
| Revoke-all redirected inconsistently | A protected-route effect raced the explicit login navigation. End the document after revocation using a replacement navigation; invalidate in-flight identity reloads when signing out. |
| New MFA fixture attempted a consumed factor | Enrollment already consumed the current TOTP time step. Use a distinct unused recovery code; retain replay rejection and the original login/logout assertions. |
| False billing-route security findings | AST discovery assigned every router in a module to every mount. Resolve the actual imported/exported binding, aliases, nested routers and chained route ownership; add a fixture with separate public/private routers. |
| Comment pages could omit equal-time rows | JavaScript timestamps lost PostgreSQL microseconds. Preserve the database timestamp precision and use timestamp plus UUID cursors; reject malformed cursors. |
| Chunked logs could leak secrets or retain unbounded prefixes | Decode split UTF-8 correctly and drain complete spans while retaining only the bounded possible-secret suffix; cover repeated prefixes and split secrets. |
| Payment bridge malformed responses exposed inconsistent errors | Bound streamed response size and validate JSON object shape/HTTPS return URLs; return generic errors without provider body text. |
| Hosted completion/evidence failures were ambiguous | Add assigned-job result recovery, checksummed bounded uploads, and explicit pending/complete/failed evidence status. Durable outage recovery is still unfinished. |
| Partial recorder could silently misrepresent flows | Remove its unfinished command from the active CLI; keep existing scripted flows and document a properly tested recorder as future work. |

Infrastructure failures were not counted as product passes. A stopped local Docker
engine caused PostgreSQL connection refusal; after restart, all 118 tests passed
against the disposable restricted-role database. One discovery self-test rerun
omitted `QA_CHROMIUM_PATH` and could not find Playwright's bundled Chromium; the
rerun explicitly selected installed Chrome. No assertions were relaxed for either.
The task-owned PostgreSQL container, volumes and temporary credential file were
removed after verification.

Current evidence is under ignored `qa-out/`:

- `checkpoint-regression.log`: initial full run, including the two repaired E2E failures.
- `checkpoint-expanded.log`: all 43 final expanded tests.
- `checkpoint-postgres.log`: 118 tests on real PostgreSQL.
- `checkpoint-dashboard-build.log` and `checkpoint-dashboard-e2e.log`: final build and full browser rerun.
- `checkpoint-discovery-selftest.log` and `checkpoint-self-scan.log`: final discovery/self-scan checks.
- `saas-dependency-audit.json`: zero-advisory snapshot.
- `saas-screens/`: account/MFA/revoke-session and disabled-billing screenshots.

The account screenshot was also inspected visually. This does not replace all
screen-size/accessibility checks or real-provider acceptance. SSO/payment/issue
bridges and artifact storage have contract/fixture coverage; live providers,
backup restoration, production load, regional routing and worker isolation remain
unvalidated. PostgreSQL integration establishes more than PGlite, but does not
establish production throughput or disaster recovery. The durable hosted evidence
spool remains the highest-priority implementation gap. Dependency audit results
are not a guarantee of vulnerability-free code.

The platform self-scan covers its selected checks and configured accounts. It does
not mean all 44 plugins executed or every route received every possible probe.

## Previous checkpoint — 12 November 2026

Validation date: 12 November 2026. Environment: Windows, Node 24.13.1,
PowerShell/Git Bash, local Chrome and installed Playwright Firefox/WebKit.
Tests use local fixture servers and disposable PGlite databases. No production
application, payment account or deployed cloud storage was used.

## Reproduce

```powershell
npm ci
$env:QA_CHROMIUM_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
# Or install all Playwright engines: npx playwright install chromium firefox webkit
npm run test:all
npm run typecheck -w @qa/api
npm run typecheck -w @qa/runner
npm audit
```

`test:all` runs engine/API/runner typechecking, expanded-plugin tests, the original planted-bug
self-test, GitHub Action simulation, API tests, hosted-runner tests, dashboard build
and browser E2E tests. No retry setting was added to turn flaky tests green.

On this host, restricted execution initially blocked localhost listeners and child
processes. Tests were rerun with approved local execution permissions; EACCES/EPERM
were not treated as application passes. Use normal local terminal permissions.

For optional layout screenshots:

```powershell
$env:SCREENSHOTS = '1'
npm run dashboard:e2e -- screens
```

## Observed failures and root causes

| Failure or review finding | Root cause | Correction |
|---|---|---|
| Planted hard-coded secret missed when Gitleaks was installed | Installing Gitleaks disabled built-in rules; the tools have different detection coverage | Always run built-in rules and add Gitleaks coverage. Scanner execution/report errors fail closed; unique temporary output prevents stale-report reuse. Original planted-secret assertion retained. |
| Windows ZAP/Maestro fixture launch failed | Windows does not execute Unix shebang scripts directly | Resolve supported Node/Python local entry points to explicit executable arguments, without a shell. Original adapter assertions retained. |
| Flow evidence path differed on Windows | OS-specific backslashes reached report targets | Normalize evidence/flow paths to portable forward slashes. Original matching assertion retained. |
| Action simulation used WSL and could not open Windows paths | Generic `bash` selected an incompatible launcher | Prefer installed Git Bash or explicit `QA_BASH_PATH`; pass portable paths. |
| Action kit config import rejected `F:` URL scheme | A Windows filesystem path was passed directly to ESM import | Use `pathToFileURL`; existing generated-kit assertions unchanged. |
| Postman variable path did not match expected route | URL parsing encoded unresolved braces | Replace collection path variables before URL parsing. |
| Nested OpenAPI references could reach an external consumer unchecked | Only operation/path references were validated | Walk response/component schemas too and reject external/file references before preserving or exporting the document; bounded structural traversal. |
| Dependency audit reported high-severity advisories | Existing Zod 3 and Nodemailer 6 dependency versions | Upgrade dependencies and lockfile; adapt Zod record/JSON-schema APIs and retain compatibility for customer Zod 3 schemas. |
| Simultaneous probes could invalidate an account's token | Multiple callers started login before the cache was populated | Share in-flight token/header promises; regression verifies one login across eight callers. |
| Passwordless custom-auth account disappeared | Config filtering assumed every account used password login | Preserve explicitly configured OAuth/custom accounts; reject unknown accounts. |
| Static report imports depended on backend-source availability | Source prerequisites were inferred from the whole static layer | Declare `backendDir` only on checks that require source; imported reports run without it. |
| Potential credential exposure/repeated mutations | Response evidence, recovery logging and automatic HTTP retries were too permissive | Central redaction, no recovery-token email-body logging, same-origin HTTP, bounded responses, redirect restrictions and no automatic mutation retries. |
| Malformed OAuth provider output could appear in a parse exception | JSON parsing errors can include response text | Return a generic status-only authentication error; regression verifies provider response text is absent. |
| Errored check could leave a green gate | Gate considered finding severity without check errors | CLI and API ingestion reject success when selected checks errored. |
| Artifact could be orphaned during deletion/upload race | Cleanup could remove metadata while an object upload was still in flight | Keep pending-upload tombstones until the bounded upload settles; test deletes a run during a paused upload. |

Changes to existing test infrastructure were limited to Windows launch/import
portability and optional artifact-store injection. Assertions were not weakened,
deleted or changed to accept the reported defect.

## Evidence and results

| Verification | Final result |
|---|---|
| Engine, API and runner TypeScript checks | Passed |
| Expanded plugin/security tests | 42 passed, 0 failed |
| Original engine self-test | 81 assertions passed |
| GitHub Action simulation | 50 assertions passed |
| API integration tests | 96 passed, 0 failed |
| Hosted runner integration tests | 5 passed, 0 failed |
| Dashboard build | Passed; bundle-size warning remains (566.20 kB JS, 166.89 kB gzip) |
| Dashboard browser E2E | 63 passed; optional screen-capture test skipped in the default suite |
| Separate optional screen-capture test | 1 passed; 27 screenshots captured |
| Dependency audit snapshot | 0 reported vulnerabilities |
| Diff whitespace check | Passed |

The sequential full regression passed. The subsequent nested-reference and OAuth
hardening changes passed a fresh engine typecheck and all 42 expanded tests.
API/runner typechecks were also run separately; `test:all` now includes them.
The approval-review usage limit interrupted one OAuth verification attempt before
execution; the resumed verification completed successfully.
Machine logs are in ignored `qa-out/` so customer data is not committed:

- `final-regression.log`: complete sequential regression.
- `dependency-audit.json`: npm audit snapshot (zero reported vulnerabilities).
- `visual-review.log` and `visual-review/`: optional screen capture and layout checks.
- `final-expanded.log`: final parser/authentication/security rerun, including OAuth.
- `platform-self-scan.log`: the QA engine tests this platform's actual API using
  disposable local data, then uploads the run back to the temporary platform.

The platform self-scan discovered 83 routes and passed 11 selected checks with no
findings. This includes five explicit authorization policy cases, a JWT positive
control/unsigned-token rejection and health sampling. It does not mean every one
of the 44 plugins executed, or that every route received every kind of probe.

Visual review captured 27 desktop/mobile/dark/print screens. The screenshot test
passed; desktop overview, phone runs and dark runs were also inspected visually.

Expanded tests exercise positive, negative and prerequisite cases, actual local HTTP,
all three browser engines, no-retry mutations, auth concurrency, report parsing,
cross-origin refusal, redaction, unsafe plugin output and artifact path confinement.
Artifact API tests exercise project/organization isolation, checksums, immutability,
ambiguous storage failure, cleanup retries, run deletion and upload races.

## What the tests do not establish

- Real Semgrep/Trivy/MobSF/k6 execution was not validated against customer projects.
  Their report adapters use representative fixtures; local tool versions and report
  formats still need verification in the target CI environment.
- Maestro and external ZAP adapters use fixture executables. The built-in web/API
  checks and Lighthouse run against actual local HTTP/browser fixtures.
- Optional Schemathesis self-test requires `SELFTEST_FUZZ=1` and its installation;
  it is not part of the default run reported here.
- TLS/DNS validation has configuration/safety coverage; no claim of exhaustive
  public DNS, certificate-chain or cipher-suite testing is made.
- Private storage uses an injected store in API tests. Real S3-compatible service
  permissions, lifecycle behavior and failure recovery need deployment validation.
- OAuth provider responses are tested through the fetch contract, including HTTPS
  enforcement and malformed-body redaction; no external identity provider was connected.
- PGlite integration tests do not replace a production PostgreSQL/load/backup test.
- The audit is a dependency-advisory snapshot, not proof that application bugs or
  unknown vulnerabilities cannot exist.
- Real-project acceptance and the remaining SaaS roadmap are still outstanding;
  see `ARCHITECTURE.md` and the coverage limits in `PLUGINS.md`.
