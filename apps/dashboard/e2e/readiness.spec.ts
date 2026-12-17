/**
 * Production readiness in the dashboard: what runs verified, the team's confirmations, and the
 * client report that shows statuses only.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, dialog, toast, uploadRun, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let owner: { token: string; orgId: string; email: string };
let projectId = "", envId = "", key = "";

async function apiSignup(request: APIRequestContext, label: string) {
  const email = `${label}-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: label, email, password: PASSWORD, orgName: `${label} Co`, createOrg: true } })).json();
  return { token: r.tokens.accessToken as string, orgId: r.org.id as string, email };
}
async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
}

test.beforeAll(async ({ request }) => {
  owner = await apiSignup(request, "ready");
  const auth = { authorization: `Bearer ${owner.token}` };
  projectId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Storefront API" } })).json()).project.id;
  envId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments`, { headers: auth, data: { name: "staging", apiBaseUrl: "https://staging.storefront.example" } })).json()).environment.id;
  key = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const res = await uploadRun(request, key, {
    project: "Storefront", suite: "staging", target: "https://staging.storefront.example", startedAt: new Date().toISOString(), durationMs: 900,
    routesTotal: 3, routesSelected: 3, selectionReason: "all", requests: 9, source: "ci", environmentId: envId,
    results: [
      { plugin: "health-cors", status: "passed", durationMs: 5, readiness: { "health-checks": 1, cors: 1, "security-headers": 1 }, findings: [] },
      { plugin: "web-client-security", status: "failed", durationMs: 5, readiness: { xss: 1 }, findings: [{ plugin: "web-client-security", severity: "high", category: "security",
        title: "Search input reflected as script", target: "admin /search", fingerprint: "xss-search-1", readiness: ["xss"], cwe: ["CWE-79"] }] },
    ],
    gate: { failOn: "high", passed: false, blocking: 1 },
  });
  expect(res.status()).toBe(201);
});

test("the Readiness tab: verified items, problems with their issue, and what to turn on", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}`);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Readiness" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/readiness$`));
  const sum = page.getByTestId("readiness-summary");
  // An API project: its 92 items and the cross-site scripting item a run tested; dashboards' items are left out
  await expect(sum).toContainText("of 93 applicable items shown to be in place");
  await expect(page.getByTestId("readiness-scope")).toContainText("Items for backend code, from the project's stack (Node.js (Express)). 15 items for other kinds of project are left out. Wrong? Change the stack in Settings.");
  // Health and CORS from the run; CI/CD and staging from VeriQ's own records of that CI run on a server environment
  await expect(sum).toContainText("4 verified by VeriQ");
  await expect(sum).not.toContainText("in development");
  await expect(sum).toContainText("1 with a problem");

  // "Needs attention" first: the problem, with its issue
  await expect(page.getByRole("button", { name: /^Needs attention/ })).toHaveAttribute("aria-pressed", "true");
  const xss = page.getByTestId("readiness-xss");
  await expect(xss).toContainText("Problem found");
  await xss.getByRole("link", { name: "Search input reflected as script" }).click();
  await expect(page).toHaveURL(/\/issues\//);
  await page.goBack();

  // What to turn on for an item no run tested yet; verified items under their own filter
  await expect(page.getByTestId("readiness-csrf")).toContainText("Turn on Browser security to test it.");
  await page.getByRole("button", { name: /^All/ }).click();
  await expect(page.getByTestId("readiness-accessibility")).toHaveCount(0);
  await expect(page.getByTestId("readiness-indexes")).toBeVisible();
  await page.getByRole("button", { name: /^Verified or confirmed/ }).click();
  await expect(page.getByTestId("readiness-cors")).toContainText("Verified by VeriQ");
  await expect(page.getByTestId("readiness-cors")).toContainText("Tested by Health, headers and CORS");
  await expect(page.getByRole("button", { name: /^In development/ })).toHaveCount(0);
  await page.getByRole("button", { name: /^All/ }).click();
  await expect(page.getByTestId("readiness-timeouts")).toContainText("Not tested yet");
  await expect(page.getByTestId("readiness-timeouts")).toContainText("Turn on Calls to other services to test it.");

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  expect(errors).toEqual([]);
});

test("the team confirms what no tool can test, marks what doesn't apply, and can't confirm what VeriQ checks", async ({ page }) => {
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/readiness`);
  await page.getByRole("button", { name: /^All/ }).click();

  await page.getByRole("button", { name: "Confirm: Backups" }).click();
  const d = dialog(page);
  await expect(d.getByLabel(/Is in place/)).toBeChecked();
  await d.getByLabel("What is in place").fill("Nightly snapshots copied to a second region");
  await d.getByLabel("Evidence link").fill("https://wiki.storefront.example/backups");
  await d.getByRole("button", { name: "Save" }).click();
  await toast(page, "Saved");
  const backups = page.getByTestId("readiness-backups");
  await expect(backups).toContainText("Confirmed by the team");
  await expect(backups).toContainText("Nightly snapshots copied to a second region");
  await expect(backups.getByRole("link", { name: "evidence" })).toHaveAttribute("href", "https://wiki.storefront.example/backups");

  // An item VeriQ checks: only "not applicable"
  await page.getByRole("button", { name: "Mark not applicable: Cross-site request forgery" }).click();
  await expect(d.getByLabel(/Is in place/)).toHaveCount(0);
  await expect(d).toContainText("VeriQ checks this item itself, so only its tests can show it is in place.");
  await d.getByLabel("Why it doesn't apply").fill("The API is token-only; no cookies");
  await d.getByRole("button", { name: "Save" }).click();
  await toast(page, "Saved");
  await expect(page.getByTestId("readiness-csrf")).toContainText("Not applicable");
  await expect(page.getByTestId("readiness-summary")).toContainText("of 92 applicable items");

  await page.getByRole("button", { name: "Remove mark: Cross-site request forgery" }).click();
  await toast(page, "Mark removed");
  await expect(page.getByTestId("readiness-csrf")).toContainText("Not tested yet");
});

test("the client report shows readiness statuses but none of the team's notes or links", async ({ page }) => {
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/readiness`);
  await page.getByRole("link", { name: "Report for clients" }).click();
  await expect(page).toHaveURL(/\/reports\?scope=project&id=/);
  const report = page.getByRole("article", { name: /Quality report for Storefront API/ });
  await expect(report.getByRole("heading", { name: "Production readiness" })).toBeVisible();
  await expect(report.getByTestId("readiness-ready")).toHaveText(/\d+%/);
  const items = report.getByTestId("readiness-items");
  await expect(items.getByRole("row", { name: /Backups/ })).toContainText("Confirmed by the team");
  await expect(items.getByRole("row", { name: /Cross-site scripting/ })).toContainText("1 open problem");
  await expect(items.getByRole("row", { name: /Pagination/ })).toContainText("Not checked");
  await expect(report).not.toContainText("Nightly snapshots");
  await expect(report).not.toContainText("wiki.storefront.example");
});
