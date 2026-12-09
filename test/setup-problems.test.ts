/**
 * Setup problems are not code findings, and evidence about an element never carries field values
 * or test-account secrets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate } from '../src/core/triage.js';
import { elementMarkup } from '../src/web/crawler.js';
import { readableFix } from '../src/plugins/web-a11y.js';
import type { Finding, PluginResult } from '../src/core/types.js';

const f = (over: Partial<Finding>): Finding => ({ plugin: 'web-crawl', severity: 'high', title: 't', target: 'x', category: 'regression', ...over });
const result = (findings: Finding[]): PluginResult => ({ plugin: 'web-crawl', status: 'failed', durationMs: 1, findings } as PluginResult);

test('a login failure at the gate level is a setup problem, not a blocking finding', () => {
  const login = f({ category: 'env', title: 'Could not log in to the admin dashboard: …' });
  const bug = f({ title: 'Uncaught JavaScript error', target: '/reports' });
  const g = gate([result([login, bug])], 'high');
  assert.deepEqual(g.setup, [login]);
  assert.deepEqual(g.blocking, [bug]);
  // Below the gate level, known or flaky: neither a setup problem nor blocking
  const quiet = gate([result([f({ category: 'env', severity: 'info' }), f({ category: 'env', known: { reason: 'r' } }), f({ category: 'env', flaky: true })])], 'high');
  assert.equal(quiet.setup.length, 0);
  assert.equal(quiet.blocking.length, 0);
});

test('element markup: one line, no field values, no test-account secrets, at most 300 characters', () => {
  const html = '<input\n  type="password"   value="Hunter2!x" data-note=\'S3cret-token\'>';
  const out = elementMarkup(html, ['S3cret-token']);
  assert.equal(out, '<input type="password" value="…" data-note=\'[REDACTED]\'>');
  assert.equal(elementMarkup(`<div>${'a'.repeat(400)}</div>`, []).length, 300);
});

test("axe's fix text reads as sentences", () => {
  assert.equal(readableFix('Fix any of the following:\n  Element does not have an alt attribute\n  aria-label attribute does not exist or is empty'),
    'Fix any of the following: Element does not have an alt attribute; aria-label attribute does not exist or is empty.');
  assert.equal(readableFix('Fix all of the following:\n  A\nFix any of the following:\n  B\n  C'), 'Fix all of the following: A. Fix any of the following: B; C.');
});
