/**
 * What a team sees once VeriQ runs on a frontend: runs that couldn't log in kept apart from
 * test runs, issues that say what they are, where and how to fix them, and a report whose
 * percentage says what it is based on and which checks ran.
 */
import { test, expect, type Page } from "@playwright/test";
import { API, PASSWORD, uploadRun, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let page: Page;
let errors: string[];
let orgId = "";
let projectId = "";

const LOGIN = { plugin: "web-crawl", severity: "high", category: "env", target: "admin login", fingerprint: "e2e-login-1",
  title: "Could not log in to the admin dashboard: Cloudflare's bot check stopped the browser before the app loaded" };
const A11Y = { plugin: "web-a11y", severity: "medium", category: "quality", target: "admin a11y:button-name", fingerprint: "e2e-a11y-1",
  title: "Buttons must have discernible text (critical)",
  detail: "Where: the admin dashboard, on 2 of 9 page(s) checked: /users, /settings",
  remediation: "Fix any of the following: Element does not have inner text that is visible to screen readers; aria-label attribute does not exist or is empty. Rule button-name: https://dequeuniversity.com/rules/axe/4.10/button-name",
  evidence: { url: "http://127.0.0.1:4199/users", pages: ["/users", "/settings"], elements: [{ selector: "header > button.menu", html: '<button class="menu"><svg></svg></button>', page: "/users" }], docsUrl: "https://dequeuniversity.com/rules/axe/4.10/button-name" } };

function run(findings: any[], envError?: string) {
  const by = (p: string) => findings.filter((f) => f.plugin === p);
  return {
    project: "Rewaldo web", suite: "staging", startedAt: new Date().toISOString(), durationMs: 21000, routesTotal: 0, routesSelected: 0, selectionReason: "all routes", requests: 0,
    results: ["web-crawl", "web-a11y"].map((plugin) => ({ plugin, status: by(plugin).length ? "failed" : "passed", durationMs: 900, findings: by(plugin) })),
    gate: { failOn: "high", passed: !envError, blocking: 0, ...(envError ? { envError } : {}) }, source: "ci", git: { sha: "0f8b07ae11", ref: "staging" },
  };
}

test.beforeAll(async ({ browser, request }) => {
  const email = `sp-${Date.now()}@acme.test`;
  const s = await (await request.post(`${API}/auth/signup`, { data: { name: "Irfan", email, password: PASSWORD, orgName: "TMH Digital" } })).json();
  orgId = s.org.id;
  const auth = { authorization: `Bearer ${s.tokens.accessToken}` };
  projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Rewaldo web" } })).json()).project.id;
  const key = (await (await request.post(`${API}/orgs/${orgId}/projects/${projectId}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  // Two runs stopped by Cloudflare, then one that logged in and found an accessibility issue
  for (const body of [run([LOGIN], LOGIN.title), run([LOGIN], LOGIN.title), run([A11Y])]) expect((await uploadRun(request, key, body)).status()).toBe(201);

  page = await (await browser.newContext()).newPage();
  errors = watchErrors(page);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
});
test.afterAll(async () => {
  expect(errors).toEqual([]);
});

test("runs: test runs and runs that couldn't test the environment are kept apart", async () => {
  await page.goto(`/o/${orgId}/projects/${projectId}/runs`);
  const show = page.getByRole("group", { name: "Show runs" });
  await expect(show.getByRole("button", { name: /Test runs/ })).toContainText("1");
  await expect(show.getByRole("button", { name: /Couldn't test/ })).toContainText("2");
  await expect(page.locator("table tbody tr")).toHaveCount(1);
  await expect(page.locator("table tbody")).toContainText("Passed");
  await show.getByRole("button", { name: /Couldn't test/ }).click();
  await expect(page.locator("table tbody tr")).toHaveCount(2);
  await expect(page.locator("table tbody tr").first()).toContainText("Cloudflare's bot check stopped the browser");
  await expect(page.getByText("They open no issues and don't count in the pass rate.")).toBeVisible();

  await page.locator("table tbody tr").first().getByRole("link").click();
  await expect(page.getByText(/Couldn't test the environment:.*This is a setup problem, not a code finding/)).toBeVisible();
  const findings = page.getByRole("region", { name: "Findings" });
  await expect(findings.locator("tbody tr.clickable")).toContainText("Setup problem");
  await expect(page.getByRole("region", { name: "Plugins" })).toContainText("Dashboard crawl");
});

test("issues: only the code issue, saying how it was found, where it is and how to fix it", async () => {
  await page.goto(`/o/${orgId}/projects/${projectId}/issues`);
  await expect(page.locator("table tbody tr")).toHaveCount(1);
  await expect(page.locator("table tbody tr")).toContainText("medium · Accessibility · admin a11y:button-name");
  await page.locator("table tbody tr").first().click();
  const panel = page.getByRole("complementary", { name: "Issue details" });
  await expect(panel.getByRole("heading", { name: "Where" })).toBeVisible();
  await expect(panel).toContainText("On 2 pages: /users, /settings");
  await expect(panel).toContainText("header > button.menu");
  await expect(panel.getByLabel("Element markup")).toContainText('<button class="menu">');
  await expect(panel.getByRole("heading", { name: "How to fix" })).toBeVisible();
  await expect(panel).toContainText("aria-label attribute does not exist or is empty");
  await expect(panel.getByRole("heading", { name: "How it was found" })).toBeVisible();
  await expect(panel).toContainText("Accessibility (tests the deployed app). On every page of the dashboard crawl, VeriQ ran axe-core");
});

test("report: the percentage says what it counts, which checks ran, and where/how to fix each issue", async () => {
  await page.goto(`/o/${orgId}/reports`);
  const report = page.getByRole("article", { name: /Quality report/ });
  await expect(report.getByTestId("pass-rate")).toHaveText("100%");
  await expect(report).toContainText("of 1 test runs passed the quality gate");
  await expect(report.getByTestId("pass-basis")).toHaveText("A run passes when it finds no new issue at the blocking level. 2 runs couldn't test the environment (setup problems such as a test account that couldn't log in) and aren't counted.");
  const tested = report.getByRole("region", { name: "What was tested" });
  await expect(tested.locator("tbody tr")).toHaveCount(2);
  await expect(tested).toContainText("Accessibility");
  await expect(tested).toContainText("Dashboard crawl");
  const open = report.getByRole("region", { name: "Open issues" });
  await expect(open).toContainText("Accessibility · admin a11y:button-name");
  await expect(open).toContainText("Where: on /users, /settings; element header > button.menu");
  await expect(open).toContainText("How to fix: Fix any of the following: Element does not have inner text");
  await expect(report).not.toContainText("Could not log in");
  await expect(report).not.toContainText("<button");
});
