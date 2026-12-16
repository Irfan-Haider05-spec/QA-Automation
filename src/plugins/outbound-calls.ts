/**
 * Calls to other services give up after a set time (readiness "timeouts"), and failed ones are
 * retried with growing waits (readiness "retries"). Read from the code of Node.js, Python and PHP
 * backends.
 *
 * Time limits. A client with no limit waits for ever when the other side stops answering, holding
 * a worker, a database connection and the user's request:
 *  - Node.js: axios (no limit unless axios.defaults.timeout or the instance or the call sets one),
 *    got (none by default), http/https.request without a timeout, fetch without an AbortSignal
 *    (Node's fetch gives up only after 5 minutes: "low");
 *  - Python: requests and its Sessions without timeout= (none by default), urllib's urlopen
 *    without timeout, httpx with timeout=None, aiohttp sessions without a timeout (5 minutes);
 *  - PHP: Guzzle clients without 'timeout' (none by default), curl without CURLOPT_TIMEOUT.
 *  Laravel's Http client (30 s) and httpx (5 s) have limits of their own.
 *
 * Retries. Growing waits come from axios-retry with exponentialDelay, p-retry/async-retry,
 * got's own retry, cockatiel's ExponentialBackoff, tenacity's wait_exponential, urllib3's
 * Retry(backoff_factor=), backoff.expo, Guzzle's retry middleware, Laravel's retry() with a list
 * or a function of the attempt. Retries at a fixed pace (axios-retry without a delay, tenacity
 * without a wait, Laravel retry(3, 100), a loop that sleeps a constant) hammer a struggling
 * service: reported. No retry at all where outside calls are made is reported "low": retry
 * only what is safe to repeat.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { around, blockAfter, callText, codeFiles, lineOf, matches, projectDeps, type CodeFile } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin, type Severity } from "../core/types.js";

export const outboundCallsSchema = z.object({
  /** Files (path prefixes) to leave out */
  ignore: z.array(z.string().max(300)).max(100).default([]),
}).strict();

export interface CallSite { file: string; line: number; client: string; limited: boolean; severity: Severity }
export interface RetrySite { file: string; line: number; how: string; growing: boolean }

/** Every outside call, and whether it has a time limit */
export function scanCalls(files: CodeFile[]): CallSite[] {
  const sites: CallSite[] = [];
  const all = files.map((f) => f.text).join("\n");
  const axiosDefault = /axios\.defaults\.timeout\s*=\s*[1-9]/.test(all);
  for (const f of files) {
    const add = (index: number, client: string, limited: boolean, severity: Severity = "medium") => sites.push({ file: f.rel, line: lineOf(f.text, index), client, limited, severity });
    const t = f.text;
    if (f.lang === "js") {
      // axios instances, and the default instance
      const instances = new Map<string, boolean>();
      for (const { m } of matches(f, /\b(?:const|let|var)\s+(\w+)\s*=\s*axios\.create\(/)) {
        const limited = /\btimeout\s*:/.test(callText(t, m.index + m[0].length - "axios.create(".length));
        instances.set(m[1], limited);
        add(m.index, "axios instance", limited || axiosDefault);
      }
      if (/\bfrom\s+['"]axios['"]|require\(\s*['"]axios['"]\s*\)/.test(t))
        for (const { m } of matches(f, /(?<![\w.])axios(?:\.(get|post|put|patch|delete|head|request))?\(/)) add(m.index, "axios", axiosDefault || /\btimeout\s*:/.test(callText(t, m.index)));
      if (/\bfrom\s+['"]got['"]|require\(\s*['"]got['"]\s*\)/.test(t)) {
        const extended = /got\.extend\(\s*\{[^}]*\btimeout\s*:/.test(t);
        for (const { m } of matches(f, /(?<![\w.])got(?:\.(get|post|put|patch|delete|head|stream))?\(/)) add(m.index, "got", extended || /\btimeout\s*:/.test(callText(t, m.index)));
      }
      for (const { m } of matches(f, /(?<![\w.])https?\.(request|get)\(/))
        add(m.index, `${m[0].split(".")[0]}.${m[1]}`, /\btimeout\s*:/.test(callText(t, m.index)) || /\.setTimeout\(/.test(around(t, m.index, 0, 8)));
      for (const { m } of matches(f, /(?<![\w.$])fetch\(/))
        add(m.index, "fetch", /\bsignal\s*[:,}]|AbortSignal\.timeout|\btimeout\s*:/.test(callText(t, m.index)), "low");
    }
    if (f.lang === "py") {
      const sessions = [...t.matchAll(/^\s*(\w+)\s*=\s*requests\.Session\(\)/gm)].map((m) => m[1]);
      for (const { m } of matches(f, new RegExp(`\\b(requests${sessions.map((s) => `|${s}`).join("")})\\.(get|post|put|patch|delete|head|options|request)\\(`)))
        add(m.index, m[1] === "requests" ? "requests" : "requests Session", /\btimeout\s*=/.test(callText(t, m.index)));
      for (const { m } of matches(f, /\burlopen\(/)) add(m.index, "urlopen", /\btimeout\s*=|,\s*\d+(\.\d+)?\s*\)$/.test(callText(t, m.index)));
      for (const { m } of matches(f, /\bhttpx\.(?:get|post|put|patch|delete|request|Client|AsyncClient)\(/))
        if (/\btimeout\s*=\s*None\b/.test(callText(t, m.index))) add(m.index, "httpx", false);
      for (const { m } of matches(f, /\baiohttp\.ClientSession\(/)) add(m.index, "aiohttp", /\btimeout\s*=/.test(callText(t, m.index)), "low");
    }
    if (f.lang === "php") {
      for (const { m } of matches(f, /\bnew\s+\\?(?:GuzzleHttp\\)?Client\(/))
        if (/Guzzle/i.test(t)) add(m.index, "Guzzle", /['"]timeout['"]\s*=>\s*[1-9]/.test(callText(t, m.index)));
      if (/\bcurl_init\(/.test(t)) for (const { m } of matches(f, /\bcurl_init\(/)) add(m.index, "curl", /CURLOPT_(CONNECT)?TIMEOUT(_MS)?/.test(t));
    }
  }
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Retry policies in the code, and whether their waits grow */
export function scanRetries(files: CodeFile[]): RetrySite[] {
  const out: RetrySite[] = [];
  for (const f of files) {
    const t = f.text;
    const add = (index: number, how: string, growing: boolean) => out.push({ file: f.rel, line: lineOf(t, index), how, growing });
    if (f.lang === "js") {
      for (const { m } of matches(f, /\baxiosRetry\(/)) add(m.index, "axios-retry", /exponentialDelay|retryDelay\s*:\s*\(?\s*\w*\s*\)?\s*=>[^,}]*(\*\*|Math\.pow|\*\s*2|<<)/.test(callText(t, m.index)));
      for (const { m } of matches(f, /\b(pRetry|retry)\(\s*(async\s*)?\(/)) if (/p-retry|async-retry|['"]retry['"]/.test(t)) add(m.index, m[1] === "pRetry" ? "p-retry" : "async-retry", !/\bfactor\s*:\s*1\b/.test(callText(t, m.index)));
      for (const { m } of matches(f, /\bnew\s+ExponentialBackoff\(/)) add(m.index, "cockatiel ExponentialBackoff", true);
      for (const { m } of matches(f, /\bnew\s+ConstantBackoff\(/)) add(m.index, "cockatiel ConstantBackoff", false);
      if (/\bfrom\s+['"]got['"]|require\(\s*['"]got['"]\s*\)/.test(t) && !/retry\s*:\s*\{\s*limit\s*:\s*0/.test(t)) for (const { m } of matches(f, /(?<![\w.])got[.(]/)) { add(m.index, "got's own retry", true); break; }
    }
    if (f.lang === "py") {
      for (const { m } of matches(f, /@(?:tenacity\.)?retry\(/)) { const c = callText(t, m.index + 1); add(m.index, "tenacity", /wait_(random_)?exponential|wait_incrementing|wait_chain/.test(c)); }
      for (const { m } of matches(f, /\bRetry\(/)) if (/urllib3|requests\.adapters|HTTPAdapter/.test(t)) add(m.index, "urllib3 Retry", /backoff_factor\s*=\s*(0?\.\d*[1-9]|[1-9])/.test(callText(t, m.index)));
      for (const { m } of matches(f, /@backoff\.on_(exception|predicate)\(\s*backoff\.(\w+)/)) add(m.index, `backoff.${m[2]}`, m[2] !== "constant");
      for (const { m } of matches(f, /@stamina\.retry\(/)) add(m.index, "stamina", true);
    }
    if (f.lang === "php") {
      for (const { m } of matches(f, /Middleware::retry\(/)) add(m.index, "Guzzle retry middleware", true);
      for (const { m } of matches(f, /(?:->|::)retry\(\s*([^,)]+)\s*(?:,\s*([^,)]+))?/)) {
        const delay = (m[2] ?? "").trim();
        add(m.index, "Laravel Http retry", /^\[/.test(m[1].trim()) || /fn\s*\(|function\s*\(/.test(delay) || /\$attempt/.test(delay));
      }
    }
    // A loop that retries a call and sleeps between attempts: growing if the wait is computed from the attempt or multiplied each time
    for (const { m } of matches(f, /\b(for|while)\b[^\n{:]*\b(attempt|retr(y|ies)|tries)\w*/i)) {
      const body = blockAfter(t, m.index, f.lang, 2000);
      const sleep = /setTimeout\([^,]+,\s*([^;\n]+?)\)\s*\)?\s*;?\s*$|setTimeout\([^,]+,\s*([^)]+)\)|(?:time\.|asyncio\.)?sleep\(\s*([^)]+)\)|\busleep\(\s*([^)]+)\)/m.exec(body);
      if (!sleep || !/fetch\(|axios|got\(|requests\.|urlopen|Guzzle|->(get|post|request)\(|curl_exec|Http::|\.(get|post)\(/.test(body)) continue;
      const delay = sleep.slice(1).find(Boolean) ?? "";
      const growing = /\*\*|Math\.pow|pow\(|\*\s*2\b|<<|attempt|retr|tries|backoff/i.test(delay) || /\b\w+\s*\*=\s*\d|\b(\w+)\s*=\s*\1\s*\*\s*\d/.test(body);
      add(m.index, "a retry loop", growing);
    }
  }
  return out;
}

export const outboundCallsPlugin: QaPlugin = {
  name: "outbound-calls",
  layer: "static",
  description: "Calls to other services have a time limit, and failed ones are retried with growing waits (Node.js, Python and PHP code)",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = outboundCallsSchema.parse(ctx.config.pluginSettings?.["outbound-calls"] ?? {});
    if (ctx.config.backend.none) throw new SkipError("No backend source to read (backend: false)");
    const warnings: string[] = [];
    const files = codeFiles(ctx.config.backend.dir, warnings).filter((f) => !s.ignore.some((p) => f.rel.startsWith(p)));
    const calls = scanCalls(files);
    if (!calls.length) throw new SkipError(`No calls to other services found in ${files.length} source file(s)`);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const deps = projectDeps(ctx.config.backend.dir);

    // ── Time limits ──
    const open = calls.filter((c) => !c.limited);
    const groups = new Map<string, CallSite[]>();
    for (const c of open) groups.set(`${c.file}|${c.client}`, [...(groups.get(`${c.file}|${c.client}`) ?? []), c]);
    for (const [, g] of groups) {
      const c = g[0];
      findings.push({
        plugin: "outbound-calls", severity: g.some((x) => x.severity === "medium") ? "medium" : "low", category: "performance", confidence: "medium",
        target: `${c.file}:${c.line}`, key: `timeout:${c.file}:${c.client}`, readiness: ["timeouts"], cwe: ["CWE-400"],
        title: `${c.file}: ${g.length} ${c.client} call${g.length === 1 ? "" : "s"} without a time limit`,
        detail: `Line${g.length === 1 ? "" : "s"} ${g.map((x) => x.line).join(", ")}. ${c.client === "fetch" || c.client === "aiohttp"
          ? `${c.client} gives up only after 5 minutes`
          : `${c.client} has no time limit unless one is set`}: when the other service stops answering, each request waits, holding a worker (and often a database connection) until the app runs out of them.`,
        remediation: {
          axios: "Set one for every call: axios.defaults.timeout = 10_000 at start-up, or timeout in axios.create({ timeout: 10_000 }).",
          "axios instance": "Add timeout to axios.create({ timeout: 10_000 }).",
          got: "Pass timeout: { request: 10_000 } (or set it once with got.extend).",
          fetch: "Pass signal: AbortSignal.timeout(10_000) to fetch.",
          requests: "Pass timeout=(3.05, 10) (connect, read) to every requests call; requests has no default.",
          "requests Session": "Pass timeout= to every call on the Session (a Session has no default either), or wrap it in an adapter that sets one.",
          urlopen: "Pass timeout=10 to urlopen.",
          httpx: "Don't pass timeout=None; httpx's default is 5 s, or set httpx.Timeout(10.0).",
          aiohttp: "Create the session with timeout=aiohttp.ClientTimeout(total=10).",
          Guzzle: "Create the client with ['timeout' => 10, 'connect_timeout' => 3].",
          curl: "Set CURLOPT_CONNECTTIMEOUT and CURLOPT_TIMEOUT on each handle.",
        }[c.client] ?? "Set a connect and a read time limit on the call.",
      });
    }
    cases.push({ name: `time limits: ${calls.length} outside call(s), ${open.length} without one`, status: open.length ? "failed" : "passed", tags: ["readiness:timeouts"] });

    // ── Retries ──
    const retries = scanRetries(files);
    const fixed = retries.filter((r) => !r.growing);
    for (const r of fixed) findings.push({
      plugin: "outbound-calls", severity: "medium", category: "performance", confidence: "medium", target: `${r.file}:${r.line}`, key: `fixed:${r.file}:${r.line}`, readiness: ["retries"],
      title: `${r.file}:${r.line}: ${r.how} retries at a fixed pace`,
      detail: `${r.how} retries without growing the wait between attempts. When the other service is struggling, every caller retrying at once keeps it down (a retry storm).`,
      remediation: "Grow the wait each attempt, with jitter: axios-retry's exponentialDelay, tenacity's wait_random_exponential, urllib3 Retry(backoff_factor=0.5), Laravel ->retry([100, 400, 1600]), or delay = base * 2 ** attempt + random. Retry only what is safe to repeat (GETs, or writes with an idempotency key).",
    });
    const libs = ["axios-retry", "p-retry", "async-retry", "got", "cockatiel", "tenacity", "backoff", "stamina", "retrying"].filter((n) => deps.names.has(n));
    if (!retries.length) findings.push({
      plugin: "outbound-calls", severity: "low", category: "performance", confidence: "low", target: ctx.config.backend.dir, key: "no-retries", readiness: ["retries"],
      title: "Failed outside calls are never retried",
      detail: `${calls.length} outside call(s) and no retry policy in the code${libs.length ? ` (${libs.join(", ")} installed but not used)` : ""}: a dropped connection or a brief 503 from the other service becomes an error for the user.`,
      remediation: "Retry what is safe to repeat (reads, and writes with an idempotency key) two or three times with growing waits and jitter, and stop sooner than the caller's own time limit.",
    });
    cases.push({ name: `retries: ${retries.length} polic${retries.length === 1 ? "y" : "ies"}${retries.length ? ` (${retries.map((r) => `${r.how}${r.growing ? "" : ", fixed pace"}`).join("; ")})` : ""}`,
      status: !retries.length || fixed.length ? "failed" : "passed", tags: ["readiness:retries"] });
    for (const w of warnings.slice(0, 5)) ctx.log.warn(`outbound-calls: ${w}`);
    return { findings, cases, stats: { "outside calls": calls.length, "without a time limit": open.length, "retry policies": retries.length } };
  },
};
