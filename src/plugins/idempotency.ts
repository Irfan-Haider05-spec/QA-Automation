/**
 * Safe repeats: the same write sent twice at once (a double click on Pay) and once more after
 * the answers (a client retry after a timeout) has the effect of one. The effect is measured
 * with a GET the team names (a count, a list or a value), before and after.
 *
 * Writes are only sent to a disposable environment with QA data (allowMutations and
 * disposable). With keyHeader set (e.g. Idempotency-Key), all repeats carry the same key, as
 * Stripe-style APIs expect; with keyHeader null, the server must recognise the repeat itself.
 */
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { getPath, type HttpResponse } from "../core/http.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { disposable, request, requestSchema } from "./expanded/support.js";

const valuePath = z.string().regex(/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\.\d+){0,10}$/, "A dot path such as data.total or data.items");
export const caseSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  request: requestSchema.refine((r) => r.method !== "GET", "The repeated request must be a write (POST, PUT, PATCH or DELETE)"),
  verify: requestSchema.refine((r) => r.method === "GET", "verify must be a GET"),
  /** A number, or an array (its length is used), that the write changes once */
  valuePath,
  keyHeader: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).nullable().default("Idempotency-Key"),
  concurrency: z.number().int().min(2).max(5).default(2),
  observeMs: z.number().int().min(0).max(10_000).default(1000),
}).strict();
const schema = z.object({ cases: z.array(caseSchema).min(1).max(10) }).strict();

/** Write routes where a repeat usually costs money or stock */
export const MONEY = /(pay|checkout|order|purchase|charge|transfer|payout|withdraw|redeem|refund|booking|reserve|subscribe|invoice|transaction|donat|topup|top-up|wallet|claim)/i;

/** The measured state: a number, or an array's length, or a primitive compared as is */
export async function readState(ctx: RunContext, verify: z.output<typeof requestSchema>, path: string): Promise<number | string | boolean | null> {
  const res = await request(ctx, verify);
  if (res.status < 200 || res.status >= 300) throw new Error(`The verify request answered ${res.status}`);
  const v = getPath(res.json, path);
  if (Array.isArray(v)) return v.length;
  if (v === undefined || (v !== null && typeof v === "object")) throw new Error(`${path} is not a number, an array or a value in the verify answer`);
  return v as number | string | boolean | null;
}

const idOf = (r: HttpResponse) => { const j = r.json; const v = getPath(j, "data.id") ?? getPath(j, "data._id") ?? getPath(j, "id") ?? getPath(j, "_id"); return v === undefined ? null : String(v); };

export const idempotencyPlugin: QaPlugin = {
  name: "idempotency",
  layer: "api",
  description: "A write sent twice at once and once more after (double click, retry) has the effect of one",
  needs: ["baseUrl"],
  skipReason: (ctx) => {
    if (Object.hasOwn(ctx.config.pluginSettings ?? {}, "idempotency")) return null;
    const candidates = ctx.routes.filter((r) => r.method === "POST" && MONEY.test(r.path)).slice(0, 6).map((r) => `POST ${r.path}`);
    return `Configure pluginSettings.idempotency with the writes that must not repeat${candidates.length ? ` (candidates: ${candidates.join(", ")})` : ""}`;
  },
  async run(ctx: RunContext) {
    const c = schema.parse(ctx.config.pluginSettings?.idempotency);
    disposable(ctx);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    for (const k of c.cases) {
      const target = k.name ?? `${k.request.method} ${k.request.path}`;
      const before = await readState(ctx, k.verify, k.valuePath);
      const headers = k.keyHeader ? { [k.keyHeader]: crypto.randomUUID() } : {};
      // Double click: the same request, at the same moment
      const burst = await Promise.all(Array.from({ length: k.concurrency }, () => request(ctx, k.request, { headers })));
      // A retry after the answers
      const retry = await request(ctx, k.request, { headers });
      const sent = [...burst, retry];
      await delay(k.observeMs);
      const after = await readState(ctx, k.verify, k.valuePath);
      const statuses = sent.map((r) => r.status).join(", ");
      if (!sent.some((r) => r.status >= 200 && r.status < 300)) {
        cases.push({ name: `${target}: no request was accepted (${statuses})`, status: "skipped" });
        findings.push({ plugin: "idempotency", severity: "low", category: "env", target, title: `${target} was not accepted (${statuses}): nothing to measure`, detail: "Check the request's body and account in pluginSettings.idempotency." });
        continue;
      }
      if (after === before) {
        cases.push({ name: `${target}: ${k.valuePath} didn't change`, status: "skipped" });
        findings.push({ plugin: "idempotency", severity: "low", category: "env", target, title: `${target}: ${k.valuePath} didn't change after the write`, detail: "The verify request must read something the write changes (a count or a list of what it creates)." });
        continue;
      }
      const ids = [...new Set(sent.filter((r) => r.status >= 200 && r.status < 300).map(idOf).filter(Boolean))];
      const delta = typeof before === "number" && typeof after === "number" ? after - before : null;
      const fail = delta !== null ? delta > 1 : ids.length > 1;
      const errors = sent.filter((r) => r.status >= 500);
      cases.push({ name: `${target}: ${sent.length} identical requests → ${delta !== null ? `${k.valuePath} +${delta}` : `${ids.length} id(s)`}`, status: fail || errors.length ? "failed" : "passed" });
      if (fail) findings.push({
        plugin: "idempotency", severity: MONEY.test(k.request.path) ? "critical" : "high", category: "regression", target,
        title: `The same request sent ${sent.length} times had ${delta !== null ? `${delta} effects` : `${ids.length} effects`}`,
        detail: [
          `${k.concurrency} identical requests at once and one retry${k.keyHeader ? `, all with the same ${k.keyHeader}` : " (no idempotency key)"} answered ${statuses}.`,
          delta !== null ? `${k.valuePath} went from ${before} to ${after}.` : "",
          ids.length > 1 ? `The answers created different records: ${ids.slice(0, 5).join(", ")}.` : "",
          "A double click, a slow network or a client retry charges, orders or books twice.",
        ].filter(Boolean).join("\n"),
        remediation: k.keyHeader
          ? `Store each ${k.keyHeader} with its first answer (e.g. 24 hours) and return that answer for repeats; take a lock or a unique constraint on the key so two requests at once can't both run.`
          : "Make the write idempotent: accept an Idempotency-Key header, or derive a unique key from the request (cart id, order reference) with a unique constraint in the database.",
        evidence: { url: sent[0].url, status: sent[0].status },
      });
      if (errors.length) findings.push({
        plugin: "idempotency", severity: "medium", category: "regression", target, title: `A repeated request answered ${errors[0].status}`,
        detail: `Statuses: ${statuses}. A repeat should get the first answer again (or 409), not a server error, or the client can't tell whether it worked.`,
        remediation: "Catch the duplicate (unique-constraint error, lock timeout) and answer the stored first answer or a 409.",
        evidence: { url: errors[0].url, status: errors[0].status },
      });
    }
    if (!cases.some((x) => x.status !== "skipped")) throw new SkipError(findings.map((f) => f.title).join("; ") || "Nothing was measured");
    return { findings, cases };
  },
};
