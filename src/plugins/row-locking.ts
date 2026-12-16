/**
 * Balances, points and stock survive two requests at once.
 *
 * The code (Node.js, Python, PHP): a value read, changed in the app and written back
 * (user.balance -= amount; await user.save()) loses one of two simultaneous changes: both
 * requests read 100, both write 90, one payment vanishes. Reported unless the same function
 * locks the row (SELECT … FOR UPDATE, select_for_update, lockForUpdate, with_for_update,
 * a pessimistic lock) or lets the database do the arithmetic ($inc, increment()/decrement(),
 * F("balance") - x, UPDATE … SET balance = balance - ?), or guards the write with a version or
 * a condition the database checks. Also: ORM updates and raw UPDATEs that set such a column to a
 * value computed in the app.
 *
 * The database (read only, when it is available): every such column is checked for a rule that
 * keeps it at zero or above (a CHECK constraint, or a MongoDB validator minimum) and for rows
 * already below zero, the trace lost updates and double spending leave behind.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles, lineOf, matches, type CodeFile } from "../core/code-scan.js";
import { openDb, type DbConn } from "../core/db.js";
import { cappedCountSql, quoteIdent, readSchema, tableKey, tableRef, type DbSchema } from "../core/db-catalog.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin, type Severity } from "../core/types.js";

export const MONEY_FIELDS = "balance|wallet_?balance|wallet|credits?|points|loyalty_?points|reward_?points|coins|cashback|store_?credit";
export const STOCK_FIELDS = "stock|stock_?count|in_?stock|inventory|quantity_?available|available_?(?:quantity|stock|seats|units)|remaining_?(?:quantity|seats|uses|stock)|seats_?left|uses_?left|tickets_?left|redemptions_?left";

export const rowLockingSchema = z.object({
  database: dbTargetSchema.optional(),
  /** Extra column/field names (regular expression) holding amounts that must not get lost */
  fields: z.string().max(1000).optional(),
  ignore: z.array(z.string().max(200)).max(200).default([]),
}).strict();

const SAFE = /\bFOR\s+(NO\s+KEY\s+)?UPDATE\b|forUpdate|lockForUpdate|sharedLock|select_for_update|with_for_update|LockMode|pessimistic_?(write|read)|lock\s*:\s*\{|\$inc\b|\.increment\(|\.decrement\(|->increment\(|->decrement\(|\bF\(\s*['"]|\bincrement\s*:|\bdecrement\s*:|optimisticLock|@VersionColumn|versionKey|\bversion\s*[:=]|__v\s*:|isolationLevel\s*:\s*['"]?(Serializable|SERIALIZABLE)|ISOLATION LEVEL SERIALIZABLE|\bWATCH\b/;

const FUNCTION_START = /^\s*(export\s+)?(default\s+)?(async\s+)?function\b|^\s*(public|private|protected)?\s*(static\s+)?(async\s+)?function\s+\w+|^\s*(public|private|protected|static|async|\s)*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(:\s*[^={]+)?\{\s*$|=>\s*\{\s*$|^\s*(async\s+)?def\s+\w+/;

/** The lines of the function around line at (0-based): from its start to the next function, at most 60 back and 40 ahead */
function enclosing(lines: string[], at: number): string[] {
  let start = at;
  while (start > 0 && at - start < 60 && !FUNCTION_START.test(lines[start])) start--;
  let end = at + 1;
  while (end < lines.length && end - at < 40 && !FUNCTION_START.test(lines[end])) end++;
  return lines.slice(start, end);
}

export interface LockHit { file: string; line: number; field: string; kind: string }

/** Read-modify-write of amount fields without a lock or an atomic update */
export function scanLocking(files: CodeFile[], fieldRe: string): LockHit[] {
  const F = `(${fieldRe})`;
  const hits: LockHit[] = [];
  const add = (f: CodeFile, index: number, field: string, kind: string) => {
    const line = lineOf(f.text, index);
    const window = enclosing(f.text.split("\n"), line - 1).join("\n");
    // A lock or atomic update nearby, or a write guarded by the field itself ({ balance: { $gte: amount } })
    if (SAFE.test(window) || new RegExp(`\\b${field}['"]?\\s*:\\s*\\{\\s*['"]?\\$(gte|gt)\\b`, "i").test(window)) return;
    if (!hits.some((h) => h.file === f.rel && Math.abs(h.line - line) < 3)) hits.push({ file: f.rel, line, field, kind });
  };
  const savedLater = (f: CodeFile, index: number, re: RegExp) => re.test(f.text.slice(index, index + 2500).split("\n").slice(0, 25).join("\n"));
  for (const f of files) {
    if (f.lang === "js") {
      for (const { m } of matches(f, new RegExp(`\\b(\\w+)\\.${F}\\s*(?:[-+*]=(?!=)|=(?!=)\\s*(?:Number\\()?\\s*\\1\\.\\2\\b\\)?\\s*[-+*])`, "i")))
        if (savedLater(f, m.index, new RegExp(`\\b${m[1]}\\.save\\(|\\.(updateOne|update|save|findByIdAndUpdate|findOneAndUpdate)\\(`))) add(f, m.index, m[2], `${m[1]}.${m[2]} is changed in the app and saved`);
      for (const { m } of matches(f, new RegExp(`\\$set\\s*:\\s*\\{[^}]{0,300}?\\b${F}\\s*:\\s*[^,}]*?(?:[-+]\\s*[\\w(]|\\.\\2\\b)`, "i")))
        add(f, m.index, m[1], `$set writes ${m[1]} computed in the app`);
      for (const { m } of matches(f, new RegExp(`\\bdata\\s*:\\s*\\{[^}]{0,300}?\\b${F}\\s*:\\s*(?!\\{)[^,}]*?(?:[-+]\\s*[\\w(]|\\.\\1\\b)`, "i")))
        add(f, m.index, m[1], `the update writes ${m[1]} computed in the app`);
      for (const { m } of matches(f, new RegExp(`\\.update\\(\\s*\\{[^}]{0,300}?\\b${F}\\s*:\\s*[^,}]*?(?:[-+]\\s*[\\w(]|\\.\\1\\b)`, "i")))
        add(f, m.index, m[1], `the update writes ${m[1]} computed in the app`);
    }
    if (f.lang === "py") {
      for (const { m } of matches(f, new RegExp(`\\b(\\w+)\\.${F}\\s*(?:[-+*]=|=\\s*\\1\\.\\2\\s*[-+*])`, "i")))
        if (savedLater(f, m.index, new RegExp(`\\b${m[1]}\\.save\\(|session\\.commit\\(|db\\.session\\.commit\\(|\\.commit\\(`))) add(f, m.index, m[2], `${m[1]}.${m[2]} is changed in the app and saved`);
    }
    if (f.lang === "php") {
      for (const { m } of matches(f, new RegExp(`\\$(\\w+)->${F}\\s*(?:[-+*]=|=\\s*\\$\\1->\\2\\s*[-+*])`, "i")))
        if (savedLater(f, m.index, new RegExp(`\\$${m[1]}->(save|update)\\(`))) add(f, m.index, m[2], `$${m[1]}->${m[2]} is changed in the app and saved`);
    }
    // Raw SQL anywhere: SET balance = <a value from the app>
    for (const { m } of matches(f, new RegExp(`\\bUPDATE\\s+[\`"\\[]?\\w+[\`"\\]]?\\s+SET\\s+(?:[^'"\`;]*?,\\s*)?[\`"\\[]?${F}[\`"\\]]?\\s*=\\s*(\\$\\d+|\\?|:\\w+|%s|\\$\\{)`, "i")))
      add(f, m.index, m[1], `UPDATE sets ${m[1]} to a value computed in the app`);
  }
  return hits;
}

/** A CHECK expression that keeps column at zero or above */
export function keepsNonNegative(expression: string, column: string): boolean {
  const c = column.toLowerCase().replace(/[$^\\.*+?()[\]{}|]/g, "\\$&");
  const e = expression.toLowerCase().replace(/[`"[\]()]/g, "").replace(/::\w+/g, "");
  return new RegExp(`\\b${c}\\s*>=\\s*0\\b|\\b${c}\\s*>\\s*-1\\b|\\b0\\s*<=\\s*${c}\\b|\\b${c}\\s+between\\s+0\\b`).test(e);
}

async function checkDatabase(conn: DbConn, schema: DbSchema, fieldRe: RegExp, ignored: (t: string, c: string) => boolean, findings: Finding[], cases: CaseResult[], warnings: string[]) {
  const type = schema.type;
  for (const c of schema.columns) {
    if (!fieldRe.test(c.name) || ignored(c.table, c.name)) continue;
    if (type === "mongodb" ? !/^(int|long|double|decimal)$/.test(c.type) : !/int|numeric|decimal|real|double|float|money|number/.test(c.type)) continue;
    const label = `${c.table}.${c.name}`;
    const guarded = schema.checks.some((k) => k.table === c.table && keepsNonNegative(k.expression, c.name));
    let negative: number | null = null;
    try {
      if (type === "mongodb") negative = (await conn.run({ collection: c.table, filter: { [c.name]: { $lt: 0 } } })).count;
      else {
        const t = schema.tables.find((x) => tableKey(type, x) === c.table);
        if (t) negative = Number((await conn.run({ sql: cappedCountSql(type, tableRef(type, t), `${quoteIdent(type, c.name)} < 0`, 1_000_000) })).rows[0]?.n ?? 0);
      }
    } catch (e) { warnings.push(`${label}: could not be counted: ${(e as Error).message}`); }
    const money = new RegExp(`^(${MONEY_FIELDS})$`, "i").test(c.name);
    if (negative) findings.push({
      plugin: "row-locking", severity: money ? "high" : "medium", category: "quality", target: label, key: `negative:${label}`, readiness: ["row-locking"], cwe: ["CWE-362"], confidence: "medium",
      title: `${label}: ${negative.toLocaleString("en")} row(s) below zero`,
      detail: `${negative.toLocaleString("en")} ${type === "mongodb" ? "document(s)" : "row(s)"} of ${c.table} have a negative ${c.name}. Unless negative values are allowed on purpose, this is what two simultaneous debits (or an unchecked one) leave behind.`,
      remediation: `Find how they got there (the audit trail or ledger), fix them, and add ${type === "mongodb" ? `a validator: { ${c.name}: { $gte: 0 } }` : `CHECK (${c.name} >= 0)`} so the database refuses the next one.`,
    });
    else if (!guarded) findings.push({
      plugin: "row-locking", severity: "low", category: "quality", target: label, key: `unguarded:${label}`, readiness: ["row-locking"], cwe: ["CWE-362"], confidence: "medium",
      title: `${label} has no rule keeping it at zero or above`,
      detail: `Nothing in the database stops ${c.name} going below zero, so a lost update or a double spend is written without complaint.`,
      remediation: type === "mongodb" ? `Add a collection validator ({ ${c.name}: { $gte: 0 } }) and debit with a guarded update: updateOne({ _id, ${c.name}: { $gte: amount } }, { $inc: { ${c.name}: -amount } }).`
        : `ALTER TABLE ${c.table} ADD CHECK (${c.name} >= 0), and debit with UPDATE ${c.table} SET ${c.name} = ${c.name} - $1 WHERE id = $2 AND ${c.name} >= $1.`,
    });
    cases.push({ name: `${label}: ${guarded ? "kept at zero or above by the database" : "no rule"}${negative === null ? "" : `, ${negative} below zero`}`, status: negative || !guarded ? "failed" : "passed", tags: ["readiness:row-locking"] });
  }
}

export const rowLockingPlugin: QaPlugin = {
  name: "row-locking",
  layer: "static",
  description: "Balances, points and stock are updated atomically or under a row lock (Node.js, Python, PHP code), and the database keeps them at zero or above",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = rowLockingSchema.parse(ctx.config.pluginSettings?.["row-locking"] ?? {});
    const fieldRe = `${MONEY_FIELDS}|${STOCK_FIELDS}${s.fields ? `|${s.fields}` : ""}`;
    const findings: Finding[] = [], cases: CaseResult[] = [], warnings: string[] = [];
    const ig = s.ignore.map((x) => x.toLowerCase());
    const ignoredFile = (file: string) => ig.some((x) => file.toLowerCase().startsWith(x));
    let codeChecked = false;
    if (!ctx.config.backend.none) {
      const files = codeFiles(ctx.config.backend.dir, warnings);
      const amountFiles = files.filter((f) => new RegExp(`\\b(${fieldRe})\\b`, "i").test(f.text));
      if (amountFiles.length) {
        codeChecked = true;
        const hits = scanLocking(amountFiles, fieldRe).filter((h) => !ignoredFile(h.file));
        for (const h of hits) {
          const sev: Severity = new RegExp(`^(${MONEY_FIELDS})$`, "i").test(h.field) ? "high" : "medium";
          findings.push({
            plugin: "row-locking", severity: sev, category: "security", target: `${h.file}:${h.line}`, key: `${h.file}:${h.line}:${h.field}`, readiness: ["row-locking"], cwe: ["CWE-362"], confidence: "medium",
            title: `${h.field} can lose a simultaneous update (${h.file}:${h.line})`,
            detail: `${h.file} line ${h.line}: ${h.kind}, with no row lock or atomic update nearby. Two requests at the same moment both read the old value and the second write undoes the first: a payment, a redemption or a sale is lost or counted twice.`,
            remediation: "Let the database do the arithmetic in one statement, with the limit in the condition: MongoDB updateOne({ _id, balance: { $gte: amount } }, { $inc: { balance: -amount } }); SQL UPDATE … SET balance = balance - $1 WHERE id = $2 AND balance >= $1; Prisma { decrement: amount }; Django F('balance') - amount; Laravel ->decrement(). Or read it with SELECT … FOR UPDATE inside the transaction.",
          });
        }
        cases.push({ name: `code: ${amountFiles.length} file(s) change balances, points or stock${hits.length ? `, ${hits.length} without a lock` : ""}`, status: hits.length ? "failed" : "passed", tags: ["readiness:row-locking"] });
      }
    }
    let dbReason: string | null = null;
    const target = dbTarget(ctx, s.database);
    if (!isTarget(target)) dbReason = target.reason;
    else {
      let conn: DbConn | null = null;
      try {
        conn = await openDb(target.spec, ctx.config.target.timeoutMs);
        const schema = await readSchema(conn);
        const before = cases.length;
        await checkDatabase(conn, schema, new RegExp(`^(${fieldRe})$`, "i"), (t, c) => ig.includes(t.toLowerCase()) || ig.includes(`${t}.${c}`.toLowerCase()), findings, cases, warnings);
        if (cases.length === before) dbReason = `no balance, points or stock column in the database (${target.source})`;
      } catch (e) { dbReason = `the database (${target.source}) could not be read: ${(e as Error).message}`; }
      finally { await conn?.close(); }
    }
    if (dbReason) cases.push({ name: `database not checked: ${dbReason}`, status: "skipped" });
    if (!codeChecked && !cases.some((c) => c.status !== "skipped"))
      throw new SkipError(`No code that changes balances, points or stock was found, and ${dbReason ?? "no such column was read"}`);
    for (const w of warnings.slice(0, 5)) ctx.log.warn(`row-locking: ${w}`);
    return { findings, cases };
  },
};
