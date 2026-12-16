/**
 * The domain resolves correctly, its policy records are sound and its registration is not about
 * to lapse (readiness "dns"; tls-dns-mail checks configured mail records and certificates).
 *
 * No configuration needed: the hosts are those of the target's base URL and the dashboards. Per
 * host: it resolves; a CNAME that points at a name that no longer exists (a dangling CNAME, the
 * classic subdomain takeover: whoever claims the cloud resource name serves pages on your
 * domain); TTLs over a day (a change or a failover takes that long to spread). Per registered
 * domain: at least two name servers, a CAA record (which certificate authorities may issue for
 * it), SPF and DMARC (with mail: present and enforcing; without mail: a policy that says so,
 * since a domain that sends no mail can still be spoofed), and the registration's expiry date
 * from RDAP (some country domains publish none).
 */
import { Resolver } from "node:dns/promises";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin, type Severity } from "../core/types.js";

export const dnsHealthSchema = z.object({
  /** Hosts to check; default: the target's and the dashboards' hosts */
  hosts: z.array(z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i)).max(20).optional(),
  /** DNS servers to ask ("1.1.1.1", "127.0.0.1:5353"); default: the system's */
  dnsServers: z.array(z.string().max(60)).max(4).optional(),
  warnDays: z.number().int().min(1).max(365).default(30),
  /** RDAP lookup of the registration's expiry; off where the network can't reach rdap.org */
  rdap: z.boolean().default(true),
  rdapUrl: z.string().url().default("https://rdap.org/domain/"),
  maxTtl: z.number().int().min(60).max(604800).default(86400),
}).strict();
type Settings = z.output<typeof dnsHealthSchema>;

/** Second-level labels under which registrations sit one level deeper (example.com.pk, example.co.uk) */
const TWO_LEVEL = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "com.pk", "net.pk", "org.pk", "edu.pk", "gov.pk", "co.in", "net.in", "org.in", "com.br", "net.br",
  "co.jp", "ne.jp", "or.jp", "com.cn", "net.cn", "co.za", "com.sg", "com.my", "com.tr", "com.mx", "co.nz", "com.ar", "com.sa", "com.eg", "com.ng", "co.ke", "com.bd", "com.ph", "com.vn", "co.id", "com.hk", "com.tw", "co.kr", "ae.org", "com.ae"]);
export function registeredDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  const two = labels.slice(-2).join(".");
  return TWO_LEVEL.has(two) && labels.length >= 3 ? labels.slice(-3).join(".") : two;
}

const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? "";
const missing = (e: unknown) => ["ENODATA", "ENOTFOUND", "ENONAME"].includes(code(e));

export interface DnsProblem { severity: Severity; target: string; title: string; detail: string; fix: string }

export async function checkDomain(hosts: string[], s: Settings, resolver = new Resolver({ timeout: 5000, tries: 2 })): Promise<{ problems: DnsProblem[]; notes: string[] }> {
  if (s.dnsServers?.length) resolver.setServers(s.dnsServers);
  const problems: DnsProblem[] = [], notes: string[] = [];
  const add = (p: DnsProblem) => problems.push(p);
  const addresses = async (h: string) => {
    const out: Array<{ address: string; ttl: number }> = [];
    let lastError: unknown = null;
    for (const fn of [(x: string) => resolver.resolve4(x, { ttl: true }), (x: string) => resolver.resolve6(x, { ttl: true })]) {
      try { out.push(...await fn(h)); } catch (e) { if (!missing(e)) throw e; lastError = e; }
    }
    return { out, lastError };
  };
  for (const host of hosts) {
    let cname: string | null = null;
    try { cname = (await resolver.resolveCname(host))[0] ?? null; } catch (e) { if (!missing(e)) throw new Error(`DNS lookup of ${host} failed: ${code(e)}`); }
    const a = await addresses(host);
    if (cname && !a.out.length) {
      const target = await addresses(cname);
      if (!target.out.length) { add({ severity: "high", target: host, title: `${host} points at ${cname}, which no longer exists`,
        detail: `${host} is a CNAME to ${cname}, and ${cname} has no address. If ${cname} is a cloud resource name (a bucket, an app, a site), anyone who creates it serves their own pages, cookies included, on ${host}.`,
        fix: `Remove the CNAME (or point it at a resource you own), and keep DNS records in the same change as the resource they point at.` }); continue; }
    }
    if (!a.out.length) { add({ severity: "high", target: host, title: `${host} doesn't resolve`, detail: `No A or AAAA record${cname ? ` (through ${cname})` : ""}: users and apps can't reach it.`, fix: "Add the record, or remove the host from the configuration." }); continue; }
    const ttl = Math.max(...a.out.map((x) => x.ttl));
    notes.push(`${host}: ${a.out.length} address(es)${cname ? ` via ${cname}` : ""}, TTL ${ttl}s`);
    if (ttl > s.maxTtl) add({ severity: "low", target: host, title: `${host}'s records are cached for ${Math.round(ttl / 3600)} hours`,
      detail: `TTL ${ttl}s: moving the app, failing over or fixing a wrong record takes up to that long to reach every user.`, fix: "Use 300–3600 s for records you may need to change; lower it a day before a planned move." });
  }
  for (const domain of [...new Set(hosts.map(registeredDomain))]) {
    try { const ns = await resolver.resolveNs(domain); notes.push(`${domain}: ${ns.length} name server(s)`);
      if (ns.length < 2) add({ severity: "medium", target: domain, title: `${domain} has only one name server`, detail: `${ns.join(", ")}: if it is down, the whole domain stops resolving.`, fix: "List at least two name servers (DNS providers give four)." });
    } catch (e) { if (!missing(e)) throw new Error(`NS lookup of ${domain} failed: ${code(e)}`); }
    let caa: unknown[] = [];
    try { caa = await resolver.resolveCaa(domain); } catch (e) { if (!missing(e)) notes.push(`${domain}: CAA not readable (${code(e)})`); }
    if (!caa.length) add({ severity: "low", target: domain, title: `${domain} has no CAA record`, detail: "Any certificate authority may issue certificates for the domain; CAA lets you name the ones you use, so a mis-issued certificate is refused.",
      fix: `Add CAA records for your issuers, e.g. ${domain}. CAA 0 issue "letsencrypt.org" (and the CA of your CDN).` });
    const txt = async (name: string) => { try { return (await resolver.resolveTxt(name)).map((p) => p.join("")); } catch (e) { if (missing(e)) return []; throw new Error(`TXT lookup of ${name} failed: ${code(e)}`); } };
    let mx: unknown[] = [];
    try { mx = await resolver.resolveMx(domain); } catch (e) { if (!missing(e)) throw new Error(`MX lookup of ${domain} failed: ${code(e)}`); }
    const spf = (await txt(domain)).filter((r) => /^v=spf1\b/i.test(r));
    const dmarc = (await txt(`_dmarc.${domain}`)).filter((r) => /^v=DMARC1\b/i.test(r));
    if (mx.length) {
      if (spf.length !== 1) add({ severity: "medium", target: domain, title: spf.length ? `${domain} has ${spf.length} SPF records` : `${domain} receives mail but has no SPF record`, detail: spf.length ? "More than one SPF record makes SPF fail for every message." : "Without SPF, receivers can't tell your mail servers from a spoofer's.", fix: "Publish exactly one TXT record starting v=spf1 listing your senders, ending in ~all or -all." });
      else if (/[+?]all\b/i.test(spf[0])) add({ severity: "medium", target: domain, title: `${domain}'s SPF allows everyone`, detail: `${spf[0]}: +all/?all accepts mail from any server.`, fix: "End the record with -all (or ~all while testing)." });
      if (!dmarc.length) add({ severity: "medium", target: `_dmarc.${domain}`, title: `${domain} has no DMARC policy`, detail: "Without DMARC, receivers decide alone what to do with mail that fails SPF/DKIM, and you get no reports of spoofing.", fix: "Publish _dmarc TXT \"v=DMARC1; p=quarantine; rua=mailto:dmarc@…\" and move to p=reject." });
      else if (/(?:^|;)\s*p=none\b/i.test(dmarc[0])) add({ severity: "low", target: `_dmarc.${domain}`, title: `${domain}'s DMARC policy only monitors (p=none)`, detail: "Spoofed mail is still delivered.", fix: "Move to p=quarantine, then p=reject, once reports show your own mail passes." });
    } else if (!(spf.some((r) => /-all\b/i.test(r)) && dmarc.some((r) => /p=reject/i.test(r)))) add({ severity: "low", target: domain, title: `${domain} sends no mail but doesn't say so`,
      detail: "With no MX record, the domain sends no mail, but without SPF \"-all\" and DMARC p=reject anyone can send mail that claims to be from it.", fix: `Publish ${domain} TXT "v=spf1 -all" and _dmarc.${domain} TXT "v=DMARC1; p=reject".` });
  }
  return { problems, notes };
}

/** The registration's expiry date from RDAP, or why there is none */
export async function rdapExpiry(domain: string, base: string): Promise<{ date: Date | null; note: string }> {
  try {
    const res = await fetch(`${base}${encodeURIComponent(domain)}`, { headers: { accept: "application/rdap+json" }, redirect: "follow", signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return { date: null, note: `the registry of .${domain.split(".").pop()} publishes no RDAP data` };
    if (!res.ok) return { date: null, note: `RDAP answered ${res.status}` };
    const j = await res.json() as { events?: Array<{ eventAction: string; eventDate: string }> };
    const ev = j.events?.find((e) => e.eventAction === "expiration");
    return ev ? { date: new Date(ev.eventDate), note: `expires ${ev.eventDate.slice(0, 10)}` } : { date: null, note: "RDAP lists no expiry date" };
  } catch (e) { return { date: null, note: `RDAP not reachable (${(e as Error).message})` }; }
}

export const dnsHealthPlugin: QaPlugin = {
  name: "dns-health",
  layer: "security",
  description: "The app's domain resolves (no dangling CNAMEs), has two or more name servers, CAA, SPF and DMARC, sensible TTLs, and a registration that isn't about to lapse; no configuration needed",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    const s = dnsHealthSchema.parse(ctx.config.pluginSettings?.["dns-health"] ?? {});
    const urls = [ctx.config.target.baseUrl, ...ctx.config.web.apps.map((a) => a.baseUrl)].filter(Boolean) as string[];
    const hosts = s.hosts ?? [...new Set(urls.map((u) => { try { return new URL(u).hostname; } catch { return ""; } }))]
      .filter((h) => h && !/^(localhost|[\d.]+|\[.*\])$/.test(h) && !/\.(local|localhost|test|internal)$/.test(h) && h.includes("."));
    if (!hosts.length) throw new SkipError("No public host name to check (the target is localhost or an IP address)");
    const { problems, notes } = await checkDomain(hosts, s);
    if (s.rdap) for (const domain of [...new Set(hosts.map(registeredDomain))]) {
      const r = await rdapExpiry(domain, s.rdapUrl);
      notes.push(`${domain}: ${r.note}`);
      if (r.date) {
        const days = Math.floor((r.date.getTime() - Date.now()) / 86400_000);
        if (days < s.warnDays) problems.push({ severity: days < 7 ? "high" : "medium", target: domain, title: days < 0 ? `${domain}'s registration has expired` : `${domain}'s registration expires in ${days} day(s)`,
          detail: `The registry lists ${r.date.toISOString().slice(0, 10)}. A lapsed domain stops resolving, and can be registered by someone else.`, fix: "Renew it, and turn on auto-renew with a card that won't expire." });
      }
    }
    const findings: Finding[] = problems.map((p) => ({ plugin: "dns-health", severity: p.severity, category: "config", confidence: "high", target: p.target, key: p.title, readiness: ["dns"], cwe: p.title.includes("no longer exists") ? ["CWE-350"] : undefined,
      title: p.title, detail: p.detail, remediation: p.fix }));
    const cases: CaseResult[] = [{ name: `DNS of ${hosts.join(", ")}: ${notes.join("; ")}`, status: findings.length ? "failed" : "passed", tags: ["readiness:dns"] }];
    return { findings, cases };
  },
};
