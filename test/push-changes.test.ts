/**
 * What a staging push changed (qa push-changes): the setup merge touches only VeriQ's files, so
 * the first run tests what is deployed now; any app change, or any doubt, waits for the deploy.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushChanges, veriqFiles } from '../src/core/push-changes.js';

const BEFORE = '1111111111111111111111111111111111111111';
const SHA = '2222222222222222222222222222222222222222';
const OWN = veriqFiles({ workflowRef: 'acme/web/.github/workflows/qa.yml@refs/heads/staging', repo: 'acme/web', config: './qa.config.ts' });

function fake(answer: number | Array<{ filename: string; previous_filename?: string }> | Error) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'number') return new Response('{"message":"nope"}', { status: answer });
    return new Response(JSON.stringify({ files: answer }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const run = (answer: Parameters<typeof fake>[0], before = BEFORE) => {
  const f = fake(answer);
  return { result: pushChanges({ repo: 'acme/web', before, sha: SHA, token: 'ghs_test', ownFiles: OWN, fetch: f.fetchImpl }), calls: f.calls };
};

test("VeriQ's files: the workflow from GITHUB_WORKFLOW_REF, the config input, the known-issues list", () => {
  assert.deepEqual(OWN.sort(), ['.github/workflows/qa.yml', 'qa-known-issues.json', 'qa.config.ts']);
  assert.deepEqual(veriqFiles({ workflowRef: 'acme/web/.github/workflows/veriq.yml@refs/heads/main', repo: 'acme/web', config: 'qa/qa.config.ts' }).sort(),
    ['.github/workflows/veriq.yml', 'qa-known-issues.json', 'qa.config.ts', 'qa/qa.config.ts']);
  // A workflow of another repository (a reusable workflow) is not this repository's file
  assert.ok(!veriqFiles({ workflowRef: 'other/repo/.github/workflows/qa.yml@main', repo: 'acme/web' }).includes('.github/workflows/qa.yml'));
});

test('the setup merge (only the workflow and the config): test what is deployed now', async () => {
  const { result, calls } = run([{ filename: '.github/workflows/qa.yml' }, { filename: 'qa.config.ts' }]);
  const r = await result;
  assert.deepEqual(r, { appChanged: false, reason: "only VeriQ's files changed (.github/workflows/qa.yml, qa.config.ts)", files: ['.github/workflows/qa.yml', 'qa.config.ts'] });
  assert.equal(calls[0].url, `https://api.github.com/repos/acme/web/compare/${BEFORE}...${SHA}`);
  assert.equal(calls[0].auth, 'Bearer ghs_test');
});

test("the domain's proof in the setup merge changes nothing in the app; a file that only looks like it does", async () => {
  const setup = [{ filename: '.github/workflows/qa.yml' }, { filename: 'qa.config.ts' }];
  assert.equal((await run([...setup, { filename: 'admin/public/.well-known/qa-verification.txt' }]).result).appChanged, false);
  assert.equal((await run([...setup, { filename: 'admin/public/.well-known/other.txt' }]).result).appChanged, true);
  assert.equal((await run([...setup, { filename: 'admin/public/x.well-known/qa-verification.txt' }]).result).appChanged, true);
});

test('any app file in the push waits for the deploy', async () => {
  const r = await run([{ filename: 'qa.config.ts' }, { filename: 'admin-dashboard-frontend/src/App.tsx' }]).result;
  assert.equal(r.appChanged, true);
  assert.equal(r.reason, '1 app file changed');
});

test('a rename out of an app path counts as an app change', async () => {
  const r = await run([{ filename: 'qa.config.ts', previous_filename: 'src/config.ts' }]).result;
  assert.equal(r.appChanged, true);
});

test('every doubt waits for the deploy: new branch, API error, network error, nothing or too much listed', async () => {
  const zero = run([{ filename: 'qa.config.ts' }], '0000000000000000000000000000000000000000');
  assert.deepEqual(await zero.result, { appChanged: true, reason: 'no earlier commit to compare with (a new branch)', files: [] });
  assert.equal(zero.calls.length, 0);
  assert.equal((await run(404).result).reason, "couldn't ask GitHub what changed (HTTP 404)");
  assert.match((await run(new Error('socket hang up')).result).reason, /couldn't ask GitHub what changed \(socket hang up\)/);
  assert.deepEqual(await run([]).result, { appChanged: true, reason: 'GitHub listed no changed files', files: [] });
  const many = Array.from({ length: 300 }, (_, i) => ({ filename: i ? `src/f${i}.ts` : 'qa.config.ts' }));
  assert.equal((await run(many).result).reason, '300+ files changed');
  for (const r of [await run(404).result, await run([]).result]) assert.equal(r.appChanged, true);
});

test('inputs are validated before any request', async () => {
  await assert.rejects(pushChanges({ repo: 'nope', before: BEFORE, sha: SHA, token: 't', ownFiles: [] }), /Not a repository/);
  await assert.rejects(pushChanges({ repo: 'a/b', before: BEFORE, sha: 'HEAD', token: 't', ownFiles: [] }), /Not a commit/);
});
