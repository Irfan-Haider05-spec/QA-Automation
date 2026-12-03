/**
 * The default login body: { identifier, password }, plus device only for accounts that set
 * one. Backends that validate their login body strictly reject unknown fields, so nothing
 * extra is sent unless the account asks for it.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/core/config.js';
import { HttpClient } from '../src/core/http.js';
import { AuthProvider } from '../src/core/auth.js';

const bodies: unknown[] = [];
let server: http.Server, url = '';
before(async () => {
  server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => { bodies.push(JSON.parse(data)); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: { accessToken: 'tok' } })); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function loginBodies(bodyTemplate?: Record<string, string>) {
  const { config } = await loadConfig('test/fixture.config.ts', {});
  config.login = { ...config.login, path: '/api/v1/auth/login', tokenPath: 'data.accessToken', bodyTemplate };
  config.accounts = { plain: { identifier: 'a@example.test', password: 'pw-a', role: 'USER' }, withDevice: { identifier: 'b@example.test', password: 'pw-b', role: 'ADMIN', device: 'admin' } };
  bodies.length = 0;
  const auth = new AuthProvider(config, new HttpClient(url, 10000, 2000));
  assert.equal(await auth.token('plain'), 'tok');
  assert.equal(await auth.token('withDevice'), 'tok');
  return [...bodies];
}

test('without a template, device is sent only by accounts that have one', async () => {
  assert.deepEqual(await loginBodies(), [
    { identifier: 'a@example.test', password: 'pw-a' },
    { identifier: 'b@example.test', password: 'pw-b', device: 'admin' },
  ]);
});

test('a configured template is used as written', async () => {
  assert.deepEqual(await loginBodies({ email: '{{identifier}}', pass: '{{password}}' }), [
    { email: 'a@example.test', pass: 'pw-a' },
    { email: 'b@example.test', pass: 'pw-b' },
  ]);
});
