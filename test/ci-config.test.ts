/**
 * The generated qa.config.ts loads in VeriQ for every stack and every account name the platform
 * accepts (letters, digits, - and _, starting with a letter): a name such as "staging-admin"
 * once produced `staging-admin: {…}`, which is not valid TypeScript.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { configTs, workflowYaml } from '../packages/shared/src/ci.js';
import { loadConfig } from '../src/core/config.js';

const NAMES = ['staging-admin', 'user_2', 'Owner-1', 'merchantA'];
const env = (n: string) => n.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();

/** Load a config the way `qa run` does, in a fresh process (configs are imported modules) */
function load(source: string, overrides: object = {}, extraEnv: Record<string, string> = {}): { accounts: string[]; apps: Array<[string, string]>; none: boolean; web: any[]; webFromPlatform: boolean } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cfg-'));
  fs.writeFileSync(path.join(dir, 'qa.config.ts'), source);
  // A backend repository: the auto-reading stacks look for an Express routes index
  fs.mkdirSync(path.join(dir, 'src/routes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/routes/index.ts'), 'import { Router } from "express";\nconst router = Router();\nrouter.post("/auth/login", (_req, res) => res.json({}));\nexport default router;\n');
  const script = `import { loadConfig } from ${JSON.stringify(path.resolve('src/core/config.ts'))};
const { config, webFromPlatform } = await loadConfig(${JSON.stringify(path.join(dir, 'qa.config.ts'))}, ${JSON.stringify(overrides)});
console.log(JSON.stringify({ accounts: Object.keys(config.accounts), apps: config.web.apps.map((a) => [a.name, a.account]), none: config.backend.none, web: config.web.apps, webFromPlatform }));`;
  const vars = Object.fromEntries(NAMES.flatMap((n) => [[`QA_${env(n)}_ID`, `${n}@x.test`], [`QA_${env(n)}_PASS`, 'pw-123456']]));
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, ...vars, ...extraEnv } });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!);
}

for (const stack of ['node-express', 'nestjs', 'other', 'web-frontend']) {
  test(`${stack}: the generated config loads with account names that contain - and _`, () => {
    const accounts = NAMES.map((name) => ({ name, role: 'ADMIN', environmentId: 'e1' }));
    const webApps = stack === 'web-frontend' ? [{ name: 'admin', baseUrl: 'https://admin.example.test', loginPath: '/auth', account: 'staging-admin', environmentId: 'e1' }] : undefined;
    const source = configTs({ projectName: 'Shop', stack, accounts, webApps });
    assert.ok(source.includes('"staging-admin": { identifier: process.env.QA_STAGING_ADMIN_ID'), 'a name with - is a quoted key');
    assert.ok(source.includes('    merchantA: { identifier:'), 'a plain name stays unquoted');
    const cfg = load(source);
    assert.deepEqual(cfg.accounts, NAMES);
    if (stack === 'web-frontend') {
      assert.equal(cfg.none, true);
      assert.deepEqual(cfg.apps, [['admin', 'staging-admin']]);
    }
  });
}

test('a run tied to an environment uses its dashboards from the platform, not the stale ones in the file', () => {
  const webApps = [
    { name: 'admin', baseUrl: 'https://old-admin.example.test', loginPath: '/login', account: 'staging-admin', environmentId: 'e1' },
    { name: 'business', baseUrl: 'https://old-business.example.test', loginPath: '/login', account: 'merchantA', environmentId: 'e1' },
    { name: 'admin', baseUrl: 'https://old-admin-dev.example.test', loginPath: '/login', account: 'user_2', environmentId: 'e2' },
  ];
  const source = configTs({ projectName: 'Shop', stack: 'web-frontend', accounts: NAMES.map((name) => ({ name, role: 'ADMIN', environmentId: 'e1' })), webApps })
    // What only the file can say about a dashboard survives: here, its login form selectors
    .replace('{ name: "admin",', '{ name: "admin", selectors: { submit: "#go" },');
  // Without the platform the file's list for the environment of the job is used
  const local = load(source, {}, { QA_PLATFORM_ENV: 'e1' });
  assert.equal(local.webFromPlatform, false);
  assert.deepEqual(local.web.map((a) => [a.name, a.baseUrl]), [['admin', 'https://old-admin.example.test'], ['business', 'https://old-business.example.test']]);
  // From the platform: current URL, login page and account replace the file's; a dashboard
  // the file doesn't list is added, one the environment no longer has is dropped
  const cfg = load(source, { platformWebApps: [
    { name: 'admin', baseUrl: 'https://test-admin.example.test/', loginPath: '/auth/login', account: 'Owner-1' },
    { name: 'shop', baseUrl: 'https://test-shop.example.test', loginPath: '/login', account: null },
  ] }, { QA_PLATFORM_ENV: 'e1' });
  assert.equal(cfg.webFromPlatform, true);
  assert.deepEqual(cfg.web.map((a) => [a.name, a.baseUrl, a.loginPath, a.account]), [
    ['admin', 'https://test-admin.example.test', '/auth/login', 'Owner-1'],
    ['shop', 'https://test-shop.example.test', '/login', ''],
  ]);
  assert.deepEqual(cfg.web[0].selectors, { submit: '#go' });
  assert.ok(cfg.web.every((a) => Array.isArray(a.seedRoutes) && a.maxPages > 0 && a.excludePaths.length > 0), 'defaults are filled in');
  // An empty list from the platform (no dashboards yet) keeps the file's
  assert.equal(load(source, { platformWebApps: [] }, { QA_PLATFORM_ENV: 'e1' }).webFromPlatform, false);
});

test('no generated workflow runs on a schedule; a run started by hand does every check', () => {
  const base = { platformUrl: 'https://api.veriq.test', stagingBranch: 'staging', platformAccounts: true, environmentId: 'env-1' };
  const app = { language: 'node' as const, start: 'npm start', port: 3000 };
  for (const o of [base, { ...base, frontend: true, environmentIds: ['env-1'] }, { ...base, app }]) {
    const yaml = workflowYaml(o);
    assert.doesNotMatch(yaml, /schedule|cron|nightly/i);
    assert.match(yaml, /workflow_dispatch' && 'full'/);
  }
  for (const stack of ['node-express', 'web-frontend']) {
    const config = configTs({ projectName: 'x', stack, accounts: [] });
    assert.match(config, /full: \["cold-start"/);
    assert.doesNotMatch(config, /nightly/i);
  }
});

test('configs and workflows made before keep working: nightly and full are the same list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veriq-suites-'));
  try {
    for (const name of ['nightly', 'full']) {
      const file = path.join(dir, `${name}.config.ts`);
      fs.writeFileSync(file, `export default { project: 'x', suites: { ${name}: ['secrets'] } };`);
      const { config } = await loadConfig(file, {});
      assert.deepEqual([config.suites.full, config.suites.nightly, config.suites.staging], [['secrets'], ['secrets'], []]);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
