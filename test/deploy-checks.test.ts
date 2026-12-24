/**
 * Waiting for a host's deploy checks (qa wait-checks): the staging job of a frontend waits until
 * Cloudflare/Vercel/Netlify report the pushed commit deployed, never on its own jobs, and stops
 * at once when the deploy failed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { otherEnvironmentWord, parseChecks, waitForChecks, type CheckRun, type EnvironmentWords } from '../src/core/deploy-checks.js';

const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const RUN = '987654';
const own = (id: number, status = 'in_progress'): CheckRun => ({ id, name: 'staging', status, conclusion: null, details_url: `https://github.com/acme/web/actions/runs/${RUN}/job/1` });
const cf = (id: number, name: string, status: string, conclusion: string | null = null): CheckRun => ({ id, name, status, conclusion, details_url: 'https://dash.cloudflare.com/x' });

/** A fake GitHub that answers poll N with polls[N] (the last one repeats); records each request */
function fakeGitHub(polls: Array<CheckRun[] | number>) {
  let i = 0;
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const page = Number(new URL(url).searchParams.get('page'));
    const answer = polls[Math.min(i, polls.length - 1)];
    if (page === 1) i++;
    if (typeof answer === 'number') return new Response('{"message":"nope"}', { status: answer });
    const slice = answer.slice((page - 1) * 100, page * 100);
    return new Response(JSON.stringify({ total_count: answer.length, check_runs: slice }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls, polls: () => i };
}

function run(polls: Array<CheckRun[] | number>, checks: string, timeoutMs = 600_000, environment?: EnvironmentWords) {
  const gh = fakeGitHub(polls);
  let t = 0;
  const lines: string[] = [];
  const result = waitForChecks({
    checks, repo: 'acme/web', sha: SHA, token: 'ghs_test', runId: RUN, timeoutMs, pollMs: 15_000,
    fetch: gh.fetchImpl, sleep: async (ms) => { t += ms; }, now: () => t, log: (l) => lines.push(l), environment,
  });
  return { result, gh, lines, elapsed: () => t };
}

test('waits while the deploy builds, then passes once it has finished twice in a row', async () => {
  const { result, gh, lines } = run([
    [own(1)],
    [own(1), cf(10, 'Workers Builds: web-staging', 'queued')],
    [own(1), cf(10, 'Workers Builds: web-staging', 'in_progress')],
    [own(1), cf(10, 'Workers Builds: web-staging', 'completed', 'success')],
  ], 'Workers Builds: *staging*');
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.equal(r.message, 'Deployed: Workers Builds: web-staging');
  assert.equal(gh.polls(), 5, 'one extra poll confirms nothing else started');
  assert.equal(gh.calls[0].auth, 'Bearer ghs_test');
  assert.match(gh.calls[0].url, /^https:\/\/api\.github\.com\/repos\/acme\/web\/commits\/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\/check-runs\?filter=all&per_page=100&page=1$/);
  assert.ok(lines.some((l) => l.includes('Workers Builds: web-staging (in_progress)')));
});

test('a pattern that also matches this workflow\'s own job never waits on it', async () => {
  // "*staging*" matches the job named "staging", which is still running while it waits
  const r = await run([[own(1), cf(10, 'Workers Builds: web-staging', 'completed', 'success')]], '*staging*').result;
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.matched.map((m) => m.name), ['Workers Builds: web-staging']);
});

test('a failed or cancelled deploy stops the wait at once', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const { result, gh } = run([[cf(10, 'Vercel: web-staging', 'completed', conclusion), cf(11, 'Vercel: api-staging', 'in_progress')]], '*staging*');
    const r = await result;
    assert.equal(r.ok, false);
    assert.equal(r.message, `Deploy check "Vercel: web-staging" ended with ${conclusion}: not testing the previous deploy.`);
    assert.equal(gh.polls(), 1);
  }
});

// Cloudflare: every build of a Worker has the same check name (seen on Rewaldo's staging, December 2026)
const WB = 'Workers Builds: rewaldo-staging-business', DASH = 'https://dash.cloudflare.com/acc/workers/services/view/rewaldo-staging-business/production';
const wb = (id: number, status: string, conclusion: string | null = null, over: Partial<CheckRun> = {}): CheckRun => ({ id, name: WB, status, conclusion, details_url: `${DASH}/builds/b${id}`, ...over });
const preview = (id: number, status: string, conclusion: string | null = null) => wb(id, status, conclusion, { details_url: `${DASH}/previews/dev/builds/b${id}` });
const ok = 'success', bad = 'failure', done = 'completed';

test('Cloudflare: a commit that one build deployed is tested, also when a later build of the same name failed', async () => {
  const { result, lines } = run([[wb(10, done, ok), wb(12, done, bad)]], '*staging*');
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.equal(r.matched[0].id, 10);
  assert.equal(lines.filter((l) => l.includes("deployed this commit") && l.includes('/builds/b12')).length, 1, lines.join('\n'));
});

test('Cloudflare: while another build of the commit runs, the site may still change: it is waited for', async () => {
  const { result, gh } = run([[wb(10, done, ok), wb(12, 'in_progress')], [wb(10, done, ok), wb(12, 'in_progress')], [wb(10, done, ok), wb(12, done, ok)]], '*staging*');
  const r = await result;
  assert.deepEqual([r.ok, r.matched[0].id, gh.polls()], [true, 12, 4]);
});

test('Cloudflare: a failure waits a minute for another build of the same commit, then counts', async () => {
  const later = await run([[wb(10, done, bad)], [wb(10, done, bad), wb(11, 'queued')], [wb(10, done, bad), wb(11, 'in_progress')], [wb(10, done, bad), wb(11, done, ok)]], '*staging*');
  assert.equal((await later.result).ok, true);
  const alone = run([[wb(10, done, bad)]], '*staging*'), r = await alone.result;
  assert.equal(r.ok, false);
  assert.equal(r.message, `Deploy check "${WB}" ended with failure: not testing the previous deploy.`);
  assert.equal(r.failed?.details_url, `${DASH}/builds/b10`);
  assert.equal(alone.elapsed(), 60_000);
  assert.ok(alone.lines.some((l) => l.includes('failure, waiting for another build')));
  const short = await run([[wb(10, done, bad)]], '*staging*', 30_000).result;
  assert.match(short.message, /ended with failure/, 'a short timeout still says what failed');
  const both = await run([[wb(10, done, bad), wb(11, done, 'cancelled')]], '*staging*').result;
  assert.match(both.message, /ended with cancelled: not testing the previous deploy\. None of the 2 builds of this commit deployed it\.$/);
});

test('Cloudflare: a preview that passed never hides a deploy that failed, nor one that is still running', async () => {
  for (const p of [preview(12, done, ok), wb(12, done, ok, { output: { summary: '**Build ID:** b12\n\n**Preview URL:** https://x.workers.dev' } })]) {
    assert.equal((await run([[wb(10, done, bad), p]], '*staging*').result).ok, false);
    const { result, gh } = run([[p], [p, wb(10, 'in_progress')], [p, wb(10, done, ok)]], '*staging*');
    const r = await result;
    assert.deepEqual([r.ok, r.matched[0].id, gh.polls()], [true, 10, 4]);
  }
  // A deploy's own summary has no preview address
  assert.equal((await run([[wb(10, done, ok, { output: { summary: 'Build ID: b10\nVersion ID: v' } }), preview(12, done, bad)]], '*staging*').result).ok, true);
});

test('Cloudflare: an environment that is a preview is tested once nothing else shows up', async () => {
  const { result, elapsed, lines } = run([[preview(10, done, ok)]], '*staging*');
  assert.equal((await result).ok, true);
  assert.ok(elapsed() >= 120_000 && elapsed() <= 150_000, String(elapsed()));
  assert.ok(lines.some((l) => l.includes('only a preview so far')));
  assert.equal((await run([[preview(10, done, bad)]], '*staging*').result).ok, false);
});

test('a re-run that passes replaces the failed run of the same check', async () => {
  const r = await run([[cf(10, 'Vercel', 'completed', 'failure'), cf(12, 'Vercel', 'completed', 'success')]], 'Vercel').result;
  assert.equal(r.ok, true, r.message);
});

test('skipped checks mean nothing was deployed; a mix tests what was deployed', async () => {
  const skipped = await run([[cf(10, 'Workers Builds: a-staging', 'completed', 'skipped'), cf(11, 'Workers Builds: b-staging', 'completed', 'neutral')]], '*staging*').result;
  assert.equal(skipped.ok, false);
  assert.match(skipped.message, /^Deploy checks finished without deploying \(Workers Builds: a-staging: skipped, Workers Builds: b-staging: neutral\)/);
  const mixed = await run([[cf(10, 'Workers Builds: a-staging', 'completed', 'success'), cf(11, 'Workers Builds: b-staging', 'completed', 'skipped')]], '*staging*').result;
  assert.equal(mixed.ok, true);
  assert.equal(mixed.message, 'Deployed: Workers Builds: a-staging (not deployed: Workers Builds: b-staging)');
});

test('a second deploy that starts after the first finished is waited for too', async () => {
  const { result, gh } = run([
    [cf(10, 'Workers Builds: admin-staging', 'completed', 'success')],
    [cf(10, 'Workers Builds: admin-staging', 'completed', 'success'), cf(11, 'Workers Builds: business-staging', 'queued')],
    [cf(10, 'Workers Builds: admin-staging', 'completed', 'success'), cf(11, 'Workers Builds: business-staging', 'completed', 'success')],
  ], 'Workers Builds: *staging*');
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.equal(r.message, 'Deployed: Workers Builds: admin-staging, Workers Builds: business-staging');
  assert.equal(gh.polls(), 4);
});

test('an exact name must appear even when other matches are done', async () => {
  const { result, elapsed } = run([[cf(10, 'Netlify: admin', 'completed', 'success')]], 'Netlify: admin, Netlify: business', 120_000);
  const r = await result;
  assert.equal(r.ok, false);
  assert.match(r.message, /^Timed out after 120s waiting for deploy checks matching "Netlify: admin, Netlify: business" on a1b2c3d\. Checks on this commit: Netlify: admin\.$/);
  assert.ok(elapsed() <= 120_000);
});

test('nothing matching ever appears: the timeout names the checks that did', async () => {
  const r = await run([[own(1), cf(10, 'Workers Builds: client-admin-frontend', 'completed', 'failure')]], 'Vercel*', 60_000).result;
  assert.equal(r.ok, false);
  assert.equal(r.message, 'Timed out after 60s waiting for deploy checks matching "Vercel*" on a1b2c3d. Checks on this commit: Workers Builds: client-admin-frontend.');
});

test('missing permission fails fast with the fix; a server error is retried', async () => {
  const denied = await run([403], '*staging*').result;
  assert.equal(denied.ok, false);
  assert.equal(denied.message, 'GitHub refused to list the checks of a1b2c3d (HTTP 403). The workflow needs "checks: read" in its permissions.');
  const { result, lines } = run([502, [cf(10, 'Workers Builds: web-staging', 'completed', 'success')]], '*staging*');
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.ok(lines.some((l) => l.includes("Couldn't read the checks yet (HTTP 502)")));
});

test('more than 100 checks on a commit are read page by page', async () => {
  const many = Array.from({ length: 140 }, (_, n) => cf(100 + n, `Lint ${n}`, 'completed', 'success'));
  many.push(cf(500, 'Workers Builds: web-staging', 'completed', 'success'));
  const { result, gh } = run([many], '*staging*');
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.ok(gh.calls.some((c) => c.url.endsWith('&page=2')));
});

test('check names are validated before any request', async () => {
  assert.throws(() => parseChecks(' , '), /Name at least one deploy check/);
  assert.deepEqual(parseChecks('Vercel, Workers Builds: *staging*'), { patterns: ['Vercel', 'Workers Builds: *staging*'], required: ['Vercel'] });
  await assert.rejects(waitForChecks({ checks: 'x', repo: 'not a repo', sha: SHA, token: 't', timeoutMs: 1000 }), /Not a repository/);
  await assert.rejects(waitForChecks({ checks: 'x', repo: 'a/b', sha: 'main', token: 't', timeoutMs: 1000 }), /Not a commit/);
});

// One job per environment (Rewaldo: an admin and a business dashboard, one Workers build each)
const ADMIN: EnvironmentWords = { own: ['admin'], others: ['business'] };
const BUSINESS: EnvironmentWords = { own: ['business'], others: ['admin'] };

test('the admin job doesn\'t wait for the business build, so a failed business build doesn\'t stop it', async () => {
  const { result, lines } = run([
    [cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'in_progress')],
    [cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'completed', 'success')],
  ], '*staging*', 600_000, ADMIN);
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.equal(r.message, 'Deployed: Workers Builds: rewaldo-staging-admin');
  assert.ok(lines.includes('Not waiting for "Workers Builds: rewaldo-staging-business": it deploys another environment (business)'));
});

test('the business job still stops on its own failed build, naming the check and its log', async () => {
  const r = await run([[cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'in_progress')]], '*staging*', 600_000, BUSINESS).result;
  assert.equal(r.ok, false);
  assert.equal(r.message, 'Deploy check "Workers Builds: rewaldo-staging-business" ended with failure: not testing the previous deploy.');
  assert.equal(r.failed?.details_url, 'https://dash.cloudflare.com/x');
});

test('a check of the other environment that appears first is not taken for this one\'s: the job keeps waiting for its own', async () => {
  const { result, gh } = run([
    [cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure')],
    [cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'queued')],
    [cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'completed', 'success')],
  ], '*staging*', 600_000, ADMIN);
  const r = await result;
  assert.equal(r.ok, true, r.message);
  assert.ok(gh.polls() >= 4);
});

test('no check names this environment: after the grace period it waits for all of them, as before', async () => {
  const { result, lines, elapsed } = run([[cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure')]], '*staging*', 600_000, ADMIN);
  const r = await result;
  assert.equal(r.ok, false);
  assert.match(r.message, /rewaldo-staging-business" ended with failure/);
  assert.ok(elapsed() >= 120_000, 'not before the grace period');
  assert.ok(lines.some((l) => l.startsWith('No deploy check names this environment: waiting for all of them')));
});

test('a check named exactly (no wildcard) is always waited on, and shared or own-word checks are never skipped', async () => {
  const r = await run([[cf(10, 'Workers Builds: rewaldo-staging-business', 'completed', 'failure'), cf(11, 'Workers Builds: rewaldo-staging-admin', 'completed', 'success')]],
    'Workers Builds: rewaldo-staging-business, *admin*', 600_000, ADMIN).result;
  assert.equal(r.ok, false, 'the team asked for that check by name');
  assert.equal(otherEnvironmentWord('Workers Builds: rewaldo-staging', ADMIN), null, 'a shared check is waited on');
  assert.equal(otherEnvironmentWord('Workers Builds: business-admin-panel', ADMIN), null, 'it also names this environment');
  assert.equal(otherEnvironmentWord('Workers Builds: rewaldo-staging-business', ADMIN), 'business');
  assert.equal(otherEnvironmentWord('Workers Builds: businessadmin', ADMIN), null, 'whole words only');
  assert.equal(otherEnvironmentWord('Workers Builds: rewaldo-staging-business', undefined), null, 'one environment: nothing skipped');
});
