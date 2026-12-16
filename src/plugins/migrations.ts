/**
 * Schema changes are versioned migrations that run on a fresh database, and the latest one can be
 * rolled back and applied again.
 *
 * From the code (Node.js, Python, PHP): the migration tool (Prisma, Knex, Sequelize, TypeORM,
 * Drizzle, migrate-mongo, Django, Alembic, Laravel, Doctrine, golang-migrate/dbmate SQL files,
 * Flyway); schemas changed at start-up instead of by migrations (sequelize.sync({ alter/force }),
 * TypeORM synchronize: true, prisma db push in a start or deploy script); an ORM with no
 * migrations at all; migrations whose rollback is missing, empty or refuses (a down() that does
 * nothing, Alembic downgrade(): pass, Django RunPython/RunSQL without a reverse, Laravel down()
 * missing); and recent migrations that drop tables or columns, which no rollback can undo.
 *
 * Live, only on a database VeriQ may change (the fresh database it starts next to the app in
 * GitHub, or with allowMutations and disposable, on this machine):
 *  - drift: the tool's own check that the models and the migrations agree (Prisma migrate diff,
 *    Django makemigrations --check, Alembic check, or a configured command);
 *  - round trip: the structure is read, the latest migration is rolled back (the structure must
 *    change), applied again (it must be back exactly as before), and the seed is run again.
 *    Knex, Sequelize, Alembic and Laravel commands are known; others are configured.
 * This check runs after every other one, since the round trip drops the latest migration's tables.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles, lineOf, type CodeFile } from "../core/code-scan.js";
import { openDb, scrubDbError, type DbConn } from "../core/db.js";
import { readSchema, schemaLines } from "../core/db-catalog.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

const command = z.string().min(1).max(500);
export const migrationsSchema = z.object({
  database: dbTargetSchema.optional(),
  /** Roll back the latest migration, and apply it again (run in the app's folder) */
  rollback: z.object({ down: command, up: command }).strict().optional(),
  /** Exits non-zero when the models and the migrations disagree */
  driftCommand: command.optional(),
  /** Run again after the round trip (default: the app's seed command in GitHub) */
  seed: command.optional(),
  /** Seconds each command may take */
  timeoutSec: z.number().int().min(10).max(1800).default(300),
  /** Migrations (newest first) checked for dropped tables and columns */
  recent: z.number().int().min(1).max(200).default(10),
}).strict();
type Settings = z.output<typeof migrationsSchema>;

export type Tool = "prisma" | "knex" | "sequelize" | "typeorm" | "drizzle" | "migrate-mongo" | "django" | "alembic" | "laravel" | "doctrine" | "sql-files" | "flyway";
export interface Migration { file: string; tool: Tool; rollback: "yes" | "missing" | "empty" | "refuses" | "forward-only"; destructive: string[]; why?: string }

const read = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const exists = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));

/** The body of the function that starts at index: its { … }, or an arrow's expression (comments already blanked) */
function bodyAfter(text: string, index: number): string | null {
  const arrow = /^[^{;\n]*?=>\s*/.exec(text.slice(index, index + 200));
  if (arrow && text[index + arrow[0].length] !== "{") {
    const rest = text.slice(index + arrow[0].length);
    const end = rest.search(/;|\n\s*(exports\.|module\.|export\s|\w+\s*:)/);
    return end < 0 ? rest : rest.slice(0, end);
  }
  const open = text.indexOf("{", index);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}
const emptyBody = (b: string) => b.replace(/\breturn\b|Promise\.resolve\(\s*\)|\bawait\b|[;\s]/g, "") === "";
const refuses = (b: string) => /throw\s+new\s+\w*Error|throwIrreversibleMigrationException|IrreversibleMigration|abortIf\(\s*true/.test(b);

const DESTRUCTIVE = /\bDROP\s+(TABLE|COLUMN)\b|\.dropTable\(|\.dropColumn\(|\.removeColumn\(|\.dropTableIfExists\(|\bdropColumns?\(|->dropColumn\(|Schema::drop(IfExists)?\(|migrations\.(RemoveField|DeleteModel)\(|op\.drop_(column|table)\(|\.dropCollection\(|\.drop\(\s*\)|ALTER\s+TABLE\s+\S+\s+DROP\s/i;

function jsMigration(f: CodeFile, tool: Tool): Migration {
  const t = f.text;
  const downAt = t.search(/exports\.down\s*=|export\s+(async\s+)?function\s+down\b|\bdown\s*:\s*(async\s*)?(function\s*)?\(|\b(public\s+)?async\s+down\s*\(|\bdown\s*\([^)]*\)\s*\{/);
  const upAt = t.search(/exports\.up\s*=|export\s+(async\s+)?function\s+up\b|\bup\s*:\s*(async\s*)?(function\s*)?\(|\b(public\s+)?async\s+up\s*\(|\bup\s*\([^)]*\)\s*\{/);
  const up = upAt >= 0 ? bodyAfter(t, upAt) ?? "" : t;
  const destructive = [...up.matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((m) => m[0].trim()).slice(0, 3);
  if (downAt < 0) return { file: f.rel, tool, rollback: "missing", destructive };
  const body = bodyAfter(t, downAt) ?? "";
  return { file: f.rel, tool, rollback: refuses(body) ? "refuses" : emptyBody(body) ? "empty" : "yes", destructive };
}

function pyAlembic(f: CodeFile): Migration {
  const m = /def\s+downgrade\s*\([^)]*\)[^:]*:\s*\n((?:[ \t]+\S.*\n?|[ \t]*\n)*)/.exec(f.text);
  const up = /def\s+upgrade\s*\([^)]*\)[^:]*:\s*\n((?:[ \t]+\S.*\n?|[ \t]*\n)*)/.exec(f.text)?.[1] ?? "";
  const destructive = [...up.matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((x) => x[0].trim()).slice(0, 3);
  if (!m) return { file: f.rel, tool: "alembic", rollback: "missing", destructive };
  const body = m[1].replace(/("""|''')[\s\S]*?\1/g, "").trim();
  return { file: f.rel, tool: "alembic", rollback: /^(pass)?$/.test(body) ? "empty" : refuses(body) || /raise\s+\w*(NotImplemented|Irreversible)/.test(body) ? "refuses" : "yes", destructive };
}

function pyDjango(f: CodeFile): Migration {
  const destructive = [...f.text.matchAll(/migrations\.(RemoveField|DeleteModel)\([^)]*\)/g)].map((x) => x[0].slice(0, 80)).slice(0, 3);
  const irreversible: string[] = [];
  for (const m of f.text.matchAll(/migrations\.(RunPython|RunSQL)\(/g)) {
    const args = bodyParens(f.text, m.index! + m[0].length - 1);
    const named = m[1] === "RunPython" ? /reverse_code\s*=/.test(args) : /reverse_sql\s*=/.test(args);
    const positional = topLevelCommas(args) >= 1;
    if (!named && !positional) irreversible.push(m[1]);
    else if (/RunPython\.noop|migrations\.RunSQL\.noop/.test(args)) { /* explicit no-op reverse: fine */ }
  }
  return irreversible.length ? { file: f.rel, tool: "django", rollback: "refuses", destructive, why: `${irreversible.join(", ")} without a reverse` } : { file: f.rel, tool: "django", rollback: "yes", destructive };
}
function bodyParens(t: string, open: number): string {
  let depth = 0;
  for (let i = open; i < t.length; i++) { if (t[i] === "(") depth++; else if (t[i] === ")" && --depth === 0) return t.slice(open + 1, i); }
  return t.slice(open + 1);
}
function topLevelCommas(s: string): number {
  let depth = 0, n = 0;
  for (const ch of s) { if ("([{".includes(ch)) depth++; else if (")]}".includes(ch)) depth--; else if (ch === "," && depth === 0) n++; }
  return s.trim().endsWith(",") ? n - 1 : n;
}

function phpMigration(f: CodeFile, tool: Tool): Migration {
  const upAt = f.text.search(/function\s+up\s*\(/);
  const up = upAt >= 0 ? bodyAfter(f.text, upAt) ?? "" : "";
  const destructive = [...up.matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((x) => x[0].trim()).slice(0, 3);
  const at = f.text.search(/function\s+down\s*\(/);
  if (at < 0) return { file: f.rel, tool, rollback: "missing", destructive };
  const body = bodyAfter(f.text, at) ?? "";
  return { file: f.rel, tool, rollback: refuses(body) ? "refuses" : emptyBody(body) ? "empty" : "yes", destructive };
}

function walkFiles(dir: string, re: RegExp, max = 5000): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 12 || out.length >= max) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || /^(node_modules|vendor|venv|\.venv|dist|build|__pycache__)$/.test(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (re.test(path.relative(dir, full).split(path.sep).join("/"))) out.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  };
  walk(dir, 0);
  return out.sort();
}

export interface Found { tools: Set<Tool>; migrations: Migration[]; orm: string | null; startupSchema: Array<{ file: string; line: number; what: string; severity: "high" | "medium" }>; mongoOnly: boolean }

/** The migration tool, every migration and how it rolls back, and schema changes made outside migrations */
export function findMigrations(dir: string): Found {
  const tools = new Set<Tool>();
  const migrations: Migration[] = [];
  const all = codeFiles(dir, [], { includeTests: true });
  const pkg = (() => { try { return JSON.parse(read(path.join(dir, "package.json"))); } catch { return {}; } })() as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const req = read(path.join(dir, "requirements.txt")) + read(path.join(dir, "pyproject.toml")) + read(path.join(dir, "Pipfile"));
  const composer = read(path.join(dir, "composer.json"));
  const prismaSchema = walkFiles(dir, /(^|\/)schema\.prisma$/, 5)[0];
  const mongoOnly = (!!deps.mongoose || !!deps.mongodb || /mongoengine|pymongo|motor/.test(req)) && !deps.pg && !deps.mysql2 && !deps.sequelize && !deps.typeorm && !deps.knex
    && !(prismaSchema && !/provider\s*=\s*"mongodb"/.test(read(path.join(dir, prismaSchema)))) && !/django|sqlalchemy|psycopg|mysqlclient/i.test(req) && !composer;
  const byRel = new Map(all.map((f) => [f.rel, f]));
  const fileOf = (rel: string): CodeFile | undefined => byRel.get(rel);

  if (prismaSchema && !/provider\s*=\s*"mongodb"/.test(read(path.join(dir, prismaSchema)))) {
    tools.add("prisma");
    const migDir = path.posix.join(path.posix.dirname(prismaSchema), "migrations");
    const sql = walkFiles(dir, new RegExp(`^${migDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^/]+/migration\\.sql$`));
    for (const rel of sql) {
      const text = read(path.join(dir, rel));
      const down = exists(dir, rel.replace(/migration\.sql$/, "down.sql"));
      migrations.push({ file: rel, tool: "prisma", rollback: down ? "yes" : "forward-only", destructive: [...text.matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((m) => m[0].trim()).slice(0, 3) });
    }
  }
  const jsDirs = all.filter((f) => f.lang === "js" && /(^|\/)(migrations?|db\/migrate|database\/migrations)\/[^/]+$/.test(f.rel));
  const jsTool: Tool | null = deps.knex ? "knex" : deps["sequelize-cli"] || deps.sequelize ? "sequelize" : deps.typeorm ? "typeorm" : deps["migrate-mongo"] ? "migrate-mongo" : null;
  if (jsTool) for (const f of jsDirs) { tools.add(jsTool); migrations.push(jsMigration(f, jsTool)); }
  if (deps["drizzle-kit"]) {
    for (const rel of walkFiles(dir, /(^|\/)(drizzle|migrations)\/\d{4}_[^/]+\.sql$/)) {
      tools.add("drizzle");
      migrations.push({ file: rel, tool: "drizzle", rollback: "forward-only", destructive: [...read(path.join(dir, rel)).matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((m) => m[0].trim()).slice(0, 3) });
    }
  }
  for (const f of all.filter((f) => f.lang === "py" && /(^|\/)migrations\/\d{4}_\w+\.py$/.test(f.rel))) { tools.add("django"); migrations.push(pyDjango(f)); }
  for (const f of all.filter((f) => f.lang === "py" && /(^|\/)(alembic|migrations)\/versions\/[^/]+\.py$/.test(f.rel))) { tools.add("alembic"); migrations.push(pyAlembic(f)); }
  for (const f of all.filter((f) => f.lang === "php" && /(^|\/)database\/migrations\/[^/]+\.php$/.test(f.rel))) { tools.add("laravel"); migrations.push(phpMigration(f, "laravel")); }
  for (const f of all.filter((f) => f.lang === "php" && /(^|\/)migrations\/Version\w+\.php$/.test(f.rel))) { tools.add("doctrine"); migrations.push(phpMigration(f, "doctrine")); }
  const upSql = walkFiles(dir, /\.up\.sql$/);
  for (const rel of upSql) { tools.add("sql-files"); migrations.push({ file: rel, tool: "sql-files", rollback: exists(dir, rel.replace(/\.up\.sql$/, ".down.sql")) ? "yes" : "missing", destructive: [] }); }
  for (const rel of walkFiles(dir, /(^|\/)db\/migrations\/[^/]+\.sql$/).filter((r) => !/\.(up|down)\.sql$/.test(r))) {
    const text = read(path.join(dir, rel));
    if (!/--\s*migrate:up/.test(text)) continue;
    tools.add("sql-files");
    const down = /--\s*migrate:down\s*([\s\S]*)$/.exec(text)?.[1] ?? null;
    migrations.push({ file: rel, tool: "sql-files", rollback: down === null ? "missing" : down.replace(/--.*$/gm, "").trim() ? "yes" : "empty", destructive: [] });
  }
  for (const rel of walkFiles(dir, /(^|\/)V\d+(_\d+)*__[^/]+\.sql$/)) {
    tools.add("flyway");
    const undo = rel.replace(/(^|\/)V(\d)/, "$1U$2");
    migrations.push({ file: rel, tool: "flyway", rollback: exists(dir, undo) ? "yes" : "forward-only", destructive: [...read(path.join(dir, rel)).matchAll(new RegExp(DESTRUCTIVE.source, "gi"))].map((m) => m[0].trim()).slice(0, 3) });
  }

  // Schemas changed at start-up (tests and examples excluded)
  const startupSchema: Found["startupSchema"] = [];
  for (const f of codeFiles(dir, [], { langs: ["js"] })) {
    for (const m of f.text.matchAll(/\.sync\(\s*\{[^}]*\b(alter|force)\s*:\s*(true|[^,}]+)/g)) {
      if (m[2] !== "true" && /process\.env|NODE_ENV|isDev|development|test/i.test(m[2])) continue;
      startupSchema.push({ file: f.rel, line: lineOf(f.text, m.index!), what: `sequelize.sync({ ${m[1]}: ${m[2].trim()} })`, severity: m[1] === "force" ? "high" : "medium" });
    }
    for (const m of f.text.matchAll(/\bsynchronize\s*:\s*([^,}\n]+)/g)) {
      const v = m[1].trim();
      if (v === "false" || (v !== "true" && /process\.env|NODE_ENV|isDev|development|test|!==?\s*['"]production|===?\s*['"](development|test)/i.test(v))) continue;
      if (!/typeorm|DataSource|TypeOrmModule/.test(f.text)) continue;
      startupSchema.push({ file: f.rel, line: lineOf(f.text, m.index!), what: `TypeORM synchronize: ${v}`, severity: v === "true" ? "high" : "medium" });
    }
  }
  for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
    if (/prisma\s+db\s+push/.test(script) && /^(start|prestart|deploy|predeploy|postinstall|build|release|start:prod|migrate(:deploy)?)$/.test(name))
      startupSchema.push({ file: "package.json", line: 1, what: `scripts.${name} runs prisma db push`, severity: "medium" });
  }
  for (const rel of ["Dockerfile", "Procfile", "fly.toml", "render.yaml", "railway.json"].filter((r) => exists(dir, r))) {
    const text = read(path.join(dir, rel));
    const m = /prisma\s+db\s+push|migrate:fresh|db:schema:load|syncdb/.exec(text);
    if (m) startupSchema.push({ file: rel, line: lineOf(text, m.index), what: m[0], severity: m[0] === "migrate:fresh" ? "high" : "medium" });
  }
  const orm = deps.prisma || deps["@prisma/client"] ? "Prisma" : deps.sequelize ? "Sequelize" : deps.typeorm ? "TypeORM" : deps.knex ? "Knex" : deps["drizzle-orm"] ? "Drizzle" : deps["@mikro-orm/core"] ? "MikroORM"
    : /\bdjango\b/i.test(req) ? "Django" : /sqlalchemy/i.test(req) ? "SQLAlchemy" : /laravel\/framework/.test(composer) ? "Laravel" : /doctrine\/orm/.test(composer) ? "Doctrine" : null;
  return { tools, migrations: migrations.sort((a, b) => a.file.localeCompare(b.file)), orm, startupSchema, mongoOnly };
}

/** Commands that roll back and re-apply the latest migration, by tool */
export function roundTripCommands(tools: Set<Tool>): { down: string; up: string } | null {
  if (tools.has("knex")) return { down: "npx knex migrate:down", up: "npx knex migrate:up" };
  if (tools.has("sequelize")) return { down: "npx sequelize-cli db:migrate:undo", up: "npx sequelize-cli db:migrate" };
  if (tools.has("alembic")) return { down: "alembic downgrade -1", up: "alembic upgrade head" };
  if (tools.has("laravel")) return { down: "php artisan migrate:rollback --step=1 --force", up: "php artisan migrate --force" };
  return null;
}
/** The tool's own check that models and migrations agree */
export function driftCommand(tools: Set<Tool>, dir: string): string | null {
  if (tools.has("prisma")) {
    const schema = walkFiles(dir, /(^|\/)schema\.prisma$/, 5)[0];
    return schema ? `npx prisma migrate diff --from-url "$VERIQ_MIGRATIONS_DB_URL" --to-schema-datamodel ${JSON.stringify(schema)} --exit-code` : null;
  }
  if (tools.has("django")) return "python manage.py makemigrations --check --dry-run";
  if (tools.has("alembic")) return "alembic check";
  return null;
}

function runCommand(ctx: RunContext, cmd: string, cwd: string, timeoutSec: number, env: Record<string, string>): { ok: boolean; output: string } {
  const r = spawnSync("bash", ["-c", cmd], { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 });
  let out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim();
  for (const secret of [...(ctx.auth?.secretValues() ?? []), ...Object.values(env)]) if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  out = scrubDbError(out.split("\n").slice(-15).join("\n")).slice(0, 1500);
  return { ok: r.status === 0 && !r.error, output: r.error ? `${(r.error as Error).message}\n${out}` : out };
}

export const migrationsPlugin: QaPlugin = {
  name: "migrations",
  layer: "api",
  description: "Schema changes are versioned migrations with a working rollback (Node.js, Python and PHP tools), checked in the code and, on a throwaway database, by rolling the latest one back and applying it again",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s: Settings = migrationsSchema.parse(ctx.config.pluginSettings?.["migrations"] ?? {});
    if (ctx.config.backend.none) throw new SkipError("No backend source to read migrations from (backend: false)");
    const appDir = process.env.QA_APP_DIR && fs.existsSync(process.env.QA_APP_DIR) ? process.env.QA_APP_DIR : ctx.config.backend.dir;
    const found = findMigrations(appDir);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const tools = [...found.tools];
    const add = (f: Omit<Finding, "plugin" | "category">) => findings.push({ plugin: "migrations", category: "quality", ...f });

    // ── Versioned migrations (readiness "migrations") ──
    for (const h of found.startupSchema) add({ severity: h.severity, target: `${h.file}:${h.line}`, key: `startup:${h.file}:${h.line}`, readiness: ["migrations"], confidence: "high",
      title: `The schema is changed at start-up: ${h.what}`,
      detail: `${h.file}${h.line > 1 ? ` line ${h.line}` : ""}: ${h.what}. The database is altered to match the models whenever the app starts, with no reviewed, versioned step: ${h.severity === "high" ? "force/synchronize can drop and recreate tables, losing their data" : "a renamed field becomes a dropped column plus a new empty one"}, and there is nothing to roll back to.`,
      remediation: "Generate migrations (sequelize-cli migration:generate, typeorm migration:generate, prisma migrate dev) and run them in the deploy (migrate deploy / db:migrate); keep sync and synchronize off outside throwaway test databases." });
    if (!tools.length && found.orm && !found.mongoOnly && !found.startupSchema.length) add({ severity: "medium", target: found.orm, key: "no-migrations", readiness: ["migrations"], confidence: "medium",
      title: `${found.orm} is used but there are no migrations`,
      detail: `The code uses ${found.orm}, but VeriQ found no migration files. The schema of each database was made by hand or by syncing models, so staging and production can differ silently and a new environment can't be rebuilt from the repository.`,
      remediation: "Create a baseline migration from the current schema (prisma migrate diff, makemigrations, alembic revision --autogenerate, php artisan schema:dump) and from then on change the schema only through migrations." });
    if (tools.length) cases.push({ name: `migrations: ${found.migrations.length} file(s) (${tools.join(", ")})${found.startupSchema.length ? `, schema also changed at start-up` : ""}`, status: found.startupSchema.length ? "failed" : "passed", tags: ["readiness:migrations"] });
    else if (found.startupSchema.length) cases.push({ name: "migrations: none; schema changed at start-up", status: "failed", tags: ["readiness:migrations"] });
    else if (found.orm && !found.mongoOnly) cases.push({ name: `migrations: none for ${found.orm}`, status: "failed", tags: ["readiness:migrations"] });

    // ── Rollback in the code (readiness "migration-rollback") ──
    const noRollback = found.migrations.filter((m) => m.rollback === "missing" || m.rollback === "empty" || m.rollback === "refuses");
    const latest = found.migrations.at(-1);
    if (noRollback.length) {
      const newest = noRollback.includes(latest!) ? latest! : null;
      add({ severity: newest ? "medium" : "low", target: newest ? newest.file : `${noRollback.length} migration(s)`, key: "no-rollback", readiness: ["migration-rollback"], confidence: "high",
        title: newest ? `The latest migration can't be rolled back (${newest.rollback === "refuses" ? "it refuses" : newest.rollback === "empty" ? "its rollback is empty" : "no rollback"})` : `${noRollback.length} of ${found.migrations.length} migrations can't be rolled back`,
        detail: `${noRollback.slice(-10).map((m) => `${m.file}: ${m.rollback === "missing" ? "no down/downgrade" : m.rollback === "empty" ? "the rollback does nothing" : `refuses${m.why ? ` (${m.why})` : ""}`}`).join("\n")}${noRollback.length > 10 ? `\n…and ${noRollback.length - 10} more` : ""}\nIf a deploy goes wrong, the schema can't be taken back to the version the previous release expects.`,
        remediation: "Write the reverse of each change (drop what up() added, re-add what it removed); for data migrations give RunPython a reverse_code (RunPython.noop when nothing needs undoing). Test it: roll back and re-apply the latest migration in CI (this check does it on the fresh database)." });
    }
    const forwardOnly = found.migrations.filter((m) => m.rollback === "forward-only");
    if (forwardOnly.length && !found.migrations.some((m) => m.rollback === "yes")) add({ severity: "low", target: tools.join(", "), key: "forward-only", readiness: ["migration-rollback"], confidence: "high",
      title: `${tools.join(", ")} migrations have no rollback scripts`,
      detail: `${forwardOnly.length} migration(s); ${tools.includes("prisma") ? "Prisma" : tools.includes("drizzle") ? "Drizzle" : "Flyway Community"} applies migrations forward only. A bad release is undone by writing and deploying a new migration, under pressure.`,
      remediation: tools.includes("prisma") ? "Keep a down.sql next to each migration (prisma migrate diff --from-schema-datamodel new --to-schema-datamodel old --script > down.sql) and practise applying it." : "Prepare the reverse SQL with each migration and test applying it." });
    const recent = found.migrations.slice(-s.recent).filter((m) => m.destructive.length);
    for (const m of recent) add({ severity: "low", target: m.file, key: `destructive:${m.file}`, readiness: ["migration-rollback"], confidence: "medium",
      title: `${m.file} drops data that no rollback brings back`,
      detail: `It runs ${m.destructive.join(", ")}. Rolling it back recreates the table or column empty; and the previous release, still running during the deploy, breaks if it reads it.`,
      remediation: "Expand, then contract: stop using the column in one release, drop it in a later one (after a backup), so a rollback of the code never meets a missing column." });
    if (found.migrations.length) cases.push({ name: `rollback: ${found.migrations.length - noRollback.length - forwardOnly.length} of ${found.migrations.length} migration(s) have a rollback`, status: noRollback.length || (forwardOnly.length && !found.migrations.some((m) => m.rollback === "yes")) ? "failed" : "passed", tags: ["readiness:migration-rollback"] });

    // ── Live: on a database VeriQ may change ──
    const target = dbTarget(ctx, s.database);
    const fresh = process.env.QA_FRESH_DB === "true";
    const mayChange = isTarget(target) && target.local && (fresh || (ctx.config.allowMutations && ctx.config.disposable));
    const why = !isTarget(target) ? target.reason : !target.local ? "the database is not on this machine" : "set allowMutations and disposable (or run in GitHub with the app started there) to let VeriQ roll back on this database";
    if (fresh && process.env.QA_APP_MIGRATE && tools.length) cases.push({ name: `migrations ran on a fresh database in this run (${process.env.QA_APP_MIGRATE})`, status: "passed", tags: ["readiness:migrations"] });
    if (!mayChange || !isTarget(target)) {
      if (tools.length) cases.push({ name: `drift and round trip not run: ${why}`, status: "skipped" });
    } else {
      const url = process.env[target.spec.urlEnv] ?? "";
      const env = { VERIQ_MIGRATIONS_DB_URL: url };
      const drift = s.driftCommand ?? driftCommand(found.tools, appDir);
      if (drift) {
        const r = runCommand(ctx, drift, appDir, s.timeoutSec, env);
        if (!r.ok) add({ severity: "medium", target: drift, key: "drift", readiness: ["migrations"], confidence: "medium",
          title: "The models and the migrations disagree",
          detail: `${drift} exited with an error:\n${r.output}\nA change to the models has no migration yet (or the migrations changed the schema in a way the models don't describe), so the next deploy's database won't match the code.`,
          remediation: "Generate the missing migration (prisma migrate dev, makemigrations, alembic revision --autogenerate) and commit it with the model change." });
        cases.push({ name: `drift: ${drift}`, status: r.ok ? "passed" : "failed", tags: ["readiness:migrations"] });
      }
      const trip = s.rollback ?? roundTripCommands(found.tools);
      if (!trip) cases.push({ name: `round trip not run: no rollback command known for ${tools.join(", ") || "this project"} (set pluginSettings.migrations.rollback)`, status: "skipped" });
      else {
        let conn: DbConn | null = null;
        const snapshot = async () => { conn ??= await openDb(target.spec, ctx.config.target.timeoutMs); return schemaLines(await readSchema(conn)); };
        try {
          const before = await snapshot();
          const down = runCommand(ctx, trip.down, appDir, s.timeoutSec, env);
          if (!down.ok) {
            add({ severity: "high", target: trip.down, key: "rollback-fails", readiness: ["migration-rollback"], confidence: "high", title: "Rolling back the latest migration fails",
              detail: `${trip.down} failed on a fresh copy of the database:\n${down.output}`, remediation: "Fix the latest migration's down/downgrade so it reverses exactly what up/upgrade did." });
            cases.push({ name: `round trip: ${trip.down} failed`, status: "failed", tags: ["readiness:migration-rollback"] });
          } else {
            const middle = await snapshot();
            const up = runCommand(ctx, trip.up, appDir, s.timeoutSec, env);
            const after = up.ok ? await snapshot() : [];
            const changed = middle.join("\n") !== before.join("\n");
            const missing = before.filter((l) => !after.includes(l)), extra = after.filter((l) => !before.includes(l));
            if (!up.ok) add({ severity: "high", target: trip.up, key: "reapply-fails", readiness: ["migration-rollback"], confidence: "high", title: "The latest migration can't be applied again after its rollback",
              detail: `${trip.up} failed after ${trip.down}:\n${up.output}\nThe rollback left something behind (a table, an index, a type) that the migration then tries to create again.`, remediation: "Make down() remove everything up() creates (indexes, enum types, constraints too)." });
            else if (missing.length || extra.length) add({ severity: "high", target: trip.down, key: "roundtrip-differs", readiness: ["migration-rollback"], confidence: "high",
              title: "Rolling back and re-applying the latest migration changes the schema",
              detail: `After ${trip.down} and ${trip.up} the structure differs from before:\n${[...missing.slice(0, 10).map((l) => `− ${l}`), ...extra.slice(0, 10).map((l) => `+ ${l}`)].join("\n")}`,
              remediation: "Make down() the exact reverse of up(): same columns, types, nullability, defaults, indexes and constraints." });
            else if (!changed) add({ severity: "medium", target: trip.down, key: "rollback-noop", readiness: ["migration-rollback"], confidence: "medium",
              title: "Rolling back the latest migration changed nothing",
              detail: `${trip.down} succeeded but the tables, columns, indexes and constraints were the same before and after. Unless the latest migration only changes data, its rollback is empty.`,
              remediation: "Write the reverse of the latest migration's changes in its down/downgrade." });
            cases.push({ name: `round trip: ${trip.down}, then ${trip.up}${!up.ok ? ": re-apply failed" : missing.length || extra.length ? ": schema differs" : !changed ? ": rollback changed nothing" : ": schema restored"}`,
              status: up.ok && changed && !missing.length && !extra.length ? "passed" : "failed", tags: ["readiness:migration-rollback"] });
            const seed = s.seed ?? process.env.QA_APP_SEED;
            if (seed && up.ok) { const r = runCommand(ctx, seed, appDir, s.timeoutSec, env); if (!r.ok) ctx.log.warn(`migrations: the seed command after the round trip failed: ${r.output.split("\n").pop()}`); }
          }
        } catch (e) { cases.push({ name: `round trip could not be measured: ${(e as Error).message}`, status: "skipped" }); }
        finally { await (conn as DbConn | null)?.close(); }
      }
    }
    if (!cases.some((c) => c.status !== "skipped")) throw new SkipError(found.mongoOnly ? "MongoDB without a migration tool: there is no schema to migrate (indexes are checked by mongo-indexes)" : "No migrations, ORM or database schema found in the backend source");
    return { findings, cases, stats: { migrations: found.migrations.length } };
  },
};
