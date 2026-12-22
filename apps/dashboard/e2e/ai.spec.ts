/**
 * AI in Settings: off at first, needs a key, says what turning it on means, tests the connection,
 * shows exactly what was sent with the secrets taken out, and turns off with the key removed.
 */
import http from "node:http";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, dialog, loginUi, PASSWORD, toast, watchErrors } from "./helpers";

const KEY = ["sk", "ant", "api03", "end-to-end-key-1234567WXYZ"].join("-");

test("AI: add a key, turn it on, see what was sent, remove the key", async ({ page, request }) => {
  const sent: string[] = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.url!.startsWith("/v1/models")) {
      res.statusCode = req.headers["x-api-key"] === KEY ? 200 : 401;
      return res.end(JSON.stringify({ data: [{ id: "claude-sonnet-5-6" }] }));
    }
    sent.push(raw);
    res.setHeader("request-id", "req_e2e");
    res.end(JSON.stringify({ content: [{ type: "text", text: "The connection works." }], stop_reason: "end_turn", usage: { input_tokens: 90, output_tokens: 12 } }));
  });
  await new Promise<void>((r) => provider.listen(4128, "127.0.0.1", r));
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

    const state = page.getByTestId("ai-state");
    await expect(state).toHaveText("Off");
    await expect(page.getByText("Nothing has been sent")).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn AI on" })).toBeDisabled();

    // A key Anthropic doesn't know isn't saved
    await page.getByLabel("Claude API key").fill(`${KEY}x`);
    await page.getByRole("button", { name: "Check and save key" }).click();
    await expect(page.getByRole("alert")).toContainText("doesn't accept this key");
    await page.getByLabel("Claude API key").fill(KEY);
    await page.getByRole("button", { name: "Check and save key" }).click();
    await toast(page, "API key checked and saved");
    await expect(page.getByTestId("ai-key")).toContainText("ending in WXYZ");
    await expect(state).toHaveText("Off");

    const budget = page.getByLabel("Monthly budget (US dollars)");
    await budget.fill("2.5");
    await expect(page.getByText("Enter a whole number")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save AI settings" })).toBeDisabled();
    await budget.fill("25");
    await page.getByLabel("Model").selectOption("claude-haiku-5-5");
    await page.getByRole("button", { name: "Save AI settings" }).click();
    await toast(page, "AI settings saved");
    await expect(page.getByTestId("ai-spend")).toContainText("$0.00 of $25");

    // Turning it on says who gets what
    await page.getByRole("button", { name: "Turn AI on" }).click();
    await expect(dialog(page)).toContainText("sent to Anthropic");
    await expect(dialog(page)).toContainText("Calls stop at $25 a month");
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
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await row.getByRole("button", { name: "What was sent" }).click();
    const detail = page.getByTestId("ai-call-detail");
    await expect(detail).toContainText("[EMAIL_1]");
    await expect(detail).toContainText("[SECRET_1]");
    await expect(detail).not.toContainText("sara@example.com");
    await expect(detail).toContainText("req_e2e");
    await dialog(page).getByRole("button", { name: "Close" }).click();

    // Fits a phone
    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.getByRole("button", { name: "Remove key" }).click();
    await dialog(page).getByRole("button", { name: "Remove key" }).click();
    await toast(page, "API key removed, AI is off");
    await expect(state).toHaveText("Off");
    await expect(page.getByRole("button", { name: "Turn AI on" })).toBeDisabled();
    // Each button did one thing: key refused, key saved, settings, on, test, key removed
    expect(changes).toBe(6);
    // The refused key is the one expected failed request
    expect(errors.filter((e) => !/400/.test(e))).toEqual([]);
  } finally { provider.closeAllConnections(); provider.close(); }
});
