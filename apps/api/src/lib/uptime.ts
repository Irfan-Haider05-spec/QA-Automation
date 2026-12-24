/**
 * The uptime monitor: every UPTIME_TICK_MS it takes the monitors that are due (across orgs, each
 * claimed by one API instance), checks their URL and records the result.
 *
 *  - A check is a GET that must answer within 10 s. 2xx and 3xx are up (slow above the monitor's
 *    limit), 5xx, a timeout or no connection are down, and 4xx is an "error": the app answers but
 *    the path is wrong (or needs a login), so it counts as neither up nor down.
 *  - Only a verified environment is checked: its URLs share the host its owner proved, so the
 *    monitor can't be pointed at someone else's site. The host is resolved on each check and must
 *    be public (ALLOW_LOCAL_TARGETS lifts this in development), and the connection goes to the
 *    address that was checked, so a DNS change can't redirect it. Redirects are not followed.
 *  - Two failed checks in a row open an incident (one blip is not an outage); the next answer
 *    closes it. Both notify the channels that asked for uptime events.
 *  - Checks are kept for UPTIME_RETENTION_DAYS.
 */
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Db, Query } from "../db/index.js";
import { withContext } from "../db/index.js";
import type { Config } from "../config.js";
import { isPrivateAddress } from "./outbound.js";
import { queueUptime } from "./notify/events.js";

export type Outcome = "up" | "slow" | "down" | "error";
/** challenge: Cloudflare answered with its bot check (cf-mitigated: challenge) instead of the app */
export interface ProbeResult { outcome: Outcome; status: number | null; ms: number | null; reason: string | null; challenge?: boolean }
export type Probe = (url: string, o: { slowMs: number; timeoutMs: number; allowPrivate: boolean }) => Promise<ProbeResult>;

export const FAILURES_FOR_INCIDENT = 2;
const TIMEOUT_MS = 10_000;

/** One check of a URL */
export const probe: Probe = async (raw, o) => {
  let u: URL;
  try { u = new URL(raw); } catch { return { outcome: "error", status: null, ms: null, reason: "Not a valid URL" }; }
  if (!["http:", "https:"].includes(u.protocol)) return { outcome: "error", status: null, ms: null, reason: "Only http and https URLs are monitored" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true });
    if (!addresses.length) throw new Error("no address");
    if (!o.allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) return { outcome: "error", status: null, ms: null, reason: `${host} points to a private or local address` };
  } catch {
    // The name doesn't resolve: for users the site is down
    return { outcome: "down", status: null, ms: null, reason: `${host} doesn't resolve (DNS)` };
  }
  const t0 = performance.now();
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const done = (r: ProbeResult) => { if (!settled) { settled = true; resolve(r); } };
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(u, {
      method: "GET", agent: false, timeout: o.timeoutMs,
      headers: { "user-agent": "VeriQ uptime monitor (+https://veriq.app)", accept: "*/*" },
      // Connect only to the addresses that were checked above. Node asks for all of them (and tries
      // each until one connects) unless its address-family selection is off; then it wants one
      lookup: (_h: string, opts: { all?: boolean }, cb: (e: Error | null, a: unknown, f?: number) => void) =>
        opts.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family),
    } as http.RequestOptions, (res) => {
      const ms = Math.round(performance.now() - t0), status = res.statusCode ?? 0;
      const challenge = String(res.headers["cf-mitigated"] ?? "").toLowerCase() === "challenge";
      res.destroy();
      if (challenge) return done({ outcome: "error", status, ms, reason: `Answers ${status} with Cloudflare's bot check instead of the app`, challenge: true });
      if (status >= 500) done({ outcome: "down", status, ms, reason: `HTTP ${status}` });
      else if (status >= 400) done({ outcome: "error", status, ms, reason: status === 404 ? "Answers 404: use a path that returns 200, such as the health route" : status === 401 || status === 403 ? `Answers ${status}: use a path that needs no login` : status === 429 ? "Answers 429: the app rate-limits the monitor" : `Answers ${status}` });
      else done({ outcome: ms > o.slowMs ? "slow" : "up", status, ms, reason: ms > o.slowMs ? `${ms} ms, over ${o.slowMs} ms` : null });
    });
    req.on("timeout", () => { req.destroy(); done({ outcome: "down", status: null, ms: o.timeoutMs, reason: `No answer within ${o.timeoutMs / 1000} s` }); });
    req.on("error", (e: NodeJS.ErrnoException) => done({ outcome: "down", status: null, ms: Math.round(performance.now() - t0), reason: connectionReason(e) }));
    req.end();
  });
};

function connectionReason(e: NodeJS.ErrnoException): string {
  if (e.code === "ECONNREFUSED") return "Connection refused";
  if (e.code === "ECONNRESET") return "Connection reset";
  if (/CERT|SSL|TLS|self.signed|UNABLE_TO_VERIFY/i.test(`${e.code} ${e.message}`)) return `TLS certificate problem (${e.code ?? "invalid"})`;
  return `No connection (${e.code ?? e.message.slice(0, 80)})`;
}

/** The monitored URL of an environment: its API URL (else its first dashboard) and the monitor's path */
export function monitorUrl(env: { api_base_url: string | null; web_apps: Array<{ baseUrl: string }> | null }, path: string): string | null {
  const base = env.api_base_url ?? env.web_apps?.[0]?.baseUrl;
  return base ? base.replace(/\/+$/, "") + path : null;
}

interface MonitorRow { environment_id: string; project_id: string; path: string; slow_ms: number; failures: number; verified_at: Date | null; api_base_url: string | null; web_apps: Array<{ baseUrl: string }> | null }

/** Check one monitor now and record it (also used by "Check now"). Returns null when the monitor can't run. */
export async function checkMonitor(q: Query, environmentId: string, config: Pick<Config, "ALLOW_LOCAL_TARGETS" | "APP_URL">, run: Probe = probe, now = new Date()) {
  const [m] = await q<MonitorRow>(
    `select m.environment_id, m.project_id, m.path, m.slow_ms, m.failures, e.verified_at, e.api_base_url, e.web_apps
     from uptime_monitors m join environments e on e.id = m.environment_id where m.environment_id = $1`, [environmentId]);
  if (!m) return null;
  const url = monitorUrl(m, m.path);
  if (!m.verified_at || !url) {
    await q("update uptime_monitors set last_reason = $2, updated_at = now() where environment_id = $1",
      [environmentId, !url ? "Paused: the environment has no URL" : "Paused: verify the environment's domain to monitor it"]);
    return null;
  }
  const r = await run(url, { slowMs: m.slow_ms, timeoutMs: TIMEOUT_MS, allowPrivate: config.ALLOW_LOCAL_TARGETS });
  await q("insert into uptime_samples (org_id, environment_id, at, outcome, status, ms, reason) values (app_org(), $1, $2, $3, $4, $5, $6)",
    [environmentId, now, r.outcome, r.status, r.ms, r.reason]);
  // 4xx says nothing about availability: failures and incidents stay as they are
  const failures = r.outcome === "down" ? m.failures + 1 : r.outcome === "error" ? m.failures : 0;
  await q("update uptime_monitors set last_checked_at = $2, last_outcome = $3, last_reason = $4, failures = $5, updated_at = now() where environment_id = $1",
    [environmentId, now, r.outcome, r.reason, failures]);
  const [open] = await q<{ id: string; started_at: Date; cause: string }>("select id, started_at, cause from uptime_incidents where environment_id = $1 and ended_at is null", [environmentId]);
  if (r.outcome === "down" && failures >= FAILURES_FOR_INCIDENT && !open) {
    // Started at the first failed check of the run
    const [first] = await q<{ at: Date }>(
      `select min(at) as at from (select at from uptime_samples where environment_id = $1 and outcome <> 'error' order by at desc limit $2) s`, [environmentId, failures]);
    const startedAt = first?.at ?? now;
    await q("insert into uptime_incidents (org_id, environment_id, started_at, cause) values (app_org(), $1, $2, $3)", [environmentId, startedAt, r.reason ?? "Down"]);
    await queueUptime(q, { projectId: m.project_id, environmentId, event: "uptime.down", url, cause: r.reason ?? "Down", startedAt, appUrl: config.APP_URL });
  } else if ((r.outcome === "up" || r.outcome === "slow") && open) {
    await q("update uptime_incidents set ended_at = $2 where id = $1", [open.id, now]);
    await queueUptime(q, { projectId: m.project_id, environmentId, event: "uptime.up", url, cause: open.cause, startedAt: open.started_at, endedAt: now, appUrl: config.APP_URL });
  }
  return { url, ...r };
}

export interface UptimeTick { checked: number; down: number; pruned: number }

export async function uptimeTick(db: Db, config: Pick<Config, "ALLOW_LOCAL_TARGETS" | "APP_URL" | "UPTIME_RETENTION_DAYS">, o: { probe?: Probe; prune?: boolean; limit?: number } = {}): Promise<UptimeTick> {
  const due = await withContext(db, {}, (q) => q<{ environment_id: string; org_id: string }>("select * from qa_claim_uptime($1)", [o.limit ?? 100]));
  let down = 0;
  // Ten at a time: a slow site doesn't hold up the others for long
  for (let i = 0; i < due.length; i += 10) {
    await Promise.all(due.slice(i, i + 10).map(async (d) => {
      const r = await withContext(db, { orgId: d.org_id }, (q) => checkMonitor(q, d.environment_id, config, o.probe)).catch(() => null);
      if (r?.outcome === "down") down++;
    }));
  }
  const pruned = o.prune ? (await withContext(db, {}, (q) => q<{ n: number }>("select qa_prune_uptime($1, 5000) as n", [config.UPTIME_RETENTION_DAYS])))[0].n : 0;
  return { checked: due.length, down, pruned };
}

export function startUptimeMonitor(db: Db, config: Config, log: (m: string) => void = console.log) {
  let running = false, ticks = 0;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      // Old checks are pruned about every 10 minutes
      const r = await uptimeTick(db, config, { prune: ticks++ % Math.max(1, Math.round(600_000 / config.UPTIME_TICK_MS)) === 0 });
      if (r.down) log(`uptime: ${r.checked} checked, ${r.down} down`);
    } catch (e: any) {
      log(`uptime error: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  }, config.UPTIME_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}
