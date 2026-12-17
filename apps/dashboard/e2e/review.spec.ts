/**
 * Reviewing issues in the dashboard (a real problem, a false positive, not applicable) and the
 * Checks tab: each check's reviews and noise, beta checks advisory, owners choosing the gate.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, sampleRun, toast, uploadRun, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let owner: { token: string; orgId: string; email: string };
let projectId = "", key = "";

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
  owner = await apiSignup(request, "review");
  const auth = { authorization: `Bearer ${owner.token}` };
  projectId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Storefront API" } })).json()).project.id;
  key = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const res = await uploadRun(request, key, sampleRun(undefined, [{ fp: "rev-public-1" }, { fp: "rev-real-1" }, { fp: "rev-wallet-1", plugin: "row-locking", severity: "medium" }]));
  expect(res.status()).toBe(201);
});

test("reviewing an issue: false positive with a reason ignores it; real problem; the Not reviewed filter", async ({ page, request }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/issues`);
  await page.getByLabel("Review").selectOption("unreviewed");
  await expect(page.getByLabel("Review")).toContainText("Not reviewed (3 open)");
  await page.getByRole("link", { name: /Route answers without a token rev-public-1/ }).click();

  const panel = page.getByRole("complementary", { name: "Issue details" });
  const review = panel.getByRole("region", { name: "Review" });
  await expect(review).toContainText("Not reviewed yet");
  await review.getByRole("button", { name: "False positive" }).click();
  await review.getByLabel("Why is this not a real problem?").fill("This route is public by design");
  await review.getByRole("button", { name: "Mark false positive" }).click();
  await toast(page, "Marked as a false positive");
  await expect(review).toContainText("False positive · This route is public by design");
  await expect(panel).toContainText("Ignored");
  expect(await new AxeBuilder({ page }).include(".panel.detail").analyze().then((r) => r.violations)).toEqual([]);

  // The run's next gate skips it: the CI key reads it as a decision
  const d = await (await request.get(`${API}/runner/decisions`, { headers: { authorization: `Bearer ${key}` } })).json();
  expect(d.issues).toEqual([{ fingerprint: "rev-public-1", status: "ignored", reason: "This route is public by design", until: null, verdict: "false_positive" }]);

  await page.goto(`/o/${owner.orgId}/projects/${projectId}/issues`);
  await page.getByLabel("Review").selectOption("unreviewed");
  await expect(page.getByRole("link", { name: /rev-public-1/ })).toHaveCount(0);
  await page.getByRole("link", { name: /Route answers without a token rev-real-1/ }).click();
  await review.getByRole("button", { name: "Real problem" }).click();
  await toast(page, "Marked as a real problem");
  await expect(review).toContainText("Real problem");
  await expect(review.getByRole("button", { name: "Remove review" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the Checks tab: reviews per check, beta checks advisory, owners choose the gate", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, owner.email);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}`);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Checks" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/checks$`));
  const row = (name: string) => page.getByRole("row").filter({ hasText: name });
  await expect(row("API access control")).toContainText("1"); // one false positive, one real
  await expect(row("API access control")).toContainText("50%");
  await expect(row("Balances under concurrency")).toContainText("Beta");
  const gate = page.getByLabel("Gate for Balances under concurrency");
  await expect(gate).toHaveValue("");
  await expect(gate.locator("option:checked")).toHaveText("Default: Advisory (beta)");
  await gate.selectOption("blocking");
  await toast(page, "Balances under concurrency is blocking now");
  await expect(gate).toHaveValue("blocking");
  await gate.selectOption("");
  await toast(page, "Balances under concurrency follows its default again");
  expect(await new AxeBuilder({ page }).include(".panel").analyze().then((r) => r.violations)).toEqual([]);
  expect(errors).toEqual([]);
});
