/**
 * Check setup on the Environments tab, against the e2e API and a local site: the rows and their
 * fixes, the login check filled in by a runner (played here), the links to where each fix is made,
 * and a "Couldn't test" run's link to it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, fakeRunner, sampleRun, uploadRun, watchErrors } from "./helpers";

let site: http.Server, siteUrl = "", token = "";

test.beforeAll(async () => {
  site = http.createServer((req, res) => {
    if (req.url === "/.well-known/qa-verification.txt" && token) { res.writeHead(200, { "content-type": "text/plain" }); return res.end(token); }
    if (req.url === "/api/health") { res.writeHead(200); return res.end("ok"); }
    if (req.url === "/admin/login") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<form></form>"); }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
test.afterAll(() => { site?.close(); });

test("check setup: what to fix and where, the login check filling in, and a failed run's way back to it", async ({ page, request }) => {
  const errors = watchErrors(page);
  const email = `setup-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Sana", email, password: PASSWORD, orgName: "Setup Org" } })).json();
  const auth = { authorization: `Bearer ${r.tokens.accessToken}` };
  const orgId = r.org.id as string;
  const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers: auth, data: { name: "Rewaldo web" } })).json()).project.id;
  const base = `${API}/orgs/${orgId}/projects/${projectId}`;
  const envId = (await (await request.post(`${base}/environments`, { headers: auth, data: { name: "staging", apiBaseUrl: `${siteUrl}/api`, webApps: [
    { name: "admin", baseUrl: `${siteUrl}/admin`, loginPath: "/login", account: "admin-acc" },
    { name: "biz", baseUrl: `${siteUrl}/biz`, loginPath: "/login" },
  ] } })).json()).environment.id;
  expect((await request.post(`${base}/environments/${envId}/credentials`, { headers: auth, data: { name: "admin-acc", role: "ADMIN", identifier: "admin@shop.test", secret: "pw-admin-1" } })).status()).toBe(201);
  token = (await (await request.get(`${base}/environments/${envId}/verification`, { headers: auth })).json()).instructions.file.content;
  expect((await request.post(`${base}/environments/${envId}/verify`, { headers: auth })).status()).toBe(200);

  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
  await page.goto(`/o/${orgId}/projects/${projectId}/environments`);
  const panel = page.getByTestId("setup-check");
  await expect(panel).toContainText("Not checked yet.");
  await panel.getByRole("button", { name: "Check setup" }).click();

  const rowOf = (id: string) => panel.getByTestId(`setup-row-${id}`);
  await expect(rowOf("domain")).toContainText("OK");
  await expect(rowOf("api")).toContainText(`${siteUrl}/api/health answered 200`);
  await expect(rowOf("page:admin")).toContainText("OK");
  await expect(rowOf("page:biz")).toContainText("Fix this");
  await expect(rowOf("page:biz")).toContainText("answered 404 (not found)");
  await expect(rowOf("account:admin")).toContainText("admin logs in as admin-acc (role ADMIN).");
  await expect(rowOf("login:admin")).toContainText("Waiting for VeriQ's runner");
  await expect(panel.getByTestId("setup-summary")).toContainText("1 thing to fix before runs can test staging");
  await expect(panel.getByRole("button", { name: "Check again" })).toBeVisible();
  expect((await new AxeBuilder({ page }).include("[data-testid=setup-check]").analyze()).violations).toEqual([]);

  // The fix's link opens the place to fix it
  await rowOf("page:biz").getByRole("button", { name: "Edit environment" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

  // The runner logs in (played here): the panel fills in without a reload
  const runner = fakeRunner(request);
  const claimed = await runner.claim();
  expect(claimed.job.suite).toBe("setup-check");
  await expect(rowOf("login:admin")).toContainText("Logging in now", { timeout: 8000 });
  await runner.complete(claimed.job.id, { run: {
    project: "Rewaldo web", suite: "staging", startedAt: new Date().toISOString(), durationMs: 4000, routesTotal: 0, routesSelected: 0, selectionReason: "only", requests: 0,
    gate: { failOn: "high", passed: false, blocking: 0 }, source: "hosted",
    results: [{ plugin: "setup-login", status: "failed", durationMs: 4000,
      cases: [{ name: "admin login", status: "passed", ms: 1200 }, { name: "biz login", status: "failed", ms: 900 }],
      findings: [{ plugin: "setup-login", severity: "high", category: "env", fingerprint: "setup-biz-e2e", target: "biz login", title: `Could not log in to the biz dashboard: still on the login page after submitting; the login request POST ${siteUrl}/api/login answered 401 (page says: "Invalid credentials")` }] }],
  } });
  await expect(rowOf("login:admin")).toContainText("Logged in, in 1.2 s.", { timeout: 8000 });
  await expect(rowOf("login:biz")).toContainText("Couldn't log in: still on the login page after submitting; the login request POST");
  await expect(rowOf("login:biz")).toContainText("fix it under Test accounts");
  await rowOf("login:biz").getByRole("link", { name: "Go to test accounts" }).click();
  await expect(page).toHaveURL(new RegExp(`#accounts-${envId}$`));
  // Not a run: the Runs tab has nothing
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Runs" }).click();
  await expect(page.getByTestId("job-row")).toHaveCount(0);

  // A run that couldn't test this environment links back to its setup check
  const key = (await (await request.post(`${base}/api-keys`, { headers: auth, data: { name: "ci" } })).json()).key;
  const failed = sampleRun(envId, []);
  (failed.gate as any).envError = "Could not log in to the admin dashboard";
  const up = await uploadRun(request, key, failed);
  expect(up.status(), await up.text()).toBe(201);
  await page.goto(`/o/${orgId}/projects/${projectId}/runs/${(await up.json()).runId}`);
  await page.getByRole("link", { name: "Check setup" }).click();
  await expect(page).toHaveURL(new RegExp(`/environments#setup-${envId}$`));
  await expect(page.getByTestId("setup-check")).toContainText("Fix this");
  expect(errors).toEqual([]);
});
