/**
 * Duplicate and late webhooks are processed once. VeriQ signs each event like the provider does,
 * with the signing secret from an environment variable (never logged), and measures the effect
 * with a GET the team names:
 *
 *  1. the event once: it must be accepted (2xx) and change the measured state (the positive
 *     control: without it, nothing else would mean anything);
 *  2. the same event again (a provider's retry, signed again with a new timestamp), then twice at
 *     the same moment: the state must not change again, and each must get a 2xx (a 4xx or 5xx
 *     makes providers retry for days);
 *  3. optionally an older event after the newer one (delivered late): the state must not go back.
 *
 * Only on a disposable environment with QA data (allowMutations and disposable).
 */
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import type { HttpResponse } from "../core/http.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { disposable, localPath, request, requestSchema } from "./expanded/support.js";
import { readState } from "./idempotency.js";

export const SCHEMES = ["stripe", "github", "shopify", "standard", "hmac-sha256", "none"] as const;
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,100}$/);
const caseSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  path: localPath,
  /** The event as the provider sends it */
  json: z.record(z.string(), z.unknown()),
  signing: z.object({
    scheme: z.enum(SCHEMES),
    secretEnv: envName.optional(),
    /** hmac-sha256 only: the header that carries the hex signature */
    header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
  }).strict().refine((s) => s.scheme === "none" || !!s.secretEnv, "secretEnv is required to sign").refine((s) => s.scheme !== "hmac-sha256" || !!s.header, "hmac-sha256 needs header"),
  verify: requestSchema.refine((r) => r.method === "GET", "verify must be a GET"),
  valuePath: z.string().regex(/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\.\d+){0,10}$/),
  /** An earlier event for the same object, delivered late: it must not undo the newer one */
  older: z.record(z.string(), z.unknown()).optional(),
  observeMs: z.number().int().min(100).max(15_000).default(3000),
}).strict();
const schema = z.object({ cases: z.array(caseSchema).min(1).max(10) }).strict();

/** The headers a provider sends with a payload (exported for tests) */
export function signHeaders(scheme: (typeof SCHEMES)[number], secret: string, payload: string, eventId: string, at = Math.floor(Date.now() / 1000), header?: string): Record<string, string> {
  const hmac = (key: crypto.BinaryLike, data: string, enc: "hex" | "base64") => crypto.createHmac("sha256", key).update(data).digest(enc);
  switch (scheme) {
    case "stripe": return { "stripe-signature": `t=${at},v1=${hmac(secret, `${at}.${payload}`, "hex")}` };
    case "github": return { "x-hub-signature-256": `sha256=${hmac(secret, payload, "hex")}`, "x-github-delivery": eventId, "x-github-event": "ping" };
    case "shopify": return { "x-shopify-hmac-sha256": hmac(secret, payload, "base64"), "x-shopify-webhook-id": eventId };
    case "standard": {
      // Standard Webhooks (Svix): the secret is base64 after "whsec_"
      const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
      return { "webhook-id": eventId, "webhook-timestamp": String(at), "webhook-signature": `v1,${hmac(key, `${eventId}.${at}.${payload}`, "base64")}` };
    }
    case "hmac-sha256": return { [header!.toLowerCase()]: hmac(secret, payload, "hex") };
    case "none": return {};
  }
}

const idOf = (json: Record<string, unknown>) => String(json.id ?? json.event_id ?? json.eventId ?? crypto.randomUUID());
const ok = (r: HttpResponse) => r.status >= 200 && r.status < 300;

export const webhookReplayPlugin: QaPlugin = {
  name: "webhook-replay",
  layer: "api",
  description: "The same webhook delivered twice, at once or late, is processed once",
  needs: ["baseUrl"],
  skipReason: (ctx) => {
    if (Object.hasOwn(ctx.config.pluginSettings ?? {}, "webhook-replay")) return null;
    const hooks = ctx.routes.filter((r) => r.method === "POST" && /webhook|hook|callback|notify|ipn/i.test(r.path)).slice(0, 5).map((r) => `POST ${r.path}`);
    return `Configure pluginSettings["webhook-replay"] with your webhook events${hooks.length ? ` (found: ${hooks.join(", ")})` : ""}`;
  },
  async run(ctx: RunContext) {
    const c = schema.parse(ctx.config.pluginSettings?.["webhook-replay"]);
    disposable(ctx);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    for (const k of c.cases) {
      const target = k.name ?? `POST ${k.path}`;
      const secret = k.signing.secretEnv ? process.env[k.signing.secretEnv] : "";
      if (k.signing.scheme !== "none" && (!secret || /[\r\n]/.test(secret))) throw new Error(`Set ${k.signing.secretEnv} to the webhook signing secret of the test environment`);
      const deliver = (json: Record<string, unknown>) => {
        const payload = JSON.stringify(json);
        const headers = { "content-type": "application/json", ...signHeaders(k.signing.scheme, secret ?? "", payload, idOf(json), undefined, k.signing.header) };
        return request(ctx, { method: "POST", path: k.path }, { body: payload, headers });
      };
      /** Wait for the state to move away from a value, up to observeMs */
      const settle = async (from: unknown) => {
        const end = Date.now() + k.observeMs;
        let v = await readState(ctx, k.verify, k.valuePath);
        while (v === from && Date.now() < end) { await delay(150); v = await readState(ctx, k.verify, k.valuePath); }
        return v;
      };
      const s0 = await readState(ctx, k.verify, k.valuePath);
      const first = await deliver(k.json);
      if (!ok(first)) throw new Error(`${target}: the first delivery was rejected (HTTP ${first.status}); check the event and the signing secret`);
      const s1 = await settle(s0);
      if (s1 === s0) {
        cases.push({ name: `${target}: the event changed nothing`, status: "skipped" });
        findings.push({ plugin: "webhook-replay", severity: "low", category: "env", target, title: `${target}: ${k.valuePath} didn't change after the event`, detail: "The verify request must read what the event changes (use fresh QA data each run)." });
        continue;
      }
      const before = findings.length;
      // A provider's retry, then two deliveries at once
      const again = await deliver(k.json);
      const both = await Promise.all([deliver(k.json), deliver(k.json)]);
      await delay(k.observeMs);
      const s2 = await readState(ctx, k.verify, k.valuePath);
      const repeats = [again, ...both];
      if (s2 !== s1) findings.push({
        plugin: "webhook-replay", severity: "high", category: "regression", target,
        title: `The same webhook event was processed more than once (${k.valuePath}: ${s1} → ${s2})`,
        detail: `Event ${idOf(k.json)} was delivered once, then again (a retry) and twice at the same moment. Providers retry whenever an answer is slow or lost, so this happens in production: double credits, emails or orders.`,
        remediation: "Record each event id before acting on it, in the same transaction, with a unique constraint (e.g. a processed_events table); skip events already recorded and answer 200.",
        evidence: { url: first.url, status: first.status },
      });
      const refused = repeats.filter((r) => !ok(r));
      if (refused.length) findings.push({
        plugin: "webhook-replay", severity: refused.some((r) => r.status >= 500) ? "medium" : "low", category: "regression", target,
        title: `A repeated webhook event was answered ${refused[0].status}`,
        detail: `Statuses of the repeats: ${repeats.map((r) => r.status).join(", ")}. The provider treats anything but 2xx as a failure and keeps retrying (Stripe for 3 days), filling logs and alerts.`,
        remediation: "Answer 200 for an event already processed.",
        evidence: { url: refused[0].url, status: refused[0].status },
      });
      // Late delivery of an older event
      if (k.older) {
        const late = await deliver(k.older);
        await delay(k.observeMs);
        const s3 = await readState(ctx, k.verify, k.valuePath);
        if (s3 !== s2) findings.push({
          plugin: "webhook-replay", severity: "medium", category: "regression", target,
          title: `An older event delivered late overwrote newer state (${k.valuePath}: ${s2} → ${s3})`,
          detail: `Providers don't guarantee order: the older event ${idOf(k.older)} (HTTP ${late.status}) arrived after the newer one and was applied over it.`,
          remediation: "Compare the event's time or object version with what is stored and ignore older events, or fetch the object's current state from the provider when an event arrives.",
        });
      }
      cases.push({ name: `${target}: delivered ${repeats.length + 1 + (k.older ? 1 : 0)} times`, status: findings.length > before ? "failed" : "passed" });
    }
    if (!cases.some((x) => x.status !== "skipped")) throw new SkipError(findings.map((f) => f.title).join("; ") || "Nothing was measured");
    return { findings, cases };
  },
};
