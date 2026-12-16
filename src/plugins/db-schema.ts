/**
 * The database's own rules, read from its catalog and checked against its data (read only):
 *
 *  Indexes (readiness "indexes", SQL engines; MongoDB has mongo-indexes):
 *   - reference columns (declared foreign keys, and *_id columns that name a table) with no index
 *     that starts with them: every join and every delete of the parent scans the child table;
 *   - tables the server keeps reading in full (PostgreSQL pg_stat_user_tables, MySQL's sys schema
 *     when performance_schema is on, SQL Server's missing-index suggestions);
 *   - indexes another one already covers (same leading columns), and on PostgreSQL indexes never
 *     used in at least a week of statistics: each slows every write;
 *   - tables without a primary key.
 *  Unique values (readiness "unique-constraints"): columns that identify someone or something
 *   (email, username, slug, phone, sku, …; configurable) without a unique index, the duplicates
 *   already in them, and on case-sensitive engines duplicates that differ only in letter case
 *   (Ali@x.com and ali@x.com) when the unique rule does not ignore case.
 *  References (readiness "foreign-keys"): *_id columns that name a table but have no foreign key
 *   (and MySQL tables on MyISAM, which ignores foreign keys), foreign keys the server never
 *   validated, and the orphans themselves: rows whose reference points at nothing. MongoDB has no
 *   foreign keys; its ObjectId fields named after a collection are checked for orphans on a sample.
 *
 * Tables larger than maxScanRows get the structural checks only (no full counting).
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { openDb, type DbConn, type DbType } from "../core/db.js";
import { cappedCountSql, quoteIdent, readSchema, tableKey, tableRef, type DbIndex, type DbSchema, type DbTable } from "../core/db-catalog.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const IDENTITY_COLUMNS = "^(email|e_?mail_?address|username|user_?name|login|handle|slug|sku|phone(_?number)?|mobile(_?number)?|msisdn|national_?id|cnic|iban|referral_?code|invite_?code|coupon_?code|api_?key)$";

export const dbSchemaSchema = z.object({
  database: dbTargetSchema.optional(),
  /** Column names (regular expression, case-insensitive) whose values must be unique */
  uniqueColumns: z.string().max(2000).default(IDENTITY_COLUMNS),
  /** Tables or table.column to leave out */
  ignore: z.array(z.string().max(200)).max(200).default([]),
  /** Larger tables get the structural checks only */
  maxScanRows: z.number().int().min(1000).max(50_000_000).default(2_000_000),
  /** MongoDB: documents read per reference for the orphan count */
  mongoSample: z.number().int().min(100).max(100_000).default(5000),
  /** A table this large without an index on a reference or with full scans is "medium"; smaller is "low" */
  bigTableRows: z.number().int().min(100).max(100_000_000).default(10_000),
}).strict();
type Settings = z.output<typeof dbSchemaSchema>;

// ---------- names ----------

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
const bare = (table: string) => table.split(".").pop()!;
/** Table names a reference base could point at: user → user, users; category → categories; box → boxes */
export function tableCandidates(base: string): string[] {
  const b = snake(base);
  return [...new Set([b, `${b}s`, `${b}es`, b.replace(/y$/, "ies"), b.replace(/(s|x|ch|sh)$/, "$1es"), b === "person" ? "people" : b, b === "child" ? "children" : b])];
}
/** The table a column refers to, by its name: order_id / orderId / owner_user_id (→ user) */
export function referencedTable(column: string, tables: string[], selfTable?: string): string | null {
  const s = snake(column);
  const m = /^(.+)_id$/.exec(s);
  if (!m) return null;
  const byName = new Map(tables.map((t) => [snake(bare(t)), t]));
  const parts = m[1].split("_");
  for (const base of [m[1], parts[parts.length - 1]]) {
    for (const c of tableCandidates(base)) {
      const t = byName.get(c);
      if (t && t !== selfTable) return t;
    }
  }
  return null;
}

// ---------- helpers ----------

/** An index can serve lookups by these columns when it starts with them */
const leadsWith = (ix: DbIndex, cols: string[]) => cols.every((c, i) => ix.columns[i]?.toLowerCase() === c.toLowerCase());
const CASE_INSENSITIVE: DbType[] = ["mysql", "sqlserver"];
const IGNORE_CASE_COLUMNS = /^(email|e_?mail_?address|username|user_?name|login|handle)$/i;
const plural = (n: number, word: string) => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;

interface Ctx {
  conn: DbConn; schema: DbSchema; s: Settings; findings: Finding[]; cases: CaseResult[]; warnings: string[];
  rows: Map<string, number | null>;
  table(key: string): DbTable | undefined;
}

async function one(conn: DbConn, sql: string): Promise<Record<string, unknown> | null> {
  const r = await conn.run({ sql });
  return r.rows[0] ?? null;
}

/** Row count, from the catalog's estimate or a count capped just above maxScanRows */
async function rowsOf(x: Ctx, key: string): Promise<number | null> {
  if (x.rows.has(key)) return x.rows.get(key)!;
  const t = x.table(key);
  let n: number | null = t?.rows ?? null;
  if (t && (n === null || n < 1000)) {
    try { n = Number((await one(x.conn, cappedCountSql(x.schema.type, tableRef(x.schema.type, t), null, x.s.maxScanRows + 1)))?.n ?? 0); }
    catch (e) { x.warnings.push(`${key}: rows could not be counted: ${(e as Error).message}`); }
  }
  x.rows.set(key, n);
  return n;
}

function finding(x: Ctx, f: Omit<Finding, "plugin" | "category" | "confidence"> & { category?: Finding["category"]; confidence?: Finding["confidence"] }) {
  x.findings.push({ plugin: "db-schema", category: "quality", confidence: "high", ...f });
}

// ---------- references ----------

interface Ref { table: string; columns: string[]; refTable: string; refColumns: string[]; declared: boolean; trusted: boolean }

function references(x: Ctx, ignored: (t: string, c?: string) => boolean): Ref[] {
  const { schema } = x;
  const refs: Ref[] = schema.foreignKeys.filter((f) => !ignored(f.table, f.columns[0]))
    .map((f) => ({ table: f.table, columns: f.columns, refTable: f.refTable, refColumns: f.refColumns, declared: true, trusted: f.trusted }));
  if (schema.type === "mongodb") return refs;
  const names = schema.tables.map((t) => tableKey(schema.type, t));
  const pk = (t: string) => schema.indexes.find((i) => i.table === t && i.primary)?.columns ?? [];
  for (const c of schema.columns) {
    if (ignored(c.table, c.name) || schema.foreignKeys.some((f) => f.table === c.table && f.columns[0]?.toLowerCase() === c.name.toLowerCase())) continue;
    // Polymorphic references (commentable_id + commentable_type) can't have a foreign key
    if (schema.columns.some((o) => o.table === c.table && snake(o.name) === snake(c.name).replace(/_id$/, "_type"))) continue;
    const target = referencedTable(c.name, names, c.table);
    if (!target) continue;
    const key = pk(target);
    if (key.length !== 1) continue;
    refs.push({ table: c.table, columns: [c.name], refTable: target, refColumns: key, declared: false, trusted: false });
  }
  return refs;
}

async function orphans(x: Ctx, r: Ref): Promise<number | null> {
  const { type } = x.schema;
  const child = x.table(r.table), parent = x.table(r.refTable);
  if (!child || !parent || r.columns.length !== r.refColumns.length) return null;
  const notNull = r.columns.map((c) => `c.${quoteIdent(type, c)} IS NOT NULL`).join(" AND ");
  const match = r.columns.map((c, i) => `p.${quoteIdent(type, r.refColumns[i])} = c.${quoteIdent(type, c)}`).join(" AND ");
  const sql = cappedCountSql(type, `${tableRef(type, child)} c`, `${notNull} AND NOT EXISTS (SELECT 1 FROM ${tableRef(type, parent)} p WHERE ${match})`, x.s.maxScanRows);
  try { return Number((await one(x.conn, sql))?.n ?? 0); }
  catch (e) { x.warnings.push(`${r.table}.${r.columns.join(",")}: orphans could not be counted: ${(e as Error).message}`); return null; }
}

async function checkReferences(x: Ctx, ignored: (t: string, c?: string) => boolean) {
  const { schema } = x;
  const refs = references(x, ignored);
  for (const r of refs) {
    const label = `${r.table}.${r.columns.join(",")} → ${r.refTable}`;
    let failed = false;
    if (!r.declared) {
      failed = true;
      finding(x, { severity: "medium", target: `${r.table}.${r.columns.join(",")}`, key: `nofk:${label}`, readiness: ["foreign-keys"], cwe: ["CWE-1173"],
        title: `${r.table}.${r.columns[0]} refers to ${r.refTable} without a foreign key`,
        detail: `By its name, ${r.table}.${r.columns[0]} holds the ${r.refColumns[0]} of a ${bare(r.refTable)} row, but the database does not enforce it: deleting a ${bare(r.refTable)} row, or a bug that writes a wrong value, leaves ${r.table} rows pointing at nothing.`,
        remediation: `Add the foreign key (after cleaning up existing orphans), with the ON DELETE behaviour you want: ALTER TABLE ${r.table} ADD FOREIGN KEY (${r.columns[0]}) REFERENCES ${r.refTable} (${r.refColumns[0]}) ON DELETE RESTRICT (or CASCADE / SET NULL). If it is not a reference, add it to pluginSettings["db-schema"].ignore.`,
        confidence: "medium" });
    } else if (!r.trusted) {
      failed = true;
      finding(x, { severity: "low", target: `${r.table}.${r.columns.join(",")}`, key: `untrusted:${label}`, readiness: ["foreign-keys"],
        title: `The foreign key ${r.table}.${r.columns.join(",")} → ${r.refTable} is not validated`,
        detail: "The server checks new rows only; rows that were there when the key was added (or written while it was disabled) were never checked.",
        remediation: schema.type === "postgres" ? `ALTER TABLE ${r.table} VALIDATE CONSTRAINT <name>` : schema.type === "sqlserver" ? `ALTER TABLE ${r.table} WITH CHECK CHECK CONSTRAINT <name>` : "Re-enable and validate the constraint." });
    }
    // A trusted foreign key on a server that always enforces it can't have orphans; SQLite and MySQL can be told not to check
    const counts = !r.declared || !r.trusted || schema.type === "sqlite" || schema.type === "mysql";
    let n: number | null = null;
    const size = counts ? await rowsOf(x, r.table) : null;
    if (counts && size !== null && size <= x.s.maxScanRows) n = await orphans(x, r);
    if (n) {
      failed = true;
      finding(x, { severity: "high", target: `${r.table}.${r.columns.join(",")}`, key: `orphans:${label}`, readiness: ["foreign-keys"], cwe: ["CWE-1173"],
        title: `${r.table}.${r.columns.join(",")}: ${plural(n, "row")} ${n === 1 ? "points" : "point"} at ${r.refTable} rows that don't exist`,
        detail: `${n.toLocaleString("en")} row(s) of ${r.table} have a ${r.columns.join(",")} with no matching ${r.refTable}.${r.refColumns.join(",")}${n >= x.s.maxScanRows ? " (counting stopped there)" : ""}. Screens that join them show blanks or fail, and totals that join them are wrong.`,
        remediation: `Find them with SELECT * FROM ${r.table} c WHERE NOT EXISTS (SELECT 1 FROM ${r.refTable} p WHERE p.${r.refColumns[0]} = c.${r.columns[0]}); fix or delete them, then ${r.declared ? (schema.type === "sqlite" ? "turn foreign keys on in every connection (PRAGMA foreign_keys = ON)" : "keep FOREIGN_KEY_CHECKS on in imports") : "add the foreign key"}.` });
    }
    x.cases.push({ name: `reference ${label}${r.declared ? "" : " (by name)"}${n === null ? (counts ? ", orphans not counted" : "") : `, ${plural(n, "orphan")}`}`, status: failed ? "failed" : "passed", tags: ["readiness:foreign-keys"] });
  }
  if (schema.type === "mysql") for (const t of schema.tables.filter((t) => /myisam|aria|memory/i.test(t.engine ?? ""))) {
    if (!refs.some((r) => r.table === t.name || r.refTable === t.name) || ignored(t.name)) continue;
    finding(x, { severity: "medium", target: t.name, key: `engine:${t.name}`, readiness: ["foreign-keys"],
      title: `${t.name} uses ${t.engine}, which ignores foreign keys and transactions`,
      detail: `${t.engine} tables accept foreign key definitions but never enforce them, and a failed request can leave half its changes behind.`,
      remediation: `ALTER TABLE ${t.name} ENGINE = InnoDB (check its size and run it in a quiet window).` });
    x.cases.push({ name: `${t.name} engine ${t.engine}`, status: "failed", tags: ["readiness:foreign-keys"] });
  }
  return refs;
}

async function checkMongoReferences(x: Ctx, ignored: (t: string, c?: string) => boolean) {
  const names = x.schema.tables.map((t) => t.name);
  for (const c of x.schema.columns) {
    if (c.type !== "objectid" || c.name === "_id" || ignored(c.table, c.name)) continue;
    const base = /_?id$/i.test(c.name) ? c.name : `${c.name}_id`;
    const target = referencedTable(base, names, c.table);
    if (!target) continue;
    const label = `${c.table}.${c.name} → ${target}`;
    try {
      const r = await x.conn.run({ collection: c.table, pipeline: [{ $match: { [c.name]: { $type: "objectId" } } }, { $limit: x.s.mongoSample },
        { $lookup: { from: target, localField: c.name, foreignField: "_id", as: "veriq_ref" } },
        { $group: { _id: null, read: { $sum: 1 }, orphans: { $sum: { $cond: [{ $eq: [{ $size: "$veriq_ref" }, 0] }, 1, 0] } } } }] });
      const read = Number(r.rows[0]?.read ?? 0), n = Number(r.rows[0]?.orphans ?? 0);
      if (n) finding(x, { severity: "high", target: `${c.table}.${c.name}`, key: `orphans:${label}`, readiness: ["foreign-keys"], cwe: ["CWE-1173"],
        title: `${c.table}.${c.name}: ${plural(n, "document")} ${n === 1 ? "points" : "point"} at ${target} documents that don't exist`,
        detail: `Of ${read.toLocaleString("en")} ${c.table} document(s) read, ${n.toLocaleString("en")} have a ${c.name} with no ${target} document. MongoDB does not keep references: deleting a ${target} document leaves them behind, and populate() returns null for them.`,
        remediation: `Delete or reassign the dependants when a ${target} document is deleted (in the same transaction, or a Mongoose pre('deleteOne') hook), then clean up the existing ones.` });
      x.cases.push({ name: `reference ${label}: ${read} read, ${plural(n, "orphan")}`, status: n ? "failed" : "passed", tags: ["readiness:foreign-keys"] });
    } catch (e) { x.warnings.push(`${label}: orphans could not be counted: ${(e as Error).message}`); }
  }
}

// ---------- unique values ----------

async function checkUnique(x: Ctx, ignored: (t: string, c?: string) => boolean) {
  const { schema, conn } = x;
  const type = schema.type;
  const re = new RegExp(x.s.uniqueColumns, "i");
  for (const c of schema.columns) {
    if (!re.test(c.name) || ignored(c.table, c.name)) continue;
    if (type !== "mongodb" && !/char|text|string|citext|varchar|nvarchar|clob/.test(c.type)) continue;
    if (type === "mongodb" && c.type !== "string") continue;
    const target = `${c.table}.${c.name}`;
    const lc = c.name.toLowerCase();
    // Unique alone, or unique within a scope (tenant_id, store_id) or alongside a soft-delete column
    const uniques = schema.indexes.filter((i) => i.table === c.table && i.unique && (
      (i.columns.some((k) => k.toLowerCase() === lc) && i.columns.every((k) => k.toLowerCase() === lc || /(_id|Id|_at)$/.test(k) || k === "deleted"))
      || (i.expression !== null && new RegExp(`lower\\(\\(?"?${lc}"?`, "i").test(i.expression))));
    const ci = CASE_INSENSITIVE.includes(type) || c.type === "citext" || uniques.some((i) => i.expression !== null && /lower\(/i.test(i.expression));
    const scope = uniques.find((i) => i.columns.length > 1)?.columns.filter((k) => k.toLowerCase() !== lc) ?? [];
    const ignoreCase = IGNORE_CASE_COLUMNS.test(c.name);
    let failed = false;
    if (!uniques.length) {
      failed = true;
      finding(x, { severity: "medium", target, key: `nounique:${target}`, readiness: ["unique-constraints"], cwe: ["CWE-1173"],
        title: `${target} has no unique index`,
        detail: `Nothing in the database stops two ${bare(c.table)} rows with the same ${c.name}. A check in the code ("is this ${c.name} taken?") is not enough: two sign-ups at the same moment both pass it.`,
        remediation: type === "mongodb" ? `db.${c.table}.createIndex({ ${c.name}: 1 }, { unique: true${ignoreCase ? ", collation: { locale: \"en\", strength: 2 }" : ""} }) after removing duplicates; in Mongoose, unique: true on the field.`
          : `CREATE UNIQUE INDEX ON ${c.table} (${ignoreCase && !CASE_INSENSITIVE.includes(type) ? `LOWER(${c.name})` : c.name}) after removing duplicates; scope it with the tenant column if values repeat across tenants.` });
    }
    const size = type === "mongodb" ? x.table(c.table)?.rows ?? null : await rowsOf(x, c.table);
    let dup: { groups: number; rows: number } | null = null;
    if (size !== null && size <= x.s.maxScanRows && size > 1) {
      const exact = !!uniques.length && (ci || !ignoreCase);
      if (!exact) {
        try { dup = await duplicates(x, c.table, c.name, scope, ignoreCase && !ci ? true : false); }
        catch (e) { x.warnings.push(`${target}: duplicates could not be counted: ${(e as Error).message}`); }
      }
    }
    if (dup?.groups) {
      failed = true;
      const caseOnly = !!uniques.length;
      finding(x, { severity: caseOnly ? "medium" : "high", target, key: `dups:${target}`, readiness: ["unique-constraints"], cwe: ["CWE-1173"],
        title: caseOnly ? `${target}: ${plural(dup.groups, "value")} ${dup.groups === 1 ? "exists" : "exist"} more than once in different letter case`
          : `${target}: ${plural(dup.groups, "value")} ${dup.groups === 1 ? "appears" : "appear"} more than once`,
        detail: caseOnly
          ? `The unique index compares ${c.name} exactly, so Ali@Example.com and ali@example.com are two accounts (${dup.rows.toLocaleString("en")} rows share ${dup.groups.toLocaleString("en")} values that differ only in case). Logins that lower-case the input reach only one of them.`
          : `${dup.rows.toLocaleString("en")} ${bare(c.table)} rows share ${dup.groups.toLocaleString("en")} ${c.name} value(s)${scope.length ? ` within the same ${scope.join(", ")}` : ""}${ignoreCase ? " (ignoring letter case)" : ""}. Logins, password resets and lookups by ${c.name} pick one of them at random.`,
        remediation: caseOnly ? `Merge the duplicates, then index the lower-case value (CREATE UNIQUE INDEX ON ${c.table} (LOWER(${c.name}))) or use citext, and lower-case it on save.`
          : `Merge or remove the duplicates, then add the unique index.` });
    }
    x.cases.push({ name: `unique ${target}${uniques.length ? (ci || !ignoreCase ? " (enforced)" : " (enforced, case-sensitive)") : " (not enforced)"}${dup ? `, ${plural(dup.groups, "duplicate value")}` : ""}`, status: failed ? "failed" : "passed", tags: ["readiness:unique-constraints"] });
  }
}

async function duplicates(x: Ctx, table: string, column: string, scope: string[], lower: boolean): Promise<{ groups: number; rows: number }> {
  const { type } = x.schema;
  if (type === "mongodb") {
    const key = lower ? { $toLower: `$${column}` } : `$${column}`;
    const id = scope.length ? Object.fromEntries([["k", key], ...scope.map((s) => [s, `$${s}`])]) : key;
    const r = await x.conn.run({ collection: table, pipeline: [{ $match: { [column]: { $type: "string" } } }, { $group: { _id: id, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } },
      { $group: { _id: null, groups: { $sum: 1 }, rows: { $sum: "$n" } } }] });
    return { groups: Number(r.rows[0]?.groups ?? 0), rows: Number(r.rows[0]?.rows ?? 0) };
  }
  const t = x.table(table)!;
  const col = quoteIdent(type, column);
  const key = [lower ? `LOWER(${col})` : col, ...scope.map((s) => quoteIdent(type, s))].join(", ");
  const as = type === "oracle" ? "" : "AS ";
  const r = await one(x.conn, `SELECT COUNT(*) AS grp, COALESCE(SUM(n), 0) AS cnt FROM (SELECT COUNT(*) AS n FROM ${tableRef(type, t)} WHERE ${col} IS NOT NULL GROUP BY ${key} HAVING COUNT(*) > 1) ${as}veriq_d`);
  return { groups: Number(r?.grp ?? 0), rows: Number(r?.cnt ?? 0) };
}

// ---------- indexes ----------

const STATS: Partial<Record<DbType, string>> = {
  postgres: `SELECT schemaname AS schema_name, relname AS tbl, seq_scan AS scans, seq_tup_read AS scanned, COALESCE(idx_scan, 0) AS idx, n_live_tup AS live FROM pg_stat_user_tables`,
  mysql: `SELECT object_name AS tbl, rows_full_scanned AS scanned, 0 AS scans, 0 AS idx, 0 AS live FROM sys.schema_tables_with_full_table_scans WHERE object_schema = DATABASE()`,
};

async function checkIndexes(x: Ctx, refs: Array<{ table: string; columns: string[]; refTable: string }>, ignored: (t: string, c?: string) => boolean) {
  const { schema, conn } = x;
  const type = schema.type;
  const big = x.s.bigTableRows;
  let problems = 0;
  // References without an index that starts with them (InnoDB indexes declared foreign keys itself)
  for (const r of refs) {
    if (ignored(r.table, r.columns[0])) continue;
    if (schema.indexes.some((i) => i.table === r.table && leadsWith(i, r.columns))) continue;
    const size = await rowsOf(x, r.table);
    problems++;
    finding(x, { severity: size !== null && size >= big ? "medium" : "low", category: "performance", target: `${r.table}.${r.columns.join(",")}`, key: `fkindex:${r.table}.${r.columns.join(",")}`, readiness: ["indexes"],
      title: `${r.table}.${r.columns.join(",")} has no index`,
      detail: `${r.table}.${r.columns.join(",")} refers to ${r.refTable}, but no index starts with it: listing a ${bare(r.refTable)}'s ${r.table} and deleting a ${bare(r.refTable)} read all ${size === null ? "the" : size.toLocaleString("en")} rows of ${r.table}${size !== null && size < big ? " (fast at this size, slower as it grows)" : ""}.`,
      remediation: `CREATE INDEX ON ${r.table} (${r.columns.join(", ")})${type === "postgres" ? " (CONCURRENTLY on a live table)" : ""}.` });
  }
  // Tables the server keeps reading in full
  const statsSql = STATS[type];
  if (statsSql) {
    try {
      for (const s of (await conn.run({ sql: statsSql })).rows) {
        const table = s.schema_name && s.schema_name !== "public" ? `${s.schema_name}.${s.tbl}` : String(s.tbl);
        if (ignored(table)) continue;
        const scans = Number(s.scans ?? 0), scanned = Number(s.scanned ?? 0), idx = Number(s.idx ?? 0), live = Number(s.live ?? 0) || (x.table(table)?.rows ?? 0);
        const perScan = scans ? scanned / scans : scanned;
        if (type === "postgres" ? !(live >= big && scans >= 50 && perScan >= big / 2 && scans > idx) : !(scanned >= big * 10)) continue;
        problems++;
        finding(x, { severity: "medium", category: "performance", target: table, key: `scans:${table}`, readiness: ["indexes"],
          title: `${table} is read in full again and again`,
          detail: type === "postgres"
            ? `Since the statistics were last reset, ${scans.toLocaleString("en")} sequential scans read ${scanned.toLocaleString("en")} rows of ${table} (about ${Math.round(perScan).toLocaleString("en")} per scan, ${live.toLocaleString("en")} rows now), against ${idx.toLocaleString("en")} index scans: some query filters or sorts on a column without an index.`
            : `${scanned.toLocaleString("en")} rows of ${table} were read by full table scans (sys.schema_tables_with_full_table_scans).`,
          remediation: type === "postgres" ? "Find the query in pg_stat_statements (ORDER BY total_exec_time) and EXPLAIN it; index the columns of its WHERE and ORDER BY." : "Find the query in sys.statements_with_full_table_scans and index its WHERE columns." });
      }
    } catch (e) { if (type === "postgres") x.warnings.push(`table statistics could not be read: ${(e as Error).message}`); }
  }
  if (type === "sqlserver") {
    try {
      const r = await conn.run({ sql: `SELECT OBJECT_SCHEMA_NAME(d.object_id) AS schema_name, OBJECT_NAME(d.object_id) AS tbl, d.equality_columns AS eq, d.inequality_columns AS ineq,
        s.user_seeks + s.user_scans AS uses, s.avg_user_impact AS impact FROM sys.dm_db_missing_index_details d JOIN sys.dm_db_missing_index_groups g ON g.index_handle = d.index_handle
        JOIN sys.dm_db_missing_index_group_stats s ON s.group_handle = g.index_group_handle WHERE d.database_id = DB_ID()` });
      for (const m of r.rows.filter((m) => Number(m.uses) >= 50 && Number(m.impact) >= 50)) {
        const table = m.schema_name && m.schema_name !== "dbo" ? `${m.schema_name}.${m.tbl}` : String(m.tbl);
        if (ignored(table)) continue;
        problems++;
        const cols = [m.eq, m.ineq].filter(Boolean).join(", ");
        finding(x, { severity: "medium", category: "performance", target: table, key: `missing:${table}:${cols}`, readiness: ["indexes"],
          title: `SQL Server suggests an index on ${table} (${cols})`,
          detail: `Queries used it ${Number(m.uses).toLocaleString("en")} times and SQL Server estimates it would cut their cost by ${Math.round(Number(m.impact))}%.`,
          remediation: `CREATE INDEX ON ${table} (${cols}); check it against the existing indexes first.` });
      }
    } catch { /* needs VIEW SERVER STATE */ }
  }
  // Indexes another one already covers
  {
    const byTable = new Map<string, DbIndex[]>();
    for (const i of schema.indexes) byTable.set(i.table, [...(byTable.get(i.table) ?? []), i]);
    for (const [table, list] of byTable) {
      if (ignored(table)) continue;
      for (const a of list) {
        if (a.unique || a.primary || a.partial || a.expression || !a.columns.length) continue;
        const cover = list.find((b) => b !== a && !b.partial && !b.expression && b.columns.length >= a.columns.length && leadsWith(b, a.columns)
          && (b.columns.length > a.columns.length || b.name < a.name || b.unique));
        if (!cover) continue;
        problems++;
        finding(x, { severity: "low", category: "performance", target: `${table} index ${a.name}`, key: `redundant:${table}:${a.name}`, readiness: ["indexes"],
          title: `${table}: index ${a.name} repeats ${cover.name}`,
          detail: `${a.name} (${a.columns.join(", ")}) is the start of ${cover.name} (${cover.columns.join(", ")}), which already serves the same lookups. Every insert and update maintains both.`,
          remediation: `Drop ${a.name} after checking that nothing names it in a query hint.` });
      }
    }
  }
  // Indexes never used in a week or more of statistics (PostgreSQL)
  if (type === "postgres") {
    try {
      const age = await one(conn, `SELECT EXTRACT(EPOCH FROM (now() - COALESCE(stats_reset, pg_postmaster_start_time()))) / 86400 AS days FROM pg_stat_database WHERE datname = current_database()`);
      if (Number(age?.days ?? 0) >= 7) {
        const r = await conn.run({ sql: `SELECT s.schemaname AS schema_name, s.relname AS tbl, s.indexrelname AS name, s.idx_scan AS scans FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
          WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary` });
        for (const u of r.rows) {
          const table = u.schema_name && u.schema_name !== "public" ? `${u.schema_name}.${u.tbl}` : String(u.tbl);
          const size = x.table(table)?.rows ?? 0;
          if (ignored(table) || size < big) continue;
          problems++;
          finding(x, { severity: "low", category: "performance", target: `${table} index ${u.name}`, key: `unused:${table}:${u.name}`, readiness: ["indexes"],
            title: `${table}: index ${u.name} was never used`,
            detail: `No query used ${u.name} in ${Math.floor(Number(age!.days))} days of statistics, while every write to ${table} (${size.toLocaleString("en")} rows) maintains it.`,
            remediation: "Check that no monthly job or replica needs it, then drop it." });
        }
      }
    } catch (e) { x.warnings.push(`index usage could not be read: ${(e as Error).message}`); }
  }
  // Tables without a primary key
  if (type !== "mongodb") for (const t of schema.tables) {
    const key = tableKey(type, t);
    if (ignored(key) || schema.indexes.some((i) => i.table === key && i.primary)) continue;
    problems++;
    finding(x, { severity: "medium", target: key, key: `nopk:${key}`, readiness: ["indexes"],
      title: `${key} has no primary key`,
      detail: "Rows can't be told apart: an ORM's update or delete of one row can hit several, replication and change data capture need a key, and lookups of a single row scan the table.",
      remediation: `Add one: ALTER TABLE ${key} ADD PRIMARY KEY (id) (an identity column if there is none).` });
  }
  x.cases.push({ name: `indexes: ${schema.tables.length} table(s), ${schema.indexes.length} index(es), ${plural(problems, "problem")}`, status: problems ? "failed" : "passed", tags: ["readiness:indexes"] });
}

// ---------- the plugin ----------

export const dbSchemaPlugin: QaPlugin = {
  name: "db-schema",
  layer: "static",
  description: "Indexes, unique rules and foreign keys read from the database's catalog, with the duplicates and orphans already in the data (read only; PostgreSQL, MySQL/MariaDB, SQL Server, Oracle, SQLite, MongoDB)",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = dbSchemaSchema.parse(ctx.config.pluginSettings?.["db-schema"] ?? {});
    const target = dbTarget(ctx, s.database);
    if (!isTarget(target)) throw new SkipError(target.reason);
    const conn = await openDb(target.spec, ctx.config.target.timeoutMs);
    try {
      const schema = await readSchema(conn);
      if (!schema.tables.length) throw new SkipError(`The database (${target.source}) has no tables yet${schema.warnings.length ? `: ${schema.warnings[0]}` : ""}`);
      const byKey = new Map(schema.tables.map((t) => [tableKey(schema.type, t), t]));
      const x: Ctx = { conn, schema, s, findings: [], cases: [], warnings: [...schema.warnings], rows: new Map(), table: (k) => byKey.get(k) };
      const ig = s.ignore.map((i) => i.toLowerCase());
      const ignored = (t: string, c?: string) => ig.includes(t.toLowerCase()) || ig.includes(bare(t).toLowerCase()) || (!!c && (ig.includes(`${t}.${c}`.toLowerCase()) || ig.includes(`${bare(t)}.${c}`.toLowerCase())));
      let refs: Array<{ table: string; columns: string[]; refTable: string }> = [];
      if (schema.type === "mongodb") await checkMongoReferences(x, ignored);
      else refs = await checkReferences(x, ignored);
      await checkUnique(x, ignored);
      // Declared foreign keys are indexed by InnoDB itself; references found by name are not
      if (schema.type !== "mongodb") await checkIndexes(x, schema.type === "mysql" ? refs.filter((r) => !schema.foreignKeys.some((f) => f.table === r.table && f.columns[0] === r.columns[0])) : refs, ignored);
      for (const w of x.warnings.slice(0, 8)) ctx.log.warn(`db-schema: ${w}`);
      return { findings: x.findings, cases: x.cases, stats: { tables: schema.tables.length, indexes: schema.indexes.length, "foreign keys": schema.foreignKeys.length, "CHECK rules": schema.checks.length } };
    } finally { await conn.close(); }
  },
};
