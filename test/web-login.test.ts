/**
 * A failed dashboard login says why, as far as the browser can tell: the form, Cloudflare's bot
 * check, or what the app's login request answered. Seen on the pilot as a bare "could not log
 * in" with no way to tell a wrong password from a blocked request.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { login } from '../src/web/crawler.js';
import { chromiumLaunchOptions } from '../src/web/browser-options.js';

const PASSWORD = 'S3cret-pw!';
const form = (api: string) => `<!DOCTYPE html><html><head><title>Admin</title></head><body>
<form id="f"><input type="text" placeholder="Enter Your Phone/Email"><input type="password"><button type="submit">Sign in</button></form><p id="err"></p>
<script>document.getElementById("f").addEventListener("submit", function (e) { e.preventDefault();
  fetch(${JSON.stringify(api)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: document.querySelector("[type=password]").value }) })
    .then(function (r) { return r.json().then(function (j) { if (r.ok) location.href = "/home"; else document.getElementById("err").textContent = j.message; }); })
    .catch(function () { document.getElementById("err").textContent = "Network error"; });
});</script></body></html>`;

let app: http.Server, other: http.Server, base: string, otherBase: string, browser: Browser;
before(async () => {
  // A second origin without CORS headers: the browser refuses its answer
  other = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  app = http.createServer((req, res) => {
    const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
    const json = (status: number, body: object, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    switch (req.url) {
      case '/wrong/login': return html(form('/api/wrong?attempt=1'));
      case '/cf/login': return html(form('/api/cf'));
      case '/cors/login': return html(form(`${otherBase}/api/login`));
      case '/ok/login': return html(form('/api/ok'));
      case '/challenge/login': return html('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="challenge-running">Verify you are human</div></body></html>');
      case '/nofields/login': return html('<!DOCTYPE html><html><body><p>Maintenance</p></body></html>');
      case '/api/wrong?attempt=1': return json(401, { message: 'Invalid credentials' });
      case '/api/cf': return json(403, { message: 'Forbidden' }, { 'cf-mitigated': 'challenge' });
      case '/api/ok': return json(200, { ok: true });
      default: return html('<!DOCTYPE html><html><body><h1>Home</h1></body></html>');
    }
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  browser = await chromium.launch(chromiumLaunchOptions());
});
after(async () => {
  await browser?.close();
  app?.close();
  other?.close();
});

const ctx = { config: { accounts: { qa: { identifier: 'admin@qa.test', password: PASSWORD } } }, log: { info() {}, warn() {}, debug() {} } } as any;
async function tryLogin(prefix: string) {
  const page = await browser.newPage();
  try {
    return await login(page, { name: 'admin', baseUrl: `${base}/${prefix}`, loginPath: '/login', account: 'qa', seedRoutes: ['/'], excludePaths: [], maxPages: 5 } as any, ctx);
  } finally {
    await page.close();
  }
}

test('a wrong password: the reason names the login request, its status and what the page says', async () => {
  const why = await tryLogin('wrong');
  assert.match(why!, new RegExp(`^still on the login page after submitting; the login request POST ${base}/api/wrong answered 401 \\(page says: ".*Invalid credentials"\\)$`));
  assert.ok(!why!.includes('attempt=1'), 'the query string is left out');
  assert.ok(!why!.includes(PASSWORD), 'never the password');
});

test("a login request stopped by Cloudflare's bot check says so", async () => {
  assert.match((await tryLogin('cf'))!, /the login request POST \S+\/api\/cf answered 403, blocked by Cloudflare's bot check/);
});

test('a login request the browser refuses (CORS) is reported as unanswered', async () => {
  assert.match((await tryLogin('cors'))!, new RegExp(`the login request POST ${otherBase}/api/login got no answer \\(.+: a CORS refusal or an unreachable API\\)`));
});

test("Cloudflare's interstitial instead of the app: the reason says what to allow", async () => {
  assert.match((await tryLogin('challenge'))!, /^Cloudflare's bot check stopped the browser before the app loaded/);
});

test('a page without the form and a working login keep their results', async () => {
  assert.match((await tryLogin('nofields'))!, /^login form fields not found/);
  assert.equal(await tryLogin('ok'), undefined);
  assert.match((await login(await browser.newPage(), { name: 'x', baseUrl: base, loginPath: '/ok/login', account: 'missing' } as any, ctx))!, /account "missing" is not configured/);
});
