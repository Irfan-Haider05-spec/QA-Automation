/**
 * Setup detection from a repository's files: each framework's commands, port, health and login
 * paths, databases and the variables the app reads, with where each value came from.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectApps, type FileSource } from "@qa/shared";

const repo = (files: Record<string, string>): FileSource & { reads: string[] } => {
  const reads: string[] = [];
  return { paths: Object.keys(files), reads, read: async (p) => { reads.push(p); return files[p] ?? null; } };
};
const json = (o: unknown) => JSON.stringify(o, null, 2);

test("an Express + MongoDB API (Rewaldo's shape): build, start, port, health, seed, databases, outside keys", async () => {
  const d = await detectApps(repo({
    "package.json": json({ name: "rewaldo-api", scripts: { build: "tsc", start: "node dist/server.js", dev: "nodemon src/server.ts", seed: "ts-node src/seed.ts" },
      dependencies: { express: "^4", mongoose: "^8", ioredis: "^5" }, devDependencies: { typescript: "^5" } }),
    "package-lock.json": "{}",
    "src/server.ts": "import app from './app';\nconst PORT = process.env.PORT || 5000;\napp.listen(PORT);\n",
    "src/routes/health.routes.ts": "router.get('/api/v1/health', (req, res) => res.json({ ok: true }));\n",
    ".env.example": "PORT=5000\nMONGODB_URI=mongodb://localhost/rewaldo\nJWT_SECRET=change-me\nSTRIPE_SECRET_KEY=\nSENDGRID_API_KEY=\n",
    "node_modules/express/package.json": json({ name: "express", dependencies: { koa: "1" } }),
  }));
  assert.equal(d.apps.length, 1, "node_modules is not an app");
  const a = d.apps[0];
  assert.deepEqual({ dir: a.dir, kind: a.kind, framework: a.framework, stack: a.stack, language: a.language }, { dir: ".", kind: "backend", framework: "Express", stack: "node-express", language: "node" });
  assert.equal(a.install, undefined, "the run installs from the lockfile");
  assert.equal(a.build, "npm run build");
  assert.equal(a.start, "npm run start");
  assert.equal(a.port, 5000);
  assert.equal(a.evidence.port, "src/server.ts:2");
  assert.equal(a.readyPath, "/api/v1/health");
  assert.equal(a.evidence.readyPath, "src/routes/health.routes.ts:1");
  assert.equal(a.seed, "npm run seed");
  assert.equal(a.migrate, undefined);
  assert.deepEqual(a.databases.sort(), ["mongodb", "redis"]);
  assert.equal(a.evidence["db:mongodb"], "package.json (mongoose)");
  assert.deepEqual(a.secretHints, ["STRIPE_SECRET_KEY", "SENDGRID_API_KEY"]);
  assert.equal(a.envFile, ".env.example");
  assert.deepEqual(a.env, {});
});

test("NestJS + Prisma on PostgreSQL: the production start, prisma migrate deploy and prisma seed", async () => {
  const d = await detectApps(repo({
    "api/package.json": json({ name: "shop-api", scripts: { build: "nest build", start: "nest start", "start:prod": "node dist/main", migrate: "prisma migrate dev --name init" },
      dependencies: { "@nestjs/core": "10", "@prisma/client": "5" }, devDependencies: { prisma: "5" }, prisma: { seed: "ts-node prisma/seed.ts" } }),
    "api/package-lock.json": "{}",
    "api/prisma/schema.prisma": 'generator client {\n  provider = "prisma-client-js"\n}\ndatasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
    "api/prisma/migrations/20240101_init/migration.sql": "create table x();",
    "api/src/main.ts": "async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(process.env.PORT ?? 3000);\n}\n",
  }));
  const a = d.apps[0];
  assert.deepEqual({ dir: a.dir, framework: a.framework, stack: a.stack }, { dir: "api", framework: "NestJS", stack: "nestjs" });
  assert.equal(a.start, "npm run start:prod");
  assert.equal(a.port, 3000);
  assert.equal(a.migrate, "npx prisma migrate deploy", "a script that runs prisma migrate dev is not for CI: it prompts and creates migrations");
  assert.equal(a.seed, "npx prisma db seed");
  assert.deepEqual(a.databases, ["postgres"]);
  assert.equal(a.evidence["db:postgres"], "api/prisma/schema.prisma:5");
});

test("two Vite dashboards in one workspace: install from the root lockfile, each login page from its router", async () => {
  const d = await detectApps(repo({
    "package.json": json({ name: "frontends", private: true, workspaces: ["admin", "business"] }),
    "package-lock.json": "{}",
    "admin/package.json": json({ name: "admin", scripts: { build: "vite build" }, dependencies: { react: "18" }, devDependencies: { vite: "5" } }),
    "admin/src/App.tsx": "<Routes>\n  <Route path=\"/login\" element={<Login />} />\n</Routes>",
    "business/package.json": json({ name: "business", scripts: { build: "vite build" }, devDependencies: { vite: "5" } }),
    "business/src/router.ts": "export const routes = [\n  { path: '/auth/login', component: Login },\n];",
    "business/.env.example": "VITE_API_URL=http://localhost:5000\nVITE_GOOGLE_MAPS_KEY=\n",
  }));
  assert.deepEqual(d.apps.map((a) => [a.dir, a.kind, a.framework, a.loginPath, a.port]), [["admin", "frontend", "Vite", "/login", 4173], ["business", "frontend", "Vite", "/auth/login", 4173]]);
  const a = d.apps[0];
  assert.equal(a.install, 'cd "$GITHUB_WORKSPACE" && npm ci');
  assert.equal(a.build, "npm run build");
  assert.equal(a.start, "npx vite preview --host 127.0.0.1 --port 4173 --strictPort");
  assert.equal(a.stack, "web-frontend");
  assert.equal(a.evidence.loginPath, "admin/src/App.tsx:2");
  assert.equal(d.apps[1].envFile, "business/.env.example");
});

test("Next.js: file-based login page inside a route group; pnpm", async () => {
  const d = await detectApps(repo({
    "package.json": json({ name: "site", scripts: { build: "next build", start: "next start" }, dependencies: { next: "14", react: "18", pg: "8" } }),
    "pnpm-lock.yaml": "",
    "app/(auth)/login/page.tsx": "export default function Login() {}",
  }));
  const a = d.apps[0];
  assert.deepEqual([a.framework, a.kind, a.loginPath, a.start, a.build], ["Next.js", "frontend", "/login", "pnpm exec next start -H 127.0.0.1 -p 3000", "pnpm build"]);
  assert.equal(a.evidence.loginPath, "app/(auth)/login/page.tsx");
  assert.deepEqual(a.databases, ["postgres"]);
});

test("Django on PostgreSQL with gunicorn, a seed command and DB_* settings", async () => {
  const d = await detectApps(repo({
    "manage.py": "#!/usr/bin/env python\n",
    "requirements.txt": "Django==5.0\ngunicorn==21.2\npsycopg2-binary>=2.9\nredis\n",
    "shop/wsgi.py": "application = get_wsgi_application()",
    "shop/settings.py": "DATABASES = {\n  'default': {\n    'ENGINE': 'django.db.backends.postgresql',\n    'HOST': os.environ['DB_HOST'],\n  }\n}\n",
    "shop/urls.py": "urlpatterns = [path('api/healthz', health)]",
    "orders/management/commands/seed_demo.py": "class Command(BaseCommand): pass",
    "orders/migrations/0001_initial.py": "",
    ".env.example": "DB_HOST=localhost\nDB_NAME=shop\nDB_USER=shop\nDB_PASSWORD=\nSECRET_KEY=dev\n",
  }));
  const a = d.apps[0];
  assert.deepEqual([a.framework, a.stack, a.language], ["Django", "django", "python"]);
  assert.equal(a.install, "pip install -r requirements.txt");
  assert.equal(a.start, "gunicorn shop.wsgi --bind 127.0.0.1:8000");
  assert.equal(a.migrate, "python manage.py migrate --noinput");
  assert.equal(a.seed, "python manage.py seed_demo");
  assert.deepEqual(a.databases.sort(), ["postgres", "redis"]);
  assert.equal(a.evidence["db:postgres"], "shop/settings.py:3");
  assert.equal(a.readyPath, "/api/healthz");
  assert.deepEqual(a.env, { DB_HOST: "127.0.0.1", DB_NAME: "app", DB_USER: "app", DB_PASSWORD: "app" });
});

test("FastAPI with Poetry, SQLAlchemy on MySQL and Alembic", async () => {
  const d = await detectApps(repo({
    "pyproject.toml": '[tool.poetry.dependencies]\npython = "^3.11"\nfastapi = "^0.110"\nuvicorn = "^0.29"\nsqlalchemy = "^2"\npymysql = "^1.1"\nalembic = "^1.13"\n',
    "poetry.lock": "",
    "alembic.ini": "[alembic]",
    "app/main.py": "from fastapi import FastAPI\n\napi = FastAPI(title='Orders')\n\n@api.get('/health')\ndef health(): return {}\n",
  }));
  const a = d.apps[0];
  assert.deepEqual([a.framework, a.stack], ["FastAPI", "fastapi"]);
  assert.equal(a.install, "pip install poetry && poetry install --no-interaction --no-root");
  assert.equal(a.start, "poetry run uvicorn app.main:api --host 127.0.0.1 --port 8000");
  assert.equal(a.evidence.start, "app/main.py:3");
  assert.equal(a.migrate, "poetry run alembic upgrade head");
  assert.deepEqual(a.databases, ["mysql"]);
  assert.equal(a.readyPath, "/health");
  assert.match(a.notes.join(" "), /No seed command/);
});

test("Laravel on MySQL with Redis: key generation, assets, migrations, seeder, DB_* values, the /up health route", async () => {
  const d = await detectApps(repo({
    "composer.json": json({ name: "acme/shop", require: { php: "^8.2", "laravel/framework": "^11.0", "predis/predis": "^2" } }),
    "artisan": "#!/usr/bin/env php",
    "package.json": json({ scripts: { build: "vite build" }, devDependencies: { vite: "5", "laravel-vite-plugin": "1" } }),
    "database/seeders/DatabaseSeeder.php": "<?php",
    "database/migrations/2024_01_01_create_users.php": "<?php",
    "bootstrap/app.php": "->withRouting(\n  web: __DIR__.'/../routes/web.php',\n  health: '/up',\n)",
    ".env.example": "APP_KEY=\nDB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=laravel\nDB_USERNAME=root\nDB_PASSWORD=\nREDIS_HOST=127.0.0.1\nAWS_ACCESS_KEY_ID=\n",
  }));
  assert.equal(d.apps.length, 1, "Laravel's package.json builds its assets; it is not a second app");
  const a = d.apps[0];
  assert.deepEqual([a.framework, a.stack, a.language], ["Laravel", "laravel", "php"]);
  assert.equal(a.install, "composer install --no-interaction --prefer-dist --no-progress");
  assert.equal(a.build, "php artisan key:generate --force && npm install && npm run build");
  assert.equal(a.migrate, "php artisan migrate --force");
  assert.equal(a.seed, "php artisan db:seed --force");
  assert.equal(a.start, "php artisan serve --host=127.0.0.1 --port=8000");
  assert.deepEqual(a.databases, ["mysql", "redis"]);
  assert.equal(a.readyPath, "/up");
  assert.deepEqual(a.env, { DB_CONNECTION: "mysql", DB_HOST: "127.0.0.1", DB_PORT: "3306", DB_DATABASE: "app", DB_USERNAME: "app", DB_PASSWORD: "app" });
  assert.deepEqual(a.secretHints, ["AWS_ACCESS_KEY_ID"]);
});

test("a hard-coded port, SQL Server, Oracle and SQLite drivers; and a repository with nothing to run", async () => {
  const d = await detectApps(repo({
    "package.json": json({ name: "legacy", main: "server.js", dependencies: { express: "4", mssql: "10", oracledb: "6", "better-sqlite3": "9" } }),
    "server.js": "const app = express();\napp.listen(8080, () => console.log('up'));\n",
  }));
  const a = d.apps[0];
  assert.equal(a.start, "node server.js");
  assert.equal(a.port, 8080);
  assert.deepEqual(a.databases.sort(), ["oracle", "sqlite", "sqlserver"]);
  const none = await detectApps(repo({ "README.md": "# hello" }));
  assert.deepEqual(none.apps, []);
  assert.match(none.notes[0], /No package.json, composer.json or Python project file/);
  const unknown = await detectApps(repo({ "package.json": json({ name: "lib", dependencies: { lodash: "4" } }) }));
  assert.match(unknown.notes[0], /No supported framework/);
});

test("a monorepo with many apps: reading stops at the cap and says so", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 40; i++) {
    files[`services/s${i}/package.json`] = json({ name: `s${i}`, scripts: { start: "node index.js" }, dependencies: { express: "4" } });
    files[`services/s${i}/index.js`] = "app.listen(3000)";
    files[`services/s${i}/server.js`] = "app.listen(3000)";
    files[`services/s${i}/src/routes.route.js`] = "router.get('/health', ok)";
  }
  const src = repo(files);
  const d = await detectApps(src);
  assert.ok(src.reads.length <= 90, `${src.reads.length} reads`);
  assert.ok(d.apps.length > 0 && d.apps.length < 40, `${d.apps.length} apps`);
  assert.match(d.notes.join(" "), /Only the first 90 relevant files were read/);
});

test("reads a bounded set of files, never everything", async () => {
  const files: Record<string, string> = { "package.json": json({ name: "big", scripts: { start: "node src/index.js" }, dependencies: { express: "4" } }) };
  for (let i = 0; i < 500; i++) files[`src/routes/r${i}.route.js`] = "router.get('/x', h)";
  const src = repo(files);
  const d = await detectApps(src);
  assert.equal(d.apps.length, 1);
  assert.ok(src.reads.length <= 90, `${src.reads.length} reads`);
});

test("health routes: Django's trailing slash is kept; a 'status' JSON key is not a route", async () => {
  const django = await detectApps(repo({ "manage.py": "", "requirements.txt": "django\n", "site/urls.py": "urlpatterns = [path('health/', ok)]" }));
  assert.equal(django.apps[0].readyPath, "/health/");
  const express = await detectApps(repo({
    "package.json": json({ name: "x", scripts: { start: "node app.js" }, dependencies: { express: "4" } }),
    "app.js": "app.get('/', (q, r) => r.json({ 'status': 'ok', 'ping': 1 }));\napp.listen(3000);",
  }));
  assert.equal(express.apps[0].readyPath, "/");
});
