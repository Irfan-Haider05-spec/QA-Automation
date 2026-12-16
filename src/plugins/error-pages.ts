/**
 * Error answers of the API: a missing route, a body that isn't valid JSON and an id in the wrong
 * format must get a 4xx with a short message, never a 500 or a stack trace.
 *
 * Read-only by construction: the missing route and the malformed body never reach a handler.
 * A malformed body is sent to a real write route only when the config allows mutations (some
 * apps parse bodies inside the handler). The invalid id goes to a GET route.
 */
import crypto from "node:crypto";
import type { RunContext } from "../core/context.js";
import { responseEvidence, type HttpResponse } from "../core/http.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

/** Stack traces, debug pages and database errors, across Node.js, Python, PHP, Java, .NET and Go */
const LEAKS: Array<[RegExp, string]> = [
  [/\n\s+at [\w$.<>[\] ]+ \(?(?:\/|[A-Z]:\\|node:|file:)[^)\n]*:\d+:\d+\)?/, "a Node.js stack trace"],
  [/(?:\/|\\)node_modules(?:\/|\\)[\w@.-]+/, "file paths from node_modules"],
  [/Traceback \(most recent call last\)/, "a Python traceback"],
  [/File "\/[^"]+\.py", line \d+/, "Python file paths"],
  [/(?:Fatal error|Parse error|Warning):.+ in \/[^\s]+\.php on line \d+/, "a PHP error with file and line"],
  [/Stack trace:\s*\n?#0 /, "a PHP stack trace"],
  [/Whoops[,!]|ignition|Symfony\\Component\\|Illuminate\\/, "Laravel/Symfony debug output"],
  [/Django Version:|You're seeing this error because you have <code>DEBUG = True/, "the Django debug page"],
  [/Werkzeug Debugger|werkzeug\.exceptions/, "the Werkzeug debugger"],
  [/\bat (?:java|javax|org\.springframework|com\.sun)\.[\w.$]+\(/, "a Java stack trace"],
  [/\bat System\.[\w.`]+\(|Microsoft\.AspNetCore\.[\w.]+Exception/, "a .NET stack trace"],
  [/goroutine \d+ \[running\]/, "a Go panic"],
  [/SQLSTATE\[|syntax error at or near|ER_PARSE_ERROR|ER_BAD_FIELD_ERROR|ORA-\d{5}|SqlException|SQLITE_ERROR/, "a database error"],
  [/MongoServerError|CastError: Cast to ObjectId failed|ValidationError: \w+ validation failed|PrismaClient\w*Error|SequelizeDatabaseError/, "an ORM or database error"],
];

export function leakIn(body: string): string | null {
  for (const [re, what] of LEAKS) if (re.test(body)) return what;
  return null;
}

const isJson = (r: HttpResponse) => /json/i.test(r.headers?.get("content-type") ?? "");
const text = (r: HttpResponse) => r.text ?? "";
const snippet = (r: HttpResponse) => responseEvidence(r);

export const errorPagesPlugin: QaPlugin = {
  name: "error-pages",
  layer: "api",
  description: "Missing routes, malformed JSON and invalid ids get a short 4xx, never a 500 or a stack trace",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    if (!ctx.http) throw new SkipError("No API URL");
    const prefix = ctx.config.backend.none ? "" : ctx.config.backend.apiPrefix.replace(/\/+$/, "");
    const missing = `${prefix}/veriq-missing-${crypto.randomBytes(4).toString("hex")}`;
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const accounts = Object.keys(ctx.config.accounts ?? {});
    const authFor = async () => (accounts.length ? (await ctx.auth?.header(accounts[0]).catch(() => undefined)) ?? undefined : undefined);
    // The API's usual answer type: errors should match it
    let jsonApi = false, htmlReported = false;

    const probe = async (name: string, send: () => Promise<HttpResponse>, ok: (s: number) => boolean, expected: string, target: string, crash: string) => {
      const res = await send();
      if (res.networkError) { cases.push({ name, status: "skipped" }); return; }
      const body = text(res), leak = leakIn(body);
      const passed = ok(res.status) && !leak;
      cases.push({ name: `${name}: HTTP ${res.status}`, status: passed ? "passed" : "failed", ms: Math.round(res.ms) });
      const evidence = { url: target, status: res.status, responseSnippet: snippet(res) };
      if (res.status >= 500) {
        findings.push({ plugin: "error-pages", severity: "high", category: "regression", target, title: crash, detail: `Expected ${expected}; the API answered ${res.status}.`, cwe: ["CWE-755"], evidence,
          remediation: "Handle this case before it reaches the code that throws, and answer it with a 4xx and a short message. Keep a catch-all error handler that logs the error and answers a generic 500 without details." });
      } else if (!ok(res.status)) {
        findings.push({ plugin: "error-pages", severity: res.status < 300 ? "medium" : "low", category: "quality", target, title: `${name} answers ${res.status}`, detail: `Expected ${expected}.`, evidence,
          remediation: "Answer requests the API can't serve with the matching 4xx status so clients and monitors can tell them apart." });
      }
      if (leak) {
        findings.push({ plugin: "error-pages", severity: "high", category: "security", target, title: `An error answer shows ${leak}`, detail: `${name}: the response body shows ${leak}, which tells an attacker about the code, its files and its database.`, cwe: ["CWE-209"], evidence,
          remediation: "Turn off debug output in staging and production (NODE_ENV=production, DEBUG=False, APP_DEBUG=false) and answer errors with a short message; keep the details in the server log." });
      }
      // One finding: every such answer has the same cause (no JSON error handler)
      if (jsonApi && !htmlReported && res.status >= 400 && !isJson(res) && body.trim()) {
        htmlReported = true;
        findings.push({ plugin: "error-pages", severity: "low", category: "quality", target, title: `${name} answers HTML instead of JSON`, detail: "The API answers JSON elsewhere; this error comes back as HTML (often the framework's default page), which clients can't read and which names the framework.", evidence,
          remediation: "Add a JSON 404 handler and error handler at the end of the API's middleware." });
      }
    };

    // What the API normally answers: from its health route
    const health = await ctx.http.send({ method: "GET", path: ctx.config.backend.healthPath || "/", retry: false });
    jsonApi = !health.networkError && isJson(health);

    await probe("A missing route", () => ctx.http!.send({ method: "GET", path: missing, retry: false }), (s) => s === 404 || s === 401 || s === 403 || s === 405,
      "404 Not Found", `GET ${missing}`, "A request to a missing route crashes the API with a server error");
    await probe("A body that isn't valid JSON", () => ctx.http!.send({ method: "POST", path: missing, body: '{"veriq":', headers: { "content-type": "application/json" }, retry: false }),
      (s) => s >= 400 && s < 500, "400 Bad Request (or 404)", `POST ${missing}`, "A body that isn't valid JSON crashes the API with a server error");

    const write = ctx.config.allowMutations ? ctx.routes.find((r) => r.method === "POST" && !r.multipart && !r.path.includes(":")) : undefined;
    if (write) {
      const headers = write.authRequired ? await authFor() : undefined;
      await probe(`Invalid JSON to ${write.method} ${write.path}`, () => ctx.http!.send({ method: "POST", path: write.path, body: '{"veriq":', headers: { ...headers, "content-type": "application/json" }, retry: false }),
        (s) => s >= 400 && s < 500, "400 Bad Request", `${write.method} ${write.path}`, "A body that isn't valid JSON crashes this route with a server error");
    }

    // An id in the wrong format: the classic unhandled CastError / invalid UUID / int parse error
    const byId = ctx.routes.find((r) => r.method === "GET" && /:(\w*id|\w+Id)\b/i.test(r.path));
    if (byId) {
      const path = byId.path.replace(/:(\w+)/g, (_m, name: string) => (/(^id$|Id$|_id$)/.test(name) ? "veriq-not-an-id" : ctx.config.target.pathParams[name] ?? "veriq-not-an-id"));
      const headers = byId.authRequired ? await authFor() : undefined;
      await probe(`An invalid id (GET ${byId.path})`, () => ctx.http!.send({ method: "GET", path, headers, retry: false }), (s) => s === 400 || s === 404 || s === 422 || s === 401 || s === 403,
        "400 or 404", `GET ${byId.path}`, "An id in the wrong format crashes this route with a server error");
    } else {
      cases.push({ name: "An invalid id: no GET route with an id was found", status: "skipped" });
    }
    return { findings, cases, stats: { probes: cases.filter((x) => x.status !== "skipped").length } };
  },
};
