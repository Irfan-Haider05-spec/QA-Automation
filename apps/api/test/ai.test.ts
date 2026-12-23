/**
 * VeriQ's own AI: the model is the server's, no user needs a key; off until someone turns it on, and
 * again when the provider changes; what reaches the model holds no secret; answers have the asked
 * form; calls wait their turn; the monthly tokens and the server's budget hold, also for calls at
 * the same time; every call is in the log. The model here is a local server with the OpenAI chat API.
 */
import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { TestCaseSpecSchema } from "@qa/shared";
import { addMember, signup, startApi, type TestApi } from "./helpers.js";
import { loadConfig, ownNetwork } from "../src/config.js";
import { Vault } from "../src/lib/crypto.js";
import { aiReceiver, askAi, runAi, type AiRequest } from "../src/lib/ai.js";
import { schedulerTick } from "../src/lib/scheduler.js";
import { withContext } from "../src/db/index.js";

const KEY = "key-of-the-server-7654321ABCD", MODEL = "qwen2.5:7b-instruct-q4_K_M";
type Seen = { path: string; auth: string | undefined; body: any };
let seen: Seen[] = [], active = 0, peak = 0;
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; drop?: boolean; wait?: number };
let reply: (n: number, body: any) => Reply;
const WORKS = JSON.stringify({ works: true, message: "The connection works." });
const answer = (text = WORKS, input = 100, output = 20, finish = "stop"): Reply => ({ body: { choices: [{ message: { role: "assistant", content: text }, finish_reason: finish }], usage: { prompt_tokens: input, completion_tokens: output } }, headers: { "x-request-id": "req_1" } });
const model = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  seen.push({ path: req.url!, auth: req.headers.authorization, body });
  peak = Math.max(peak, ++active);
  const r = reply(seen.length, body);
  if (r.wait) await new Promise((d) => setTimeout(d, r.wait));
  active--;
  if (r.drop) return res.destroy();
  res.writeHead(r.status ?? 200, r.headers ?? {});
  res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
});

let api: TestApi, none: TestApi, url = "";
let o: Awaited<ReturnType<typeof signup>>;
const ai = (method: string, path = "", body?: unknown, who = o, on = api) => on.call(method, `/orgs/${who.orgId}/ai${path}`, { token: who.token, body });
const depsOf = (env: Record<string, string> = {}) => ({
  db: api.db, vault: new Vault(api.vaultKey),
  config: loadConfig({ NODE_ENV: "test", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: api.vaultKey, AI_API_URL: url, AI_MODEL: MODEL, ...env }),
});
const ask = (over: Partial<AiRequest> = {}, env: Record<string, string> = {}, who = o) => runAi(depsOf(env), { orgId: who.orgId, userId: who.userId, purpose: "test", system: "Be brief.", prompt: "Hello", ...over });
const code = (p: Promise<unknown>) => p.then(() => "sent", (e: any) => e.code as string);
const turnOn = async (who = o) => { const r = await ai("PUT", "", { enabled: true }, who); assert.equal(r.status, 200, JSON.stringify(r.body)); };
const last = async () => (await ai("GET", "/calls?limit=1")).body.calls[0];
const PAID = { AI_API_KEY: KEY, AI_PRICE_INPUT_USD: "0.06", AI_PRICE_OUTPUT_USD: "0.36" };

before(async () => {
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  api = await startApi({ AI_API_URL: `${url}/`, AI_MODEL: MODEL });
  none = await startApi();
});
beforeEach(async () => { seen = []; peak = 0; reply = () => answer(); o = await signup(api, "ai"); });
after(async () => { await api.close(); await none.close(); model.close(); });

test("off at first; turned on without any key; a server without AI says so", async () => {
  const r = await ai("GET");
  assert.deepEqual(r.body, { enabled: false, enabledAt: null, enabledBy: null, receiver: "own", receiverChanged: false, month: { tokens: 0, calls: 0, limit: 1_000_000 }, keepTextDays: 30 });
  assert.equal((await ai("POST", "/test")).body.error.code, "ai_off");
  assert.equal(seen.length, 0);
  await turnOn();
  assert.equal((await ai("GET")).body.enabled, true);
  assert.equal((await ai("PUT", "", { enabled: true, model: "x" })).status, 400);
  await ai("PUT", "", { enabled: false });
  assert.equal(await code(ask()), "ai_off");
  assert.equal(seen.length, 0);

  const n = await signup(none, "none");
  assert.equal((await ai("GET", "", undefined, n, none)).body.receiver, null);
  assert.equal((await ai("PUT", "", { enabled: true }, n, none)).status, 409);
  assert.equal((await ai("POST", "/test", undefined, n, none)).body.error.code, "ai_not_set_up");
});

test("a new provider needs a new yes", async () => {
  await turnOn();
  // The same agreement in the database, seen by a server that moved to a hosted model
  const moved = depsOf({ AI_API_URL: "https://ai.example.com/v1" });
  assert.equal(aiReceiver(moved.config), "ai.example.com");
  await assert.rejects(runAi(moved, { orgId: o.orgId, userId: null, purpose: "test", system: "", prompt: "Hi" }), /provider changed/);
  await api.db.raw("update ai_settings set receiver = 'old.example.com' where org_id = $1", [o.orgId]);
  const v = (await ai("GET")).body;
  assert.deepEqual([v.enabled, v.receiverChanged], [false, true]);
  assert.equal(await code(ask()), "ai_off");
  assert.equal(seen.length, 0);
  await turnOn();
  assert.equal(await code(ask()), "sent");
});

test("the test call goes out cleaned, in the asked form, and the log holds exactly what was sent", async () => {
  await turnOn();
  const r = await ai("POST", "/test");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.message, "The connection works.");
  const [m] = seen;
  assert.deepEqual([seen.length, m.path, m.auth, m.body.model, m.body.stream, m.body.temperature], [1, "/v1/chat/completions", undefined, MODEL, false, 0]);
  assert.deepEqual([m.body.response_format.type, m.body.response_format.json_schema.schema.required], ["json_schema", ["works", "message"]]);
  assert.ok(!/sara@example\.com|made-up-password/.test(JSON.stringify(m.body)));
  const { calls } = (await ai("GET", "/calls")).body;
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].status, calls[0].purpose, calls[0].model, calls[0].inputTokens, calls[0].outputTokens, calls[0].redactions], ["done", "test", MODEL, 100, 20, { EMAIL: 1, SECRET: 1 }]);
  assert.ok(!("sent" in calls[0]), "the list doesn't carry the texts");
  assert.ok(!/cost/i.test(JSON.stringify(calls)), "what the server pays isn't the organization's business");
  const { call } = (await ai("GET", `/calls/${calls[0].id}`)).body;
  assert.deepEqual(call.sent, { system: m.body.messages[0].content, prompt: m.body.messages[1].content });
  assert.equal(call.answer, WORKS);
  assert.deepEqual((await ai("GET")).body.month, { tokens: 120, calls: 1, limit: 1_000_000 });
});

test("an answer that doesn't fit is asked again once, with what was wrong", async () => {
  await turnOn();
  const Shape = z.object({ cases: z.array(z.object({ title: z.string() })).min(1) });
  const shaped = () => askAi(depsOf(), { orgId: o.orgId, userId: null, purpose: "test", system: "s", prompt: "p", schema: Shape });
  const good = JSON.stringify({ cases: [{ title: "Login" }] });
  reply = (n) => (n === 1 ? answer('{"cases":[{"title":5}]}') : answer("```json\n" + good + "\n```"));
  assert.deepEqual((await shaped()).value, { cases: [{ title: "Login" }] });
  assert.match(seen[1].body.messages[1].content, /^p\n\nYour last answer couldn't be used \(cases\.0\.title: /);
  assert.equal((await ai("GET")).body.month.calls, 2, "both calls are in the log");
  reply = () => answer("<think>Let me see { }</think>\n" + good);
  assert.equal((await shaped()).value.cases.length, 1);
  seen = [];
  reply = () => answer("Sure! Here are some test cases.");
  assert.equal(await code(shaped()), "ai_bad_answer");
  assert.equal(seen.length, 2);
  // Half an answer isn't asked again: it would be cut again
  seen = [];
  reply = () => answer('{"cases":[{"ti', 100, 2000, "length");
  await assert.rejects(shaped(), /too long/);
  assert.equal(seen.length, 1);
  assert.match((await last()).error, /cut off/);
  // The test-case format that agents will answer in can be given to a model as it is
  reply = () => answer(JSON.stringify({ kind: "manual", title: "Look", expected: "Fine", steps: ["Open it"] }));
  const c = await askAi(depsOf(), { orgId: o.orgId, userId: null, purpose: "test", system: "s", prompt: "p", schema: TestCaseSpecSchema });
  assert.equal(c.value.severity, "high");
});

test("secrets stored in VeriQ never reach the model, whichever project they belong to", async () => {
  await turnOn();
  const call = (method: string, path: string, body: unknown) => api.call(method, `/orgs/${o.orgId}${path}`, { token: o.token, body });
  const projectId = (await call("POST", "/projects", { name: "Shop" })).body.project.id;
  const env = (await call("POST", `/projects/${projectId}/environments`, { name: "staging", kind: "staging", apiBaseUrl: "https://api.example.com" })).body.environment;
  const c = await call("POST", `/projects/${projectId}/environments/${env.id}/credentials`, { name: "owner", role: "owner", identifier: "0300 7654321 x", secret: "blue horse" });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  await ask({ prompt: `The page says: blue horse. Account 0300 7654321 x. Key ${KEY}`, system: "blue horse" }, PAID);
  assert.equal(seen[0].auth, `Bearer ${KEY}`);
  assert.ok(!/blue horse|7654321/.test(JSON.stringify(seen[0].body)), JSON.stringify(seen[0].body));
  // A stored secret that can't be read could slip through unseen: then nothing is sent
  await api.db.raw("update credentials set secret_blob = 'broken' where org_id = $1", [o.orgId]);
  await assert.rejects(ask());
  assert.equal(seen.length, 1);
});

test("the organization's monthly tokens hold, also for calls at the same time", async () => {
  await turnOn();
  // "Be brief.Hello": 207 tokens at most, plus 1000 for the answer: 1207 a call
  const env = { AI_ORG_MONTHLY_TOKENS: "5000", AI_MAX_PARALLEL: "10" };
  reply = () => ({ ...answer(), wait: 400 });
  const results = await Promise.all(Array.from({ length: 10 }, () => code(ask({ maxOutputTokens: 1000 }, env))));
  assert.equal(results.filter((r) => r === "sent").length, 4, String(results));
  assert.equal(results.filter((r) => r === "ai_limit").length, 6);
  assert.equal(seen.length, 4);
  // Finished calls count with what they really used, so there is room again
  assert.equal((await ai("GET")).body.month.tokens, 480);
  assert.equal(await code(ask({ maxOutputTokens: 1000 }, env)), "sent");
  await api.db.raw("update ai_calls set input_tokens = 4000 where org_id = $1", [o.orgId]);
  assert.equal(await code(ask({}, env)), "ai_limit");
  // Last month's calls don't count
  await api.db.raw("update ai_calls set created_at = date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' - interval '1 second' where org_id = $1", [o.orgId]);
  assert.equal(await code(ask({}, env)), "sent");
  // A plan's own number comes first; null is no limit
  const plan = (monthlyAiTokens: number | null) => ({ ...env, BILLING_PLANS: JSON.stringify([{ id: "free", name: "Free", projects: 1, monthlyRuns: 1, monthlyHostedMinutes: 1, storageBytes: 1, retentionDays: 7, monthlyAiTokens }]) });
  assert.equal(await code(ask({}, plan(0))), "ai_limit");
  assert.equal(await code(ask({}, { ...plan(null), AI_ORG_MONTHLY_TOKENS: "0" })), "sent");
});

test("a paid model stops at the server's budget, for all organizations together", async () => {
  await turnOn();
  const b = await signup(api, "second");
  await turnOn(b);
  const env = { ...PAID, AI_PRICE_OUTPUT_USD: "500", AI_PLATFORM_BUDGET_USD: "2" };
  reply = () => answer(WORKS, 100, 2000);
  assert.equal(await code(ask({}, env)), "sent"); // $1.000006
  const [row] = await api.db.raw("select cost_micros::int as c from ai_calls where org_id = $1", [o.orgId]);
  assert.equal(row.c, 1_000_006);
  await assert.rejects(ask({}, env, b), /paused on this server/);
  assert.equal(seen.length, 1);
  // The model on the own hardware goes on
  assert.equal(await code(ask({}, {}, b)), "sent");
  await api.db.raw("update ai_calls set cost_micros = 0", []);
});

test("calls wait their turn, and one organization doesn't hold up the others", async () => {
  await turnOn();
  const b = await signup(api, "second");
  await turnOn(b);
  reply = () => ({ ...answer(), wait: 60 });
  const order: string[] = [];
  const many = Array.from({ length: 5 }, () => ask().then(() => order.push("a")));
  await new Promise((d) => setTimeout(d, 40));
  await Promise.all([...many, ask({}, {}, b).then(() => order.push("b"))]);
  assert.equal(peak, 1, "one at a time");
  assert.ok(order.indexOf("b") <= 2, String(order));
  peak = 0;
  await Promise.all(Array.from({ length: 4 }, () => ask({}, { AI_MAX_PARALLEL: "4" })));
  assert.ok(peak > 1);
  // Turned off while waiting: not sent
  seen = [];
  reply = () => ({ ...answer(), wait: 500 });
  const first = ask();
  while (!seen.length) await new Promise((d) => setTimeout(d, 5));
  const second = code(ask());
  await new Promise((d) => setTimeout(d, 200));
  await ai("PUT", "", { enabled: false });
  await first;
  assert.equal(await second, "ai_off");
  assert.equal(seen.length, 1);
});

test("a call that wasn't answered counts as the most it can use; a refused one as nothing", async () => {
  await turnOn();
  for (const [status, why] of [[401, /doesn't accept/], [404, /doesn't have the model/], [500, /has a problem/]] as const) {
    reply = () => ({ status, body: { error: { message: "secret detail" } } });
    await assert.rejects(ask(), why);
    const c = await last();
    assert.deepEqual([c.status, c.inputTokens, c.outputTokens], ["failed", 0, 0]);
    assert.ok(!JSON.stringify(c).includes("secret detail"));
  }
  reply = () => ({ drop: true });
  assert.equal(await code(ask()), "ai_unavailable");
  assert.deepEqual([(await last()).status, (await last()).outputTokens], ["unknown", 2000]);
  for (const body of ["not json", {}, { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { choices: [{ message: { content: "x" } }], usage: { prompt_tokens: -5, completion_tokens: 1 } }]) {
    reply = () => ({ body });
    assert.equal(await code(ask()), "ai_unavailable");
    assert.equal((await last()).status, "unknown");
  }
  // Ollama isn't running: nothing was sent, so nothing counts
  await assert.rejects(ask({}, { AI_API_URL: "http://127.0.0.1:9/v1" }), /can't be reached/);
  assert.deepEqual([(await last()).status, (await last()).outputTokens], ["failed", 0]);
  // The computer with the model is asleep: nothing answers the connection, and no one waits ten minutes
  const never = mock.method(http.globalAgent as any, "createConnection", () => Object.assign(new net.Socket(), { connecting: true })), started = Date.now();
  await assert.rejects(ask({}, { AI_API_URL: "http://127.0.0.1:9/v1" }), /can't be reached/);
  assert.ok(Date.now() - started > 5000, "it did wait for the connection");
  never.mock.restore();
  assert.ok(Date.now() - started < 15_000);
  assert.deepEqual([(await last()).status, (await last()).outputTokens], ["failed", 0]);
  // Busy: tried again, and logged and counted once
  seen = [];
  reply = (n) => (n < 3 ? { status: 503, headers: { "retry-after": "0" } } : answer());
  const before = (await ai("GET")).body.month.calls;
  assert.equal(await code(ask()), "sent");
  assert.deepEqual([seen.length, (await ai("GET")).body.month.calls], [3, before + 1]);
  // A server that stopped mid-call leaves a pending row: shown as unanswered
  const { id } = await last();
  await api.db.raw("update ai_calls set status = 'pending', created_at = now() - interval '12 minutes' where id = $1", [id]);
  assert.equal((await ai("GET", `/calls/${id}`)).body.call.status, "unknown");
  // Too long for the model: refused here, as the model would cut it without a word
  await assert.rejects(ask({ prompt: "x".repeat(13_000) }), /too much text/);
  assert.equal(await code(ask({ prompt: "x".repeat(13_000) }, { AI_CONTEXT_TOKENS: "32000" })), "sent");
});

test("only owners and admins; nothing of another organization; the log can't be rewritten", async () => {
  await turnOn();
  const { callId } = await ask();
  for (const role of ["developer", "viewer"] as const) {
    const m = await addMember(api, o, role);
    for (const [method, path, body] of [["GET", ""], ["PUT", "", { enabled: true }], ["POST", "/test"], ["GET", "/calls"], ["GET", `/calls/${callId}`]] as const) {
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

test("texts are deleted after 30 days; the call and its size stay", async () => {
  await turnOn();
  const old = (await ask()).callId, recent = (await ask()).callId;
  await api.db.raw("update ai_calls set created_at = now() - interval '31 days' where id = $1", [old]);
  await api.db.raw("update ai_calls set created_at = now() - interval '29 days' where id = $1", [recent]);
  await schedulerTick(api.db, { JOB_STALE_SECONDS: 180 });
  const get = async (id: string) => (await ai("GET", `/calls/${id}`)).body.call;
  assert.deepEqual([(await get(old)).sent, (await get(old)).answer, (await get(old)).inputTokens], [null, null, 100]);
  assert.ok((await get(recent)).sent && (await get(recent)).answer);
});

test("server settings that can't work, or could cost without a limit, stop the start", () => {
  const env = { NODE_ENV: "production", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: Buffer.alloc(32).toString("base64"), DATABASE_URL: "postgres://x" };
  const hosted = { AI_API_URL: "https://ai.example.com/v1", AI_MODEL: "m", AI_API_KEY: KEY };
  assert.throws(() => loadConfig({ ...env, AI_API_URL: "https://ai.example.com/v1" }), /set both/);
  assert.throws(() => loadConfig({ ...env, AI_API_URL: "http://ai.example.com/v1", AI_MODEL: "m" }), /must be https/);
  assert.throws(() => loadConfig({ ...env, ...hosted }), /AI_PRICE_INPUT_USD/);
  assert.equal(loadConfig({ ...env, ...hosted, ...PAID }).AI_PRICE_OUTPUT_USD, 0.36);
  assert.equal(loadConfig({ ...env, AI_API_URL: "http://ollama:11434/v1", AI_MODEL: "m" }).AI_CONTEXT_TOKENS, 8192);
  // As the compose files pass settings that aren't filled in
  const empty = Object.fromEntries(["URL", "MODEL", "KEY"].map((k) => [k === "MODEL" ? "AI_MODEL" : `AI_API_${k}`, ""]).concat(["CONTEXT_TOKENS", "MAX_PARALLEL", "TIMEOUT_SECONDS", "ORG_MONTHLY_TOKENS", "PRICE_INPUT_USD", "PRICE_OUTPUT_USD", "PLATFORM_BUDGET_USD"].map((k) => [`AI_${k}`, ""])));
  const c = loadConfig({ ...env, ...empty });
  assert.deepEqual([c.AI_API_URL, c.AI_MAX_PARALLEL, c.AI_TIMEOUT_SECONDS, c.AI_ORG_MONTHLY_TOKENS, c.AI_PLATFORM_BUDGET_USD], [undefined, 1, 600, 1_000_000, 20]);
  for (const own of ["localhost", "127.0.0.1", "ollama", "host.docker.internal", "10.1.2.3", "192.168.1.5", "172.20.0.3", "100.64.0.1", "100.101.102.103", "100.127.255.254", "[::1]", "[fd00::1]"]) assert.ok(ownNetwork(own), own);
  for (const other of ["ai.example.com", "8.8.8.8", "172.32.0.1", "100.63.0.1", "100.128.0.1", "100.64.evil.com", "10.evil.com", "127.0.0.1.evil.com", "[2001:db8::1]", "local.example"]) assert.ok(!ownNetwork(other), other);
});
