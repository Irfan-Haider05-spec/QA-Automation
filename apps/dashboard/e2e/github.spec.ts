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
