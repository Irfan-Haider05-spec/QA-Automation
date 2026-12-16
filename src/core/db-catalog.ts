/**
 * The structure of a database, read the same way for every engine VeriQ supports: tables (with
 * the engine's row estimate), columns, indexes, foreign keys and CHECK rules. MongoDB has no
 * declared schema: its "columns" are the fields of a sample of documents (with their BSON type),
 * its indexes come from listIndexes and its rules from the collection validator.
 *
 * Everything is read through the read-only connection of db.ts (SELECT only, in a read-only
 * transaction), so a catalog read can't change anything. Names keep the case the database stores
 * them in; compare them in lower case.
 *
 * Also the server's cumulative counters (statements run, connections opened), which query-load
 * compares before and after a burst of API requests.
 */
import type { DbConn, DbType } from "./db.js";

export interface DbTable { name: string; schema?: string; rows: number | null; engine?: string }
export interface DbColumn { table: string; name: string; type: string; nullable: boolean }
export interface DbIndex { table: string; name: string; columns: string[]; unique: boolean; primary: boolean; partial: boolean; expression: string | null }
export interface DbForeignKey { table: string; name: string; columns: string[]; refTable: string; refColumns: string[]; trusted: boolean }
export interface DbCheck { table: string; name: string; expression: string }
export interface DbSchema {
  type: DbType;
  tables: DbTable[];
  columns: DbColumn[];
  indexes: DbIndex[];
  foreignKeys: DbForeignKey[];
  checks: DbCheck[];
  /** Parts that could not be read (permissions, an older server) */
  warnings: string[];
}

const DEFAULT_SCHEMA: Partial<Record<DbType, string>> = { postgres: "public", sqlserver: "dbo" };
/** The name a table is shown and looked up by: schema.table, or just table in the default schema */
const qualified = (type: DbType, schema: unknown, name: unknown) => (schema && schema !== DEFAULT_SCHEMA[type] ? `${schema}.${name}` : String(name));
const list = (v: unknown) => (v == null || v === "" ? [] : Array.isArray(v) ? v.map(String) : String(v).split(","));
const bool = (v: unknown) => v === true || v === 1 || v === "1" || v === "t" || v === "true" || v === "YES";
const num = (v: unknown) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** An identifier quoted for this engine */
export function quoteIdent(type: DbType, name: string): string {
  if (type === "mysql") return "`" + name.replace(/`/g, "``") + "`";
  return `"${name.replace(/"/g, '""')}"`;
}
/** A table reference: schema-qualified when the catalog gave a schema */
export function tableRef(type: DbType, t: DbTable): string {
  return t.schema && t.schema !== DEFAULT_SCHEMA[type] ? `${quoteIdent(type, t.schema)}.${quoteIdent(type, t.name)}` : quoteIdent(type, t.name);
}
export const tableKey = (type: DbType, t: DbTable) => qualified(type, t.schema, t.name);

/** SELECT <select> FROM <from> [WHERE <where>] limited to n rows, in this engine's syntax */
export function limitedSelect(type: DbType, select: string, from: string, where: string | null, n: number): string {
  const w = where ? ` WHERE ${where}` : "";
  const k = Math.max(1, Math.floor(n));
  if (type === "sqlserver") return `SELECT TOP (${k}) ${select} FROM ${from}${w}`;
  if (type === "oracle") return `SELECT ${select} FROM ${from}${w} FETCH FIRST ${k} ROWS ONLY`;
  return `SELECT ${select} FROM ${from}${w} LIMIT ${k}`;
}

/** Rows in a table, counting at most `cap` (so a huge table costs a bounded scan) */
export function cappedCountSql(type: DbType, from: string, where: string | null, cap: number): string {
  return `SELECT COUNT(*) AS n FROM (${limitedSelect(type, "1 AS one", from, where, cap)}) ${type === "oracle" ? "" : "AS "}veriq_c`;
}

type Q = Record<DbType, string | undefined>;
const SQL: Record<"tables" | "columns" | "indexes" | "fks" | "checks", Partial<Q>> = {
  tables: {
    postgres: `SELECT n.nspname AS schema_name, c.relname AS name, c.reltuples::bigint AS row_est FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`,
    mysql: `SELECT TABLE_NAME AS name, TABLE_ROWS AS row_est, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`,
    sqlserver: `SELECT s.name AS schema_name, t.name AS name, (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS row_est
      FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id WHERE t.is_ms_shipped = 0`,
    oracle: `SELECT table_name AS name, num_rows AS row_est FROM user_tables WHERE dropped = 'NO' AND nested = 'NO' AND secondary = 'N'`,
    sqlite: `SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'`,
  },
  columns: {
    postgres: `SELECT table_schema AS schema_name, table_name AS tbl, column_name AS name, CASE WHEN data_type = 'USER-DEFINED' THEN udt_name ELSE data_type END AS type,
      is_nullable AS nullable FROM information_schema.columns
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg\\_%'`,
    mysql: `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, DATA_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()`,
    sqlserver: `SELECT s.name AS schema_name, t.name AS tbl, c.name AS name, ty.name AS type, c.is_nullable AS nullable FROM sys.columns c JOIN sys.tables t ON t.object_id = c.object_id
      JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.types ty ON ty.user_type_id = c.user_type_id WHERE t.is_ms_shipped = 0`,
    oracle: `SELECT table_name AS tbl, column_name AS name, data_type AS type, CASE nullable WHEN 'Y' THEN 1 ELSE 0 END AS nullable FROM user_tab_columns`,
    sqlite: `SELECT m.name AS tbl, p.name AS name, p.type AS type, CASE WHEN p."notnull" = 0 AND p.pk = 0 THEN 1 ELSE 0 END AS nullable, p.pk AS pk
      FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND substr(m.name, 1, 7) <> 'sqlite_'`,
  },
  indexes: {
    postgres: `SELECT n.nspname AS schema_name, t.relname AS tbl, i.relname AS name, x.indisunique AS uniq, x.indisprimary AS pk, x.indpred IS NOT NULL AS partial,
      x.indexprs IS NOT NULL AS has_expr, pg_get_indexdef(x.indexrelid) AS def,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum WHERE k.ord <= x.indnkeyatts) AS cols
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'`,
    mysql: `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, MIN(NON_UNIQUE) = 0 AS uniq, INDEX_NAME = 'PRIMARY' AS pk, SUM(COLUMN_NAME IS NULL) > 0 AS has_expr,
      GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() GROUP BY TABLE_NAME, INDEX_NAME`,
    sqlserver: `SELECT s.name AS schema_name, t.name AS tbl, i.name AS name, i.is_unique AS uniq, i.is_primary_key AS pk, i.has_filter AS partial,
      STRING_AGG(c.name, ',') WITHIN GROUP (ORDER BY ic.key_ordinal) AS cols FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
      JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE t.is_ms_shipped = 0 AND i.type > 0
      GROUP BY s.name, t.name, i.name, i.is_unique, i.is_primary_key, i.has_filter`,
    oracle: `SELECT i.table_name AS tbl, i.index_name AS name, CASE i.uniqueness WHEN 'UNIQUE' THEN 1 ELSE 0 END AS uniq,
      CASE WHEN MAX(c.constraint_type) = 'P' THEN 1 ELSE 0 END AS pk, CASE WHEN i.index_type LIKE 'FUNCTION%' THEN 1 ELSE 0 END AS has_expr,
      LISTAGG(ic.column_name, ',') WITHIN GROUP (ORDER BY ic.column_position) AS cols FROM user_indexes i JOIN user_ind_columns ic ON ic.index_name = i.index_name
      LEFT JOIN user_constraints c ON c.index_name = i.index_name AND c.constraint_type = 'P' GROUP BY i.table_name, i.index_name, i.uniqueness, i.index_type`,
    sqlite: `SELECT m.name AS tbl, il.name AS name, il."unique" AS uniq, il.origin = 'pk' AS pk, il.partial AS partial,
      (SELECT group_concat(COALESCE(ii.name, '(expression)'), ',') FROM pragma_index_info(il.name) ii) AS cols
      FROM sqlite_master m JOIN pragma_index_list(m.name) il WHERE m.type = 'table' AND substr(m.name, 1, 7) <> 'sqlite_'`,
  },
  fks: {
    postgres: `SELECT n.nspname AS schema_name, t.relname AS tbl, c.conname AS name, rn.nspname AS ref_schema, r.relname AS ref_tbl, c.convalidated AS trusted,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS cols,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS ref_cols
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_class r ON r.oid = c.confrelid
      JOIN pg_namespace rn ON rn.oid = r.relnamespace WHERE c.contype = 'f' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
    mysql: `SELECT TABLE_NAME AS tbl, CONSTRAINT_NAME AS name, REFERENCED_TABLE_NAME AS ref_tbl, 1 AS trusted,
      GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ',') AS cols, GROUP_CONCAT(REFERENCED_COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ',') AS ref_cols
      FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL GROUP BY TABLE_NAME, CONSTRAINT_NAME, REFERENCED_TABLE_NAME`,
    sqlserver: `SELECT s.name AS schema_name, t.name AS tbl, fk.name AS name, rs.name AS ref_schema, rt.name AS ref_tbl,
      CASE WHEN fk.is_not_trusted = 1 OR fk.is_disabled = 1 THEN 0 ELSE 1 END AS trusted,
      STRING_AGG(pc.name, ',') WITHIN GROUP (ORDER BY fkc.constraint_column_id) AS cols, STRING_AGG(rc.name, ',') WITHIN GROUP (ORDER BY fkc.constraint_column_id) AS ref_cols
      FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id JOIN sys.tables t ON t.object_id = fk.parent_object_id
      JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.tables rt ON rt.object_id = fk.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
      JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
      JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      GROUP BY s.name, t.name, fk.name, rs.name, rt.name, fk.is_not_trusted, fk.is_disabled`,
    oracle: `SELECT c.table_name AS tbl, c.constraint_name AS name, r.table_name AS ref_tbl, CASE WHEN c.status = 'ENABLED' AND c.validated = 'VALIDATED' THEN 1 ELSE 0 END AS trusted,
      (SELECT LISTAGG(cc.column_name, ',') WITHIN GROUP (ORDER BY cc.position) FROM user_cons_columns cc WHERE cc.constraint_name = c.constraint_name) AS cols,
      (SELECT LISTAGG(rc.column_name, ',') WITHIN GROUP (ORDER BY rc.position) FROM user_cons_columns rc WHERE rc.constraint_name = c.r_constraint_name) AS ref_cols
      FROM user_constraints c JOIN user_constraints r ON r.constraint_name = c.r_constraint_name WHERE c.constraint_type = 'R'`,
    sqlite: `SELECT m.name AS tbl, f.id AS name, f."table" AS ref_tbl, 1 AS trusted, group_concat(f."from", ',') AS cols, group_concat(COALESCE(f."to", ''), ',') AS ref_cols
      FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table' GROUP BY m.name, f.id, f."table"`,
  },
  checks: {
    postgres: `SELECT n.nspname AS schema_name, t.relname AS tbl, c.conname AS name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace WHERE c.contype = 'c' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
    // MariaDB names the table in CHECK_CONSTRAINTS; MySQL 8 only through TABLE_CONSTRAINTS (tried second)
    mysql: `SELECT TABLE_NAME AS tbl, CONSTRAINT_NAME AS name, CHECK_CLAUSE AS def FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()`,
    sqlserver: `SELECT s.name AS schema_name, t.name AS tbl, cc.name AS name, cc.definition AS def FROM sys.check_constraints cc JOIN sys.tables t ON t.object_id = cc.parent_object_id
      JOIN sys.schemas s ON s.schema_id = t.schema_id`,
    oracle: `SELECT table_name AS tbl, constraint_name AS name, search_condition_vc AS def FROM user_constraints WHERE constraint_type = 'C' AND search_condition_vc NOT LIKE '% IS NOT NULL'`,
    sqlite: `SELECT name AS tbl, sql AS def FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'`,
  },
};
const MYSQL8_CHECKS = `SELECT t.TABLE_NAME AS tbl, c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS def FROM information_schema.TABLE_CONSTRAINTS t
  JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
  WHERE t.TABLE_SCHEMA = DATABASE() AND t.CONSTRAINT_TYPE = 'CHECK'`;

/** CHECK (...) clauses of a SQLite CREATE TABLE, with balanced parentheses */
export function sqliteChecks(createSql: string): string[] {
  const out: string[] = [];
  const re = /\bcheck\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(createSql))) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < createSql.length && depth; i++) depth += createSql[i] === "(" ? 1 : createSql[i] === ")" ? -1 : 0;
    out.push(createSql.slice(m.index + m[0].length, i - 1).trim());
  }
  return out;
}

async function rows(conn: DbConn, sql: string | undefined, what: string, warnings: string[]): Promise<Record<string, unknown>[]> {
  if (!sql) return [];
  try {
    const r = await conn.run({ sql });
    if (r.truncated) warnings.push(`Only the first ${r.count} ${what} were read`);
    return r.rows;
  } catch (e) { warnings.push(`${what} could not be read: ${(e as Error).message}`); return []; }
}

export async function readSchema(conn: DbConn, opts: { maxCollections?: number; sampleSize?: number } = {}): Promise<DbSchema> {
  if (conn.type === "mongodb") return readMongoSchema(conn, opts);
  const type = conn.type, warnings: string[] = [];
  const s: DbSchema = { type, tables: [], columns: [], indexes: [], foreignKeys: [], checks: [], warnings };
  s.tables = (await rows(conn, SQL.tables[type], "tables", warnings)).map((r) => ({ name: String(r.name), ...(r.schema_name ? { schema: String(r.schema_name) } : {}),
    rows: num(r.row_est) !== null && num(r.row_est)! >= 0 ? num(r.row_est) : null, ...(r.engine ? { engine: String(r.engine) } : {}) }));
  const columnRows = await rows(conn, SQL.columns[type], "columns", warnings);
  s.columns = columnRows.map((r) => ({ table: qualified(type, r.schema_name, r.tbl), name: String(r.name), type: String(r.type ?? "").toLowerCase(), nullable: bool(r.nullable) }));
  s.indexes = (await rows(conn, SQL.indexes[type], "indexes", warnings)).map((r) => {
    const cols = list(r.cols);
    const def = r.def ? String(r.def) : null;
    return { table: qualified(type, r.schema_name, r.tbl), name: String(r.name), columns: cols.filter((c) => c !== "(expression)"), unique: bool(r.uniq), primary: bool(r.pk),
      partial: bool(r.partial), expression: bool(r.has_expr) || cols.includes("(expression)") ? (def ?? "(expression)") : null };
  });
  if (type === "sqlite") {
    // An INTEGER PRIMARY KEY is the rowid, not an index: add it so lookups by it count as indexed
    const pks = new Map<string, Array<[number, string]>>();
    for (const r of columnRows) if (Number(r.pk) > 0) pks.set(String(r.tbl), [...(pks.get(String(r.tbl)) ?? []), [Number(r.pk), String(r.name)]]);
    for (const [table, cols] of pks) if (!s.indexes.some((i) => i.table === table && i.primary))
      s.indexes.push({ table, name: `${table} primary key`, columns: cols.sort((a, b) => a[0] - b[0]).map((c) => c[1]), unique: true, primary: true, partial: false, expression: null });
  }
  s.foreignKeys = (await rows(conn, SQL.fks[type], "foreign keys", warnings)).map((r) => ({ table: qualified(type, r.schema_name, r.tbl), name: String(r.name), columns: list(r.cols),
    refTable: qualified(type, r.ref_schema ?? r.schema_name, r.ref_tbl), refColumns: list(r.ref_cols).filter(Boolean), trusted: bool(r.trusted) }));
  if (type === "sqlite") {
    for (const fk of s.foreignKeys) if (!fk.refColumns.length) fk.refColumns = s.indexes.find((i) => i.table === fk.refTable && i.primary)?.columns ?? ["rowid"];
    for (const r of await rows(conn, SQL.checks.sqlite, "CHECK rules", warnings))
      sqliteChecks(String(r.def ?? "")).forEach((expression, i) => s.checks.push({ table: String(r.tbl), name: `check ${i + 1}`, expression }));
  } else {
    let checkRows = await rows(conn, SQL.checks[type], "CHECK rules", type === "mysql" ? [] : warnings);
    if (type === "mysql" && !checkRows.length) checkRows = await rows(conn, MYSQL8_CHECKS, "CHECK rules", []);
    s.checks = checkRows.map((r) => ({ table: qualified(type, r.schema_name, r.tbl), name: String(r.name), expression: String(r.def ?? "") }));
  }
  // Views and materialized views have columns (and some indexes) but are not tables
  const known = new Set(s.tables.map((t) => tableKey(type, t)));
  s.columns = s.columns.filter((c) => known.has(c.table));
  s.indexes = s.indexes.filter((i) => known.has(i.table));
  s.foreignKeys = s.foreignKeys.filter((f) => known.has(f.table));
  s.checks = s.checks.filter((c) => known.has(c.table));
  return s;
}

/** BSON type names as $type gives them */
async function readMongoSchema(conn: DbConn, opts: { maxCollections?: number; sampleSize?: number }): Promise<DbSchema> {
  const warnings: string[] = [];
  const s: DbSchema = { type: "mongodb", tables: [], columns: [], indexes: [], foreignKeys: [], checks: [], warnings };
  if (!conn.command) throw new Error("This MongoDB connection can't run commands");
  const listed = await conn.command({ listCollections: 1, filter: { type: "collection" }, cursor: { batchSize: 1000 } });
  const colls = (((listed.cursor as { firstBatch?: unknown[] })?.firstBatch ?? []) as Array<{ name: string; options?: { validator?: unknown } }>)
    .filter((c) => !c.name.startsWith("system.")).sort((a, b) => a.name.localeCompare(b.name));
  const max = opts.maxCollections ?? 200;
  if (colls.length > max) warnings.push(`Only the first ${max} of ${colls.length} collections were read`);
  for (const c of colls.slice(0, max)) {
    let count: number | null = null;
    try { count = num((await conn.run({ collection: c.name, pipeline: [{ $collStats: { count: {} } }] })).rows[0]?.count); }
    catch (e) { warnings.push(`${c.name}: count could not be read: ${(e as Error).message}`); }
    s.tables.push({ name: c.name, rows: count });
    try {
      const ix = await conn.command({ listIndexes: c.name, cursor: { batchSize: 1000 } });
      for (const i of ((ix.cursor as { firstBatch?: unknown[] })?.firstBatch ?? []) as Array<{ name: string; key: Record<string, unknown>; unique?: boolean; partialFilterExpression?: unknown; sparse?: boolean }>) {
        const keys = Object.keys(i.key ?? {});
        const special = Object.values(i.key ?? {}).find((v) => typeof v === "string");
        s.indexes.push({ table: c.name, name: i.name, columns: keys, unique: i.name === "_id_" || !!i.unique, primary: i.name === "_id_",
          partial: !!i.partialFilterExpression || !!i.sparse, expression: special ? `${special} index` : null });
      }
    } catch (e) { warnings.push(`${c.name}: indexes could not be read: ${(e as Error).message}`); }
    try {
      const fields = await conn.run({ collection: c.name, pipeline: [{ $sample: { size: opts.sampleSize ?? 200 } }, { $project: { f: { $objectToArray: "$$ROOT" } } }, { $unwind: "$f" },
        { $group: { _id: { k: "$f.k", t: { $type: "$f.v" } }, n: { $sum: 1 } } }] });
      const byField = new Map<string, Array<[string, number]>>();
      for (const r of fields.rows) {
        const id = r._id as { k: string; t: string };
        byField.set(id.k, [...(byField.get(id.k) ?? []), [id.t, Number(r.n)]]);
      }
      for (const [name, types] of byField) {
        const main = types.filter(([t]) => t !== "null" && t !== "missing").sort((a, b) => b[1] - a[1])[0]?.[0] ?? "null";
        s.columns.push({ table: c.name, name, type: main.toLowerCase(), nullable: true });
      }
    } catch (e) { warnings.push(`${c.name}: fields could not be sampled: ${(e as Error).message}`); }
    for (const expression of mongoValidatorRules(c.options?.validator)) s.checks.push({ table: c.name, name: "validator", expression });
  }
  return s;
}

/** Lower bounds a collection validator enforces, as "field >= n" ($jsonSchema minimum, or a $gte/$gt query) */
export function mongoValidatorRules(validator: unknown): string[] {
  const out: string[] = [];
  if (!validator || typeof validator !== "object") return out;
  const v = validator as Record<string, unknown>;
  const walkSchema = (schema: unknown, prefix: string) => {
    const props = (schema as { properties?: Record<string, Record<string, unknown>> })?.properties;
    if (!props) return;
    for (const [k, p] of Object.entries(props)) {
      if (typeof p.minimum === "number") out.push(`${prefix}${k} ${p.exclusiveMinimum === true ? ">" : ">="} ${p.minimum}`);
      walkSchema(p, `${prefix}${k}.`);
    }
  };
  walkSchema(v.$jsonSchema, "");
  const walkQuery = (q: unknown) => {
    if (!q || typeof q !== "object") return;
    for (const [k, x] of Object.entries(q as Record<string, unknown>)) {
      if (k === "$and" && Array.isArray(x)) x.forEach(walkQuery);
      else if (!k.startsWith("$") && x && typeof x === "object") {
        const o = x as Record<string, unknown>;
        if (typeof o.$gte === "number") out.push(`${k} >= ${o.$gte}`);
        if (typeof o.$gt === "number") out.push(`${k} > ${o.$gt}`);
      }
    }
  };
  walkQuery(v);
  return out;
}

/** The structure as sorted lines (no row counts or generated names), to compare two reads of one database */
export function schemaLines(s: DbSchema): string[] {
  const lines = [
    ...s.tables.map((t) => `table ${tableKey(s.type, t)}`),
    ...s.columns.map((c) => `column ${c.table}.${c.name} ${c.type}${c.nullable ? "" : " not null"}`),
    ...s.indexes.map((i) => `index ${i.table} (${i.columns.join(", ")}${i.expression ? ` ${i.expression.replace(/^.*?\bON\b/i, "ON")}` : ""})${i.unique ? " unique" : ""}${i.partial ? " partial" : ""}`),
    ...s.foreignKeys.map((f) => `foreign key ${f.table} (${f.columns.join(", ")}) → ${f.refTable} (${f.refColumns.join(", ")})`),
    ...s.checks.map((c) => `check ${c.table} ${c.expression}`),
  ];
  return [...new Set(lines)].sort();
}

// ---------- counters ----------

export interface DbCounters {
  /** Statements (or, without per-statement counts, transactions) the server has run */
  statements: number | null;
  /** What statements counts, for messages */
  statementsKind: string;
  /** Connections ever opened */
  connections: number | null;
  /** Connections open now, and the server's limit */
  current: number | null;
  max: number | null;
}

const COUNTERS: Partial<Record<DbType, string[]>> = {
  postgres: [
    // pg_stat_statements counts statements; without it, committed transactions (VeriQ's own reads roll back, so they are not counted)
    `SELECT sum(s.calls) AS statements FROM pg_stat_statements s WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    `SELECT d.xact_commit AS xacts, d.sessions AS sessions, (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS cur,
      current_setting('max_connections')::int AS max_conn FROM pg_stat_database d WHERE d.datname = current_database()`,
    `SELECT d.xact_commit AS xacts, (SELECT count(*) FROM pg_stat_activity) AS cur, current_setting('max_connections')::int AS max_conn
      FROM pg_stat_database d WHERE d.datname = current_database()`,
  ],
  mysql: [
    `SELECT VARIABLE_NAME AS name, VARIABLE_VALUE AS value FROM performance_schema.global_status
      WHERE VARIABLE_NAME IN ('Connections', 'Threads_connected', 'Questions', 'Com_select', 'Com_insert', 'Com_update', 'Com_delete', 'Com_replace')`,
    `SELECT VARIABLE_NAME AS name, VARIABLE_VALUE AS value FROM information_schema.GLOBAL_STATUS
      WHERE VARIABLE_NAME IN ('CONNECTIONS', 'THREADS_CONNECTED', 'QUESTIONS', 'COM_SELECT', 'COM_INSERT', 'COM_UPDATE', 'COM_DELETE', 'COM_REPLACE')`,
  ],
  sqlserver: [`SELECT RTRIM(counter_name) AS name, cntr_value AS value FROM sys.dm_os_performance_counters
    WHERE RTRIM(counter_name) IN ('Batch Requests/sec', 'Logins/sec', 'User Connections')`],
  oracle: [`SELECT name, value FROM v$sysstat WHERE name IN ('logons cumulative', 'logons current', 'execute count')`],
};

async function first(conn: DbConn, sql: string) { try { return (await conn.run({ sql })).rows; } catch { return null; } }

/** The server's cumulative counters now; null fields could not be read (permissions, or an embedded database) */
export async function readCounters(conn: DbConn): Promise<DbCounters> {
  const out: DbCounters = { statements: null, statementsKind: "statements", connections: null, current: null, max: null };
  if (conn.type === "mongodb") {
    if (!conn.command) return out;
    try {
      const s = await conn.command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0, wiredTiger: 0 }, true);
      const op = s.opcounters as Record<string, number>, c = s.connections as Record<string, number>;
      out.statements = ["query", "insert", "update", "delete", "getmore", "command"].reduce((n, k) => n + Number(op?.[k] ?? 0), 0);
      out.statementsKind = "operations";
      out.connections = c?.totalCreated ?? null;
      out.current = c?.current ?? null;
      out.max = c ? Number(c.current) + Number(c.available) : null;
    } catch { /* no serverStatus privilege */ }
    return out;
  }
  const queries = COUNTERS[conn.type];
  if (!queries) return out;
  if (conn.type === "postgres") {
    const calls = await first(conn, queries[0]);
    if (calls?.[0]?.statements != null) out.statements = Number(calls[0].statements);
    const d = (await first(conn, queries[1])) ?? (await first(conn, queries[2]));
    if (d?.[0]) {
      if (out.statements == null) { out.statements = num(d[0].xacts); out.statementsKind = "committed transactions"; }
      out.connections = num(d[0].sessions);
      out.current = num(d[0].cur);
      out.max = num(d[0].max_conn);
    }
    return out;
  }
  let r: Record<string, unknown>[] | null = null;
  for (const q of queries) if ((r = await first(conn, q))?.length) break;
  if (!r?.length) return out;
  const v = Object.fromEntries(r.map((x) => [String(x.name).toLowerCase(), Number(x.value)]));
  if (conn.type === "mysql") {
    // MySQL 8 leaves the Com_* counters out of performance_schema (MariaDB lists them): then Questions,
    // every statement clients sent (transaction and SET statements included)
    const com = ["com_select", "com_insert", "com_update", "com_delete", "com_replace"].filter((k) => k in v);
    out.statements = com.length ? com.reduce((n, k) => n + v[k], 0) : v.questions ?? null;
    if (!com.length) out.statementsKind = "statements (Questions)";
    out.connections = v.connections ?? null;
    out.current = v.threads_connected ?? null;
    out.max = num((await first(conn, "SELECT @@max_connections AS m"))?.[0]?.m);
  } else if (conn.type === "sqlserver") {
    out.statements = v["batch requests/sec"] ?? null; out.statementsKind = "batches";
    out.connections = v["logins/sec"] ?? null;
    out.current = v["user connections"] ?? null;
    out.max = num((await first(conn, "SELECT @@MAX_CONNECTIONS AS m"))?.[0]?.m);
  } else if (conn.type === "oracle") {
    out.statements = v["execute count"] ?? null; out.statementsKind = "executions";
    out.connections = v["logons cumulative"] ?? null;
    out.current = v["logons current"] ?? null;
    out.max = num((await first(conn, "SELECT value AS m FROM v$parameter WHERE name = 'sessions'"))?.[0]?.m);
  }
  return out;
}
