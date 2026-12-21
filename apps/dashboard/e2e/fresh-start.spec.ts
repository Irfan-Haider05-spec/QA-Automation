/**
 * A fresh start from the dashboard: older runs stop counting (kept, shown on request), open
 * issues are archived, new runs count; and every run can count again.
 */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, dialog, sampleRun, toast, uploadRun, watchErrors } from "./helpers";

test("start fresh, see only new runs, show the earlier ones, then count every run again", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `fresh-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Fay", email, password: PASSWORD, orgName: "Fresh Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const orgId = r.org.id as string;
  const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Storefront API" } })).json()).project.id;
  const key = (await (await request.post(`${API}/orgs/${orgId}/projects/${projectId}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const first = await uploadRun(request, key, sampleRun(undefined, [{ fp: "fresh-old-1" }, { fp: "fresh-old-2" }]));
  expect(first.status(), await first.text()).toBe(201);
  expect((await uploadRun(request, key, sampleRun(undefined, [{ fp: "fresh-old-1" }, { fp: "fresh-old-2" }]))).status()).toBe(201);

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${orgId}/projects/${projectId}/settings`);
  const panel = page.getByRole("region", { name: "Fresh start" });
  await panel.getByLabel("Why start fresh?").fill("New VeriQ version: start counting again");
  await panel.getByRole("button", { name: "Start fresh", exact: true }).click();
  await toast(page, "Counting from now: 2 earlier runs hidden, 2 open issues archived");
  await expect(panel.getByTestId("fresh-start-status")).toContainText("“New VeriQ version: start counting again”");
  expect(await new AxeBuilder({ page }).include("section[aria-labelledby=pf-h]").analyze().then((x) => x.violations)).toEqual([]);

  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Runs" }).click();
  const banner = page.getByTestId("counted-from");
  await expect(banner).toContainText("a fresh start by Fay: “New VeriQ version: start counting again”");
  await expect(banner).toContainText("2 earlier runs are kept but not shown or counted.");
  await expect(page.getByText("No runs since the fresh start")).toBeVisible();
  await expect(page.locator(".page-head")).toContainText("No open issues");
  await banner.getByRole("button", { name: "Show earlier runs" }).click();
  await expect(page.getByText("Before the fresh start")).toHaveCount(2);
  await banner.getByRole("button", { name: "Hide earlier runs" }).click();

  // A new run counts; an archived issue found again is open again
  expect((await uploadRun(request, key, sampleRun(undefined, [{ fp: "fresh-old-1" }]))).status()).toBe(201);
  await page.reload();
  await expect(page.getByRole("link", { name: /^Open run from/ })).toHaveCount(1);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: /^Issues/ }).click();
  await page.getByRole("button", { name: /^Archived/ }).click();
  await expect(page.getByRole("link", { name: /fresh-old-2/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /fresh-old-1/ })).toHaveCount(0);

  // Start fresh again, any number of times: the run after the first fresh start is hidden too
  await page.goto(`/o/${orgId}/projects/${projectId}/settings`);
  await expect(panel.getByRole("button", { name: "Start fresh", exact: true })).toHaveCount(0);
  await panel.getByLabel("Why start fresh?").fill("Test login fixed: count from here");
  await panel.getByRole("button", { name: "Start fresh again" }).click();
  await toast(page, "Counting from now: 3 earlier runs hidden, 1 open issue archived");
  await expect(panel.getByTestId("fresh-start-status")).toContainText("“Test login fixed: count from here”");
  await expect(panel.getByLabel("Why start fresh?")).toHaveValue("");
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Runs" }).click();
  await expect(page.getByTestId("counted-from")).toContainText("3 earlier runs are kept but not shown or counted.");
  await expect(page.getByText("No runs since the fresh start")).toBeVisible();

  await page.goto(`/o/${orgId}/projects/${projectId}/settings`);
  await panel.getByRole("button", { name: "Count every run again" }).click();
  await dialog(page).getByRole("button", { name: "Count every run again" }).click();
  await toast(page, "Every run counts again; 2 archived issues reopened");
  await expect(panel.getByRole("button", { name: "Start fresh", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Count every run again" })).toHaveCount(0);
  expect(errors).toEqual([]);
});
