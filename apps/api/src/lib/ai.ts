/**
 * The only way out to an AI provider. Every call goes through runAi, which
 *  1. refuses when the organization has AI off, no key, or no budget left,
 *  2. takes secrets and personal data out of the text (@qa/shared ai-redact),
 *  3. reserves the most the call can cost, so calls at the same time can't overrun the budget,
 *  4. logs what is sent before sending it, then the answer and the real cost.
 * Anything that fails before step 4 sends nothing.
 */
import { AI_MODELS, AI_RULES, aiCostMicros, aiRedactor, DEFAULT_AI_MODEL, MICROS } from "@qa/shared";
import { readBoundedText } from "@qa/shared/http";
import { withContext, type Query } from "../db/index.js";
import type { Deps } from "./context.js";
import { ApiError, badRequest } from "./http.js";

/** Calls left pending this long had their server stopped: no answer will come */
export const PENDING_MINUTES = 15;
const TIMEOUT_MS = 5 * 60_000;
const API_VERSION = "2026-10-21";
const MONTH_START = "date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'";

export interface AiSettingsRow { enabled: boolean; monthly_budget_usd: number; model: string; key_blob: string | null; key_hint: string | null; key_set_at: Date | null; enabled_at: Date | null; enabled_by_name: string | null }
export async function loadAiSettings(q: Query): Promise<AiSettingsRow> {
  const [row] = await q<AiSettingsRow>(`select s.*, u.name as enabled_by_name from ai_settings s left join users u on u.id = s.enabled_by where s.org_id = app_org()`);
  return row ?? { enabled: false, monthly_budget_usd: AI_RULES.defaultBudgetUsd, model: DEFAULT_AI_MODEL, key_blob: null, key_hint: null, key_set_at: null, enabled_at: null, enabled_by_name: null };
}
/** This month's spending in micro-dollars, with calls in progress at the most they can cost */
export async function aiSpend(q: Query) {
  const [r] = await q<{ micros: number; calls: number }>(`select coalesce(sum(cost_micros), 0)::float8 as micros, count(*)::int as calls from ai_calls where org_id = app_org() and created_at >= ${MONTH_START}`);
  return r;
}
export const aiKeyAad = (orgId: string) => `${orgId}:ai-key`;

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

export interface AiRequest {
  orgId: string; userId: string | null; projectId?: string;
  /** Shown in the log, for example "test" */
  purpose: string;
  system: string; prompt: string;
  maxOutputTokens?: number;
  effort?: "low" | "medium" | "high";
}
export interface AiAnswer { callId: string; text: string; stopReason: string; costUsd: number }

/** Postgres can't store NUL, and half a character isn't valid text */
const clean = (s: string) => Buffer.from(s.replaceAll("\0", ""), "utf8").toString("utf8");

export async function runAi(deps: Deps, r: AiRequest): Promise<AiAnswer> {
  const { db, vault, config } = deps;
  const maxTokens = Math.min(r.maxOutputTokens ?? 4000, AI_RULES.maxOutputTokens);
  if (r.system.length + r.prompt.length > AI_RULES.maxPromptChars) throw new ApiError(413, "ai_too_large", "This is too much text for one AI call");

  const call = await withContext(db, { orgId: r.orgId, userId: r.userId }, async (q) => {
    // The lock puts the organization's calls in line, so each sees what the others reserved
    await q("select 1 from ai_settings where org_id = app_org() for update");
    const s = await loadAiSettings(q);
    if (!s.enabled) throw new ApiError(403, "ai_off", "AI is off for this organization. An owner or admin can turn it on in Settings.");
    const source = s.key_blob ? "org" : "platform";
    const key = s.key_blob ? vault.decrypt(s.key_blob, aiKeyAad(r.orgId)) : config.AI_API_KEY;
    if (!key) throw new ApiError(409, "ai_no_key", "AI needs an API key. An owner or admin can add one in Settings.");

    const redactor = aiRedactor([key, ...await storedSecrets(q, deps, r.orgId)]);
    const sent = { system: clean(redactor.redact(r.system)), prompt: clean(redactor.redact(r.prompt)) };
    // Text is about 2.5 characters per token; 2 bytes per token errs on the high side
    const most = aiCostMicros(s.model, Math.ceil(Buffer.byteLength(sent.system + sent.prompt) / 2) + 500, maxTokens);

    const left = s.monthly_budget_usd * MICROS - (await aiSpend(q)).micros;
    if (most > left) throw new ApiError(402, "ai_budget", `This call can cost up to $${(most / MICROS).toFixed(4)} and $${(Math.max(0, left) / MICROS).toFixed(4)} of this month's AI budget is left`);
    if (source === "platform") {
      await q("select pg_advisory_xact_lock(hashtext('ai-platform-budget'))");
      const [p] = await q<{ micros: number }>("select qa_ai_platform_spend()::float8 as micros");
      if (p.micros + most > config.AI_PLATFORM_BUDGET_USD * MICROS) throw new ApiError(402, "ai_budget", "This server's shared AI budget for the month is used up. Add your organization's own API key to go on.");
    }
    const [row] = await q<{ id: string }>(
      "insert into ai_calls (org_id, project_id, user_id, purpose, model, key_source, cost_micros, redactions, sent) values (app_org(), $1, $2, $3, $4, $5, $6, $7, $8) returning id",
      [r.projectId ?? null, r.userId, r.purpose, s.model, source, most, JSON.stringify(redactor.counts()), JSON.stringify(sent)]);
    return { id: row.id, key, model: s.model, sent };
  });

  const started = Date.now();
  const finish = (status: string, o: { error?: string; cost?: number; input?: number; output?: number; answer?: string; requestId?: string | null }) =>
    withContext(db, { orgId: r.orgId, userId: r.userId }, (q) => q(
      `update ai_calls set status = $2, error = $3, cost_micros = coalesce($4::bigint, cost_micros), input_tokens = $5, output_tokens = $6, answer = $7, request_id = $8, duration_ms = $9 where id = $1`,
      [call.id, status, o.error?.slice(0, 500) ?? null, o.cost ?? null, o.input ?? null, o.output ?? null, o.answer ?? null, o.requestId?.slice(0, 200) ?? null, Date.now() - started]));

  let res: Response, raw: string;
  try {
    ({ res, raw } = await send(config.AI_API_URL, call.key, {
      model: call.model, max_tokens: maxTokens, system: call.sent.system, messages: [{ role: "user", content: call.sent.prompt }],
      ...(r.effort ? { output_config: { effort: r.effort } } : {}),
    }));
  } catch {
    // It may have been answered and charged: the reserved cost stays
    await finish("unknown", { error: "No answer from the AI provider" });
    throw new ApiError(502, "ai_unavailable", "The AI provider didn't answer. Try again later.");
  }
  const requestId = res.headers.get("request-id");
  if (!res.ok) {
    const why = refusal(res.status);
    await finish("failed", { error: why, cost: 0, requestId });
    throw new ApiError(502, "ai_refused", why);
  }
  let input = NaN, output = NaN, text = "", stopReason = "";
  try {
    const body = JSON.parse(raw), u = body.usage;
    input = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    output = u.output_tokens;
    text = body.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    stopReason = String(body.stop_reason ?? "");
  } catch { /* checked below */ }
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) {
    await finish("unknown", { error: "The AI provider's answer couldn't be read", requestId });
    throw new ApiError(502, "ai_unavailable", "The AI provider's answer couldn't be read");
  }
  const cost = aiCostMicros(call.model, input, output);
  await finish("done", { cost, input, output, answer: clean(text), requestId, error: stopReason === "refusal" ? "The model declined to answer" : stopReason === "max_tokens" ? "The answer was cut off at its length limit" : undefined });
  return { callId: call.id, text, stopReason, costUsd: cost / MICROS };
}

const headers = (key: string) => ({ "x-api-key": key, "anthropic-version": API_VERSION });

/** Sends the call; tries again when the provider was busy, which it doesn't charge for */
async function send(base: string, key: string, body: object) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${base}/v1/messages`, { method: "POST", redirect: "error", signal, headers: { ...headers(key), "content-type": "application/json" }, body: JSON.stringify(body) });
    const raw = await readBoundedText(res, 5_000_000);
    if (![429, 503, 529].includes(res.status) || attempt === 3) return { res, raw };
    const wait = Number(res.headers.get("retry-after"));
    await new Promise((done) => setTimeout(done, Math.min(Number.isFinite(wait) && wait > 0 ? wait * 1000 : attempt * 1000, 20_000)));
  }
}

/** Why the provider refused, in our words: its own message can repeat the text that was sent */
function refusal(status: number): string {
  if (status === 401) return "The AI provider doesn't accept the API key";
  if (status === 402) return "The AI provider's account has a billing problem";
  if (status === 403) return "The API key may not use this model";
  if (status === 404) return "The AI provider doesn't offer this model to this key";
  if (status === 429) return "The AI provider's rate or spending limit is reached";
  if (status >= 500) return "The AI provider is overloaded or has a problem";
  return `The AI provider refused the call (status ${status})`;
}

/** Asks the provider whether it accepts the key. Free, and sends nothing but the key. */
export async function checkAiKey(base: string, key: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${base}/v1/models?limit=1000`, { headers: headers(key), redirect: "error", signal: AbortSignal.timeout(15_000) });
    const raw = await readBoundedText(res, 2_000_000);
    if (res.ok) {
      const ids = new Set((JSON.parse(raw).data as Array<{ id: string }>).map((m) => m.id));
      if (AI_MODELS.some((m) => ids.has(m.id))) return;
      throw badRequest("This key can't use any of the models VeriQ offers");
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(502, "ai_unavailable", "The AI provider didn't answer, so the key wasn't checked or saved. Try again later.");
  }
  if (res.status === 401 || res.status === 403) throw badRequest("The AI provider doesn't accept this key");
  throw new ApiError(502, "ai_unavailable", `${refusal(res.status)}. The key wasn't saved.`);
}
