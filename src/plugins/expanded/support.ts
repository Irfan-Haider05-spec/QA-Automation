import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { RunContext } from "../../core/context.js";
import { SkipError, type Finding, type QaPlugin, type Severity } from "../../core/types.js";
import type { HttpRequest, HttpResponse } from "../../core/http.js";

export const localPath = z.string().min(1).max(2048).refine((p) => p.startsWith("/") && !p.startsWith("//") && !/[\\\r\n]/.test(p), "Expected a same-origin absolute path");
export const requestSchema = z.object({ method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"), path: localPath,
  account: z.string().optional(), json: z.unknown().optional() }).strict();
export const activeCaseSchema = requestSchema.extend({ expectedStatuses: z.array(z.number().int().min(100).max(599)).min(1).max(20) });

export function settings<S extends z.ZodTypeAny>(ctx: RunContext, name: string, schema: S): z.output<S> {
  return schema.parse(ctx.config.pluginSettings?.[name] ?? {});
}
export function configured(ctx: RunContext, name: string) {
  return Object.hasOwn(ctx.config.pluginSettings ?? {}, name) ? null : `Configure pluginSettings["${name}"] to enable this check`;
}
export function disposable(ctx: RunContext) {
  if (!ctx.config.allowMutations || !ctx.config.disposable) throw new SkipError("Requires allowMutations AND disposable with explicitly provisioned QA data");
}
/** What to do about the browser checks' findings, by check and title (the rest get a general next step) */
const BROWSER_FIXES: Record<string, string> = {
  "web-client-security:Credential-like keys in localStorage": "Keep tokens out of localStorage, where any script on the page can read them: use an HttpOnly, Secure, SameSite cookie, or keep the token in memory.",
  "web-client-security:Mixed-content resource declared": "Load every script, style, image and API call over https:// (or a relative URL); browsers block or warn on http:// parts of an https page.",
  "web-client-security:Third-party script lacks integrity metadata": "Add an integrity (SRI) hash and crossorigin=\"anonymous\" to each external script tag, or host the script yourself.",
  "web-client-security:Query input permits an external HTTP redirect": "Redirect only to paths of this site (or a list of allowed hosts); ignore any full URL taken from the query string.",
  "web-client-security:Query input causes an external browser navigation": "Navigate only to relative paths or allowed hosts; never pass a URL from the query string to location or window.open.",
  "web-client-security:Query input runs as a javascript: navigation": "Accept only http(s) URLs or relative paths before navigating; reject javascript: and data: URLs.",
  "web-client-security:Query input executed browser script": "Render query values as text, never as HTML (no innerHTML or dangerouslySetInnerHTML with them), and add a Content-Security-Policy.",
  "web-client-security:Query input broke out of an HTML attribute and executed script": "Escape values placed in attributes, or set them through the framework's attribute binding instead of building HTML strings.",
  "web-client-security:Query input broke out of a script string and executed": "Don't build script text from query values; pass data as JSON in a data attribute or an API response.",
  "web-client-security:Query input became a javascript: URL in the page": "Allow only http(s) or relative URLs in links built from input; reject javascript: URLs.",
  "web-forms:Invalid form input caused an error": "Validate the field before sending and handle the API's 400 answer, showing the message next to the field instead of failing.",
  "web-forms:Invalid form input has no visible rejection": "Show a message next to the field when the input is invalid (required, format, length), and don't send the form until it is valid.",
  "cross-browser:Blank page": "Open the page in that browser and width: a script it doesn't support (or a polyfill missing from the build) usually stops the render; fix it or add the polyfill.",
  "cross-browser:Uncaught browser error": "Open the page in that browser: the console shows the error. Usually a browser API or syntax the build doesn't transpile for it.",
  "cross-browser:Horizontal viewport overflow": "Find the element wider than the screen at that width (a fixed width, a table or a long word) and let it wrap or scroll inside its own box.",
  "links-seo:Missing page title or description": "Give the page a <title> and a <meta name=\"description\">, set per page by the router.",
  "links-seo:Broken images": "Fix the image paths or upload the missing files; the detail says how many didn't load.",
  "privacy-consent:Configured tracker contacted before consent": "Load the analytics or ad scripts only after the visitor accepts in the consent banner.",
  "privacy-consent:Privacy link not found on observed page": "Add a link to the privacy policy where users can see it, usually in the footer and on sign-up.",
  "privacy-consent:Sensitive parameter name in a request URL": "Send personal data and credentials in the request body or headers, never in the URL, where logs and analytics keep them.",
  "bundle-budget:JavaScript bundle budget exceeded": "Split the largest chunks (load pages and heavy libraries on demand), and remove unused dependencies.",
  "bundle-budget:JavaScript bundle growth exceeded": "Find what this change added to the bundle (a new dependency or an import of a whole library) and load it on demand or replace it.",
  "i18n-rtl:Missing translation keys": "Add the listed keys to the translation file of that language.",
  "i18n-rtl:RTL page layout mismatch": "Set dir=\"rtl\" on the page for right-to-left languages and use logical CSS properties (margin-inline-start, not margin-left).",
};

export function issue(plugin: string, title: string, target: string, detail: string, severity: Severity = "high", category: Finding["category"] = "security", cwe?: string): Finding {
  return { plugin, title, target, detail, severity, category, confidence: "high", ...(cwe ? { cwe: [cwe] } : {}),
    remediation: BROWSER_FIXES[`${plugin}:${title}`] ?? (category === "security" ? "Enforce the expected policy on the server and add a regression test for this case." : "Correct the reported behavior and rerun the same check.") };
}
export function readJson(ctx: RunContext, file: string): unknown {
  const resolved = path.resolve(ctx.configDir, file);
  if (fs.statSync(resolved).size > 20 * 1024 * 1024) throw new Error("Report exceeds 20 MiB");
  return JSON.parse(fs.readFileSync(resolved, "utf8"));
}
export async function request(ctx: RunContext, spec: z.output<typeof requestSchema>, extras: Partial<HttpRequest> = {}): Promise<HttpResponse> {
  if (!ctx.http) throw new Error("HTTP client unavailable");
  let headers: Record<string, string> | undefined;
  if (spec.account) {
    headers = await ctx.auth?.header(spec.account);
    if (!headers) throw new Error(`QA account ${spec.account} could not authenticate`);
  }
  const res = await ctx.http.send({ method: spec.method, path: spec.path, json: spec.json, retry: false, ...extras, headers: { ...headers, ...extras.headers } });
  if (res.networkError) throw new Error(`Probe failed: ${res.networkError}`);
  return res;
}
export function checkedPlugin<S extends z.ZodTypeAny>(name: string, layer: QaPlugin["layer"], description: string, schema: S,
  run: (ctx: RunContext, config: z.output<S>) => ReturnType<QaPlugin["run"]>, needs: QaPlugin["needs"] = []): QaPlugin {
  return { name, apiVersion: 1, layer, description, needs,
    skipReason: (ctx) => configured(ctx, name), run: (ctx) => run(ctx, settings(ctx, name, schema)) };
}
