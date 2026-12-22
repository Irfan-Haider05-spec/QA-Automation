/**
 * AI controls: off until someone turns it on; nothing sent without a key or over the budget, also
 * with calls at the same time; what reaches the provider holds no secret; every call is in the
 * log; and only owners and admins see any of it. The provider here is a local server.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AI_RULES } from "@qa/shared";
import { addMember, signup, startApi, type TestApi } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Vault } from "../src/lib/crypto.js";
import { runAi, type AiRequest } from "../src/lib/ai.js";
import { schedulerTick } from "../src/lib/scheduler.js";
import { withContext } from "../src/db/index.js";

const KEY = ["sk", "ant", "api03", "own-key-of-the-org-1234567WXYZ"].join("-");
const SERVER_KEY = ["sk", "ant", "api03", "key-of-the-server-7654321ABCD"].join("-");
type Seen = { path: string; key: string; version: string; body: any };
let seen: Seen[] = [];
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; drop?: boolean; wait?: number };
let reply: (n: number) => Reply;
const answer = (input = 100, output = 20, text = "The connection works."): Reply => ({ body: { content: [{ type: "thinking", thinking: "" }, { type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: input, output_tokens: output } }, headers: { "request-id": "req_1" } });
const provider = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  seen.push({ path: req.url!, key: String(req.headers["x-api-key"]), version: String(req.headers["anthropic-version"]), body: raw ? JSON.parse(raw) : null });
  if (req.url!.startsWith("/v1/models")) {
    res.statusCode = String(req.headers["x-api-key"]).includes("revoked") ? 401 : 200;
    return res.end(JSON.stringify({ data: [{ id: String(req.headers["x-api-key"]).includes("other-models") ? "old-model" : "claude-sonnet-5-6" }] }));
  }
  const r = reply(seen.filter((s) => s.path === "/v1/messages").length);
  if (r.wait) await new Promise((d) => setTimeout(d, r.wait));
  if (r.drop) return res.destroy();
  res.writeHead(r.status ?? 200, r.headers ?? {});
  res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
});

let api: TestApi, shared: TestApi, providerUrl = "";
let o: Awaited<ReturnType<typeof signup>>;
const ai = (method: string, path = "", body?: unknown, who = o, on = api) => on.call(method, `/orgs/${who.orgId}/ai${path}`, { token: who.token, body });
const settings = (over: object = {}) => ({ enabled: true, monthlyBudgetUsd: 10, model: "claude-sonnet-5-6", ...over });
const depsOf = (a: TestApi, env: Record<string, string> = {}) => {
  const config = loadConfig({ NODE_ENV: "test", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: a.vaultKey, AI_API_URL: providerUrl, ...env });
  return { db: a.db, config, vault: new Vault(a.vaultKey) };
};
const ask = (over: Partial<AiRequest> = {}) => runAi(depsOf(api), { orgId: o.orgId, userId: o.userId, purpose: "test", system: "Be brief.", prompt: "Hello", ...over });
const code = (p: Promise<unknown>) => p.then(() => "sent", (e: any) => e.code as string);
const messages = () => seen.filter((s) => s.path === "/v1/messages");

before(async () => {
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  api = await startApi({ AI_API_URL: providerUrl });
  shared = await startApi({ AI_API_URL: providerUrl, AI_API_KEY: SERVER_KEY, AI_PLATFORM_BUDGET_USD: "1" });
});
beforeEach(async () => { seen = []; reply = () => answer(); o = await signup(api, "ai"); });
after(async () => { await api.close(); await shared.close(); provider.close(); });

test("AI is off at first, and can't be turned on without a key", async () => {
  const r = await ai("GET");
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.settings.enabled, r.body.key, r.body.platformKey, r.body.month], [false, null, false, { spentUsd: 0, calls: 0 }]);
  assert.equal((await ai("POST", "/test")).body.error.code, "ai_off");
  assert.equal((await ai("PUT", "", settings())).status, 409);
  // A key alone doesn't turn it on
  assert.equal((await ai("PUT", "/key", { key: KEY })).status, 200);
  assert.equal((await ai("POST", "/test")).body.error.code, "ai_off");
  assert.equal(messages().length, 0);
});

test("a key is checked with the provider, stored encrypted and never shown", async () => {
  assert.equal((await ai("PUT", "/key", { key: "hunter2" })).status, 400);
  assert.match((await ai("PUT", "/key", { key: `${KEY}-revoked` })).body.error.message, /doesn't accept this key/);
  assert.match((await ai("PUT", "/key", { key: `${KEY}-other-models` })).body.error.message, /can't use any/);
  assert.equal((await ai("GET")).body.key, null);
  const saved = await ai("PUT", "/key", { key: KEY });
  assert.equal(saved.body.key.hint, "WXYZ");
  assert.ok(seen.every((s) => s.path.startsWith("/v1/models")), "checking a key makes no paid call");
  assert.ok(!JSON.stringify([saved.body, (await ai("GET")).body]).includes(KEY.slice(0, 20)));
  const [row] = await api.db.raw("select key_blob from ai_settings where org_id = $1", [o.orgId]);
  assert.ok(!Buffer.from(row.key_blob, "base64").toString().includes("own-key"));
  const events = (await api.call("GET", `/orgs/${o.orgId}/audit`, { token: o.token })).body;
  assert.ok(JSON.stringify(events).includes("ai.key_set") && !JSON.stringify(events).includes("own-key"));
});

const turnOn = async (over: object = {}) => {
  assert.equal((await ai("PUT", "/key", { key: KEY })).status, 200);
  const r = await ai("PUT", "", settings(over));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  seen = [];
};

test("the test call goes out cleaned, and the log holds exactly what was sent and what it cost", async () => {
  await turnOn();
  const r = await ai("POST", "/test");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.answer, "The connection works.");
  const [m] = messages();
  assert.deepEqual([messages().length, m.key, m.version, m.body.model], [1, KEY, "2026-10-21", "claude-sonnet-5-6"]);
  assert.ok(!/sara@example\.com|made-up-password/.test(JSON.stringify(m.body)));
  const { calls } = (await ai("GET", "/calls")).body;
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].status, calls[0].purpose, calls[0].inputTokens, calls[0].outputTokens, calls[0].costUsd, calls[0].redactions], ["done", "test", 100, 20, 0.0004, { EMAIL: 1, SECRET: 1 }]);
  assert.ok(!("sent" in calls[0]), "the list doesn't carry the texts");
  const { call } = (await ai("GET", `/calls/${calls[0].id}`)).body;
  assert.deepEqual(call.sent, { system: m.body.system, prompt: m.body.messages[0].content });
  assert.deepEqual([call.answer, call.requestId], ["The connection works.", "req_1"]);
  assert.deepEqual((await ai("GET")).body.month, { spentUsd: 0.0004, calls: 1 });
});

test("secrets stored in VeriQ never reach the provider, whichever project they belong to", async () => {
  await turnOn();
  const call = (method: string, path: string, body: unknown) => api.call(method, `/orgs/${o.orgId}${path}`, { token: o.token, body });
  const projectId = (await call("POST", "/projects", { name: "Shop" })).body.project.id;
  const env = (await call("POST", `/projects/${projectId}/environments`, { name: "staging", kind: "staging", apiBaseUrl: "https://api.example.com" })).body.environment;
  const c = await call("POST", `/projects/${projectId}/environments/${env.id}/credentials`, { name: "owner", role: "owner", identifier: "0300 7654321 x", secret: "blue horse" });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  await ask({ prompt: `The page says: blue horse. Account 0300 7654321 x. Key ${KEY}`, system: "blue horse" });
  assert.ok(!/blue horse|7654321|own-key/.test(JSON.stringify(messages()[0].body)), JSON.stringify(messages()[0].body));
  // A stored secret that can't be read could slip through unseen: then nothing is sent
  await api.db.raw("update credentials set secret_blob = 'broken' where org_id = $1", [o.orgId]);
  await assert.rejects(ask());
  assert.equal(messages().length, 1);
});

test("the budget holds, also for calls at the same time", async () => {
  await turnOn({ monthlyBudgetUsd: 0 });
  assert.equal(await code(ask()), "ai_budget");
  await ai("PUT", "", settings({ monthlyBudgetUsd: 1 }));
  // Each can cost up to $0.161: six fit into $1 while none has finished
  reply = () => ({ ...answer(), wait: 400 });
  const results = await Promise.all(Array.from({ length: 10 }, () => code(ask({ maxOutputTokens: 16_000 }))));
  assert.equal(results.filter((r) => r === "sent").length, 6, String(results));
  assert.equal(results.filter((r) => r === "ai_budget").length, 4);
  assert.equal(messages().length, 6);
  // Finished calls count with what they really cost, so there is room again
  assert.equal((await ai("GET")).body.month.spentUsd, 0.0024);
  assert.equal(await code(ask({ maxOutputTokens: 16_000 })), "sent");
  // Last month's calls don't count
  await api.db.raw("update ai_calls set cost_micros = 5000000 where org_id = $1", [o.orgId]);
  assert.equal(await code(ask()), "ai_budget");
  await api.db.raw("update ai_calls set created_at = date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' - interval '1 second' where org_id = $1", [o.orgId]);
  assert.equal(await code(ask()), "sent");
});

test("a refused call costs nothing; one without an answer counts as the most it can cost", async () => {
  await turnOn();
  const last = async () => (await ai("GET", "/calls?limit=1")).body.calls[0];
  reply = () => ({ status: 401, body: { error: { message: "secret detail" } } });
  assert.equal(await code(ask()), "ai_refused");
  assert.deepEqual([(await last()).status, (await last()).costUsd, (await last()).error], ["failed", 0, "The AI provider doesn't accept the API key"]);
  reply = () => ({ drop: true });
  assert.equal(await code(ask()), "ai_unavailable");
  assert.equal((await last()).status, "unknown");
  assert.ok((await last()).costUsd > 0.04);
  for (const body of ["not json", { content: [], usage: {} }, { content: [], usage: { input_tokens: -5, output_tokens: 1 } }]) {
    reply = () => ({ body });
    assert.equal(await code(ask()), "ai_unavailable");
    assert.equal((await last()).status, "unknown");
  }
  // Busy: tried again, and logged and charged once
  seen = [];
  reply = (n) => (n < 3 ? { status: 529, headers: { "retry-after": "0" } } : answer());
  assert.equal(await code(ask()), "sent");
  assert.equal(messages().length, 3);
  assert.equal((await last()).costUsd, 0.0004);
  // A server that stopped mid-call leaves a pending row: shown as unanswered
  await api.db.raw("update ai_calls set status = 'pending', created_at = now() - interval '20 minutes' where id = $1", [(await last()).id]);
  assert.ok((await ai("GET", "/calls")).body.calls.some((c: any) => c.costUsd === 0.0004 && c.status === "unknown"));
});

test("turning AI off or removing the key stops calls at once", async () => {
  await turnOn();
  await ai("PUT", "", settings({ enabled: false }));
  assert.equal(await code(ask()), "ai_off");
  await ai("PUT", "", settings());
  assert.deepEqual((await ai("DELETE", "/key")).body.settings.enabled, false);
  assert.equal(await code(ask()), "ai_off");
  assert.equal((await ai("DELETE", "/key")).status, 404);
  assert.equal(messages().length, 0);
  await assert.rejects(ask({ prompt: "x".repeat(AI_RULES.maxPromptChars + 1) }), /too much text/);
});

test("the server's own key has one budget for all organizations, and is never used silently", async () => {
  const a = await signup(shared, "one"), b = await signup(shared, "two");
  const as = (who: typeof a) => runAi(depsOf(shared, { AI_API_KEY: SERVER_KEY, AI_PLATFORM_BUDGET_USD: "1" }), { orgId: who.orgId, userId: who.userId, purpose: "test", system: "", prompt: "Hi", maxOutputTokens: 4000 });
  assert.equal((await ai("GET", "", undefined, a, shared)).body.platformKey, true);
  assert.equal(await code(as(a)), "ai_off");
  for (const who of [a, b]) assert.equal((await ai("PUT", "", settings({ monthlyBudgetUsd: 500 }), who, shared)).status, 200);
  reply = () => answer(100, 97_000);
  await as(a);
  assert.equal(messages()[0].key, SERVER_KEY);
  await assert.rejects(as(b), /shared AI budget/);
  // With a key of its own, an organization isn't bound by it; taking that key away turns AI off
  assert.equal((await ai("PUT", "/key", { key: KEY }, b, shared)).status, 200);
  await as(b);
  assert.equal(messages().at(-1)!.key, KEY);
  assert.equal((await ai("DELETE", "/key", undefined, b, shared)).body.settings.enabled, false);
});

test("only owners and admins; nothing of another organization; the log can't be rewritten", async () => {
  await turnOn();
  const { callId } = await ask();
  for (const role of ["developer", "viewer"] as const) {
    const m = await addMember(api, o, role);
    for (const [method, path, body] of [["GET", ""], ["PUT", "", settings()], ["PUT", "/key", { key: KEY }], ["DELETE", "/key"], ["POST", "/test"], ["GET", "/calls"], ["GET", `/calls/${callId}`]] as const) {
      assert.equal((await ai(method, path, body, { ...o, token: m.token })).status, 403, `${role} ${method} ${path}`);
    }
  }
  const other = await signup(api, "other");
  assert.equal((await ai("GET", "", undefined, { ...o, token: other.token })).status, 404);
  assert.equal((await ai("GET", `/calls/${callId}`, undefined, other)).status, 404);
  const attempt = (sql: string) => withContext(api.db, { orgId: o.orgId }, (q) => q(sql)).then(() => "allowed", (e: any) => e.message as string);
  for (const sql of [`update ai_calls set sent = '{}'`, `update ai_calls set redactions = '{}'`, "update ai_calls set created_at = now() - interval '1 year'", "delete from ai_calls"]) assert.match(await attempt(sql), /permission denied/, sql);
  assert.equal((await api.call("DELETE", `/orgs/${o.orgId}`, { token: o.token })).status, 204);
  assert.equal((await api.db.raw("select 1 from ai_calls where id = $1", [callId])).length, 0);
});

test("texts are deleted after 30 days; the call and its cost stay", async () => {
  await turnOn();
  const old = (await ask()).callId, recent = (await ask()).callId;
  await api.db.raw("update ai_calls set created_at = now() - interval '31 days' where id = $1", [old]);
  await api.db.raw("update ai_calls set created_at = now() - interval '29 days' where id = $1", [recent]);
  await schedulerTick(api.db, { JOB_STALE_SECONDS: 180 });
  const get = async (id: string) => (await ai("GET", `/calls/${id}`)).body.call;
  assert.deepEqual([(await get(old)).sent, (await get(old)).answer, (await get(old)).costUsd], [null, null, 0.0004]);
  assert.ok((await get(recent)).sent && (await get(recent)).answer);
});

test("in production the provider's address must be https", () => {
  const env = { NODE_ENV: "production", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: Buffer.alloc(32).toString("base64"), DATABASE_URL: "postgres://x" };
  assert.throws(() => loadConfig({ ...env, AI_API_URL: "http://ai.internal" }), /AI_API_URL/);
  assert.equal(loadConfig({ ...env, AI_API_KEY: "", AI_PLATFORM_BUDGET_USD: "" }).AI_API_KEY, undefined);
});
