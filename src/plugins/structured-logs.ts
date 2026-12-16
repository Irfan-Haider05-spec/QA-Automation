/**
 * Logs are machine-readable and carry a request id, so one request can be followed
 * (readiness "structured-logs").
 *
 * From the code (Node.js, Python, PHP):
 *  - the logger and its format: pino, bunyan, winston (JSON unless simple/printf/cli), log4js,
 *    NestJS's logger (text unless json: true or nestjs-pino), Python logging (text unless
 *    python-json-logger, structlog's JSONRenderer, json-log-formatter, ecs-logging or loguru
 *    serialize=True), Monolog/Laravel (text unless JsonFormatter);
 *  - console.log / print / error_log used instead of the logger in server code;
 *  - a request id: pino-http, fastify's reqId, express-request-id, cls-rtracer, nestjs-cls,
 *    asgi-correlation-id, django-guid, Laravel Context, an X-Request-Id header the code reads
 *    or sets, or OpenTelemetry trace ids.
 * Live, when the API is reachable: one request to the health path with an X-Request-Id; a
 * response that carries a request id or trace header (x-request-id, x-correlation-id,
 * traceparent…) is evidence the app has one.
 */
import crypto from "node:crypto";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles, configFiles, lineOf, projectDeps, type CodeFile } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const structuredLogsSchema = z.object({
  /** console.log / print calls in server code above this many are reported when a logger exists */
  maxConsoleCalls: z.number().int().min(0).max(10_000).default(10),
}).strict();

export interface LogSetup { logger: string | null; json: boolean | null; requestId: string | null; consoleCalls: Array<{ file: string; line: number }> }

const REQUEST_ID: Array<[RegExp, string]> = [
  [/pino-http|pinoHttp\(|nestjs-pino/, "pino-http request ids"],
  [/genReqId|requestIdHeader|requestIdLogLabel/, "fastify/pino request ids"],
  [/express-request-id|cls-rtracer|rTracer|correlation-id|express-correlation-id|nestjs-cls|ClsModule|hono\/request-id|requestId\(\)/, "a request id middleware"],
  [/asgi[_-]correlation[_-]id|django[_-]guid|django[_-]request[_-]id|log_request_id|flask[_-]request[_-]id/, "a request id middleware"],
  [/Context::add\(\s*['"](request_id|requestId|trace_id)|withContext\(\s*\[[^\]]*['"]request_id/, "Laravel log context"],
  [/['"`]x-(request|correlation|trace)-id['"`]/i, "an X-Request-Id header"],
  [/@opentelemetry\/|opentelemetry-instrumentation|opentelemetry\.instrumentation|open-telemetry\/opentelemetry/, "OpenTelemetry trace ids"],
];

export function inspectLogs(dir: string, files: CodeFile[]): LogSetup {
  const deps = projectDeps(dir);
  const extra = configFiles(dir, /(^|\/)(config\/logging\.php|settings\.py|logging\.(ya?ml|json|conf|ini))$/);
  const text = [...files.map((f) => f.text), ...extra.map((e) => e.text)].join("\n");
  const has = (n: string) => deps.names.has(n);
  let logger: string | null = null, json: boolean | null = null;
  if (has("pino") || has("nestjs-pino") || has("pino-http")) { logger = "pino"; json = true; }
  else if (has("bunyan")) { logger = "bunyan"; json = true; }
  else if (has("winston")) { logger = "winston"; json = /format\.json\(|winston\.format\.json|logstash\(|ecsFormat/.test(text) || !/format\.(simple|printf|cli|prettyPrint)\(/.test(text); }
  else if (has("log4js")) { logger = "log4js"; json = /jsonLayout|log4js-json-layout|type:\s*['"]json/.test(text); }
  else if (has("@nestjs/core")) { logger = "NestJS Logger"; json = /new\s+ConsoleLogger\(\s*\{[^}]*json\s*:\s*true|json\s*:\s*true/.test(text); }
  else if (deps.python || files.some((f) => f.lang === "py")) {
    if (/structlog/.test(text)) { logger = "structlog"; json = /JSONRenderer|EventRenamer/.test(text); }
    else if (/loguru/.test(text)) { logger = "loguru"; json = /serialize\s*=\s*True/.test(text); }
    else if (/import\s+logging|logging\.getLogger/.test(text)) { logger = "Python logging"; json = /pythonjsonlogger|JsonFormatter|json_log_formatter|ecs_logging|jsonlogger/.test(text); }
  } else if (deps.php || files.some((f) => f.lang === "php")) {
    if (/Monolog|Log::|logger\(/.test(text)) { logger = has("laravel/framework") ? "Laravel (Monolog)" : "Monolog"; json = /JsonFormatter|LogstashFormatter|GelfMessageFormatter/.test(text); }
  }
  // JSON lines the app writes itself (console.log(JSON.stringify(line)), print(json.dumps(...)))
  const JSON_LINE = /console\.(log|info|warn|error)\(\s*JSON\.stringify\(|process\.std(out|err)\.write\(\s*JSON\.stringify\(|print\(\s*json\.dumps\(|error_log\(\s*json_encode\(/;
  if ((!logger || json === false) && JSON_LINE.test(text)) { logger = "JSON lines written by the app"; json = true; }
  const requestId = REQUEST_ID.find(([re]) => re.test(text) || [...deps.names].some((n) => re.test(n)))?.[1] ?? (deps.names.has("fastify") && logger === "pino" ? "fastify/pino request ids" : null);
  const consoleCalls: LogSetup["consoleCalls"] = [];
  for (const f of files) {
    const re = f.lang === "js" ? /\bconsole\.(log|info|warn|error|debug)\(/g : f.lang === "py" ? /^\s*print\(/gm : /\b(error_log|var_dump|print_r)\(/g;
    for (const m of f.text.matchAll(re)) if (!JSON_LINE.test(f.text.slice(m.index!, m.index! + 60))) consoleCalls.push({ file: f.rel, line: lineOf(f.text, m.index!) });
  }
  return { logger, json, requestId, consoleCalls };
}

const ID_HEADERS = ["x-request-id", "x-correlation-id", "request-id", "x-trace-id", "traceparent", "x-amzn-trace-id", "x-b3-traceid", "x-cloud-trace-context"];

export const structuredLogsPlugin: QaPlugin = {
  name: "structured-logs",
  layer: "static",
  description: "Logs are JSON (machine-readable) and carry a request id, read from Node.js, Python and PHP code, with one live request when the API is reachable",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = structuredLogsSchema.parse(ctx.config.pluginSettings?.["structured-logs"] ?? {});
    if (ctx.config.backend.none) throw new SkipError("No backend source to read (backend: false)");
    const files = codeFiles(ctx.config.backend.dir);
    if (!files.length) throw new SkipError("No Node.js, Python or PHP source found in the backend folder");
    const setup = inspectLogs(ctx.config.backend.dir, files);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const add = (f: Omit<Finding, "plugin" | "category" | "readiness">) => findings.push({ plugin: "structured-logs", category: "quality", readiness: ["structured-logs"], ...f });

    // Live: does a response carry a request id?
    let header: string | null = null, live = "not checked (no API to call)";
    if (ctx.http && ctx.config.target.baseUrl) {
      try {
        const sent = `veriq-${crypto.randomBytes(6).toString("hex")}`;
        const res = await ctx.http.send({ method: "GET", path: ctx.config.backend.healthPath || "/", headers: { "x-request-id": sent }, retry: false });
        header = ID_HEADERS.find((n) => res.headers.get(n)) ?? null;
        live = header ? `responses carry ${header}${res.headers.get(header) === sent ? " (the id VeriQ sent)" : ""}` : "no request id header in the response";
      } catch (e) { live = `not checked: ${(e as Error).message}`; }
    }

    if (!setup.logger) add({ severity: "medium", confidence: "medium", target: ctx.config.backend.dir, key: "no-logger",
      title: "The backend has no logger: it prints",
      detail: `No logging library is set up; the code writes ${setup.consoleCalls.length} console/print line(s). Printed lines have no level, no time, no fields to search on, and can't be filtered or alerted on.`,
      remediation: "Use a JSON logger: pino (Node.js), python-json-logger or structlog (Python), Monolog with JsonFormatter (PHP/Laravel: 'formatter' => JsonFormatter::class in config/logging.php)." });
    else if (setup.json === false) add({ severity: "medium", confidence: "medium", target: ctx.config.backend.dir, key: "plain",
      title: `Logs are plain text (${setup.logger})`,
      detail: `${setup.logger} is set up to write text lines. A log service can't search, filter or count them by field (user, route, status, duration), and a message with a newline breaks into several entries.`,
      remediation: setup.logger.startsWith("winston") ? "Use format.combine(format.timestamp(), format.json())." : setup.logger.includes("NestJS") ? "Use nestjs-pino, or new ConsoleLogger({ json: true }) (NestJS 11)."
        : setup.logger.includes("Python") ? "Add python-json-logger's JsonFormatter to the handlers (or structlog with JSONRenderer)." : setup.logger.includes("Monolog") || setup.logger.includes("Laravel") ? "Set 'formatter' => Monolog\\Formatter\\JsonFormatter::class on the channel in config/logging.php."
        : "Switch the logger's output to JSON." });
    else if (setup.consoleCalls.length > s.maxConsoleCalls) add({ severity: "low", confidence: "medium", target: `${setup.consoleCalls[0].file}:${setup.consoleCalls[0].line}`, key: "console",
      title: `${setup.consoleCalls.length} console/print calls bypass the logger`,
      detail: `${setup.logger} writes JSON, but ${setup.consoleCalls.length} lines in server code print directly (first: ${setup.consoleCalls.slice(0, 5).map((c) => `${c.file}:${c.line}`).join(", ")}). They arrive as plain text without the request id.`,
      remediation: "Replace them with the logger (logger.info/warn/error), and add a lint rule (no-console) so new ones don't appear." });
    if (!setup.requestId && !header) add({ severity: "medium", confidence: "medium", target: ctx.config.backend.dir, key: "no-request-id",
      title: "A request can't be followed through the logs",
      detail: `No request id is created or passed on in the code${ctx.http ? ", and the API's response carries none" : ""}. When one request fails, its log lines can't be told apart from the others at the same moment, and the calls it made to other services can't be linked to it.`,
      remediation: "Give every request an id (read X-Request-Id or create one), put it on every log line and return it in the response: pino-http, cls-rtracer or nestjs-cls (Node.js), asgi-correlation-id or django-guid (Python), Laravel's Context::add('request_id', …) in a middleware; OpenTelemetry adds trace ids across services." });
    cases.push({ name: `logs: ${setup.logger ?? "no logger"}${setup.logger ? (setup.json ? ", JSON" : ", text") : ""}; request id: ${setup.requestId ?? (header ? `in responses (${header})` : "none")}; live: ${live}`,
      status: findings.length ? "failed" : "passed", tags: ["readiness:structured-logs"] });
    return { findings, cases };
  },
};
