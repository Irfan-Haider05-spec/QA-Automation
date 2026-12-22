/**
 * The Test cases tab: adding a case (with its problems and its steps in words), approving it, the
 * results of runs, making it blocking after three passes in a row, editing it back to a draft,
 * the way to its issue, import from a file, and the download.
 */
import fs from "node:fs";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, dialog, loginUi, PASSWORD, sampleRun, toast, uploadRun, watchErrors } from "./helpers";

test("a test case from draft to blocking, and back to a draft when it changes", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `cases-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Nida", email, password: PASSWORD, orgName: "Cases Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const orgId = r.org.id as string;
  const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Shop" } })).json()).project.id;
  const base = `${API}/orgs/${orgId}/projects/${projectId}`;
  const key = (await (await request.post(`${base}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  await page.goto("/login");
  await loginUi(page, email);
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${orgId}/projects/${projectId}/runs`);
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Test cases" }).click();
  await expect(page.getByText("No test cases yet")).toBeVisible();

  // The dialog explains what is wrong, then what the case does
  await page.getByRole("button", { name: "Add test cases" }).click();
  await dialog(page).getByLabel("Start from an example").selectOption("browser");
  const text = dialog(page).getByLabel("Test case (JSON)");
  const check = dialog(page).getByTestId("case-check");
  await expect(check).toContainText('Click the button "Filter"');
  expect((await new AxeBuilder({ page }).include("[role=dialog]").analyze()).violations).toEqual([]);
  await text.fill("{ nope");
  await expect(check).toContainText("This isn't valid JSON");
  await text.fill(JSON.stringify({ kind: "api", title: "Total", expected: "15", steps: [{ request: { path: "/x/{{env.QA_DB_URL}}" } }] }));
  await expect(check).toContainText("test cases can't read environment variables");
  await expect(dialog(page).getByRole("button", { name: "Add as drafts" })).toBeDisabled();
  const spec = { kind: "api", title: "The invoice total is right", expected: "The total is 15", why: "Customers pay it", source: [{ kind: "code", ref: "src/invoice.ts:12" }], steps: [{ request: { path: "/api/v1/invoice" }, expect: { json: [{ path: "$.total", equals: 15 }] } }] };
  await text.fill(JSON.stringify(spec));
  await expect(check).toContainText("GET /api/v1/invoice without logging in; expect a 2xx answer, $.total is 15");
  await dialog(page).getByRole("button", { name: "Add as drafts" }).click();
  await toast(page, "1 test case added as a draft");

  const panel = page.getByRole("complementary", { name: "Test case details" });
  await expect(panel).toContainText("TC-1");
  await expect(panel).toContainText("src/invoice.ts:12");
  await expect(panel.getByTestId("case-results")).toContainText("a draft doesn't run");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await panel.getByLabel("Note").fill("Checked with finance");
  await panel.getByRole("button", { name: "Approve" }).click();
  await toast(page, "TC-1 approved: it runs from the next run on");
  await expect(panel).toContainText("“Checked with finance”");
  await expect(panel.getByRole("button", { name: "Make blocking" })).toBeDisabled();

  // Runs with its results
  const caseId = page.url().split("/").pop()!;
  const upload = async (status: "passed" | "failed") => {
    const run = sampleRun(undefined, []) as any;
    run.results.push({ plugin: "test-cases", status, durationMs: 5, cases: [{ name: spec.title, status, testCase: { id: caseId, revision: 1 }, ...(status === "failed" ? { reason: "$.total: expected 15, got 12" } : {}) }],
      findings: status === "failed" ? [{ plugin: "test-cases", severity: "high", category: "regression", title: `Test case failed: ${spec.title}`, target: "TC-1", fingerprint: "case-one-1" }] : [] });
    const up = await uploadRun(request, key, run);
    expect(up.status(), await up.text()).toBe(201);
  };
  await upload("failed");
  await page.reload();
  await expect(panel.getByTestId("case-results")).toContainText("$.total: expected 15, got 12");
  await panel.getByRole("link", { name: "Open its issue" }).click();
  await expect(page.getByRole("complementary", { name: "Issue details" })).toContainText("Test case failed: The invoice total is right");
  for (let i = 0; i < 3; i++) await upload("passed");
  await page.goto(`/o/${orgId}/projects/${projectId}/test-cases/${caseId}`);
  await expect(panel.getByRole("link", { name: "Open its issue" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Make blocking" }).click();
  await toast(page, "TC-1 blocks from the next run on");
  await expect(page.getByRole("table", { name: "Test cases" }).getByRole("row", { name: /The invoice total/ })).toContainText("Blocking");

  // A change is a new version and a draft
  await panel.getByRole("button", { name: "Edit" }).click();
  await dialog(page).getByLabel("Test case (JSON)").fill(JSON.stringify({ ...spec, expected: "The total is 20" }));
  await dialog(page).getByRole("button", { name: "Save as a draft" }).click();
  await toast(page, "TC-1 saved");
  await expect(panel).toContainText("The total is 20");
  await expect(panel.getByRole("button", { name: "Approve" })).toBeVisible();
  await expect(panel.getByTestId("case-results")).toContainText("version 1");

  // Two more from a file; filters; retire; download
  await page.getByRole("button", { name: "Add test cases" }).click();
  await dialog(page).getByLabel("Or open a file").setInputFiles({ name: "cases.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ version: 1, cases: [
    { kind: "manual", title: "The receipt prints", expected: "It prints", steps: ["Print it"] }, { ...spec, title: "Second total" }] })) });
  await expect(check).toContainText("2 test cases ready to add");
  await dialog(page).getByRole("button", { name: "Add as drafts" }).click();
  await toast(page, "2 test cases added as drafts");
  await page.getByLabel("Kind").selectOption("manual");
  const rows = page.getByRole("table", { name: "Test cases" }).locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await rows.getByRole("link").click();
  await panel.getByRole("button", { name: "Approve" }).click();
  await expect(rows).toContainText("Approved");
  await expect(panel.getByRole("button", { name: "Make blocking" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Retire" }).click();
  await dialog(page).getByRole("button", { name: "Retire" }).click();
  await toast(page, "TC-2 retired");
  await expect(page.getByText("No test case matches these filters.")).toBeVisible();
  await page.getByLabel("Kind").selectOption("");
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download JSON" }).click()]);
  const json = JSON.parse(fs.readFileSync((await file.path())!, "utf8"));
  expect([json.version, json.cases.map((c: any) => c.title).sort()]).toEqual([1, ["Second total", "The invoice total is right"]]);
  expect(errors).toEqual([]);
});
