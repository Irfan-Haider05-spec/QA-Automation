/**
 * Test cases: the format refuses what can't be trusted (secrets, other sites, steps that prove
 * nothing), and the check tells a wrong app from everything that isn't one: a case that can't run
 * as written, a login that failed, data it may not change, a failure that doesn't repeat.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ApprovedCasesSchema, caseWrites, describeCase, TestCaseSpecSchema, type ApprovedCase, type TestCaseInput } from '@qa/shared';
import { PGlite } from '@electric-sql/pglite';
import { loadConfig } from '../src/core/config.js';
import { AuthProvider } from '../src/core/auth.js';
import { HttpClient } from '../src/core/http.js';
import { runPlugins, targetNeeded } from '../src/core/runner.js';
import { gate, triage } from '../src/core/triage.js';
import { testCasesPlugin } from '../src/plugins/test-cases.js';
import type { RunContext } from '../src/core/context.js';

const PASSWORD = 'QaPass#cases';
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'veriq-cases-'));
let server: http.Server, base = '';
const orders = new Map<string, { title: string; owner: string }>();
let flaky = 0, writes: string[] = [], logins = 0;

const shell = (body: string, script = '') => `<!DOCTYPE html><html><head><title>Shop</title></head><body>${body}<script>${script}</script></body></html>`;
const PAGES: Record<string, string> = {
  '/web/login': shell('<form id="f"><input type="text"><input type="password"><button type="submit">Log in</button></form>',
    'document.getElementById("f").onsubmit=function(e){e.preventDefault();fetch("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({user:document.querySelector("[type=text]").value,password:document.querySelector("[type=password]").value})}).then(function(r){if(r.ok)location.href="/web/home"})}'),
  '/web/home': shell('<h1>Welcome</h1><a href="https://example.com/">Partner site</a>'),
  '/web/orders': shell('<h1>Orders</h1><label>Title <input id="t"></label><button id="s">Save</button><button>Save draft</button><button>Delete</button><button>Delete</button><p id="m"></p>',
    'document.getElementById("s").onclick=function(){fetch("/api/orders",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({title:document.getElementById("t").value})}).then(function(r){document.getElementById("m").textContent=r.ok?"Saved "+document.getElementById("t").value:"Failed"}).catch(function(){document.getElementById("m").textContent="Failed"})}'),
  '/web/broken': shell('<h1>Report</h1>', 'console.error("chart failed");fetch("/api/boom")'),
};

let ctx: RunContext;
before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x'), p = url.pathname;
      const json = (status: number, body: object) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const body = raw ? JSON.parse(raw) : {};
      if (PAGES[p]) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGES[p]); }
      if (p === '/api/login') { logins++; return body.password === PASSWORD ? json(200, { token: `t-${body.user}` }) : json(401, {}); }
      if (!['GET', 'HEAD'].includes(req.method!)) writes.push(`${req.method} ${p}`);
      if (p === '/api/orders' && req.method === 'POST') { const id = String(orders.size + 1); orders.set(id, { title: body.title, owner: req.headers.authorization ?? '' }); return json(201, { id, title: body.title }); }
      const m = /^\/api\/orders\/(\d+)$/.exec(p);
      if (m && req.method === 'DELETE') { orders.delete(m[1]); return json(204, {}); }
      if (m) { const o = orders.get(m[1]); return !o ? json(404, {}) : o.owner !== req.headers.authorization ? json(403, {}) : json(200, { title: o.title }); }
      if (p === '/api/total') return json(200, { total: 15 });
      if (p === '/api/flaky') return ++flaky % 2 ? json(500, {}) : json(200, {});
      if (p === '/api/boom') return json(500, {});
      return json(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { config } = await loadConfig('test/fixture.config.ts', {});
  config.target.baseUrl = base;
  config.login = { path: '/api/login', tokenPath: 'token', bodyTemplate: { user: '{{identifier}}', password: '{{password}}' } } as any;
  config.accounts = { alice: { identifier: 'alice', password: PASSWORD, role: 'MERCHANT', device: '' }, bob: { identifier: 'bob', password: PASSWORD, role: 'MERCHANT', device: '' }, wrong: { identifier: 'w', password: 'nope-nope', role: 'ADMIN', device: '' } } as any;
  config.web.apps = [{ name: 'shop', baseUrl: `${base}/web`, loginPath: '/login', account: 'alice', seedRoutes: ['/'], excludePaths: [], maxPages: 5 }] as any;
  const h = new HttpClient(base, 6000, 10_000);
  ctx = { config, configDir: out, outDir: out, suite: 'staging', routes: [], targetRoutes: [], selectedPlugins: ['test-cases'], changedFiles: null, updateVisual: false, http: h, auth: new AuthProvider(config, h), log: { info() {}, warn() {}, debug() {} } };
});
after(() => { server?.close(); fs.rmSync(out, { recursive: true, force: true }); });

let n = 0;
const approve = (spec: TestCaseInput, g: 'advisory' | 'blocking' = 'blocking'): ApprovedCase => ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, number: n, revision: 1, gate: g, spec: TestCaseSpecSchema.parse(spec) });
async function run(cases: ApprovedCase[], o: { writes?: boolean; settings?: object; ctx?: Partial<RunContext> } = {}) {
  const config = { ...ctx.config, allowMutations: !!o.writes, disposable: !!o.writes, pluginSettings: o.settings ? { 'test-cases': o.settings } : {} };
  return (await runPlugins([testCasesPlugin], { ...ctx, config: config as any, testCases: cases, ...o.ctx }))[0];
}
const common = { title: 'T', expected: 'It works' };
const errorsOf = (spec: unknown) => { const r = TestCaseSpecSchema.safeParse(spec); return r.success ? [] : r.error.issues.map((i) => i.message); };

test('the format refuses secrets, other sites, unknown variables, unknown fields and cases that check nothing', () => {
  const api = (step: object, extra: object = {}) => ({ kind: 'api', ...common, steps: [step], ...extra });
  assert.deepEqual(errorsOf(api({ request: { path: '/x' } })), []);
  for (const [spec, why] of [
    [api({ request: { path: '/x?p={{env.QA_HOSTED_0_PASS}}' } }), /can't read environment variables/],
    [api({ request: { path: '/x' } }, { vars: { a: '{{ env.QA_DB_URL }}' } }), /can't read environment variables/],
    [api({ request: { path: '/x', json: { deep: [{ a: '{{nope}}' }] } } }), /\{\{nope\}\} isn't defined before this point/],
    [api({ request: { path: '//evil.example/x' } }), /starting with \//],
    [api({ request: { path: 'https://evil.example/x' } }), /starting with \//],
    [api({ request: { path: '/x', headers: { Host: 'evil.example' } } }), /Invalid key in record/],
    [api({ request: { path: '/x' }, expect: { json: [{ path: '$.a' }] } }), /operator/],
    [{ kind: 'browser', ...common, app: 'shop', steps: [{ do: 'open', path: '/' }] }, /steps alone prove nothing/],
    [{ kind: 'browser', ...common, app: 'shop', steps: [{ do: 'evaluate', script: 'alert(1)' }, { do: 'see', text: 'x' }] }, /./],
    [{ kind: 'browser', ...common, app: 'shop', steps: [{ do: 'open', path: '//evil.example' }, { do: 'see', text: 'x' }] }, /starting with \//],
    [{ kind: 'database', ...common, query: { sql: 'SELECT 1', collection: 'x' } }, /either collection/],
    [{ kind: 'manual', ...common, steps: ['Look'], run: 'x' }, /./],
    [{ kind: 'manual', title: 'T', steps: ['Look'] }, /./],
  ] as Array<[unknown, RegExp]>) assert.match(errorsOf(spec).join(' | ') || 'accepted', why, JSON.stringify(spec));
  // A value saved by a step can be used after it, not before
  const save = { request: { path: '/a' }, save: { id: '$.id' } }, use = { request: { path: '/a/{{id}}' } };
  assert.deepEqual(errorsOf({ kind: 'api', ...common, steps: [save, use], cleanup: [use] }), []);
  assert.match(errorsOf({ kind: 'api', ...common, steps: [use, save] }).join(), /isn't defined before/);
  assert.equal(ApprovedCasesSchema.safeParse([{ ...approve({ kind: 'manual', ...common, steps: ['Look'] }), gate: 'draft' }]).success, false);
});

test('a case reads as steps, and says whether it changes data', () => {
  const c = TestCaseSpecSchema.parse({ kind: 'api', ...common, account: 'alice', steps: [{ request: { path: '/total' }, expect: { status: 200, json: [{ path: '$.total', equals: 15 }] } }, { account: null, request: { path: '/total' }, expect: { status: [401, 403] } }] });
  assert.deepEqual(describeCase(c), ['GET /total as alice; expect 200, $.total is 15', 'GET /total without logging in; expect 401 or 403']);
  assert.equal(caseWrites(c), false);
  assert.equal(caseWrites(TestCaseSpecSchema.parse({ kind: 'api', ...common, steps: [{ request: { path: '/a' } }], cleanup: [{ request: { method: 'DELETE', path: '/a' } }] })), true, 'a cleanup writes too');
  const b = TestCaseSpecSchema.parse({ kind: 'browser', ...common, app: 'shop', steps: [{ do: 'fill', on: { label: 'Title' }, value: 'x' }, { do: 'click', on: { role: 'button', name: 'Save' } }, { do: 'see', text: 'Saved' }] });
  assert.deepEqual(describeCase(b), ['Log in to shop', 'Type "x" into the field "Title"', 'Click the button "Save"', 'Expect to see "Saved"']);
  assert.equal(caseWrites(b), true, 'a browser case changes data unless it says otherwise');
});

const orderCase: TestCaseInput = {
  kind: 'api', title: "A merchant can't read another's order", expected: 'Bob gets 403 for an order of Alice', severity: 'critical', account: 'alice', tags: ['readiness:refunds'],
  vars: { title: 'Order {{unique}}' },
  steps: [
    { request: { method: 'POST', path: '/api/orders', json: { title: '{{title}}' } }, expect: { status: 201, json: [{ path: '$.title', equals: '{{title}}' }] }, save: { id: '$.id' } },
    { account: 'bob', request: { path: '/api/orders/{{id}}' }, expect: { status: 403 } },
  ],
  cleanup: [{ request: { method: 'DELETE', path: '/api/orders/{{id}}' }, expect: { status: 204 } }],
};

test('API cases: steps with two accounts and cleanup pass; data is changed only on a disposable environment', async () => {
  const c = approve(orderCase);
  writes = [];
  const kept = await run([c]);
  assert.equal(kept.status, 'skipped', 'nothing tested is not a pass');
  assert.match(kept.reason!, /isn't marked disposable/);
  assert.deepEqual(writes, []);
  const r = await run([c], { writes: true });
  assert.deepEqual([r.status, r.findings.length], ['passed', 0], JSON.stringify(r.cases));
  assert.deepEqual(r.cases![0].testCase, { id: c.id, revision: 1 });
  assert.equal(r.readiness?.refunds, 1, 'a passing tagged case is evidence for its readiness item');
  assert.deepEqual(writes, ['POST /api/orders', 'DELETE /api/orders/1']);
  assert.equal(orders.size, 0, 'cleaned up');
});

test('a failed case is one finding with what was expected, the steps and the state a person gave it', async () => {
  const spec: TestCaseInput = { kind: 'api', title: 'The total is right', expected: 'The total is 20', why: 'Customers pay it', steps: [{ request: { path: '/api/total' }, expect: { json: [{ path: '$.total', equals: 20 }] } }] };
  const cases = [approve(spec, 'advisory'), approve({ ...spec, title: 'The total is right again' }, 'blocking')];
  const r = await run(cases);
  const [f, g] = triage([r], [])[0].findings;
  assert.equal(f.title, 'Test case failed: The total is right');
  assert.equal(f.target, `TC-${cases[0].number}`);
  assert.match(f.detail!, /Expected: The total is 20[\s\S]*Step 1 of 1, GET \/api\/total \(anonymous\), answered 200:\n- \$\.total: expected 20, got 15[\s\S]*Why it matters: Customers pay it/);
  assert.deepEqual(f.evidence!.steps, ['GET /api/total without logging in; expect a 2xx answer, $.total is 20']);
  assert.match(f.evidence!.curl!, /\/api\/total/);
  assert.notEqual(f.fingerprint, g.fingerprint);
  // Only the case a person made blocking fails the gate; the whole check made advisory wins over it
  assert.deepEqual(gate([r], 'high').blocking.map((x) => x.target), [`TC-${cases[1].number}`]);
  assert.equal(gate([r], 'high').advisory.length, 1);
  assert.equal(gate([r], 'high', () => 'advisory').blocking.length, 0);
  // Two cases that differ only in their number keep two issues
  const same = triage([await run([approve(spec), approve(spec)])], [])[0].findings;
  assert.equal(new Set(same.map((x) => x.fingerprint)).size, 2);
});

test('a read-only case that fails once and passes on a second try is flaky: reported, never blocking', async () => {
  flaky = 0;
  const r = await run([approve({ kind: 'api', ...common, steps: [{ request: { path: '/api/flaky' } }] })]);
  assert.equal(r.findings[0].flaky, true);
  assert.match(r.cases![0].reason!, /passed on a second try/);
  assert.equal(gate([r], 'high').blocking.length, 0);
});

test('a missing account, a login that fails and an API that is away are not failures of the app', async () => {
  const get = (account: string, title: string) => approve({ kind: 'api', title, expected: 'x', account, steps: [{ request: { path: '/api/total' } }] });
  const r = await run([get('nobody', 'a'), get('wrong', 'b'), get('alice', 'c')]);
  assert.deepEqual(r.cases!.map((c) => c.status), ['skipped', 'skipped', 'passed']);
  assert.match(r.cases![0].reason!, /no test account "nobody"/);
  assert.deepEqual(r.findings.map((f) => [f.category, f.target]), [['env', 'wrong API login']]);
  assert.equal(gate([r], 'high').blocking.length, 0);
  const away = await run([get('alice', 'd')], { ctx: { http: undefined, auth: undefined } });
  assert.match(away.cases![0].reason!, /no API URL/);
});

const page = (steps: object[], extra: object = {}): TestCaseInput => ({ kind: 'browser', title: `Page ${++n}`, expected: 'x', app: 'shop', writes: false, steps, ...extra }) as TestCaseInput;

test('browser cases: a journey passes; an exact name wins over a longer one', async () => {
  writes = [];
  const r = await run([approve(page([
    { do: 'open', path: '/orders' }, { do: 'fill', on: { label: 'Title' }, value: 'Tea {{unique}}' }, { do: 'click', on: { role: 'button', name: 'Save' } },
    { do: 'see', text: 'Saved Tea {{unique}}' }, { do: 'notSee', text: 'Failed' }, { do: 'atPath', path: '/orders' },
  ], { writes: true }))], { writes: true });
  assert.deepEqual([r.status, r.cases![0].reason], ['passed', undefined]);
  assert.deepEqual(writes, ['POST /api/orders']);
});

test('a browser case that fails shows the page, the account, what the browser reported and a screenshot', async () => {
  const c = approve(page([{ do: 'open', path: '/broken' }, { do: 'see', text: 'Report' }, { do: 'notSee', text: 'Report' }]));
  const r = await run([c]);
  const f = r.findings[0];
  assert.match(f.detail!, /Step 3 of 3, Expect not to see "Report": it is on the page/);
  assert.equal(f.evidence!.url, `${base}/web/broken`);
  assert.equal(f.evidence!.account, 'alice (role MERCHANT)');
  assert.deepEqual(f.evidence!.requests, ['GET /api/boom → 500']);
  assert.ok(f.evidence!.console!.includes('chart failed'));
  assert.ok(fs.existsSync(path.join(out, f.evidence!.image!)));
  assert.equal(f.flaky, undefined, 'it failed twice');
  assert.ok(!JSON.stringify(r).includes(PASSWORD));
});

test("a browser case that can't run as written is skipped with why: two matches, another site, no such dashboard, writes in a read-only case", async () => {
  writes = [];
  const r = await run([
    approve(page([{ do: 'open', path: '/orders' }, { do: 'click', on: { role: 'button', name: 'Delete' } }, { do: 'see', text: 'x' }])),
    approve(page([{ do: 'see', text: 'Nowhere' }], { app: 'admin' })),
    approve(page([{ do: 'open', path: '/orders' }, { do: 'click', on: { role: 'button', name: 'Save' } }, { do: 'see', text: 'Saved' }])),
  ]);
  assert.deepEqual(r.cases!.map((c) => c.status), ['skipped', 'skipped', 'skipped'], JSON.stringify(r.cases));
  assert.match(r.cases![0].reason!, /can't run as written: step 2, Click the button "Delete": 2 elements/);
  assert.match(r.cases![1].reason!, /no dashboard "admin"/);
  assert.match(r.cases![2].reason!, /marked read-only, but the page sent POST \/api\/orders/);
  assert.deepEqual(writes, [], 'the write never reached the server');
  assert.equal(r.findings.length, 0);
});

test("a dashboard login that fails is one setup problem, tried once, and its cases aren't tested", async () => {
  const { LOGIN_WAIT } = await import('../src/web/crawler.js');
  const saved = { ...LOGIN_WAIT };
  Object.assign(LOGIN_WAIT, { firstMs: 1000 });
  try {
    logins = 0;
    const see = [{ do: 'see', text: 'Welcome' }];
    const r = await run([approve(page(see, { account: 'wrong' })), approve(page(see, { account: 'wrong' })), approve(page(see))]);
    assert.deepEqual(r.cases!.map((c) => c.status), ['skipped', 'skipped', 'passed']);
    assert.deepEqual(r.findings.map((f) => [f.category, f.target]), [['env', 'shop login as wrong']]);
    assert.equal(logins, 2, 'one try with the wrong account, one with the right one');
  } finally { Object.assign(LOGIN_WAIT, saved); }
});

test('database cases need a database set in the config; then a rule passes or fails on the rows', async () => {
  const dir = path.join(out, 'pg');
  const pg = new PGlite(dir);
  await pg.exec("create table points (user_id int, balance int); insert into points values (1, 10), (2, -5);");
  await pg.close();
  const rule = (title: string, sql: string) => approve({ kind: 'database', title, expected: 'No row', query: { sql } });
  const cases = [rule('No negative balance', 'SELECT user_id FROM points WHERE balance < 0'), rule('No orphan', 'SELECT user_id FROM points WHERE user_id IS NULL')];
  const without = await run(cases);
  assert.equal(without.status, 'skipped');
  assert.match(without.reason!, /database cases run from CI/);
  process.env.QA_CASES_DB = `pglite://${dir}`;
  const settings = { database: { type: 'postgres', urlEnv: 'QA_CASES_DB' } };
  const r = await run(cases, { settings });
  assert.deepEqual(r.cases!.map((c) => c.status), ['failed', 'passed'], JSON.stringify(r.cases));
  const bad = await run([approve({ kind: 'database', title: 'm', expected: 'x', query: { collection: 'points' } }), rule('w', 'DELETE FROM points')], { settings });
  assert.deepEqual(bad.cases!.map((c) => c.status), ['skipped', 'skipped'], 'a query that does not fit, or writes, never runs');
  process.env.QA_CASES_DB = 'postgres://u:secret-pw@127.0.0.1:1/x';
  const away = await run([cases[0]], { settings });
  assert.equal(away.findings[0].category, 'env');
  assert.ok(!JSON.stringify(away).includes('secret-pw'));
  delete process.env.QA_CASES_DB;
});

test('no approved cases: skipped; the API is health-checked only when a case calls it', () => {
  assert.match(testCasesPlugin.skipReason!({ ...ctx, testCases: [] })!, /no approved test cases/);
  assert.equal(targetNeeded([testCasesPlugin], { ...ctx, testCases: [approve(page([{ do: 'see', text: 'x' }]))] }), false);
  assert.equal(targetNeeded([testCasesPlugin], { ...ctx, testCases: [approve(orderCase)] }), true);
});
