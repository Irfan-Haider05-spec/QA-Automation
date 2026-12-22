/**
 * Setup check: can VeriQ log in to each dashboard of the environment? Run by the dashboard's
 * "Check setup" (the hosted runner's setup-check suite), not by test runs. Each dashboard is one
 * case: passed when the login worked, failed with the reason (a setup problem, never an issue).
 */
import { chromium, type Browser } from "playwright";
import type { CaseResult, Finding, QaPlugin } from "../core/types.js";
import { login } from "../web/crawler.js";
import { chromiumLaunchOptions } from "../web/browser-options.js";

export const setupLoginPlugin: QaPlugin = {
  name: "setup-login",
  layer: "web",
  description: "Setup check: logs in to each dashboard once with its test account and reports whether it worked",
  needs: ["webApps"],
  usesTarget: () => false,
  async run(ctx) {
    const findings: Finding[] = [];
    const cases: CaseResult[] = [];
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch(chromiumLaunchOptions());
      for (const app of ctx.config.web.apps.filter((a) => a.baseUrl)) {
        const context = await browser.newContext({ viewport: ctx.config.web.viewport, locale: "en-US" });
        const started = Date.now();
        let why: string | undefined;
        try {
          why = await login(await context.newPage(), app, ctx);
        } catch (e) {
          why = `the login page couldn't be opened (${(e as Error).message.split("\n")[0].slice(0, 200)})`;
        } finally {
          await context.close().catch(() => {});
        }
        cases.push({ name: `${app.name} login`, status: why ? "failed" : "passed", ms: Date.now() - started });
        if (why) findings.push({ plugin: this.name, severity: "high", category: "env", target: `${app.name} login`, title: `Could not log in to the ${app.name} dashboard: ${why}` });
      }
    } finally {
      await browser?.close().catch(() => {});
    }
    return { findings, cases };
  },
};
