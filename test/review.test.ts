/**
 * The team's review in the engine: beta checks report without failing the gate, a project can
 * choose otherwise (qa.config.ts first, then the dashboard), and issues accepted or ignored on
 * the dashboard are applied before the gate without being copied into the known-issues file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/core/config.js';
import type { Finding, PluginResult } from '../src/core/types.js';
import { gate, mergeKnown, triage, writeBaseline } from '../src/core/triage.js';
import { html, markdown, type RunSummary } from '../src/core/report.js';
import { annotations, statusFor } from '../src/core/github.js';
import { uploadResults } from '../src/core/upload.js';
import {
  BETA_CHECKS, CHECKS, checkGate, checkTier, DecisionsSchema, gateSuggestion, knownFromDecisions, noiseRate, ACCURACY_RULES, PluginResultUploadSchema, RunUploadSchema,
} from '../packages/shared/src/index.js';
import { PLUGINS } from '../src/plugins/index.js';

const f = (over: Partial<Finding>): Finding => ({ plugin: 'api-auth', severity: 'high', title: 'Route answers without a token', target: 'GET /x', category: 'security', ...over });
const result = (plugin: string, findings: Finding[]): PluginResult => ({ plugin, status: findings.length ? 'failed' : 'passed', durationMs: 1, findings });

test('every beta check is a real check with a reason, described in the catalog', () => {
  const names = new Set(PLUGINS.map((p) => p.name));
  for (const [name, why] of Object.entries(BETA_CHECKS)) {
    assert.ok(names.has(name), `${name} is a plugin`);
    assert.ok(CHECKS[name], `${name} is in the checks catalog`);
    assert.match(why, /not yet measured on customer projects/);
    assert.equal(checkTier(name), 'beta');
  }
  assert.equal(checkTier('tenant-isolation'), 'stable');
  assert.equal(checkTier('my-custom-check'), 'stable', 'a team\'s own plugin blocks as before');
});

test('the gate: qa.config.ts first, then the dashboard, then the tier', () => {
  assert.equal(checkGate('row-locking'), 'advisory');
  assert.equal(checkGate('api-auth'), 'blocking');
  assert.equal(checkGate('row-locking', undefined, { 'row-locking': 'blocking' }), 'blocking');
  assert.equal(checkGate('api-auth', undefined, { 'api-auth': 'advisory' }), 'advisory');
  assert.equal(checkGate('row-locking', { advisory: ['row-locking'] }, { 'row-locking': 'blocking' }), 'advisory', 'the repository\'s file wins');
  assert.equal(checkGate('api-auth', { blocking: ['api-auth'] }, { 'api-auth': 'advisory' }), 'blocking');
  assert.equal(checkGate('api-auth', { blocking: [] }, {}), 'blocking');
  // An inherited property name is not a setting
  assert.equal(checkGate('constructor', undefined, {}), 'blocking');
});

test('advisory findings are reported, flagged and not counted; known and setup findings are never advisory', () => {
  const results = [
    result('api-auth', [f({ target: 'GET /a' })]),
    result('row-locking', [f({ plugin: 'row-locking', title: 'Balance written back without a lock', target: 'src/wallet.ts' }), f({ plugin: 'row-locking', title: 'Low one', severity: 'low', target: 'src/b.ts' })]),
    result('db-schema', [f({ plugin: 'db-schema', title: 'Login failed', category: 'env', target: 'db' })]),
  ];
  triage(results, []);
  const g = gate(results, 'high', (p) => checkGate(p));
  assert.deepEqual(g.blocking.map((x) => x.plugin), ['api-auth']);
  assert.deepEqual(g.advisory.map((x) => x.title), ['Balance written back without a lock'], 'only findings at the gate\'s severity count as advisory');
  assert.equal(results[1].findings[1].advisory, true, 'a low finding of a beta check is still flagged');
  assert.equal(results[2].findings[0].advisory, undefined, 'a setup problem stays a setup problem');
  assert.equal(g.setup.length, 1);

  // The project made row-locking blocking: the same results block
  const again = gate(results, 'high', (p) => checkGate(p, undefined, { 'row-locking': 'blocking' }));
  assert.equal(again.blocking.length, 2);
  assert.equal(results[1].findings[0].advisory, undefined, 'the flag is recomputed, not left over');

  // Without a policy (older callers) every check blocks as before
  assert.equal(gate(results, 'high').blocking.length, 2);
});

test('decisions from the dashboard become known issues; the local file comes first and the baseline does not copy them', () => {
  const d = DecisionsSchema.parse({
    issues: [
      { fingerprint: 'aaaaaa111111', status: 'ignored', reason: 'Public by design', until: null, verdict: 'false_positive' },
      { fingerprint: 'bbbbbb222222', status: 'ignored', reason: null, until: null, verdict: 'not_applicable' },
      { fingerprint: 'cccccc333333', status: 'known', reason: 'Fix in March', until: '2999-03-01', verdict: null },
      { fingerprint: 'dddddd444444', status: 'ignored', reason: 'Old check', until: null, verdict: null },
    ],
    checks: { 'row-locking': 'blocking' },
  });
  const known = knownFromDecisions(d);
  assert.deepEqual(known.map((k) => k.reason), [
    'False positive (marked in VeriQ): Public by design',
    'Not applicable (marked in VeriQ): no reason given',
    'Accepted in VeriQ: Fix in March',
    'Ignored in VeriQ: Old check',
  ]);
  assert.equal(known[2].until, '2999-03-01');
  assert.equal(known[0].until, undefined, 'an ignored issue has no end date');
  assert.throws(() => DecisionsSchema.parse({ issues: [{ fingerprint: 'x', status: 'open' }], checks: {} }));
  assert.throws(() => DecisionsSchema.parse({ issues: [], checks: { 'api-auth': 'sometimes' } }));

  const local = [{ fingerprint: 'aaaaaa111111', title: 'baseline', reason: 'baseline: existed when adopted' }];
  const merged = mergeKnown(local, known);
  assert.equal(merged.length, 4);
  assert.equal(merged[0].reason, 'baseline: existed when adopted', 'the repository\'s file wins for the same fingerprint');

  const findings = [f({ target: 'GET /one' }), f({ target: 'GET /two' })];
  const [r] = triage([result('api-auth', findings)], []);
  const fromPlatform = r.findings[0].fingerprint!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-review-'));
  const file = path.join(dir, 'known.json');
  const n = writeBaseline(file, [r], [], new Set([fromPlatform]));
  assert.equal(n, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).issues.map((i: { fingerprint: string }) => i.fingerprint), [r.findings[1].fingerprint]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reports, annotations and the commit status say which findings are advisory', () => {
  const results = [result('api-auth', []), result('row-locking', [f({ plugin: 'row-locking', title: 'Balance written back without a lock', target: 'src/wallet.ts', evidence: { file: 'src/wallet.ts', line: 3 } })])];
  triage(results, []);
  const g = gate(results, 'high', (p) => checkGate(p));
  const s: RunSummary = {
    project: 'Shop', suite: 'pr', startedAt: new Date().toISOString(), durationMs: 1000, routesTotal: 1, routesSelected: 1, selectionReason: 'all', requests: 0, results,
    gate: { failOn: 'high', passed: g.blocking.length === 0, blocking: g.blocking.length, advisory: g.advisory.length },
  };
  assert.equal(s.gate.passed, true);
  assert.match(markdown(s), /1 advisory \(beta checks, not counted\)/);
  assert.match(markdown(s), /\*\*high\*\* \(advisory\) · Balance written back/);
  assert.match(html(s), /<span class="pill k">advisory<\/span>/);
  assert.match(html(s), /1 more from advisory \(beta\) checks are reported, not counted/);
  const [ann] = annotations(s, { backendDir: '/w', workspace: '/w' });
  assert.match(ann, /^::warning file=src\/wallet.ts,line=3,/, 'an advisory finding is a warning on the code, not an error');
  assert.equal(statusFor(s).description, 'Passed · pr suite · no new high+ findings (1 advisory)');
  // The flag and the count travel to the platform
  const up = uploadResults(s);
  assert.equal(PluginResultUploadSchema.parse(up[1]).findings[0].advisory, true);
  assert.equal(RunUploadSchema.parse({ ...s, results: up }).gate.advisory, 1);
});

test('qa.config.ts: gate.blocking and gate.advisory are lists of names, none in both', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-gate-'));
  const write = (gate: string) => { const p = path.join(dir, `c${Math.random().toString(36).slice(2)}.mjs`); fs.writeFileSync(p, `export default { project: "x", backend: false, gate: ${gate} };`); return p; };
  const ok = await loadConfig(write('{ failOn: "medium", blocking: ["row-locking"], advisory: ["api-fuzz"] }'), {});
  assert.deepEqual(ok.config.gate, { failOn: 'medium', blocking: ['row-locking'], advisory: ['api-fuzz'] });
  await assert.rejects(loadConfig(write('{ blocking: ["row-locking"], advisory: ["row-locking"] }'), {}), /both name row-locking/);
  await assert.rejects(loadConfig(write('{ advisory: "row-locking" }'), {}), /gate\.advisory must be a list of check names/);
  await assert.rejects(loadConfig(write('{ blocking: [""] }'), {}), /gate\.blocking must be a list/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('accuracy rules: noise and suggestions', () => {
  assert.equal(noiseRate({ confirmed: 0, falsePositive: 0, notApplicable: 0 }), null);
  assert.equal(noiseRate({ confirmed: 3, falsePositive: 1, notApplicable: 0 }), 0.25);
  const n = ACCURACY_RULES.promoteMinReviewed;
  assert.equal(gateSuggestion('advisory', { confirmed: n, falsePositive: 0, notApplicable: 0 }), 'block');
  assert.equal(gateSuggestion('advisory', { confirmed: n - 1, falsePositive: 0, notApplicable: 0 }), null, 'not enough reviews yet');
  assert.equal(gateSuggestion('advisory', { confirmed: n, falsePositive: 1, notApplicable: 0 }), null, '1 in 11 is more noise than allowed');
  assert.equal(gateSuggestion('blocking', { confirmed: 3, falsePositive: 2, notApplicable: 0 }), 'advise');
  assert.equal(gateSuggestion('blocking', { confirmed: 4, falsePositive: 1, notApplicable: 0 }), null, '1 in 5 is at the limit, not over it');
  assert.equal(gateSuggestion('blocking', { confirmed: 0, falsePositive: 4, notApplicable: 0 }), null, 'fewer than the minimum reviews');
});
