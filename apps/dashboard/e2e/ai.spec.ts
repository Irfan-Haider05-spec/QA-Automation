/**
 * AI in Settings: off at first, no key to enter, says where the AI runs before it is turned on, tests
 * the connection, shows exactly what was sent with the secrets taken out, and turns off again.
 */
import http from "node:http";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, dialog, loginUi, PASSWORD, toast, watchErrors } from "./helpers";

test("AI: turn it on without a key, see what was sent, turn it off", async ({ page, request }) => {
  const sent: string[] = [];
  const model = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    sent.push(raw);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ works: true, message: "The connection works." }) }, finish_reason: "stop" }], usage: { prompt_tokens: 1090, completion_tokens: 12 } }));
  });
  await new Promise<void>((r) => model.listen(4128, "127.0.0.1", r));
  try {
    const errors = watchErrors(page);
    let changes = 0;
    page.on("request", (q) => { if (q.method() !== "GET" && /\/ai(\/|$)/.test(q.url())) changes++; });
    const email = `ai-${Date.now()}@acme.test`;
    const r = await (await request.post(`${API}/auth/signup`, { data: { name: "Nida", email, password: PASSWORD, orgName: "AI Org" } })).json();
    await page.goto("/login");
    await loginUi(page, email);
    await expect(page).toHaveURL(/\/o\//);
    await page.goto(`/o/${r.org.id}/settings`);

    const state = page.getByTestId("ai-state"), card = page.getByTestId("ai-settings");
    await expect(state).toHaveText("Off");
    await expect(page.getByText("Nothing has been sent")).toBeVisible();
    await expect(page.getByTestId("ai-use")).toContainText("0 of 1,000,000 tokens");
    await expect(card.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByText(/API key/i)).toHaveCount(0);

    // Turning it on says who gets what
    await page.getByRole("button", { name: "Turn AI on" }).click();
    await expect(dialog(page)).toContainText("this VeriQ server's own network");
    await expect(dialog(page)).toContainText("Calls stop at 1,000,000 tokens a month");
    expect((await new AxeBuilder({ page }).include("[role=dialog]").analyze()).violations).toEqual([]);
    await dialog(page).getByRole("button", { name: "Turn AI on" }).click();
    await toast(page, "AI is on");
    await expect(state).toHaveText("On");
    expect(sent).toEqual([]);

    await page.getByRole("button", { name: "Test the connection" }).click();
    await expect(page.getByText("“The connection works.”")).toBeVisible();
    expect(sent.length).toBe(1);
    const row = page.getByTestId("ai-call");
    await expect(row).toContainText("Connection test");
    await expect(row).toContainText("1 secret, 1 email address");
    await expect(row).toContainText("1,102");
    await expect(page.getByTestId("ai-use")).toContainText("1,102 of 1,000,000 tokens · 1 call");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await row.getByRole("button", { name: "What was sent" }).click();
    const detail = page.getByTestId("ai-call-detail");
    await expect(detail).toContainText("[EMAIL_1]");
    await expect(detail).toContainText("[SECRET_1]");
    await expect(detail).not.toContainText("sara@example.com");
    await expect(detail).toContainText("test-model");
    await dialog(page).getByRole("button", { name: "Close" }).click();

    // Fits a phone
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.getByRole("button", { name: "Turn AI off" }).click();
    await toast(page, "AI is off");
    await expect(state).toHaveText("Off");
    // Each button did one thing: on, test, off
    expect(changes).toBe(3);

    // The server moved to another company's model: off until someone agrees again
    await page.route("**/ai", (route) => route.fulfill({ json: { enabled: false, enabledAt: null, enabledBy: null, receiver: "ai.example.com", receiverChanged: true, month: { tokens: 5, calls: 1, limit: null }, keepTextDays: 30 } }));
    await page.reload();
    await expect(card).toContainText("now runs somewhere else");
    await page.getByRole("button", { name: "Turn AI on" }).click();
    await expect(dialog(page)).toContainText("ai.example.com, another company's service");
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    // A server without AI
    await page.unroute("**/ai");
    await page.route("**/ai", (route) => route.fulfill({ json: { enabled: false, enabledAt: null, enabledBy: null, receiver: null, receiverChanged: false, month: { tokens: 0, calls: 0, limit: null }, keepTextDays: 30 } }));
    await page.reload();
    await expect(card).toContainText("AI isn't set up on this server yet");
    await expect(page.getByRole("button", { name: "Turn AI on" })).toBeDisabled();
    expect(errors).toEqual([]);
  } finally { model.closeAllConnections(); model.close(); }
});
