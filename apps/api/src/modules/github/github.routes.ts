/**
 * "Connect GitHub repo": the easiest way onto VeriQ. A developer installs the VeriQ GitHub App,
 * picks a repository, and VeriQ does the rest: creates the project API key, stores it as the
 * repository's Actions secret, sets QA_STAGING_URL, and opens a pull request with the workflow
 * and qa.config.ts. The developer reviews and merges; nothing lands without that review.
 *
 * Linking is proven with the user's own GitHub sign-in (OAuth code): only installations their
 * GitHub account can access are linked. Owners and admins connect; developers can see status.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { APP_DATABASES, APP_LANGUAGES, appProblem, configTs, detectApps, detectRoles, publicDirOf, suggestBranch, suggestDeployChecks, VERIFICATION_FILE, DEPLOY_CHECKS_RE, isLoopbackUrl, RUNNER_LABELS_RE, isFrontend, workflowYaml, type AppInGitHub, type ProjectSetup, type Role } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { ApiError, badRequest, forbidden, handle, notFound, validate } from "../../lib/http.js";
import { audit, deps, loadEnvironment, loadProject, scoped } from "../../lib/context.js";
import { withContext, type Query } from "../../db/index.js";
import { newApiKey, randomToken, sha256 } from "../../lib/crypto.js";
import { GitHubError, REPO_RE, verifyWebhookSignature, type GitHubApp } from "../../lib/github.js";

/** /orgs/:orgId/github */
export const GitHubOrgRouter = Router({ mergeParams: true });
/** /orgs/:orgId/projects/:projectId/github */
export const GitHubProjectRouter = Router({ mergeParams: true });
/** /github: the sign-in callback and GitHub's webhook */
export const GitHubRouter = Router();

const zInstallation = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const zRef = z.string().trim().min(1).max(200).regex(/^(?!\/|.*\/\/|.*\.\.|.*\/$)[\w./-]+$/, "must be a valid branch name");

function app(req: Request): GitHubApp {
  const github = deps(req).github;
  if (!github) throw new ApiError(404, "github_disabled", "Connect GitHub repo isn't set up on this server. Use the files below instead, or ask the operator to configure the GitHub App.");
  return github;
}

/** GitHub failures as API errors, with a hint where the fix is on the GitHub side */
function fromGitHub(e: unknown): unknown {
  if (!(e instanceof GitHubError)) return e;
  if (e.status === 401 || e.status === 403) return new ApiError(403, "github_forbidden", `${e.message}. Check that the VeriQ GitHub App has the permissions it asks for and can access this repository.`);
  if ([400, 404, 409, 422].includes(e.status)) return new ApiError(e.status === 422 ? 409 : e.status, "github_error", e.message);
  return new ApiError(502, "github_unavailable", e.message);
}

async function orgInstallation(q: Query, installationId: number) {
  const [row] = await q<{ installation_id: string; account_login: string }>("select installation_id, account_login from github_installations where installation_id = $1", [installationId]);
  if (!row) throw notFound("GitHub installation");
  return row;
}

const INSTALLATION_COLUMNS = `installation_id::text as "installationId", account_login as "account", account_type as "accountType", created_at as "createdAt"`;

GitHubOrgRouter.get(
  "/",
  auth("owner", "admin", "developer"),
  validate({}),
  handle(async (req, res) => {
    const github = deps(req).github, config = deps(req).config;
    const installations = github ? await scoped(req, (q) => q(`select ${INSTALLATION_COLUMNS} from github_installations order by lower(account_login)`)) : [];
    res.json({ enabled: !!github, slug: github?.slug ?? null, githubUrl: config.GITHUB_URL, installations: installations.map((i: any) => ({ ...i, installationId: Number(i.installationId) })) });
  }),
);

/** Start: a one-time state for the GitHub round trip. Install the App, or (already installed) just sign in to link it. */
GitHubOrgRouter.post(
  "/start",
  auth("owner", "admin"),
  validate({ body: z.object({ projectId: z.string().uuid().nullable().optional() }).strict() }),
  handle(async (req, res) => {
    const github = app(req), state = randomToken(32);
    await scoped(req, async (q) => {
      if (req.body.projectId) await loadProject(q, req, req.body.projectId);
      await q("delete from github_transactions where expires_at <= now()");
      await q("insert into github_transactions (state_hash, org_id, project_id, user_id) values ($1, app_org(), $2, $3)", [sha256(state), req.body.projectId ?? null, req.user!.id]);
    });
    res.json({ installUrl: github.installUrl(state), authorizeUrl: github.authorizeUrl(state) });
  }),
);

GitHubOrgRouter.get(
  "/installations/:installation/repos",
  auth("owner", "admin"),
  validate({}),
  handle(async (req, res) => {
    const github = app(req), installationId = zInstallation.parse(req.params.installation);
    await scoped(req, (q) => orgInstallation(q, installationId));
    try {
      res.json({ repos: await github.repositories(installationId) });
    } catch (e) { throw fromGitHub(e); }
  }),
);

/**
 * What a repository holds, before a project exists for it (the setup wizard): its branches and
 * the one that looks like staging, and the apps in that branch with their roles and folders.
 * Read-only, and no file content is returned.
 */
GitHubOrgRouter.post(
  "/detect",
  auth("owner", "admin"),
  validate({ body: z.object({ installationId: zInstallation, repo: z.string().trim().regex(REPO_RE, "must look like owner/name"), ref: zRef.optional() }).strict() }),
  handle(async (req, res) => {
    const github = app(req), { installationId, repo, ref } = req.body as { installationId: number; repo: string; ref?: string };
    await scoped(req, (q) => orgInstallation(q, installationId));
    try {
      const [{ defaultBranch }, branches] = await Promise.all([github.repository(installationId, repo), github.branches(installationId, repo)]);
      const files = await github.files(installationId, repo, ref ?? suggestBranch(branches, defaultBranch));
      const found = await detectApps(files);
      const apps = [];
      for (const [i, a] of found.apps.entries()) apps.push({ ...a, publicDir: publicDirOf(files.paths, a), roles: i < 5 ? await detectRoles(files, a.dir) : [] });
      res.json({
        repo, ref: files.ref, defaultBranch, branches, apps,
        deployChecks: suggestDeployChecks(files.paths, apps.filter((a) => a.kind === "frontend").map((a) => a.dir)) ?? null,
        notes: files.truncated ? [`${repo} is very large: only part of its file list was read.`, ...found.notes] : found.notes,
      });
    } catch (e) { throw fromGitHub(e); }
  }),
);

GitHubOrgRouter.delete(
  "/installations/:installation",
  auth("owner", "admin"),
  validate({}),
  handle(async (req, res) => {
    const installationId = zInstallation.parse(req.params.installation);
    await scoped(req, async (q) => {
      const row = await orgInstallation(q, installationId);
      await q("update projects set github_installation_id = null where github_installation_id = $1", [installationId]);
      await q("delete from github_installations where installation_id = $1", [installationId]);
      await audit(q, req, "github.unlinked", "github_installation", null, { installationId, account: row.account_login });
    });
    res.status(204).end();
  }),
);

/** The dashboard's /github/callback posts GitHub's code and state here */
GitHubRouter.post(
  "/complete",
  auth(),
  validate({ body: z.object({ code: z.string().min(1).max(200), state: z.string().min(16).max(200) }).strict() }),
  handle(async (req, res) => {
    const github = app(req), db = deps(req).db;
    const [tx] = await withContext(db, { userId: req.user!.id }, (q) =>
      q<{ org_id: string; project_id: string | null }>("delete from github_transactions where state_hash = $1 and user_id = $2 and expires_at > now() returning org_id, project_id", [sha256(req.body.state), req.user!.id]),
    );
    if (!tx) throw badRequest("This GitHub link has expired or was already used. Start again from the project's CI setup tab.");
    // Still an owner or admin of that organization?
    const [m] = await withContext(db, { orgId: tx.org_id, userId: req.user!.id }, (q) =>
      q<{ role: Role; client_ids: string[] | null }>("select role, client_ids from memberships where org_id = $1 and user_id = $2", [tx.org_id, req.user!.id]),
    );
    if (!m || !["owner", "admin"].includes(m.role)) throw forbidden("Only owners and admins can link GitHub");
    req.member = { orgId: tx.org_id, role: m.role, clientIds: m.client_ids };

    let found;
    try { found = await github.userInstallations(req.body.code); } catch (e) { throw fromGitHub(e); }
    const linked = await scoped(req, async (q) => {
      const rows: unknown[] = [];
      for (const i of found) {
        const [row] = await q(`insert into github_installations (org_id, installation_id, account_login, account_type, created_by) values (app_org(), $1, $2, $3, $4)
          on conflict (org_id, installation_id) do update set account_login = excluded.account_login, account_type = excluded.account_type returning ${INSTALLATION_COLUMNS}`, [i.id, i.account, i.accountType, req.user!.id]);
        rows.push(row);
      }
      if (rows.length) await audit(q, req, "github.linked", "github_installation", null, { accounts: found.map((i) => i.account) });
      return rows;
    });
    res.json({ orgId: tx.org_id, projectId: tx.project_id, linked: linked.length });
  }),
);

/** GitHub → VeriQ: when the App is uninstalled, forget the installation everywhere. Signed with GITHUB_WEBHOOK_SECRET. */
GitHubRouter.post(
  "/webhook",
  handle(async (req, res) => {
    const secret = deps(req).config.GITHUB_WEBHOOK_SECRET;
    if (!secret || !Buffer.isBuffer(req.body) || !verifyWebhookSignature(secret, req.body, req.get("x-hub-signature-256"))) {
      throw new ApiError(401, "invalid_signature", "Invalid GitHub webhook signature");
    }
    let event: any;
    try { event = JSON.parse(req.body.toString("utf8")); } catch { throw badRequest("Invalid webhook JSON"); }
    const kind = req.get("x-github-event");
    const id = event?.installation?.id;
    if (kind === "installation" && event?.action === "deleted" && Number.isSafeInteger(id) && id > 0) {
      const [{ removed }] = await withContext(deps(req).db, {}, (q) => q<{ removed: number }>("select qa_github_installation_removed($1) as removed", [id]));
      return void res.json({ ok: true, removed });
    }
    res.json({ ok: true, ignored: true });
  }),
);

const zConnect = z.object({
  installationId: zInstallation,
  repo: z.string().trim().regex(REPO_RE, "must look like owner/name"),
  environmentId: z.string().uuid().nullable(),
  /** Frontend projects: one environment per dashboard host, each tested by its own staging job */
  environmentIds: z.array(z.string().uuid()).min(1).max(5).optional(),
  stagingBranch: zRef.default("staging"),
  /** Frontend projects: the deploy checks the host posts on each commit (Cloudflare, Vercel, Netlify…) */
  deployChecks: z.string().trim().regex(DEPLOY_CHECKS_RE, "may use letters, digits, spaces and : * ? . , / ( ) @ + # - only").optional(),
  /** The staging/nightly jobs' own runner (a fixed IP the site's bot protection allows) */
  runnerLabels: z.string().trim().regex(RUNNER_LABELS_RE, "up to 5 labels, comma-separated: letters, digits, _ . or -").optional(),
  /** Update VeriQ's workflow and qa.config.ts when the repository already has older versions (in the pull request) */
  replaceExisting: z.boolean().default(true),
  /** Setup wizard: put each unverified web app's domain proof into its public folder, in the same pull request */
  verificationFiles: z.boolean().default(false),
  /** The app isn't hosted yet: every run starts it in GitHub and tests it there */
  app: z.object({
    language: z.enum(APP_LANGUAGES).optional(),
    start: z.string().trim(),
    port: z.number().int(),
    install: z.string().trim().optional(),
    build: z.string().trim().optional(),
    migrate: z.string().trim().optional(),
    seed: z.string().trim().optional(),
    dir: z.string().trim().optional(),
    readyPath: z.string().trim().optional(),
    databases: z.array(z.enum(Object.keys(APP_DATABASES) as [keyof typeof APP_DATABASES])).max(4).optional(),
    secrets: z.array(z.string().trim()).max(20).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }).strict().superRefine((a, ctx) => { const p = appProblem(a); if (p) ctx.addIssue({ code: "custom", message: p }); }).optional(),
}).strict();

const PROJECT_GITHUB = `github_repo as "repo", github_installation_id::text as "installationId", github_pr_url as "pullRequestUrl", github_connected_at as "connectedAt"`;

GitHubProjectRouter.get(
  "/",
  auth("owner", "admin", "developer"),
  validate({}),
  handle(async (req, res) => {
    const row = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const [r] = await q<any>(`select ${PROJECT_GITHUB} from projects where id = $1`, [req.params.projectId]);
      return r;
    });
    res.json({ connection: row.repo ? { ...row, installationId: row.installationId ? Number(row.installationId) : null } : null });
  }),
);

/**
 * Detect: read the repository and suggest the setup (framework, commands, port, databases,
 * login path). Read-only: nothing is stored or changed, and no file content is returned. Owners
 * and admins, like the repository list it reads from.
 */
GitHubProjectRouter.post(
  "/detect",
  auth("owner", "admin"),
  validate({ body: z.object({ installationId: zInstallation, repo: z.string().trim().regex(REPO_RE, "must look like owner/name"), ref: zRef.optional() }).strict() }),
  handle(async (req, res) => {
    const github = app(req), { installationId, repo, ref } = req.body as { installationId: number; repo: string; ref?: string };
    await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      await orgInstallation(q, installationId);
    });
    try {
      const files = await github.files(installationId, repo, ref);
      const found = await detectApps(files);
      const notes = files.truncated ? [`${repo} is very large: only part of its file list was read.`, ...found.notes] : found.notes;
      res.json({ repo, ref: files.ref, apps: found.apps, notes });
    } catch (e) { throw fromGitHub(e); }
  }),
);

/** Connect: API key + Actions secret + QA_STAGING_URL + a setup pull request, in one step. */
GitHubProjectRouter.post(
  "/connect",
  auth("owner", "admin"),
  validate({ body: zConnect }),
  handle(async (req, res) => {
    const github = app(req), config = deps(req).config, body = req.body as z.infer<typeof zConnect>;
    const ids = [...new Set(body.environmentIds ?? (body.environmentId ? [body.environmentId] : []))];
    const { project, envs, accounts } = await scoped(req, async (q) => {
      const project = await loadProject(q, req, req.params.projectId);
      await orgInstallation(q, body.installationId);
      const envs = [];
      for (const id of ids) envs.push(await loadEnvironment(q, req, req.params.projectId, id));
      const accounts = envs.length ? await q<{ name: string; role: string; environmentId: string }>(
        `select name, role, environment_id as "environmentId" from credentials where environment_id = any($1::uuid[]) order by array_position($1::uuid[], environment_id), created_at`, [envs.map((e) => e.id)]) : [];
      return { project: project as typeof project & { stack: string; setup: ProjectSetup | null }, envs, accounts };
    });
    const frontend = isFrontend(project.stack);
    if (!frontend && envs.length > 1) throw badRequest("Only a frontend project tests several environments; pick one");
    // A frontend is tested by opening its dashboards: without them the staging job would test nothing
    const bare = frontend ? envs.find((e) => !(e.web_apps ?? []).length) : undefined;
    if (bare) throw badRequest(`Add the staging dashboards to ${bare.name} first (Environments tab → web apps): the staging job opens them in a browser`);
    const env = envs[0] ?? null;
    const appRun = body.app as AppInGitHub | undefined;
    if (appRun) {
      // The app runs inside GitHub: the environment must point there, not at a server
      if (envs.length > 1) throw badRequest("When the app runs in GitHub, pick one environment");
      if (frontend && !env) throw badRequest("Pick the environment that lists your dashboards on http://127.0.0.1:<port>");
      const urls = env ? [env.api_base_url, ...(env.web_apps ?? []).map((w: any) => w.baseUrl)].filter(Boolean) as string[] : [];
      const away = urls.find((u) => !isLoopbackUrl(u));
      if (away) throw badRequest(`${env!.name} points to ${away}. When the app runs in GitHub, its URLs are http://127.0.0.1:${appRun.port}: use an environment with those URLs`);
      if (env?.api_base_url && !frontend && new URL(env.api_base_url).port !== String(appRun.port)) throw badRequest(`${env.name} uses ${env.api_base_url}, but the app is started on port ${appRun.port}`);
    }
    try { await github.repository(body.installationId, body.repo); } catch (e) { throw fromGitHub(e); }

    const k = newApiKey(), keyName = `GitHub ${body.repo}`.slice(0, 120), scopes = ["runs:write", "credentials:read"];
    const keyId = await scoped(req, async (q) => {
      const [row] = await q<{ id: string }>("insert into api_keys (org_id, project_id, name, prefix, key_hash, created_by, scopes) values (app_org(), $1, $2, $3, $4, $5, $6) returning id", [
        project.id, keyName, k.prefix, k.hash, req.user!.id, scopes,
      ]);
      await audit(q, req, "api_key.created", "api_key", row.id, { name: keyName, prefix: k.prefix, scopes, via: "github" });
      return row.id;
    });

    const platformUrl = config.PUBLIC_API_URL ?? `${req.protocol}://${req.get("host")}`;
    const files = [
      { path: ".github/workflows/qa.yml", content: workflowYaml({ platformUrl, environmentId: env?.id ?? null, environmentIds: frontend ? envs.map((e) => e.id) : undefined, stagingBranch: body.stagingBranch, platformAccounts: true, frontend, deployChecks: body.deployChecks, runnerLabels: body.runnerLabels, app: appRun }) },
      { path: "qa.config.ts", content: configTs({ projectName: project.name, stack: project.stack, accounts, webApps: frontend ? envs.flatMap((e) => (e.web_apps ?? []).map((w: any) => ({ ...w, environmentId: e.id }))) : undefined, appInGitHub: !!appRun, backendDir: body.repo === project.setup?.repo ? project.setup.apps[0].dir : undefined }) },
    ];
    const proofs = !body.verificationFiles || body.repo !== project.setup?.repo ? [] : project.setup.apps.flatMap((a) => {
      const e = envs.find((x) => x.id === a.environmentId);
      return e && a.publicDir && !e.verified_at ? [{ path: `${a.publicDir}/${VERIFICATION_FILE}`, content: e.verification_token as string, domain: e.domain as string }] : [];
    });
    files.push(...proofs.map(({ path, content }) => ({ path, content })));
    const dashboard = config.APP_URL ? `${config.APP_URL}/o/${req.member!.orgId}/projects/${project.id}` : null;
    let result;
    try {
      result = await github.setUp({
        installationId: body.installationId,
        repo: body.repo,
        files,
        secrets: { QA_PLATFORM_API_KEY: k.key },
        // A frontend's staging URLs are its dashboards, written into qa.config.ts
        variables: env?.api_base_url && !frontend && !appRun ? { QA_STAGING_URL: env.api_base_url } : {},
        title: "Set up VeriQ QA checks",
        commitMessage: "Set up VeriQ QA checks",
        baseBranch: body.stagingBranch,
        // With a staging environment the workflow tests pushes to that branch, so it must exist
        baseRequired: !!env || !!appRun,
        replaceExisting: body.replaceExisting,
        body: (base) => [
          `This pull request ${base.updated.length ? "sets up VeriQ for" : "adds VeriQ to"} **${project.name}**. It goes into \`${base.branch}\`${base.branch === base.defaultBranch ? "" : `, not \`${base.defaultBranch}\`; your usual release takes it on from there`}.`,
          ...(base.updated.length ? [``, `It replaces your current ${base.updated.map((f) => `\`${f}\``).join(" and ")} with VeriQ's up-to-date version${base.updated.length > 1 ? "s" : ""}. Review the changes in this pull request; if you had edited ${base.updated.length > 1 ? "them" : "it"} (for example login selectors in \`qa.config.ts\`), keep your edits before merging.`] : []),
          ``,
          ...(appRun ? [
            `- \`.github/workflows/qa.yml\`: your app isn't hosted yet, so every run starts it inside GitHub (\`${appRun.start}\` on port ${appRun.port}${appRun.databases?.length ? `, with a fresh ${appRun.databases.map((d) => APP_DATABASES[d].label).join(" and ")}` : ""}${appRun.migrate ? `, its schema from \`${appRun.migrate}\`` : ""}${appRun.seed ? `, filled by \`${appRun.seed}\`` : ""}) and tests it there${frontend ? " in a real browser" : ""}: each pull request's code, each push to \`${body.stagingBranch}\`, and a nightly run. No server, domain or verification is needed.`,
            `- \`qa.config.ts\`: ${frontend ? "the dashboards and the test account each one logs in with" : "VeriQ reads your routes, login route and public routes from the code, so there is nothing to fill in"}.`,
            ...(appRun.secrets?.length ? [``, `Add these repository secrets before merging (Settings → Secrets and variables → Actions); the app gets them as environment variables: ${appRun.secrets.map((n) => `\`${n}\``).join(", ")}.`] : []),
            ...(env ? [``, `The test accounts in ${env.name} must exist in the app's fresh database: create them in your seed command.`] : []),
          ] : frontend ? [
            `- \`.github/workflows/qa.yml\`: scans every pull request for committed secrets${env ? `; after each push to \`${body.stagingBranch}\` it waits until your host's deploy checks (\`${body.deployChecks || "*staging*"}\`) have passed, then opens the dashboards of ${envs.map((e) => e.name).join(" and ")} logged in (JavaScript errors, failed API calls, blank or slow pages, accessibility); nightly it adds Lighthouse` : ""}.`,
            `- \`qa.config.ts\`: the staging dashboards and the test account each one logs in with.`,
            ...proofs.map((p) => `- \`${p.path}\`: a public code that proves ${p.domain} is yours, so VeriQ may also start runs itself (Run now, schedules). You can delete it once the domain is verified.`),
          ] : [
            `- \`.github/workflows/qa.yml\`: checks every pull request${env ? `, tests each deploy of \`${body.stagingBranch}\` and runs a nightly suite against ${env.name}` : ""}.`,
            `- \`qa.config.ts\`: VeriQ reads your routes, login route and public routes from the code, so there is nothing to fill in.`,
          ]),
          ``,
          `Already done by VeriQ: the repository secret \`QA_PLATFORM_API_KEY\`${env?.api_base_url && !frontend && !appRun ? " and the variable `QA_STAGING_URL`" : ""}. Test-account passwords stay in VeriQ's vault.${env ? ` Each run reads the ${appRun ? "" : "staging "}URLs, login pages and test accounts from VeriQ, so you change them there, not in this repository.` : ""}`,
          ...(env && !appRun ? [``, `If Cloudflare's Bot Fight Mode protects your site, add a Cloudflare token in VeriQ (project → CI setup → Cloudflare bot protection): each run then lets its own runner through and removes it afterwards.`] : []),
          ``,
          `Merge this pull request to turn the checks on.${appRun ? " The merge runs the first check right away." : env && base.branch === body.stagingBranch ? ` The merge runs the first check right away on what is deployed now (it changes only VeriQ's files, so there is no new deploy to wait for); after that, each push to \`${body.stagingBranch}\` is tested once it is deployed.` : ""}${(env || appRun) && base.branch !== base.defaultBranch ? ` The nightly suite starts once the workflow also reaches \`${base.defaultBranch}\`: GitHub runs scheduled workflows only from the default branch.` : ""}${dashboard ? ` Results: ${dashboard}` : ""}`,
        ].join("\n"),
      });
    } catch (e) {
      // Nothing usable was set up: the new key must not stay valid
      await scoped(req, (q) => q("update api_keys set revoked_at = now() where id = $1", [keyId]));
      throw fromGitHub(e);
    }

    await scoped(req, async (q) => {
      // The key from an earlier connect is replaced by this one in the repository: retire it
      await q("update api_keys set revoked_at = now() where id = (select github_api_key_id from projects where id = $1) and id <> $2 and revoked_at is null", [project.id, keyId]);
      await q("update projects set github_repo = $2, github_installation_id = $3, github_pr_url = $4, github_connected_at = now(), github_api_key_id = $5 where id = $1", [
        project.id, body.repo, body.installationId, result.pullRequestUrl, keyId,
      ]);
      await audit(q, req, "github.connected", "project", project.id, { repo: body.repo, baseBranch: result.baseBranch, pullRequestUrl: result.pullRequestUrl, added: result.added, updated: result.updated, skipped: result.skipped });
    });
    res.status(201).json({ repo: body.repo, baseBranch: result.baseBranch, pullRequestUrl: result.pullRequestUrl, added: result.added, updated: result.updated, skipped: result.skipped, alreadyConfigured: !result.pullRequestUrl });
  }),
);

/** Disconnect: revoke the repository's API key and forget the link (the files stay in the repository). */
GitHubProjectRouter.delete(
  "/",
  auth("owner", "admin"),
  validate({}),
  handle(async (req, res) => {
    await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const [p] = await q<{ github_repo: string | null }>("select github_repo from projects where id = $1", [req.params.projectId]);
      if (!p.github_repo) throw notFound("GitHub connection");
      await q("update api_keys set revoked_at = now() where id = (select github_api_key_id from projects where id = $1) and revoked_at is null", [req.params.projectId]);
      await q("update projects set github_repo = null, github_installation_id = null, github_pr_url = null, github_connected_at = null, github_api_key_id = null where id = $1", [req.params.projectId]);
      await audit(q, req, "github.disconnected", "project", req.params.projectId, { repo: p.github_repo });
    });
    res.status(204).end();
  }),
);
