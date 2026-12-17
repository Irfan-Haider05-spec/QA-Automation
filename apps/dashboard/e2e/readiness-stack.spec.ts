/**
 * The Readiness tab lists only the items that apply to the project's stack: a web frontend gets
 * no database or API items, and its hints name the browser checks.
 */
import { test, expect } from "@playwright/test";
import { API, PASSWORD, watchErrors } from "./helpers";

test("a web frontend's Readiness: frontend and every-project items only", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `rdstack-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Ria", email, password: PASSWORD, orgName: "Stack Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const projectId = (await (await request.post(`${API}/orgs/${r.org.id}/projects`, { headers: auth, data: { name: "Shop Frontend", stack: "web-frontend" } })).json()).project.id;
  await request.post(`${API}/orgs/${r.org.id}/projects/${projectId}/environments`, { headers: auth, data: { name: "staging", webApps: [{ name: "admin", baseUrl: "https://admin.shop.example", loginPath: "/login" }] } });

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${r.org.id}/projects/${projectId}/readiness`);
  await expect(page.getByTestId("readiness-summary")).toContainText("of 41 applicable items shown to be in place");
  await expect(page.getByTestId("readiness-scope")).toContainText("Items for frontend code, from the project's stack (web frontend). 71 items for other kinds of project are left out.");
  await page.getByRole("button", { name: /^All/ }).click();
  await expect(page.getByRole("heading", { name: "Database and data" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "AI features" })).toHaveCount(0);
  await expect(page.getByTestId("readiness-indexes")).toHaveCount(0);
  await expect(page.getByTestId("readiness-accessibility")).toContainText("Turn on Accessibility to test it.");
  await expect(page.getByTestId("readiness-error-pages")).toContainText("Turn on Error states or Passive security scan to test it.");
  // One kind of code: no filter by kind, no tags
  await expect(page.getByLabel("Kind of code")).toHaveCount(0);
  expect(errors).toEqual([]);
});
