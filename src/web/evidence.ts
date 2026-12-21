/**
 * Evidence a person can act on for a problem found in a dashboard: which dashboard and page,
 * which test account VeriQ was logged in as, and the steps to see it again.
 */
import type { Evidence } from "../core/types.js";
import type { QaConfig, WebAppConfig } from "../core/config.js";

type WebApp = Pick<WebAppConfig, "name" | "account">;

/** "merchantA (role MERCHANT)": the account's key and role from the config, never its login */
export function accountLabel(config: QaConfig, app: WebApp): string | undefined {
  if (!app.account) return undefined;
  const role = config.accounts[app.account]?.role;
  return role ? `${app.account} (role ${role})` : app.account;
}

export function pageEvidence(config: QaConfig, app: WebApp, url: string, then: string[] = [], extra: Evidence = {}): Evidence {
  const account = accountLabel(config, app);
  const login = account ? `Log in to the ${app.name} dashboard as the test account ${account}.` : `Log in to the ${app.name} dashboard.`;
  return { url, app: app.name, ...(account ? { account } : {}), steps: [login, `Open ${url}`, ...then], ...extra };
}
