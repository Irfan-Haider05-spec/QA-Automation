/**
 * The only way out to an AI model. The server's settings name the model (AI_API_URL, AI_MODEL):
 * any service with the OpenAI chat API, such as Ollama on the own network or a hosted model.
 * Every call goes through runAi, which
 *  1. refuses when the server has no AI or the organization has it off,
 *  2. waits its turn: the model answers AI_MAX_PARALLEL calls at a time,
 *  3. takes secrets and personal data out of the text (@qa/shared ai-redact),
 *  4. reserves the most the call can use of the organization's monthly tokens and the server's budget,
 *  5. logs what is sent before sending it, then the answer and what it really used.
 * Anything that fails before step 5 sends nothing.
 */
import http from "node:http";
import https from "node:https";
import { z } from "zod";
import { AI_RULES, aiRedactor } from "@qa/shared";
import { type Config, ownNetwork } from "../config.js";
import { withContext, type Query } from "../db/index.js";
import { entitlement } from "./billing.js";
import type { Deps } from "./context.js";
import { ApiError } from "./http.js";

const MONTH_START = "date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'";
/** Dollars are counted in millionths: $1 per million tokens is 1 per token */
const MICROS = 1_000_000;
const MAX_WAITING = 100;
/** A server that is on accepts the connection at once; one that is asleep never does */
const CONNECT_MS = 10_000;

/** Who gets the texts: "own" when the model runs on this server's own network, else its host name; null without AI */
export function aiReceiver(config: Config): string | null {
  if (!config.AI_API_URL) return null;
  const host = new URL(config.AI_API_URL).hostname;
  return ownNetwork(host) ? "own" : host;
}

export interface AiSettingsRow { enabled: boolean; receiver: string | null; enabled_at: Date | null; enabled_by_name: string | null }
export async function loadAiSettings(q: Query): Promise<AiSettingsRow> {
  const [row] = await q<AiSettingsRow>(`select s.enabled, s.receiver, s.enabled_at, u.name as enabled_by_name from ai_settings s left join users u on u.id = s.enabled_by where s.org_id = app_org()`);
  return row ?? { enabled: false, receiver: null, enabled_at: null, enabled_by_name: null };
}
/** This month's tokens, with calls in progress at the most they can use, and the limit (null = none) */
export async function aiUsage(q: Query, config: Config) {
  const [r] = await q<{ tokens: number; calls: number }>(`select coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0)::float8 as tokens, count(*)::int as calls from ai_calls where org_id = app_org() and created_at >= ${MONTH_START}`);
  const plan = await entitlement(q, config);
  return { ...r, limit: plan.monthlyAiTokens === undefined ? config.AI_ORG_MONTHLY_TOKENS : plan.monthlyAiTokens };
}

/** Every secret VeriQ holds for the organization; one that can't be decrypted stops the call */
async function storedSecrets(q: Query, { vault }: Deps, orgId: string): Promise<string[]> {
  const out: string[] = [];
  for (const c of await q("select id, identifier, secret_blob from credentials")) {
    out.push(vault.decrypt(c.secret_blob, `${orgId}:${c.id}`));
    // An account's email or phone number, however it is written; not a plain user name such as "admin"
    if (/@|\d{6}/.test(c.identifier)) out.push(c.identifier);
  }
  for (const p of await q("select id, cloudflare_token_blob from projects where cloudflare_token_blob is not null")) out.push(vault.decrypt(p.cloudflare_token_blob, `${orgId}:cloudflare:${p.id}`));
  for (const n of await q("select id, secret_blob from notification_channels where secret_blob is not null")) {
    out.push(...Object.values(JSON.parse(vault.decrypt(n.secret_blob, `${orgId}:${n.id}`))).filter((v): v is string => typeof v === "string"));
  }
  return out;
}

/* ---------- Taking turns ---------- */
let running = 0, lastOrg = "";
const waiting: Array<{ orgId: string; go: () => void }> = [];
function next(parallel: number) {
  while (running < parallel && waiting.length) {
    // Another organization first, so one with many calls doesn't hold up the rest
    const other = waiting.findIndex((w) => w.orgId !== lastOrg);
    const [w] = waiting.splice(Math.max(0, other), 1);
    running++;
    lastOrg = w.orgId;
    w.go();
  }
}
async function takeTurn(orgId: string, { AI_MAX_PARALLEL, AI_TIMEOUT_SECONDS }: Config): Promise<() => void> {
  const busy = () => new ApiError(503, "ai_busy", "The AI is busy with other work. Try again in a few minutes.");
  if (waiting.length >= MAX_WAITING) throw busy();
  await new Promise<void>((resolve, reject) => {
    const me = { orgId, go: () => { clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { waiting.splice(waiting.indexOf(me), 1); reject(busy()); }, AI_TIMEOUT_SECONDS * 1000);
    waiting.push(me);
    next(AI_MAX_PARALLEL);
  });
  return () => { running--; next(AI_MAX_PARALLEL); };
}

/* ---------- One call ---------- */
export interface AiRequest {
  orgId: string; userId: string | null; projectId?: string;
  /** Shown in the log, for example "test" */
  purpose: string;
  system: string; prompt: string;
  maxOutputTokens?: number;
  /** A JSON Schema the answer has to match */
  format?: object;
}
export interface AiAnswer { callId: string; text: string; /** The answer hit its length limit */ cutOff: boolean }

/** Postgres can't store NUL, and half a character isn't valid text */
const clean = (s: string) => Buffer.from(s.replaceAll("\0", ""), "utf8").toString("utf8");
const OFF = "AI is off for this organization. An owner or admin can turn it on in Settings.";

export async function runAi(deps: Deps, r: AiRequest): Promise<AiAnswer> {
  const { db, config } = deps, receiver = aiReceiver(config);
  if (!receiver) throw new ApiError(409, "ai_not_set_up", "AI isn't set up on this server");
  const allowed = async (q: Query) => {
    const s = await loadAiSettings(q);
    if (!s.enabled) throw new ApiError(403, "ai_off", OFF);
    if (s.receiver !== receiver) throw new ApiError(403, "ai_off", "This server's AI provider changed. An owner or admin has to turn AI on again in Settings.");
  };
  const ctx = { orgId: r.orgId, userId: r.userId };
  await withContext(db, ctx, allowed);
  const done = await takeTurn(r.orgId, config);
  try { return await call(deps, r, allowed); } finally { done(); }
}

async function call(deps: Deps, r: AiRequest, allowed: (q: Query) => Promise<void>): Promise<AiAnswer> {
  const { db, config } = deps, ctx = { orgId: r.orgId, userId: r.userId };
  const maxTokens = Math.min(r.maxOutputTokens ?? AI_RULES.defaultAnswerTokens, Math.floor(config.AI_CONTEXT_TOKENS / 2));
  const cost = (input: number, output: number) => Math.ceil(input * (config.AI_PRICE_INPUT_USD ?? 0) + output * (config.AI_PRICE_OUTPUT_USD ?? 0));

  const { id, sent } = await withContext(db, ctx, async (q) => {
    // The lock puts the organization's calls in line, so each sees what the others reserved
    await q("select 1 from ai_settings where org_id = app_org() for update");
    await allowed(q); // it may have been turned off while this call waited
    const redactor = aiRedactor([config.AI_API_KEY ?? "", ...await storedSecrets(q, deps, r.orgId)]);
    const sent = { system: clean(redactor.redact(r.system)), prompt: clean(redactor.redact(r.prompt)) };
    // Text is about 3 bytes per token; 2 errs on the high side
    const input = Math.ceil(Buffer.byteLength(sent.system + sent.prompt) / 2) + 200;
    // Some servers cut a text that is too long without saying so
    if (input + maxTokens > config.AI_CONTEXT_TOKENS) throw new ApiError(413, "ai_too_large", "This is too much text for one AI call");

    const { tokens, limit } = await aiUsage(q, config);
    if (limit !== null && tokens + input + maxTokens > limit) throw new ApiError(402, "ai_limit", "Your organization's AI use for this month is used up. It starts again next month.");
    const most = cost(input, maxTokens);
    if (most) {
      await q("select pg_advisory_xact_lock(hashtext('ai-budget'))");
      const [s] = await q<{ micros: number }>("select qa_ai_spend()::float8 as micros");
      if (s.micros + most > config.AI_PLATFORM_BUDGET_USD * MICROS) throw new ApiError(503, "ai_budget", "AI is paused on this server until next month");
    }
    const [row] = await q<{ id: string }>(
      "insert into ai_calls (org_id, project_id, user_id, purpose, model, cost_micros, input_tokens, output_tokens, redactions, sent) values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8, $9) returning id",
      [r.projectId ?? null, r.userId, r.purpose, config.AI_MODEL, most, input, maxTokens, JSON.stringify(redactor.counts()), JSON.stringify(sent)]);
    return { id: row.id, sent };
  });

  const started = Date.now();
  /** Without `used`, what was reserved stays counted */
  const finish = (status: string, o: { error?: string; used?: { input: number; output: number }; answer?: string; requestId?: string }) =>
    withContext(db, ctx, (q) => q(
      `update ai_calls set status = $2, error = $3, cost_micros = coalesce($4::bigint, cost_micros), input_tokens = coalesce($5::int, input_tokens), output_tokens = coalesce($6::int, output_tokens), answer = $7, request_id = $8, duration_ms = $9 where id = $1`,
      [id, status, o.error?.slice(0, 500) ?? null, o.used ? cost(o.used.input, o.used.output) : null, o.used?.input ?? null, o.used?.output ?? null, o.answer ?? null, o.requestId?.slice(0, 200) ?? null, Date.now() - started]));
  const nothing = { input: 0, output: 0 };

  let res: Reply;
  try {
    res = await send(config, {
      model: config.AI_MODEL, max_tokens: maxTokens, temperature: 0, stream: false,
      messages: [{ role: "system", content: sent.system }, { role: "user", content: sent.prompt }],
      ...(r.format ? { response_format: { type: "json_schema", json_schema: { name: "answer", schema: r.format } } } : {}),
    });
  } catch (e) {
    const unreachable = ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH"].includes(codeOf(e));
    const error = unreachable ? "The AI server can't be reached" : "The AI gave no answer";
    // Without an answer it may still have worked on it: the reserved use stays
    await finish(unreachable ? "failed" : "unknown", { error, used: unreachable ? nothing : undefined });
    throw new ApiError(502, "ai_unavailable", `${error}. Try again later.`);
  }
  if (res.status !== 200) {
    const why = refusal(res.status);
    await finish("failed", { error: why, used: nothing, requestId: res.requestId });
    throw new ApiError(502, "ai_refused", why);
  }
  const parsed = AnswerSchema.safeParse(json(res.raw));
  if (!parsed.success) {
    await finish("unknown", { error: "The AI's answer couldn't be read", requestId: res.requestId });
    throw new ApiError(502, "ai_unavailable", "The AI's answer couldn't be read");
  }
  const { usage, choices: [choice] } = parsed.data, cutOff = choice.finish_reason === "length";
  // Some models write their thinking in front of the answer
  const text = (choice.message.content ?? "").replace(/^\s*<think>[\s\S]*?(?:<\/think>|$)/, "").trim();
  await finish("done", { used: { input: usage.prompt_tokens, output: usage.completion_tokens }, answer: clean(text), requestId: res.requestId, error: cutOff ? "The answer was cut off at its length limit" : undefined });
  return { callId: id, text, cutOff };
}

const count = z.number().int().min(0).max(100_000_000);
const AnswerSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }), finish_reason: z.string().nullish() })).min(1),
  usage: z.object({ prompt_tokens: count, completion_tokens: count }),
});
const json = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
const codeOf = (e: any): string => e?.code ?? e?.errors?.[0]?.code ?? "";

/** Why the model's server refused, in our words: its own message can repeat the text that was sent */
function refusal(status: number): string {
  if (status === 401 || status === 403) return "The AI server doesn't accept this VeriQ server's key";
  if (status === 402) return "The AI account has a billing problem";
  if (status === 404) return "The AI server doesn't have the model that is set up";
  if (status === 429 || status === 503) return "The AI server is busy";
  if (status >= 500) return "The AI server has a problem";
  return `The AI server refused the call (status ${status})`;
}

interface Reply { status: number; raw: string; requestId?: string; retryAfter: number }
/** Sends the call; tries again when the server was busy, which doesn't use anything */
async function send(config: Config, body: object): Promise<Reply> {
  const signal = AbortSignal.timeout(config.AI_TIMEOUT_SECONDS * 1000);
  for (let attempt = 1; ; attempt++) {
    const res = await post(`${config.AI_API_URL}/chat/completions`, config.AI_API_KEY, JSON.stringify(body), signal);
    if (![429, 503].includes(res.status) || attempt === 3) return res;
    await new Promise((done) => setTimeout(done, Math.min(res.retryAfter > 0 ? res.retryAfter * 1000 : attempt * 1000, 20_000)));
  }
}
/** Not fetch: it gives up after 5 minutes without headers, and a model on a small computer can take longer */
function post(url: string, key: string | undefined, body: string, signal: AbortSignal): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).request(url, {
      method: "POST", signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    }, async (res) => {
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of res) { if ((size += c.length) > 5_000_000) throw new Error("answer too large"); chunks.push(c); }
        resolve({ status: res.statusCode!, raw: Buffer.concat(chunks).toString("utf8"), requestId: res.headers["x-request-id"]?.toString(), retryAfter: Number(res.headers["retry-after"]) || 0 });
      } catch (e) { req.destroy(); reject(e); }
    });
    req.on("socket", (s) => {
      if (!s.connecting) return;
      const timer = setTimeout(() => req.destroy(Object.assign(new Error("no connection"), { code: "EHOSTUNREACH" })), CONNECT_MS);
      for (const event of ["connect", "close"]) s.once(event, () => clearTimeout(timer));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Asks for an answer in a fixed form. The model is held to the schema, and the answer is checked
 * against it here as well; one that doesn't fit is asked again once, with what was wrong.
 */
export async function askAi<T extends z.ZodType>(deps: Deps, r: Omit<AiRequest, "format"> & { schema: T }): Promise<{ callId: string; value: z.output<T> }> {
  const { schema, ...request } = r;
  const format = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  const bad = (why: string) => new ApiError(502, "ai_bad_answer", `The AI's answer ${why}`);
  let prompt = r.prompt;
  for (let attempt = 1; ; attempt++) {
    const a = await runAi(deps, { ...request, prompt, format });
    if (a.cutOff) throw bad("was too long");
    const checked = schema.safeParse(json(a.text.replace(/^```(?:json)?\s*|\s*```$/g, "")));
    if (checked.success) return { callId: a.callId, value: checked.data };
    if (attempt === 2) throw bad("didn't have the expected form, twice");
    const wrong = checked.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ").slice(0, 1000);
    prompt = `${r.prompt}\n\nYour last answer couldn't be used (${wrong}). Answer again, only with JSON of the asked form.`;
  }
}
