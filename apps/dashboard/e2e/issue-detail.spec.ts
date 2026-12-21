/**
 * A frontend issue opened from the Issues tab says where it happens (app, page, account,
 * environment), how to see it again, how to fix it, and what the browser reported.
 */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, sampleRun, uploadRun, watchErrors } from "./helpers";

test("a frontend issue shows where, steps to reproduce, the fix and the browser's errors", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `detail-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Dina", email, password: PASSWORD, orgName: "Detail Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const orgId = r.org.id as string;
  const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Business dashboard" } })).json()).project.id;
  const envId = (await (await request.post(`${API}/orgs/${orgId}/projects/${projectId}/environments`, { headers: auth, data: { name: "Business staging", apiBaseUrl: "http://127.0.0.1:4199/api" } })).json()).environment.id;
  const key = (await (await request.post(`${API}/orgs/${orgId}/projects/${projectId}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const body = sampleRun(envId, [{ fp: "detail-page-js", plugin: "web-crawl" }]);
  const pageUrl = "https://test-business.example.com/insights";
  Object.assign(body.results.find((x) => x.plugin === "web-crawl")!.findings[0], {
    title: "Uncaught JavaScript error: Cannot read properties of undefined (reading 'total')", target: "business /insights", category: "regression", detail: undefined,
    remediation: "Fix the code that throws: the Console tab shows the file and line.",
    evidence: {
      url: pageUrl, app: "business", account: "merchantA (role MERCHANT)", image: "web/business-insights.png",
      steps: ["Log in to the business dashboard as the test account merchantA (role MERCHANT).", `Open ${pageUrl}`, "Open the browser's developer tools (F12): the Console and Network tabs show the same errors."],
      console: ["TypeError: Cannot read properties of undefined (reading 'total')"], requests: ["GET /api/v1/insights/summary → 500"],
      docsUrl: "javascript:alert(1)",
    },
  });
  const up = await uploadRun(request, key, body);
  expect(up.status(), await up.text()).toBe(201);

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${orgId}/projects/${projectId}/issues`);
  await page.getByRole("link", { name: /Uncaught JavaScript error/ }).click();

  const where = page.getByTestId("evidence-where");
  await expect(where).toContainText("App");
  await expect(where).toContainText("business");
  await expect(where).toContainText("Logged in as");
  await expect(where).toContainText("merchantA (role MERCHANT)");
  const link = where.getByRole("link", { name: pageUrl });
  await expect(link).toHaveAttribute("href", pageUrl);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noreferrer");
  const steps = page.getByTestId("evidence-steps").locator("li");
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toHaveText("Log in to the business dashboard as the test account merchantA (role MERCHANT).");
  await expect(page.getByTestId("evidence-fix")).toContainText("Fix the code that throws");
  await expect(page.getByTestId("evidence-console")).toContainText("TypeError: Cannot read properties of undefined");
  await expect(page.getByTestId("evidence-requests")).toContainText("GET /api/v1/insights/summary → 500");
  // No artifact bucket here: the screenshot is named, with where to find it
  await expect(page.getByTestId("evidence-screenshot")).toContainText("Saved with the run's report (web/business-insights.png)");
  // A non-web reference link is never rendered as a link
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(page.getByText("Seen in runs")).toBeVisible();
  await expect(page.getByText("· staging · Business staging")).toBeVisible();
  expect((await new AxeBuilder({ page }).include("[data-testid=evidence]").analyze()).violations).toEqual([]);
  expect(errors).toEqual([]);
});
