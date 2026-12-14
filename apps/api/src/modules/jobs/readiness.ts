/**
 * Can the hosted runner test this environment, and with which checks?
 * Shared by "Run now", schedules and the dashboard's status endpoint, so the
 * UI shows exactly the reasons the API would give.
 */
import { isLoopbackUrl } from "@qa/shared";
import type { Query } from "../../db/index.js";

export interface Readiness {
  canRun: boolean;
  api: boolean;
  web: boolean;
  /** Plain-language reasons the run can't start or will be limited */
  reasons: string[];
}

/** allowLocal: ALLOW_LOCAL_TARGETS (dev and tests): VeriQ's own runner may test 127.0.0.1 */
export async function readiness(q: Query, projectId: string, env: { id: string; name: string; verified_at: Date | null; api_base_url: string | null; web_apps: unknown[] | null }, o: { allowLocal?: boolean } = {}): Promise<Readiness> {
  const [profile] = await q<{ routes_count: number; profile: { hostedUnsupportedReason?: string } }>("select routes_count, profile from project_profiles where project_id = $1", [projectId]);
  const [{ n: accounts }] = await q<{ n: number }>("select count(*)::int as n from credentials where environment_id = $1", [env.id]);
  const reasons: string[] = [];
  // 127.0.0.1 / localhost: the app runs inside GitHub's runner for each CI run, which VeriQ's server can't reach
  const urls = [env.api_base_url, ...((env.web_apps ?? []) as Array<{ baseUrl?: string }>).map((w) => w.baseUrl)].filter(Boolean) as string[];
  if (!o.allowLocal && urls.some((u) => isLoopbackUrl(u))) {
    return { canRun: false, api: false, web: false, reasons: [`${env.name} runs inside GitHub (${urls.find((u) => isLoopbackUrl(u))}): its tests run in GitHub Actions on every pull request, push and night, not from here. No domain verification is needed.`] };
  }
  const verified = !!env.verified_at;
  if (!verified) reasons.push(`Verify the domain of ${env.name} first: hosted runs only test sites you've proven you control.`);
  const api = !!env.api_base_url && !!profile;
  if (env.api_base_url && !profile) reasons.push("API checks need the route list: let CI send one run to the platform first (the CI setup tab has the workflow).");
  if (!env.api_base_url) reasons.push(`${env.name} has no API URL, so only dashboards can be checked.`);
  const web = (env.web_apps ?? []).length > 0;
  if ((api || web) && accounts === 0) reasons.push("No test accounts on this environment: only checks that need no login will run.");
  if (!api && !web) reasons.push("Nothing to test yet: add an API URL (and run CI once) or a dashboard to this environment.");
  if (profile?.profile.hostedUnsupportedReason) reasons.push(profile.profile.hostedUnsupportedReason);
  return { canRun: verified && (api || web) && !profile?.profile.hostedUnsupportedReason, api, web, reasons };
}
