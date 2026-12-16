/**
 * CI integration in the dashboard: API key permissions, run triggers with
 * GitHub links, deployments, and the CI setup tab's generated files.
 */
import http from "node:http";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, dialog, sampleRun, toast, uploadRun, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let owner: { token: string; orgId: string; email: string };
let projectId = "";
let envId = "";
let key = "";

async function apiSignup(request: APIRequestContext, label: string, orgName?: string, createOrg = true) {
  const email = `${label}-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: label, email, password: PASSWORD, orgName, createOrg } })).json();
  return { token: r.tokens.accessToken as string, orgId: r.org?.id as string, email };
}
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
}

test.beforeAll(async ({ request }) => {
  owner = await apiSignup(request, "ci-owner", "CI Org");
  const auth = { authorization: `Bearer ${owner.token}` };
  projectId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Orders API", stack: "node-express" } })).json()).project.id;
  envId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments`, { headers: auth, data: { name: "staging", apiBaseUrl: "https://staging-orders.acme.test" } })).json()).environment.id;
  for (const name of ["merchantA", "merchantB"]) {
    await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments/${envId}/credentials`, { headers: auth, data: { name, role: "MERCHANT", identifier: `${name}@x.test`, secret: "pw-secret-1" } });
  }
});

test("owner creates a key that can read test-account passwords", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/api-keys`);
  await page.getByRole("button", { name: "New API key" }).click();
  await dialog(page).getByLabel("Key name").fill("GitHub Actions");
  await dialog(page).getByLabel(/Can read test-account passwords/).check();
  await dialog(page).getByRole("button", { name: "Create key" }).click();
  await toast(page, 'API key "GitHub Actions" created');
  key = (await dialog(page).getByLabel("API key").textContent())!.trim();
  await expect(dialog(page).getByRole("link", { name: "CI setup" })).toBeVisible();
  await dialog(page).getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("row", { name: /GitHub Actions/ })).toContainText("Upload runs, read test-account passwords");
  expect(errors).toEqual([]);
});

test("runs show their trigger with links to GitHub, and the deployment", async ({ page, request }) => {
  const errors = watchErrors(page);
  // A deploy-triggered run, a PR run and a local run
  const dep = await (await request.post(`${API}/runner/deployments`, { headers: { authorization: `Bearer ${key}` }, data: { environmentId: envId, sha: "deadbeefcafe1234", ref: "staging", version: "v3.1.0" } })).json();
  const git = { sha: "deadbeefcafe1234", ref: "staging", repo: "acme/orders", ciUrl: "https://github.com/acme/orders/actions/runs/55" };
  expect((await uploadRun(request, key, { ...sampleRun(envId, [{ fp: "ci-deploy-1" }]), trigger: "deploy", deploymentId: dep.deployment.id, git })).status()).toBe(201);
  expect((await uploadRun(request, key, { ...sampleRun(undefined, []), trigger: "pr", git: { sha: "abcabcabc999", ref: "feature/x", pr: "42", repo: "acme/orders", ciUrl: "https://github.com/acme/orders/actions/runs/56" } })).status()).toBe(201);
  expect((await uploadRun(request, key, { ...sampleRun(undefined, []), source: "cli", git: undefined })).status()).toBe(201);

  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/runs`);
  const rows = page.locator("table tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Local run");
  await expect(rows.nth(1).getByRole("link", { name: "PR #42" })).toHaveAttribute("href", "https://github.com/acme/orders/pull/42");
  await expect(rows.nth(2).getByRole("link", { name: "Deploy v3.1.0" })).toHaveAttribute("href", "https://github.com/acme/orders/commit/deadbeefcafe1234");

  await rows.nth(2).getByRole("link", { name: /Open run/ }).click();
  await expect(page.getByRole("link", { name: "deadbeef" })).toHaveAttribute("href", "https://github.com/acme/orders/commit/deadbeefcafe1234");
  await expect(page.getByRole("link", { name: "Job log and report artifact" })).toHaveAttribute("href", git.ciUrl);
  await expect(page.locator("dl.kv")).toContainText("v3.1.0");
  expect(errors).toEqual([]);
});

test("CI setup tab generates the workflow and config for this project", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/runs`);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "CI setup" }).click();
  await expect(page.getByRole("heading", { name: "Run the QA agent in GitHub Actions" })).toBeVisible();
  await expect(page.locator(".steps")).toContainText("QA_PLATFORM_API_KEY");
  await expect(page.locator(".steps")).toContainText("https://staging-orders.acme.test");

  const wf = page.getByTestId("file-.github/workflows/qa.yml");
  await expect(wf).toContainText(`QA_PLATFORM_ENV: ${envId}`);
  await expect(wf).toContainText(`QA_PLATFORM_URL: ${new URL(page.url()).origin}`);
  await expect(wf).toContainText('platform-accounts: "true"');
  await expect(wf).toContainText("branches: [staging]");
  await page.getByLabel("Branch that deploys to staging").fill("release");
  await expect(wf).toContainText("branches: [release]");
  // The action comes from this server with the project key: nothing to fill in, no repository named
  await expect(page.getByLabel("GitHub Action", { exact: true })).toHaveCount(0);
  await expect(wf).toContainText('"$QA_PLATFORM_URL/api/v1/runner/action.tgz"');
  await expect(wf).toContainText("uses: ./.veriq-action");

  const cfg = page.getByTestId("file-qa.config.ts");
  await expect(cfg).toContainText('project: "Orders API"');
  await expect(cfg).toContainText("merchantA: { identifier: process.env.QA_MERCHANT_A_ID");
  await expect(cfg).toContainText('owner: "merchantA", attacker: "merchantB"');

  // PR checks only
  await page.getByLabel("Staging environment").selectOption("");
  await expect(wf).not.toContainText("staging:");
  await expect(wf).not.toContainText("QA_PLATFORM_ENV");
  await expect(page.getByLabel("Branch that deploys to staging")).toBeDisabled();

  // Download gives the same file
  await page.getByLabel("Staging environment").selectOption(envId);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("region", { name: "Workflow file" }).getByRole("button", { name: "Download" }).click()]);
  expect(download.suggestedFilename()).toBe("qa.yml");
  const text = await (await download.createReadStream()).toArray().then((c) => Buffer.concat(c).toString("utf8"));
  expect(text).toContain(`QA_PLATFORM_ENV: ${envId}`);

  // Deployments, with the result of the run that checked each one
  const dep = page.getByTestId("deployment-row");
  await expect(dep).toHaveCount(1);
  await expect(dep).toContainText("v3.1.0");
  await expect(dep).toContainText("staging");
  await expect(dep.getByRole("link")).toContainText("Failed");

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  expect(errors).toEqual([]);
});

test("Cloudflare bot protection: the token is checked with Cloudflare, saved, shown only as its zones, removable", async ({ page }) => {
  // A stand-in Cloudflare API on the port the e2e API server is configured with
  const GOOD = "cf_e2e_token_0123456789abcdefghijklmnopq";
  const cf = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const send = (status: number, j: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
      if (req.headers.authorization !== `Bearer ${GOOD}`) return send(403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }] });
      if (req.url!.startsWith("/client/v4/zones?")) return send(200, { success: true, result: [{ id: "z".repeat(32), name: "acme.test" }] });
      return send(200, { success: true, result: req.method === "GET" ? [] : { id: "r".repeat(32) } });
    });
  });
  await new Promise<void>((r) => cf.listen(4127, "127.0.0.1", r));
  try {
    const errors = watchErrors(page);
    await login(page, owner.email);
    await page.goto(`/o/${owner.orgId}/projects/${projectId}/ci`);
    const card = page.getByRole("region", { name: "Cloudflare bot protection" });
    await expect(card).toContainText("Not using Cloudflare bot protection? Skip this.");
    const link = card.getByRole("link", { name: "Create the token in Cloudflare" });
    const prefill = new URL((await link.getAttribute("href"))!);
    expect(JSON.parse(prefill.searchParams.get("permissionGroupKeys")!)).toEqual([{ key: "zone", type: "read" }, { key: "firewall_services", type: "edit" }]);
    await card.getByLabel("Cloudflare API token").fill("cf_wrong_token_0123456789abcdefghijklmn");
    await card.getByRole("button", { name: "Check and save" }).click();
    await expect(card.getByRole("alert")).toContainText("This token can't be used: Cloudflare refused GET /zones: Invalid access token (9109)");
    await card.getByLabel("Cloudflare API token").fill(GOOD);
    await card.getByRole("button", { name: "Check and save" }).click();
    await toast(page, "Cloudflare token checked and saved");
    await expect(card.getByTestId("cloudflare-status")).toContainText("Set. Runs allow their runner on acme.test.");
    await expect(card.getByLabel("Cloudflare API token")).toHaveCount(0);
    expect(await page.content()).not.toContain(GOOD);
    await card.getByRole("button", { name: "Remove token" }).click();
    await dialog(page).getByRole("button", { name: "Remove token" }).click();
    await toast(page, "Cloudflare token removed");
    await expect(card.getByLabel("Cloudflare API token")).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    cf.close();
  }
});

test("without a password-reading key the CI tab explains the env-var route", async ({ page, request }) => {
  const auth = { authorization: `Bearer ${owner.token}` };
  const keys = (await (await request.get(`${API}/orgs/${owner.orgId}/projects/${projectId}/api-keys`, { headers: auth })).json()).apiKeys;
  for (const k of keys) await request.delete(`${API}/orgs/${owner.orgId}/projects/${projectId}/api-keys/${k.id}`, { headers: auth });
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/ci`);
  await expect(page.locator(".alert").filter({ hasText: "Test accounts" })).toContainText("Test accounts are read from CI env vars");
  await expect(page.getByTestId("file-.github/workflows/qa.yml")).toContainText('platform-accounts: "false"');
  await expect(page.locator(".steps").getByRole("link", { name: "Create an API key" })).toBeVisible();
});

test("developers can't create password-reading keys; viewers don't see CI setup", async ({ browser, request }) => {
  const auth = { authorization: `Bearer ${owner.token}` };
  const people: Record<string, { email: string }> = {};
  for (const role of ["developer", "viewer"] as const) {
    const u = await apiSignup(request, `ci-${role}`, undefined, false);
    const inv = await (await request.post(`${API}/orgs/${owner.orgId}/invites`, { headers: auth, data: { email: u.email, role } })).json();
    expect((await request.post(`${API}/invites/accept`, { headers: { authorization: `Bearer ${u.token}` }, data: { token: inv.token } })).status()).toBe(200);
    people[role] = u;
  }
  const dctx = await browser.newContext();
  const dev = await dctx.newPage();
  await login(dev, people.developer.email);
  await dev.goto(`/o/${owner.orgId}/projects/${projectId}/api-keys`);
  await dev.getByRole("button", { name: "New API key" }).click();
  await expect(dialog(dev).getByLabel(/Can read test-account passwords/)).toHaveCount(0);
  await expect(dialog(dev)).toContainText("can only be created by owners and admins");
  await dctx.close();

  const vctx = await browser.newContext();
  const viewer = await vctx.newPage();
  await login(viewer, people.viewer.email);
  await viewer.goto(`/o/${owner.orgId}/projects/${projectId}/runs`);
  await expect(viewer.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "CI setup" })).toHaveCount(0);
  await vctx.close();
});

test("a frontend project: one staging job per dashboard host, waiting for the host's deploy checks", async ({ page, request }) => {
  const errors = watchErrors(page);
  const auth = { authorization: `Bearer ${owner.token}` };
  const project = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Orders dashboards", stack: "web-frontend" } })).json()).project;
  const mkEnv = async (name: string, webApps: object[], account?: string) => {
    const e = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${project.id}/environments`, { headers: auth, data: { name, webApps } })).json()).environment;
    if (account) await request.post(`${API}/orgs/${owner.orgId}/projects/${project.id}/environments/${e.id}/credentials`, { headers: auth, data: { name: account, role: "ADMIN", identifier: `${account}@x.test`, secret: "pw-secret-1" } });
    return e.id as string;
  };
  const adminEnv = await mkEnv("Staging admin", [{ name: "admin", baseUrl: "https://admin-staging.acme.test", loginPath: "/login" }], "admin");
  const bizEnv = await mkEnv("Staging business", [{ name: "business", baseUrl: "https://business-staging.acme.test", loginPath: "/auth/login" }], "owner");
  await mkEnv("Staging API", []);

  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${project.id}/ci`);
  // Environments with dashboards are picked; the API-only one is not
  await expect(page.getByRole("checkbox", { name: /Staging admin/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Staging business/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Staging API/ })).not.toBeChecked();
  await expect(page.locator(".steps")).not.toContainText("QA_STAGING_URL");

  const wf = page.getByTestId("file-.github/workflows/qa.yml");
  await expect(wf).toContainText(`environment: [${adminEnv}, ${bizEnv}]`);
  await expect(wf).toContainText("QA_PLATFORM_ENV: ${{ matrix.environment }}");
  await expect(wf).toContainText(`wait-for-checks: "\${{ github.event_name == 'push' && '*staging*' || '' }}"`);
  await expect(wf).toContainText("checks: read");
  await expect(wf).toContainText('install-browser: "true"');
  await expect(wf).not.toContainText("wait-for-deploy");
  await page.getByLabel("Deploy checks to wait for").fill("Workers Builds: orders-*");
  await expect(wf).toContainText("'Workers Builds: orders-*'");
  // Anything that could break out of the workflow file is refused, and the file keeps a safe value
  await page.getByLabel("Deploy checks to wait for").fill("x' || 'y");
  await expect(page.getByRole("alert").filter({ hasText: "Use letters, digits" })).toBeVisible();
  await expect(wf).toContainText("'*staging*'");
  await page.getByLabel("Deploy checks to wait for").fill("Workers Builds: orders-*");
  // Staging on the team's own runner (bot protection allows its IP); pull requests stay on GitHub's
  await expect(wf).toContainText("runs-on: ubuntu-latest");
  await page.getByLabel("Runner for staging and nightly").fill("self-hosted, veriq");
  await expect(wf).toContainText("runs-on: [self-hosted, veriq]");
  await expect(wf).toContainText("sudo npx playwright install-deps chromium");
  await page.getByLabel("Runner for staging and nightly").fill("self-hosted, ${{ x }}");
  await expect(page.getByRole("alert").filter({ hasText: "Up to 5 labels" })).toBeVisible();
  await expect(wf).not.toContainText("self-hosted");
  await page.getByLabel("Runner for staging and nightly").fill("");

  const cfg = page.getByTestId("file-qa.config.ts");
  await expect(cfg).toContainText("backend: false");
  await expect(cfg).toContainText(`{ name: "admin", baseUrl: "https://admin-staging.acme.test", loginPath: "/login", account: "admin", environment: "${adminEnv}" }`);
  await expect(cfg).toContainText(`{ name: "business", baseUrl: "https://business-staging.acme.test", loginPath: "/auth/login", account: "owner", environment: "${bizEnv}" }`);
  await expect(cfg).toContainText('staging: ["web-crawl", "web-a11y", "web-caching"]');

  // An environment without dashboards would test nothing: the tab says what to add
  await page.getByRole("checkbox", { name: /Staging API/ }).check();
  await expect(page.getByRole("alert").filter({ hasText: "Add the staging dashboards to" })).toContainText("Staging API");
  await page.getByRole("checkbox", { name: /Staging API/ }).uncheck();
  // None ticked: pull-request checks only
  await page.getByRole("checkbox", { name: /Staging admin/ }).uncheck();
  await page.getByRole("checkbox", { name: /Staging business/ }).uncheck();
  await expect(wf).not.toContainText("staging:");
  await expect(wf).not.toContainText("checks: read");

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  expect(errors).toEqual([]);
});
