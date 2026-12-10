/**
 * Letting a CI runner through Cloudflare's bot protection for one run: allow its IP on the
 * token's zones, remove it afterwards, clean up after killed runs, never touch anyone else's
 * rule, and never put the token in a message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowIps, removeRules, checkToken, CloudflareError, CLOUDFLARE_TOKEN_URL, RULE_NOTE } from '../packages/shared/src/cloudflare.js';

const TOKEN = 'cf-token-abcdefghijklmnopqrstuvwxyz0123456789';
const Z1 = 'a'.repeat(32), Z2 = 'b'.repeat(32);

interface Rule { id: string; mode: string; notes: string; created_on: string; configuration: { target: string; value: string } }

/** A small Cloudflare API: zones, and IP Access rules per zone (one rule per IP, like Cloudflare) */
function fakeCloudflare(opts: { zones?: Array<{ id: string; name: string }>; canWrite?: boolean; rules?: Record<string, Rule[]> } = {}) {
  const zones = opts.zones ?? [{ id: Z1, name: 'rewaldo.com' }];
  const rules: Record<string, Rule[]> = opts.rules ?? {};
  const calls: string[] = [];
  let n = 0;
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
  const fail = (status: number, code: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ code, message }] }), { status });
  const f = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.pathname}${u.search}`);
    if ((init?.headers as Record<string, string>).authorization !== `Bearer ${TOKEN}`) return fail(403, 9109, 'Invalid access token');
    if (u.pathname === '/client/v4/zones') return ok(zones);
    const m = /^\/client\/v4\/zones\/(\w+)\/firewall\/access_rules\/rules(?:\/(\w+))?$/.exec(u.pathname);
    if (!m) return fail(404, 7003, 'No route');
    const list = (rules[m[1]] ??= []);
    if (method === 'GET') {
      const notes = u.searchParams.get('notes'), value = u.searchParams.get('configuration.value');
      return ok(list.filter((r) => (!notes || r.notes.toLowerCase().includes(notes.toLowerCase())) && (!value || r.configuration.value === value)));
    }
    if (opts.canWrite === false) return fail(403, 10000, 'Authentication error');
    if (method === 'POST') {
      const body = JSON.parse(String(init!.body));
      if (list.some((r) => r.configuration.value === body.configuration.value)) return fail(400, 10009, 'firewallaccessrules.api.duplicate_of_existing');
      const r: Rule = { id: `r${++n}`.padEnd(32, '0'), mode: body.mode, notes: body.notes, created_on: new Date().toISOString(), configuration: body.configuration };
      list.push(r);
      return ok(r);
    }
    if (method === 'DELETE') {
      const i = list.findIndex((r) => r.id === m[2]);
      if (i < 0) return fail(404, 10001, 'not found');
      list.splice(i, 1);
      return ok({ id: m[2] });
    }
    return fail(405, 0, 'method');
  }) as typeof fetch;
  return { fetch: f, rules, calls, opts: { token: TOKEN, apiUrl: 'https://api.cf.test/client/v4', fetch: f } };
}

const old = new Date(Date.now() - 2 * 3_600_000).toISOString();

test('allow: each IP on every zone the token sees, as an Allow rule VeriQ can recognise; remove: only those', async () => {
  const cf = fakeCloudflare({ zones: [{ id: Z1, name: 'rewaldo.com' }, { id: Z2, name: 'rewaldo.app' }] });
  const r = await allowIps(cf.opts, ['20.1.2.3', '2a01:111::5'], 'acme/web run 42.1');
  assert.deepEqual(r.zones.map((z) => z.name), ['rewaldo.com', 'rewaldo.app']);
  assert.equal(r.rules.length, 4);
  const z1 = cf.rules[Z1];
  assert.deepEqual(z1.map((x) => [x.mode, x.configuration.target, x.configuration.value, x.notes]), [
    ['whitelist', 'ip', '20.1.2.3', `${RULE_NOTE} acme/web run 42.1`],
    ['whitelist', 'ip6', '2a01:111::5', `${RULE_NOTE} acme/web run 42.1`],
  ]);
  assert.deepEqual(await removeRules(cf.opts, r.rules), []);
  assert.equal(cf.rules[Z1].length + cf.rules[Z2].length, 0);
});

test("a killed run's leftovers go after an hour; recent ones (a run in progress) and other rules stay", async () => {
  const cf = fakeCloudflare({ rules: { [Z1]: [
    { id: 'old'.padEnd(32, '0'), mode: 'whitelist', notes: `${RULE_NOTE} acme/web run 7.1`, created_on: old, configuration: { target: 'ip', value: '20.9.9.9' } },
    { id: 'new'.padEnd(32, '0'), mode: 'whitelist', notes: `${RULE_NOTE} acme/web run 8.1`, created_on: new Date().toISOString(), configuration: { target: 'ip', value: '20.8.8.8' } },
    { id: 'office'.padEnd(32, '0'), mode: 'whitelist', notes: 'Office VPN (mentions veriq-run elsewhere)', created_on: old, configuration: { target: 'ip', value: '10.0.0.1' } },
  ] } });
  const r = await allowIps(cf.opts, ['20.1.2.3'], 'run 9.1');
  assert.equal(r.removedStale, 1);
  assert.deepEqual(cf.rules[Z1].map((x) => x.configuration.value).sort(), ['10.0.0.1', '20.1.2.3', '20.8.8.8']);
});

test("an IP someone already allowed is used but never removed; VeriQ's own existing rule is reused and removed", async () => {
  const cf = fakeCloudflare({ rules: { [Z1]: [
    { id: 'theirs'.padEnd(32, '0'), mode: 'whitelist', notes: 'Monitoring service', created_on: old, configuration: { target: 'ip', value: '20.1.2.3' } },
    { id: 'mine'.padEnd(32, '0'), mode: 'whitelist', notes: `${RULE_NOTE} run 1.1`, created_on: new Date().toISOString(), configuration: { target: 'ip', value: '20.4.4.4' } },
  ] } });
  const r = await allowIps(cf.opts, ['20.1.2.3', '20.4.4.4'], 'run 2.1');
  assert.deepEqual(r.rules.map((x) => [x.ip, x.created]), [['20.1.2.3', false], ['20.4.4.4', true]]);
  await removeRules(cf.opts, r.rules);
  assert.deepEqual(cf.rules[Z1].map((x) => x.notes), ['Monitoring service']);
});

test('remove never throws: what it could not remove is returned for later cleanup', async () => {
  const cf = fakeCloudflare();
  const left = await removeRules(cf.opts, [{ zoneId: Z1, zone: 'rewaldo.com', id: 'gone'.padEnd(32, '0'), ip: '20.1.2.3', created: true }]);
  assert.equal(left.length, 1);
});

test('checking a token: it must see a zone and be able to create and remove a rule; the token is never in a message', async () => {
  const good = fakeCloudflare();
  assert.deepEqual((await checkToken(good.opts)).map((z) => z.name), ['rewaldo.com']);
  assert.equal(good.rules[Z1].length, 0, 'the check removes its own rule');
  assert.ok(good.calls.some((c) => c.startsWith('POST')) && good.calls.some((c) => c.startsWith('DELETE')));

  await assert.rejects(checkToken(fakeCloudflare({ zones: [] }).opts), /can't see any active zone: give it Zone Read/);
  await assert.rejects(checkToken(fakeCloudflare({ canWrite: false }).opts), /can't create IP Access rules on rewaldo\.com \(give it Firewall Services Edit\)/);
  const bad = fakeCloudflare();
  const err = await checkToken({ ...bad.opts, token: 'wrong-token-0123456789012345678901234567' }).catch((e) => e);
  assert.ok(err instanceof CloudflareError && /Invalid access token \(9109\)/.test(err.message));
  for (const e of [err.message]) assert.ok(!e.includes(TOKEN) && !e.includes('wrong-token'));
  // A leftover check rule from an interrupted check doesn't block the next check
  const left = fakeCloudflare({ rules: { [Z1]: [{ id: 'chk'.padEnd(32, '0'), mode: 'whitelist', notes: `${RULE_NOTE} token check`, created_on: old, configuration: { target: 'ip', value: '192.0.2.1' } }] } });
  await checkToken(left.opts);
  assert.equal(left.rules[Z1].length, 0);
});

test('the prefilled token link asks for Zone Read and Firewall Services Edit only', () => {
  const u = new URL(CLOUDFLARE_TOKEN_URL);
  assert.equal(u.origin + u.pathname, 'https://dash.cloudflare.com/profile/api-tokens');
  assert.deepEqual(JSON.parse(u.searchParams.get('permissionGroupKeys')!), [{ key: 'zone', type: 'read' }, { key: 'firewall_services', type: 'edit' }]);
  assert.equal(u.searchParams.get('name'), 'VeriQ CI');
});
