/**
 * What VeriQ can tell about the apps in a repository from its files alone, so a team doesn't
 * have to fill in the setup by hand: the framework, how to install, build, migrate, seed and
 * start each app, the port, the health and login paths, its databases and the environment
 * variables it reads.
 *
 * Every value comes with where it was found (file, and line where it matters). What can't be
 * found is left out and said in `notes`, never guessed silently. Works on any file source (a
 * GitHub repository through the API, a folder on disk) and reads only a bounded set of files.
 */
import type { AppDatabase } from "./ci.js";

export interface FileSource {
  /** Repository-relative file paths, with / separators */
  paths: string[];
  /** A file's text, or null when it can't be read (too big, gone) */
  read(path: string): Promise<string | null>;
}

export type DetectedLanguage = "node" | "python" | "php";
export interface DetectedApp {
  /** Folder of the app in the repository ("." for the root) */
  dir: string;
  name: string;
  kind: "backend" | "frontend";
  language: DetectedLanguage;
  framework: string;
  /** The matching VeriQ project stack */
  stack: "node-express" | "nestjs" | "fastapi" | "django" | "laravel" | "web-frontend" | "other";
  install?: string;
  build?: string;
  migrate?: string;
  seed?: string;
  start: string;
  port: number;
  /** A path that answers once the app is up (a health route), else "/" */
  readyPath: string;
  /** Frontends: the login page */
  loginPath?: string;
  databases: AppDatabase[];
  /** Plain variables the app needs to reach the databases VeriQ starts (frameworks that don't read DATABASE_URL) */
  env: Record<string, string>;
  /** Variables in .env.example that look like third-party keys: likely need a test value as a secret */
  secretHints: string[];
  /** The example env file that the run copies to .env */
  envFile?: string;
  /** Where each value was found: field → "file" or "file:line" */
  evidence: Record<string, string>;
  /** What VeriQ couldn't settle and the team should check */
  notes: string[];
}
export interface Detection { apps: DetectedApp[]; notes: string[] }

const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|\.next|\.nuxt|\.output|coverage|\.git|\.venv|venv|__pycache__|examples?|fixtures?|__tests__|tests?|e2e|docs?|storybook-static|out)(\/|$)/;
const MAX_DEPTH = 3;
const MAX_READS = 90;

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
const join = (dir: string, f: string) => (dir === "." ? f : `${dir}/${f}`);
const depth = (p: string) => p.split("/").length - 1;
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Detect the apps in a repository */
export async function detectApps(src: FileSource): Promise<Detection> {
  const files = new Set(src.paths.filter((p) => !SKIP_DIR.test(p)));
  let reads = 0;
  const cache = new Map<string, string | null>();
  const read = async (p: string) => {
    if (!files.has(p)) return null;
    if (cache.has(p)) return cache.get(p)!;
    if (reads >= MAX_READS) return null;
    reads++;
    const text = await src.read(p);
    cache.set(p, text);
    return text;
  };
  const ctx: Ctx = { files, read, has: (p) => files.has(p) };
  const notes: string[] = [];
  const apps: DetectedApp[] = [];
  const roots = new Map<string, Set<string>>();
  for (const p of files) {
    const name = p.slice(p.lastIndexOf("/") + 1);
    if (depth(p) > MAX_DEPTH) continue;
    if (["package.json", "composer.json", "manage.py", "pyproject.toml", "requirements.txt", "Pipfile"].includes(name)) {
      const dir = dirOf(p);
      roots.set(dir, (roots.get(dir) ?? new Set()).add(name));
    }
  }
  const level = (dir: string) => (dir === "." ? 0 : depth(dir) + 1);
  for (const [dir, manifests] of [...roots].sort(([a], [b]) => level(a) - level(b) || a.localeCompare(b))) {
    let app: DetectedApp | null = null;
    if (manifests.has("composer.json")) app = await php(ctx, dir);
    if (!app && (manifests.has("manage.py") || manifests.has("pyproject.toml") || manifests.has("requirements.txt") || manifests.has("Pipfile"))) app = await python(ctx, dir, manifests);
    if (!app && manifests.has("package.json")) app = await node(ctx, dir);
    if (app) apps.push(app);
  }
  if (!apps.length) notes.push(roots.size ? "No supported framework was found (Node: Express, NestJS, Fastify, Koa, Next.js, Vite, Angular…; Python: Django, FastAPI, Flask; PHP: Laravel, Symfony)." : "No package.json, composer.json or Python project file was found.");
  if (reads >= MAX_READS) notes.push(`Only the first ${MAX_READS} relevant files were read; check the values below.`);
  return { apps, notes };
}

interface Ctx { files: Set<string>; read: (p: string) => Promise<string | null>; has: (p: string) => boolean }

/** Files of an app, by pattern, nearest first */
const inApp = (ctx: Ctx, dir: string, re: RegExp, max = 12) =>
  [...ctx.files].filter((p) => (dir === "." || p.startsWith(dir + "/")) && re.test(dir === "." ? p : p.slice(dir.length + 1))).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b)).slice(0, max);

/** The first match of a pattern in a set of files */
async function find(ctx: Ctx, paths: string[], re: RegExp): Promise<{ file: string; line: number; m: RegExpExecArray } | null> {
  for (const p of paths) {
    const text = await ctx.read(p);
    if (!text) continue;
    const m = new RegExp(re.source, re.flags.replace("g", "")).exec(text);
    if (m) return { file: p, line: lineOf(text, m.index), m };
  }
  return null;
}

/** Variables of the example env file, and those that look like keys of outside services */
async function envExample(ctx: Ctx, dir: string) {
  const file = [".env.example", ".env.sample", ".env.template", ".env.dist"].map((f) => join(dir, f)).find((f) => ctx.has(f));
  if (!file) return { file: undefined, names: [] as string[] };
  const text = (await ctx.read(file)) ?? "";
  const names = [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]);
  return { file, names };
}
const OUTSIDE_KEY = /^(STRIPE|PAYPAL|SENDGRID|MAILGUN|POSTMARK|RESEND|TWILIO|AWS|S3|GCP|GOOGLE|FIREBASE|OPENAI|ANTHROPIC|GEMINI|CLOUDINARY|PUSHER|SENTRY|ALGOLIA|MAPBOX|SLACK|GITHUB_CLIENT|AUTH0|CLERK|SUPABASE)_?[A-Z0-9_]*(KEY|SECRET|TOKEN|ID|DSN|SID|PASSWORD)$/;
const secretHints = (names: string[]) => names.filter((n) => OUTSIDE_KEY.test(n)).slice(0, 20);

/** Plain variables for frameworks that read DB_HOST, DB_DATABASE… instead of DATABASE_URL */
function dbEnv(names: string[], dbs: AppDatabase[]): Record<string, string> {
  const db = dbs.find((d) => d !== "redis");
  if (!db || db === "sqlite") return names.includes("DB_CONNECTION") && db === "sqlite" ? { DB_CONNECTION: "sqlite", DB_DATABASE: "veriq-test.sqlite" } : {};
  const port = { postgres: "5432", mysql: "3306", mariadb: "3306", mongodb: "27017", sqlserver: "1433", oracle: "1521" }[db as Exclude<AppDatabase, "redis" | "sqlite">];
  const user = db === "sqlserver" ? "sa" : "app", password = db === "sqlserver" ? "VeriQ_test_pw1" : "app", database = db === "sqlserver" ? "master" : db === "oracle" ? "FREEPDB1" : "app";
  const conn = { postgres: "pgsql", mysql: "mysql", mariadb: "mysql", sqlserver: "sqlsrv", mongodb: "mongodb", oracle: "oracle" }[db as Exclude<AppDatabase, "redis" | "sqlite">];
  const values: Record<string, string> = {
    DB_CONNECTION: conn, DB_HOST: "127.0.0.1", DB_PORT: port, DB_DATABASE: database, DB_NAME: database, DB_USERNAME: user, DB_USER: user, DB_PASSWORD: password,
    POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: "5432", POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: "app",
    MYSQL_HOST: "127.0.0.1", MYSQL_PORT: "3306", MYSQL_DATABASE: "app", MYSQL_USER: "app", MYSQL_PASSWORD: "app",
  };
  return Object.fromEntries(names.filter((n) => n in values && (!n.startsWith("POSTGRES_") || db === "postgres") && (!n.startsWith("MYSQL_") || db === "mysql" || db === "mariadb")).map((n) => [n, values[n]]));
}

/** A health route: "/health", "api/v1/healthz/" (Django writes routes without the leading slash). A bare
 *  'status' or 'ping' is usually a JSON key, so those count only as a path ("/status"). */
const HEALTH = /['"`](\/?(?:[\w-]+\/)*(?:health|healthz|healthcheck)|\/(?:[\w-]+\/)*(?:status|ping))(\/?)['"`]/;
const routeOf = (m: RegExpExecArray) => `/${(m[1] + m[2]).replace(/^\//, "")}`;
const LOGIN_PAGE = /path\s*[:=]\s*['"`]\/?((?:[\w-]+\/)*(?:login|signin|sign-in))['"`]/i;

// ─── Node.js ─────────────────────────────────────────────────────────────────

const NODE_BACKENDS: Array<[string, string, DetectedApp["stack"], number]> = [
  ["@nestjs/core", "NestJS", "nestjs", 3000], ["express", "Express", "node-express", 3000], ["fastify", "Fastify", "other", 3000],
  ["koa", "Koa", "other", 3000], ["@hapi/hapi", "hapi", "other", 3000], ["@adonisjs/core", "AdonisJS", "other", 3333],
];
const NODE_FRONTENDS: Array<[string, string, number]> = [
  ["next", "Next.js", 3000], ["nuxt", "Nuxt", 3000], ["@remix-run/react", "Remix", 3000], ["@angular/core", "Angular", 4200],
  ["astro", "Astro", 4321], ["@sveltejs/kit", "SvelteKit", 4173], ["vite", "Vite", 4173], ["react-scripts", "Create React App", 3000],
];
const NODE_DBS: Array<[RegExp, AppDatabase]> = [
  [/^(pg|postgres|pg-promise|@neondatabase\/serverless|@vercel\/postgres|@supabase\/supabase-js)$/, "postgres"],
  [/^(mysql|mysql2)$/, "mysql"], [/^mariadb$/, "mariadb"], [/^(mongoose|mongodb|@typegoose\/typegoose)$/, "mongodb"],
  [/^(redis|ioredis|bull|bullmq|@upstash\/redis)$/, "redis"], [/^(sqlite3|better-sqlite3|@libsql\/client|sqlite)$/, "sqlite"],
  [/^(mssql|tedious)$/, "sqlserver"], [/^oracledb$/, "oracle"],
];
const PRISMA_PROVIDER: Record<string, AppDatabase> = { postgresql: "postgres", cockroachdb: "postgres", mysql: "mysql", mongodb: "mongodb", sqlite: "sqlite", sqlserver: "sqlserver" };

async function node(ctx: Ctx, dir: string): Promise<DetectedApp | null> {
  const pkgFile = join(dir, "package.json");
  let pkg: any;
  try { pkg = JSON.parse((await ctx.read(pkgFile)) ?? ""); } catch { return null; }
  const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
  const scripts: Record<string, string> = pkg.scripts ?? {};
  const backend = NODE_BACKENDS.find(([d]) => d in deps);
  const frontend = NODE_FRONTENDS.find(([d]) => d in deps);
  // Next.js with a custom Express server is still a Next.js app
  if (!backend && !frontend) return null;
  const isFront = !!frontend && (!backend || frontend[0] === "next" || frontend[0] === "nuxt");
  const evidence: Record<string, string> = { framework: `${pkgFile} (${isFront ? frontend![0] : backend![0]})` };
  const notes: string[] = [];
  const pm = ctx.has(join(dir, "pnpm-lock.yaml")) || ctx.has("pnpm-lock.yaml") ? "pnpm" : ctx.has(join(dir, "yarn.lock")) || ctx.has("yarn.lock") ? "yarn" : "npm";
  const run = (s: string) => (pm === "npm" ? `npm run ${s}` : `${pm} ${s}`);
  const exec = pm === "pnpm" ? "pnpm exec" : pm === "yarn" ? "yarn" : "npx";
  // A workspace whose lockfile is at the repository root installs from there
  let install: string | undefined;
  if (dir !== "." && !["package-lock.json", "yarn.lock", "pnpm-lock.yaml"].some((l) => ctx.has(join(dir, l))) && ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"].some((l) => ctx.has(l))) {
    install = `cd "$GITHUB_WORKSPACE" && ${pm === "npm" ? "npm ci" : pm === "pnpm" ? "corepack enable && pnpm install --frozen-lockfile" : "corepack enable && yarn install"}`;
    evidence.install = "lockfile at the repository root (a workspace)";
  }
  const build = scripts.build ? run("build") : undefined;
  if (build) evidence.build = `${pkgFile} scripts.build`;

  const env = await envExample(ctx, dir);
  const app: DetectedApp = {
    dir, name: pkg.name || (dir === "." ? "app" : dir.split("/").pop()!), kind: isFront ? "frontend" : "backend", language: "node",
    framework: isFront ? frontend![1] : backend![1], stack: isFront ? "web-frontend" : backend![2],
    ...(install ? { install } : {}), ...(build ? { build } : {}),
    start: "", port: isFront ? frontend![2] : backend![3], readyPath: "/", databases: [], env: {}, secretHints: secretHints(env.names),
    ...(env.file ? { envFile: env.file } : {}), evidence, notes,
  };

  if (isFront) {
    const [dep, , port] = frontend!;
    const host = "--host 127.0.0.1";
    app.start = dep === "next" ? `${exec} next start -H 127.0.0.1 -p ${port}`
      : dep === "nuxt" ? "node .output/server/index.mjs"
      : dep === "vite" ? `${exec} vite preview ${host} --port ${port} --strictPort`
      : dep === "astro" ? `${exec} astro preview ${host} --port ${port}`
      : dep === "@sveltejs/kit" ? `${exec} vite preview ${host} --port ${port} --strictPort`
      : dep === "@angular/core" ? `${exec} ng serve ${host} --port ${port}`
      : dep === "react-scripts" ? `npx --yes serve -s build -l tcp://127.0.0.1:${port}`
      : scripts.start ? run("start") : "";
    evidence.start = `${frontend![1]}'s production server`;
    if (dep === "@angular/core") notes.push("Angular runs with ng serve (a development build); serve the built files instead if you prefer.");
    if (!build && dep !== "@angular/core") notes.push("No build script in package.json: the start command needs a built app.");
    // A route declared in the router, or a file-based route (Next.js, Nuxt, SvelteKit, Remix)
    const declared = await find(ctx, inApp(ctx, dir, /^(src|app)\/.*\.(t|j)sx?$|^(src\/)?router\.(t|j)s$/, 40), LOGIN_PAGE);
    const fileRoute = inApp(ctx, dir, /^(src\/)?(app|pages|routes)\/((\([\w-]+\)|[\w-]+)\/)*(login|signin|sign-in)(\/(page|index|\+page))?\.(t|j)sx?$|^(src\/)?(pages|routes)\/(login|signin|sign-in)\.(vue|svelte)$/, 1)[0];
    if (declared) { app.loginPath = `/${declared.m[1]}`; evidence.loginPath = `${declared.file}:${declared.line}`; }
    else if (fileRoute) {
      const segs = fileRoute.slice(dir === "." ? 0 : dir.length + 1).split("/").slice(0, -1).filter((s) => !/^(src|app|pages|routes)$/.test(s) && !/^\(.*\)$/.test(s));
      const leaf = fileRoute.match(/(login|signin|sign-in)(?=(\/(page|index|\+page))?\.\w+$)/)![1];
      app.loginPath = `/${[...segs.filter((s) => s !== leaf), leaf].join("/")}`;
      evidence.loginPath = fileRoute;
    } else notes.push("No login page was found: set the dashboard's login path in the environment.");
  } else {
    if (scripts["start:prod"]) { app.start = run("start:prod"); evidence.start = `${pkgFile} scripts["start:prod"]`; }
    else if (scripts.start) { app.start = run("start"); evidence.start = `${pkgFile} scripts.start`; }
    else if (pkg.main) { app.start = `node ${pkg.main}`; evidence.start = `${pkgFile} main`; }
    else {
      const entry = ["server.js", "index.js", "app.js", "src/server.js", "src/index.js"].map((f) => join(dir, f)).find((f) => ctx.has(f));
      if (entry) { app.start = `node ${entry.slice(dir === "." ? 0 : dir.length + 1)}`; evidence.start = entry; }
    }
    if (/\bnodemon\b|\bts-node-dev\b|--watch\b/.test(app.start && scripts[app.start.split(" ").pop()!] || "")) notes.push(`The start script watches for changes (${scripts[app.start.split(" ").pop()!]}); a plain start is steadier in CI.`);
    const entries = inApp(ctx, dir, /^(src\/)?(main|server|app|index)\.(t|j)s$/, 6);
    const listen = await find(ctx, entries, /\.listen\(\s*(?:[\w.]*PORT[\w.]*\s*(?:\|\||\?\?)\s*)?['"]?(\d{2,5})|PORT\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})/);
    if (listen) { app.port = Number(listen.m[1] ?? listen.m[2]); evidence.port = `${listen.file}:${listen.line}`; }
    const readsPort = await find(ctx, entries, /process\.env\.PORT|configService\.get\(['"]PORT/);
    if (!readsPort && !listen) notes.push(`The port wasn't found in the code: ${app.port} is ${app.framework}'s default; the app also gets PORT.`);
    const health = await find(ctx, inApp(ctx, dir, /^src\/.*(route|controller|health|app|main|server|index)[\w.-]*\.(t|j)s$|^(main|server|app|index)\.(t|j)s$/, 30), HEALTH);
    if (health) { app.readyPath = routeOf(health.m); evidence.readyPath = `${health.file}:${health.line}`; }
  }

  // Databases: driver packages, then Prisma's provider
  const dbs = new Set<AppDatabase>();
  for (const d of Object.keys(deps)) for (const [re, db] of NODE_DBS) if (re.test(d)) { dbs.add(db); evidence[`db:${db}`] ??= `${pkgFile} (${d})`; }
  const schema = inApp(ctx, dir, /(^|\/)schema\.prisma$/, 1)[0];
  if (schema) {
    const p = await find(ctx, [schema], /provider\s*=\s*"(postgresql|cockroachdb|mysql|mongodb|sqlite|sqlserver)"/);
    if (p) { dbs.add(PRISMA_PROVIDER[p.m[1]]); evidence[`db:${PRISMA_PROVIDER[p.m[1]]}`] = `${p.file}:${p.line}`; }
  }
  app.databases = [...dbs];
  if (dbs.has("mysql") && dbs.has("mariadb")) app.databases = app.databases.filter((d) => d !== "mariadb");

  // Schema and seed: the project's own scripts first, then the ORM's command
  const migrateScript = Object.keys(scripts).find((s) => /^(db:)?(migrate|migrations?)(:(run|latest|up|deploy))?$/.test(s) && !/dev|make|create|generate/.test(scripts[s]));
  const seedScript = Object.keys(scripts).find((s) => /^(db:)?seed(:run)?$/.test(s));
  const prismaMigrations = schema && [...ctx.files].some((f) => f.startsWith(`${dirOf(schema)}/migrations/`));
  if (migrateScript) { app.migrate = run(migrateScript); evidence.migrate = `${pkgFile} scripts["${migrateScript}"]`; }
  else if (schema && "prisma" in deps && !dbs.has("mongodb")) { app.migrate = `${exec} prisma ${prismaMigrations ? "migrate deploy" : "db push --skip-generate"}`; evidence.migrate = schema; }
  else if ("knex" in deps && inApp(ctx, dir, /^knexfile\.(t|j)s$/, 1).length) { app.migrate = `${exec} knex migrate:latest`; evidence.migrate = join(dir, "knexfile"); }
  else if ("sequelize-cli" in deps) { app.migrate = `${exec} sequelize-cli db:migrate`; evidence.migrate = `${pkgFile} (sequelize-cli)`; }
  else if ("drizzle-kit" in deps) { app.migrate = `${exec} drizzle-kit migrate`; evidence.migrate = `${pkgFile} (drizzle-kit)`; }
  if (seedScript) { app.seed = run(seedScript); evidence.seed = `${pkgFile} scripts["${seedScript}"]`; }
  else if (pkg.prisma?.seed) { app.seed = `${exec} prisma db seed`; evidence.seed = `${pkgFile} prisma.seed`; }
  else if ("knex" in deps && inApp(ctx, dir, /^seeds?\//, 1).length) { app.seed = `${exec} knex seed:run`; evidence.seed = inApp(ctx, dir, /^seeds?\//, 1)[0]; }
  else if ("sequelize-cli" in deps && inApp(ctx, dir, /seeders\//, 1).length) { app.seed = `${exec} sequelize-cli db:seed:all`; evidence.seed = inApp(ctx, dir, /seeders\//, 1)[0]; }
  if (app.kind === "backend" && !app.seed) notes.push("No seed script was found: the test accounts must exist in the fresh database (add a seed command).");
  app.env = dbEnv(env.names, app.databases);
  if (!app.start) { notes.push("No start command was found: add one."); }
  return app;
}

// ─── Python ──────────────────────────────────────────────────────────────────

const PY_DBS: Array<[RegExp, AppDatabase]> = [
  [/^(psycopg2(-binary)?|psycopg(\[[\w,]+\])?|asyncpg)$/i, "postgres"], [/^(mysqlclient|pymysql|aiomysql|mysql-connector-python)$/i, "mysql"],
  [/^(pymongo|motor|mongoengine|beanie|djongo)$/i, "mongodb"], [/^(redis|django-redis|celery\[redis\])$/i, "redis"],
  [/^(pyodbc|mssql-django|pymssql)$/i, "sqlserver"], [/^(oracledb|cx[_-]oracle)$/i, "oracle"], [/^(aiosqlite)$/i, "sqlite"],
];

async function python(ctx: Ctx, dir: string, manifests: Set<string>): Promise<DetectedApp | null> {
  const texts: Array<[string, string]> = [];
  for (const f of ["requirements.txt", "requirements/base.txt", "requirements/prod.txt", "pyproject.toml", "Pipfile"]) {
    const t = await ctx.read(join(dir, f));
    if (t) texts.push([join(dir, f), t]);
  }
  const deps = new Map<string, string>();
  for (const [file, t] of texts) {
    for (const m of t.matchAll(/^\s*["']?([A-Za-z0-9_.\[\],-]+)\s*(?:[=<>~!]=?|["',]|$)/gm)) deps.set(m[1].toLowerCase(), file);
    for (const m of t.matchAll(/["']([A-Za-z0-9_.\[\],-]+)\s*(?:[=<>~!]=?[^"']*)?["']/g)) if (!deps.has(m[1].toLowerCase())) deps.set(m[1].toLowerCase(), file);
  }
  const has = (d: string) => deps.has(d);
  const framework = manifests.has("manage.py") || has("django") ? "Django" : has("fastapi") ? "FastAPI" : has("flask") ? "Flask" : null;
  if (!framework) return null;
  const evidence: Record<string, string> = { framework: manifests.has("manage.py") ? join(dir, "manage.py") : deps.get(framework.toLowerCase())! };
  const notes: string[] = [];
  const poetry = ctx.has(join(dir, "poetry.lock")), uv = ctx.has(join(dir, "uv.lock")), pipenv = manifests.has("Pipfile");
  const prefix = poetry ? "poetry run " : uv ? "uv run " : pipenv ? "pipenv run " : "";
  const install = poetry ? "pip install poetry && poetry install --no-interaction --no-root" : uv ? "pip install uv && uv sync" : pipenv ? "pip install pipenv && pipenv install --dev"
    : manifests.has("requirements.txt") ? "pip install -r requirements.txt" : "pip install .";
  evidence.install = poetry ? "poetry.lock" : uv ? "uv.lock" : pipenv ? "Pipfile" : manifests.has("requirements.txt") ? join(dir, "requirements.txt") : join(dir, "pyproject.toml");
  const env = await envExample(ctx, dir);
  const app: DetectedApp = {
    dir, name: dir === "." ? "app" : dir.split("/").pop()!, kind: "backend", language: "python", framework,
    stack: framework === "Django" ? "django" : framework === "FastAPI" ? "fastapi" : "other",
    install, start: "", port: framework === "Flask" ? 5000 : 8000, readyPath: "/", databases: [], env: {}, secretHints: secretHints(env.names),
    ...(env.file ? { envFile: env.file } : {}), evidence, notes,
  };
  const pyFiles = inApp(ctx, dir, /\.py$/, 400).filter((f) => !/migrations\//.test(f));
  if (framework === "Django") {
    const wsgi = pyFiles.find((f) => f.endsWith("/wsgi.py"));
    const project = wsgi ? wsgi.slice(dir === "." ? 0 : dir.length + 1, -"/wsgi.py".length).replace(/\//g, ".") : null;
    app.start = has("gunicorn") && project ? `${prefix}gunicorn ${project}.wsgi --bind 127.0.0.1:8000` : `${prefix}python manage.py runserver 127.0.0.1:8000 --noreload`;
    evidence.start = has("gunicorn") && project ? `${wsgi} and gunicorn` : join(dir, "manage.py");
    app.migrate = `${prefix}python manage.py migrate --noinput`;
    evidence.migrate = join(dir, "manage.py");
    const seedCmd = pyFiles.find((f) => /management\/commands\/(seed|seed_\w+|populate\w*|create_test\w*)\.py$/.test(f));
    if (seedCmd) { app.seed = `${prefix}python manage.py ${seedCmd.split("/").pop()!.slice(0, -3)}`; evidence.seed = seedCmd; }
    const settings = pyFiles.filter((f) => /settings(\/[\w]+)?\.py$/.test(f)).slice(0, 4);
    const engine = await find(ctx, settings, /ENGINE['"]?\s*[:=]\s*['"]django\.db\.backends\.(postgresql|mysql|sqlite3|oracle)/);
    if (engine) { const db = ({ postgresql: "postgres", mysql: "mysql", sqlite3: "sqlite", oracle: "oracle" } as const)[engine.m[1] as "postgresql"]; deps.set(`django:${db}`, engine.file); app.databases.push(db); evidence[`db:${db}`] = `${engine.file}:${engine.line}`; }
  } else {
    const ctor = framework === "FastAPI" ? /^(\w+)\s*=\s*FastAPI\(/m : /^(\w+)\s*=\s*Flask\(/m;
    const hit = await find(ctx, pyFiles.filter((f) => /(main|app|server|api|__init__|wsgi|asgi)\.py$/.test(f)).slice(0, 15), ctor);
    if (hit) {
      const module = hit.file.slice(dir === "." ? 0 : dir.length + 1, -3).replace(/\//g, ".").replace(/\.__init__$/, "");
      app.start = framework === "FastAPI" ? `${prefix}uvicorn ${module}:${hit.m[1]} --host 127.0.0.1 --port 8000` : `${prefix}flask --app ${module}:${hit.m[1]} run --host 127.0.0.1 --port 5000`;
      evidence.start = `${hit.file}:${hit.line}`;
    } else notes.push(`The ${framework} application object wasn't found: set the start command.`);
    if (ctx.has(join(dir, "alembic.ini"))) { app.migrate = `${prefix}alembic upgrade head`; evidence.migrate = join(dir, "alembic.ini"); }
    else if (framework === "Flask" && has("flask-migrate") && hit) { app.migrate = `${prefix}flask --app ${app.start.split("--app ")[1].split(" ")[0]} db upgrade`; evidence.migrate = deps.get("flask-migrate")!; }
  }
  for (const [d, file] of deps) for (const [re, db] of PY_DBS) if (re.test(d) && !app.databases.includes(db)) { app.databases.push(db); evidence[`db:${db}`] = `${file} (${d})`; }
  const health = await find(ctx, pyFiles.filter((f) => /(urls|main|app|routes?|views|api)\.py$|routers?\//.test(f)).slice(0, 25), HEALTH);
  if (health) { app.readyPath = routeOf(health.m); evidence.readyPath = `${health.file}:${health.line}`; }
  if (!app.seed) notes.push("No seed command was found: the test accounts must exist in the fresh database (add a seed command).");
  app.env = dbEnv(env.names, app.databases);
  return app;
}

// ─── PHP ─────────────────────────────────────────────────────────────────────

async function php(ctx: Ctx, dir: string): Promise<DetectedApp | null> {
  const file = join(dir, "composer.json");
  let c: any;
  try { c = JSON.parse((await ctx.read(file)) ?? ""); } catch { return null; }
  const req: Record<string, string> = { ...c.require, ...c["require-dev"] };
  const laravel = "laravel/framework" in req, symfony = "symfony/framework-bundle" in req, slim = "slim/slim" in req;
  if (!laravel && !symfony && !slim) return null;
  const evidence: Record<string, string> = { framework: `${file} (${laravel ? "laravel/framework" : symfony ? "symfony/framework-bundle" : "slim/slim"})` };
  const notes: string[] = [];
  const env = await envExample(ctx, dir);
  const front = ctx.has(join(dir, "package.json")) ? await ctx.read(join(dir, "package.json")) : null;
  let assets: string | undefined;
  try { if (front && JSON.parse(front).scripts?.build) assets = `${ctx.has(join(dir, "package-lock.json")) ? "npm ci" : "npm install"} && npm run build`; } catch { /* not JSON */ }
  const app: DetectedApp = {
    dir, name: c.name?.split("/").pop() ?? (dir === "." ? "app" : dir.split("/").pop()!), kind: "backend", language: "php",
    framework: laravel ? "Laravel" : symfony ? "Symfony" : "Slim", stack: laravel ? "laravel" : "other",
    install: "composer install --no-interaction --prefer-dist --no-progress", start: "", port: 8000, readyPath: "/", databases: [], env: {},
    secretHints: secretHints(env.names), ...(env.file ? { envFile: env.file } : {}), evidence: { ...evidence, install: file }, notes,
  };
  if (laravel) {
    app.build = `php artisan key:generate --force${assets ? ` && ${assets}` : ""}`;
    app.evidence.build = assets ? `${join(dir, "artisan")} and ${join(dir, "package.json")} scripts.build` : join(dir, "artisan");
    app.migrate = "php artisan migrate --force";
    app.evidence.migrate = join(dir, "database/migrations");
    if (ctx.has(join(dir, "database/seeders/DatabaseSeeder.php"))) { app.seed = "php artisan db:seed --force"; app.evidence.seed = join(dir, "database/seeders/DatabaseSeeder.php"); }
    app.start = "php artisan serve --host=127.0.0.1 --port=8000";
    app.evidence.start = join(dir, "artisan");
    const connection = env.file ? await find(ctx, [env.file], /^DB_CONNECTION=(mysql|mariadb|pgsql|sqlite|sqlsrv)/m) : null;
    if (connection) {
      const db = ({ mysql: "mysql", mariadb: "mariadb", pgsql: "postgres", sqlite: "sqlite", sqlsrv: "sqlserver" } as const)[connection.m[1] as "mysql"];
      app.databases.push(db); app.evidence[`db:${db}`] = `${connection.file}:${connection.line}`;
    }
    if (/^REDIS_HOST=/m.test((env.file && (await ctx.read(env.file))) || "") && "predis/predis" in req) { app.databases.push("redis"); app.evidence["db:redis"] = `${file} (predis/predis)`; }
  } else {
    app.start = "php -S 127.0.0.1:8000 -t public";
    app.evidence.start = join(dir, "public");
    if (symfony && "doctrine/doctrine-migrations-bundle" in req) { app.migrate = "php bin/console doctrine:migrations:migrate --no-interaction"; app.evidence.migrate = `${file} (doctrine-migrations-bundle)`; }
    const url = env.file ? await find(ctx, [env.file], /^DATABASE_URL="?(postgresql|mysql|sqlite|mariadb)/m) : null;
    if (url) { const db = ({ postgresql: "postgres", mysql: "mysql", sqlite: "sqlite", mariadb: "mariadb" } as const)[url.m[1] as "mysql"]; app.databases.push(db); app.evidence[`db:${db}`] = `${url.file}:${url.line}`; }
  }
  const routes = inApp(ctx, dir, /^routes\/(api|web)\.php$|^config\/routes/, 4);
  const health = await find(ctx, routes, /['"]\/?((?:[\w-]+\/)*(?:health|healthz|up|status|ping))['"]/);
  if (health) { app.readyPath = `/${health.m[1].replace(/^\//, "")}`; app.evidence.readyPath = `${health.file}:${health.line}`; }
  else if (laravel && ctx.has(join(dir, "bootstrap/app.php"))) {
    const up = await find(ctx, [join(dir, "bootstrap/app.php")], /health:\s*['"](\/[\w-]+)['"]/);
    if (up) { app.readyPath = up.m[1]; app.evidence.readyPath = `${up.file}:${up.line}`; }
  }
  if (!app.seed) notes.push("No seeder was found: the test accounts must exist in the fresh database (add a seed command).");
  app.env = dbEnv(env.names, app.databases);
  return app;
}
