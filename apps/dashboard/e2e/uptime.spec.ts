/**
 * The Uptime tab against the e2e API and a local site (ALLOW_LOCAL_TARGETS lets VeriQ's server
 * reach 127.0.0.1 here). The scheduler is off in e2e, so checks come from "Check now"; the
 * monitor itself is tested in apps/api/test/uptime.test.ts.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, PASSWORD, dialog, toast, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let site: http.Server, siteUrl = "", token = "", down = false;
let owner: { token: string; orgId: string; email: string }, projectId = "", envId = "";

test.beforeAll(async ({ request }) => {
  site = http.createServer((req, res) => {
    if (req.url === "/.well-known/qa-verification.txt" && token) { res.writeHead(200, { "content-type": "text/plain" }); return res.end(token); }
    if (req.url === "/health") { res.writeHead(down ? 503 : 200, { "content-type": "application/json" }); return res.end(down ? '{"ok":false}' : '{"ok":true}'); }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const email = `uptime-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Uma", email, password: PASSWORD, orgName: "Uptime Org" } })).json();
  owner = { token: r.tokens.accessToken, orgId: r.org.id, email };
  const auth = { authorization: `Bearer ${owner.token}` };
  projectId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name: "Shop API" } })).json()).project.id;
  envId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments`, { headers: auth, data: { name: "Production", apiBaseUrl: siteUrl } })).json()).environment.id;
});
test.afterAll(() => { site?.close(); });

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
}

test("monitor an environment: verify first, turn it on, check now, see it go down and back, then stop", async ({ page, request }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/uptime`);
  const card = page.getByRole("region", { name: "Production" });
  await expect(card).toContainText("Not monitored");
  await expect(card).toContainText("VeriQ only monitors sites their owner has verified");
  await expect(card.getByRole("link", { name: "Verify the domain" })).toHaveAttribute("href", `/o/${owner.orgId}/projects/${projectId}/environments`);

  const auth = { authorization: `Bearer ${owner.token}` };
  token = (await (await request.get(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments/${envId}/verification`, { headers: auth })).json()).instructions.file.content;
  expect((await request.post(`${API}/orgs/${owner.orgId}/projects/${projectId}/environments/${envId}/verify`, { headers: auth })).status()).toBe(200);
  await page.reload();
  await expect(card.getByLabel("Path to check")).toHaveValue("/health");
  await expect(card).toContainText(`VeriQ requests ${siteUrl}/health`);
  await card.getByRole("button", { name: "Turn on monitoring" }).click();
  await toast(page, "Monitoring turned on");
  await expect(card).toContainText("Waiting for the first check");

  await card.getByRole("button", { name: "Check now" }).click();
  await toast(page, /^Up: answered in \d+ ms$/);
  await expect(card.locator(".up-state")).toHaveText("Up");
  const day = card.locator(".up-stat").filter({ hasText: "Last 24 hours" });
  await expect(day).toContainText("100%");
  await expect(day).toContainText("1 check");
  await expect(card.getByRole("img", { name: /^Last 30 days: 1 day\(s\) checked, 1 met the 99\.9% target$/ })).toBeVisible();
  await expect(card).toContainText("No incidents. An incident opens after two failed checks in a row.");

  const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);

  // The site fails: one failed check is "Failing", the second opens an incident
  down = true;
  await page.waitForTimeout(10_500);
  await card.getByRole("button", { name: "Check now" }).click();
  await toast(page, "Down: HTTP 503");
  await expect(card.locator(".up-state")).toHaveText("Failing");
  await page.waitForTimeout(10_500);
  await card.getByRole("button", { name: "Check now" }).click();
  await expect(card.locator(".up-state")).toHaveText("Down");
  await expect(card.getByRole("alert")).toContainText("HTTP 503");
  await expect(card.getByRole("table")).toContainText("Ongoing");
  await expect(day).toContainText("33.3%");

  // Readiness says what is still needed, with a way to the monitor
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/readiness`);
  const item = page.getByTestId("readiness-uptime");
  await expect(item).toContainText("Production is down since");

  // Settings and stopping
  await page.goto(`/o/${owner.orgId}/projects/${projectId}/uptime`);
  down = false;
  await card.getByRole("button", { name: "Settings" }).click();
  await card.getByLabel("Target (%)").fill("99.5");
  await card.getByLabel("How often").selectOption("300");
  await card.getByRole("button", { name: "Save" }).click();
  await toast(page, "Monitor updated");
  await expect(card).toContainText("target 99.5% · every 5 minutes");
  await card.getByRole("button", { name: "Stop monitoring" }).click();
  await dialog(page).getByRole("button", { name: "Stop monitoring" }).click();
  await toast(page, "Monitoring stopped");
  await expect(card.getByRole("button", { name: "Turn on monitoring" })).toBeVisible();

  // Channels can ask for uptime messages
  await page.goto(`/o/${owner.orgId}/notifications`);
  await page.getByRole("button", { name: "New channel" }).click();
  await expect(dialog(page)).toContainText("Environment down");
  await expect(dialog(page)).toContainText("Environment back up");
  expect(errors).toEqual([]);
});
