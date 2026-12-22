/**
 * The App map tab: what VeriQ knows about a project after one run from CI (routes and who may call
 * them, a dashboard's pages, roles and their accounts, checks), what it doesn't know yet, finding a
 * route, and the JSON download.
 */
import fs from "node:fs";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, sampleRun, uploadRun, watchErrors } from "./helpers";

test("the app map after a run from CI: routes, pages, roles, gaps and the download", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `map-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Hira", email, password: PASSWORD, orgName: "Map Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const orgId = r.org.id as string;
  const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Rewaldo" } })).json()).project.id;
  const base = `${API}/orgs/${orgId}/projects/${projectId}`;
  const envId = (await (await request.post(`${base}/environments`, { headers: auth, data: { name: "staging", apiBaseUrl: "https://staging.rewaldo.test",
    webApps: [{ name: "admin", baseUrl: "https://staging.rewaldo.test/admin", loginPath: "/login", account: "boss" }] } })).json()).environment.id;
  expect((await request.post(`${base}/environments/${envId}/credentials`, { headers: auth, data: { name: "boss", role: "ADMIN", identifier: "boss@rewaldo.test", secret: "pw-boss-1" } })).status()).toBe(201);
  const key = (await (await request.post(`${base}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const run = sampleRun(envId, []) as any;
  run.results.push({ plugin: "web-crawl", status: "passed", durationMs: 5000, findings: [],
    pages: [{ app: "admin", path: "/campaigns", template: "/campaigns", status: 200 }, { app: "admin", path: "/campaigns/7", template: "/campaigns/:id", status: 200 }] });
  run.profile = {
    version: 1, apiPrefix: "/api/v1", healthPath: "/health", login: { path: "/api/v1/auth/login", tokenPath: "data.token" },
    accounts: { boss: { role: "ADMIN" } }, publicRoutes: [], privilegedPrefixes: [],
    tenantIsolation: { owner: "", attacker: "", sharedResources: [], pairs: [], maxIdsPerRoute: 3 },
    cors: { allowedOrigins: [], probeOrigin: "https://evil.example" }, pathParams: {}, gateFailOn: "high",
    web: { slowMs: 3000, ignoreConsole: [], apps: [] },
    routes: [
      { method: "GET", path: "/api/v1/health", apiPath: "/health", module: "system", authRequired: false, roles: [], multipart: false, middlewares: [] },
      { method: "GET", path: "/api/v1/campaigns", apiPath: "/campaigns", module: "campaigns", authRequired: true, roles: [], multipart: false, middlewares: [] },
      { method: "POST", path: "/api/v1/rewards/redeem", apiPath: "/rewards/redeem", module: "rewards", authRequired: true, roles: ["CUSTOMER"], multipart: false, middlewares: [] },
    ],
  };
  const up = await uploadRun(request, key, run);
  expect(up.status(), await up.text()).toBe(201);

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${orgId}/projects/${projectId}/runs`);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "App map" }).click();

  await expect(page.getByTestId("app-map-summary")).toHaveText("1 environment · 3 API routes · 1 dashboard · 2 pages seen · 2 roles · 4 checks run");
  // A role that routes need and no test account has; no tenant pair
  await expect(page.getByTestId("gap-role:CUSTOMER")).toContainText("1 route needs the role CUSTOMER, and no test account has it");
  await expect(page.getByTestId("gap-tenancy")).toBeVisible();

  const routes = page.getByRole("table", { name: "API routes" });
  await expect(routes.locator("tbody tr")).toHaveCount(3);
  await expect(routes.getByRole("row", { name: /POST \/api\/v1\/rewards\/redeem/ })).toContainText("Roles: CUSTOMER");
  await page.getByLabel("Find a route").fill("campaign");
  await expect(routes.locator("tbody tr")).toHaveCount(1);
  await page.getByLabel("Find a route").fill("");
  await page.getByLabel("Who may call").selectOption("public");
  await expect(routes.locator("tbody tr")).toHaveCount(1);
  await expect(routes.locator("tbody tr")).toContainText("Anyone");

  const dash = page.getByTestId("app-map-dashboard-admin");
  await expect(dash).toContainText("Login at /login as boss · 2 pages seen");
  await expect(dash.getByRole("row", { name: /\/campaigns\/7 \(\/campaigns\/:id\)/ })).toBeVisible();
  await expect(page.getByRole("table", { name: "Roles" }).getByRole("row", { name: /ADMIN/ })).toContainText("boss (staging)");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download JSON" }).click()]);
  expect(file.suggestedFilename()).toBe("rewaldo-app-map.json");
  const json = JSON.parse(fs.readFileSync((await file.path())!, "utf8"));
  expect([json.version, json.api.counts.total, json.dashboards[0].pages.length]).toEqual([1, 3, 2]);
  expect(JSON.stringify(json)).not.toContain("pw-boss");
  expect(JSON.stringify(json)).not.toContain("boss@rewaldo.test");
  expect(errors).toEqual([]);
});
