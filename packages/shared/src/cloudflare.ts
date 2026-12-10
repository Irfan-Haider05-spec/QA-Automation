/**
 * Let a CI runner through Cloudflare's bot protection for one run.
 *
 * GitHub's runners get a new datacenter IP on every run, and Cloudflare's Bot Fight Mode
 * challenges them (WAF rules can't skip it on the Free plan). An IP Access rule set to Allow is
 * matched before it, so each run allows its own IP on the zones the token can see and removes
 * the rule when it ends. Rules left by a run that was killed are removed by later runs once
 * they're over an hour old. The token needs Zone Read and Firewall Services Edit; it is never
 * logged or put into an error message.
 */

export interface CloudflareOptions {
  token: string;
  /** Override for tests */
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface CloudflareZone { id: string; name: string }
export interface AllowedRule { zoneId: string; zone: string; id: string; ip: string; created: boolean }

/** Notes on every rule VeriQ creates; also how it finds its own leftovers */
export const RULE_NOTE = "veriq-run";
/** A documentation-only address (TEST-NET-1): safe to allow and remove when checking a token */
const CHECK_IP = "192.0.2.1";

/** The token form in Cloudflare, already filled in: Zone Read and Firewall Services Edit */
export const CLOUDFLARE_TOKEN_URL =
  "https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=" +
  encodeURIComponent(JSON.stringify([{ key: "zone", type: "read" }, { key: "firewall_services", type: "edit" }])) +
  "&accountId=*&zoneId=all&name=" + encodeURIComponent("VeriQ CI");

/** A Cloudflare API token as Cloudflare issues them */
export const CLOUDFLARE_TOKEN_RE = /^[A-Za-z0-9_-]{30,200}$/;

export class CloudflareError extends Error {}

async function call<T>(o: CloudflareOptions, method: string, path: string, body?: unknown): Promise<T> {
  const f = o.fetch ?? fetch;
  const res = await f(`${o.apiUrl ?? "https://api.cloudflare.com/client/v4"}${path}`, {
    method,
    headers: { authorization: `Bearer ${o.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((e: Error) => { throw new CloudflareError(`Cloudflare didn't answer (${e.message})`); });
  const json = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: Array<{ code: number; message: string }> } | null;
  if (!res.ok || !json?.success) {
    const why = json?.errors?.map((e) => `${e.message} (${e.code})`).join("; ") || `HTTP ${res.status}`;
    throw new CloudflareError(`Cloudflare refused ${method} ${path.split("?")[0].replace(/[0-9a-f]{32}/g, ":id")}: ${why}`);
  }
  return json.result as T;
}

/** The active zones the token can see (its owner picks them when creating it) */
export async function listZones(o: CloudflareOptions): Promise<CloudflareZone[]> {
  const zones = await call<Array<{ id: string; name: string }>>(o, "GET", "/zones?status=active&per_page=50");
  return zones.map((z) => ({ id: z.id, name: z.name }));
}

const target = (ip: string) => (ip.includes(":") ? "ip6" : "ip");

interface Rule { id: string; notes?: string; created_on?: string; configuration: { target: string; value: string } }

/**
 * Allow these IPs on every zone the token can see. Removes VeriQ's own rules older than an hour
 * first. Returns the rules to remove when the run ends; an IP that a rule not made by VeriQ already
 * allows is left alone (created: false, never removed).
 */
export async function allowIps(o: CloudflareOptions, ips: string[], label: string, now = Date.now()): Promise<{ zones: CloudflareZone[]; rules: AllowedRule[]; removedStale: number }> {
  const zones = await listZones(o);
  if (!zones.length) throw new CloudflareError("the token can't see any active zone: give it Zone Read on your site's zone");
  const rules: AllowedRule[] = [];
  let removedStale = 0;
  for (const z of zones) {
    const base = `/zones/${z.id}/firewall/access_rules/rules`;
    const mine = await call<Rule[]>(o, "GET", `${base}?notes=${encodeURIComponent(RULE_NOTE)}&per_page=100`);
    for (const r of mine) {
      if (!r.notes?.startsWith(RULE_NOTE) || !r.created_on || now - Date.parse(r.created_on) < 3_600_000) continue;
      await call(o, "DELETE", `${base}/${r.id}`).catch(() => {});
      removedStale++;
    }
    for (const ip of ips) {
      try {
        const r = await call<Rule>(o, "POST", base, { mode: "whitelist", configuration: { target: target(ip), value: ip }, notes: `${RULE_NOTE} ${label}`.slice(0, 200) });
        rules.push({ zoneId: z.id, zone: z.name, id: r.id, ip, created: true });
      } catch (e) {
        // A rule for this IP already exists: reuse VeriQ's own, leave anyone else's as it is
        const existing = (await call<Rule[]>(o, "GET", `${base}?configuration.target=${target(ip)}&configuration.value=${encodeURIComponent(ip)}&per_page=5`).catch(() => [])).find((r) => r.configuration.value === ip);
        if (!existing) throw e;
        rules.push({ zoneId: z.id, zone: z.name, id: existing.id, ip, created: !!existing.notes?.startsWith(RULE_NOTE) });
      }
    }
  }
  return { zones, rules, removedStale };
}

/** Remove the rules a run created. Never throws: returns the ones that couldn't be removed. */
export async function removeRules(o: CloudflareOptions, rules: AllowedRule[]): Promise<AllowedRule[]> {
  const left: AllowedRule[] = [];
  for (const r of rules.filter((x) => x.created)) {
    await call(o, "DELETE", `/zones/${r.zoneId}/firewall/access_rules/rules/${r.id}`).catch(() => left.push(r));
  }
  return left;
}

/**
 * Check a token before it's handed to a repository: it sees at least one zone and can create and
 * remove an IP Access rule there (with a documentation-only address).
 */
export async function checkToken(o: CloudflareOptions): Promise<CloudflareZone[]> {
  const zones = await listZones(o);
  if (!zones.length) throw new CloudflareError("the token can't see any active zone: give it Zone Read on your site's zone");
  const z = zones[0];
  const base = `/zones/${z.id}/firewall/access_rules/rules`;
  // A check that was interrupted may have left its rule: remove it first
  for (const old of await call<Rule[]>(o, "GET", `${base}?configuration.target=ip&configuration.value=${CHECK_IP}&per_page=5`).catch(() => [] as Rule[])) {
    if (old.notes?.startsWith(RULE_NOTE)) await call(o, "DELETE", `${base}/${old.id}`).catch(() => {});
  }
  const r = await call<Rule>(o, "POST", base, { mode: "whitelist", configuration: { target: "ip", value: CHECK_IP }, notes: `${RULE_NOTE} token check` })
    .catch((e: Error) => { throw new CloudflareError(`the token can't create IP Access rules on ${z.name} (give it Firewall Services Edit): ${e.message}`); });
  await call(o, "DELETE", `${base}/${r.id}`);
  return zones;
}
