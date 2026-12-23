/**
 * Write with AI: says why it can't be used, asks what must work, shows its progress without a
 * reload, adds drafts marked as AI's, says what it left out and what became of them, stops when the
 * AI can't be reached and goes on later. The model here is a local stand-in.
 */
import http from "node:http";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, dialog, loginUi, PASSWORD, sampleRun, toast, uploadRun, watchErrors } from "./helpers";

const about = { rule: "1", why: "Customers pay it", expected: "Every total is at least 1", severity: "high" };
const step = (field: string) => ({ route: "R1", as: "boss", id: "none", send: [], answer: "ok", check: [{ field, rule: "at_least", value: "1" }] });

test("from the App map to drafts, with a stop on the way", async ({ page, request }) => {
  const asked: string[] = [];
  let release = () => {}, down = false;
  const model = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (down) return void res.destroy();
    asked.push(raw);
    await new Promise<void>((r) => { release = r; });
    const answer = asked.length === 1 ? { rules: [{ rule: "An order is never free", from: "C1" }, { rule: "Orders have a color", from: "map" }], cases: [{ ...about, title: "Order totals are never zero", steps: [step("data[].total")] }, { ...about, title: "Orders have a color", steps: [step("data[].total"), { ...step("count"), as: "nobody" }] }], manual: [] }
      : { rules: [], cases: [], manual: [{ ...about, title: "A refund shows on the statement", steps: ["Refund an order", "Open the statement"] }] };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 200 } }));
  });
  await new Promise<void>((r) => model.listen(4128, "127.0.0.1", r));
  try {
    const errors = watchErrors(page);
    const email = `designer-${Date.now()}@acme.test`;
    const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Nida", email, password: PASSWORD, orgName: "Designer Org" } })).json();
    const headers = { authorization: `Bearer ${r.tokens.accessToken}` }, orgId = r.org.id as string;
    const projectId = (await (await request.post(`${API}/orgs/${orgId}/projects`, { headers, data: { name: "Shop" } })).json()).project.id;
    const base = `${API}/orgs/${orgId}/projects/${projectId}`;
    await page.goto("/login");
    await loginUi(page, email);
    await expect(page).toHaveURL(/\/o\//);
    await page.goto(`/o/${orgId}/projects/${projectId}/test-cases`);

    // AI is off
    await page.getByRole("button", { name: "Write with AI" }).click();
    await expect(dialog(page)).toContainText("An owner or admin can turn it on in Settings");
    await expect(dialog(page).getByRole("button", { name: "Write test cases" })).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "Close" }).last().click();
    expect((await request.put(`${API}/orgs/${orgId}/ai`, { headers, data: { enabled: true } })).status()).toBe(200);

    // Nothing is known yet
    await page.reload();
    await page.getByRole("button", { name: "Write with AI" }).click();
    await expect(dialog(page)).toContainText("doesn't know this app's routes or pages yet");
    const envId = (await (await request.post(`${base}/environments`, { headers, data: { name: "staging", apiBaseUrl: "https://staging.shop.test", webApps: [{ name: "admin", baseUrl: "https://staging.shop.test/admin", loginPath: "/login", account: "boss" }] } })).json()).environment.id;
    expect((await request.post(`${base}/environments/${envId}/credentials`, { headers, data: { name: "boss", role: "ADMIN", identifier: "boss@shop.test", secret: "pw-boss-1" } })).status()).toBe(201);
    const key = (await (await request.post(`${base}/api-keys`, { headers, data: { name: "ci" } })).json()).key;
    const run = sampleRun(envId, []) as any;
    const fields = [{ path: "data[].total", type: "integer" }, { path: "count", type: "integer" }];
    run.results.push({ plugin: "api-smoke", status: "passed", durationMs: 5, findings: [], answers: [{ method: "GET", path: "/api/v1/orders", fields }] });
    run.results.push({ plugin: "web-crawl", status: "passed", durationMs: 5, findings: [], pages: [{ app: "admin", path: "/orders", template: "/orders", status: 200, labels: { headings: ["Orders"], buttons: ["Filter"], fields: [], columns: ["Total"] } }, { app: "admin", path: "/audit-logs", template: "/audit-logs", status: 200 }] });
    const route = (module: string, over: object = {}) => ({ method: "GET", path: `/api/v1/${module}`, apiPath: `/${module}`, module, authRequired: true, roles: [], multipart: false, middlewares: [], ...over });
    run.profile = {
      version: 1, apiPrefix: "/api/v1", healthPath: "/health", login: { path: "/api/v1/auth/login", tokenPath: "t" }, accounts: { boss: { role: "ADMIN" } }, publicRoutes: [], privilegedPrefixes: [],
      tenantIsolation: { owner: "", attacker: "", sharedResources: [], pairs: [], maxIdsPerRoute: 3 }, cors: { allowedOrigins: [], probeOrigin: "https://evil.example" }, pathParams: {}, gateFailOn: "high", web: { slowMs: 3000, ignoreConsole: [], apps: [] },
      routes: [route("orders", { fields: [{ name: "limit", in: "query", type: "integer", required: false }], rules: [{ when: "order.total < 1", says: "An order can't be free", status: 400, at: "src/order.service.ts:12" }] }), route("refunds")],
    };
    expect((await uploadRun(request, key, run)).status()).toBe(201);

    await page.goto(`/o/${orgId}/projects/${projectId}/app-map`);
    const orders = page.getByRole("table", { name: "API routes" }).getByRole("row", { name: /orders/ });
    await orders.getByText("Fields and 1 rule", { exact: true }).click();
    await expect(orders).toContainText("Takes: limit (integer)");
    await expect(orders).toContainText("Answers with: data[].total (integer), count (integer)");
    await expect(orders).toContainText(`order.total < 1: 400 "An order can't be free" src/order.service.ts:12`);
    await page.getByText("What it shows").click();
    await expect(page.getByTestId("app-map-dashboard-admin")).toContainText("Headings: Orders");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.goto(`/o/${orgId}/projects/${projectId}/test-cases`);
    await page.getByRole("button", { name: "Write with AI" }).click();
    const start = dialog(page).getByRole("button", { name: "Write test cases" });
    await expect(start).toBeDisabled();
    await dialog(page).getByLabel("Anything it should know? (optional)").fill("An order is never free.");
    await dialog(page).getByRole("checkbox", { name: /^orders 1 route, fields known, 1 rule in the code/ }).check();
    await dialog(page).getByRole("checkbox", { name: /^refunds 1 route, fields not known yet/ }).check();
    await expect(dialog(page).getByRole("group", { name: "Dashboard: admin" })).toContainText("/orders");
    await expect(dialog(page).getByRole("checkbox", { name: /^\/orders/ })).toBeEnabled();
    await expect(dialog(page).getByRole("checkbox", { name: /^\/audit-logs VeriQ hasn't seen its headings/ })).toBeDisabled();
    await expect(dialog(page)).toContainText("1 page can't be chosen yet");
    await expect(dialog(page)).toContainText("2 parts, one after the other.");
    expect((await new AxeBuilder({ page }).include("[role=dialog]").analyze()).violations).toEqual([]);
    await start.click();
    await toast(page, "VeriQ's AI is writing test cases");

    const status = page.getByTestId("designer-status");
    await expect(status).toContainText("part 1 of 2, orders");
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(1);
    expect(asked[0]).toContain("An order is never free.");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1280, height: 800 });

    // The next part finds the AI gone: the job stops, and what was added stays
    down = true; release();
    await expect(status).toContainText("stopped at part 2 of 2", { timeout: 15_000 });
    const row = page.getByRole("table", { name: "Test cases" }).getByRole("row", { name: /Order totals are never zero/ });
    await expect(row).toContainText("by AI");
    await expect(row).toContainText("Draft");
    down = false;
    await page.getByRole("button", { name: "Go on" }).click();
    await expect.poll(() => asked.length, { timeout: 15_000 }).toBe(2);
    release();
    await expect(status).toContainText("VeriQ's AI added 2 drafts.", { timeout: 15_000 });
    await page.getByText("2 rules it went by").click();
    await expect(page.getByTestId("designer")).toContainText(`An order is never freeFrom the code, src/order.service.ts:12: order.total < 1 gives "An order can't be free"`);
    await expect(page.getByTestId("designer")).toContainText("Orders have a colorThe AI's own idea");
    await page.getByText("1 idea left out").click();
    await expect(page.getByTestId("designer")).toContainText("Orders have a color (orders): step 2 expects nobody to use GET /api/v1/orders");

    await row.getByRole("link").click();
    const panel = page.getByRole("complementary", { name: "Test case details" });
    await expect(panel).toContainText("Written by AI");
    await expect(panel).toContainText("by VeriQ's AI, asked by Nida");
    await expect(panel).toContainText("An order is never free (src/order.service.ts:12)");
    await expect(panel).toContainText("Requirement: An order is never free.");
    await panel.getByRole("button", { name: "Approve" }).click();
    await toast(page, "TC-1 approved");
    await page.reload();
    await expect(page.getByTestId("designer-fate")).toContainText("Written by AI so far: 2. Approved as written: 1. Changed by a person: 0. Retired: 0. Waiting: 1.");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(errors).toEqual([]);
  } finally { release(); model.closeAllConnections(); model.close(); }
});
