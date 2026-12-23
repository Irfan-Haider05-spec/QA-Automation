# The App Map

The App Map is one machine-readable picture of a project: where it runs, the API's routes and who
may call each, each dashboard's pages, the roles and their test accounts, the checks that ran, and
what VeriQ doesn't know yet. People see it on the project's **App map** tab; tools get the same
JSON. It is the input for planning tests, by a person or an agent.

- Dashboard: Project → **App map** (Download JSON).
- API: `GET /api/v1/orgs/:orgId/projects/:projectId/app-map` (`?download=1` sends it as a file).
  Any member who can see the project can read it.
- Schema: `AppMapSchema` in `packages/shared/src/app-map.ts` (zod). A reader checks `version` (now
  `1`) and refuses one it doesn't know.

## Where each part comes from

| Part | Source | Notes |
|---|---|---|
| `project` | Settings | `sides` (backend, frontend, mobile) come from the stack, as on Readiness |
| `environments` | Environments tab | URLs, dashboards with the account each logs in as, verified or not; test accounts by **name and role only** |
| `api` | The route list the last run from CI sent (`profile`) | `null` until then. `fields`: names, types and limits of what a route takes, from its validation schema or OpenAPI. `answer`: names and types a `GET` route answered with (API smoke test). `rules`: when its code refuses, with message, status, file and line (CI only). `access`: `public` (no login), `login` (any logged-in user) or `roles` (only `roles`). `tenancy`: the owner and attacker accounts and the resources shared on purpose |
| `dashboards` | The environments' dashboards, then the route list's | `pages`: paths the dashboard crawl visited in counted runs, with the last HTTP status. Paths only, without query strings. `labels`: the page's headings, buttons, fields and table columns. `rules`: what its forms and code refuse (a run from CI with the dashboard's code) |
| `roles` | Test accounts and the routes' roles | `routes`: how many routes only that role may call |
| `checks` | Counted runs of the last 30 days | The last result of each check |
| `gaps` | Worked out from the rest | What is missing and how to tell VeriQ |

"Counted runs" are runs after the project's fresh start, if it has one (Settings → Fresh start).
The route list stays across a fresh start: it describes the code, not a run.

## Gaps

| id | When |
|---|---|
| `environments` | The project has no environment |
| `routes` | An environment has an API URL and no run from CI sent a route list |
| `routes-empty` | The route list from CI is empty |
| `accounts` | No environment has a test account |
| `role:<ROLE>` | Routes need a role that no test account has: they are tested only as refused |
| `tenancy` | No owner/attacker pair of test accounts for tenant-isolation checks |
| `pages:<dashboard>` | No page of that dashboard seen in counted runs |
| `runs` | No counted run in the last 30 days |

## Never in the map

Logins (emails, phone numbers), passwords, API keys or tokens; query strings; values from a response,
or rows of a page; findings' evidence. Of a response it has names and types of fields, of a page its
labels without anything that looks like an email address or a longer number. Account names and roles are in it, as on the Environments
tab.

## For check authors

A browser check can list the pages it visited: `run()` returns `pages: [{ app, path, template,
status? }]` (at most 1000) next to `findings`. The dashboard crawl (`web-crawl`) does; the platform
stores them with the run (`plugin_results.pages`) and the map uses the latest of each path. A page can
have `labels: { headings, buttons, fields, columns }`. A check that calls routes can return `answers:
[{ method, path, fields }]` (at most 500), with `answerFields(json)` from `@qa/shared` for the fields.
