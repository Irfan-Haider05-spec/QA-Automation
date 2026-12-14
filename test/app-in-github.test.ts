/**
 * Apps that aren't hosted yet: the generated workflow starts the app inside GitHub (fresh
 * databases, the secrets the team names) and tests it there, on every pull request, push and
 * night. The action's app steps (action/app.sh) are run here as they run in GitHub: install,
 * seed, start, wait, stop, and each way it can fail, with the reason VeriQ then shows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { appProblem, configTs, isLoopbackUrl, workflowYaml, type AppInGitHub } from '../packages/shared/src/ci.js';

const root = path.resolve(import.meta.dirname, '..');
const ENV = '11111111-1111-4111-8111-111111111111';
const base = { platformUrl: 'https://qa.example.com', environmentId: ENV, stagingBranch: 'main', platformAccounts: true };
const APP: AppInGitHub = { start: 'npm start', port: 3000, seed: 'npm run seed', databases: ['postgres', 'redis'], secrets: ['JWT_SECRET', 'STRIPE_TEST_KEY'] };
const action = parse(fs.readFileSync(path.join(root, 'action.yml'), 'utf8'));
const declared = new Set(Object.keys(action.inputs));

function lint(yaml: string) {
  const bin = process.env.ACTIONLINT ?? '/tmp/actionlint';
  if (!fs.existsSync(bin)) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-lint-'));
  const f = path.join(dir, 'qa.yml');
  fs.writeFileSync(f, yaml);
  const r = spawnSync(bin, [f], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

test('the workflow for an API that is not hosted: one job, fresh databases, its secrets, the app started and tested on 127.0.0.1', () => {
  const y = workflowYaml({ ...base, app: APP });
  const doc = parse(y);
  assert.deepEqual(Object.keys(doc.jobs), ['app'], 'one job tests pull requests, pushes and nights (no second PR comment or gate status)');
  assert.deepEqual(Object.keys(doc.on).sort(), ['pull_request', 'push', 'schedule', 'workflow_dispatch']);
  assert.deepEqual(doc.on.push.branches, ['main']);
  assert.equal(doc.permissions.checks, undefined, 'no deploy checks to read');
  const job = doc.jobs.app;
  assert.deepEqual(Object.keys(job.services), ['postgres', 'redis']);
  assert.equal(job.services.postgres.image, 'postgres:16');
  assert.deepEqual(job.env, {
    PORT: '3000', DATABASE_URL: 'postgres://app:app@127.0.0.1:5432/app', REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: '${{ secrets.JWT_SECRET }}', STRIPE_TEST_KEY: '${{ secrets.STRIPE_TEST_KEY }}',
  });
  const w = job.steps.find((s: any) => s.uses === './.veriq-action').with;
  assert.equal(w.suite, "${{ github.event_name == 'pull_request' && 'pr' || github.event_name == 'schedule' && 'nightly' || 'staging' }}");
  assert.equal(w['app-start'], 'npm start');
  assert.equal(w['app-seed'], 'npm run seed');
  assert.equal(w['app-url'], 'http://127.0.0.1:3000/');
  assert.equal(w['base-url'], 'http://127.0.0.1:3000');
  assert.equal(w['platform-environment'], '${{ env.QA_PLATFORM_ENV }}');
  assert.ok(Object.keys(w).every((k) => declared.has(k)), `only inputs the action declares: ${Object.keys(w).filter((k) => !declared.has(k))}`);
  assert.ok(!y.includes('QA_STAGING_URL') && !y.includes('wait-for'), 'no staging URL, no deploy wait');
  assert.match(y, /add these secrets in Settings → Secrets and variables → Actions/);
  const l = lint(y);
  if (l) assert.equal(l.status, 0, l.stdout);
});

test('a frontend that is not hosted: the dashboards are built, served and opened in a browser, MySQL and MongoDB fresh too', () => {
  const y = workflowYaml({ ...base, frontend: true, environmentId: null, environmentIds: [ENV], app: { start: 'npx vite preview --host 127.0.0.1 --port 4173', port: 4173, build: 'npm run build', dir: 'web', readyPath: '/login', databases: ['mysql', 'mongodb'] } });
  const doc = parse(y);
  const w = doc.jobs.app.steps.find((s: any) => s.uses === './.veriq-action').with;
  assert.equal(w['install-browser'], 'true');
  assert.equal(w['base-url'], undefined, 'the dashboards come from the environment');
  assert.equal(w['app-dir'], 'web');
  assert.equal(w['app-url'], 'http://127.0.0.1:4173/login');
  assert.equal(doc.env.QA_PLATFORM_ENV, ENV);
  assert.equal(doc.jobs.app.env.MONGODB_URI, 'mongodb://127.0.0.1:27017/app');
  assert.equal(doc.jobs.app.env.DATABASE_URL, 'mongodb://127.0.0.1:27017/app', 'the last database ticked sets DATABASE_URL');
  const l = lint(y);
  if (l) assert.equal(l.status, 0, l.stdout);
  // Pull requests open the running dashboards too
  const cfg = configTs({ projectName: 'Shop', stack: 'web-frontend', accounts: [{ name: 'admin', role: 'ADMIN' }], webApps: [{ name: 'admin', baseUrl: 'http://127.0.0.1:4173', loginPath: '/login' }], appInGitHub: true });
  assert.match(cfg, /pr: \["secrets", "web-crawl", "web-a11y"\]/);
  assert.match(configTs({ projectName: 'Shop', stack: 'web-frontend', accounts: [], webApps: [] }), /pr: \["secrets"\],/, 'a hosted frontend keeps the code-only PR check');
});

test('what is typed in VeriQ can never break out of the workflow', () => {
  const tries: Array<[Partial<AppInGitHub>, RegExp]> = [
    [{ start: 'npm start ${{ secrets.QA_PLATFORM_API_KEY }}' }, /Start command/],
    [{ start: 'npm start\n      - run: curl evil' }, /Start command/],
    [{ seed: 'echo ${{ github.token }}' }, /Seed command/],
    [{ build: 'x'.repeat(301) }, /Build command/],
    [{ port: 0 }, /Port/],
    [{ port: 70000 }, /Port/],
    [{ dir: '../other' }, /App folder/],
    [{ readyPath: 'health' }, /Ready path/],
    [{ secrets: ['GITHUB_TOKEN'] }, /Secret names/],
    [{ secrets: ['QA_PLATFORM_API_KEY'] }, /Secret names/],
    [{ secrets: ['jwt-secret'] }, /Secret names/],
    [{ databases: ['cassandra' as any] }, /Unknown database/],
    [{ databases: ['mysql', 'mariadb'] }, /MySQL and MariaDB both use port 3306/],
    [{ migrate: 'npx prisma migrate deploy ${{ secrets.X }}' }, /Migration command/],
    [{ language: 'ruby' as any }, /Language/],
    [{ env: { PORT: '9000' } }, /Environment variable names/],
    [{ env: { GITHUB_TOKEN: 'x' } }, /Environment variable names/],
    [{ env: { 'DB-HOST': 'x' } }, /Environment variable names/],
    [{ env: { DB_HOST: '${{ secrets.QA_PLATFORM_API_KEY }}' } }, /Environment variable DB_HOST/],
    [{ env: { DB_HOST: '127.0.0.1\n      EVIL: x' } }, /Environment variable DB_HOST/],
    [{ env: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`V${i}`, 'x'])) }, /Up to 30 environment variables/],
  ];
  for (const [change, why] of tries) {
    const a = { ...APP, ...change };
    assert.match(appProblem(a) ?? '', why, JSON.stringify(change));
    assert.throws(() => workflowYaml({ ...base, app: a }), why);
  }
  // Quotes, $ and && are fine: the command is one YAML string and reaches the job as an env var
  const y = workflowYaml({ ...base, app: { ...APP, start: `node -e "console.log('a: b # c')" && echo $HOME` } });
  assert.equal(parse(y).jobs.app.steps.find((s: any) => s.uses === './.veriq-action').with['app-start'], `node -e "console.log('a: b # c')" && echo $HOME`);
  for (const step of action.runs.steps.filter((s: any) => /app\.sh/.test(s.run ?? ''))) {
    assert.ok(!/\$\{\{\s*inputs\.app-(start|install|build|migrate|seed)/.test(step.run), `${step.name}: commands come in as env vars, never into the script`);
  }
});

test('Laravel, Django and the other databases: language set-up, a migration before the seed, plain variables, every service healthy', () => {
  const laravel = workflowYaml({ ...base, app: {
    language: 'php', start: 'php artisan serve --host=127.0.0.1 --port=8000', port: 8000, install: 'composer install --no-interaction',
    build: 'php artisan key:generate --force', migrate: 'php artisan migrate --force', seed: 'php artisan db:seed --force', readyPath: '/up',
    databases: ['mariadb', 'redis'], env: { DB_CONNECTION: 'mysql', DB_HOST: '127.0.0.1', DB_DATABASE: 'app', DB_USERNAME: 'app', DB_PASSWORD: 'app' },
  } });
  const doc = parse(laravel);
  const steps = doc.jobs.app.steps;
  const php = steps.findIndex((s: any) => s.uses === 'shivammathur/setup-php@v2');
  assert.ok(php > 0 && php < steps.findIndex((s: any) => s.uses === './.veriq-action'), 'PHP is set up before VeriQ runs the commands');
  assert.equal(steps[php].with['php-version'], '8.3');
  assert.equal(steps[php].with.extensions, 'mbstring, intl, bcmath, zip, pdo_mysql, redis');
  const w = steps.find((s: any) => s.uses === './.veriq-action').with;
  assert.equal(w['app-migrate'], 'php artisan migrate --force');
  assert.equal(w['app-url'], 'http://127.0.0.1:8000/up');
  assert.equal(doc.jobs.app.services.mariadb.image, 'mariadb:11');
  assert.equal(doc.jobs.app.env.DB_HOST, '127.0.0.1', 'Laravel reads DB_HOST, not DATABASE_URL');
  assert.equal(doc.jobs.app.env.DATABASE_URL, 'mysql://app:app@127.0.0.1:3306/app');
  let l = lint(laravel);
  if (l) assert.equal(l.status, 0, l.stdout);

  const django = parse(workflowYaml({ ...base, app: {
    language: 'python', start: 'gunicorn shop.wsgi --bind 127.0.0.1:8000', port: 8000, install: 'pip install -r requirements.txt',
    migrate: 'python manage.py migrate --noinput', databases: ['postgres'], env: { DATABASE_URL: 'postgres://app:app@127.0.0.1:5432/app?sslmode=disable' },
  } }));
  assert.equal(django.jobs.app.steps.find((s: any) => s.uses === 'actions/setup-python@v5').with['python-version'], '3.12');
  assert.equal(django.jobs.app.env.DATABASE_URL, 'postgres://app:app@127.0.0.1:5432/app?sslmode=disable', "the team's own value wins");
  assert.equal(django.jobs.app.steps.some((s: any) => /setup-php/.test(s.uses ?? '')), false);
  assert.equal(parse(workflowYaml({ ...base, app: APP })).jobs.app.steps.some((s: any) => /setup-(php|python)/.test(s.uses ?? '')), false, 'Node.js is already on the runner');

  // SQL Server and Oracle run as services; SQLite is a file, so no service
  const big = workflowYaml({ ...base, app: { language: 'php', start: 'php -S 127.0.0.1:8000 -t public', port: 8000, databases: ['sqlserver', 'oracle', 'sqlite'] } });
  const bd = parse(big);
  assert.deepEqual(Object.keys(bd.jobs.app.services), ['sqlserver', 'oracle']);
  assert.match(bd.jobs.app.services.sqlserver.options, /--health-cmd/);
  assert.match(bd.jobs.app.services.oracle.options, /--health-cmd/);
  assert.equal(bd.jobs.app.env.ORACLE_CONNECT_STRING, '127.0.0.1:1521/FREEPDB1');
  assert.equal(bd.jobs.app.env.DATABASE_URL, 'file:./veriq-test.db', 'the last database ticked sets DATABASE_URL');
  assert.match(bd.jobs.app.steps.find((s: any) => s.uses === 'shivammathur/setup-php@v2').with.extensions, /pdo_sqlsrv, sqlsrv, oci8, pdo_oci, pdo_sqlite/);
  l = lint(big);
  if (l) assert.equal(l.status, 0, l.stdout);
});

test('127.0.0.1, localhost and ::1 are this machine; look-alike hosts are not', () => {
  for (const u of ['http://127.0.0.1:3000', 'http://localhost:4173/login', 'http://app.localhost', 'http://[::1]:8080', 'http://127.1.2.3']) assert.equal(isLoopbackUrl(u), true, u);
  for (const u of ['https://127.0.0.1.example.com', 'https://localhost.example.com', 'https://staging.shop.test', 'not a url', null]) assert.equal(isLoopbackUrl(u), false, String(u));
});

test('the action starts the app only when asked, before the test, and always stops it; Cloudflare is left alone', () => {
  const names = action.runs.steps.map((s: any) => s.name);
  const at = (n: string) => names.indexOf(n);
  for (const n of ['Prepare your app', 'Start your app', 'Wait for your app']) {
    assert.ok(at(n) >= 0 && at(n) < at('Run QA agent'), n);
    assert.equal(action.runs.steps[at(n)].if, "inputs.app-start != ''");
  }
  assert.ok(at('Prepare your app') < at('Start your app') && at('Start your app') < at('Wait for your app'));
  const stop = action.runs.steps[at("Your app's log, then stop it")];
  assert.ok(at("Your app's log, then stop it") > at('Run QA agent') && stop.if.startsWith('always()'));
  const report = action.runs.steps[at("Tell VeriQ the app didn't start")];
  assert.ok(report.if.startsWith('failure()') && at("Tell VeriQ the app didn't start") < at('Run QA agent'));
  for (const n of ['Let this runner through Cloudflare', 'Remove this runner from Cloudflare']) assert.match(action.runs.steps[at(n)].if, /inputs\.app-start == ''/);
});

// ── action/app.sh, run as the action runs it ──────────────────────────────────

const freePort = () => new Promise<number>((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });

function soloApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-solo-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'solo', version: '1.0.0', private: true, scripts: { seed: 'node seed.js', start: 'node server.js' } }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'solo', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'solo', version: '1.0.0' } } }));
  fs.writeFileSync(path.join(dir, '.env.example'), 'GREETING=from-example\nDATABASE_URL=postgres://example\n');
  fs.writeFileSync(path.join(dir, 'seed.js'), `require('fs').writeFileSync('seeded.json', JSON.stringify({ db: process.env.DATABASE_URL, secret: process.env.JWT_SECRET }));`);
  fs.writeFileSync(path.join(dir, 'server.js'), `
const fs = require('fs');
const env = Object.fromEntries(fs.readFileSync('.env', 'utf8').trim().split('\\n').map((l) => l.split('=')));
console.log('listening on', process.env.PORT);
require('http').createServer((req, res) => res.end(JSON.stringify({ port: process.env.PORT, db: process.env.DATABASE_URL, greeting: env.GREETING, seeded: JSON.parse(fs.readFileSync('seeded.json', 'utf8')) }))).listen(Number(process.env.PORT), '127.0.0.1');`);
  return dir;
}

function step(cmd: string, cwd: string, env: Record<string, string>, temp: string) {
  const t = Date.now();
  const r = spawnSync('bash', [path.join(root, 'action/app.sh'), cmd], { cwd, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? temp, RUNNER_TEMP: temp, PROBLEM: path.join(temp, 'veriq-app-problem.txt'), ...env } });
  return { code: r.status, out: r.stdout + r.stderr, ms: Date.now() - t, problem: fs.existsSync(path.join(temp, 'veriq-app-problem.txt')) ? fs.readFileSync(path.join(temp, 'veriq-app-problem.txt'), 'utf8').trim() : '' };
}

test('app.sh: install from the lockfile, .env from .env.example, seed with the job env, start, answer, stop', async () => {
  const dir = soloApp(), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-run-'));
  const port = await freePort();
  const jobEnv = { PORT: String(port), DATABASE_URL: 'postgres://app:app@127.0.0.1:5432/app', JWT_SECRET: 'test-secret' };
  try {
    const prep = step('prepare', dir, { ...jobEnv, APP_MIGRATE: 'test -f .env && echo "schema for $DATABASE_URL" > schema.txt', APP_SEED: 'npm run seed' }, temp);
    assert.equal(prep.code, 0, prep.out);
    assert.match(prep.out, /Copied \.env\.example to \.env/);
    assert.match(prep.out, /::group::install: npm ci[\s\S]*::group::migration: [\s\S]*::group::seed: npm run seed/, 'install, then the schema, then the seed');
    assert.equal(fs.readFileSync(path.join(dir, 'schema.txt'), 'utf8'), 'schema for postgres://app:app@127.0.0.1:5432/app\n', 'the migration sees .env and the job\'s database');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'seeded.json'), 'utf8')), { db: 'postgres://app:app@127.0.0.1:5432/app', secret: 'test-secret' }, 'the seed sees the job\'s database and secret');
    assert.equal(step('start', dir, { ...jobEnv, APP_START: 'npm start' }, temp).code, 0);
    const wait = step('wait', dir, { APP_URL: `http://127.0.0.1:${port}/`, APP_TIMEOUT: '30' }, temp);
    assert.equal(wait.code, 0, wait.out);
    assert.match(wait.out, new RegExp(`Your app answers at http://127.0.0.1:${port}/ \\(HTTP 200\\)`));
    const body = await (await fetch(`http://127.0.0.1:${port}/`)).json();
    assert.deepEqual(body, { port: String(port), db: 'postgres://app:app@127.0.0.1:5432/app', greeting: 'from-example', seeded: { db: 'postgres://app:app@127.0.0.1:5432/app', secret: 'test-secret' } }, 'the job env wins over .env.example; .env fills the rest');
    const stop = step('stop', dir, {}, temp);
    assert.match(stop.out, /::group::Your app's output \(last 200 lines\)\n[\s\S]*listening on/);
    assert.match(stop.out, /Your app was stopped/);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'nothing listens after stop: the whole process group ended');
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8').startsWith('GREETING=from-example'), true);
  } finally {
    step('stop', dir, {}, temp);
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('app.sh: an existing .env is kept; each failure stops fast with the reason VeriQ shows', async () => {
  const dir = soloApp(), port = await freePort();
  fs.writeFileSync(path.join(dir, '.env'), 'GREETING=mine\n');
  const temps: string[] = [];
  const fresh = () => { const t = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-run-')); temps.push(t); return t; };
  try {
    let temp = fresh();
    const seedFails = step('prepare', dir, { APP_SEED: 'echo seeding; exit 7' }, temp);
    assert.equal(seedFails.code, 1);
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'GREETING=mine\n', 'the team\'s .env is never replaced');
    assert.equal(seedFails.problem, 'Your app couldn\'t be prepared in GitHub: the seed command (echo seeding; exit 7) failed with exit code 7. Its output is in the job\'s "Prepare your app" step.');
    assert.match(seedFails.out, /::error title=VeriQ: your app::Your app couldn't be prepared/);
    temp = fresh();
    const migrationFails = step('prepare', dir, { APP_MIGRATE: 'exit 3', APP_SEED: 'touch should-not-run' }, temp);
    assert.equal(migrationFails.code, 1);
    assert.equal(migrationFails.problem, 'Your app couldn\'t be prepared in GitHub: the migration command (exit 3) failed with exit code 3. Its output is in the job\'s "Prepare your app" step.');
    assert.equal(fs.existsSync(path.join(dir, 'should-not-run')), false, 'no seed into a database without its schema');

    temp = fresh();
    step('start', dir, { APP_START: 'echo "Error: Cannot find module express" >&2; exit 4' }, temp);
    const crashed = step('wait', dir, { APP_URL: `http://127.0.0.1:${port}/`, APP_TIMEOUT: '60' }, temp);
    assert.equal(crashed.code, 1);
    assert.ok(crashed.ms < 15_000, `a crashed app fails at once, not after the timeout (${crashed.ms}ms)`);
    assert.equal(crashed.problem, 'Your app stopped right after starting in GitHub (exit code 4). Last line of its output: Error: Cannot find module express');
    step('stop', dir, {}, temp);

    temp = fresh();
    step('start', dir, { APP_START: 'sleep 30' }, temp);
    const silent = step('wait', dir, { APP_URL: `http://127.0.0.1:${port}/`, APP_TIMEOUT: '3' }, temp);
    assert.equal(silent.code, 1);
    assert.ok(silent.ms >= 3_000 && silent.ms < 15_000, `waits the timeout only (${silent.ms}ms)`);
    assert.equal(silent.problem, `Your app didn't answer at http://127.0.0.1:${port}/ within 3s in GitHub. Check that it listens on that port (the PORT variable) and on 127.0.0.1 or 0.0.0.0.`);
    const stopped = step('stop', dir, {}, temp);
    assert.match(stopped.out, /Your app was stopped/);
    assert.equal(spawnSync('pgrep', ['-f', 'sleep 30']).status, 1, 'the sleeping app was stopped too');

    temp = fresh();
    // A start command that hands the app to the background and exits 0 (docker compose up -d) is waited for
    const bg = step('start', dir, { APP_START: `(sleep 2; PORT=${port} node server.js > /dev/null 2>&1 &) ; exit 0`, PORT: String(port) }, temp);
    assert.equal(bg.code, 0);
    fs.writeFileSync(path.join(dir, 'seeded.json'), '{}');
    const later = step('wait', dir, { APP_URL: `http://127.0.0.1:${port}/`, APP_TIMEOUT: '30' }, temp);
    assert.equal(later.code, 0, later.out);
    spawnSync('pkill', ['-f', 'node server.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
  }
});
