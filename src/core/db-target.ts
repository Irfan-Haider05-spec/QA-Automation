/**
 * Which database a database check reads, and whether it may.
 *
 * In order: the check's own `database` setting, then the one of pluginSettings["db-checks"], then
 * QA_DB_URL, then the variables a framework reads (DATABASE_URL, MONGODB_URI, …). The type comes
 * from the setting or from the URL's scheme.
 *
 * A URL found in a framework variable is used only when it points at this machine (127.0.0.1,
 * localhost, a SQLite file): that is the fresh database VeriQ starts next to the app in GitHub, or
 * a developer's local one. A team's CI can hold a production DATABASE_URL for other jobs; VeriQ
 * reads a remote database only when it is configured for VeriQ (urlEnv or QA_DB_URL).
 */
import path from "node:path";
import { z } from "zod";
import type { RunContext } from "./context.js";
import { DB_TYPES, sqlitePath, type DbSpec, type DbType } from "./db.js";

export const dbTargetSchema = z.object({
  type: z.enum(DB_TYPES).optional(),
  urlEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/).optional(),
  database: z.string().min(1).max(200).optional(),
}).strict();

/** Variables frameworks read their database from, in the order they are tried */
export const APP_DB_VARS = ["DATABASE_URL", "MONGODB_URI", "MONGO_URI", "MONGO_URL", "DB_URL"] as const;

export function dbTypeOf(url: string): DbType | null {
  if (/^mongodb(\+srv)?:\/\//i.test(url)) return "mongodb";
  if (/^(postgres(ql)?|pglite):\/\//i.test(url)) return "postgres";
  if (/^(mysql|mariadb):\/\//i.test(url)) return "mysql";
  if (/^(sqlserver|mssql):\/\//i.test(url)) return "sqlserver";
  if (/^oracle:\/\//i.test(url)) return "oracle";
  if (/^(sqlite|file):/i.test(url) || /\.(db|sqlite3?)$/i.test(url)) return "sqlite";
  return null;
}

/** On this machine: a loopback host, an embedded database or a file */
export function isLocalDbUrl(url: string): boolean {
  const type = dbTypeOf(url);
  if (type === "sqlite" || /^pglite:/i.test(url)) return true;
  if (type === "sqlserver" && /^sqlserver:/i.test(url)) return /^sqlserver:\/\/(localhost|127\.0\.0\.1|\[?::1\]?)[:;]/i.test(url);
  if (type === "oracle") return /@(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(url);
  // scheme://[user[:password]@]host[:port][,host[:port]…][/path][?query] (MongoDB may list several hosts; +srv looks them up in DNS)
  if (/^mongodb\+srv:/i.test(url)) return false;
  const authority = (/^[a-z][\w+.-]*:\/\/([^/?#]*)/i.exec(url)?.[1] ?? "").replace(/^.*@/, "");
  const hosts = authority.split(",").map((h) => h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase());
  return hosts.length > 0 && hosts.every((h) => h === "localhost" || h === "127.0.0.1" || h === "::1");
}

export interface DbTarget {
  spec: DbSpec;
  /** Where it came from, for messages: "pluginSettings.db-schema", "QA_DB_URL", "DATABASE_URL (this machine)" */
  source: string;
  local: boolean;
}

type Own = z.output<typeof dbTargetSchema> | undefined;

/** The database to read, or why there is none (a reason to show when skipping) */
export function dbTarget(ctx: RunContext, own: Own): DbTarget | { reason: string } {
  const shared = (ctx.config.pluginSettings?.["db-checks"] as { database?: Own } | undefined)?.database;
  for (const [setting, source] of [[own, "its own database setting"], [shared, 'pluginSettings["db-checks"].database']] as const) {
    if (!setting || (!setting.urlEnv && !setting.type)) continue;
    const urlEnv = setting.urlEnv ?? "QA_DB_URL";
    const url = process.env[urlEnv];
    if (!url) return { reason: `${source} names ${urlEnv}, which is not set` };
    const type = setting.type ?? dbTypeOf(url);
    if (!type) return { reason: `${urlEnv} is not a database URL VeriQ knows (set type in ${source})` };
    return { spec: { type, urlEnv, database: setting.database }, source, local: isLocalDbUrl(url) };
  }
  if (process.env.QA_DB_URL) {
    const type = dbTypeOf(process.env.QA_DB_URL);
    if (!type) return { reason: "QA_DB_URL is not a database URL VeriQ knows (set database.type in the check's settings)" };
    return { spec: { type, urlEnv: "QA_DB_URL", database: own?.database }, source: "QA_DB_URL", local: isLocalDbUrl(process.env.QA_DB_URL) };
  }
  for (const name of APP_DB_VARS) {
    const url = process.env[name];
    if (!url) continue;
    const type = dbTypeOf(url);
    if (!type) continue;
    if (!isLocalDbUrl(url)) return { reason: `${name} points at a database on another machine; VeriQ reads a remote database only when you name it (QA_DB_URL, or database.urlEnv in the check's settings) with a read-only user` };
    // A relative SQLite file is relative to the app (where it runs), not to VeriQ
    const appDir = process.env.QA_APP_DIR || ctx.config.backend?.dir;
    if (type === "sqlite" && appDir && !path.isAbsolute(sqlitePath(url))) {
      process.env.QA_SQLITE_RESOLVED = `file:${path.resolve(appDir, sqlitePath(url))}`;
      return { spec: { type, urlEnv: "QA_SQLITE_RESOLVED", database: own?.database }, source: `${name} (this machine)`, local: true };
    }
    return { spec: { type, urlEnv: name, database: own?.database }, source: `${name} (this machine)`, local: true };
  }
  return { reason: "No database to read: set QA_DB_URL to a read-only connection string (or database.urlEnv in the check's settings)" };
}

export const isTarget = (t: DbTarget | { reason: string }): t is DbTarget => "spec" in t;
