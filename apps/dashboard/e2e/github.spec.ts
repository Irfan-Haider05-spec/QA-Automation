/**
 * "Connect GitHub repo" in the CI setup tab. The e2e API runs without a GitHub App, so the
 * enabled flow answers the GitHub endpoints in the browser (page.route); the API side of the
 * same flow is tested against a fake GitHub in apps/api/test/github.test.ts.
 */
import { test, expect, type APIRequestContext, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, dialog, toast, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let owner: { token: string; orgId: string; email: string };
let projectId = "";
let envId = "";

async function apiSignup(request: APIRequestContext, label: string) {
  const email = `${label}-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: label, email, password: PASSWORD, orgName: "GitHub Org" } })).json();
  return { token: r.tokens.accessToken as string, orgId: r.org.id as string, email };
}
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
}
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

test.beforeAll(async ({ request }) => {
  owner = await apiSignup(request, "gh-owner");
  const auth = { authorization: `Bearer ${owner.token}` };
  projectId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Orders API", stack: "node-express" } })).json()).project.id;
  envId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments`, { headers: auth, data: { name: "staging", apiBaseUrl: "https://staging-orders.acme.test" } })).json()).environment.id;
});

test("without a GitHub App on the server, the CI tab shows only the copy-paste setup", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/ci`);
  await expect(page.getByRole("heading", { name: "Set it up", exact: true })).toBeVisible();
  await expect(page.getByTestId("connect-github")).toHaveCount(0);
  await expect(page.getByLabel("GitHub Action", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("file-qa.config.ts")).toContainText("auto: true");
  await page.goto(`/o/${owner.orgId}/guide`);
  await expect(page.getByRole("heading", { name: "Integration guide" })).toBeVisible();
  // The setup steps still apply, with the copy-paste route instead of the GitHub App
  const fast = page.getByTestId("guide-fast-path");
  await expect(fast.getByRole("heading", { name: "Set up a project on this platform" })).toBeVisible();
  await expect(fast).toContainText("copy the workflow and qa.config.ts into the repository, and add the repository secret it lists");
  await expect(fast).not.toContainText("Install VeriQ on GitHub");
  expect(errors).toEqual([]);
});

test("install the app, pick a repository, open the setup pull request, disconnect", async ({ page, baseURL }) => {
  const errors = watchErrors(page);
  const linked: Array<{ installationId: number; account: string; accountType: string; createdAt: string }> = [];
  let connection: null | { repo: string; installationId: number; pullRequestUrl: string; connectedAt: string } = null;
  let connectBody: any, completeBody: any;

  let removedBody: string | null = null;
  await page.route("**/api/v1/orgs/*/github", (r) => json(r, { enabled: true, slug: "veriq", githubUrl: "https://github.com", installations: linked }));
  await page.route("**/api/v1/orgs/*/github/installations/77", async (r) => {
    expect(r.request().method()).toBe("DELETE");
    removedBody = r.request().url();
    linked.splice(0, linked.length);
    await r.fulfill({ status: 204 });
  });
  await page.route("**/api/v1/orgs/*/github/start", async (r) => {
    expect(r.request().postDataJSON()).toEqual({ projectId });
    const back = `${baseURL}/github/callback?code=gh-code-1&installation_id=77&setup_action=install&state=state-0123456789abcdef`;
    await json(r, { installUrl: back, authorizeUrl: back });
  });
  await page.route("**/api/v1/github/complete", async (r) => {
    completeBody = r.request().postDataJSON();
    linked.push({ installationId: 77, account: "acme", accountType: "Organization", createdAt: new Date().toISOString() });
    await json(r, { orgId: owner.orgId, projectId, linked: 1 });
  });
  await page.route("**/api/v1/orgs/*/github/installations/77/repos", (r) =>
    json(r, { repos: [{ fullName: "acme/legacy", private: true, defaultBranch: "main", archived: true }, { fullName: "acme/orders-api", private: true, defaultBranch: "main", archived: false }] }));
  await page.route("**/api/v1/orgs/*/projects/*/github", async (r) => {
    if (r.request().method() === "DELETE") { connection = null; return r.fulfill({ status: 204 }); }
    await json(r, { connection });
  });
  await page.route("**/api/v1/orgs/*/projects/*/github/connect", async (r) => {
    connectBody = r.request().postDataJSON();
    connection = { repo: connectBody.repo, installationId: 77, pullRequestUrl: "https://github.com/acme/orders-api/pull/12", connectedAt: new Date().toISOString() };
    await json(r, { repo: connectBody.repo, baseBranch: connectBody.stagingBranch, pullRequestUrl: connection.pullRequestUrl, added: [".github/workflows/qa.yml", "qa.config.ts"], skipped: [], alreadyConfigured: false }, 201);
  });

  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/ci`);
  const panel = page.getByTestId("connect-github");
  await expect(panel.getByRole("heading", { name: "Connect GitHub repo" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Or set it up by hand" })).toBeVisible();
  // Nothing to fill in before connecting: the workflow gets the action from this server
  await expect(page.getByLabel("GitHub Action", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("file-.github/workflows/qa.yml")).toContainText("uses: ./.veriq-action");
  await expect(panel).toContainText("QA_STAGING_URL");
  // The pull request goes into the staging branch, not production
  await expect(panel).toContainText("opens a pull request with the two files below into staging");

  // GitHub round trip: install → callback → back on this tab
  // (the page is already on the CI tab, so wait for the callback's request, not just the URL)
  await Promise.all([page.waitForRequest("**/api/v1/github/complete"), panel.getByRole("button", { name: "Install VeriQ on GitHub" }).click()]);
  await expect(page).toHaveURL(new RegExp(`/o/${owner.orgId}/projects/${projectId}/ci$`));
  expect(completeBody).toEqual({ code: "gh-code-1", state: "state-0123456789abcdef" });

  await expect(panel.getByLabel("GitHub account", { exact: true })).toContainText("acme (organization)");
  const repoSelect = panel.getByLabel("Repository", { exact: true });
  await expect(repoSelect.locator("option", { hasText: "acme/legacy (archived)" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Open setup pull request" })).toBeDisabled();
  await repoSelect.selectOption("acme/orders-api");
  await panel.getByRole("button", { name: "Open setup pull request" }).click();
  await toast(page, "Setup pull request opened");
  // By default VeriQ's files are updated if the repository already has older ones (reviewed in the pull request)
  expect(connectBody).toEqual({ installationId: 77, repo: "acme/orders-api", environmentId: envId, stagingBranch: "staging", replaceExisting: true });
  await expect(panel.getByRole("status")).toContainText("Secret and variable set on acme/orders-api");
  await expect(panel.getByRole("status")).toContainText("Review and merge the setup pull request into staging");
  await expect(panel.getByRole("link", { name: "Review and merge the setup pull request" })).toHaveAttribute("href", "https://github.com/acme/orders-api/pull/12");
  await expect(panel).toContainText("Connected to acme/orders-api");

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

  await panel.getByRole("button", { name: "Disconnect" }).click();
  await dialog(page).getByRole("button", { name: "Disconnect" }).click();
  await toast(page, "GitHub repository disconnected");
  await expect(panel.getByRole("button", { name: "Open setup pull request" })).toBeVisible();

  // Linked accounts: listed with a link to the installation on GitHub, more can be added, one can be removed
  const accounts = panel.getByRole("table");
  await expect(accounts.getByRole("row", { name: /acme/ })).toContainText("organization");
  await expect(panel.getByRole("link", { name: "Manage acme on GitHub" })).toHaveAttribute("href", "https://github.com/organizations/acme/settings/installations/77");
  await expect(panel.getByRole("button", { name: "Add a GitHub account" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Link an existing installation" })).toBeVisible();
  await panel.getByRole("button", { name: "Remove acme" }).click();
  await expect(dialog(page)).toContainText("VeriQ stays installed on GitHub");
  await dialog(page).getByRole("button", { name: "Remove" }).click();
  await toast(page, "acme removed");
  expect(removedBody).toMatch(new RegExp(`/orgs/${owner.orgId}/github/installations/77$`));
  // With no account left, the panel offers the first install again
  await expect(panel.getByRole("button", { name: "Install VeriQ on GitHub" })).toBeVisible();
  await expect(panel.getByRole("table")).toHaveCount(0);

  // The guide leads with the one-step route when it's available
  await page.goto(`/o/${owner.orgId}/guide`);
  await expect(page.getByTestId("guide-fast-path")).toContainText("Install VeriQ on GitHub");
  expect(errors).toEqual([]);
});

test("the callback explains a missing sign-in code instead of failing silently", async ({ page }) => {
  await login(page, owner.email);
  await page.goto("/github/callback?installation_id=77&setup_action=install&state=state-0123456789abcdef");
  await expect(page.getByRole("heading", { name: "Connecting GitHub" })).toBeVisible();
  await expect(page.locator(".alert.error")).toContainText("Request user authorization (OAuth) during installation");
  await expect(page).toHaveURL(/\/github\/callback$/);
});

test("a frontend project connects every picked environment with its deploy checks", async ({ page, request }) => {
  const errors = watchErrors(page);
  const auth = { authorization: `Bearer ${owner.token}` };
  const project = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Orders dashboards", stack: "web-frontend" } })).json()).project;
  const mkEnv = async (name: string, host: string) =>
    (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${project.id}/environments`, { headers: auth, data: { name, webApps: [{ name: name.split(" ")[1], baseUrl: `https://${host}`, loginPath: "/login" }] } })).json()).environment.id as string;
  const adminEnv = await mkEnv("Staging admin", "admin-staging.acme.test");
  const bizEnv = await mkEnv("Staging business", "business-staging.acme.test");
  let connectBody: any;
  await page.route("**/api/v1/orgs/*/github", (r) => json(r, { enabled: true, slug: "veriq", githubUrl: "https://github.com", installations: [{ installationId: 88, account: "acme", accountType: "Organization", createdAt: new Date().toISOString() }] }));
  await page.route("**/api/v1/orgs/*/github/installations/88/repos", (r) => json(r, { repos: [{ fullName: "acme/orders-web", private: true, defaultBranch: "main", archived: false }] }));
  await page.route("**/api/v1/orgs/*/projects/*/github", (r) => json(r, { connection: null }));
  await page.route("**/api/v1/orgs/*/projects/*/github/connect", async (r) => {
    connectBody = r.request().postDataJSON();
    await json(r, { repo: connectBody.repo, baseBranch: "staging", pullRequestUrl: "https://github.com/acme/orders-web/pull/3", added: ["qa.config.ts"], updated: [".github/workflows/qa.yml"], skipped: [], alreadyConfigured: false }, 201);
  });

  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${project.id}/ci`);
  const panel = page.getByTestId("connect-github");
  // A frontend's URLs are its dashboards: no QA_STAGING_URL variable
  await expect(panel).toContainText("opens a pull request with the two files below into staging");
  await expect(panel).not.toContainText("QA_STAGING_URL");
  await page.getByLabel("Deploy checks to wait for").fill("Workers Builds: orders-*-staging");
  await panel.getByLabel("Repository", { exact: true }).selectOption("acme/orders-web");
  // An invalid check name keeps the button off until it is fixed
  await page.getByLabel("Deploy checks to wait for").fill('a"b');
  await expect(panel.getByRole("button", { name: "Open setup pull request" })).toBeDisabled();
  await page.getByLabel("Deploy checks to wait for").fill("Workers Builds: orders-*-staging");
  // A team that keeps its own versions of the files unticks the update
  const update = panel.getByLabel(/Update VeriQ's files if the repository already has them/);
  await expect(update).toBeChecked();
  await update.uncheck();
  await panel.getByRole("button", { name: "Open setup pull request" }).click();
  await expect(panel.getByRole("status")).toContainText("Secret set on acme/orders-web");
  await expect(panel.getByRole("status")).toContainText("The pull request also updates your current .github/workflows/qa.yml to VeriQ's latest version.");
  await expect(panel.getByRole("status")).toContainText("Review and merge the setup pull request into staging");
  expect(connectBody).toEqual({ installationId: 88, repo: "acme/orders-web", environmentId: adminEnv, environmentIds: [adminEnv, bizEnv], stagingBranch: "staging", deployChecks: "Workers Builds: orders-*-staging", replaceExisting: false });
  expect(errors).toEqual([]);
});

test("an app that isn't hosted yet: the CI tab starts it in GitHub, with its database and secrets, and connects it", async ({ page, request }) => {
  const errors = watchErrors(page);
  const auth = { authorization: `Bearer ${owner.token}` };
  const project = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Solo API", stack: "node-express" } })).json()).project;
  const mk = async (name: string, apiBaseUrl: string) =>
    (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${project.id}/environments`, { headers: auth, data: { name, apiBaseUrl } })).json()).environment.id as string;
  const hosted = await mk("Staging", "https://staging-solo.acme.test");
  const local = await mk("GitHub", "http://127.0.0.1:3000");
  let connectBody: any;
  await page.route("**/api/v1/orgs/*/github", (r) => json(r, { enabled: true, slug: "veriq", githubUrl: "https://github.com", installations: [{ installationId: 88, account: "acme", accountType: "Organization", createdAt: new Date().toISOString() }] }));
  await page.route("**/api/v1/orgs/*/github/installations/88/repos", (r) => json(r, { repos: [{ fullName: "acme/solo", private: true, defaultBranch: "main", archived: false }] }));
  await page.route("**/api/v1/orgs/*/projects/*/github", (r) => json(r, { connection: null }));
  await page.route("**/api/v1/orgs/*/projects/*/github/connect", async (r) => {
    connectBody = r.request().postDataJSON();
    await json(r, { repo: connectBody.repo, baseBranch: "main", pullRequestUrl: "https://github.com/acme/solo/pull/1", added: [".github/workflows/qa.yml", "qa.config.ts"], updated: [], skipped: [], alreadyConfigured: false }, 201);
  });

  // This e2e API lets 127.0.0.1 stand in for real servers (ALLOW_LOCAL_TARGETS); a customer's server
  // marks such an environment as running in GitHub (apps/api/test/github.test.ts checks that side)
  await page.route(`**/api/v1/orgs/*/projects/${project.id}/environments`, async (r) => {
    if (r.request().method() !== "GET") return r.fallback();
    const res = await r.fetch();
    const body = await res.json();
    body.environments = body.environments.map((e: any) => ({ ...e, runsInGitHub: e.id === local }));
    await json(r, body);
  });
  await login(page, owner.email);
  // An environment on 127.0.0.1 runs in GitHub: nothing to verify
  await page.goto(`/o/${owner.orgId}/projects/${project.id}/environments`);
  const localPanel = page.getByRole("region", { name: "Environment GitHub" });
  await expect(localPanel).toContainText("Runs in GitHub");
  await expect(localPanel.getByRole("button", { name: "Verify domain" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Environment Staging" })).toContainText("Tests from GitHub work without this.");

  await page.goto(`/o/${owner.orgId}/projects/${project.id}/ci`);
  // The 127.0.0.1 environment picks "Not hosted yet", the environment and its port
  await expect(page.getByLabel(/Not hosted yet: start it in GitHub for each test/)).toBeChecked();
  await expect(page.getByLabel("Environment", { exact: true })).toHaveValue(local);
  await expect(page.getByLabel("Port")).toHaveValue("3000");
  await expect(page.getByLabel("Branch to test on every push")).toHaveValue("main");
  const wf = page.getByTestId("file-.github/workflows/qa.yml");
  await expect(wf).toContainText('app-start: "npm start"');
  await expect(wf).toContainText("base-url: http://127.0.0.1:3000");
  await expect(wf).toContainText(`QA_PLATFORM_ENV: ${local}`);
  await expect(wf).not.toContainText("wait-for-deploy");
  await expect(page.getByRole("region", { name: "Cloudflare bot protection" })).toHaveCount(0);
  await expect(page.getByLabel("Runner for staging and nightly")).toHaveCount(0);
  await expect(page.locator(".steps")).not.toContainText("QA_STAGING_URL");

  await page.getByLabel(/PostgreSQL/).check();
  await page.getByLabel("Seed command").fill("npm run seed");
  await page.getByLabel("Secrets your app needs").fill("JWT_SECRET, STRIPE_TEST_KEY");
  await expect(wf).toContainText("image: postgres:16");
  await expect(wf).toContainText('DATABASE_URL: "postgres://app:app@127.0.0.1:5432/app"');
  await expect(wf).toContainText("JWT_SECRET: ${{ secrets.JWT_SECRET }}");
  await expect(wf).toContainText('app-seed: "npm run seed"');
  await expect(page.locator(".steps")).toContainText("Add your app's secrets to the repository: JWT_SECRET, STRIPE_TEST_KEY.");

  const panel = page.getByTestId("connect-github");
  await panel.getByLabel("Repository", { exact: true }).selectOption("acme/solo");
  const open = panel.getByRole("button", { name: "Open setup pull request" });
  // Anything that can't go into the workflow keeps the button off, with the reason
  await page.getByLabel("Start command").fill("npm start ${{ secrets.X }}");
  await expect(page.getByRole("alert").filter({ hasText: "Start command: one line of plain text" })).toBeVisible();
  await expect(open).toBeDisabled();
  await page.getByLabel("Start command").fill("node dist/server.js");
  await page.getByLabel("Port").fill("4000");
  await expect(page.getByRole("alert").filter({ hasText: "GitHub uses port 3000, but the app is started on port 4000" })).toBeVisible();
  await expect(open).toBeDisabled();
  await page.getByLabel("Port").fill("3000");
  await page.getByLabel("Environment", { exact: true }).selectOption(hosted);
  await expect(page.getByRole("alert").filter({ hasText: "Staging points to https://staging-solo.acme.test" })).toBeVisible();
  await expect(open).toBeDisabled();
  await page.getByLabel("Environment", { exact: true }).selectOption(local);
  await expect(open).toBeEnabled();

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

  await open.click();
  await expect(panel.getByRole("status")).toContainText("Secret set on acme/solo");
  expect(connectBody).toEqual({
    installationId: 88, repo: "acme/solo", environmentId: local, stagingBranch: "main", replaceExisting: true,
    app: { start: "node dist/server.js", port: 3000, seed: "npm run seed", databases: ["postgres"], secrets: ["JWT_SECRET", "STRIPE_TEST_KEY"] },
  });

  // A hosted app: the server route, as before
  await page.getByLabel(/On a server: your staging, or free hosting/).check();
  await expect(page.getByLabel("Staging environment")).toBeVisible();
  await expect(wf).toContainText("wait-for-deploy");
  await expect(wf).not.toContainText("app-start");
  await expect(page.getByRole("region", { name: "Cloudflare bot protection" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("fill in from the repository: VeriQ reads a Laravel app's setup, shows where each value came from, and fills the form", async ({ page, request }) => {
  const errors = watchErrors(page);
  const auth = { authorization: `Bearer ${owner.token}` };
  const project = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Shop PHP", stack: "node-express" } })).json()).project;
  await request.post(`${API}/orgs/${owner.orgId}/projects/${project.id}/environments`, { headers: auth, data: { name: "GitHub", apiBaseUrl: "http://127.0.0.1:8000" } });
  let detectBody: any;
  await page.route("**/api/v1/orgs/*/github", (r) => json(r, { enabled: true, slug: "veriq", githubUrl: "https://github.com", installations: [{ installationId: 88, account: "acme", accountType: "Organization", createdAt: new Date().toISOString() }] }));
  await page.route("**/api/v1/orgs/*/github/installations/88/repos", (r) => json(r, { repos: [{ fullName: "acme/shop", private: true, defaultBranch: "main", archived: false }, { fullName: "acme/empty", private: true, defaultBranch: "main", archived: false }] }));
  await page.route("**/api/v1/orgs/*/projects/*/github", (r) => json(r, { connection: null }));
  await page.route("**/api/v1/orgs/*/projects/*/github/detect", async (r) => {
    detectBody = r.request().postDataJSON();
    if (detectBody.repo === "acme/empty") return json(r, { repo: "acme/empty", ref: "main", apps: [], notes: ["No package.json, composer.json or Python project file was found."] });
    await json(r, { repo: "acme/shop", ref: detectBody.ref ?? "main", notes: [], apps: [{
      dir: ".", name: "shop", kind: "backend", language: "php", framework: "Laravel", stack: "laravel",
      install: "composer install --no-interaction --prefer-dist --no-progress", build: "php artisan key:generate --force", migrate: "php artisan migrate --force", seed: "php artisan db:seed --force",
      start: "php artisan serve --host=127.0.0.1 --port=8000", port: 8000, readyPath: "/up", databases: ["mysql", "redis"],
      env: { DB_CONNECTION: "mysql", DB_HOST: "127.0.0.1", DB_DATABASE: "app" }, secretHints: ["STRIPE_SECRET_KEY"], envFile: ".env.example",
      evidence: { framework: "composer.json (laravel/framework)", migrate: "database/migrations", readyPath: "bootstrap/app.php:3", "db:mysql": ".env.example:2" },
      notes: ["Check that APP_KEY is generated before the start."],
    }] });
  });
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${project.id}/ci`);
  const card = page.getByRole("region", { name: "Fill in from your repository" });
  await expect(card).toBeVisible();
  const read = card.getByRole("button", { name: "Read the repository" });
  await expect(read).toBeDisabled();

  await card.getByLabel("Repository to read").selectOption("acme/empty");
  await read.click();
  await expect(card.getByTestId("detect-result")).toContainText("No app VeriQ can start was found in acme/empty (main)");
  await expect(card.getByRole("button", { name: "Use these settings" })).toHaveCount(0);

  await card.getByLabel("Repository to read").selectOption("acme/shop");
  await card.getByLabel("Branch").fill("develop");
  await read.click();
  expect(detectBody).toEqual({ installationId: 88, repo: "acme/shop", ref: "develop" });
  const found = card.getByRole("definition");
  await expect(card.getByLabel("What VeriQ found for shop")).toContainText("Laravel backend (PHP)");
  await expect(found.filter({ hasText: "php artisan migrate --force" })).toContainText("from database/migrations");
  await expect(found.filter({ hasText: "/up" })).toContainText("from bootstrap/app.php:3");
  await expect(card).toContainText("STRIPE_SECRET_KEY");
  await expect(card.getByRole("list", { name: "Check these" })).toContainText("APP_KEY");
  await card.getByLabel(/Also change this project's stack from Node.js \/ Express to PHP \/ Laravel/).check();

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

  await card.getByRole("button", { name: "Use these settings" }).click();
  await toast(page, "Filled in from acme/shop: check the settings above");
  await expect(page.getByLabel("Language")).toHaveValue("php");
  await expect(page.getByLabel("Start command")).toHaveValue("php artisan serve --host=127.0.0.1 --port=8000");
  await expect(page.getByLabel("Port")).toHaveValue("8000");
  await expect(page.getByLabel("Migration command")).toHaveValue("php artisan migrate --force");
  await expect(page.getByLabel("Environment variables")).toHaveValue("DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_DATABASE=app");
  await expect(page.getByLabel("Secrets your app needs")).toHaveValue("STRIPE_SECRET_KEY");
  await expect(page.getByLabel(/^MySQL/)).toBeChecked();
  await expect(page.getByLabel(/^Redis/)).toBeChecked();
  const wf = page.getByTestId("file-.github/workflows/qa.yml");
  await expect(wf).toContainText("uses: shivammathur/setup-php@v2");
  await expect(wf).toContainText("extensions: mbstring, intl, bcmath, zip, pdo_mysql, redis");
  await expect(wf).toContainText('app-migrate: "php artisan migrate --force"');
  await expect(wf).toContainText('DB_HOST: "127.0.0.1"');
  await expect(wf).toContainText("app-url: \"http://127.0.0.1:8000/up\"");
  const stack = (await (await request.get(`${API}/orgs/${owner.orgId}/projects/${project.id}`, { headers: auth })).json()).project.stack;
  expect(stack).toBe("laravel");

  // A line that isn't KEY=value keeps the pull request button off, with the reason
  await page.getByLabel("Environment variables").fill("DB_HOST 127.0.0.1");
  await expect(page.getByRole("alert").filter({ hasText: "Environment variables: one KEY=value per line" })).toBeVisible();
  expect(errors).toEqual([]);
});
