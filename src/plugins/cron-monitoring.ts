/**
 * A scheduled job that stops running raises an alert (readiness "cron-monitoring").
 *
 * Scheduled jobs are found in the code and the deployment files: node-cron, cron's CronJob,
 * node-schedule, NestJS @Cron/@Interval, Agenda, Bull/BullMQ repeatable jobs, Celery beat,
 * APScheduler, the schedule library, django-crontab, Laravel's scheduler, crontab files,
 * Kubernetes CronJobs, Vercel crons and Render cron services.
 *
 * Only a check-in (a "dead man's switch") notices a job that stopped: the monitor expects a ping
 * on every run and alerts when one is late. Error alerts and logs say nothing when the scheduler
 * itself died, the job was removed in a deploy, or the server's clock job never fired. Check-ins
 * recognised: Sentry Crons (withMonitor, captureCheckIn, instrumentNodeCron, @monitor, Celery's
 * monitor_beat_tasks, Laravel's sentryMonitor()), Healthchecks.io, Cronitor, Better Stack
 * heartbeats, Dead Man's Snitch, Cronhub, Uptime Kuma push URLs, Laravel's pingOnSuccess /
 * thenPing / pingBefore, and a ping to a configured URL variable (HEARTBEAT/HEALTHCHECK/CRON
 * in its name) within the job.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { around, blockAfter, callText, codeFiles, configFiles, lineOf, matches, type CodeFile } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const cronMonitoringSchema = z.object({
  ignore: z.array(z.string().max(300)).max(100).default([]),
}).strict();

export interface Job { file: string; line: number; kind: string; schedule: string; monitored: boolean }

const CHECKIN = /withMonitor\(|captureCheckIn\(|instrumentNodeCron|instrumentCron|cron\.instrument|@monitor\(|sentry_sdk\.crons|monitor_beat_tasks\s*=\s*True|sentryMonitor\(|hc-ping\.com|healthchecks\.io|cronitor|betterstack\.com\/api\/v1\/heartbeat|heartbeat\.uptime|nosnch\.in|cronhub\.io|\/api\/push\/|pingOnSuccess\(|thenPing\(|pingBefore\(|pingBeforeIf\(|thenPingIf\(|(HEARTBEAT|HEALTHCHECK|CRON_?MONITOR|CHECKIN|CHECK_IN)\w*_URL/i;
/** Instrumentation that covers every job of one kind at once */
const GLOBAL: Array<[RegExp, RegExp]> = [
  [/instrumentNodeCron|cron\.instrumentNodeCron/, /node-cron/],
  [/instrumentCron\b|cron\.instrumentCron\b/, /CronJob/],
  [/instrumentNodeSchedule/, /node-schedule/],
  [/monitor_beat_tasks\s*=\s*True/, /celery beat/],
];

export function findJobs(files: CodeFile[], configs: Array<{ rel: string; text: string }>): Job[] {
  const jobs: Job[] = [];
  const all = files.map((f) => f.text).join("\n");
  const covered = (kind: string) => GLOBAL.some(([sig, k]) => k.test(kind) && sig.test(all));
  for (const f of files) {
    const t = f.text;
    // The job's own code: the scheduling call with its callback, or the method a decorator schedules
    const add = (index: number, kind: string, schedule: string) => {
      const window = t[index] === "@" ? blockAfter(t, index, f.lang) : kind === "celery beat" || kind === "django-crontab" ? around(t, index, 0, 60) : callText(t, index, 4000);
      jobs.push({ file: f.rel, line: lineOf(t, index), kind, schedule: schedule.slice(0, 60), monitored: covered(kind) || CHECKIN.test(window) });
    };
    if (f.lang === "js") {
      // node-cron, also through a wrapper (Sentry.cron.instrumentNodeCron(cron) returns an object with schedule())
      if (/node-cron/.test(t)) for (const { m } of matches(f, /\b\w+\.schedule\(\s*['"`]([^'"`]+)['"`]/)) add(m.index, "node-cron", m[1]);
      for (const { m } of matches(f, /\bnew\s+CronJob\(\s*['"`]([^'"`]+)['"`]/)) add(m.index, "CronJob", m[1]);
      for (const { m } of matches(f, /\bCronJob\.from\(\s*\{[^}]*cronTime\s*:\s*['"`]([^'"`]+)/)) add(m.index, "CronJob", m[1]);
      for (const { m } of matches(f, /\bschedule\.scheduleJob\(\s*(?:['"`]([^'"`]+)['"`])?/)) add(m.index, "node-schedule", m[1] ?? "");
      for (const { m } of matches(f, /@(Cron|Interval)\(\s*([^)]*)\)/)) add(m.index, `NestJS @${m[1]}`, m[2]);
      for (const { m } of matches(f, /\b\w+\.every\(\s*['"`]([^'"`]+)['"`]\s*,\s*['"`]([^'"`]+)/)) if (/agenda/i.test(t)) add(m.index, "Agenda", `${m[1]} ${m[2]}`);
      for (const { m } of matches(f, /\brepeat\s*:\s*\{\s*(cron|pattern|every)\s*:\s*([^,}]+)/)) add(m.index, "Bull repeatable job", m[2]);
    }
    if (f.lang === "py") {
      for (const { m } of matches(f, /\b(beat_schedule|CELERY_BEAT_SCHEDULE)\s*=\s*\{/)) add(m.index, "celery beat", `${(around(t, m.index, 0, 60).match(/['"]task['"]\s*:/g) ?? []).length} task(s)`);
      for (const { m } of matches(f, /\.add_job\(\s*([\w.]+)/)) add(m.index, "APScheduler", m[1]);
      for (const { m } of matches(f, /@\w+\.scheduled_job\(\s*([^)]*)\)/)) add(m.index, "APScheduler", m[1]);
      for (const { m } of matches(f, /\bschedule\.every\([^)]*\)[.\w()]*?\.do\(\s*([\w.]+)/)) add(m.index, "schedule", m[1]);
      for (const { m } of matches(f, /\bCRONJOBS\s*=\s*\[/)) add(m.index, "django-crontab", `${(around(t, m.index, 0, 40).match(/\(\s*['"][^'"]+['"]\s*,/g) ?? []).length} job(s)`);
    }
    if (f.lang === "php") {
      for (const { m } of matches(f, /(?:\$schedule->|Schedule::)(command|job|call|exec)\(\s*([^)]{0,80})/)) {
        // A Laravel job's options are chained after it: look to the end of the statement
        const stmt = t.slice(m.index, t.indexOf(";", m.index) + 1 || m.index + 500);
        jobs.push({ file: f.rel, line: lineOf(t, m.index), kind: "Laravel scheduler", schedule: m[2].trim().slice(0, 60), monitored: CHECKIN.test(stmt) });
      }
    }
  }
  for (const c of configs) {
    if (/(^|\/)(crontab|[^/]+\.cron|cron\.d\/[^/]+)$/.test(c.rel))
      for (const m of c.text.matchAll(/^\s*((?:[*\d/,-]+\s+){4}[*\d/,A-Za-z-]+|@(?:daily|hourly|weekly|monthly|yearly|reboot))\s+(.+)$/gm))
        jobs.push({ file: c.rel, line: lineOf(c.text, m.index!), kind: "crontab", schedule: m[1], monitored: CHECKIN.test(m[2]) });
    if (/\.ya?ml$/.test(c.rel) && /^kind:\s*CronJob\s*$/m.test(c.text))
      for (const m of c.text.matchAll(/^kind:\s*CronJob\s*$/gm)) {
        const doc = c.text.slice(m.index!, c.text.indexOf("\n---", m.index!) >>> 0 || undefined);
        jobs.push({ file: c.rel, line: lineOf(c.text, m.index!), kind: "Kubernetes CronJob", schedule: /schedule:\s*["']?([^"'\n]+)/.exec(doc)?.[1] ?? "", monitored: CHECKIN.test(doc) });
      }
    if (/(^|\/)vercel\.json$/.test(c.rel)) for (const m of c.text.matchAll(/"path"\s*:\s*"([^"]+)"\s*,\s*"schedule"\s*:\s*"([^"]+)"/g))
      jobs.push({ file: c.rel, line: lineOf(c.text, m.index!), kind: "Vercel cron", schedule: `${m[2]} ${m[1]}`, monitored: false });
    if (/(^|\/)render\.ya?ml$/.test(c.rel)) for (const m of c.text.matchAll(/type:\s*cron[\s\S]{0,400}?schedule:\s*["']?([^"'\n]+)/g))
      jobs.push({ file: c.rel, line: lineOf(c.text, m.index!), kind: "Render cron", schedule: m[1], monitored: CHECKIN.test(c.text) });
  }
  // A Vercel cron calls a route of the app: the route's code may check in
  for (const j of jobs.filter((x) => x.kind === "Vercel cron")) {
    const route = j.schedule.split(" ").pop()!.replace(/^\//, "");
    j.monitored = files.some((f) => f.rel.includes(route.split("/").pop() ?? "\u0000") && CHECKIN.test(f.text));
  }
  return jobs;
}

export const cronMonitoringPlugin: QaPlugin = {
  name: "cron-monitoring",
  layer: "static",
  description: "Every scheduled job checks in with a monitor, so one that stops running raises an alert (Node.js, Python, PHP, crontab, Kubernetes, Vercel, Render)",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = cronMonitoringSchema.parse(ctx.config.pluginSettings?.["cron-monitoring"] ?? {});
    if (ctx.config.backend.none) throw new SkipError("No backend source to read (backend: false)");
    const dir = ctx.config.backend.dir;
    const keep = (rel: string) => !s.ignore.some((p) => rel.startsWith(p));
    const jobs = findJobs(codeFiles(dir).filter((f) => keep(f.rel)), configFiles(dir, /(^|\/)(crontab|[^/]+\.cron|cron\.d\/[^/]+|vercel\.json|render\.ya?ml|[^/]+\.ya?ml)$/).filter((c) => keep(c.rel)));
    if (!jobs.length) throw new SkipError("No scheduled jobs found in the code or the deployment files");
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const byFile = new Map<string, Job[]>();
    for (const j of jobs) byFile.set(j.file, [...(byFile.get(j.file) ?? []), j]);
    for (const [file, list] of byFile) {
      const silent = list.filter((j) => !j.monitored);
      if (silent.length) findings.push({
        plugin: "cron-monitoring", severity: "medium", category: "quality", confidence: "medium", target: `${file}:${silent[0].line}`, key: `silent:${file}`, readiness: ["cron-monitoring"],
        title: `${file}: ${silent.length} scheduled job${silent.length === 1 ? "" : "s"} with no check-in`,
        detail: `${silent.map((j) => `line ${j.line}: ${j.kind}${j.schedule ? ` (${j.schedule})` : ""}`).join("\n")}\nIf ${silent.length === 1 ? "it stops" : "they stop"} running (the scheduler crashes, a deploy drops ${silent.length === 1 ? "it" : "them"}, a server restarts without the worker), nothing tells you: error alerts only fire for runs that happen.`,
        remediation: "Give each job a check-in that alerts when a run is late: Sentry Crons (Sentry.withMonitor / cron.instrumentNodeCron, @monitor, monitor_beat_tasks=True, ->sentryMonitor()), Healthchecks.io or Better Stack heartbeats (ping the URL at the end of each run), or Laravel's ->pingOnSuccess($url).",
      });
      cases.push({ name: `${file}: ${list.length} job(s), ${list.length - silent.length} with a check-in`, status: silent.length ? "failed" : "passed", tags: ["readiness:cron-monitoring"] });
    }
    return { findings, cases, stats: { "scheduled jobs": jobs.length, "with a check-in": jobs.filter((j) => j.monitored).length } };
  },
};
