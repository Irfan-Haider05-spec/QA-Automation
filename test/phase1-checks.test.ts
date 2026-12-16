/**
 * Cold starts, API error answers, caching and CDN, search-box debouncing and error states,
 * each against fixture apps that do it right and ones that don't.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/core/config.js";
import type { RunContext } from "../src/core/context.js";
import { HttpClient } from "../src/core/http.js";
import { applyReadiness } from "../src/core/readiness.js";
import { runPlugins } from "../src/core/runner.js";
import type { QaPlugin, RouteInfo } from "../src/core/types.js";
import { coldStartPlugin, platformOf, serverMs, timedGet } from "../src/plugins/cold-start.js";
import { errorPagesPlugin, leakIn } from "../src/plugins/error-pages.js";
import { cacheHit, cachePolicy, cdnOf, fingerprinted, judge, siteOf, webCachingPlugin, type Asset } from "../src/plugins/web-caching.js";
import { prefixesSent, webDebouncePlugin } from "../src/plugins/web-debounce.js";
import { webErrorStatesPlugin } from "../src/plugins/web-error-states.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriq-phase1-"));
let base: RunContext, url = "", extUrl = "";
let coldPending = true, repeatHits = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A non-loopback address of this machine: the caching check skips 127.0.0.1 (an app running in CI) */
const external = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;

const page = (body: string, head = "") => `<!doctype html><html><head><title>Fixture</title>${head}</head><body>${body}</body></html>`;
const NAV = '<nav><a href="/">Home</a> <a href="/other">Other</a></nav>';
const pages: Record<string, string> = {
  // Search boxes
  "/search-eager": page(`${NAV}<input type="search" placeholder="Search customers"><ul id="r"></ul><script>
    document.querySelector("input").addEventListener("input", (e) => fetch("/api/search?q=" + encodeURIComponent(e.target.value)));</script>`),
  "/search-debounced": page(`${NAV}<input type="search" placeholder="Search customers"><script>
    let t; document.querySelector("input").addEventListener("input", (e) => { clearTimeout(t); t = setTimeout(() => fetch("/api/search?q=" + encodeURIComponent(e.target.value)), 350); });</script>`),
  "/search-local": page(`${NAV}<input placeholder="Filter rows"><ul><li>a</li></ul><script>
    document.querySelector("input").addEventListener("input", (e) => { for (const li of document.querySelectorAll("li")) li.hidden = !li.textContent.includes(e.target.value); });</script>`),
  "/no-search": page(`${NAV}<p>No search here</p>`),
  // Error states: each loads /api/data and handles a failure its own way
  "/robust": page(`${NAV}<main id="m">Loading…</main><script>
    fetch("/api/data").then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then((d) => { m.textContent = "Orders: " + d.n; }).catch(() => { m.innerHTML = '<div role="alert">Couldn\\'t load your orders. <button>Try again</button></div>'; });</script>`),
  "/fragile": page(`${NAV}<main id="m">Loading…</main><script>
    fetch("/api/data").then((r) => r.json()).then((d) => { if (!d.n) { document.body.innerHTML = ""; throw new TypeError("Cannot read properties of undefined (reading 'n')"); } m.textContent = "Orders: " + d.n; })
      .catch(() => { document.body.innerHTML = ""; });</script>`),
  "/silent": page(`${NAV}<main id="m">Loading…</main><script>
    fetch("/api/data").then((r) => r.json()).then((d) => { m.textContent = "Orders: " + (d.n ?? 0); }).catch(() => { m.textContent = "Orders: 0"; });</script>`),
  "/storm": page(`${NAV}<main id="m">Loading…</main><script>
    function load() { fetch("/api/data").then((r) => { if (!r.ok) throw 0; return r.json(); }).then((d) => { m.textContent = "Orders: " + d.n; }).catch(() => { m.textContent = "Couldn't load, retrying"; setTimeout(load, 100); }); } load();</script>`),
  "/logout": page(`${NAV}<main id="m">Loading…</main><script>
    fetch("/api/data").then((r) => { if (!r.ok) { location.href = "/login"; return; } return r.json().then((d) => { m.textContent = "Orders: " + d.n; }); }).catch(() => { location.href = "/login"; });</script>`),
  "/login": page("<h1>Log in</h1>"),
  // Caching
  "/cached": page(`${NAV}<p>Shop</p>`, '<script src="/assets/index-Ab12Cd34ef.js"></script><link rel="stylesheet" href="/app.css">'),
  "/cached-good": page(`${NAV}<p>Shop</p>`, '<script src="/assets/main-9fK2xQ7aZ1.js"></script><link rel="stylesheet" href="/assets/style-7Hn3pQ2wXy.css">'),
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url!, "http://x");
  const send = (status: number, type: string, body: string, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": type, ...headers }); res.end(body); };
  // ── API for cold starts and error answers ──
  if (u.pathname === "/cold/health") { if (coldPending) { coldPending = false; await sleep(1600); } return send(200, "application/json", '{"ok":true}', { "x-vercel-id": "fra1::abc" }); }
  if (u.pathname === "/warm/health") return send(200, "application/json", '{"ok":true}');
  if (u.pathname.startsWith("/good/")) {
    if (u.pathname === "/good/health") return send(200, "application/json", '{"ok":true}');
    let body = ""; for await (const c of req) body += c;
    if (body) { try { JSON.parse(body); } catch { return send(400, "application/json", '{"message":"Invalid JSON"}'); } }
    if (/^\/good\/api\/items\/[^/]+$/.test(u.pathname)) return send(400, "application/json", '{"message":"Invalid id"}');
    return send(404, "application/json", '{"message":"Not found"}');
  }
  if (u.pathname.startsWith("/bad/")) {
    if (u.pathname === "/bad/health") return send(200, "application/json", '{"ok":true}');
    let body = ""; for await (const c of req) body += c;
    if (body) return send(500, "text/html", "<pre>SyntaxError: Unexpected end of JSON input<br> &nbsp; &nbsp;at JSON.parse (&lt;anonymous&gt;)<br>\n    at parse (/app/node_modules/body-parser/lib/types/json.js:89:19)</pre>");
    if (/^\/bad\/api\/items\/[^/]+$/.test(u.pathname)) return send(500, "application/json", JSON.stringify({ message: 'CastError: Cast to ObjectId failed for value "veriq-not-an-id" (type string) at path "_id"' }));
    return send(404, "text/html", "<pre>Cannot GET " + u.pathname + "</pre>");
  }
  // ── Dashboards ──
  if (u.pathname === "/api/search") return send(200, "application/json", "[]");
  if (u.pathname === "/api/data") return send(200, "application/json", '{"n":3}');
  if (u.pathname === "/assets/index-Ab12Cd34ef.js") return send(200, "application/javascript", "/*x*/" + "var a=1;".repeat(400), { "cache-control": "public, max-age=60", "cf-cache-status": (repeatHits.set(u.pathname, (repeatHits.get(u.pathname) ?? 0) + 1), "DYNAMIC") });
  if (u.pathname === "/app.css") return send(200, "text/css", "body{margin:0}", { "cache-control": "public, max-age=604800", "cf-cache-status": "HIT" });
  if (u.pathname.startsWith("/assets/")) return send(200, u.pathname.endsWith(".css") ? "text/css" : "application/javascript", "x", { "cache-control": "public, max-age=31536000, immutable", "cf-cache-status": "HIT", "content-encoding": "identity" });
  const html = pages[u.pathname];
  if (html) return send(200, "text/html", html, { "cache-control": u.pathname === "/cached" ? "public, max-age=86400" : "no-cache", ...(u.pathname.startsWith("/cached") ? { "cf-ray": "1-FRA" } : {}) });
  // Missing pages: a good app answers a clear 404; the blank app answers an empty 200
  if (u.pathname.startsWith("/blank-app/")) return send(200, "text/html", page(""));
  return send(404, "text/html", page('<h1>Page not found</h1><p>This page doesn\'t exist.</p><a href="/">Back to the start</a>'));
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  const port = (server.address() as AddressInfo).port;
  url = `http://127.0.0.1:${port}`;
  if (external) extUrl = `http://${external}:${port}`;
  const { config } = await loadConfig("test/fixture.config.ts", {});
  base = { config, configDir: dir, outDir: dir, suite: "local", routes: [], targetRoutes: [], selectedPlugins: [], changedFiles: null, updateVisual: false, log: { info() {}, warn() {}, debug() {} } };
});
after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); fs.rmSync(dir, { recursive: true, force: true }); });

const web = (apps: Array<{ name: string; baseUrl?: string; seed: string[] }>, settings: Record<string, unknown> = {}): RunContext => ({
  ...base, config: { ...base.config, target: { ...base.config.target, baseUrl: undefined }, pluginSettings: settings, accounts: {},
    web: { ...base.config.web, apps: apps.map((a) => ({ name: a.name, baseUrl: a.baseUrl ?? url, loginPath: "/login", account: "", seedRoutes: a.seed, excludePaths: [], maxPages: 5 })) } },
} as unknown as RunContext);
const run = async (p: QaPlugin, ctx: RunContext) => (await runPlugins([p], ctx))[0];

// ── Cold starts ──

test("cold-start: a first request much slower than the next ones is a cold start; set-up time isn't counted", async () => {
  const api = (prefix: string) => ({ ...base, config: { ...base.config, web: { ...base.config.web, apps: [] }, target: { ...base.config.target, baseUrl: url + prefix },
    backend: { ...base.config.backend, healthPath: "/health" }, pluginSettings: { "cold-start": { maxColdMs: 1000, minPenaltyMs: 800, warmSamples: 3 } } } } as unknown as RunContext);
  const cold = await run(coldStartPlugin, api("/cold"));
  assert.equal(cold.status, "failed", JSON.stringify(cold));
  const f = cold.findings[0];
  assert.match(f.title, /^The first request takes 1\.[5-9] s; the next ones \d+ ms$/);
  assert.equal(f.severity, "medium");
  assert.match(f.detail!, /Hosting: Vercel/);
  assert.match(f.remediation!, /warm on Vercel/);
  assert.deepEqual(f.readiness, ["cold-starts"]);
  assert.equal(cold.readiness?.["cold-starts"], 1);

  const warm = await run(coldStartPlugin, api("/warm"));
  assert.equal(warm.status, "passed");
  assert.equal(warm.readiness?.["cold-starts"], 1, "a measured warm start is evidence");
  const none = await run(coldStartPlugin, { ...api(""), config: { ...api("").config, target: { ...base.config.target, baseUrl: "http://127.0.0.1:1" } } } as RunContext);
  assert.equal(none.status, "skipped", "no answer: nothing measured, no evidence");
  assert.equal(none.readiness, undefined);
});

test("cold-start: timing parts and hosting hints", async () => {
  const t = await timedGet(`${url}/warm/health`, 5000);
  assert.equal(t.status, 200);
  assert.ok(t.ttfbMs >= serverMs(t) && serverMs(t) >= 0);
  assert.equal(serverMs({ dnsMs: 100, connectMs: 50, tlsMs: 200, ttfbMs: 900, totalMs: 950, headers: {} }), 550);
  assert.equal(platformOf({ "fly-request-id": "x" }), "Fly.io");
  assert.equal(platformOf({ server: "Google Frontend" }), "Google Cloud Run / App Engine");
  assert.equal(platformOf({ via: "1.1 vegur" }), "Heroku");
  assert.equal(platformOf({ server: "nginx" }), null);
  assert.equal((await timedGet("http://127.0.0.1:1/", 2000)).error !== undefined, true);
});

test("the runner times cold starts before any other check touches the app", async () => {
  const order: string[] = [];
  const mk = (name: string, layer: QaPlugin["layer"]): QaPlugin => ({ name, layer, description: "", async run() { order.push(name); return []; } });
  await runPlugins([mk("api-smoke", "api"), mk("web-crawl", "web"), mk("cold-start", "perf"), mk("health-cors", "api")], base);
  assert.deepEqual(order, ["cold-start", "api-smoke", "health-cors", "web-crawl"]);
});

// ── API error answers ──

const route = (method: RouteInfo["method"], p: string): RouteInfo => ({ method, path: p, apiPath: p, module: "items", authRequired: false, roles: [], multipart: false, middlewares: [], source: { file: "x", line: 1 }, order: 0, routerFile: "x" });
const apiCtx = (prefix: string, mutations = false) => {
  const config = { ...base.config, allowMutations: mutations, accounts: {}, target: { ...base.config.target, baseUrl: url + prefix }, backend: { ...base.config.backend, none: false, apiPrefix: "/api", healthPath: "/health" } };
  return { ...base, config, routes: [route("GET", "/api/items/:id"), route("POST", "/api/items")], http: new HttpClient(url + prefix, 60_000, 5000) } as unknown as RunContext;
};

test("error-pages: a well-behaved API passes; crashes, stack traces and HTML errors are found", async () => {
  const good = await run(errorPagesPlugin, apiCtx("/good", true));
  assert.equal(good.status, "passed", JSON.stringify(good.findings));
  assert.equal(good.cases!.filter((c) => c.status === "passed").length, 4);
  assert.equal(good.readiness?.["error-pages"], 4);

  const bad = await run(errorPagesPlugin, apiCtx("/bad", true));
  const titles = bad.findings.map((f) => `${f.severity} ${f.title}`).sort();
  assert.deepEqual(titles, [
    "high A body that isn't valid JSON crashes the API with a server error",
    "high A body that isn't valid JSON crashes this route with a server error",
    "high An error answer shows a Node.js stack trace",
    "high An error answer shows a Node.js stack trace",
    "high An error answer shows an ORM or database error",
    "high An id in the wrong format crashes this route with a server error",
    "low A missing route answers HTML instead of JSON",
  ]);
  assert.ok(bad.findings.every((f) => f.readiness?.includes("error-pages")));
  assert.ok(bad.findings.filter((f) => /stack trace|database/.test(f.title)).every((f) => f.cwe?.includes("CWE-209")));

  // Without mutations allowed, a real write route is never sent the malformed body
  const safe = await run(errorPagesPlugin, apiCtx("/bad", false));
  assert.ok(!safe.findings.some((f) => /this route/.test(f.title) && /JSON/.test(f.title)));
  assert.equal(safe.cases!.length, 3);
});

test("error-pages: stack traces and debug output across languages are recognised; ordinary messages are not", () => {
  const leaks: Array<[string, string]> = [
    ["Error: boom\n    at Object.<anonymous> (/srv/app/index.js:10:5)", "a Node.js stack trace"],
    ['Traceback (most recent call last):\n  File "/app/views.py", line 12, in get', "a Python traceback"],
    ["Fatal error: Uncaught Exception in /var/www/html/index.php on line 7", "a PHP error with file and line"],
    ["Whoops, looks like something went wrong.", "Laravel/Symfony debug output"],
    ["You're seeing this error because you have <code>DEBUG = True</code>", "the Django debug page"],
    ["java.lang.NullPointerException\n\tat org.springframework.web.Foo(Foo.java:1)", "a Java stack trace"],
    ["SQLSTATE[42S22]: Column not found", "a database error"],
    ["ERROR: syntax error at or near \"FROM\"", "a database error"],
    ["MongoServerError: E11000 duplicate key", "an ORM or database error"],
    ["goroutine 1 [running]:", "a Go panic"],
  ];
  for (const [body, what] of leaks) assert.equal(leakIn(body), what, body);
  for (const ok of ['{"message":"Not found"}', "Something went wrong. Please try again.", "Invalid id", "at least 8 characters"]) assert.equal(leakIn(ok), null, ok);
});

// ── Caching and CDN ──

test("web-caching: versioned names, cache policies, CDNs and cache hits are read correctly", () => {
  for (const u of ["https://x.io/assets/index-Ab12Cd34.js", "https://x.io/static/js/main.3f9a1c2b.chunk.js", "https://x.io/_next/static/chunks/8c1e2f9a0b3d4e5f.js", "https://x.io/app.js?v=8c1e2f9"]) assert.equal(fingerprinted(u), true, u);
  for (const u of ["https://x.io/app.js", "https://x.io/main.css", "https://x.io/logo.png", "https://x.io/vendor-bundle.js", "https://x.io/app.js?v=2"]) assert.equal(fingerprinted(u), false, u);
  assert.deepEqual(cachePolicy("public, max-age=31536000, immutable"), { maxAge: 31536000, sMaxAge: null, immutable: true, noCache: false, noStore: false, priv: false });
  assert.equal(cachePolicy("no-cache").noCache, true);
  assert.equal(cachePolicy("max-age=0, must-revalidate").noCache, true);
  assert.equal(cachePolicy("max-age=600, must-revalidate").noCache, false);
  assert.equal(cdnOf({ "cf-cache-status": "HIT" }), "Cloudflare");
  assert.equal(cdnOf({ "x-amz-cf-id": "abc" }), "CloudFront");
  assert.equal(cdnOf({ server: "nginx" }), null);
  assert.equal(cacheHit({ "cf-cache-status": "DYNAMIC" }), "miss");
  assert.equal(cacheHit({ "x-cache": "Hit from cloudfront" }), "hit");
  assert.equal(cacheHit({ age: "120" }), "hit");
  assert.equal(siteOf("app.shop.co.uk"), "shop.co.uk");
  assert.equal(siteOf("admin.rewaldo.com"), "rewaldo.com");
});

test("web-caching: the rules find short caching of versioned files, cached HTML, unversioned code, raw text, no CDN and CDN misses", () => {
  const a = (url: string, cc: string | undefined, extra: Partial<Asset> & { h?: Record<string, string> } = {}): Asset =>
    ({ url, type: extra.type ?? "script", status: 200, bytes: extra.bytes ?? 500, headers: { ...(cc ? { "cache-control": cc } : {}), ...extra.h } });
  const good = judge("admin", [a("https://a.io/", "no-cache", { type: "document", h: { "cf-ray": "1", "content-encoding": "br" }, bytes: 4000 })],
    [a("https://a.io/assets/index-Ab12Cd34.js", "public, max-age=31536000, immutable", { h: { "cf-cache-status": "HIT", "content-encoding": "br" }, bytes: 90_000 })],
    new Map([["https://a.io/assets/index-Ab12Cd34.js", { "cf-cache-status": "HIT" }]]));
  assert.deepEqual(good.findings, []);
  assert.ok(good.cases.every((c) => c.status === "passed"));
  assert.equal(good.stats["admin CDN"], "Cloudflare");

  const bad = judge("admin", [a("https://a.io/", "public, max-age=86400", { type: "document", bytes: 5000 })],
    [a("https://a.io/assets/index-Ab12Cd34.js", "max-age=60", { bytes: 300_000, h: { "set-cookie": "sid=1" } }), a("https://a.io/app.js", "max-age=604800", { bytes: 400 })],
    new Map());
  assert.deepEqual(bad.findings.map((f) => `${f.severity} ${f.title}`), [
    "medium 1 of 1 versioned file(s) are cached for less than 30 days",
    "medium 1 script or style file(s) without a version in the name are cached for 7 day(s)",
    "medium The page HTML is cached for 1 day(s)",
    "medium 2 text file(s) are sent uncompressed (298 KB)",
    "low The static files are not served through a CDN",
    "low 1 static file(s) set cookies",
  ]);
  const miss = judge("admin", [], [a("https://a.io/assets/index-Ab12Cd34.js", "public, max-age=31536000", { h: { "cf-cache-status": "DYNAMIC", "content-encoding": "gzip" } })],
    new Map([["https://a.io/assets/index-Ab12Cd34.js", { "cf-cache-status": "DYNAMIC" }]]));
  assert.match(miss.findings[0].title, /^Cloudflare doesn't keep the versioned files: 1 of 1 missed/);
  assert.match(miss.findings[0].detail!, /DYNAMIC/);
});

test("web-caching: in a real browser, an app's own files are read; an app on this machine is skipped", { skip: !external && "no non-loopback address on this machine" }, async () => {
  const res = await run(webCachingPlugin, web([{ name: "shop", baseUrl: extUrl, seed: ["/cached"] }]));
  const titles = res.findings.map((f) => f.title);
  assert.ok(titles.includes("1 of 1 versioned file(s) are cached for less than 30 days"), titles.join("\n"));
  assert.ok(titles.includes("1 script or style file(s) without a version in the name are cached for 7 day(s)"), titles.join("\n"));
  assert.ok(titles.includes("The page HTML is cached for 1 day(s)"), titles.join("\n"));
  assert.ok(titles.some((t) => t.startsWith("Cloudflare doesn't keep the versioned files")), titles.join("\n"));
  assert.ok(repeatHits.get("/assets/index-Ab12Cd34ef.js")! >= 2, "the versioned file was asked for again");
  assert.ok(res.findings.every((f) => f.readiness?.includes("cdn")));
  const good = await run(webCachingPlugin, web([{ name: "shop", baseUrl: extUrl, seed: ["/cached-good"] }]));
  assert.equal(good.status, "passed", good.findings.map((f) => f.title).join("\n"));
  assert.equal(good.readiness?.cdn, good.cases!.length);

  const local = await run(webCachingPlugin, web([{ name: "shop", seed: ["/cached"] }]));
  assert.equal(local.status, "skipped");
  assert.match(local.reason!, /run on this machine/);
});

// ── Debouncing ──

test("web-debounce: a request per key press is found; a debounced box and in-page filtering pass", async () => {
  assert.deepEqual(prefixesSent([{ url: "/api/s?q=ve", body: "", aborted: false }, { url: "/api/s?q=ver", body: "", aborted: false }, { url: "/x", body: '{"variables":{"term":"veriqtest"}}', aborted: true }]), ["ve", "ver", "veriqtest"]);
  assert.deepEqual(prefixesSent([{ url: "/api/v1/events?page=2", body: "", aborted: false }, { url: "/api/verify", body: "level=veriqtestx", aborted: false }]), [], "paths and other values are not the search");
  const eager = await run(webDebouncePlugin, web([{ name: "crm", seed: ["/search-eager"] }]));
  assert.equal(eager.status, "failed");
  assert.match(eager.findings[0].title, /^The search box sends a request for almost every key press \((8|9) for 9 keys\)$/);
  assert.equal(eager.findings[0].severity, "medium");
  assert.equal(eager.findings[0].target, 'crm /search-eager "Search customers"');
  assert.deepEqual(eager.findings[0].readiness, ["debouncing"]);

  const calm = await run(webDebouncePlugin, web([{ name: "crm", seed: ["/search-debounced", "/search-local"] }]));
  assert.equal(calm.status, "passed", calm.findings.map((f) => f.title).join("\n"));
  assert.deepEqual(calm.cases!.map((c) => c.name.replace(/^crm /, "")), ['/search-debounced "Search customers": 1 request(s) for 9 key presses', '/search-local "Filter rows": filters in the page']);
  assert.equal(calm.readiness?.debouncing, 2);

  const none = await run(webDebouncePlugin, web([{ name: "crm", seed: ["/no-search"] }]));
  assert.equal(none.status, "skipped", "no search box: nothing tested, no evidence");
  assert.equal(none.readiness, undefined);
});

// ── Error states ──

test("web-error-states: pages that survive API failures pass; blank pages, silent failures, retry storms and logouts are found", async () => {
  const res = await run(webErrorStatesPlugin, web([{ name: "app", seed: ["/robust", "/fragile", "/silent", "/storm"] }]));
  const by = (p: string) => res.findings.filter((f) => f.target === `app ${p}`).map((f) => f.title);
  assert.deepEqual(by("/robust"), [], "shows an error and keeps the navigation, for a 500 and for no connection");
  assert.deepEqual(by("/fragile"), ["When every API call answers 500, the whole page goes blank"]);
  assert.deepEqual(by("/silent"), ["When every API call answers 500, the page doesn't say anything failed"]);
  assert.ok(by("/storm").some((t) => /^When every API call answers 500, the page retries without pause \(\d+ calls in 6 s\)$/.test(t)), by("/storm").join("\n"));
  assert.ok(res.cases!.some((c) => c.name === "app /robust: the API can't be reached" && c.status === "passed"), "the first page is also tried without a connection");
  assert.deepEqual(res.findings.filter((f) => f.target === "app missing page"), [], "the fixture answers a clear 404 with a link back");
  assert.equal(res.readiness?.["error-boundaries"], res.cases!.length);
  assert.equal(res.readiness?.["error-pages"], res.cases!.length);
  assert.ok(res.findings.every((f) => f.readiness?.[0] === "error-boundaries"));

  const logout = await run(webErrorStatesPlugin, web([{ name: "app", seed: ["/logout"] }]));
  assert.deepEqual(logout.findings.filter((f) => f.target === "app /logout").map((f) => f.title), ["When every API call answers 500, the page logs the user out", "When the API can't be reached, the page logs the user out"]);
});

test("web-error-states: a blank missing page is found and counts for friendly error pages", async () => {
  const res = await run(webErrorStatesPlugin, web([{ name: "blank", baseUrl: `${url}/blank-app`, seed: ["/no-search"] }]));
  const missing = res.findings.find((f) => f.target === "blank missing page");
  assert.ok(missing, res.findings.map((f) => f.title).join("\n"));
  assert.equal(missing!.title, "A missing page is blank");
  // An app under a folder: the not-found page is judged, not taken for a redirect
  const folder = await run(webErrorStatesPlugin, web([{ name: "shop", baseUrl: `${url}/shop`, seed: ["/no-search"] }]));
  assert.ok(folder.cases!.some((c) => /^shop: a missing page \(HTTP 404\)$/.test(c.name) && c.status === "passed"), JSON.stringify(folder.cases));
  assert.deepEqual(missing!.readiness, ["error-pages"]);
});

test("a dashboard login that fails says nothing about an item: the check is skipped, not verified", () => {
  const r = applyReadiness({ plugin: "web-debounce", status: "failed", durationMs: 1, findings: [{ plugin: "web-debounce", severity: "high", category: "env", target: "app login", title: "Could not log in to the app dashboard: wrong password" }] }, {});
  assert.equal(r.findings[0].readiness, undefined);
});
