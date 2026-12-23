/**
 * What the Test Designer works with, on the self-test app: field names from the code's validation
 * schemas, names and types from real answers, labels from real pages. Then the whole way: a case
 * made from a model's choices runs, passes where the app is right and fails on a planted bug.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { answerFields, SHAPE_LIMITS, TestCaseSpecSchema, type AppMap } from '@qa/shared';
import { loadConfig } from '../src/core/config.js';
import { AuthProvider } from '../src/core/auth.js';
import { HttpClient } from '../src/core/http.js';
import { runPlugins } from '../src/core/runner.js';
import { buildProfile } from '../src/core/profile.js';
import { routeRules } from '../src/discovery/code-rules.js';
import { discoverRoutes } from '../src/discovery/express-routes.js';
import { requestFields } from '../src/discovery/fields.js';
import { buildOpenApi } from '../src/discovery/openapi.js';
import { apiSmokePlugin } from '../src/plugins/api-smoke.js';
import { testCasesPlugin } from '../src/plugins/test-cases.js';
import { webCrawlPlugin } from '../src/plugins/web-crawl.js';
import { askAbout } from '../apps/api/src/lib/test-designer.js';
import type { RunContext } from '../src/core/context.js';

const PORT = 4017, base = `http://127.0.0.1:${PORT}`;
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'veriq-designer-'));
let server: ChildProcess, ctx: RunContext;

before(async () => {
  server = spawn(process.execPath, ['--import', 'tsx', 'test/fixture-api/src/server.ts'], { env: { ...process.env, PORT: String(PORT), CLIENT_URL: 'http://localhost:5173' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
  const { config } = await loadConfig('test/fixture.config.ts', {});
  config.target.baseUrl = base;
  config.web.apps[0].baseUrl = `${base}/web`;
  const { routes } = discoverRoutes({ backendDir: config.backend.dir, routesIndex: config.backend.routesIndex, apiPrefix: config.backend.apiPrefix, appFile: config.backend.appFile });
  const h = new HttpClient(base, 6000, 10_000);
  ctx = { config, configDir: path.resolve('test'), outDir: out, suite: 'staging', routes, targetRoutes: routes, selectedPlugins: [], changedFiles: null, updateVisual: false, http: h, auth: new AuthProvider(config, h), log: { info() {}, warn() {}, debug() {} } };
});
after(() => { server?.kill(); fs.rmSync(out, { recursive: true, force: true }); });

test('an answer leaves only names and types behind, never a value or a key that is data', () => {
  assert.deepEqual(answerFields({ data: [{ id: 'x1', n: 1, gone: null }, { n: 1.5, gone: 'late' }], ok: true }), [
    { path: 'data', type: 'array' }, { path: 'data[]', type: 'object' }, { path: 'data[].id', type: 'string' }, { path: 'data[].n', type: 'number' }, { path: 'data[].gone', type: 'string' }, { path: 'ok', type: 'boolean' }]);
  for (const key of ['sara@acme.test', '64b7f0a1c2d3e4f5a6b7c8d9', '2026-12-01', '+923001234567']) assert.deepEqual(answerFields({ byKey: { [key]: { total: 1 } } }), [{ path: 'byKey', type: 'object' }], key);
  assert.deepEqual([answerFields('text'), answerFields(null), answerFields([])], [[], [], []]);
  assert.equal(answerFields(Object.fromEntries(Array.from({ length: 75 }, (_, i) => [`f${i}`, 1]))).length, SHAPE_LIMITS.answerFields);
});

test('request fields from OpenAPI: references, combined types, nested objects and lists', () => {
  const doc = {
    components: { schemas: { City: { type: 'string', maxLength: 40 }, Item: { type: 'object', required: ['sku'], properties: { sku: { type: 'string' } } } }, parameters: { Page: { in: 'query', name: 'page', schema: { type: 'integer', minimum: 1 } } } },
    paths: { '/o/{id}': { post: { parameters: [{ $ref: '#/components/parameters/Page' }, { in: 'header', name: 'x', schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', required: ['kind'], properties: {
      kind: { type: 'string', enum: ['a', 'b'] }, note: { anyOf: [{ type: 'null' }, { type: 'string', format: 'email' }] }, address: { type: 'object', required: ['city'], properties: { city: { $ref: '#/components/schemas/City' } } }, items: { type: 'array', items: { $ref: '#/components/schemas/Item' } }, odd: {} } } } } } } } },
  };
  assert.deepEqual(requestFields(doc, 'POST', '/o/:id'), [
    { name: 'page', in: 'query', type: 'integer', required: false, min: 1 },
    { name: 'kind', in: 'body', type: 'string', required: true, oneOf: ['a', 'b'] }, { name: 'note', in: 'body', type: 'string', required: false, format: 'email' },
    { name: 'address', in: 'body', type: 'object', required: false }, { name: 'address.city', in: 'body', type: 'string', required: true, max: 40 },
    { name: 'items', in: 'body', type: 'array', required: false }, { name: 'items[].sku', in: 'body', type: 'string', required: true }, { name: 'odd', in: 'body', type: 'unknown', required: false }]);
  assert.deepEqual(requestFields(doc, 'GET', '/o/:id'), []);
});

test('the crawl brings the labels of pages, without the rows and items that are data', async () => {
  const [r] = await runPlugins([webCrawlPlugin], ctx);
  const page = (p: string) => r.pages!.find((x) => x.path === p);
  assert.deepEqual(page('/promotions.html')?.labels?.headings, ['Promotions'], JSON.stringify(r.pages));
  assert.ok(r.pages!.every((p) => !JSON.stringify(p.labels ?? {}).includes('merchant-a@')));
});

test('a page that shows a spinner first: the crawl waits for its labels', async () => {
  const slow = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.method === 'POST') return void res.end('{}');
    res.end(req.url === '/login' ? `<form onsubmit="event.preventDefault(); location.href='/home'"><input type=email name=email><input type=password name=password><button type=submit>Log in</button></form>`
      : `<div id=r>Loading the dashboard, please wait</div><script>setTimeout(() => { r.innerHTML = '<h1>Audit Logs</h1><button>Filter</button>'; }, 2000)</script>`);
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(slow.address() as { port: number }).port}`;
    const app = { ...ctx.config.web.apps[0], baseUrl: url, loginPath: '/login', seedRoutes: ['/home'], sourceDir: path.join(out, 'dashboard') };
    fs.mkdirSync(app.sourceDir, { recursive: true });
    fs.writeFileSync(path.join(app.sourceDir, 'App.jsx'), 'import Home from "./Home"; export default () => <Route path="/home" element={<Home />} />;');
    fs.writeFileSync(path.join(app.sourceDir, 'Home.jsx'), 'export default function Home() { const f = () => { if (busy) toast.error("Wait a moment"); }; return <a onClick={f} />; }');
    const [r] = await runPlugins([webCrawlPlugin], { ...ctx, config: { ...ctx.config, web: { ...ctx.config.web, apps: [app] } } } as RunContext);
    assert.deepEqual(r.pages!.find((p) => p.path === '/home')?.labels, { headings: ['Audit Logs'], buttons: ['Filter'], fields: [], columns: [] }, JSON.stringify(r));
    assert.deepEqual(r.pages!.find((p) => p.path === '/home')?.rules, [{ when: 'busy', says: 'Wait a moment', at: 'Home.jsx:1' }]);
    const [off] = await runPlugins([webCrawlPlugin], { ...ctx, config: { ...ctx.config, codeRules: false, web: { ...ctx.config.web, apps: [app] } } } as RunContext);
    assert.ok(off.pages!.length && off.pages!.every((p) => !p.rules), 'codeRules: false sends no code');
  } finally { slow.closeAllConnections(); slow.close(); }
});

test('from the code and one run to test cases that run: right where the app is right, failing on the planted bug', async () => {
  const outFile = path.join(out, 'openapi.json');
  await buildOpenApi(ctx.routes, { title: 'T', serverUrl: base, outFile });
  const doc = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  const profile = buildProfile(ctx.config, ctx.routes, doc, routeRules(ctx.routes, ctx.config.backend.dir));
  assert.deepEqual(profile.routes.find((r) => r.method === 'PATCH' && r.module === 'promotion')?.rules?.map((r) => [r.says, r.status]), [['Not found', 404]]);
  const [smoke] = await runPlugins([apiSmokePlugin], ctx);
  const routes = profile.routes.filter((r) => r.module === 'promotion').map((r) => ({
    method: r.method, path: r.path, module: r.module, access: (r.roles.length ? 'roles' : r.authRequired ? 'login' : 'public') as 'roles', roles: r.roles, multipart: r.multipart, fields: r.fields,
    answer: smoke.answers?.find((a) => a.path === r.path)?.fields }));
  const at = (method: string, p: string) => routes.findIndex((r) => r.method === method && r.path === `/api/v1/promotion${p}`);
  const list = at('GET', '') >= 0 ? at('GET', '') : at('GET', '/');
  assert.deepEqual(routes[at('GET', '/search')].fields, [{ name: 'q', in: 'query', type: 'string', required: true, min: 1 }, { name: 'limit', in: 'query', type: 'integer', required: false, min: 1, max: 50 }]);
  assert.ok(routes[list].answer?.some((a) => a.path === 'data[]._id' && a.type === 'string'), JSON.stringify(routes[list]));
  const map = { project: { name: 'Fixture' }, environments: [{ accounts: Object.entries(ctx.config.accounts).map(([name, a]) => ({ name, role: a.role })) }], dashboards: [],
    api: { login: { path: '/api/v1/auth/login' }, healthPath: '/health', routes } } as unknown as AppMap;
  const asked = askAbout({ map, part: { area: 'api:promotion', name: 'promotion', kind: 'api', routes: routes.map((r) => `${r.method} ${r.path}`) }, notes: null, titles: [] })!;
  const ref = (i: number) => `R${i + 1}`, about = { rule: 'none', why: 'w', expected: 'e', severity: 'high' };
  const step = (route: string, as: string, over: object = {}) => ({ route, as, id: 'none', send: [], answer: 'ok', check: [], ...over });
  const create = at('POST', '') >= 0 ? at('POST', '') : at('POST', '/');
  const { specs, leftOut } = asked.read(asked.schema.parse({ rules: [], manual: [], cases: [
    { ...about, title: 'Every promotion has a title', steps: [step(ref(list), 'merchantA', { check: [{ field: 'data[].title', rule: 'exists', value: '' }] })] },
    { ...about, title: 'A discount above 100 is refused', steps: [step(ref(create), 'merchantA', { answer: 'invalid', send: [{ field: 'title', value: 'Sale{{unique}}' }, { field: 'discount', value: '101' }] })] },
    { ...about, title: "A merchant can't read another's promotion", steps: [step(ref(list), 'merchantA'), step(ref(at('GET', '/:id')), 'merchantB', { id: 'step1', answer: 'refused' })] },
  ] }));
  assert.deepEqual(leftOut, []);
  const testCases = specs.map((spec, i) => ({ id: `00000000-0000-4000-8000-00000000000${i}`, number: i + 1, revision: 1, gate: 'advisory' as const, spec: TestCaseSpecSchema.parse(spec) }));
  const [r] = await runPlugins([testCasesPlugin], { ...ctx, config: { ...ctx.config, allowMutations: true, disposable: true }, testCases });
  assert.deepEqual(r.cases!.map((c) => [c.name, c.status]), [['Every promotion has a title', 'passed'], ['A discount above 100 is refused', 'passed'], ["A merchant can't read another's promotion", 'failed']], JSON.stringify(r.cases));
});
