/**
 * What one API request costs the database, measured on the database server itself: VeriQ reads
 * the server's cumulative counters (statements run, connections opened) before and after each
 * request. Works with any client library, ORM or language, since nothing is installed in the app.
 *
 *  N+1 queries (readiness "n-plus-one"): each list route (read-only GETs, as pagination reads
 *   them) is requested with a small and a large page size; when the statements grow with the rows
 *   returned (about one more query per row), the route fetches related data row by row. A route
 *   without a page size is flagged when it runs more statements than it returns rows (plus a
 *   few), or more than maxQueriesPerRequest.
 *  Connection pooling (readiness "connection-pooling"): a run of requests to a route that uses
 *   the database must not open a database connection each; and the server's open connections
 *   must stay under 80% of its limit.
 *
 * Counters: PostgreSQL pg_stat_statements calls (else committed transactions from
 * pg_stat_database; VeriQ's own reads roll back and are not counted) and sessions (PostgreSQL 14+),
 * MySQL/MariaDB Com_select/insert/update/delete (MySQL 8: Questions) and Connections, MongoDB serverStatus opcounters
 * and connections.totalCreated (needs the clusterMonitor role), SQL Server Batch Requests and
 * Logins (needs VIEW SERVER STATE), Oracle execute count and logons cumulative. VeriQ's own reads
 * and the database's background activity are measured while idle and subtracted. A database
 * that is busy with other traffic gives estimates; above 50 statements a second while idle
 * the check stops, since a request's own cost can't be told apart. SQLite runs inside the app,
 * with no server to count, so the check skips it.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { openDb, type DbConn } from "../core/db.js";
import { readCounters, type DbCounters } from "../core/db-catalog.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { listOf, readGets, type Read } from "./api-reads.js";
import { SIZE_PARAMS } from "./pagination.js";

export const queryLoadSchema = z.object({
  database: dbTargetSchema.optional(),
  /** Routes measured at most */
  maxRoutes: z.number().int().min(1).max(25).default(12),
  /** Requests in the connection-pooling run */
  burst: z.number().int().min(5).max(100).default(12),
  /** More statements than this for one request is flagged */
  maxQueriesPerRequest: z.number().int().min(5).max(10_000).default(40),
  /** Page sizes compared for N+1 */
  smallPage: z.number().int().min(1).max(50).default(2),
  largePage: z.number().int().min(5).max(200).default(20),
}).strict();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Delta { statements: number | null; connections: number | null; ms: number }

/**
 * Reads the counters around an action. Every measurement makes the same reads at the same moments
 * (one before, one after a fixed wait), so VeriQ's own share is the same each time and the idle
 * measurement removes it. PostgreSQL publishes a session's transaction and connection counts when
 * it goes idle, at most a second later: it gets the longer wait.
 */
export class Meter {
  constructor(private conn: DbConn, private settleMs: number) {}
  async around(action: () => Promise<unknown>): Promise<Delta> {
    const a = await readCounters(this.conn);
    const t = Date.now();
    await action();
    const ms = Date.now() - t;
    await sleep(this.settleMs);
    const b = await readCounters(this.conn);
    const d = (x: number | null, y: number | null) => (x === null || y === null ? null : y - x);
    return { statements: d(a.statements, b.statements), connections: d(a.connections, b.connections), ms };
  }
}

export interface Noise { statements: number; connections: number; statementsPerSec: number; connectionsPerSec: number }

/** What the database does with nothing asked of it: VeriQ's own reads, and background activity per second */
export async function idleNoise(meter: Meter): Promise<Noise> {
  const short = await meter.around(async () => undefined);
  const long = await meter.around(() => sleep(3000));
  const perSec = (a: number | null, b: number | null) => Math.max(0, ((b ?? 0) - (a ?? 0)) / ((long.ms - short.ms) / 1000 || 3));
  return { statements: Math.max(0, short.statements ?? 0), connections: Math.max(0, short.connections ?? 0),
    statementsPerSec: perSec(short.statements, long.statements), connectionsPerSec: perSec(short.connections, long.connections) };
}

export const net = (d: Delta, noise: Noise) => ({
  statements: d.statements === null ? null : Math.max(0, Math.round(d.statements - noise.statements - noise.statementsPerSec * d.ms / 1000)),
  connections: d.connections === null ? null : Math.max(0, Math.round(d.connections - noise.connections - noise.connectionsPerSec * d.ms / 1000)),
});

const withParam = (path: string, name: string, value: number) => `${path}${path.includes("?") ? "&" : "?"}${name}=${value}`;

export const queryLoadPlugin: QaPlugin = {
  name: "query-load",
  layer: "perf",
  description: "Database statements and connections per API request, counted on the database server: N+1 queries on list routes and connection pooling",
  needs: ["baseUrl"],
  async run(ctx: RunContext) {
    const s = queryLoadSchema.parse(ctx.config.pluginSettings?.["query-load"] ?? {});
    const target = dbTarget(ctx, s.database);
    if (!isTarget(target)) throw new SkipError(target.reason);
    if (target.spec.type === "sqlite") throw new SkipError("SQLite runs inside the app: there is no database server whose counters VeriQ could read");
    const conn = await openDb(target.spec, ctx.config.target.timeoutMs);
    try {
      const first = await readCounters(conn);
      if (first.statements === null) throw new SkipError(`The database's statement counters can't be read (${target.source})${conn.type === "mongodb" ? ": the user needs the clusterMonitor role (serverStatus)" : conn.type === "sqlserver" ? ": the login needs VIEW SERVER STATE" : conn.type === "oracle" ? ": the user needs SELECT_CATALOG_ROLE (v$sysstat)" : ""}`);
      // PostgreSQL holds a session's transaction counts for up to 10 s when it published less than 1 s before
      // (pgstat's idle interval); pg_stat_statements counts at once
      const slow = conn.type === "postgres" && first.statementsKind !== "statements";
      const meter = new Meter(conn, slow ? 11_000 : conn.type === "postgres" ? 1500 : 300);
      const reads = (await readGets(ctx)).slice(0, slow ? Math.min(s.maxRoutes, 5) : s.maxRoutes);
      if (!reads.length) throw new SkipError("No GET route answered (routes without parameters, with an account that may use them)");
      // Let the counts of the requests above (and of earlier checks) be published before measuring anything
      await sleep(slow ? 11_000 : 1000);
      const noise = await idleNoise(meter);
      // A new connection adds one count of its own: PostgreSQL commits a transaction while a session starts (catalog
      // lookups), and MySQL 8's Questions counts one for each connection opened (measured with mysql2)
      const perConnection = slow || first.statementsKind === "statements (Questions)";
      const measure = (d: Delta) => { const n = net(d, noise); return perConnection && n.statements !== null && n.connections ? { ...n, statements: Math.max(0, n.statements - n.connections) } : n; };
      if (noise.statementsPerSec > 50) throw new SkipError(`The database ran ${Math.round(noise.statementsPerSec)} ${first.statementsKind} a second with VeriQ idle: other traffic, so one request's cost can't be told apart. Run this against the fresh database VeriQ starts in GitHub, or a quiet staging database.`);
      const busy = noise.statementsPerSec > 2 ? ` (estimate: ${noise.statementsPerSec.toFixed(1)} ${first.statementsKind}/s in the background)` : "";
      const findings: Finding[] = [], cases: CaseResult[] = [];
      const unit = first.statementsKind;
      const send = (r: Read, path: string) => ctx.http!.send({ method: "GET", path, headers: r.headers, retry: false });
      let poolRoute: { read: Read; perRequest: number } | null = null;

      // ── N+1 ──
      // Every request is made inside a measurement: one made outside would be counted in the next
      for (const r of reads) {
        let rows = listOf(r.res.json)?.items.length ?? null;
        let q: number | null = null;
        // Compare two page sizes when the route honours one; a size it ignores returns everything, which is the plain measurement
        let slope: { small: number; large: number; rowsSmall: number; rowsLarge: number; param: string } | null = null;
        const tries = rows !== null && rows > 1 ? SIZE_PARAMS.slice(0, slow ? 3 : SIZE_PARAMS.length) : [];
        for (const p of tries) {
          let smallRows = 0;
          const small = measure(await meter.around(async () => { smallRows = listOf((await send(r, withParam(r.path, p, s.smallPage))).json)?.items.length ?? -1; }));
          if (smallRows < 0 || smallRows >= rows! || smallRows > s.smallPage) { q ??= small.statements; continue; }
          let largeRows = 0;
          const large = measure(await meter.around(async () => { largeRows = listOf((await send(r, withParam(r.path, p, s.largePage))).json)?.items.length ?? -1; }));
          q = large.statements; rows = largeRows;
          if (largeRows - smallRows >= 3) slope = { small: small.statements ?? 0, large: large.statements ?? 0, rowsSmall: smallRows, rowsLarge: largeRows, param: p };
          break;
        }
        if (q === null) q = measure(await meter.around(() => send(r, r.path))).statements;
        q ??= 0;
        if (q > 0 && (!poolRoute || q / Math.max(1, rows ?? 1) < poolRoute.perRequest)) poolRoute = { read: r, perRequest: q / Math.max(1, rows ?? 1) };
        const perRow = slope ? (slope.large - slope.small) / (slope.rowsLarge - slope.rowsSmall) : null;
        let failed = false;
        if (perRow !== null && perRow >= 0.75) {
          failed = true;
          findings.push({
            plugin: "query-load", severity: perRow >= 1.75 ? "high" : "medium", category: "performance", target: r.key, key: `nplus1:${r.key}`, readiness: ["n-plus-one"], confidence: busy ? "medium" : "high",
            title: `${r.key} runs about ${perRow >= 1.75 ? `${Math.round(perRow)} queries` : "one query"} per record (N+1)`,
            detail: `With ${slope!.param}=${slope!.rowsSmall} the database ran ${slope!.small} ${unit}; with ${slope!.param}=${slope!.rowsLarge}, ${slope!.large}${busy}. Each extra record costs about ${perRow.toFixed(1)} more, so a page of 100 costs about ${Math.round(slope!.small + perRow * (100 - slope!.rowsSmall))}.`,
            remediation: "Load the related data for the whole page in one query: a JOIN or include (Prisma include, Sequelize include, TypeORM relations), populate() with an $in in Mongoose, select_related/prefetch_related in Django, with() in Laravel; or collect the ids and fetch them with one WHERE id IN (…).",
          });
        } else if (perRow === null && rows !== null && rows >= 5 && q >= rows + 3) {
          failed = true;
          findings.push({
            plugin: "query-load", severity: "medium", category: "performance", target: r.key, key: `nplus1:${r.key}`, readiness: ["n-plus-one"], confidence: "medium",
            title: `${r.key} ran ${q} ${unit} to return ${rows} records`,
            detail: `One request ran ${q} ${unit} for ${rows} records${busy}: more than one per record, the usual sign of fetching related data row by row. The route has no page size VeriQ could vary to confirm it.`,
            remediation: "Load related data for all records in one query (JOIN/include/populate with $in/select_related/with()), and add a page size.",
          });
        }
        if (!failed && q > s.maxQueriesPerRequest) {
          failed = true;
          findings.push({
            plugin: "query-load", severity: "medium", category: "performance", target: r.key, key: `many:${r.key}`, readiness: ["n-plus-one"], confidence: busy ? "medium" : "high",
            title: `${r.key} ran ${q} ${unit} for one request`,
            detail: `More than ${s.maxQueriesPerRequest} ${unit} for one GET${busy}: each is a round trip, so the route slows down with every network hop to the database.`,
            remediation: "Combine the lookups (JOINs, IN lists, one aggregate) and cache what doesn't change per request.",
          });
        }
        cases.push({ name: `${r.key}: ${q} ${unit}${rows !== null ? ` for ${rows} record(s)` : ""}${perRow !== null ? `, ${perRow.toFixed(1)} more per extra record (${slope!.param})` : ""}`, status: failed ? "failed" : "passed", tags: ["readiness:n-plus-one"] });
      }

      // ── Connection pooling ──
      if (!poolRoute) cases.push({ name: "connection pooling: no route ran a database statement, so connections can't be judged", status: "skipped" });
      else if (first.connections === null) cases.push({ name: `connection pooling: the server doesn't count connections opened${conn.type === "postgres" ? " (PostgreSQL 14 or newer does)" : ""}`, status: "skipped" });
      else {
        const r = poolRoute.read;
        const burst = measure(await meter.around(async () => { for (let i = 0; i < s.burst; i++) await send(r, r.path); }));
        const opened = burst.connections ?? 0, ran = burst.statements ?? 0;
        if (ran < s.burst * 0.5) cases.push({ name: `connection pooling: ${r.key} ran only ${ran} ${unit} in ${s.burst} requests, can't judge`, status: "skipped" });
        else {
          const perRequest = opened / s.burst;
          if (perRequest >= 0.5) findings.push({
            plugin: "query-load", severity: "high", category: "performance", target: r.key, key: "pool", readiness: ["connection-pooling"], confidence: busy ? "medium" : "high",
            title: `The app opens a new database connection for ${perRequest >= 0.95 ? "every request" : `${Math.round(perRequest * 100)}% of requests`}`,
            detail: `${s.burst} requests to ${r.key} opened ${opened} database connection(s)${busy}. Each connection costs a TCP and TLS handshake and authentication (often more than the query itself), and under load the server runs out of connections.`,
            remediation: "Create the pool (or client) once when the app starts and share it: one PrismaClient, one mongoose.connect, one pg Pool, one Sequelize instance; in PHP use persistent connections or a pooler (PgBouncer, ProxySQL); in serverless, a pooler or a data proxy.",
          });
          cases.push({ name: `connection pooling: ${s.burst} requests to ${r.key} opened ${opened} connection(s), ran ${ran} ${unit}`, status: perRequest >= 0.5 ? "failed" : "passed", tags: ["readiness:connection-pooling"] });
        }
        const now = await readCounters(conn);
        if (now.current !== null && now.max) {
          const share = now.current / now.max;
          if (share >= 0.8) findings.push({
            plugin: "query-load", severity: "medium", category: "performance", target: "database connections", key: "pool-headroom", readiness: ["connection-pooling"],
            title: `${now.current} of the database's ${now.max} connections are open`,
            detail: `${Math.round(share * 100)}% of the connection limit is in use with only VeriQ's requests running: a traffic spike or a second app instance will be refused connections.`,
            remediation: "Lower each instance's pool size so instances × pool stays well under the limit, close idle connections (idle timeout), or put a pooler in front of the database.",
          });
          cases.push({ name: `connection headroom: ${now.current} of ${now.max} open`, status: share >= 0.8 ? "failed" : "passed", tags: ["readiness:connection-pooling"] });
        }
      }
      return { findings, cases, stats: { "routes measured": reads.length, [`background ${unit}/s`]: Number(noise.statementsPerSec.toFixed(2)) } };
    } finally { await conn.close(); }
  },
};
