/**
 * An organization's AI settings: on or off, this month's use, and the log of every call with what
 * was sent. The model is the server's (lib/ai.ts). Only owners and admins see or change them.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { AI_RULES, AiSettingsSchema } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { conflict, handle, notFound, query, validate } from "../../lib/http.js";
import { audit, deps, scoped } from "../../lib/context.js";
import { aiReceiver, aiUsage, askAi, loadAiSettings } from "../../lib/ai.js";
import type { Query } from "../../db/index.js";

export const AiRouter = Router({ mergeParams: true });
const admin = auth("owner", "admin");

async function view(q: Query, req: Request) {
  const { config } = deps(req), s = await loadAiSettings(q), receiver = aiReceiver(config);
  const enabled = s.enabled && receiver !== null && s.receiver === receiver;
  return {
    enabled, enabledAt: enabled ? s.enabled_at : null, enabledBy: enabled ? s.enabled_by_name : null,
    /** Who gets the texts: "own" (this server's network) or a host name; null = the server has no AI */
    receiver,
    /** It was on for another provider and has to be agreed to again */
    receiverChanged: s.enabled && receiver !== null && !enabled,
    month: await aiUsage(q, config), keepTextDays: AI_RULES.keepTextDays,
  };
}

AiRouter.get("/", admin, validate({}), handle(async (req, res) => { res.json(await scoped(req, (q) => view(q, req))); }));

AiRouter.put("/", admin, validate({ body: AiSettingsSchema }), handle(async (req, res) => {
  const { enabled } = req.body as z.infer<typeof AiSettingsSchema>;
  res.json(await scoped(req, async (q) => {
    const old = await view(q, req);
    if (enabled && !old.receiver) throw conflict("AI isn't set up on this server");
    if (enabled !== old.enabled || old.receiverChanged) {
      await q(
        `insert into ai_settings (org_id, enabled, receiver, enabled_by, enabled_at) values (app_org(), $1, $2, $3, now())
         on conflict (org_id) do update set enabled = $1, receiver = $2, enabled_by = $3, enabled_at = now(), updated_at = now()`,
        [enabled, enabled ? old.receiver : null, req.user!.id]);
      await audit(q, req, enabled ? "ai.enabled" : "ai.disabled", "org", req.params.orgId);
    }
    return view(q, req);
  }));
}));

/** One small real call with a made-up email and password in it: the log then shows them taken out */
AiRouter.post("/test", admin, validate({}), handle(async (req, res) => {
  const { callId, value } = await askAi(deps(req), {
    orgId: req.member!.orgId, userId: req.user!.id, purpose: "test", maxOutputTokens: 200,
    system: "You confirm that a connection works. Answer only with JSON.",
    prompt: "This is a connection test from VeriQ. The made-up account is sara@example.com with password: \"made-up-password\". Answer with \"works\": true and, in \"message\", one short sentence saying that the connection works.",
    schema: z.object({ works: z.literal(true), message: z.string().min(1).max(300) }),
  });
  res.json({ callId, message: value.message });
}));

const FROM = "from ai_calls c left join users u on u.id = c.user_id left join projects p on p.id = c.project_id";
/** A call still pending after its time is up lost its server: no answer will come */
const list = (req: Request) => `c.id, c.purpose, c.model, coalesce(c.input_tokens, 0) as "inputTokens", coalesce(c.output_tokens, 0) as "outputTokens",
  case when c.status = 'pending' and c.created_at < now() - make_interval(secs => ${deps(req).config.AI_TIMEOUT_SECONDS + 60}) then 'unknown' else c.status end as status,
  c.error, c.redactions, c.duration_ms as "durationMs", c.created_at as "createdAt", u.name as "userName", p.name as "projectName"`;

AiRouter.get("/calls", admin, validate({ query: z.object({ before: z.string().datetime({ offset: true }).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }) }), handle(async (req, res) => {
  const { before, limit } = query<{ before?: string; limit: number }>(req);
  const rows = await scoped(req, (q) => q(`select ${list(req)} ${FROM} where $1::timestamptz is null or c.created_at < $1 order by c.created_at desc limit $2`, [before ?? null, limit + 1]));
  res.json({ calls: rows.slice(0, limit), more: rows.length > limit });
}));

AiRouter.get("/calls/:callId", admin, validate({}), handle(async (req, res) => {
  const [call] = await scoped(req, (q) => q(`select ${list(req)}, c.sent, c.answer ${FROM} where c.id = $1`, [req.params.callId]));
  if (!call) throw notFound("AI call");
  res.json({ call });
}));
