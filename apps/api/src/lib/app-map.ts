/**
 * Builds a project's App Map (packages/shared/src/app-map.ts) from what VeriQ holds: the project,
 * its environments and test accounts (names and roles only), the route list the last CI run sent,
 * the pages browser checks visited, the names of fields and labels they saw, and the checks that ran. Counted runs only (after a fresh
 * start), from the last 30 days.
 */
import { APP_MAP_VERSION, checkInfo, projectSides, type AnswerField, type AppMap, type CodeRule, type PageLabels, type ProjectProfile } from "@qa/shared";
import type { Query } from "../db/index.js";

const WINDOW_DAYS = 30;
const iso = (d: Date | string) => new Date(d).toISOString();

interface ProjectRow { id: string; name: string; stack: string; repo_url: string | null; github_repo: string | null; client_name: string | null; counted_from: Date | null }
interface EnvRow { id: string; name: string; verified_at: Date | null; disposable: boolean; api_base_url: string | null; web_apps: Array<{ name: string; baseUrl: string; loginPath?: string; account?: string }> | null }

const hasLabels = (l?: PageLabels) => !!l && Object.values(l).some((v) => v.length);

export async function buildAppMap(q: Query, projectId: string): Promise<AppMap> {
  const [p] = await q<ProjectRow>(
    "select p.id, p.name, p.stack, p.repo_url, p.github_repo, c.name as client_name, p.counted_from from projects p left join clients c on c.id = p.client_id where p.id = $1", [projectId]);
  const envs = await q<EnvRow>("select id, name, verified_at, disposable, api_base_url, web_apps from environments where project_id = $1 order by name", [projectId]);
  const creds = await q<{ environment_id: string; name: string; role: string }>(
    "select c.environment_id, c.name, c.role from credentials c join environments e on e.id = c.environment_id where e.project_id = $1 order by c.name", [projectId]);
  const [prof] = await q<{ profile: ProjectProfile; uploaded_at: Date; git: { sha?: string } | null }>("select profile, uploaded_at, git from project_profiles where project_id = $1", [projectId]);
  // Counted runs of the window: after the fresh start, if there is one
  const since = `greatest(now() - interval '${WINDOW_DAYS} days', coalesce((select counted_from from projects where id = $1), '-infinity'::timestamptz))`;
  const visits = await q<{ pages: Array<{ app: string; path: string; template: string; status?: number; labels?: PageLabels; rules?: CodeRule[] }>; at: Date }>(
    `select pr.pages, r.created_at as at from plugin_results pr join runs r on r.id = pr.run_id
     where r.project_id = $1 and pr.pages is not null and r.created_at >= ${since} order by r.created_at desc limit 50`, [projectId]);
  const answered = await q<{ answers: Array<{ method: string; path: string; fields: AnswerField[] }> }>(
    `select pr.answers from plugin_results pr join runs r on r.id = pr.run_id
     where r.project_id = $1 and pr.answers is not null and r.created_at >= ${since} order by r.created_at desc limit 10`, [projectId]);
  const answers = new Map<string, AnswerField[]>();
  for (const run of answered) for (const a of run.answers) if (!answers.has(`${a.method} ${a.path}`)) answers.set(`${a.method} ${a.path}`, a.fields);
  const ran = await q<{ plugin: string; at: Date; status: string }>(
    `select distinct on (pr.plugin) pr.plugin, r.created_at as at, pr.status from plugin_results pr join runs r on r.id = pr.run_id
     where r.project_id = $1 and r.created_at >= ${since} order by pr.plugin, r.created_at desc`, [projectId]);

  const profile = prof?.profile ?? null;
  const envApps = envs.flatMap((e) => e.web_apps ?? []);
  const appNames = [...new Set([...envApps.map((a) => a.name), ...(profile?.web.apps ?? []).map((a) => a.name)])];

  // Routes: who may call each, from the route list
  const routes = (profile?.routes ?? []).map((r) => ({
    method: r.method, path: r.path, module: r.module,
    access: !r.authRequired ? "public" as const : r.roles.length ? "roles" as const : "login" as const,
    roles: r.roles, multipart: r.multipart, ...(r.fields?.length ? { fields: r.fields } : {}), ...(r.rules?.length ? { rules: r.rules } : {}),
    ...(answers.has(`${r.method} ${r.path}`) ? { answer: answers.get(`${r.method} ${r.path}`) } : {}),
  }));
  const count = (a: string) => routes.filter((r) => r.access === a).length;

  // Roles: from the test accounts and from the routes that need them
  const roleNames = [...new Set([...creds.map((c) => c.role), ...routes.flatMap((r) => r.roles)])].sort();
  const envName = new Map(envs.map((e) => [e.id, e.name]));
  const roles = roleNames.map((role) => ({
    role,
    accounts: creds.filter((c) => c.role === role).map((c) => ({ environment: envName.get(c.environment_id) ?? "", name: c.name })),
    routes: routes.filter((r) => r.roles.includes(role)).length,
  }));

  // Pages: the latest status of each path seen, per dashboard
  const seen = new Map<string, Map<string, { path: string; template: string; status: number | null; lastSeen: string; labels?: PageLabels; rules?: CodeRule[] }>>();
  for (const v of visits) for (const pg of v.pages) {
    const byPath = seen.get(pg.app) ?? new Map();
    if (!byPath.has(pg.path)) byPath.set(pg.path, { path: pg.path, template: pg.template, status: pg.status ?? null, lastSeen: iso(v.at) });
    // What a run couldn't see (no code on the hosted runner, a page that didn't load) comes from the latest that did
    const page = byPath.get(pg.path)!;
    if (!page.labels && hasLabels(pg.labels)) page.labels = pg.labels;
    if (!page.rules && pg.rules?.length) page.rules = pg.rules;
    seen.set(pg.app, byPath);
  }
  const dashboards = appNames.map((name) => {
    const env = envApps.find((a) => a.name === name);
    const prof = profile?.web.apps.find((a) => a.name === name);
    return {
      name, loginPath: env?.loginPath || prof?.loginPath || "/login", account: env?.account || prof?.account || null,
      pages: [...(seen.get(name)?.values() ?? [])].sort((a, b) => a.path.localeCompare(b.path)).slice(0, 500),
    };
  });

  const sides = projectSides(p.stack, { webApps: appNames.length > 0 });
  const map: AppMap = {
    version: APP_MAP_VERSION,
    generatedAt: new Date().toISOString(),
    project: {
      id: p.id, name: p.name, stack: p.stack, sides, client: p.client_name,
      repository: p.github_repo ? `https://github.com/${p.github_repo}` : p.repo_url, countedFrom: p.counted_from ? iso(p.counted_from) : null,
    },
    environments: envs.map((e) => ({
      id: e.id, name: e.name, verified: !!e.verified_at, disposable: e.disposable, apiBaseUrl: e.api_base_url,
      dashboards: (e.web_apps ?? []).map((a) => ({ name: a.name, baseUrl: a.baseUrl, loginPath: a.loginPath || "/login", account: a.account || null })),
      accounts: creds.filter((c) => c.environment_id === e.id).map((c) => ({ name: c.name, role: c.role })),
    })),
    roles,
    api: profile ? {
      from: { uploadedAt: iso(prof!.uploaded_at), commit: prof!.git?.sha ?? null },
      prefix: profile.apiPrefix, healthPath: profile.healthPath,
      login: { path: profile.login.path, strategy: profile.login.strategy ?? "bearer" },
      routes, counts: { total: routes.length, public: count("public"), login: count("login"), roles: count("roles") },
      tenancy: profile.tenantIsolation.owner && profile.tenantIsolation.attacker
        ? { owner: profile.tenantIsolation.owner, attacker: profile.tenantIsolation.attacker, sharedResources: profile.tenantIsolation.sharedResources } : null,
    } : null,
    dashboards,
    checks: ran.map((r) => ({ plugin: r.plugin, name: checkInfo(r.plugin).name, kind: checkInfo(r.plugin).kind, lastRunAt: iso(r.at), lastStatus: r.status })),
    gaps: [],
  };
  map.gaps = gapsOf(map, envs);
  return map;
}

/** What the map can't say yet, each with how to tell VeriQ */
export function gapsOf(m: AppMap, envs: Array<{ api_base_url: string | null }>): AppMap["gaps"] {
  const gaps: AppMap["gaps"] = [];
  if (!m.environments.length) {
    gaps.push({ id: "environments", text: "No environment yet: VeriQ doesn't know where the app runs.", fix: "Add an environment on the Environments tab: the API URL, each dashboard's URL, or both." });
    return gaps;
  }
  const hasApi = envs.some((e) => e.api_base_url);
  if (hasApi && !m.api) gaps.push({ id: "routes", text: "VeriQ doesn't know the API's routes yet, so it can't plan API tests.", fix: "Send one run from CI (the CI setup tab has the workflow): it sends the route list." });
  if (m.api && !m.api.routes.length) gaps.push({ id: "routes-empty", text: "The route list from CI is empty: VeriQ found no routes in the code.", fix: "Check backendDir in qa.config.ts, or send an OpenAPI file." });
  if (!m.environments.some((e) => e.accounts.length)) gaps.push({ id: "accounts", text: "No test accounts: only what needs no login can be tested.", fix: "Add test accounts on the Environments tab, one per role." });
  for (const r of m.roles) {
    if (r.routes && !r.accounts.length) gaps.push({ id: `role:${r.role}`, text: `${r.routes} route${r.routes === 1 ? " needs" : "s need"} the role ${r.role}, and no test account has it, so ${r.routes === 1 ? "it is" : "they are"} tested only as "refused".`, fix: `Add a test account with the role ${r.role}.` });
  }
  const names = new Set(m.environments.flatMap((e) => e.accounts.map((a) => a.name)));
  const t = m.api?.tenancy;
  if (m.api && m.api.counts.login + m.api.counts.roles > 0 && (!t || !names.has(t.owner) || !names.has(t.attacker))) {
    gaps.push({ id: "tenancy", text: t ? `Tenant isolation is set to ${t.owner} and ${t.attacker}, and ${[t.owner, t.attacker].filter((n) => !names.has(n)).join(" and ")} ${[t.owner, t.attacker].filter((n) => !names.has(n)).length === 1 ? "isn't a test account" : "aren't test accounts"} here: VeriQ can't check that one tenant can't read another's data.`
      : "No pair of accounts from two different tenants: VeriQ can't check that one tenant can't read another's data.",
      fix: "Add two test accounts from different tenants, and name them as owner and attacker (tenantIsolation in qa.config.ts)." });
  }
  for (const d of m.dashboards) {
    if (!d.pages.length) gaps.push({ id: `pages:${d.name}`, text: `No pages of ${d.name} seen yet: VeriQ doesn't know what the dashboard has.`, fix: "Run the dashboard checks once (Run now on the Runs tab, or a run from CI)." });
    else if (!d.pages.some((p) => p.labels)) gaps.push({ id: `labels:${d.name}`, text: `VeriQ hasn't seen the headings and buttons of ${d.name}'s pages yet: its AI can't write test cases for them.`, fix: "Press Run now on the Runs tab, or send a run from CI. If this stays, the hosted runner or the CI workflow is older than the server: update it." });
  }
  if (!m.checks.length) gaps.push({ id: "runs", text: `No counted run in the last ${WINDOW_DAYS} days: the map has no pages and no checks yet.`, fix: "Press Run now on the Runs tab, or send a run from CI." });
  return gaps;
}
