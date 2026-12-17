/**
 * Form layout: fields side by side in a form grid start at the same height, whatever the length
 * of their hints. Found on the Uptime and CI setup tabs, where a long hint in one column pushed
 * the inputs of the other columns down. Checked on every screen that lays fields out in a grid.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page } from "@playwright/test";
import { API, PASSWORD, watchErrors } from "./helpers";

test.describe.configure({ mode: "serial" });

let site: http.Server, siteUrl = "", token = "";
let owner: { token: string; orgId: string; email: string };
let frontendId = "", backendId = "";

test.beforeAll(async ({ request }) => {
  site = http.createServer((req, res) => {
    if (req.url === "/.well-known/qa-verification.txt" && token) { res.writeHead(200, { "content-type": "text/plain" }); return res.end(token); }
    res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}');
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const email = `layout-${Date.now()}@acme.test`;
  const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Lay", email, password: PASSWORD, orgName: "Layout Org" } })).json();
  owner = { token: r.tokens.accessToken, orgId: r.org.id, email };
  const auth = { authorization: `Bearer ${owner.token}` };
  const project = async (name: string, stack: string) => (await (await request.post(`${API}/orgs/${owner.orgId}/projects`, { headers: auth, data: { name, stack } })).json()).project.id;
  frontendId = await project("Shop Frontend", "web-frontend");
  backendId = await project("Shop API", "node-express");
  for (const name of ["Admin", "Business"]) {
    await request.post(`${API}/orgs/${owner.orgId}/projects/${frontendId}/environments`, { headers: auth, data: { name, webApps: [{ name: name.toLowerCase(), baseUrl: `${siteUrl}/${name.toLowerCase()}`, loginPath: "/login" }] } });
  }
  const envId = (await (await request.post(`${API}/orgs/${owner.orgId}/projects/${backendId}/environments`, { headers: auth, data: { name: "Staging", apiBaseUrl: siteUrl } })).json()).environment.id;
  token = (await (await request.get(`${API}/orgs/${owner.orgId}/projects/${backendId}/environments/${envId}/verification`, { headers: auth })).json()).instructions.file.content;
  expect((await request.post(`${API}/orgs/${owner.orgId}/projects/${backendId}/environments/${envId}/verify`, { headers: auth })).status()).toBe(200);
});
test.afterAll(() => { site?.close(); });

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(owner.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/o\//);
}

/** Fields of each form grid on the screen, grouped by row: the first control of each must start at the same height */
async function misaligned(page: Page) {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const grid of Array.from(document.querySelectorAll(".form-grid"))) {
      const rows = new Map<number, Array<{ label: string; top: number }>>();
      for (const cell of Array.from(grid.children) as HTMLElement[]) {
        const control = cell.querySelector("input:not([type=checkbox]):not([type=radio]), select, textarea") as HTMLElement | null;
        if (!control || !cell.offsetParent) continue;
        // A cell that is a list of checkboxes (or a fieldset) has no single control to line up
        if (cell.tagName === "FIELDSET") continue;
        const row = Math.round(cell.getBoundingClientRect().top);
        const label = (cell.querySelector("label")?.textContent ?? "?").trim();
        rows.set(row, [...(rows.get(row) ?? []), { label, top: Math.round(control.getBoundingClientRect().top) }]);
      }
      for (const cells of rows.values()) {
        const tops = new Set(cells.map((c) => c.top));
        if (tops.size > 1) out.push(cells.map((c) => `${c.label}@${c.top}`).join(" | "));
      }
    }
    return out;
  });
}

const screens: Array<[string, () => string, ((p: Page) => Promise<void>)?]> = [
  ["Uptime (backend)", () => `/o/${owner.orgId}/projects/${backendId}/uptime`],
  ["CI setup (frontend, on a server)", () => `/o/${owner.orgId}/projects/${frontendId}/ci`],
  ["CI setup (frontend, in GitHub)", () => `/o/${owner.orgId}/projects/${frontendId}/ci`, (p) => p.getByLabel(/Not hosted yet/).check()],
  ["CI setup (backend, on a server)", () => `/o/${owner.orgId}/projects/${backendId}/ci`],
  ["CI setup (backend, in GitHub)", () => `/o/${owner.orgId}/projects/${backendId}/ci`, (p) => p.getByLabel(/Not hosted yet/).check()],
  ["Schedules", () => `/o/${owner.orgId}/projects/${backendId}/schedules`],
  ["Environments", () => `/o/${owner.orgId}/projects/${frontendId}/environments`],
  ["Project settings", () => `/o/${owner.orgId}/projects/${backendId}/settings`],
  ["Acceptance", () => `/o/${owner.orgId}/projects/${backendId}/uat`],
];

test("fields side by side start at the same height on every screen with a form grid", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  for (const width of [1440, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, url, prepare] of screens) {
      await page.goto(url());
      await expect(page.locator(".tabs")).toBeVisible();
      await page.waitForLoadState("networkidle");
      if (prepare) await prepare(page);
      expect(await misaligned(page), `${name} at ${width}px`).toEqual([]);
    }
  }
  expect(errors).toEqual([]);
});
