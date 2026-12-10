/**
 * The CI files VeriQ hands to a project: the GitHub workflow and qa.config.ts. One generator
 * for the dashboard's CI setup tab (copy and paste) and the API's "Connect GitHub repo" (setup
 * pull request), so both always produce the same files.
 */
export interface WorkflowOptions {
  platformUrl: string;
  environmentId: string | null;
  stagingBranch: string;
  /** Use test accounts stored on the platform (needs a key that can read them) */
  platformAccounts: boolean;
  /** A frontend repository: staging waits for the host's deploy checks, then tests in a browser */
  frontend?: boolean;
  /** Frontend only: one environment per dashboard host, each tested by its own staging job */
  environmentIds?: readonly string[];
  /** Frontend only: the deploy checks the host posts on each commit (comma-separated, * wildcards) */
  deployChecks?: string;
  /**
   * Runner labels for the staging and nightly jobs (comma-separated, e.g. "self-hosted, veriq"):
   * a runner with a fixed IP that the site's bot protection allows. Empty: GitHub's ubuntu-latest.
   * The pull request job always runs on GitHub's runners.
   */
  runnerLabels?: string;
}

/** The project stack of a frontend repository (React, Vue, Angular… dashboards) */
export const FRONTEND_STACK = "web-frontend";
export const isFrontend = (stack?: string | null) => stack === FRONTEND_STACK;
/** Cloudflare "Workers Builds: <worker>", Vercel, Netlify…: matches each staging worker by default */
export const DEFAULT_DEPLOY_CHECKS = "*staging*";
/** Deploy check names that are safe inside the workflow file (no quotes, no expressions) */
export const DEPLOY_CHECKS_RE = /^[A-Za-z0-9 _:*?.,/()@+#-]{1,200}$/;
/** Up to 5 runner labels, comma-separated: letters, digits, "_", "." and "-" */
export const RUNNER_LABELS_RE = /^\s*[A-Za-z0-9_.-]{1,64}(\s*,\s*[A-Za-z0-9_.-]{1,64}){0,4}\s*$/;

/** The runs-on value of the jobs that test the live environment */
export function runsOn(labels?: string): string {
  const l = labels?.trim();
  if (!l) return "ubuntu-latest";
  if (!RUNNER_LABELS_RE.test(l)) throw new Error("Runner labels: up to 5, comma-separated, each letters, digits, _ . or -");
  return `[${l.split(",").map((x) => x.trim()).join(", ")}]`;
}

const q = (s: string) => (/^[\w./:@-]+$/.test(s) ? s : JSON.stringify(s));

/**
 * The action comes from the VeriQ server itself (the project API key unlocks it), so the
 * workflow names no repository and always runs the version that matches the server.
 */
const GET_VERIQ = `      - name: Get VeriQ
        shell: bash
        env:
          QA_PLATFORM_API_KEY: \${{ secrets.QA_PLATFORM_API_KEY }}
        run: |
          curl -fsSL --retry 3 -H "Authorization: Bearer $QA_PLATFORM_API_KEY" "$QA_PLATFORM_URL/api/v1/runner/action.tgz" -o "$RUNNER_TEMP/veriq.tgz"
          mkdir -p .veriq-action && tar -xzf "$RUNNER_TEMP/veriq.tgz" -C .veriq-action
`;

export function workflowYaml(o: WorkflowOptions): string {
  const checks = o.deployChecks?.trim() || DEFAULT_DEPLOY_CHECKS;
  if (o.frontend && !DEPLOY_CHECKS_RE.test(checks)) throw new Error("Deploy check names may use letters, digits, spaces and : * ? . , / ( ) @ + # - only");
  const webEnvs = o.frontend ? (o.environmentIds?.length ? o.environmentIds : o.environmentId ? [o.environmentId] : []) : [];
  if (webEnvs.some((id) => !/^[\w-]{1,64}$/.test(id))) throw new Error("Not an environment id");
  const hasStaging = o.frontend ? webEnvs.length > 0 : !!o.environmentId;
  const live = runsOn(o.runnerLabels);
  const own = live !== "ubuntu-latest"
    ? `
    # Your own runner (fixed IP allowed by the site's bot protection). It needs Chromium's system
    # libraries installed once: sudo npx playwright install-deps chromium`
    : "";
  const staging = o.frontend && webEnvs.length
    ? `
  staging:
    if: github.event_name != 'pull_request'
    runs-on: ${live}${own}
    timeout-minutes: 60
    # One job per environment (dashboard host); its runs appear under that environment on VeriQ
    strategy:
      fail-fast: false
      matrix:
        environment: [${webEnvs.join(", ")}]
    # Test accounts usually allow one session at a time: never two jobs on one environment at once
    concurrency:
      group: qa-staging-\${{ matrix.environment }}
      cancel-in-progress: false
    env:
      QA_PLATFORM_ENV: \${{ matrix.environment }}
    steps:
      - uses: actions/checkout@v4

${GET_VERIQ}
      - uses: ./.veriq-action
        with:
          suite: \${{ github.event_name == 'schedule' && 'nightly' || 'staging' }}
          # Wait until the host has deployed this commit (its checks on the commit have passed)
          wait-for-checks: "\${{ github.event_name == 'push' && '${checks}' || '' }}"
          wait-timeout: "1800"
          after-deploy: \${{ github.event_name == 'push' }}
          install-browser: "true"
          platform-url: \${{ env.QA_PLATFORM_URL }}
          platform-api-key: \${{ secrets.QA_PLATFORM_API_KEY }}
          platform-environment: \${{ env.QA_PLATFORM_ENV }}
          platform-accounts: "${o.platformAccounts}"
`
    : !o.frontend && o.environmentId
    ? `
  staging:
    if: github.event_name != 'pull_request'
    runs-on: ${live}${own}
    timeout-minutes: 45
    # Test accounts usually allow one session at a time: never run two staging jobs at once
    concurrency:
      group: qa-staging
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@v4

${GET_VERIQ}
      - uses: ./.veriq-action
        with:
          suite: \${{ github.event_name == 'schedule' && 'nightly' || 'staging' }}
          base-url: \${{ vars.QA_STAGING_URL }}
          wait-for-deploy: \${{ github.event_name == 'push' }}
          after-deploy: \${{ github.event_name == 'push' }}
          platform-url: \${{ env.QA_PLATFORM_URL }}
          platform-api-key: \${{ secrets.QA_PLATFORM_API_KEY }}
          platform-environment: \${{ env.QA_PLATFORM_ENV }}
          platform-accounts: "${o.platformAccounts}"
`
    : "";
  const about = o.frontend
    ? `#   pull_request  scans the change for committed secrets, comments on the PR, sets a "QA gate" status${hasStaging ? `
#   push ${o.stagingBranch.padEnd(9)}waits for the deploy checks "${checks}", then opens the dashboards
#                 logged in: JavaScript errors, failed API calls, blank or slow pages, accessibility
#   nightly       the same plus Lighthouse against staging` : ""}
# Needs: secret QA_PLATFORM_API_KEY`
    : `#   pull_request  tests the routes the PR touches, comments on the PR, sets a "QA gate" status${o.environmentId ? `
#   push ${o.stagingBranch.padEnd(9)}waits for the new deploy, reports it, runs the staging suite
#   nightly       full nightly suite against staging` : ""}
# Needs: secret QA_PLATFORM_API_KEY${o.environmentId ? ", variable QA_STAGING_URL" : ""}`;
  return `# VeriQ: generated by the QA platform (CI setup tab or Connect GitHub repo).
# Save as .github/workflows/qa.yml
${about}
name: QA

on:
  pull_request:${hasStaging ? `
  push:
    branches: [${q(o.stagingBranch)}]
  schedule:
    - cron: "41 21 * * *"` : ""}
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write
  statuses: write${o.frontend && hasStaging ? `
  checks: read` : ""}

env:
  QA_PLATFORM_URL: ${q(o.platformUrl)}${o.environmentId && !o.frontend ? `
  QA_PLATFORM_ENV: ${o.environmentId}` : ""}

jobs:
  pr:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

${GET_VERIQ}${o.frontend ? "" : `      # Static checks run on the code alone. To also test this PR's backend live,
      # start it here and add base-url (e.g. http://localhost:3000) below.
`}
      - uses: ./.veriq-action
        with:
          suite: pr
          platform-url: \${{ env.QA_PLATFORM_URL }}
          platform-api-key: \${{ secrets.QA_PLATFORM_API_KEY }}
${staging}`;
}

/** Layouts written out in full for stacks whose routes VeriQ's Express discovery can't read */
const EXPRESS_LAYOUT = { routesIndex: "src/app/routes/index.ts", appFile: "src/app.ts", modulesDir: "src/app/modules", apiPrefix: "/api/v1" };
const NEST_LAYOUT = { routesIndex: "src/app.module.ts", appFile: "src/main.ts", modulesDir: "src", apiPrefix: "/api" };

export interface ConfigWebApp { name: string; baseUrl: string; loginPath?: string; account?: string | null; /** The VeriQ environment the app belongs to (frontend projects that test several) */ environmentId?: string }

export function configTs(o: { projectName: string; stack: string; accounts: Array<{ name: string; role: string; environmentId?: string }>; webApps?: ConfigWebApp[] }): string {
  const env = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  // Account names may contain "-" (staging-admin): such a key has to be quoted
  const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
  // The same account name in two environments is one entry: each job gets its own environment's login
  const unique = o.accounts.filter((a, i, all) => all.findIndex((b) => b.name === a.name) === i);
  const accounts = unique.length
    ? unique.map((a) => `    ${key(a.name)}: { identifier: process.env.QA_${env(a.name)}_ID, password: process.env.QA_${env(a.name)}_PASS, role: ${JSON.stringify(a.role)} },`).join("\n")
    : `    // userA: { identifier: process.env.QA_USER_A_ID, password: process.env.QA_USER_A_PASS, role: "USER" },`;
  if (isFrontend(o.stack)) return frontendConfigTs(o.projectName, accounts, o.accounts, o.webApps ?? []);
  // Express and unknown stacks: VeriQ reads the layout from the code on each run, nothing to fill in
  const layout = o.stack === "node-express" || o.stack === "other" ? undefined : o.stack === "nestjs" ? NEST_LAYOUT : EXPRESS_LAYOUT;
  const pair = o.accounts.length >= 2 ? `owner: ${JSON.stringify(o.accounts[0].name)}, attacker: ${JSON.stringify(o.accounts[1].name)}` : `owner: "userA", attacker: "userB"`;
  return `// VeriQ config: generated by the QA platform. Save as qa.config.ts at the repo root.
// Accounts: with platform-accounts enabled in the workflow, logins come from the platform's
// vault and the env vars below can stay unset. Values set here or in env vars win.
export default {
  project: ${JSON.stringify(o.projectName)},
${layout ? `  backend: {
    dir: ".",
    routesIndex: ${JSON.stringify(layout.routesIndex)}, // file that mounts your routers
    appFile: ${JSON.stringify(layout.appFile)},
    apiPrefix: ${JSON.stringify(layout.apiPrefix)},
    healthPath: "/health",
    envExample: ".env.example",
    modulesDir: ${JSON.stringify(layout.modulesDir)},
  },
  login: { path: "${layout.apiPrefix}/auth/login", tokenPath: "data.accessToken" },` : `  backend: {
    dir: ".",
    // Read from your code on every run: routes index, app file, API prefix, health path,
    // the login route and routes that are public by nature. Set any of them here to override.
    auto: true,
  },
  login: { tokenPath: "data.accessToken" }, // the login route is found in your code`}
  target: { requestsPerMinute: 90, timeoutMs: 15000, slowMs: 2000 },
  accounts: {
${accounts}
  },
  // Routes meant to work without a token${layout ? "" : " (login, health, webhooks… are found automatically)"}
  publicRoutes: ${layout ? `["GET /health", "POST /auth/login"]` : "[]"},
  // Route prefixes that must always check roles
  privilegedPrefixes: ["/admin"],
  tenantIsolation: { ${pair}, sharedResources: [], pairs: [], maxIdsPerRoute: 3 },
  // A change in these files tests every route
  globalPaths: [${layout ? `${JSON.stringify(layout.appFile)}, ` : ""}"src/**/middlewares/**", "src/config/**"],
  suites: {
    pr: ["route-auth", "env-drift", "secrets", "health-cors", "api-auth", "api-smoke", "tenant-isolation"],
    staging: ["health-cors", "api-auth", "api-smoke", "tenant-isolation"],
    nightly: ["route-auth", "env-drift", "secrets", "health-cors", "api-auth", "api-smoke", "tenant-isolation", "load-smoke", "zap-baseline"],
    local: ["route-auth", "env-drift", "secrets"],
  },
  gate: { failOn: "high" },
  // Load smoke at night: GET only, never more than 2 requests/s unless you raise it
  load: { maxRps: 2, durationSec: 30 },
  knownIssuesFile: "qa-known-issues.json",
};
`;
}

/** A frontend repository: no backend source; the staging dashboards are opened in a real browser */
function frontendConfigTs(projectName: string, accountLines: string, accounts: Array<{ name: string; environmentId?: string }>, webApps: ConfigWebApp[]): string {
  const fallback = accounts[0]?.name ?? "userA";
  // An app without its own account logs in with the first account of its own environment
  const accountFor = (w: ConfigWebApp) => w.account || accounts.find((a) => w.environmentId && a.environmentId === w.environmentId)?.name || fallback;
  // Several environments (one per dashboard host): each staging job keeps the apps of its own
  const several = new Set(webApps.map((w) => w.environmentId).filter(Boolean)).size > 1;
  const apps = webApps.length
    ? webApps.map((w) => `      { name: ${JSON.stringify(w.name)}, baseUrl: ${JSON.stringify(w.baseUrl.replace(/\/+$/, ""))}, loginPath: ${JSON.stringify(w.loginPath || "/login")}, account: ${JSON.stringify(accountFor(w))}${several ? `, environment: ${JSON.stringify(w.environmentId)}` : ""} },`).join("\n")
    : `      // { name: "admin", baseUrl: "https://staging-admin.example.com", loginPath: "/login", account: ${JSON.stringify(fallback)} },`;
  return `// VeriQ config: generated by the QA platform. Save as qa.config.ts at the repo root.
// A frontend: VeriQ opens each dashboard below in a real browser, logs in with its test account
// and visits every page it can reach. Accounts: with platform-accounts enabled in the workflow,
// logins come from the platform's vault and the env vars below can stay unset.
export default {
  project: ${JSON.stringify(projectName)},
  backend: false, // no backend source in this repository
  accounts: {
${accountLines}
  },
  web: {
    // The staging dashboards (the environment's web apps on the platform). A CI run takes their
    // URL, login page and account from the platform environment, so a change made there needs no
    // edit here; this list is for runs without the platform. Settings only this file can give
    // (selectors, sourceDir: "./<app folder>" to also crawl the routes in its code) apply by name.
    apps: [
${apps}
    ]${several ? `.filter((app) => !process.env.QA_PLATFORM_ENV || app.environment === process.env.QA_PLATFORM_ENV), // this job's environment` : ","}
  },
  suites: {
    pr: ["secrets"],
    staging: ["web-crawl", "web-a11y"],
    nightly: ["secrets", "web-crawl", "web-a11y", "lighthouse"],
    local: ["secrets", "web-crawl", "web-a11y"],
  },
  gate: { failOn: "high" },
  knownIssuesFile: "qa-known-issues.json",
};
`;
}
