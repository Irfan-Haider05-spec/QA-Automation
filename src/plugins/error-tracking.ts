/**
 * Crashes reach an error tracker, with the release they happened in (readiness "error-tracking";
 * post-deploy-errors compares the tracker's data around a release).
 *
 * Read from the backend's code and dependencies (Node.js, Python, PHP):
 *  - a tracker is installed: Sentry, Bugsnag, Rollbar, Honeybadger, Datadog, New Relic, Airbrake,
 *    AppSignal, Raygun, Elastic APM, Highlight;
 *  - it is started (an installed SDK that is never initialised sends nothing);
 *  - errors the framework answers itself still reach it: Express needs Sentry's error handler
 *    (setupExpressErrorHandler, or Handlers.errorHandler in v7), NestJS a SentryGlobalFilter or
 *    @SentryExceptionCaptured, Laravel 11 Integration::handles in bootstrap/app.php. Without them
 *    a 500 is logged and answered but never reported;
 *  - errors carry the release (release option, SENTRY_RELEASE, or a release in the framework
 *    config), so new errors after a deploy can be told apart;
 *  - errors aren't sampled away (sampleRate below 1).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles, configFiles, lineOf, projectDeps, type CodeFile } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const errorTrackingSchema = z.object({}).strict();

interface Tracker { name: string; packages: RegExp; init: RegExp }
const TRACKERS: Tracker[] = [
  { name: "Sentry", packages: /^(@sentry\/(node|nestjs|nextjs|bun|aws-serverless|google-cloud-serverless|remix|sveltekit|astro|nuxt|deno)|sentry-sdk|raven|sentry\/sentry(-laravel|-symfony)?)$/, init: /\bSentry\.init\(|sentry_sdk\.init\(|\\?Sentry\\init\(|SENTRY_LARAVEL_DSN|SentryModule\.forRoot|instrument\.(js|ts|mjs)|withSentryConfig\(|RAVEN_CONFIG/ },
  { name: "Bugsnag", packages: /^(@bugsnag\/(js|node)|bugsnag|bugsnag\/bugsnag(-laravel)?)$/, init: /\bBugsnag\.start\(|bugsnag\.configure\(|BUGSNAG_API_KEY/ },
  { name: "Rollbar", packages: /^(rollbar|rollbar\/rollbar(-laravel)?)$/, init: /\bnew\s+Rollbar\(|rollbar\.init\(|Rollbar::init\(|ROLLBAR_TOKEN/ },
  { name: "Honeybadger", packages: /^(@honeybadger-io\/js|honeybadger|honeybadger-io\/honeybadger-(php|laravel))$/, init: /Honeybadger\.configure\(|honeybadger\.configure\(|HONEYBADGER_API_KEY/ },
  { name: "Datadog", packages: /^(dd-trace|ddtrace|datadog\/dd-trace)$/, init: /\btracer\.init\(|dd-trace\/init|ddtrace-run|patch_all\(|DD_SERVICE/ },
  { name: "New Relic", packages: /^(newrelic|newrelic\/monolog-enricher)$/, init: /require\(\s*['"]newrelic['"]\s*\)|import\s+['"]newrelic['"]|newrelic\.agent\.initialize|newrelic-admin|NEW_RELIC_LICENSE_KEY/ },
  { name: "Airbrake", packages: /^(@airbrake\/node|pybrake|airbrake\/phpbrake)$/, init: /new\s+Notifier\(|pybrake\.Notifier\(|Airbrake\\Notifier/ },
  { name: "AppSignal", packages: /^(@appsignal\/nodejs|appsignal)$/, init: /new\s+Appsignal\(|appsignal\.start\(|APPSIGNAL_PUSH_API_KEY/ },
  { name: "Raygun", packages: /^(raygun|raygun4py|mindscape\/raygun4php)$/, init: /new\s+raygun\.Client\(|raygunprovider|RaygunClient/ },
  { name: "Elastic APM", packages: /^(elastic-apm-node|elastic-apm)$/, init: /elastic-apm-node.*\.start\(|apm\.start\(|ElasticAPM\(|ELASTIC_APM_SERVER_URL/ },
  { name: "Highlight", packages: /^(@highlight-run\/node|highlight-io)$/, init: /H\.init\(|highlight_io\.H\(/ },
];

export interface Tracking { trackers: Array<{ name: string; started: boolean }>; gaps: Array<{ severity: "medium" | "low"; title: string; detail: string; fix: string; at?: string }> }

export function inspect(dir: string, files: CodeFile[]): Tracking {
  const deps = projectDeps(dir);
  const extra = configFiles(dir, /(^|\/)(\.env\.example|\.env\.sample|env\.example|config\/sentry\.php|bootstrap\/app\.php|app\/Exceptions\/Handler\.php|settings\.py|Procfile|Dockerfile|[^/]*\.ya?ml)$/);
  const text = [...files.map((f) => f.text), ...extra.map((e) => e.text)].join("\n");
  const where = (re: RegExp) => { for (const f of files) { const m = re.exec(f.text); if (m) return `${f.rel}:${lineOf(f.text, m.index)}`; } return undefined; };
  const trackers = TRACKERS.filter((t) => [...deps.names].some((n) => t.packages.test(n)) || t.init.test(text)).map((t) => ({ name: t.name, started: t.init.test(text) }));
  const gaps: Tracking["gaps"] = [];
  for (const t of trackers.filter((x) => !x.started)) gaps.push({ severity: "medium", title: `${t.name} is installed but never started`,
    detail: `The ${t.name} package is a dependency, but nothing initialises it, so nothing is sent.`, fix: `Initialise ${t.name} at start-up with its key or DSN from an environment variable (for Sentry: Sentry.init({ dsn: process.env.SENTRY_DSN }) in a file loaded first, sentry_sdk.init(...), or the Laravel package's SENTRY_LARAVEL_DSN).` });
  if (trackers.some((t) => t.name === "Sentry" && t.started)) {
    const express = deps.names.has("express") || /require\(\s*['"]express['"]\s*\)|from\s+['"]express['"]/.test(text);
    const nest = deps.names.has("@nestjs/core");
    if (nest && !/SentryGlobalFilter|@SentryExceptionCaptured|SentryModule\.forRoot[\s\S]{0,400}APP_FILTER|captureException\(/.test(text))
      gaps.push({ severity: "medium", title: "NestJS answers errors before Sentry sees them", at: where(/Sentry\.init\(/),
        detail: "NestJS catches every exception in its exception filters and answers it, so Sentry never receives them: crashes are logged and returned as 500s but don't reach the tracker.",
        fix: "Register SentryGlobalFilter as an APP_FILTER (or put @SentryExceptionCaptured() on your own filter's catch method), with SentryModule.forRoot() in the app module." });
    else if (express && !nest && !/setupExpressErrorHandler\(|Handlers\.errorHandler\(|expressErrorHandler\(|captureException\(/.test(text))
      gaps.push({ severity: "medium", title: "Express answers errors before Sentry sees them", at: where(/Sentry\.init\(/),
        detail: "Sentry is started, but its Express error handler isn't registered, so errors that reach your error middleware are answered (often as a 500) and never reported.",
        fix: "Call Sentry.setupExpressErrorHandler(app) after all routes and before your own error handler (Sentry 7: app.use(Sentry.Handlers.errorHandler())), or call Sentry.captureException(err) inside your error handler." });
    if (fs.existsSync(path.join(dir, "bootstrap/app.php")) && /withExceptions/.test(text) && deps.names.has("sentry/sentry-laravel") && !/Integration::handles\(/.test(text))
      gaps.push({ severity: "medium", title: "Laravel's exception handler doesn't pass errors to Sentry",
        detail: "Laravel 11 configures exceptions in bootstrap/app.php; without Integration::handles($exceptions) the Sentry package receives nothing.", fix: "In bootstrap/app.php: ->withExceptions(function (Exceptions $exceptions) { Integration::handles($exceptions); })" });
    if (!/\brelease\s*[:=]|SENTRY_RELEASE|['"]release['"]\s*=>|sentry-cli\s+releases|getsentry\/action-release|sentry\/action-release|withSentryConfig\(/.test(text))
      gaps.push({ severity: "low", title: "Errors aren't tied to a release", at: where(/Sentry\.init\(|sentry_sdk\.init\(/),
        detail: "Neither the Sentry setup nor the deploy names the release, so new errors after a deploy can't be told apart from old ones, and Sentry can't say which release introduced an error.",
        fix: "Set SENTRY_RELEASE to the commit (or the version) in the deploy, or pass release: in the init; create the release with getsentry/action-release." });
    const rate = /\bsample_?[rR]ate\s*[:=]\s*(0?\.\d+|0)\b/.exec(text);
    if (rate) gaps.push({ severity: "low", title: `Only ${Math.round(Number(rate[1]) * 100)}% of errors are sent`, at: where(/\bsample_?[rR]ate\s*[:=]/),
      detail: `sampleRate ${rate[1]} drops the other errors before they are sent (tracesSampleRate is for performance traces, not errors).`, fix: "Leave sampleRate at 1 for errors; lower tracesSampleRate instead if volume is the concern." });
  }
  return { trackers, gaps };
}

export const errorTrackingPlugin: QaPlugin = {
  name: "error-tracking",
  layer: "static",
  description: "Crashes reach an error tracker (Sentry, Bugsnag, Rollbar, Datadog, …) that is started, sees the errors the framework answers, and knows the release (Node.js, Python, PHP)",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    errorTrackingSchema.parse(ctx.config.pluginSettings?.["error-tracking"] ?? {});
    if (ctx.config.backend.none) throw new SkipError("No backend source to read (backend: false)");
    const files = codeFiles(ctx.config.backend.dir);
    if (!files.length) throw new SkipError("No Node.js, Python or PHP source found in the backend folder");
    const { trackers, gaps } = inspect(ctx.config.backend.dir, files);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    if (!trackers.length) findings.push({
      plugin: "error-tracking", severity: "medium", category: "quality", confidence: "medium", target: ctx.config.backend.dir, key: "none", readiness: ["error-tracking"],
      title: "Crashes don't reach an error tracker",
      detail: "No error tracker is installed or started in the backend. A crash is visible only in the server's logs, to whoever looks: nobody is told, errors aren't grouped, and there's no stack trace with the request that caused it.",
      remediation: "Install one and start it with its key from an environment variable: Sentry (@sentry/node, sentry-sdk, sentry/sentry-laravel), Bugsnag, Rollbar or Honeybadger. Then let VeriQ's post-deploy-errors compare its data around each release.",
    });
    for (const g of gaps) findings.push({ plugin: "error-tracking", severity: g.severity, category: "quality", confidence: "medium", target: g.at ?? ctx.config.backend.dir, key: g.title, readiness: ["error-tracking"],
      title: g.title, detail: g.detail, remediation: g.fix });
    cases.push({ name: trackers.length ? `error tracker: ${trackers.map((t) => `${t.name}${t.started ? "" : " (not started)"}`).join(", ")}${gaps.length ? `, ${gaps.length} gap(s)` : ""}` : "error tracker: none",
      status: !trackers.length || gaps.length ? "failed" : "passed", tags: ["readiness:error-tracking"] });
    return { findings, cases };
  },
};
