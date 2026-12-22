/**
 * An organization's AI settings: on or off, a monthly budget, a model, its own API key; and the
 * log of every call with what was sent. Only owners and admins see or change them.
 */
import { Router } from "express";
import { z } from "zod";
import { AI_MODELS, AI_PRICES_AS_OF, AI_PRICES_URL, AI_RULES, AiSettingsSchema, MICROS } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { conflict, handle, notFound, query, validate } from "../../lib/http.js";
import { audit, deps, scoped } from "../../lib/context.js";
import { aiKeyAad, aiSpend, checkAiKey, loadAiSettings, PENDING_MINUTES, runAi } from "../../lib/ai.js";
import type { Request } from "express";
import type { Query } from "../../db/index.js";

export const AiRouter = Router({ mergeParams: true });
const admin = auth("owner", "admin");

async function view(q: Query, req: Request) {
  const s = await loadAiSettings(q), spend = await aiSpend(q);
  return {
    settings: { enabled: s.enabled, monthlyBudgetUsd: s.monthly_budget_usd, model: s.model },
    enabledAt: s.enabled ? s.enabled_at : null, enabledBy: s.enabled ? s.enabled_by_name : null,
    key: s.key_blob ? { hint: s.key_hint, setAt: s.key_set_at } : null,
    /** The server has a key that organizations without their own use */
    platformKey: !!deps(req).config.AI_API_KEY,
    month: { spentUsd: spend.micros / MICROS, calls: spend.calls },
    models: AI_MODELS, pricesAsOf: AI_PRICES_AS_OF, pricesUrl: AI_PRICES_URL, keepTextDays: AI_RULES.keepTextDays, maxBudgetUsd: AI_RULES.maxBudgetUsd,
  };
}

AiRouter.get("/", admin, validate({}), handle(async (req, res) => { res.json(await scoped(req, (q) => view(q, req))); }));

AiRouter.put("/", admin, validate({ body: AiSettingsSchema }), handle(async (req, res) => {
  const b = req.body as z.infer<typeof AiSettingsSchema>;
  res.json(await scoped(req, async (q) => {
    const old = await loadAiSettings(q);
    if (b.enabled && !old.key_blob && !deps(req).config.AI_API_KEY) throw conflict("Add an API key first");
    await q(
      `insert into ai_settings (org_id, enabled, monthly_budget_usd, model, enabled_by, enabled_at) values (app_org(), $1, $2, $3, case when $1 then $4::uuid end, case when $1 then now() end)
       on conflict (org_id) do update set enabled = $1, monthly_budget_usd = $2, model = $3, updated_at = now(),
         enabled_by = case when $1 and not ai_settings.enabled then $4::uuid else ai_settings.enabled_by end,
         enabled_at = case when $1 and not ai_settings.enabled then now() else ai_settings.enabled_at end`,
      [b.enabled, b.monthlyBudgetUsd, b.model, req.user!.id]);
    if (b.enabled !== old.enabled) await audit(q, req, b.enabled ? "ai.enabled" : "ai.disabled", "org", req.params.orgId);
    if (b.monthlyBudgetUsd !== old.monthly_budget_usd || b.model !== old.model) await audit(q, req, "ai.updated", "org", req.params.orgId, { name: `$${b.monthlyBudgetUsd} a month, ${b.model}` });
    return view(q, req);
  }));
}));

AiRouter.put("/key", admin, validate({ body: z.object({ key: z.string().trim().regex(/^sk-ant-[\w-]{20,300}$/, "doesn't look like a Claude API key (sk-ant-…)") }).strict() }), handle(async (req, res) => {
  const { vault, config } = deps(req), key = req.body.key as string;
  await checkAiKey(config.AI_API_URL, key);
  res.json(await scoped(req, async (q) => {
    const s = await loadAiSettings(q);
    await q(
      `insert into ai_settings (org_id, monthly_budget_usd, model, key_blob, key_hint, key_set_at) values (app_org(), $1, $2, $3, $4, now())
       on conflict (org_id) do update set key_blob = $3, key_hint = $4, key_set_at = now(), updated_at = now()`,
      [s.monthly_budget_usd, s.model, vault.encrypt(key, aiKeyAad(req.member!.orgId)), key.slice(-4)]);
    await audit(q, req, "ai.key_set", "org", req.params.orgId);
    return view(q, req);
  }));
}));

/** Also turns AI off: going on would send the organization's data through the server's key, which nobody agreed to */
AiRouter.delete("/key", admin, validate({}), handle(async (req, res) => {
  res.json(await scoped(req, async (q) => {
    const [had] = await q<{ enabled: boolean }>("select enabled from ai_settings where org_id = app_org() and key_blob is not null for update");
    if (!had) throw notFound("API key");
    await q("update ai_settings set key_blob = null, key_hint = null, key_set_at = null, enabled = false, updated_at = now() where org_id = app_org()");
    await audit(q, req, "ai.key_removed", "org", req.params.orgId);
    if (had.enabled) await audit(q, req, "ai.disabled", "org", req.params.orgId);
    return view(q, req);
  }));
}));

/** One small real call with a made-up email and password in it: the log then shows them taken out */
AiRouter.post("/test", admin, validate({}), handle(async (req, res) => {
  const a = await runAi(deps(req), {
    orgId: req.member!.orgId, userId: req.user!.id, purpose: "test", maxOutputTokens: 1000, effort: "low",
    system: "You confirm that a connection works. Answer in one short sentence.",
    prompt: "This is a connection test from VeriQ. The made-up account is sara@example.com with password: \"made-up-password\". Say that the connection works.",
  });
  res.json({ callId: a.callId, answer: a.text, costUsd: a.costUsd });
}));

const LIST = `c.id, c.purpose, c.model, c.key_source as "keySource", c.cost_micros::float8 / ${MICROS} as "costUsd", c.input_tokens as "inputTokens", c.output_tokens as "outputTokens",
  case when c.status = 'pending' and c.created_at < now() - interval '${PENDING_MINUTES} minutes' then 'unknown' else c.status end as status,
  c.error, c.redactions, c.duration_ms as "durationMs", c.created_at as "createdAt", u.name as "userName", p.name as "projectName"`;
const FROM = "from ai_calls c left join users u on u.id = c.user_id left join projects p on p.id = c.project_id";

AiRouter.get("/calls", admin, validate({ query: z.object({ before: z.string().datetime({ offset: true }).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }) }), handle(async (req, res) => {
  const { before, limit } = query<{ before?: string; limit: number }>(req);
  const rows = await scoped(req, (q) => q(`select ${LIST} ${FROM} where $1::timestamptz is null or c.created_at < $1 order by c.created_at desc limit $2`, [before ?? null, limit + 1]));
  res.json({ calls: rows.slice(0, limit), more: rows.length > limit });
}));

AiRouter.get("/calls/:callId", admin, validate({}), handle(async (req, res) => {
  const [call] = await scoped(req, (q) => q(`select ${LIST}, c.sent, c.answer, c.request_id as "requestId" ${FROM} where c.id = $1`, [req.params.callId]));
  if (!call) throw notFound("AI call");
  res.json({ call });
}));
