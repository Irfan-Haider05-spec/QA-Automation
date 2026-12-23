# Test cases

A test case is a test a team writes for its project as data, on the platform: API steps, a journey
through a dashboard, a database rule, or steps for a person. All kinds share one format and one
review, and nothing runs before a person approved it.

- Dashboard: Project → **Test cases** (add, approve, results, Download JSON).
- API: `…/orgs/:orgId/projects/:projectId/test-cases` (`GET`, `POST`), `…/test-cases/:caseId`
  (`GET`, `PUT`), `…/test-cases/:caseId/state` (`POST`).
- VeriQ's AI can write drafts: [Test Designer](TEST-DESIGNER.md).
- Schema: `TestCaseSpecSchema` in `packages/shared/src/test-case.ts` (zod).

## States

| State | Runs | A failure |
|---|---|---|
| Draft | No | – |
| Advisory (a manual case: Approved) | With every staging and nightly run | Opens an issue; doesn't fail the gate |
| Blocking | The same | Opens an issue and fails the gate, from the gate's severity up |
| Retired | No; its results are kept | – |

- Owners, admins and developers write, approve and retire cases. Only owners and admins make a case
  blocking, or take it off again.
- A case can block after its current version **passed 3 runs in a row**. Skipped results neither
  count nor reset.
- Changing a case makes a new version and a draft. Approving names the version that was read: if it
  changed meanwhile, the approval is refused.
- Limits: 1000 cases that aren't retired, 200 approved automatic cases, 200 per upload.

## Format

```json
{ "version": 1, "cases": [ { "kind": "api", "title": "…", "expected": "…", "steps": [] } ] }
```

Every kind has `title` (unique in the project), `expected` (the result in plain words), and
optionally `why`, `severity` (default `high`), `tags` (`readiness:<item>` makes it evidence for a
readiness item) and `source` (`[{ "kind": "code|page|requirement|issue", "ref": "src/orders.ts:40" }]`).

| Kind | Its own fields |
|---|---|
| `api` | `account`, `vars`, `steps`, `cleanup`. A step: `request` (`method`, `path`, `query`, `headers`, `json`), `expect` (`status`, `maxMs`, `json` assertions, `text`), `save`, another `account` (`null` = not logged in). Same meaning as in [API scenarios](PLUGINS.md) |
| `browser` | `app` (a dashboard of the environment), `account`, `writes` (default `true`), `vars`, `steps`: `open`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `see`, `notSee`, `atPath`. At least one of the last three |
| `database` | `query` (`collection` with `filter` or `pipeline`, or `sql` with `params`; read-only), `expect` (`count`, `min`, `max`, `json`; default: no rows) |
| `manual` | `steps`: lines of text |

Elements are found the way a person finds them: `{ "role": "button", "name": "Save" }`,
`{ "label": "Title" }`, `{ "placeholder": "…" }`, `{ "text": "…" }` or `{ "testId": "…" }`. An exact
match wins over a longer one.

Values: `{{unique}}`, `{{uniqueDigits}}`, `{{now}}`, `{{today}}`, `vars`, and what earlier steps saved.

## What a case can't do

It is data, not code. It can't run a script, call another site (paths only), or read environment
variables (`{{env.…}}` is refused, because a runner's environment holds the test accounts'
passwords). Name test accounts by their name; never write a password into a case.

## How results are judged

A failed case means the app is wrong. Everything else is **Not run**, with the reason:

- it changes data and the environment isn't marked disposable;
- the environment has no such dashboard or test account;
- it can't run as written, for example two buttons have the name it clicks;
- it is marked `"writes": false`, and the page sent a write, which VeriQ stopped;
- a login failed, or the API or database gave no answer: also a setup problem of the run.

A read-only case that fails is tried once more. If it passes then, it is reported as flaky and
doesn't count for the gate. A case's issue closes only when that case itself passes; retiring or
changing the case archives it.

## How they run

- **Hosted runs** get the approved cases with the job.
- **CI runs** read them from the platform on the `staging` and `nightly` suites, with no change to
  `qa.config.ts`. `QA_PLATFORM_CASES=false` leaves them out. For other suites, list `test-cases`.
- **Database cases** run only where the database is set (CI):
  `pluginSettings: { 'test-cases': { database: { type: 'postgres', urlEnv: 'QA_DB_URL' } } }`.
- **Manual cases** are never run by VeriQ.

Scenario files in a repository (`api-scenarios`), flow files (`flows`) and rules (`db-checks`) keep
working as before; they aren't imported. An acceptance criterion can link a test case by its title.
