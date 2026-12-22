import type { QaPlugin } from "../core/types.js";
import { EXPANDED_PLUGINS } from "./expanded/index.js";
import { routeAuthPlugin } from "./route-auth.js";
import { envDriftPlugin } from "./env-drift.js";
import { secretsPlugin } from "./secrets.js";
import { depsPlugin } from "./deps.js";
import { healthCorsPlugin } from "./health-cors.js";
import { apiAuthPlugin } from "./api-auth.js";
import { apiSmokePlugin } from "./api-smoke.js";
import { tenantIsolationPlugin } from "./tenant-isolation.js";
import { fuzzPlugin } from "./fuzz.js";
import { webCrawlPlugin } from "./web-crawl.js";
import { webA11yPlugin } from "./web-a11y.js";
import { webVisualPlugin } from "./web-visual.js";
import { socketFanoutPlugin } from "./socket-fanout.js";
import { loadSmokePlugin } from "./load-smoke.js";
import { zapBaselinePlugin } from "./zap-baseline.js";
import { lighthousePlugin } from "./lighthouse.js";
import { flowsPlugin } from "./flows.js";
import { mobilePlugin } from "./mobile.js";
import { coldStartPlugin } from "./cold-start.js";
import { errorPagesPlugin } from "./error-pages.js";
import { webCachingPlugin } from "./web-caching.js";
import { webDebouncePlugin } from "./web-debounce.js";
import { webErrorStatesPlugin } from "./web-error-states.js";
import { paginationPlugin } from "./pagination.js";
import { timeFormatPlugin } from "./time-format.js";
import { idempotencyPlugin } from "./idempotency.js";
import { webhookReplayPlugin } from "./webhook-replay.js";
import { ssrfPlugin } from "./ssrf.js";
import { aiSafetyPlugin } from "./ai-safety.js";
import { passwordStoragePlugin } from "./password-storage.js";
import { dbSchemaPlugin } from "./db-schema.js";
import { rowLockingPlugin } from "./row-locking.js";
import { queryLoadPlugin } from "./query-load.js";
import { migrationsPlugin } from "./migrations.js";
import { outboundCallsPlugin } from "./outbound-calls.js";
import { cronMonitoringPlugin } from "./cron-monitoring.js";
import { errorTrackingPlugin } from "./error-tracking.js";
import { structuredLogsPlugin } from "./structured-logs.js";
import { leastPrivilegePlugin } from "./least-privilege.js";
import { repoProtectionPlugin } from "./repo-protection.js";
import { releaseHygienePlugin } from "./release-hygiene.js";
import { infraCodePlugin } from "./infra-code.js";
import { dnsHealthPlugin } from "./dns-health.js";
import { privacyRightsPlugin } from "./privacy-rights.js";
import { setupLoginPlugin } from "./setup-login.js";
import { testCasesPlugin } from "./test-cases.js";

/** Registry. To add a tool: write a plugin file, add it here, list it in a suite in qa.config.ts. */
export const PLUGINS: QaPlugin[] = [
  ...EXPANDED_PLUGINS,
  routeAuthPlugin,
  envDriftPlugin,
  secretsPlugin,
  depsPlugin,
  healthCorsPlugin,
  apiAuthPlugin,
  apiSmokePlugin,
  tenantIsolationPlugin,
  fuzzPlugin,
  webCrawlPlugin,
  webA11yPlugin,
  webVisualPlugin,
  socketFanoutPlugin,
  loadSmokePlugin,
  zapBaselinePlugin,
  lighthousePlugin,
  flowsPlugin,
  mobilePlugin,
  coldStartPlugin,
  errorPagesPlugin,
  webCachingPlugin,
  webDebouncePlugin,
  webErrorStatesPlugin,
  paginationPlugin,
  timeFormatPlugin,
  idempotencyPlugin,
  webhookReplayPlugin,
  ssrfPlugin,
  aiSafetyPlugin,
  passwordStoragePlugin,
  dbSchemaPlugin,
  rowLockingPlugin,
  queryLoadPlugin,
  migrationsPlugin,
  outboundCallsPlugin,
  cronMonitoringPlugin,
  errorTrackingPlugin,
  structuredLogsPlugin,
  leastPrivilegePlugin,
  repoProtectionPlugin,
  releaseHygienePlugin,
  infraCodePlugin,
  dnsHealthPlugin,
  privacyRightsPlugin,
  setupLoginPlugin,
  testCasesPlugin,
];

export const pluginByName = new Map(PLUGINS.map((p) => [p.name, p]));
