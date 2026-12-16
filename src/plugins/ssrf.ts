/**
 * Server-side request forgery: a URL a user supplies must never make the server reach internal
 * addresses.
 *
 * Proof comes two ways:
 *  - a canary: when the API runs on this machine (an app tested inside GitHub, or locally), VeriQ
 *    listens on 127.0.0.1 and sends internal URLs pointing at itself, in every common disguise
 *    (localhost, [::1], 2130706433, 0x7f000001, 127.1, [::ffff:127.0.0.1], 0.0.0.0, localtest.me).
 *    A hit on the listener proves the server fetched an internal address. Our own client follows
 *    no redirects, so every hit came from the server.
 *  - what the answer shows: the cloud metadata address (169.254.169.254) and the canary's own
 *    reply are looked for in answers, for hosted APIs too.
 *
 * Inputs:
 *  - the URL fields the team names (pluginSettings.ssrf.cases, with {{url}} where the URL goes):
 *    each is also sent a public URL. Public accepted while every internal one is refused shows
 *    the protection, and only these cases count as evidence for the readiness item. A write is
 *    sent only to a disposable environment.
 *  - guessed query parameters (url, link, callback, image…) on the API's GET routes, when the API
 *    runs on this machine: read-only, findings only.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import type { HttpResponse } from "../core/http.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { disposable, request, requestSchema } from "./expanded/support.js";
import { readGets } from "./api-reads.js";

const caseSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  /** The request, with {{url}} in its path (query) or anywhere in its JSON body */
  request: requestSchema,
  /** A public URL the field may legitimately take: the positive control */
  publicUrl: z.string().url().regex(/^https?:\/\//).default("https://example.com/"),
}).strict().refine((c) => JSON.stringify(c.request).includes("{{url}}"), "Put {{url}} where the URL goes");
const schema = z.object({
  cases: z.array(caseSchema).max(10).default([]),
  /** Guess URL query parameters on GET routes (only when the API runs on this machine) */
  guess: z.boolean().default(true),
}).strict();

export const GUESSED = ["url", "uri", "link", "src", "source", "target", "dest", "callback", "callback_url", "callbackUrl", "webhook", "webhook_url", "webhookUrl", "image", "image_url", "imageUrl", "avatar", "avatarUrl", "feed", "endpoint", "proxy", "fetch", "file", "document", "site", "preview", "remote", "import"];
const METADATA_MARKERS = /\bami-id\b|\binstance-id\b|local-ipv4|security-credentials|"compute"\s*:\s*\{|computeMetadata|"instanceId"/;

/** Internal URLs in every common disguise, each with its own token (exported for tests) */
export function disguises(port: number, token: string, cloud = true): Array<{ name: string; url: string; token: string }> {
  const t = (n: string) => `${token}-${n}`;
  const path = (n: string) => `/veriq-ssrf/${t(n)}`;
  const list = [
    ["127.0.0.1", `http://127.0.0.1:${port}`], ["localhost", `http://localhost:${port}`], ["[::1]", `http://[::1]:${port}`],
    ["decimal 2130706433", `http://2130706433:${port}`], ["hex 0x7f000001", `http://0x7f000001:${port}`], ["short 127.1", `http://127.1:${port}`],
    ["IPv4-mapped [::ffff:127.0.0.1]", `http://[::ffff:127.0.0.1]:${port}`], ["0.0.0.0", `http://0.0.0.0:${port}`], ["localtest.me (a public name for 127.0.0.1)", `http://localtest.me:${port}`],
  ].map(([name, base]) => ({ name, url: base + path(name.split(" ")[0].replace(/[^\w]/g, "")), token: t(name.split(" ")[0].replace(/[^\w]/g, "")) }));
  if (cloud) list.push({ name: "cloud metadata 169.254.169.254", url: "http://169.254.169.254/latest/meta-data/", token: "" });
  return list;
}

/** A listener on 127.0.0.1 that records which tokens were requested */
async function canary() {
  const hits = new Map<string, { at: number; agent: string }>();
  const server = http.createServer((req, res) => {
    const m = /^\/veriq-ssrf\/([\w-]+)/.exec(req.url ?? "");
    if (m) hits.set(m[1], { at: Date.now(), agent: String(req.headers["user-agent"] ?? "").slice(0, 80) });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(m ? `veriq-canary ${m[1]}` : "veriq-canary");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, hits, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const isLocalUrl = (u: string | undefined) => { try { const h = new URL(u!).hostname.replace(/^\[|\]$/g, ""); return h === "localhost" || h === "::1" || /^127\./.test(h); } catch { return false; } };
const fill = <T>(v: T, url: string): T => JSON.parse(JSON.stringify(v).replaceAll("{{url}}", url.replace(/["\\]/g, "")));
const accepted = (r: HttpResponse) => r.status >= 200 && r.status < 300;

export const ssrfPlugin: QaPlugin = {
  name: "ssrf",
  layer: "api",
  description: "URLs users supply never make the server reach internal addresses (canary listener, disguised addresses, cloud metadata)",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    const c = schema.parse(ctx.config.pluginSettings?.ssrf ?? {});
    const local = isLocalUrl(ctx.config.target.baseUrl);
    if (!c.cases.length && !local) throw new SkipError("Name your API's URL fields in pluginSettings.ssrf.cases: a hosted API can only be tested on fields VeriQ knows take a URL");
    if (c.cases.some((k) => k.request.method !== "GET")) disposable(ctx);
    const can = local ? await canary() : null;
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const reported = new Set<string>();
    try {
      const token = crypto.randomBytes(5).toString("hex");
      // Each case and each spray gets its own tokens: a late hit is credited to what caused it
      let round = 0;
      const fresh = () => disguises(can?.port ?? 80, `${token}${round++}`);
      let variants = fresh();
      const settle = () => new Promise((r) => setTimeout(r, 400));
      /** What one internal URL did: reached the canary, or showed internal content (res absent: a late hit) */
      const judge = async (target: string, v: (typeof variants)[number], res?: HttpResponse) => {
        if (res) await settle();
        const hit = v.token ? can?.hits.get(v.token) : undefined;
        const text = res?.text ?? "";
        const shown = !!res && (METADATA_MARKERS.test(text) || (!!v.token && text.includes(`veriq-canary ${v.token}`)));
        if (!hit && !shown) return false;
        const key = `${target}|${v.name}`;
        if (reported.has(key)) return true;
        reported.add(key);
        findings.push({
          plugin: "ssrf", severity: "critical", category: "security", target, cwe: ["CWE-918"],
          title: `The server fetched an internal address given as ${v.name}`,
          detail: [
            hit ? `VeriQ's listener on 127.0.0.1 received the server's request for ${v.url}${hit.agent ? ` (user agent "${hit.agent}")` : ""}.` : "",
            shown ? "The answer shows what the internal address returned." : "",
            "An attacker can make the server call internal services, admin panels and the cloud metadata address, which hands out the server's cloud credentials.",
          ].filter(Boolean).join("\n"),
          remediation: "Resolve the host before fetching and refuse private, loopback, link-local and metadata addresses (after resolving, so disguised forms and DNS names are caught); connect to the address you checked, don't follow redirects (or check each hop), and allow only http/https. Better still, allow only the domains the feature needs.",
          ...(res ? { evidence: { url: res.url, status: res.status } } : {}),
        });
        return true;
      };

      // The URL fields the team named
      for (const k of c.cases) {
        const target = k.name ?? `${k.request.method} ${k.request.path.split("?")[0]}`;
        variants = fresh();
        const control = await request(ctx, fill(k.request, k.publicUrl));
        let leaked = 0, refused = 0, unclear = 0;
        for (const v of variants) {
          const res = await request(ctx, fill(k.request, v.url)).catch(() => null);
          if (!res) { unclear++; continue; }
          if (await judge(target, v, res)) leaked++;
          else if (res.status >= 400 && res.status < 500) refused++;
          else unclear++;
        }
        const label = `${target}: public URL ${control.status}, ${refused} of ${variants.length} internal refused`;
        if (leaked) cases.push({ name: `${label}, ${leaked} reached`, status: "failed", tags: ["readiness:ssrf"] });
        else if (accepted(control) && refused === variants.length) cases.push({ name: label, status: "passed", tags: ["readiness:ssrf"] });
        else if (!accepted(control)) {
          cases.push({ name: `${target}: even the public URL was refused (${control.status})`, status: "skipped" });
          findings.push({ plugin: "ssrf", severity: "low", category: "env", target, title: `${target} refused the public URL ${k.publicUrl} (${control.status}): the field can't be judged`, detail: "Check the request and account, or give a publicUrl the field accepts." });
        } else {
          // Accepted internal URLs without fetching them where VeriQ could see: not proof either way
          // Even with the canary, a field may store the URL and fetch it later (a webhook URL)
          cases.push({ name: `${label}, ${unclear} accepted but not seen fetched`, status: "skipped" });
          findings.push({ plugin: "ssrf", severity: "low", category: "security", target, title: `${target} accepts internal addresses (${unclear} of ${variants.length}); VeriQ didn't see them fetched`,
            detail: `The field took internal URLs with a 2xx. ${local ? "None reached VeriQ's listener while it watched, but a stored URL can be fetched later." : "On a hosted API VeriQ can't observe the server's outgoing requests."} This is not proof of SSRF, but a validated field refuses such URLs outright.`,
            remediation: "Refuse private, loopback, link-local and metadata addresses when the URL is saved, not only when it is fetched." });
        }
      }

      // Guessed URL parameters on GET routes (read-only; only where the canary can see)
      if (local && c.guess) {
        variants = fresh();
        const spray = variants.filter((v) => ["127001", "localtestme", "decimal", "IPv4mapped"].some((n) => v.token.endsWith(n)));
        for (const r of (await readGets(ctx)).slice(0, 12)) {
          for (const v of spray) {
            const q = GUESSED.map((p) => `${p}=${encodeURIComponent(v.url)}`).join("&");
            const res = await ctx.http!.send({ method: "GET", path: `${r.path}${r.path.includes("?") ? "&" : "?"}${q}`, headers: r.headers, retry: false });
            if (!res.networkError) await judge(`${r.key} (query parameters)`, v, res);
          }
        }
        // Any other hit: a request the server made later, for a guessed parameter
        await settle();
        for (const v of variants) {
          const h = v.token && can!.hits.get(v.token);
          if (h && ![...reported].some((x) => x.endsWith(`|${v.name}`))) await judge("A GET route (query parameters)", v);
        }
        const routes = Math.min(12, (await readGets(ctx)).length);
        if (routes) cases.push({ name: `Guessed URL parameters on ${routes} GET route(s)`, status: findings.some((f) => /query parameters/.test(f.target)) ? "failed" : "passed" });
      }
    } finally {
      await can?.close();
    }
    if (!cases.length) throw new SkipError("Nothing to test: no URL field named and no GET route answered");
    return { findings, cases, stats: { mode: local ? "canary on 127.0.0.1" : "answers only", "internal disguises": disguises(80, "x").length } };
  },
};
