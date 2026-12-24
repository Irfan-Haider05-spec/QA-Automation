/**
 * Environments: where tests run (staging API URL, dashboard URLs).
 *
 * Domain verification: no live test may target a domain the customer hasn't
 * proven they control, so the platform can't be used to attack third parties.
 * Proof is either a DNS TXT record or a file under /.well-known/ (usually one route in the app).
 * A failed check says what each method actually found, so the fix is obvious.
 * Only owners/admins may mark an environment disposable (write tests allowed).
 */
import dns from "node:dns/promises";
import { Router, type Request } from "express";
import { z } from "zod";
import { auth } from "../../middleware/auth.js";
import { ApiError, forbidden, handle, notFound, validate, zName } from "../../lib/http.js";
import { audit, deps, loadEnvironment, loadProject, scoped } from "../../lib/context.js";
import { randomToken } from "../../lib/crypto.js";
import { isLoopbackUrl } from "@qa/shared";

export const EnvironmentsRouter = Router({ mergeParams: true });

export const zUrl = z.string().url().max(500).refine((u) => /^https?:\/\//.test(u), "must start with http:// or https://");
export const zWebApp = z.object({ name: z.string().min(1).max(40).regex(/^[A-Za-z0-9_-]+$/), baseUrl: zUrl, loginPath: z.string().max(200).default("/login"), account: z.string().max(60).optional() });
const zEnvBody = z.object({
  name: zName,
  apiBaseUrl: zUrl.nullable().optional(),
  webApps: z.array(zWebApp).max(10).optional(),
  disposable: z.boolean().optional(),
});

/**
 * runsInGitHub: the environment's URLs are on 127.0.0.1/localhost, so the app runs inside GitHub's
 * runner for each CI run: no domain to verify, nothing VeriQ's server can reach. With
 * ALLOW_LOCAL_TARGETS (dev and tests, where VeriQ and the site share one machine) it is an
 * ordinary server.
 */
const shape = (req: Request, e: any) => ({
  ...e,
  runsInGitHub: !deps(req).config.ALLOW_LOCAL_TARGETS && [e.apiBaseUrl, ...(e.webApps ?? []).map((w: any) => w.baseUrl)].some((u: string | null) => isLoopbackUrl(u)),
});

const ENV_COLUMNS = `id, project_id as "projectId", name, api_base_url as "apiBaseUrl", web_apps as "webApps", disposable, domain, verified_at as "verifiedAt", created_at as "createdAt"`;

/** The host (with port) every URL of the environment must share; verification covers exactly this host */
function hostOf(apiBaseUrl?: string | null, webApps?: Array<{ baseUrl: string }>) {
  const first = apiBaseUrl ?? webApps?.[0]?.baseUrl;
  return first ? new URL(first).host.toLowerCase() : null;
}

function assertDisposableAllowed(req: Request, disposable: boolean | undefined) {
  if (disposable && !["owner", "admin"].includes(req.member!.role)) throw forbidden("Only owners and admins can mark an environment disposable");
}

/**
 * Hosting domains whose subdomains are handed out to customers: nobody can add DNS records under
 * them, so only the file/route method works there. Matched as a suffix of the hostname.
 */
const SHARED_HOSTS = [
  "onrender.com", "vercel.app", "netlify.app", "herokuapp.com", "up.railway.app", "railway.app", "fly.dev",
  "pages.dev", "workers.dev", "azurewebsites.net", "azurestaticapps.net", "appspot.com", "run.app", "web.app",
  "firebaseapp.com", "github.io", "gitlab.io", "ngrok-free.app", "ngrok.io", "ngrok.app", "replit.app", "repl.co",
  "glitch.me", "koyeb.app", "deno.dev", "amplifyapp.com", "cloudfront.net", "elasticbeanstalk.com", "surge.sh",
  "b4a.run", "ondigitalocean.app", "trycloudflare.com", "loca.lt",
];
const sharedHostOf = (hostname: string) => SHARED_HOSTS.find((h) => hostname === h || hostname.endsWith(`.${h}`)) ?? null;

const instructions = (req: Request, env: { domain: string | null; verification_token: string; api_base_url: string | null; web_apps: any[] }) => {
  if (!env.domain) return null;
  const scheme = new URL(env.api_base_url ?? env.web_apps?.[0]?.baseUrl).protocol;
  const hostname = env.domain.split(":")[0];
  return {
    domain: env.domain,
    dns: { type: "TXT", name: `_qa-verify.${hostname}`, value: `qa-verify=${env.verification_token}` },
    file: { url: `${scheme}//${env.domain}/.well-known/qa-verification.txt`, content: env.verification_token },
    httpAllowed: deps(req).config.ALLOW_HTTP_VERIFICATION,
    /** e.g. "onrender.com": DNS records can't be added there, use the file/route */
    sharedHost: sharedHostOf(hostname),
  };
};

EnvironmentsRouter.get(
  "/",
  auth(),
  validate({}),
  handle(async (req, res) => {
    const environments = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      return q(`select ${ENV_COLUMNS} from environments where project_id = $1 order by created_at`, [req.params.projectId]);
    });
    res.json({ environments: environments.map((e) => shape(req, e)) });
  }),
);

EnvironmentsRouter.post(
  "/",
  auth("owner", "admin", "developer"),
  validate({ body: zEnvBody }),
  handle(async (req, res) => {
    const b = req.body;
    assertDisposableAllowed(req, b.disposable);
    const domain = hostOf(b.apiBaseUrl, b.webApps);
    const hosts = new Set([b.apiBaseUrl, ...(b.webApps ?? []).map((w: any) => w.baseUrl)].filter(Boolean).map((u: string) => new URL(u).host.toLowerCase()));
    if (hosts.size > 1) throw new ApiError(400, "multiple_domains", "All URLs of one environment must share one host so a single verification covers them. Create one environment per host.");
    const environment = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      const [e] = await q(
        `insert into environments (org_id, project_id, name, api_base_url, web_apps, disposable, domain, verification_token) values (app_org(), $1, $2, $3, $4, $5, $6, $7) returning ${ENV_COLUMNS}`,
        [req.params.projectId, b.name, b.apiBaseUrl ?? null, JSON.stringify(b.webApps ?? []), b.disposable ?? false, domain, randomToken(18)],
      );
      await audit(q, req, "environment.created", "environment", e.id, { name: b.name, domain, disposable: b.disposable ?? false });
      return e;
    });
    res.status(201).json({ environment: shape(req, environment) });
  }),
);

EnvironmentsRouter.patch(
  "/:environmentId",
  auth("owner", "admin", "developer"),
  validate({ body: zEnvBody.partial() }),
  handle(async (req, res) => {
    const b = req.body;
    assertDisposableAllowed(req, b.disposable);
    const environment = await scoped(req, async (q) => {
      const cur = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
      const apiBaseUrl = b.apiBaseUrl !== undefined ? b.apiBaseUrl : cur.api_base_url;
      const webApps = b.webApps ?? cur.web_apps;
      const hosts = new Set([apiBaseUrl, ...webApps.map((w: any) => w.baseUrl)].filter(Boolean).map((u: string) => new URL(u).host.toLowerCase()));
      if (hosts.size > 1) throw new ApiError(400, "multiple_domains", "All URLs of one environment must share one host");
      const domain = hostOf(apiBaseUrl, webApps);
      const domainChanged = domain !== cur.domain;
      const [e] = await q(
        `update environments set name = coalesce($2, name), api_base_url = $3, web_apps = $4, disposable = coalesce($5, disposable), domain = $6,
           verified_at = case when $7::boolean then null else verified_at end,
           verification_token = case when $7::boolean then $8 else verification_token end
         where id = $1 returning ${ENV_COLUMNS}`,
        [cur.id, b.name ?? null, apiBaseUrl, JSON.stringify(webApps), b.disposable ?? null, domain, domainChanged, randomToken(18)],
      );
      await audit(q, req, "environment.updated", "environment", cur.id, { ...b, domainChanged });
      return e;
    });
    res.json({ environment: shape(req, environment) });
  }),
);

EnvironmentsRouter.delete(
  "/:environmentId",
  auth("owner", "admin"),
  validate({}),
  handle(async (req, res) => {
    await scoped(req, async (q) => {
      const e = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
      await q("delete from environments where id = $1", [e.id]);
      await audit(q, req, "environment.deleted", "environment", e.id, { name: e.name });
    });
    res.status(204).end();
  }),
);

EnvironmentsRouter.get(
  "/:environmentId/verification",
  auth("owner", "admin", "developer"),
  validate({}),
  handle(async (req, res) => {
    const out = await scoped(req, async (q) => {
      const e = await loadEnvironment(q, req, req.params.projectId, req.params.environmentId);
      return { verified: !!e.verified_at, verifiedAt: e.verified_at, instructions: instructions(req, e) };
    });
    res.json(out);
  }),
);

interface Check { ok: boolean; detail: string }

async function checkDns(hostname: string, token: string): Promise<Check> {
  const name = `_qa-verify.${hostname}`, want = `qa-verify=${token}`;
  try {
    const records = (await dns.resolveTxt(name)).map((parts) => parts.join("").trim());
    if (records.includes(want)) return { ok: true, detail: `Found the TXT record ${name}.` };
    return { ok: false, detail: `${name} has TXT ${records.length === 1 ? "a record" : "records"}, but none is exactly ${want}.` };
  } catch {
    return { ok: false, detail: `No TXT record named ${name} yet. New DNS records can take a few minutes (sometimes an hour) to appear.` };
  }
}

/** Free hosting plans (Render, Railway…) sleep and can take most of a minute to answer the first request */
const FILE_TIMEOUT_MS = 30_000;

async function checkFile(url: string, token: string): Promise<Check> {
  let r: Response;
  try {
    r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(FILE_TIMEOUT_MS), headers: { "user-agent": "VeriQ-verification" } });
  } catch (e) {
    return (e as Error).name === "TimeoutError"
      ? { ok: false, detail: `${url} didn't answer within ${FILE_TIMEOUT_MS / 1000} seconds. If the server sleeps when idle, open the link once to wake it, then check again.` }
      : { ok: false, detail: `${url} couldn't be reached. Check that the app is deployed and the address is right.` };
  }
  if (r.status >= 300 && r.status < 400) {
    const to = r.headers.get("location");
    return { ok: false, detail: `${url} redirects${to ? ` to ${to.slice(0, 200)}` : ""}. Serve the text at this exact address, without a redirect.` };
  }
  if (r.status === 404) return { ok: false, detail: `${url} answered 404 (not found): the route isn't in the deployed app yet. Add it, deploy, then check again.` };
  if (r.status === 401 || r.status === 403) return { ok: false, detail: `${url} answered ${r.status}: it needs a login. Add the route before your auth middleware so it's public.` };
  if (!r.ok) return { ok: false, detail: `${url} answered ${r.status}.` };
  const body = (await r.text().catch(() => "")).trim();
  // The bare code is asked for; the DNS-style "qa-verify=<code>" is accepted too (a common copy slip)
  if (body === token || body === `qa-verify=${token}`) return { ok: true, detail: `Found the code at ${url}.` };
  if (/^<(!doctype|html|head|body)/i.test(body)) return { ok: false, detail: `${url} answered with a web page instead of the code: often the app's own 404 page or a front-end catch-all route. The route must return only the code as plain text.` };
  const seen = body.replace(/\s+/g, " ").slice(0, 60);
  return { ok: false, detail: `${url} answered, but with ${seen ? `"${seen}${body.length > 60 ? "…" : ""}"` : "an empty body"} instead of the code.` };
}

EnvironmentsRouter.post(
  "/:environmentId/verify",
  auth("owner", "admin", "developer"),
  validate({}),
  handle(async (req, res) => {
    const e = await scoped(req, (q) => loadEnvironment(q, req, req.params.projectId, req.params.environmentId));
    const ins = instructions(req, e);
    if (!ins) throw new ApiError(400, "no_domain", "Add an API or dashboard URL to this environment first");
    if (e.verified_at) return res.json({ verified: true, method: "already", verifiedAt: e.verified_at });
    const isHttp = ins.file.url.startsWith("http://"), httpRefused = isHttp && !deps(req).config.ALLOW_HTTP_VERIFICATION;
    // Both checks run together, so a slow sleeping server doesn't add the DNS lookup's time
    const [file, dnsCheck] = await Promise.all([
      httpRefused ? Promise.resolve<Check>({ ok: false, detail: `The file check needs https://; ${ins.file.url} is plain http.` }) : checkFile(ins.file.url, e.verification_token),
      ins.sharedHost ? Promise.resolve<Check>({ ok: false, detail: `${ins.sharedHost} is shared hosting: DNS records can't be added under it, so use the route.` }) : checkDns(ins.domain.split(":")[0], e.verification_token),
    ]);
    if (!file.ok && !dnsCheck.ok) {
      return res.status(422).json({
        error: { code: "not_verified", message: `Not verified yet. ${file.detail}`, details: { checks: { file: file.detail, dns: dnsCheck.detail } } },
        instructions: ins,
      });
    }
    const method = file.ok ? "file" : "dns";
    const updated = await scoped(req, async (q) => {
      const [u] = await q("update environments set verified_at = now() where id = $1 returning verified_at as \"verifiedAt\"", [e.id]);
      if (!u) throw notFound("Environment");
      await audit(q, req, "environment.verified", "environment", e.id, { method, domain: ins.domain });
      return u;
    });
    res.json({ verified: true, method, verifiedAt: updated.verifiedAt });
  }),
);
