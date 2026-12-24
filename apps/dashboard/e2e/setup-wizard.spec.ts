/**
 * The setup wizard in the browser: repository → address → accounts → pull request → first run,
 * without visiting another page. GitHub's answers come from the test (the e2e API has no GitHub
 * App); projects, addresses, accounts and verification go to the real API and a local site.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, signupUi, watchErrors, orgIdFromUrl } from "./helpers";

const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const REPO = "acme/shop-web";
const app = (dir: string, loginPath: string, roles: string[]) => ({ dir, name: "shop", kind: "frontend", language: "node", framework: "Vite", stack: "web-frontend", start: "", port: 4173, readyPath: "/", loginPath, databases: [], env: {}, secretHints: [], evidence: {}, notes: [], publicDir: `${dir}/public`, roles });
const DETECTED = { repo: REPO, ref: "staging", defaultBranch: "main", branches: ["main", "staging"], deployChecks: "Workers Builds*", notes: [], apps: [app("admin-dashboard-frontend", "/login", ["SUPER_ADMIN"]), app("business-dashboard-frontend", "/auth/login", ["MERCHANT", "VIEWER"])] };

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), "no sideways scroll").toBeLessThanOrEqual(0);
}

/** GitHub as the wizard sees it; `gh` changes while the test runs */
async function github(page: Page, linked = true) {
  const gh = { linked, connect: null as any, pullRequest: "open", runs: [] as any[] };
  await page.route("**/api/v1/orgs/*/github", (r) => json(r, { enabled: true, slug: "veriq", githubUrl: "https://github.com", installations: gh.linked ? [{ installationId: 77, account: "acme", accountType: "Organization", createdAt: new Date().toISOString() }] : [] }));
  await page.route("**/github/installations/77/repos", (r) => json(r, { repos: [{ fullName: REPO, private: true, defaultBranch: "main", archived: false }, { fullName: "acme/empty", private: true, defaultBranch: "main", archived: false }] }));
  await page.route("**/orgs/*/github/detect", (r) => { const b = r.request().postDataJSON(); return json(r, b.repo === REPO ? { ...DETECTED, ref: b.ref ?? "staging" } : { ...DETECTED, repo: b.repo, ref: "main", apps: [], deployChecks: null }); });
  await page.route("**/projects/*/github/connect", (r) => { gh.connect = r.request().postDataJSON(); return json(r, { repo: REPO, baseBranch: "staging", pullRequestUrl: `https://github.com/${REPO}/pull/7`, added: [], updated: [], skipped: [], alreadyConfigured: false }, 201); });
  await page.route("**/api/v1/orgs/*/projects/*/setup", async (r) => {
    if (r.request().method() !== "GET" || !gh.connect) return r.continue();
    const real = await (await r.fetch()).json();
    return json(r, { ...real, connection: { repo: REPO, pullRequestUrl: `https://github.com/${REPO}/pull/7`, connectedAt: new Date().toISOString(), pullRequest: gh.pullRequest }, runs: gh.runs });
  });
  return gh;
}

let site: http.Server, url = "", token = "";
test.beforeAll(async () => {
  site = http.createServer((req, res) => {
    if (req.url === "/.well-known/qa-verification.txt" && token) return void res.writeHead(200, { "content-type": "text/plain" }).end(token);
    const ok = ["/admin/login", "/business/auth/login"].includes(req.url!);
    res.writeHead(ok ? 200 : 404, { "content-type": "text/html" }).end(ok ? "<form></form>" : "no");
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
test.afterAll(() => { site.close(); });

async function account(page: Page, n: number, login: string, role: string, device?: string) {
  const row = page.getByRole("group", { name: new RegExp(`^Account ${n}\\b`) });
  await row.getByLabel("Login email or phone").fill(login);
  await row.getByLabel("Password").fill("a-password");
  await row.getByLabel("Role in your app").fill(role);
  if (device) await row.getByLabel("Device (optional)").fill(device);
}

for (const [label, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`${label}: from the repository to the first run on one page, left and continued on the way`, async ({ page, request }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(size);
    token = "";
    const gh = await github(page);
    const email = `wizard-${label}-${Date.now()}@acme.test`;
    await signupUi(page, "Wiz", email, "Wizard Org");
    await expect(page).toHaveURL(/\/o\//);
    const orgId = orgIdFromUrl(page);
    await page.getByRole("link", { name: "New project" }).click();
    await expect(page).toHaveURL(/\/projects\/new$/);

    // 1. The repository fills in the rest
    await page.getByLabel("Repository", { exact: true }).selectOption(REPO);
    await expect(page.getByLabel("Branch that deploys to staging")).toHaveValue("staging");
    await expect(page.getByRole("checkbox", { name: /admin-dashboard-frontend Vite, login page \/login/ })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /business-dashboard-frontend/ })).toBeChecked();
    await expect(page.getByLabel("Project name")).toHaveValue("shop-web");
    await axe(page);
    await page.screenshot({ path: `e2e-results/wizard-${label}-1.png`, fullPage: true });
    await page.getByRole("button", { name: "Create project and continue" }).click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\/setup$/);

    // 2. A wrong address is told at once; the right ones are saved
    await page.getByLabel("Address of admin").fill(`${url}/admin`);
    await page.getByLabel("Address of business").fill(`${url}/wrong`);
    await expect(page.getByLabel("Login page of business")).toHaveValue("/auth/login");
    await page.getByRole("button", { name: "Check and continue" }).click();
    await expect(page.getByRole("alert")).toContainText("404");
    await expect(page.getByRole("button", { name: "Save anyway" })).toBeVisible();
    await axe(page);
    await page.screenshot({ path: `e2e-results/wizard-${label}-2.png`, fullPage: true });
    await page.getByLabel("Address of business").fill(`${url}/business`);
    await page.getByRole("button", { name: "Check and continue" }).click();

    // Left here: the project says so and brings you back to the same step
    await expect(page.getByLabel("Login email or phone")).toBeVisible();
    const setupUrl = page.url();
    await page.goto(setupUrl.replace(/setup$/, "runs"));
    await page.getByRole("link", { name: "Continue setup" }).click();

    // 3. The account: the role comes from the code, the name from the role
    await expect(page.getByText("Roles in your code: SUPER_ADMIN, MERCHANT, VIEWER")).toBeVisible();
    await expect(page.getByLabel(/^Device/)).toHaveCount(0); // a browser login needs none
    await page.getByRole("button", { name: "Add another account" }).click();
    await account(page, 1, "boss@shop.test", "SUPER_ADMIN");
    await account(page, 2, "shop@shop.test", "MERCHANT");
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled(); // typed, not saved
    await axe(page);
    await page.getByRole("button", { name: "Save accounts" }).click();
    await expect(page.getByLabel("admin logs in as")).toContainText("boss@shop.test");
    await page.getByLabel("business logs in as").selectOption({ label: "shop@shop.test (MERCHANT)" });
    await page.getByText("Try the login now").click();
    await expect(page.getByText("Domain not verified")).toBeVisible();
    await page.screenshot({ path: `e2e-results/wizard-${label}-3.png`, fullPage: true });
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // 4. One button; what is sent is what was picked
    await expect(page.getByRole("checkbox", { name: /Also prove the/ })).toBeChecked();
    await axe(page);
    await page.screenshot({ path: `e2e-results/wizard-${label}-4.png`, fullPage: true });
    await page.getByRole("button", { name: "Open setup pull request" }).click();
    const progress = page.getByTestId("setup-progress");
    await expect(progress).toContainText("Merge the pull request");
    const projectId = /projects\/([0-9a-f-]{36})/.exec(page.url())![1];
    const auth = { authorization: `Bearer ${(await (await request.post(`${API}/auth/login`, { data: { email, password: PASSWORD } })).json()).tokens.accessToken}` };
    const [env, ...more] = (await (await request.get(`${API}/orgs/${orgId}/projects/${projectId}/environments`, { headers: auth })).json()).environments;
    expect(more).toEqual([]); // one host, one environment
    expect(env.webApps.map((a: any) => [a.name, a.account])).toEqual([["admin", "super-admin"], ["business", "merchant"]]);
    expect(gh.connect).toEqual({ installationId: 77, repo: REPO, stagingBranch: "staging", environmentId: env.id, environmentIds: [env.id], deployChecks: "Workers Builds*", verificationFiles: true });

    // Merged and deployed: the domain verifies by itself, then the first run arrives
    token = (await (await request.get(`${API}/orgs/${orgId}/projects/${projectId}/environments/${env.id}/verification`, { headers: auth })).json()).instructions.file.content;
    gh.pullRequest = "merged";
    await page.reload();
    await expect(progress).toContainText("Pull request merged");
    await expect(progress).toContainText("Domain verified");
    await expect(progress).toContainText("it takes a few minutes");
    gh.runs = [{ id: "00000000-0000-4000-8000-000000000001", environmentId: env.id, status: "failed", envError: null, createdAt: new Date().toISOString(), issues: 3 }];
    await page.reload();
    await expect(page.getByRole("heading", { name: "Setup is complete" })).toBeVisible();
    await expect(progress).toContainText("3 problems found");
    await axe(page);
    await page.screenshot({ path: `e2e-results/wizard-${label}-5.png`, fullPage: true });
    gh.connect = null;
    await page.getByRole("button", { name: "See the issues" }).click();
    await expect(page).toHaveURL(/\/issues$/);
    await expect(page.getByText("Continue setup")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("GitHub first; an unknown app by hand; a pull request closed without merging says what to do", async ({ page, baseURL }) => {
  const errors = watchErrors(page);
  const gh = await github(page, false);
  await signupUi(page, "Wiz", `wizard-gh-${Date.now()}@acme.test`, "Wizard Org");
  await expect(page).toHaveURL(/\/o\//);
  const orgId = orgIdFromUrl(page);
  await page.route("**/orgs/*/github/start", (r) => { expect(r.request().postDataJSON()).toEqual({}); const back = `${baseURL}/github/callback?code=c-1&state=state-0123456789abcdef`; return json(r, { installUrl: back, authorizeUrl: back }); });
  await page.route("**/api/v1/github/complete", (r) => { gh.linked = true; return json(r, { orgId, projectId: null, linked: 1 }); });
  await page.goto(`/o/${orgId}/projects/new`);
  await page.getByRole("button", { name: "Install VeriQ on GitHub" }).click();
  await page.getByLabel("Repository", { exact: true }).selectOption("acme/empty"); // back in the wizard, linked

  await expect(page.getByText("didn't recognise an app")).toBeVisible();
  await page.getByLabel("Stack").selectOption("django");
  await page.getByRole("button", { name: "Create project and continue" }).click();
  await page.getByLabel("API address").fill(`${url}/admin/login`);
  await page.getByRole("button", { name: "Check and continue" }).click();
  await page.getByRole("button", { name: "Continue without an account" }).click();
  await expect(page.getByRole("checkbox", { name: /Also prove/ })).toHaveCount(0);
  gh.pullRequest = "closed";
  await page.getByRole("button", { name: "Open setup pull request" }).click();
  await expect(page.getByTestId("setup-progress")).toContainText("closed without merging");
  await axe(page);
  expect(errors).toEqual([]);
});

for (const [label, size] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`${label}: an API asks for its own accounts, says why, and takes several at once`, async ({ page, request }) => {
    const errors = watchErrors(page);
    await page.setViewportSize(size);
    await github(page);
    const email = `wizard-api-${label}-${Date.now()}@acme.test`;
    await signupUi(page, "Api", email, "Api Org");
    await expect(page).toHaveURL(/\/o\//);
    const orgId = orgIdFromUrl(page);
    await page.goto(`/o/${orgId}/projects/new`);
    await page.getByLabel("Repository", { exact: true }).selectOption("acme/empty");
    await page.getByRole("button", { name: "Create project and continue" }).click();
    await page.getByLabel("API address").fill(url);
    await page.getByRole("button", { name: "Check and continue" }).click();

    await expect(page.getByText("Accounts saved for your frontend's project aren't used here")).toBeVisible();
    await expect(page.getByRole("group", { name: /^Account \d/ })).toHaveCount(2);
    await account(page, 1, "a@shop.test", "MERCHANT", "merchant");
    await page.getByRole("button", { name: "Save accounts" }).click(); // the second is left empty
    await expect(page.getByText("Add the second one")).toBeVisible();
    await expect(page.getByRole("group", { name: /^Account \d/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Add another account" }).click();
    await page.getByRole("button", { name: "Add another account" }).click();
    await account(page, 2, "b@shop.test", "MERCHANT", "merchant");
    await account(page, 3, "boss@shop.test", "ADMIN", "admin");
    await axe(page);
    await page.screenshot({ path: `e2e-results/wizard-api-${label}.png`, fullPage: true });

    // The last one is refused: the others are saved, this one stays to be tried again
    await page.route("**/credentials", (r) => r.request().method() === "POST" && r.request().postDataJSON().role === "ADMIN" ? json(r, { error: { code: "bad_request", message: "Try that one again" } }, 400) : r.continue());
    await page.getByRole("button", { name: "Save accounts" }).click();
    await expect(page.getByText("Try that one again")).toBeVisible();
    await expect(page.getByText("Add the second one")).toHaveCount(0);
    await expect(page.getByLabel("Login email or phone")).toHaveValue("boss@shop.test");
    await page.unroute("**/credentials");
    await page.getByRole("button", { name: "Save account" }).click();
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();

    const projectId = /projects\/([0-9a-f-]{36})/.exec(page.url())![1];
    const auth = { authorization: `Bearer ${(await (await request.post(`${API}/auth/login`, { data: { email, password: PASSWORD } })).json()).tokens.accessToken}` };
    const base = `${API}/orgs/${orgId}/projects/${projectId}/environments`;
    const [env] = (await (await request.get(base, { headers: auth })).json()).environments;
    const saved = (await (await request.get(`${base}/${env.id}/credentials`, { headers: auth })).json()).credentials;
    expect(saved.map((c: any) => [c.name, c.identifier, c.role, c.device])).toEqual([["admin", "boss@shop.test", "ADMIN", "admin"], ["merchant", "a@shop.test", "MERCHANT", "merchant"], ["merchant-2", "b@shop.test", "MERCHANT", "merchant"]]);
    expect(errors.filter((e) => !e.includes("400"))).toEqual([]);
  });
}

test("without GitHub on the server, New project is the form as before", async ({ page }) => {
  await signupUi(page, "Hand", `wizard-hand-${Date.now()}@acme.test`, "Hand Org");
  await page.getByRole("link", { name: "New project" }).click();
  await expect(page.getByRole("dialog").getByLabel("Project name")).toBeVisible();
  await page.goto(page.url().replace(/projects.*$/, "projects/new"));
  await expect(page.getByText("isn't connected to GitHub")).toBeVisible();
});
