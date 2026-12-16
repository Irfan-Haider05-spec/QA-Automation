/**
 * Cold starts: how long the first request takes compared with the ones right after it.
 *
 * Each request opens its own connection and is timed in parts (DNS, connect, TLS, time to the
 * first byte), so a slow DNS lookup or TLS handshake is not blamed on the app. The penalty is the
 * first request's server time (first byte minus connection set-up) minus the median of the warm
 * ones. Every target is measured before any other check of the run touches it (the runner runs
 * this check first); whether the app had been idle before the run is judged by the VeriQ server
 * from its own records, since a run cannot know who else called the app.
 */
import http from "node:http";
import https from "node:https";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { localPath } from "./expanded/support.js";

const schema = z.object({
  /** API paths to time (default: the health path) */
  paths: z.array(localPath).max(5).optional(),
  /** Warm requests after the first */
  warmSamples: z.number().int().min(2).max(10).default(4),
  /** A first request slower than this (server time) and this much slower than warm ones is a cold start */
  maxColdMs: z.number().int().min(200).max(60_000).default(3000),
  minPenaltyMs: z.number().int().min(100).max(60_000).default(1000),
  /** Also time each dashboard's first page */
  webApps: z.boolean().default(true),
}).strict();

export interface Timing { dnsMs: number; connectMs: number; tlsMs: number; ttfbMs: number; totalMs: number; status?: number; headers: Record<string, string>; error?: string }

/** One GET on a fresh connection, timed in parts. Never follows redirects; reads at most 1 MB. */
export function timedGet(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<Timing> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const t0 = performance.now();
    let dns = t0, connect = t0, tls = t0, first = 0;
    const lib = u.protocol === "https:" ? https : http;
    const done = (t: Partial<Timing>) => resolve({
      dnsMs: Math.round(dns - t0), connectMs: Math.round(connect - dns), tlsMs: u.protocol === "https:" ? Math.round(tls - connect) : 0,
      ttfbMs: Math.round((first || performance.now()) - t0), totalMs: Math.round(performance.now() - t0), headers: {}, ...t,
    });
    const req = lib.request(u, { method: "GET", agent: false, headers: { "user-agent": "VeriQ cold-start check", accept: "*/*", ...headers }, timeout: timeoutMs }, (res) => {
      first = performance.now();
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h[k] = v.slice(0, 200);
      let bytes = 0;
      res.on("data", (c: Buffer) => { bytes += c.length; if (bytes > 1_000_000) res.destroy(); });
      res.on("end", () => done({ status: res.statusCode, headers: h }));
      res.on("close", () => done({ status: res.statusCode, headers: h }));
    });
    req.on("socket", (s) => {
      s.on("lookup", () => { dns = performance.now(); });
      s.on("connect", () => { connect = performance.now(); if (dns === t0) dns = connect; });
      s.on("secureConnect", () => { tls = performance.now(); });
    });
    req.on("timeout", () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.on("error", (e) => done({ error: e.message }));
    req.end();
  });
}

/** Server time: until the first byte, without the connection set-up */
export const serverMs = (t: Timing) => Math.max(0, t.ttfbMs - t.dnsMs - t.connectMs - t.tlsMs);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0; };

/** Hosting that scales to zero (or starts functions on demand), from response headers */
export function platformOf(h: Record<string, string>): string | null {
  if (h["x-vercel-id"] || h["x-vercel-cache"] || /vercel/i.test(h.server ?? "")) return "Vercel";
  if (h["x-nf-request-id"] || /netlify/i.test(h.server ?? "")) return "Netlify";
  if (h["fly-request-id"] || /fly\/\d|Fly/i.test(h.server ?? "")) return "Fly.io";
  if (h["rndr-id"] || h["x-render-origin-server"]) return "Render";
  if (/vegur|heroku/i.test(h.via ?? "")) return "Heroku";
  if (/Google Frontend/i.test(h.server ?? "") || h["x-cloud-trace-context"]) return "Google Cloud Run / App Engine";
  if (h["x-amzn-requestid"] || h["x-amzn-trace-id"] || h["apigw-requestid"]) return "AWS Lambda / API Gateway";
  if (h["x-azure-ref"] || /Kestrel/i.test(h.server ?? "") && h["x-ms-request-id"]) return "Azure";
  if (h["cf-ray"] && /workers/i.test(h["server-timing"] ?? "")) return "Cloudflare Workers";
  if (h["x-railway-request-id"] || /railway/i.test(h.server ?? "")) return "Railway";
  return null;
}

export const coldStartPlugin: QaPlugin = {
  name: "cold-start",
  layer: "perf",
  description: "Times the first request to the API and dashboards against the requests right after it",
  skipReason: (ctx) => (ctx.config.target.baseUrl || ctx.config.web.apps.some((a) => a.baseUrl) ? null : "No API URL or dashboard to time"),
  async run(ctx: RunContext) {
    const c = schema.parse(ctx.config.pluginSettings?.["cold-start"] ?? {});
    const timeout = Math.max(ctx.config.target.timeoutMs, 30_000);
    const targets: Array<{ name: string; url: string }> = [];
    const base = ctx.config.target.baseUrl;
    if (base) {
      const paths = c.paths ?? [ctx.config.backend.none ? "/" : ctx.config.backend.healthPath || "/"];
      for (const p of paths) targets.push({ name: `API ${p}`, url: base + p });
    }
    if (c.webApps) for (const a of ctx.config.web.apps) if (a.baseUrl) targets.push({ name: `${a.name} dashboard`, url: `${a.baseUrl}/` });
    if (!targets.length) throw new SkipError("No API URL or dashboard to time");

    const findings: Finding[] = [], cases: CaseResult[] = [];
    const stats: Record<string, number | string> = {};
    let measured = 0;
    for (const t of targets) {
      const first = await timedGet(t.url, timeout);
      if (first.error || !first.status) {
        cases.push({ name: `${t.name}: first request`, status: "skipped" });
        stats[`${t.name} error`] = first.error ?? "no answer";
        continue;
      }
      const warm: Timing[] = [];
      for (let i = 0; i < c.warmSamples; i++) {
        const w = await timedGet(t.url, timeout);
        if (!w.error) warm.push(w);
      }
      if (warm.length < 2) { cases.push({ name: `${t.name}: warm requests`, status: "skipped" }); continue; }
      measured++;
      const cold = serverMs(first), warmMs = median(warm.map(serverMs)), penalty = cold - warmMs;
      const platform = platformOf(first.headers);
      stats[`${t.name} first ms`] = cold;
      stats[`${t.name} warm ms`] = warmMs;
      stats[`${t.name} set-up ms`] = first.dnsMs + first.connectMs + first.tlsMs;
      if (platform) stats[`${t.name} hosting`] = platform;
      const coldStart = cold > c.maxColdMs && penalty >= c.minPenaltyMs;
      cases.push({ name: `${t.name}: first request ${cold} ms, warm ${warmMs} ms`, status: coldStart ? "failed" : "passed", ms: cold });
      if (!coldStart) continue;
      findings.push({
        plugin: "cold-start", severity: cold > 10_000 ? "high" : "medium", category: "performance", target: t.name,
        title: `The first request takes ${(cold / 1000).toFixed(1)} s; the next ones ${warmMs} ms`,
        detail: [
          `Server time of the first request to ${t.url}: ${cold} ms. Median of the ${warm.length} requests right after it: ${warmMs} ms.`,
          `Connection set-up (DNS ${first.dnsMs} ms, connect ${first.connectMs} ms, TLS ${first.tlsMs} ms) is not counted.`,
          platform ? `Hosting: ${platform}, which stops idle apps or functions and starts them again on the next request.` : "",
        ].filter(Boolean).join("\n"),
        remediation: platform
          ? `Keep at least one instance warm on ${platform} (minimum instances, provisioned concurrency or an always-on plan), or make start-up cheaper: load less at boot and open database connections lazily.`
          : "Make start-up cheaper (load less at boot, open database connections lazily, warm caches in the background), or keep one instance running.",
        evidence: { url: t.url, status: first.status },
      });
    }
    if (!measured) throw new SkipError(`No target answered: ${Object.values(stats).join("; ") || "no answer"}`);
    stats.targets = measured;
    return { findings, stats, cases };
  },
};
