/**
 * How the dashboards' own files are cached, from what the browser received while loading a few
 * pages, plus one repeat request per file to see whether the CDN kept it:
 *
 *  - versioned files (a hash in the name) are cached for a long time;
 *  - unversioned scripts and styles, and the HTML itself, are not (else users keep old code after
 *    a deploy: the classic blank page that references deleted bundles);
 *  - text files are compressed;
 *  - the files come through a CDN, which answers a repeat request from its cache.
 *
 * An app running on this machine (127.0.0.1) is skipped: caching is a property of the hosting.
 */
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { isLocal, open, pagesOf, withApp } from "../web/session.js";

export interface Asset { url: string; type: string; status: number; headers: Record<string, string>; bytes: number }

const STATIC_TYPES = new Set(["script", "stylesheet", "image", "font"]);
const TEXT = /\.(m?js|css|svg|json|html?|txt|xml|map)(\?|$)/i;
const SCRIPT_OR_STYLE = /\.(m?js|css)(\?|$)/i;
const DAY = 86_400;
/** Hosting domains teams use for their own files */
const OWN_STATIC_HOSTS = /(\.cloudfront\.net|\.azureedge\.net|\.azurefd\.net|\.b-cdn\.net|\.akamaized\.net|\.fastly\.net|\.r2\.dev|\.netlify\.app|\.vercel\.app|\.pages\.dev|storage\.googleapis\.com|\.s3[.-][\w.-]*amazonaws\.com|\.digitaloceanspaces\.com|\.cdn\.cloudflare\.net)$/i;

/** The registrable part of a host, roughly: example.com, example.co.uk */
export function siteOf(host: string): string {
  const parts = host.toLowerCase().split(".");
  if (parts.length <= 2 || /^\d+$/.test(parts.at(-1)!)) return host.toLowerCase();
  const sld = parts.at(-2)!, tld = parts.at(-1)!;
  return tld.length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(sld) ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
}

/** A file whose name changes with its content: main.3f9a1c2b.js, index-BkQ3x9_a.css, app.js?v=8c1e2f */
export function fingerprinted(url: string): boolean {
  const u = new URL(url);
  const name = u.pathname.split("/").pop() ?? "";
  const hashy = (s: string) => s.length >= 6 && /\d/.test(s) && /[a-z]/i.test(s);
  const segs = name.replace(/\.(m?js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|svg|webp|avif|ico|map)$/i, "").split(/[.\-_~]/);
  if (segs.slice(1).some((s) => hashy(s) && s.length >= 8)) return true;
  if (/^[a-f0-9]{16,}$/i.test(segs[0] ?? "")) return true;
  return [...u.searchParams.entries()].some(([k, v]) => /^(v|ver|version|h|hash|rev|build)$/i.test(k) && hashy(v));
}

export interface CachePolicy { maxAge: number | null; sMaxAge: number | null; immutable: boolean; noCache: boolean; noStore: boolean; priv: boolean }
export function cachePolicy(header: string | undefined): CachePolicy {
  const h = (header ?? "").toLowerCase();
  const num = (k: string) => { const m = new RegExp(`(?:^|[,\\s])${k}=(\\d+)`).exec(h); return m ? Number(m[1]) : null; };
  return { maxAge: num("max-age"), sMaxAge: num("s-maxage"), immutable: /\bimmutable\b/.test(h), noCache: /\bno-cache\b/.test(h) || (/\bmust-revalidate\b/.test(h) && (num("max-age") ?? 0) === 0), noStore: /\bno-store\b/.test(h), priv: /\bprivate\b/.test(h) };
}
const ageText = (s: number) => (s >= DAY ? `${Math.round(s / DAY)} day(s)` : s >= 3600 ? `${Math.round(s / 3600)} hour(s)` : `${Math.round(s / 60)} minute(s)`);

/** Which CDN answered, from its headers */
export function cdnOf(h: Record<string, string>): string | null {
  if (h["cf-cache-status"] || h["cf-ray"]) return "Cloudflare";
  if (h["x-vercel-cache"]) return "Vercel";
  if (h["x-nf-request-id"] || /netlify/i.test(h.server ?? "")) return "Netlify";
  if (h["x-amz-cf-id"] || h["x-amz-cf-pop"] || /cloudfront/i.test(h.via ?? "")) return "CloudFront";
  if (/fastly/i.test(h["x-served-by"] ?? "") || h["fastly-debug-digest"]) return "Fastly";
  if (h["x-azure-ref"] || h["x-msedge-ref"]) return "Azure Front Door / CDN";
  if (/AkamaiGHost/i.test(h.server ?? "") || h["x-akamai-transformed"]) return "Akamai";
  if (h["cdn-cache"] || /BunnyCDN/i.test(h.server ?? "")) return "Bunny CDN";
  if (/varnish/i.test(h.via ?? "") || h["x-varnish"]) return "Varnish";
  if (h["x-cache"] && /\b(HIT|MISS)\b/i.test(h["x-cache"])) return "a CDN";
  return null;
}
/** hit / miss / unknown, from the cache status headers */
export function cacheHit(h: Record<string, string>): "hit" | "miss" | "unknown" {
  const v = [h["cf-cache-status"], h["x-vercel-cache"], h["x-cache"], h["cdn-cache"], h["x-nf-cache-status"], h["cache-status"]].filter(Boolean).join(" ").toUpperCase();
  if (/\b(HIT|STALE|REVALIDATED|UPDATING)\b/.test(v) || /\bHIT\b/.test(h["x-cache-status"]?.toUpperCase() ?? "")) return "hit";
  if (/\b(MISS|EXPIRED|BYPASS|DYNAMIC|PASS|NONE)\b/.test(v)) return "miss";
  if (Number(h.age ?? 0) > 0) return "hit";
  return "unknown";
}

/** What the rules make of the files one app loaded (exported for tests) */
export function judge(app: string, docs: Asset[], assets: Asset[], repeat: Map<string, Record<string, string>>): { findings: Finding[]; cases: CaseResult[]; stats: Record<string, number | string> } {
  const findings: Finding[] = [], cases: CaseResult[] = [];
  const f = (severity: Finding["severity"], title: string, detail: string, remediation: string, list: Asset[], category: Finding["category"] = "performance") => findings.push({
    plugin: "web-caching", severity, category, target: `${app} static files`, title, detail: `${detail}\n${list.slice(0, 6).map((a) => `${new URL(a.url).pathname}  (Cache-Control: ${a.headers["cache-control"] ?? "none"})`).join("\n")}${list.length > 6 ? `\n…and ${list.length - 6} more` : ""}`,
    remediation, evidence: { url: list[0]?.url },
  });
  const versioned = assets.filter((a) => fingerprinted(a.url));
  const plain = assets.filter((a) => !fingerprinted(a.url) && SCRIPT_OR_STYLE.test(new URL(a.url).pathname));

  // Versioned files: their name changes with each build, so they can be cached for a year
  const short = versioned.filter((a) => { const p = cachePolicy(a.headers["cache-control"]); return !p.immutable && (p.noStore || p.noCache || (p.maxAge ?? 0) < 30 * DAY); });
  cases.push({ name: `${app}: versioned files cached long (${versioned.length})`, status: short.length ? "failed" : "passed" });
  if (short.length) f(short.every((a) => (cachePolicy(a.headers["cache-control"]).maxAge ?? 0) >= DAY) ? "low" : "medium",
    `${short.length} of ${versioned.length} versioned file(s) are cached for less than 30 days`,
    "These files have a hash in their name, so a new build gets new names: browsers and the CDN can keep them for a year. Shorter caching makes every visit download them again.",
    'Serve the build folder (assets/, static/, _next/static/) with "Cache-Control: public, max-age=31536000, immutable".', short);

  // Unversioned scripts and styles, and the HTML: long caching keeps old code after a deploy
  const stale = plain.filter((a) => { const p = cachePolicy(a.headers["cache-control"]); return !p.noCache && !p.noStore && (p.maxAge ?? 0) > DAY; });
  cases.push({ name: `${app}: unversioned scripts and styles not cached long (${plain.length})`, status: stale.length ? "failed" : "passed" });
  if (stale.length) f("medium", `${stale.length} script or style file(s) without a version in the name are cached for ${ageText(Math.max(...stale.map((a) => cachePolicy(a.headers["cache-control"]).maxAge ?? 0)))}`,
    "Their name stays the same between deploys, so browsers keep running the old code until the cache runs out.",
    "Add a content hash to the file names in the build (bundlers do this by default), or serve these files with \"Cache-Control: no-cache\" so browsers check for a new version.", stale);

  const cachedHtml = docs.filter((d) => { const p = cachePolicy(d.headers["cache-control"]); return p.immutable || (!p.noCache && !p.noStore && Math.max(p.maxAge ?? 0, 0) > 300); });
  cases.push({ name: `${app}: pages (HTML) revalidated`, status: cachedHtml.length ? "failed" : "passed" });
  if (cachedHtml.length) f(cachedHtml.some((d) => cachePolicy(d.headers["cache-control"]).immutable) ? "high" : "medium",
    `The page HTML is cached for ${ageText(Math.max(...cachedHtml.map((d) => cachePolicy(d.headers["cache-control"]).maxAge ?? 31_536_000)))}`,
    "After a deploy, browsers keep loading the old HTML, which points to script files the new deploy removed: users see a blank page until the cache runs out.",
    'Serve HTML (index.html and every page) with "Cache-Control: no-cache" (or a max-age of a few minutes at most); cache the versioned files instead.', cachedHtml, "regression");

  // Compression of text files over 1 KB
  const raw = [...assets, ...docs].filter((a) => (TEXT.test(new URL(a.url).pathname) || a.type === "document" || a.type === "script" || a.type === "stylesheet")
    && a.bytes > 1024 && !/(gzip|br|zstd|deflate)/i.test(a.headers["content-encoding"] ?? ""));
  cases.push({ name: `${app}: text files compressed`, status: raw.length ? "failed" : "passed" });
  if (raw.length) {
    const kb = Math.round(raw.reduce((s, a) => s + a.bytes, 0) / 1024);
    f(kb > 200 ? "medium" : "low", `${raw.length} text file(s) are sent uncompressed (${kb} KB)`,
      "Scripts, styles and HTML usually shrink to a quarter with gzip or Brotli; uncompressed they load slower, most of all on mobile networks.",
      "Turn on gzip or Brotli for text types on the server or CDN (most CDNs do it when the origin doesn't).", raw);
  }

  // A CDN in front, and whether it keeps the files
  const all = [...docs, ...assets];
  const cdn = all.map((a) => cdnOf(a.headers)).find(Boolean) ?? null;
  cases.push({ name: `${app}: served through a CDN`, status: cdn ? "passed" : "failed" });
  if (!cdn) {
    findings.push({ plugin: "web-caching", severity: "low", category: "performance", target: `${app} static files`, title: "The static files are not served through a CDN",
      detail: `None of the ${all.length} responses carried a CDN's headers (Cloudflare, CloudFront, Fastly, Vercel, Netlify, Akamai, Azure…)${all[0]?.headers.server ? `; the server says "${all[0].headers.server}"` : ""}. Every visitor downloads the files from the origin, however far away.`,
      remediation: "Put a CDN in front of the dashboard's files (Cloudflare, CloudFront, or the hosting's own edge network).", evidence: { url: all[0]?.url } });
  } else {
    const checked = versioned.filter((a) => repeat.has(a.url));
    const missed = checked.filter((a) => cacheHit(repeat.get(a.url)!) === "miss");
    cases.push({ name: `${app}: ${cdn} answers repeat requests from its cache (${checked.length})`, status: checked.length && missed.length / checked.length > 0.5 ? "failed" : "passed" });
    if (checked.length && missed.length / checked.length > 0.5) {
      const why = missed.map((a) => repeat.get(a.url)!["cf-cache-status"]).find(Boolean);
      f("medium", `${cdn} doesn't keep the versioned files: ${missed.length} of ${checked.length} missed its cache on a repeat request`,
        `Each request still goes to the origin.${why === "DYNAMIC" ? ' Cloudflare answered "DYNAMIC": a cache rule, "private"/"no-store", or a Set-Cookie header keeps it from caching these files.' : ""}`,
        "Let the CDN cache the build folder: send a public Cache-Control with a long max-age (no Set-Cookie, no \"private\"), and check the CDN's cache rules for these paths.", missed);
    }
  }

  // Cookies on static files keep shared caches from storing them
  const cookies = assets.filter((a) => a.headers["set-cookie"]);
  if (cookies.length) f("low", `${cookies.length} static file(s) set cookies`, "A Set-Cookie header on a script, style or image stops CDNs and proxies from caching it and sends cookies where they aren't needed.",
    "Don't run session or tracking middleware for static files; serve them before it.", cookies, "config");

  return { findings, cases, stats: { [`${app} files`]: assets.length, [`${app} versioned`]: versioned.length, ...(cdn ? { [`${app} CDN`]: cdn } : {}) } };
}

export const webCachingPlugin: QaPlugin = {
  name: "web-caching",
  layer: "web",
  description: "Caching, compression and CDN of each dashboard's own files and pages",
  needs: ["webApps"],
  async run(ctx: RunContext) {
    const apps = ctx.config.web.apps.filter((a) => a.baseUrl && !isLocal(a.baseUrl));
    if (!apps.length) throw new SkipError("The dashboards run on this machine: caching and CDN are properties of the hosting, so they are tested on a hosted environment");
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const stats: Record<string, number | string> = {};
    for (const app of apps) {
      const site = siteOf(new URL(app.baseUrl!).hostname);
      const own = (u: string) => { try { const h = new URL(u).hostname; return siteOf(h) === site || OWN_STATIC_HOSTS.test(h); } catch { return false; } };
      const docs: Asset[] = [], assets = new Map<string, Asset>();
      const r = await withApp(ctx, app, async ({ page, url }) => {
        page.on("response", async (res) => {
          const req = res.request(), type = req.resourceType();
          if (!own(res.url()) || res.status() >= 400 || res.status() === 304 && type !== "document") return;
          if (type !== "document" && !STATIC_TYPES.has(type)) return;
          const headers = await res.allHeaders().catch(() => ({} as Record<string, string>));
          const sizes = await req.sizes().catch(() => ({ responseBodySize: 0 }));
          const a: Asset = { url: res.url(), type, status: res.status(), headers, bytes: sizes.responseBodySize || Number(headers["content-length"] ?? 0) };
          if (type === "document") { if (req.frame() === page.mainFrame()) docs.push(a); } else if (!assets.has(a.url) && assets.size < 150) assets.set(a.url, a);
        });
        // A fresh browser cache, so every file is really downloaded
        for (const p of await pagesOf(ctx, app, 3)) await open(page, url(p)).catch(() => undefined);
      });
      if (r.loginError) {
        findings.push({ plugin: "web-caching", severity: "high", category: "env", target: `${app.name} login`, title: `Could not log in to the ${app.name} dashboard: ${r.loginError}`, detail: "No files were checked." });
        continue;
      }
      if (!docs.length && !assets.size) continue;
      // One repeat request per versioned file (the browser's load warmed the CDN)
      const repeat = new Map<string, Record<string, string>>();
      for (const a of [...assets.values()].filter((x) => fingerprinted(x.url)).slice(0, 25)) {
        try {
          const res = await fetch(a.url, { redirect: "manual", headers: { "accept-encoding": "br, gzip", "user-agent": "VeriQ caching check" }, signal: AbortSignal.timeout(10_000) });
          await res.arrayBuffer().catch(() => undefined);
          if (res.status < 400) repeat.set(a.url, Object.fromEntries(res.headers.entries()));
        } catch { /* unreachable from here: judged from the browser's load only */ }
      }
      const j = judge(app.name, docs, [...assets.values()], repeat);
      findings.push(...j.findings); cases.push(...j.cases); Object.assign(stats, j.stats);
    }
    // Nothing tested: no evidence either way, so the check is skipped with the reason
    if (!cases.length) throw new SkipError(findings.length ? findings.map((f) => f.title).join("; ") : "No page of the dashboards could be loaded");
    return { findings, cases, stats };
  },
};
