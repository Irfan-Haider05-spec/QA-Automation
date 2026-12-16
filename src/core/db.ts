/**
 * Read-only database access for data checks and scenario database steps.
 *
 * Supported: MongoDB (the engine's own driver), PostgreSQL and its family (`pg`, or
 * `pglite://` for an embedded local database), MySQL/MariaDB (`mysql2`), SQL Server (`mssql`),
 * Oracle (`oracledb`, thin mode: no Oracle client needed) and SQLite (Node's own `node:sqlite`).
 * The other drivers are optional: when one is not installed the check errors and says what to
 * install.
 *
 * Safety, in layers:
 *  - SQL: exactly one SELECT/WITH statement without comments; data-changing keywords are
 *    refused; it runs inside a READ ONLY transaction that is always rolled back (the
 *    database itself refuses writes, including writes hidden in functions), with a
 *    server-side statement timeout where the server supports one, and at most 10 000 rows.
 *  - SQL Server has no read-only transaction: the statement check above and a transaction that
 *    is always rolled back apply; use a login with only db_datareader (and VIEW SERVER STATE
 *    for the performance views). Oracle runs SET TRANSACTION READ ONLY. SQLite opens the file
 *    read-only.
 *  - MongoDB: count, find or aggregate only; `$out`, `$merge` and server-side JavaScript
 *    (`$where`, `$function`, `$accumulator`) are refused; `maxTimeMS` limits time.
 * Connection strings come from an environment variable and never appear in messages.
 */
import { MongoClient, BSON } from "mongodb";

export const DB_TYPES = ["mongodb", "postgres", "mysql", "sqlserver", "oracle", "sqlite"] as const;
export type DbType = (typeof DB_TYPES)[number];
export const DB_LABEL: Record<DbType, string> = { mongodb: "MongoDB", postgres: "PostgreSQL", mysql: "MySQL", sqlserver: "SQL Server", oracle: "Oracle", sqlite: "SQLite" };
export interface DbSpec { type: DbType; urlEnv: string; database?: string }
export type DbQuery =
  | { collection: string; filter?: Record<string, unknown>; pipeline?: Record<string, unknown>[] }
  | { sql: string; params?: unknown[] };
export interface DbResult { rows: Record<string, unknown>[]; count: number; truncated: boolean }
export interface DbConn {
  type: DbType;
  run(q: DbQuery): Promise<DbResult>;
  /** MongoDB only: read-only server commands (serverStatus, listCollections, listIndexes, top, collStats, dbStats) */
  command?(cmd: Record<string, unknown>, admin?: boolean): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}
const MONGO_COMMANDS = new Set(["serverStatus", "listCollections", "listIndexes", "top", "collStats", "dbStats", "buildInfo", "ping", "connectionStatus"]);

export const MAX_ROWS = 10_000;

/** Never let a connection string or its password reach a report. */
export const scrubDbError = (msg: string) =>
  msg.replace(/\b(mongodb(\+srv)?|postgres(ql)?|mysql|mariadb|pglite|sqlserver|mssql|oracle|sqlite):\/\/[^\s'"]+/gi, "$1://[redacted]").replace(/password=[^;\s]+/gi, "password=[redacted]").replace(/\/\/[^/\s:@]+:[^@\s]+@/g, "//[redacted]@").slice(0, 400);

// ---------- SQL ----------

// The statement must start with SELECT or WITH, so writes can only hide in a data-changing
// CTE or SELECT … INTO; functions with side effects are stopped by the READ ONLY transaction.
const WRITE_WORDS = /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|into|execute|prepare)\b/i;

/** Text with string literals, quoted identifiers and dollar-quoted bodies blanked out. */
function stripLiterals(sql: string): string {
  return sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, " '' ")
    .replace(/'(?:[^']|'')*'/g, " '' ")
    .replace(/"(?:[^"]|"")*"/g, " x ")
    .replace(/`(?:[^`]|``)*`/g, " x ");
}

/** One read-only statement, returned without a trailing semicolon. */
export function validateSql(sql: string): string {
  const text = sql.trim().replace(/;\s*$/, "");
  if (!text) throw new Error("The SQL query is empty");
  if (text.length > 20_000) throw new Error("The SQL query is longer than 20 000 characters");
  if (/\{\{/.test(text)) throw new Error("Put values in params ($1 / ?), not {{templates}} inside SQL");
  const bare = stripLiterals(text);
  if (/--|\/\*|#/.test(bare)) throw new Error("Remove comments from the SQL query");
  if (bare.includes(";")) throw new Error("Use exactly one SQL statement");
  if (!/^\s*(select|with)\b/i.test(bare)) throw new Error("Only SELECT (or WITH … SELECT) queries are allowed");
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(bare)) throw new Error("Row locks (FOR UPDATE/SHARE) are not allowed");
  const word = WRITE_WORDS.exec(bare);
  if (word) throw new Error(`SQL keyword "${word[1].toUpperCase()}" is not allowed in a read-only check`);
  return text;
}

// ---------- MongoDB ----------

const MONGO_FORBIDDEN = new Set(["$out", "$merge", "$where", "$function", "$accumulator"]);

export function validateMongoQuery(q: { collection: string; filter?: unknown; pipeline?: unknown[] }) {
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(q.collection) || q.collection.startsWith("system.")) throw new Error(`Collection name ${JSON.stringify(q.collection)} is not allowed`);
  if (q.filter !== undefined && q.pipeline !== undefined) throw new Error("Use filter or pipeline, not both");
  if (q.pipeline && q.pipeline.length > 50) throw new Error("A pipeline can have at most 50 stages");
  const walk = (v: unknown, depth: number) => {
    if (depth > 40) throw new Error("The MongoDB query is nested too deeply");
    if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      if (MONGO_FORBIDDEN.has(k)) throw new Error(`${k} is not allowed in a read-only check`);
      walk(x, depth + 1);
    }
  };
  walk(q.filter, 0); walk(q.pipeline, 0);
}

/** Database values as plain JSON: ObjectId → hex, Date → ISO text, Decimal128/Long → text or number, Buffers summarised. */
export function toPlain(v: unknown, depth = 0): unknown {
  if (depth > 40) return "[too deep]";
  if (v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v ?? null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `[binary ${v.length} bytes]`;
  const bsonType = (v as { _bsontype?: string })._bsontype;
  if (bsonType === "ObjectId" || bsonType === "ObjectID") return (v as { toHexString(): string }).toHexString();
  if (bsonType === "Decimal128") return v.toString();
  if (bsonType === "Long") { const n = Number(v.toString()); return Number.isSafeInteger(n) ? n : v.toString(); }
  if (bsonType === "Binary") return `[binary ${(v as { length(): number }).length()} bytes]`;
  if (bsonType) return String(v);
  if (Array.isArray(v)) return v.map((x) => toPlain(x, depth + 1));
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, toPlain(x, depth + 1)]));
  return String(v);
}

/** Extended JSON in a filter/pipeline ({ "$oid": "…" }, { "$date": "…" }) becomes real BSON values. */
export const fromExtendedJson = <T>(v: T): T => BSON.EJSON.deserialize(JSON.parse(JSON.stringify(v ?? null)), { relaxed: true }) as T;

// ---------- connections ----------

async function optionalImport(name: string, purpose: string): Promise<any> {
  try { return await import(name); }
  catch { throw new Error(`${purpose} needs the ${name} package; install it in the project that runs VeriQ (npm install ${name})`); }
}

const wrapSql = (sql: string, limitPlaceholder: string) => `SELECT * FROM (${sql}) AS veriq_q LIMIT ${limitPlaceholder}`;

export async function openDb(spec: DbSpec, timeoutMs: number): Promise<DbConn> {
  const url = process.env[spec.urlEnv];
  if (!url) throw new Error(`Set ${spec.urlEnv} to a read-only connection string for the ${spec.type} database`);
  const ms = Math.max(1000, Math.floor(timeoutMs));

  if (spec.type === "mongodb") {
    if (!/^mongodb(\+srv)?:\/\//.test(url)) throw new Error(`${spec.urlEnv} is not a MongoDB connection string`);
    const client = new MongoClient(url, { appName: "veriq-qa", serverSelectionTimeoutMS: ms, connectTimeoutMS: ms, socketTimeoutMS: ms * 2, maxPoolSize: 2, retryWrites: false });
    try { await client.connect(); } catch (e) { await client.close().catch(() => undefined); throw new Error(`Cannot connect to MongoDB: ${scrubDbError((e as Error).message)}`); }
    const db = client.db(spec.database);
    return {
      type: "mongodb",
      async run(q) {
        if (!("collection" in q)) throw new Error("A MongoDB query needs a collection");
        validateMongoQuery(q);
        const coll = db.collection(q.collection);
        try {
          if (q.pipeline) {
            const rows = await coll.aggregate([...fromExtendedJson(q.pipeline), { $limit: MAX_ROWS + 1 }], { maxTimeMS: ms }).toArray();
            return { rows: rows.slice(0, MAX_ROWS).map((r) => toPlain(r) as Record<string, unknown>), count: Math.min(rows.length, MAX_ROWS), truncated: rows.length > MAX_ROWS };
          }
          const filter = fromExtendedJson(q.filter ?? {});
          const count = await coll.countDocuments(filter, { maxTimeMS: ms });
          const rows = await coll.find(filter, { limit: Math.min(count, 200), maxTimeMS: ms }).toArray();
          return { rows: rows.map((r) => toPlain(r) as Record<string, unknown>), count, truncated: false };
        } catch (e) { throw new Error(`MongoDB query on ${q.collection} failed: ${scrubDbError((e as Error).message)}`); }
      },
      async command(cmd, admin = false) {
        const name = Object.keys(cmd)[0];
        if (!MONGO_COMMANDS.has(name)) throw new Error(`MongoDB command ${name} is not allowed`);
        try { return toPlain(await (admin ? client.db("admin") : db).command({ ...cmd, maxTimeMS: ms })) as Record<string, unknown>; }
        catch (e) { throw new Error(`MongoDB ${name} failed: ${scrubDbError((e as Error).message)}`); }
      },
      close: () => client.close().catch(() => undefined),
    };
  }

  if (spec.type === "sqlserver") return openSqlServer(url, spec, ms);
  if (spec.type === "oracle") return openOracle(url, spec, ms);
  if (spec.type === "sqlite") return openSqlite(url, spec);

  if (spec.type === "postgres") {
    let exec: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
    let end: () => Promise<void>;
    let serverTimeout = true;
    if (url.startsWith("pglite://")) {
      // Embedded PostgreSQL for local use and tests; it cannot interrupt a running query, so no time limit applies.
      const { PGlite } = await optionalImport("@electric-sql/pglite", "A pglite:// database");
      const where = url.slice("pglite://".length);
      const lite = where === "memory" ? new PGlite() : new PGlite(where);
      exec = async (text, params) => ({ rows: (await lite.query(text, params ?? [])).rows });
      end = () => lite.close();
      serverTimeout = false;
    } else {
      if (!/^postgres(ql)?:\/\//.test(url)) throw new Error(`${spec.urlEnv} is not a PostgreSQL connection string`);
      const pg = (await optionalImport("pg", "A PostgreSQL check")).default;
      // COUNT(*) and other bigint results arrive as text from pg; give numbers when they fit, as MySQL and PGlite do.
      const types = { getTypeParser: (oid: number, format?: string) => (oid === 20 ? (v: string) => (Number.isSafeInteger(Number(v)) ? Number(v) : v) : pg.types.getTypeParser(oid, format)) };
      const client = new pg.Client({ connectionString: url, application_name: "veriq-qa", connectionTimeoutMillis: ms, statement_timeout: ms, query_timeout: ms + 2000, types });
      try { await client.connect(); } catch (e) { await client.end().catch(() => undefined); throw new Error(`Cannot connect to PostgreSQL: ${scrubDbError((e as Error).message)}`); }
      exec = async (text, params) => ({ rows: (await client.query(text, params ?? [])).rows });
      end = () => client.end().catch(() => undefined);
    }
    return {
      type: "postgres",
      async run(q) {
        if (!("sql" in q)) throw new Error("A PostgreSQL query needs sql");
        const sql = validateSql(q.sql);
        const params = q.params ?? [];
        await exec("BEGIN READ ONLY");
        try {
          if (serverTimeout) await exec(`SET LOCAL statement_timeout = ${ms}`);
          const r = await exec(wrapSql(sql, `$${params.length + 1}`), [...params, MAX_ROWS + 1]);
          return { rows: r.rows.slice(0, MAX_ROWS).map((x) => toPlain(x) as Record<string, unknown>), count: Math.min(r.rows.length, MAX_ROWS), truncated: r.rows.length > MAX_ROWS };
        } catch (e) { throw new Error(`PostgreSQL query failed: ${scrubDbError((e as Error).message)}`); }
        finally { await exec("ROLLBACK").catch(() => undefined); }
      },
      close: end,
    };
  }

  if (!/^(mysql|mariadb):\/\//.test(url)) throw new Error(`${spec.urlEnv} is not a MySQL connection string`);
  const mysql = await optionalImport("mysql2/promise", "A MySQL check");
  let conn: any;
  // MySQL 8's caching_sha2_password needs the server's RSA key at a user's first login without TLS. Fetching it
  // over the network could hand the password to whoever swaps the key, so only for a server on this machine;
  // a remote one needs TLS (?ssl={"rejectUnauthorized":true} in the URL)
  const loopback = /^(mysql|mariadb):\/\/(?:[^@/]*@)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(url);
  try { conn = await mysql.createConnection({ uri: url.replace(/^mariadb:/, "mysql:"), connectTimeout: ms, supportBigNumbers: true, dateStrings: false, ...(loopback ? { allowPublicKeyRetrieval: true } : {}) }); }
  catch (e) { throw new Error(`Cannot connect to MySQL: ${scrubDbError((e as Error).message)}`); }
  // MySQL limits SELECTs with max_execution_time (ms), MariaDB with max_statement_time (s); unknown variables are ignored.
  await conn.query(`SET SESSION max_execution_time = ${ms}`).catch(() => undefined);
  await conn.query(`SET SESSION max_statement_time = ${(ms / 1000).toFixed(3)}`).catch(() => undefined);
  return {
    type: "mysql",
    async run(q) {
      if (!("sql" in q)) throw new Error("A MySQL query needs sql");
      const sql = validateSql(q.sql);
      await conn.query("START TRANSACTION READ ONLY");
      try {
        const [rows] = await conn.query({ sql: wrapSql(sql, "?"), timeout: ms + 2000 }, [...(q.params ?? []), MAX_ROWS + 1]);
        const list = rows as Record<string, unknown>[];
        return { rows: list.slice(0, MAX_ROWS).map((x) => toPlain({ ...x }) as Record<string, unknown>), count: Math.min(list.length, MAX_ROWS), truncated: list.length > MAX_ROWS };
      } catch (e) { throw new Error(`MySQL query failed: ${scrubDbError((e as Error).message)}`); }
      finally { await conn.query("ROLLBACK").catch(() => undefined); }
    },
    close: () => conn.end().catch(() => undefined),
  };
}

const rowsOut = (list: Record<string, unknown>[]): DbResult => ({ rows: list.slice(0, MAX_ROWS).map((x) => toPlain({ ...x }) as Record<string, unknown>), count: Math.min(list.length, MAX_ROWS), truncated: list.length > MAX_ROWS });

/** sqlserver://host:port;database=x;user=u;password=p;trustServerCertificate=true, or mssql://u:p@host:port/db */
export function sqlServerConfig(url: string) {
  if (/^mssql:\/\//.test(url)) {
    const u = new URL(url);
    return { server: u.hostname, port: Number(u.port || 1433), database: decodeURIComponent(u.pathname.slice(1)) || undefined, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
      options: { encrypt: u.searchParams.get("encrypt") !== "false", trustServerCertificate: u.searchParams.get("trustServerCertificate") === "true" } };
  }
  const m = /^sqlserver:\/\/([^;:]+)(?::(\d+))?;?(.*)$/i.exec(url);
  if (!m) throw new Error("Not a SQL Server connection string");
  const kv = Object.fromEntries(m[3].split(";").filter(Boolean).map((p) => { const i = p.indexOf("="); return [p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim()]; }));
  return { server: m[1], port: Number(m[2] ?? 1433), database: kv.database ?? kv.initialcatalog, user: kv.user ?? kv.username ?? kv.uid, password: kv.password ?? kv.pwd,
    options: { encrypt: kv.encrypt !== "false", trustServerCertificate: kv.trustservercertificate === "true" } };
}

async function openSqlServer(url: string, spec: DbSpec, ms: number): Promise<DbConn> {
  if (!/^(sqlserver|mssql):\/\//i.test(url)) throw new Error(`${spec.urlEnv} is not a SQL Server connection string`);
  const mssql = (await optionalImport("mssql", "A SQL Server check")).default;
  const cfg = sqlServerConfig(url);
  let pool: any;
  try { pool = await new mssql.ConnectionPool({ ...cfg, ...(spec.database ? { database: spec.database } : {}), connectionTimeout: ms, requestTimeout: ms, pool: { max: 2 }, options: { ...cfg.options, appName: "veriq-qa" } }).connect(); }
  catch (e) { throw new Error(`Cannot connect to SQL Server: ${scrubDbError((e as Error).message)}`); }
  return {
    type: "sqlserver",
    async run(q) {
      if (!("sql" in q)) throw new Error("A SQL Server query needs sql");
      const sql = validateSql(q.sql);
      const tx = new mssql.Transaction(pool);
      await tx.begin();
      try {
        const req = new mssql.Request(tx);
        (q.params ?? []).forEach((v, i) => req.input(`p${i + 1}`, v));
        req.input("veriq_limit", MAX_ROWS + 1);
        // Positional $1 placeholders become @p1 (catalog queries use them)
        const r = await req.query(`SELECT TOP (@veriq_limit) * FROM (${sql.replace(/\$(\d+)/g, "@p$1")}) AS veriq_q`);
        return rowsOut(r.recordset);
      } catch (e) { throw new Error(`SQL Server query failed: ${scrubDbError((e as Error).message)}`); }
      finally { await tx.rollback().catch(() => undefined); }
    },
    close: () => pool.close().catch(() => undefined),
  };
}

async function openOracle(url: string, spec: DbSpec, ms: number): Promise<DbConn> {
  const m = /^oracle:\/\/([^:@/]*)(?::([^@]*))?@([^/]+)\/(.+)$/i.exec(url);
  if (!m) throw new Error(`${spec.urlEnv} is not an Oracle connection string (oracle://user:password@host:port/service)`);
  const oracledb = (await optionalImport("oracledb", "An Oracle check")).default;
  let conn: any;
  try { conn = await oracledb.getConnection({ user: decodeURIComponent(m[1]), password: decodeURIComponent(m[2] ?? ""), connectString: `${m[3]}/${m[4]}`, connectTimeout: Math.ceil(ms / 1000) }); }
  catch (e) { throw new Error(`Cannot connect to Oracle: ${scrubDbError((e as Error).message)}`); }
  conn.callTimeout = ms;
  return {
    type: "oracle",
    async run(q) {
      if (!("sql" in q)) throw new Error("An Oracle query needs sql");
      const sql = validateSql(q.sql);
      try {
        await conn.execute("SET TRANSACTION READ ONLY");
        const r = await conn.execute(`SELECT * FROM (${sql.replace(/\$(\d+)/g, ":$1")}) veriq_q FETCH FIRST ${MAX_ROWS + 1} ROWS ONLY`, q.params ?? [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
        // Oracle names unquoted columns in capitals: give them in lower case like the other databases
        return rowsOut((r.rows ?? []).map((row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]))));
      } catch (e) { throw new Error(`Oracle query failed: ${scrubDbError((e as Error).message)}`); }
      finally { await conn.rollback().catch(() => undefined); }
    },
    close: () => conn.close().catch(() => undefined),
  };
}

/** sqlite:///abs/path.db, sqlite://./rel.db, file:./x.db, or a path ending .db/.sqlite/.sqlite3 */
export function sqlitePath(url: string): string {
  if (/^file:/i.test(url)) return url.replace(/^file:(\/\/)?/i, "").split("?")[0];
  if (/^sqlite:\/\//i.test(url)) return url.replace(/^sqlite:\/\//i, "").split("?")[0];
  if (/\.(db|sqlite3?)$/i.test(url)) return url;
  throw new Error("Not a SQLite path");
}

async function openSqlite(url: string, spec: DbSpec): Promise<DbConn> {
  let file: string;
  try { file = sqlitePath(url); } catch { throw new Error(`${spec.urlEnv} is not a SQLite path (file:./app.db or sqlite:///path/app.db)`); }
  let sqlite: any;
  try { sqlite = await import("node:sqlite"); } catch { throw new Error("A SQLite check needs Node.js 22.5 or newer (node:sqlite)"); }
  let db: any;
  try { db = new sqlite.DatabaseSync(file, { readOnly: true }); } catch (e) { throw new Error(`Cannot open the SQLite database: ${scrubDbError((e as Error).message)}`); }
  db.exec("PRAGMA query_only = 1");
  return {
    type: "sqlite",
    async run(q) {
      if (!("sql" in q)) throw new Error("A SQLite query needs sql");
      const sql = validateSql(q.sql);
      try { return rowsOut(db.prepare(`SELECT * FROM (${sql.replace(/\$(\d+)/g, "?$1")}) AS veriq_q LIMIT ${MAX_ROWS + 1}`).all(...(q.params ?? []))); }
      catch (e) { throw new Error(`SQLite query failed: ${scrubDbError((e as Error).message)}`); }
    },
    close: async () => { try { db.close(); } catch { /* closed */ } },
  };
}

