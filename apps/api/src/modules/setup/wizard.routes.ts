/**
 * The setup wizard of a project (/orgs/:orgId/projects/:projectId/setup):
 *
 *   GET             where the setup stands: what was picked, and, once the pull request is open,
 *                   whether it is merged and which first runs have arrived
 *   DELETE          forget it (the project, its environments and its connection stay)
 *   POST /addresses each app's address: opened once, then saved as an environment per host
 *
 * The other steps use the project's ordinary endpoints (test accounts, connect, verify), so a
 * project set up here is the same as one set up by hand.
 */
import { Router } from "express";
import { z } from "zod";
import { isFrontend, isLoopbackUrl, PERMISSIONS, type ProjectSetup } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { badRequest, handle, notFound, validate } from "../../lib/http.js";
import { audit, deps, loadProject, scoped } from "../../lib/context.js";
import { randomToken } from "../../lib/crypto.js";
import { GitHubError, REPO_RE, type PullRequestState } from "../../lib/github.js";
import { apiRow, loginPageRow, SETUP_LIMITS, type SetupRow } from "../../lib/setup-check.js";
import { probe } from "../../lib/uptime.js";
import { zUrl, zWebApp } from "../environments/environments.routes.js";
import type { Query } from "../../db/index.js";

export const WizardRouter = Router({ mergeParams: true });

const zPath = z.string().trim().min(1).max(200).regex(/^(?!\/|.*(?:^|\/)\.\.(?:\/|$))[\w@.()[\] /-]+$/, "must be a folder of the repository");
export const zSetup = z.object({
  installationId: z.number().int().positive(),
  repo: z.string().regex(REPO_RE, "must look like owner/name"),
  branch: z.string().trim().min(1).max(200),
  apps: z.array(z.object({
    dir: zPath,
    name: zWebApp.shape.name,
    framework: z.string().max(60),
    loginPath: z.string().max(200).optional(),
    healthPath: z.string().max(200).optional(),
    publicDir: zPath.optional(),
    roles: z.array(z.string().max(60)).max(10),
  }).strict()).min(1).max(5),
  deployChecks: z.string().max(200).optional(),
}).strict().refine((s) => new Set(s.apps.map((a) => a.name)).size === s.apps.length && new Set(s.apps.map((a) => a.dir)).size === s.apps.length, "each app needs its own name and folder");

type SetupProject = Awaited<ReturnType<typeof loadProject>> & { stack: string; setup: ProjectSetup | null; github_repo: string | null; github_installation_id: string | null; github_pr_url: string | null; github_connected_at: Date | null };
async function load(q: Query, req: Parameters<typeof loadProject>[1], projectId: string) {
  const p = await loadProject(q, req, projectId) as SetupProject;
  if (!p.setup) throw notFound("Setup");
  return p as SetupProject & { setup: ProjectSetup };
}

WizardRouter.get(
  "/",
  auth("owner", "admin", "developer"),
  validate({}),
  handle(async (req, res) => {
    const { p, runs } = await scoped(req, async (q) => {
      const p = await load(q, req, req.params.projectId);
      const runs = p.github_connected_at ? await q<{ environmentId: string | null }>(
        `select distinct on (environment_id) id, environment_id as "environmentId", status, env_error as "envError", created_at as "createdAt",
           (select count(distinct issue_id)::int from findings f where f.run_id = r.id) as "issues"
         from runs r where project_id = $1 and suite <> 'pr' and created_at >= $2 order by environment_id, created_at desc`, [p.id, p.github_connected_at]) : [];
      return { p, runs };
    });
    // GitHub is asked with no database transaction open; when it can't say, the wizard shows the link
    let state: PullRequestState | null = null;
    const github = deps(req).github, number = Number(/\/pull\/(\d+)$/.exec(p.github_pr_url ?? "")?.[1]);
    if (github && number && p.github_repo && p.github_installation_id) {
      try { state = await github.pullRequest(Number(p.github_installation_id), p.github_repo, number); } catch (e) { if (!(e instanceof GitHubError)) throw e; }
    }
    res.set("cache-control", "no-store").json({
      setup: p.setup,
      connection: p.github_connected_at ? { repo: p.github_repo, pullRequestUrl: p.github_pr_url, connectedAt: p.github_connected_at, pullRequest: p.github_pr_url ? state : "merged" } : null,
      runs,
    });
  }),
);

WizardRouter.delete(
  "/",
  auth(...PERMISSIONS["environments.manage"]),
  validate({}),
  handle(async (req, res) => {
    await scoped(req, async (q) => {
      const p = await load(q, req, req.params.projectId);
      await q("update projects set setup = null where id = $1", [p.id]);
      await audit(q, req, "project.setup_closed", "project", p.id, {});
    });
    res.status(204).end();
  }),
);

const zAddresses = z.object({
  addresses: z.array(z.object({ dir: z.string().max(200), url: zUrl, loginPath: z.string().trim().max(200).optional() }).strict()).min(1).max(5),
  /** Save although an address didn't open (a server that is down for now) */
  anyway: z.boolean().default(false),
}).strict();

WizardRouter.post(
  "/addresses",
  auth(...PERMISSIONS["environments.manage"]),
  validate({ body: zAddresses }),
  handle(async (req, res) => {
    const allowLocal = deps(req).config.ALLOW_LOCAL_TARGETS, body = req.body as z.infer<typeof zAddresses>;
    const p = await scoped(req, (q) => load(q, req, req.params.projectId));
    const frontend = isFrontend(p.stack);
    if (new Set(body.addresses.map((a) => a.dir)).size !== body.addresses.length) throw badRequest("Each app has one address");
    const pick = (setup: ProjectSetup) => body.addresses.map((a) => {
      const app = setup.apps.find((x) => x.dir === a.dir);
      if (!app) throw badRequest(`${a.dir} isn't one of this project's apps`);
      if (app.environmentId) throw badRequest(`${app.name} already has an address; change it on the Environments tab`);
      return { app, url: a.url.replace(/\/+$/, ""), loginPath: a.loginPath || app.loginPath || "/login" };
    });
    const picked = pick(p.setup);
    if (!allowLocal && picked.some((x) => isLoopbackUrl(x.url))) throw badRequest("That address is this computer only. If the app isn't hosted yet, use the CI setup tab: VeriQ can start it inside GitHub.");

    // One GET per address, to the address that was checked, without following redirects; nothing is sent with it
    const checks: SetupRow[] = await Promise.all(picked.map(async ({ app, url, loginPath }) => {
      const path = frontend ? loginPath : app.healthPath ?? "/";
      const full = url + (path.startsWith("/") ? path : `/${path}`);
      const r = await probe(full, { slowMs: SETUP_LIMITS.slowMs, timeoutMs: SETUP_LIMITS.probeTimeoutMs, allowPrivate: allowLocal });
      const row = frontend ? loginPageRow({ name: app.name, baseUrl: url }, full, r) : apiRow(full, r);
      return { ...row, id: app.dir, ...(row.fix ? { fix: row.fix.replaceAll(" (Edit)", "") } : {}) };
    }));
    if (!body.anyway && checks.some((c) => c.status === "fail")) return void res.json({ saved: false, checks });

    await scoped(req, async (q) => {
      // Two presses at once: the second waits here, then finds the addresses saved
      await q("select id from projects where id = $1 for update", [p.id]);
      const { setup } = await load(q, req, p.id);
      const byHost = new Map<string, ReturnType<typeof pick>>();
      for (const x of pick(setup)) { const host = new URL(x.url).host.toLowerCase(); byHost.set(host, [...(byHost.get(host) ?? []), x]); }
      if (!frontend && byHost.size > 1) throw badRequest("An API project has one address");
      const several = byHost.size > 1 || setup.apps.length > body.addresses.length;
      for (const [host, apps] of byHost) {
        const name = several ? `staging-${apps.map((x) => x.app.name).join("-")}`.slice(0, 120) : "staging";
        const webApps = frontend ? apps.map((x) => ({ name: x.app.name, baseUrl: x.url, loginPath: x.loginPath })) : [];
        const [e] = await q<{ id: string }>(
          "insert into environments (org_id, project_id, name, api_base_url, web_apps, domain, verification_token) values (app_org(), $1, $2, $3, $4, $5, $6) returning id",
          [p.id, name, frontend ? null : apps[0].url, JSON.stringify(webApps), host, randomToken(18)]);
        for (const x of apps) { x.app.environmentId = e.id; x.app.loginPath = frontend ? x.loginPath : undefined; }
        await audit(q, req, "environment.created", "environment", e.id, { name, domain: host, disposable: false });
      }
      await q("update projects set setup = $2 where id = $1", [p.id, JSON.stringify(setup)]);
    });
    res.json({ saved: true, checks });
  }),
);
