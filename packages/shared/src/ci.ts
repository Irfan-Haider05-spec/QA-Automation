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
   * Runner labels for the staging jobs (comma-separated, e.g. "self-hosted, veriq"):
   * a runner with a fixed IP that the site's bot protection allows. Empty: GitHub's ubuntu-latest.
   * The pull request job always runs on GitHub's runners.
   */
  runnerLabels?: string;
  /**
   * The app isn't hosted yet: every run starts it inside GitHub's runner (with a fresh database)
   * and tests it there at http://127.0.0.1:<port>. Pull requests, pushes and runs started by hand all
   * test the running app; no staging server, domain or verification is needed.
   */
  app?: AppInGitHub;
}

/** Databases GitHub can start next to the app, with the URL the app gets */
export const APP_DATABASES = {
  postgres: { label: "PostgreSQL", env: { DATABASE_URL: "postgres://app:app@127.0.0.1:5432/app" } },
  mysql: { label: "MySQL", env: { DATABASE_URL: "mysql://app:app@127.0.0.1:3306/app" } },
  mongodb: { label: "MongoDB", env: { DATABASE_URL: "mongodb://127.0.0.1:27017/app", MONGODB_URI: "mongodb://127.0.0.1:27017/app", MONGO_URI: "mongodb://127.0.0.1:27017/app" } },
  redis: { label: "Redis", env: { REDIS_URL: "redis://127.0.0.1:6379" } },
  mariadb: { label: "MariaDB", env: { DATABASE_URL: "mysql://app:app@127.0.0.1:3306/app" } },
  sqlserver: { label: "SQL Server", env: { DATABASE_URL: "sqlserver://127.0.0.1:1433;database=master;user=sa;password=VeriQ_test_pw1;trustServerCertificate=true" } },
  oracle: { label: "Oracle", env: { DATABASE_URL: "oracle://app:app@127.0.0.1:1521/FREEPDB1", ORACLE_CONNECT_STRING: "127.0.0.1:1521/FREEPDB1" } },
  sqlite: { label: "SQLite", env: { DATABASE_URL: "file:./veriq-test.db" } },
} as const;
export type AppDatabase = keyof typeof APP_DATABASES;

/** Languages the runner sets up before the app's own commands (Node.js is already on GitHub's runner) */
export const APP_LANGUAGES = ["node", "python", "php"] as const;
export type AppLanguage = (typeof APP_LANGUAGES)[number];

export interface AppInGitHub {
  /** node (default), python (3.12) or php (8.3 with the database drivers) */
  language?: AppLanguage;
  /** Starts the app and keeps it running, e.g. "npm start" or "npm run build && npx vite preview --port 4173" */
  start: string;
  /** The port it listens on (the environment's URL on 127.0.0.1 says the same) */
  port: number;
  /** Install command; empty = detected from the lockfile (npm ci, yarn, pnpm) */
  install?: string;
  build?: string;
  /** Creates the schema in the fresh database before the seed: "npx prisma migrate deploy" */
  migrate?: string;
  /** Fills the fresh database, e.g. creates the test accounts: "npm run seed" */
  seed?: string;
  /** Folder of the app in the repository (default the root) */
  dir?: string;
  /** Path that answers once the app is up (any HTTP answer counts), default "/" */
  readyPath?: string;
  databases?: AppDatabase[];
  /** Names of repository secrets the app needs, passed to it as environment variables of the same name */
  secrets?: string[];
  /** Plain (not secret) environment variables, e.g. DB_HOST=127.0.0.1 for frameworks that don't read DATABASE_URL */
  env?: Record<string, string>;
}

/** A command typed in VeriQ, written into the workflow: one line of printable text, no GitHub expressions */
export const APP_COMMAND_RE = /^(?!.*\$\{\{)[\x20-\x7E]{1,300}$/;
export const APP_DIR_RE = /^(?!.*\.\.)[\w./-]{1,100}$/;
export const APP_PATH_RE = /^\/[\w./-]{0,100}$/;
export const APP_SECRET_RE = /^(?!GITHUB_)(?!QA_PLATFORM_)[A-Z_][A-Z0-9_]{0,63}$/;
/** Plain environment variable names: any case, not GitHub's or VeriQ's own, not PORT (set from the port) */
export const APP_ENV_RE = /^(?!GITHUB_)(?!QA_PLATFORM_)(?!PORT$)[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const APP_ENV_VALUE_RE = /^(?!.*\$\{\{)[\x20-\x7E]{0,300}$/;

/** Why the app settings can't be used, or null */
export function appProblem(a: AppInGitHub): string | null {
  if (!APP_COMMAND_RE.test(a.start ?? "")) return "Start command: one line of plain text (up to 300 characters, no ${{ … }})";
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) return "Port: a whole number from 1 to 65535";
  for (const [label, v] of [["Install command", a.install], ["Build command", a.build], ["Migration command", a.migrate], ["Seed command", a.seed]] as const) {
    if (v && !APP_COMMAND_RE.test(v)) return `${label}: one line of plain text (up to 300 characters, no \${{ … }})`;
  }
  if (a.language && !APP_LANGUAGES.includes(a.language)) return "Language: Node.js, Python or PHP";
  if (a.dir && !APP_DIR_RE.test(a.dir)) return "App folder: letters, digits, . _ / and - only, no ..";
  if (a.readyPath && !APP_PATH_RE.test(a.readyPath)) return "Ready path: starts with /, letters, digits, . _ / and - only";
  if ((a.databases ?? []).some((d) => !(d in APP_DATABASES))) return "Unknown database";
  if (a.databases?.includes("mysql") && a.databases.includes("mariadb")) return "MySQL and MariaDB both use port 3306: pick one";
  const env = Object.entries(a.env ?? {});
  if (env.length > 30) return "Up to 30 environment variables";
  const badName = env.find(([k]) => !APP_ENV_RE.test(k));
  if (badName) return `Environment variable names: letters, digits and _ (not PORT, GITHUB_… or QA_PLATFORM_…); "${badName[0]}" isn't one`;
  const badValue = env.find(([, v]) => typeof v !== "string" || !APP_ENV_VALUE_RE.test(v));
  if (badValue) return `Environment variable ${badValue[0]}: one line of plain text (up to 300 characters, no \${{ … }})`;
  if ((a.secrets ?? []).length > 20) return "Up to 20 secrets";
  const bad = (a.secrets ?? []).find((n) => !APP_SECRET_RE.test(n));
  if (bad !== undefined) return `Secret names: capital letters, digits and _ (not GITHUB_… or QA_PLATFORM_…); "${bad}" isn't one`;
  return null;
}

/** An address on this machine: the app runs inside GitHub's runner, not on a server VeriQ can reach */
export function isLoopbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch { return false; }
}

const SERVICES: Record<AppDatabase, string | null> = {
  postgres: `      postgres:
        image: postgres:16
        env:
          POSTGRES_USER: app
          POSTGRES_PASSWORD: app
          POSTGRES_DB: app
        ports: ["5432:5432"]
        options: --health-cmd "pg_isready -U app" --health-interval 5s --health-timeout 5s --health-retries 20`,
  mysql: `      mysql:
        image: mysql:8
        env:
          MYSQL_ROOT_PASSWORD: app
          MYSQL_DATABASE: app
          MYSQL_USER: app
          MYSQL_PASSWORD: app
        ports: ["3306:3306"]
        options: --health-cmd "mysqladmin ping -h 127.0.0.1 -papp" --health-interval 5s --health-timeout 5s --health-retries 30`,
  mongodb: `      mongodb:
        image: mongo:7
        ports: ["27017:27017"]
        options: --health-cmd "mongosh --quiet --eval 'db.runCommand({ping:1})'" --health-interval 5s --health-timeout 5s --health-retries 20`,
  redis: `      redis:
        image: redis:7
        ports: ["6379:6379"]
        options: --health-cmd "redis-cli ping" --health-interval 5s --health-timeout 5s --health-retries 20`,
  mariadb: `      mariadb:
        image: mariadb:11
        env:
          MARIADB_ROOT_PASSWORD: app
          MARIADB_DATABASE: app
          MARIADB_USER: app
          MARIADB_PASSWORD: app
        ports: ["3306:3306"]
        options: --health-cmd "healthcheck.sh --connect --innodb_initialized" --health-interval 5s --health-timeout 5s --health-retries 30`,
  // A throwaway server inside the job: its password is not a secret
  sqlserver: `      sqlserver:
        image: mcr.microsoft.com/mssql/server:2022-latest
        env:
          ACCEPT_EULA: "Y"
          MSSQL_SA_PASSWORD: VeriQ_test_pw1
        ports: ["1433:1433"]
        options: --health-cmd "/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P VeriQ_test_pw1 -Q 'SELECT 1'" --health-interval 10s --health-timeout 5s --health-retries 30`,
  oracle: `      oracle:
        image: gvenzl/oracle-free:23-slim
        env:
          ORACLE_PASSWORD: app
          APP_USER: app
          APP_USER_PASSWORD: app
        ports: ["1521:1521"]
        options: --health-cmd healthcheck.sh --health-interval 10s --health-timeout 5s --health-retries 60`,
  // A file next to the app: nothing to start
  sqlite: null,
};

/** PHP extensions for each database (the runner's PHP lacks SQL Server, MongoDB, Redis and Oracle drivers) */
const PHP_EXTENSIONS: Record<AppDatabase, string> = {
  postgres: "pdo_pgsql", mysql: "pdo_mysql", mariadb: "pdo_mysql", mongodb: "mongodb", redis: "redis",
  sqlserver: "pdo_sqlsrv, sqlsrv", oracle: "oci8, pdo_oci", sqlite: "pdo_sqlite",
};

/** Steps that set up the app's language before VeriQ runs its commands */
function languageSetup(a: AppInGitHub, dbs: AppDatabase[]): string {
  if (a.language === "python") return `      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"

`;
  if (a.language === "php") {
    const ext = [...new Set(["mbstring", "intl", "bcmath", "zip", ...dbs.flatMap((d) => PHP_EXTENSIONS[d].split(", "))])];
    return `      - uses: shivammathur/setup-php@v2
        with:
          php-version: "8.3"
          extensions: ${ext.join(", ")}
          tools: composer

`;
  }
  return "";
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
  if (o.app) return appWorkflowYaml(o, o.app);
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
          suite: \${{ github.event_name == 'workflow_dispatch' && 'full' || 'staging' }}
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
          suite: \${{ github.event_name == 'workflow_dispatch' && 'full' || 'staging' }}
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
#   Run workflow  by hand, from the Actions tab: every check, Lighthouse included` : ""}
# Needs: secret QA_PLATFORM_API_KEY`
    : `#   pull_request  tests the routes the PR touches, comments on the PR, sets a "QA gate" status${o.environmentId ? `
#   push ${o.stagingBranch.padEnd(9)}waits for the new deploy, reports it, runs the staging suite
#   Run workflow  by hand, from the Actions tab: every check against staging` : ""}
# Needs: secret QA_PLATFORM_API_KEY${o.environmentId ? ", variable QA_STAGING_URL" : ""}`;
  return `# VeriQ: generated by the QA platform (CI setup tab or Connect GitHub repo).
# Save as .github/workflows/qa.yml
${about}
name: QA

on:
  pull_request:${hasStaging ? `
  push:
    branches: [${q(o.stagingBranch)}]` : ""}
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

/**
 * The app isn't hosted: one job starts it in the runner and tests it. A pull request tests the
 * PR's code (suite pr), a push to the branch the staging suite, a run started by hand everything.
 */
function appWorkflowYaml(o: WorkflowOptions, a: AppInGitHub): string {
  const problem = appProblem(a);
  if (problem) throw new Error(problem);
  const envId = o.frontend ? (o.environmentIds?.[0] ?? o.environmentId) : o.environmentId;
  if (envId && !/^[\w-]{1,64}$/.test(envId)) throw new Error("Not an environment id");
  const dbs = [...new Set(a.databases ?? [])];
  const url = `http://127.0.0.1:${a.port}`;
  const appEnv: Record<string, string> = { PORT: String(a.port) };
  for (const d of dbs) Object.assign(appEnv, APP_DATABASES[d].env);
  // The team's own values win (e.g. a DATABASE_URL with ?schema=public)
  Object.assign(appEnv, a.env ?? {});
  const secrets = [...new Set(a.secrets ?? [])].filter((n) => !(n in appEnv));
  const services = dbs.map((d) => SERVICES[d]).filter((s): s is string => !!s);
  const j = (v: string) => JSON.stringify(v);
  const opt = (name: string, v?: string) => (v?.trim() ? `\n          ${name}: ${j(v.trim())}` : "");
  return `# VeriQ: generated by the QA platform (CI setup tab or Connect GitHub repo).
# Save as .github/workflows/qa.yml
# Your app isn't hosted yet, so every run starts it here in GitHub${dbs.length ? ` with a fresh ${dbs.map((d) => APP_DATABASES[d].label).join(" and ")}` : ""}
# and tests it at ${url}${o.frontend ? " in a real browser" : ""}:
#   pull_request  tests the pull request's code, comments on the PR, sets a "QA gate" status
#   push ${o.stagingBranch.padEnd(9)}tests the branch after each push
#   Run workflow  by hand, from the Actions tab: every check
# Needs: secret QA_PLATFORM_API_KEY${secrets.length ? `; your app's secrets ${secrets.join(", ")}` : ""}
name: QA

on:
  pull_request:
  push:
    branches: [${q(o.stagingBranch)}]
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write
  statuses: write

env:
  QA_PLATFORM_URL: ${q(o.platformUrl)}${envId ? `
  QA_PLATFORM_ENV: ${envId}` : ""}

jobs:
  app:
    runs-on: ubuntu-latest
    timeout-minutes: 45${services.length ? `
    # A fresh database for every run: tests may create and change data freely
    services:
${services.join("\n")}` : ""}
    # What your app gets while it runs here${secrets.length ? " (add these secrets in Settings → Secrets and variables → Actions)" : ""}
    env:
${Object.entries(appEnv).map(([k, v]) => `      ${k}: ${j(v)}`).join("\n")}${secrets.map((n) => `\n      ${n}: \${{ secrets.${n} }}`).join("")}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

${languageSetup(a, dbs)}${GET_VERIQ}
      - uses: ./.veriq-action
        with:
          suite: \${{ github.event_name == 'pull_request' && 'pr' || github.event_name == 'workflow_dispatch' && 'full' || 'staging' }}
          # Start the app here, wait until ${url} answers, test it, stop it
          app-start: ${j(a.start.trim())}${opt("app-install", a.install)}${opt("app-build", a.build)}${opt("app-migrate", a.migrate)}${opt("app-seed", a.seed)}${a.dir && a.dir !== "." ? `\n          app-dir: ${j(a.dir)}` : ""}
          app-url: ${j(url + (a.readyPath && a.readyPath !== "/" ? a.readyPath : "/"))}${o.frontend ? `
          install-browser: "true"` : `
          base-url: ${url}`}
          platform-url: \${{ env.QA_PLATFORM_URL }}
          platform-api-key: \${{ secrets.QA_PLATFORM_API_KEY }}${envId ? `
          platform-environment: \${{ env.QA_PLATFORM_ENV }}
          platform-accounts: "${o.platformAccounts}"` : ""}
`;
}

/** Layouts written out in full for stacks whose routes VeriQ's Express discovery can't read */
const EXPRESS_LAYOUT = { routesIndex: "src/app/routes/index.ts", appFile: "src/app.ts", modulesDir: "src/app/modules", apiPrefix: "/api/v1" };
const NEST_LAYOUT = { routesIndex: "src/app.module.ts", appFile: "src/main.ts", modulesDir: "src", apiPrefix: "/api" };

export interface ConfigWebApp { name: string; baseUrl: string; loginPath?: string; account?: string | null; /** The VeriQ environment the app belongs to (frontend projects that test several) */ environmentId?: string }

/** The two accounts whose data must stay apart: the first two with the same role (two customers). An admin may well see a customer's data */
export function tenantPair<A extends { role: string }>(accounts: A[]): [A, A] | undefined {
  for (const [i, a] of accounts.entries()) {
    const b = accounts.slice(i + 1).find((x) => x.role.trim().toLowerCase() === a.role.trim().toLowerCase());
    if (b) return [a, b];
  }
}

/** appInGitHub: the app runs in GitHub's runner, so pull requests test it live too */
export function configTs(o: { projectName: string; stack: string; accounts: Array<{ name: string; role: string; environmentId?: string }>; webApps?: ConfigWebApp[]; appInGitHub?: boolean; /** The backend's folder in the repository */ backendDir?: string }): string {
  const env = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
  // Account names may contain "-" (staging-admin): such a key has to be quoted
  const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
  // The same account name in two environments is one entry: each job gets its own environment's login
  const unique = o.accounts.filter((a, i, all) => all.findIndex((b) => b.name === a.name) === i);
  const accounts = unique.length
    ? unique.map((a) => `    ${key(a.name)}: { identifier: process.env.QA_${env(a.name)}_ID, password: process.env.QA_${env(a.name)}_PASS, role: ${JSON.stringify(a.role)} },`).join("\n")
    : `    // userA: { identifier: process.env.QA_USER_A_ID, password: process.env.QA_USER_A_PASS, role: "USER" },`;
  if (isFrontend(o.stack)) return frontendConfigTs(o.projectName, accounts, o.accounts, o.webApps ?? [], !!o.appInGitHub);
  // Express and unknown stacks: VeriQ reads the layout from the code on each run, nothing to fill in
  const layout = o.stack === "node-express" || o.stack === "other" ? undefined : o.stack === "nestjs" ? NEST_LAYOUT : EXPRESS_LAYOUT;
  const [first, second] = tenantPair(o.accounts) ?? o.accounts;
  const pair = first && second ? `owner: ${JSON.stringify(first.name)}, attacker: ${JSON.stringify(second.name)}` : `owner: "userA", attacker: "userB"`;
  return `// VeriQ config: generated by the QA platform. Save as qa.config.ts at the repo root.
// Accounts: with platform-accounts enabled in the workflow, logins come from the platform's
// vault and the env vars below can stay unset. Values set here or in env vars win.
export default {
  project: ${JSON.stringify(o.projectName)},
${layout ? `  backend: {
    dir: ${JSON.stringify(o.backendDir ?? ".")},
    routesIndex: ${JSON.stringify(layout.routesIndex)}, // file that mounts your routers
    appFile: ${JSON.stringify(layout.appFile)},
    apiPrefix: ${JSON.stringify(layout.apiPrefix)},
    healthPath: "/health",
    envExample: ".env.example",
    modulesDir: ${JSON.stringify(layout.modulesDir)},
  },
  login: { path: "${layout.apiPrefix}/auth/login", tokenPath: "data.accessToken" },` : `  backend: {
    dir: ${JSON.stringify(o.backendDir ?? ".")},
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
    // The database checks read the code, and the database when there is one to read: the fresh one VeriQ
    // starts next to your app in GitHub, or the one in QA_DB_URL (use a read-only user). migrations runs last.
    pr: ["route-auth", "env-drift", "secrets", "health-cors", "api-auth", "api-smoke", "tenant-isolation", "ssrf", "password-storage", "db-schema", "row-locking", "migrations",
      "outbound-calls", "cron-monitoring", "error-tracking", "structured-logs", "least-privilege", "infra-code", "privacy-rights"],
    staging: ["health-cors", "api-auth", "api-smoke", "tenant-isolation", "error-pages", "pagination", "time-format"],
    // Every check, for a run started by hand. cold-start goes first, before anything else wakes the app.
    // idempotency, webhook-replay and ai-safety run once configured in pluginSettings (until then they say what to configure).
    full: ["cold-start", "route-auth", "env-drift", "secrets", "health-cors", "api-auth", "api-smoke", "tenant-isolation", "error-pages", "pagination", "time-format", "ssrf", "idempotency", "webhook-replay", "ai-safety", "load-smoke", "zap-baseline", "password-storage", "db-schema", "row-locking", "query-load", "migrations",
      "outbound-calls", "cron-monitoring", "error-tracking", "structured-logs", "least-privilege", "repo-protection", "release-hygiene", "infra-code", "dns-health", "privacy-rights"],
    local: ["route-auth", "env-drift", "secrets"],
  },
  gate: { failOn: "high" },
  // Load smoke (full suite): GET only, never more than 2 requests/s unless you raise it
  load: { maxRps: 2, durationSec: 30 },
  knownIssuesFile: "qa-known-issues.json",
};
`;
}

/** A frontend repository: no backend source; the staging dashboards are opened in a real browser */
function frontendConfigTs(projectName: string, accountLines: string, accounts: Array<{ name: string; environmentId?: string }>, webApps: ConfigWebApp[], appInGitHub: boolean): string {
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
    pr: ${appInGitHub ? `["secrets", "web-crawl", "web-a11y"], // the app runs in GitHub, so pull requests open it too` : `["secrets"]`},
    staging: ["web-crawl", "web-a11y", "web-caching"],
    full: ["cold-start", "secrets", "web-crawl", "web-a11y", "web-caching", "web-debounce", "web-error-states", "lighthouse"],
    local: ["secrets", "web-crawl", "web-a11y"],
  },
  gate: { failOn: "high" },
  knownIssuesFile: "qa-known-issues.json",
};
`;
}
