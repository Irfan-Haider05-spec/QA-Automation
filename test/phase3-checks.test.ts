/**
 * Phase 3 database checks: password storage, indexes, unique values, references, row locking,
 * queries and connections per request, and migrations.
 *
 * Code rules run on fixture projects in Node.js, Python and PHP. The database checks run on the
 * same planted problems in every engine available: embedded PostgreSQL (PGlite) and SQLite always;
 * a real PostgreSQL, MySQL/MariaDB, SQL Server, Oracle and MongoDB when QA_TEST_PG_URL,
 * QA_TEST_MYSQL_URL, QA_TEST_MSSQL_URL, QA_TEST_ORACLE_URL and QA_TEST_MONGO_URL point at a
 * throwaway server (the self-test workflow's "databases" job starts all of them). The URLs need a
 * user that may create databases (Oracle: tables in its own schema).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { PGlite } from "@electric-sql/pglite";
import { MongoClient, ObjectId } from "mongodb";
import { loadConfig } from "../src/core/config.js";
import type { RunContext } from "../src/core/context.js";
import { HttpClient } from "../src/core/http.js";
import { runPlugins } from "../src/core/runner.js";
import type { PluginResult, QaPlugin, RouteInfo } from "../src/core/types.js";
import { blankComments } from "../src/core/code-scan.js";
import { DB_TYPES, sqlServerConfig, sqlitePath, validateSql, type DbType } from "../src/core/db.js";
import { cappedCountSql, limitedSelect, mongoValidatorRules, sqliteChecks } from "../src/core/db-catalog.js";
import { dbTypeOf, isLocalDbUrl } from "../src/core/db-target.js";
import { hashFormat, passwordStoragePlugin, scanCode } from "../src/plugins/password-storage.js";
import { dbSchemaPlugin, referencedTable } from "../src/plugins/db-schema.js";
import { keepsNonNegative, rowLockingPlugin, scanLocking, MONEY_FIELDS, STOCK_FIELDS } from "../src/plugins/row-locking.js";
import { net, queryLoadPlugin } from "../src/plugins/query-load.js";
import { findMigrations, migrationsPlugin, roundTripCommands } from "../src/plugins/migrations.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "veriq-phase3-"));
let base: RunContext;
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const optional = (name: string): Promise<any> => import(name).catch(() => null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ctx(o: { dir?: string; settings?: Record<string, unknown>; routes?: RouteInfo[]; baseUrl?: string; mutations?: boolean; noBackend?: boolean } = {}): RunContext {
  const config = structuredClone(base.config);
  config.backend = { ...config.backend, dir: o.dir ?? path.join(root, "empty"), none: o.noBackend ?? false };
  config.pluginSettings = o.settings ?? {};
  config.allowMutations = !!o.mutations; config.disposable = !!o.mutations;
  config.target = { ...config.target, pathParams: {}, ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}) };
  return { ...base, config, routes: o.routes ?? [], targetRoutes: o.routes ?? [], http: o.baseUrl ? new HttpClient(o.baseUrl, 60_000, 10_000) : undefined,
    auth: { header: async () => ({}), accountForRoles: () => undefined, secretValues: () => [] } } as unknown as RunContext;
}
const run = async (p: QaPlugin, c: RunContext) => (await runPlugins([p], c))[0];
const titles = (r: PluginResult) => r.findings.map((f) => `${f.severity} ${f.title}`.toLowerCase()).sort();

// The URL a plugin reads, set only for the duration of one check
async function withDb<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.QA_DB_URL;
  process.env.QA_DB_URL = url;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.QA_DB_URL; else process.env.QA_DB_URL = saved; }
}

before(async () => {
  const { config } = await loadConfig("test/fixture.config.ts", {});
  base = { config, configDir: root, outDir: path.join(root, "out"), suite: "local", routes: [], targetRoutes: [], selectedPlugins: [], changedFiles: null, updateVisual: false, log: { info() {}, warn() {}, debug() {} } } as unknown as RunContext;
  fs.mkdirSync(path.join(root, "empty"), { recursive: true });
  delete process.env.QA_DB_URL; delete process.env.DATABASE_URL;
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

// ─────────────────────────── connection strings and SQL shapes ───────────────────────────

test("database URLs: type from the scheme, this machine or not, SQL Server and SQLite forms, row limits per engine", () => {
  assert.deepEqual(["mongodb+srv://a/b", "postgresql://h/d", "pglite://memory", "mariadb://h/d", "mssql://u:p@h/d", "sqlserver://h:1433;database=x", "oracle://u:p@h:1521/S", "file:./a.db", "./data/app.sqlite", "redis://h"].map(dbTypeOf),
    ["mongodb", "postgres", "postgres", "mysql", "sqlserver", "sqlserver", "oracle", "sqlite", "sqlite", null]);
  assert.deepEqual(["postgres://u:p@127.0.0.1:5432/app", "postgres://u:p@db.example.com/app", "mongodb://127.0.0.1:27017,localhost:27018/app", "mongodb+srv://c.mongodb.net/app",
    "sqlserver://127.0.0.1:1433;database=master", "sqlserver://sql.example.com:1433;database=x", "oracle://app:app@127.0.0.1:1521/FREEPDB1", "oracle://a:b@ora.example.com:1521/X", "file:./x.db", "pglite://memory"].map(isLocalDbUrl),
    [true, false, true, false, true, false, true, false, true, true]);
  assert.deepEqual(sqlServerConfig("sqlserver://127.0.0.1:1433;database=master;user=sa;password=Pw;1;trustServerCertificate=true").options, { encrypt: true, trustServerCertificate: true });
  assert.equal(sqlServerConfig("mssql://sa:p%40ss@db:1444/shop?encrypt=false").password, "p@ss");
  assert.equal(sqlitePath("sqlite:///var/app.db"), "/var/app.db");
  assert.equal(sqlitePath("file:./x.db?mode=ro"), "./x.db");
  assert.equal(limitedSelect("sqlserver", "a", "t", "a > 0", 5), "SELECT TOP (5) a FROM t WHERE a > 0");
  assert.equal(limitedSelect("oracle", "a", "t", null, 5), "SELECT a FROM t FETCH FIRST 5 ROWS ONLY");
  assert.equal(cappedCountSql("oracle", "t", null, 9), "SELECT COUNT(*) AS n FROM (SELECT 1 AS one FROM t FETCH FIRST 9 ROWS ONLY) veriq_c");
  for (const t of DB_TYPES) if (t !== "mongodb") validateSql(cappedCountSql(t, `"users" c`, `c."email" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "x" p WHERE p.id = c.id)`, 10));
  assert.deepEqual(sqliteChecks("CREATE TABLE t (a INT CHECK (a >= 0), b TEXT, CHECK (length(b) > (1)))"), ["a >= 0", "length(b) > (1)"]);
  assert.deepEqual(mongoValidatorRules({ $jsonSchema: { properties: { stock: { minimum: 0 }, wallet: { properties: { balance: { minimum: 0, exclusiveMinimum: true } } } } }, points: { $gte: 0 } }),
    ["stock >= 0", "wallet.balance > 0", "points >= 0"]);
});

// ─────────────────────────── password storage ───────────────────────────

test("password formats: strong, weak, broken and plain values are told apart", () => {
  const b12 = bcrypt.hashSync("pw", 12), b8 = bcrypt.hashSync("pw", 8);
  const kinds = (vs: string[]) => vs.map((v) => { const f = hashFormat(v); return `${f.kind}:${f.strength}`; });
  assert.deepEqual(kinds([b12, b8, `bcrypt_sha256$${b12}`, "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo", "$argon2id$v=19$m=4096,t=3,p=1$c2FsdA$aGFzaA",
    "$scrypt$ln=16,r=8,p=1$c2FsdA$aGFzaA", "scrypt:32768:8:1$salt$hash", "pbkdf2_sha256$870000$salt$hash", "pbkdf2:sha256:1000$salt$hash", "$pbkdf2-sha512$25000$salt$hash",
    "$1$salt$hash", "$6$rounds=5000$salt$hash", "$P$BhashhashhashhashhashhashhashhH/", "md5$salt$hash", "e10adc3949ba59abbe56e057f20f883e", "7c4a8d09ca3762af61e59520943dc26494f8941b",
    "X03MO1qnZdYdgyfeuILPmQ==", "secret123", "correct horse battery staple", "c2FsdA:" + "a".repeat(64)]), [
    "bcrypt:strong", "bcrypt:weak", "bcrypt:strong", "Argon2id:strong", "Argon2id:weak", "scrypt:strong", "scrypt:strong", "PBKDF2-SHA256:strong", "PBKDF2-SHA256:weak", "PBKDF2-SHA512:weak",
    "MD5-crypt:broken", "SHA512-crypt:weak", "phpass (WordPress portable):weak", "Django md5:broken", "MD5 hex:broken", "SHA-1 hex:broken",
    "base64 digest:broken", "plain text:plain", "plain text:plain", "unrecognised format:unknown"]);
});

const CODE: Record<string, string> = {
  // Node.js: weak
  "js/src/auth/legacy.ts": `import crypto from "crypto";
export function hashPassword(password: string) {
  return crypto.createHash("sha256").update(password).digest("hex");
}
// const old = crypto.createHash("md5").update(password).digest("hex");
export const etag = (body: string) => crypto.createHash("md5").update(body).digest("hex");
`,
  "js/src/auth/bcrypt.js": `const bcrypt = require("bcryptjs");
const SALT_ROUNDS = 8;
exports.make = (pw) => bcrypt.hash(pw, 6);
exports.derive = (pw, salt) => crypto.pbkdf2Sync(pw, salt, 10000, 64, "sha512");
`,
  "js/src/auth/argon.ts": `import argon2 from "argon2";
export const hash = (password: string) => argon2.hash(password, { type: argon2.argon2id, memoryCost: 4096, timeCost: 3 });
`,
  // Node.js: fine
  "good/src/auth.ts": `import bcrypt from "bcrypt";
const saltRounds = 12;
export const make = (password: string) => bcrypt.hash(password, saltRounds);
export const check = (password: string, hash: string) => bcrypt.compare(password, hash);
export const gravatar = (email: string) => require("crypto").createHash("md5").update(email.trim().toLowerCase()).digest("hex");
`,
  "good/src/auth.test.ts": `const weak = require("crypto").createHash("md5").update(password).digest("hex");`,
  // Python
  "py/app/users.py": `import hashlib
from passlib.context import CryptContext
def set_password(user, password):
    user.password = hashlib.md5(password.encode()).hexdigest()
pwd_context = CryptContext(schemes=["md5_crypt", "bcrypt"])
salt = bcrypt.gensalt(rounds=4)
key = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 100_000)
`,
  "py/project/settings.py": `PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.UnsaltedMD5PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
]
# hashlib.sha1(password) in a comment is not code
`,
  // PHP
  "php/app/Auth.php": `<?php
function register($password) { return md5($password); }
function login2($pass) { return hash('sha256', $salt . $pass); }
$h = password_hash($password, PASSWORD_BCRYPT, ['cost' => 8]);
$ok = md5($fileContents);
`,
  "php/config/hashing.php": `<?php return ['driver' => 'bcrypt', 'bcrypt' => ['rounds' => env('BCRYPT_ROUNDS', 4)], 'argon' => ['memory' => 65536]];`,
};

test("password hashing in code: weak hashing found in Node.js, Python and PHP; comments, tests, gravatars and strong settings are left alone", () => {
  for (const [f, t] of Object.entries(CODE)) write(`code/${f}`, t);
  const scan = (dir: string) => {
    const r = scanCode(fs.readdirSync(path.join(root, "code", dir), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
      const full = path.join(e.parentPath, e.name);
      const rel = path.relative(path.join(root, "code", dir), full).split(path.sep).join("/");
      const lang = /\.py$/.test(rel) ? "py" : /\.php$/.test(rel) ? "php" : "js";
      return { rel, lang: lang as "js" | "py" | "php", text: blankComments(fs.readFileSync(full, "utf8"), lang) };
    }).filter((f) => !/\.test\./.test(f.rel)));
    return r.hits.map((h) => `${h.severity} ${h.file}:${h.line} ${h.title}`).sort();
  };
  assert.deepEqual(scan("js"), [
    "high src/auth/legacy.ts:3 Password hashed with a fast digest (SHA256)",
    "medium src/auth/argon.ts:2 Argon2 memory 4 MiB",
    "medium src/auth/bcrypt.js:2 bcrypt cost 8 is below 10",
    "medium src/auth/bcrypt.js:3 bcrypt cost 6 is below 10",
    "medium src/auth/bcrypt.js:4 PBKDF2-SHA512 with 10,000 iterations",
  ].sort());
  assert.deepEqual(scan("good"), []);
  assert.deepEqual(scan("py"), [
    "high app/users.py:4 Password hashed with a fast digest (MD5)",
    "high app/users.py:5 passlib's default scheme is md5_crypt",
    "high project/settings.py:1 Django's first password hasher is UnsaltedMD5PasswordHasher",
    "low app/users.py:7 PBKDF2-SHA256 with 100,000 iterations",
    "medium app/users.py:6 bcrypt cost 4 is below 10",
  ].sort());
  assert.deepEqual(scan("php"), [
    "high app/Auth.php:2 Password hashed with a fast digest (MD5)",
    "high app/Auth.php:3 Password hashed with a fast digest (SHA256)",
    "medium app/Auth.php:4 bcrypt cost 8 is below 10",
    "medium config/hashing.php:1 bcrypt cost 4 is below 10",
  ].sort());
});

test("password-storage on code alone: findings carry the readiness item; a project with no password handling and no database skips", async () => {
  const r = await run(passwordStoragePlugin, ctx({ dir: path.join(root, "code/php") }));
  assert.equal(r.status, "failed");
  assert.equal(r.findings.length, 4);
  assert.ok(r.findings.every((f) => f.readiness?.[0] === "password-hashing" && f.cwe?.[0] === "CWE-916"));
  assert.equal(r.readiness?.["password-hashing"], 1, "the code case; the skipped database case is no evidence");
  assert.ok(r.cases!.some((c) => c.status === "skipped" && /database not checked: No database to read/.test(c.name)));
  const good = await run(passwordStoragePlugin, ctx({ dir: path.join(root, "code/good") }));
  assert.equal(good.status, "passed");
  const none = await run(passwordStoragePlugin, ctx({ dir: path.join(root, "empty") }));
  assert.equal(none.status, "skipped");
});

// ─────────────────────────── row locking in code ───────────────────────────

const LOCKING: Record<string, string> = {
  "src/wallet.ts": `export async function pay(userId: string, amount: number) {
  const user = await User.findById(userId);
  user.balance -= amount;
  await user.save();
}
export async function payAtomic(userId: string, amount: number) {
  await User.updateOne({ _id: userId, balance: { $gte: amount } }, { $inc: { balance: -amount } });
}`,
  "src/points.ts": `export async function redeem(id: string, cost: number) {
  const c = await Customer.findOne({ id });
  await Customer.updateOne({ id }, { $set: { points: c.points - cost } });
}`,
  "src/stock.ts": `export async function sell(id: number, n: number) {
  const p = await prisma.product.findUnique({ where: { id } });
  await prisma.product.update({ where: { id }, data: { stock: p.stock - n } });
}
export async function sellSafe(id: number, n: number) {
  await prisma.product.update({ where: { id }, data: { stock: { decrement: n } } });
}`,
  "src/locked.ts": `export async function payLocked(client, id, amount) {
  const { rows } = await client.query("SELECT balance FROM accounts WHERE id = $1 FOR UPDATE", [id]);
  const account = rows[0];
  account.balance -= amount;
  await account.save();
}`,
  "src/raw.ts": `export const debit = (db, id, next) => db.query("UPDATE accounts SET balance = $1 WHERE id = $2", [next, id]);
export const debitSafe = (db, id, n) => db.query("UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1", [n, id]);`,
  "app/views.py": `def buy(request, pk):
    product = Product.objects.get(pk=pk)
    product.stock -= 1
    product.save()

def buy_locked(request, pk):
    with transaction.atomic():
        product = Product.objects.select_for_update().get(pk=pk)
        product.stock -= 1
        product.save()`,
  "app/Wallet.php": `<?php
class Wallet {
  public function debit($user, $amount) {
    $user->balance -= $amount;
    $user->save();
  }
  public function debitSafe($id, $amount) {
    User::where('id', $id)->where('balance', '>=', $amount)->decrement('balance', $amount);
  }
}`,
};

test("row locking in code: read-change-write of balances, points and stock without a lock is found in Node.js, Python and PHP; atomic and locked updates pass", () => {
  for (const [f, t] of Object.entries(LOCKING)) write(`locking/${f}`, t);
  const files = Object.keys(LOCKING).map((rel) => { const lang = rel.endsWith(".py") ? "py" : rel.endsWith(".php") ? "php" : "js"; return { rel, lang: lang as "js", text: blankComments(LOCKING[rel], lang) }; });
  const hits = scanLocking(files, `${MONEY_FIELDS}|${STOCK_FIELDS}`).map((h) => `${h.file}:${h.line} ${h.field}`).sort();
  assert.deepEqual(hits, ["app/Wallet.php:4 balance", "app/views.py:3 stock", "src/points.ts:3 points", "src/raw.ts:1 balance", "src/stock.ts:3 stock", "src/wallet.ts:3 balance"]);
  assert.ok(keepsNonNegative("CHECK ((balance >= (0)::numeric))", "balance"));
  assert.ok(keepsNonNegative("([stock]>=(0))", "stock"));
  assert.ok(keepsNonNegative("`points` >= 0", "points"));
  assert.ok(!keepsNonNegative("balance >= -100", "balance"));
  assert.ok(!keepsNonNegative("other_balance >= 0", "balance"));
});

// ─────────────────────────── names ───────────────────────────

test("references by name: user_id, ownerUserId and category_id find their tables; external ids don't", () => {
  const tables = ["users", "categories", "boxes", "people", "billing.invoices", "order_items"];
  assert.deepEqual(["user_id", "ownerUserId", "category_id", "box_id", "person_id", "invoice_id", "stripe_customer_id", "paid", "orderItemId", "id"].map((c) => referencedTable(c, tables)),
    ["users", "users", "categories", "boxes", "people", "billing.invoices", null, null, "order_items", null]);
  assert.equal(referencedTable("parent_id", ["parents"], "parents"), null, "not the table itself by a generic name");
});

// ─────────────────────────── the same planted problems in every engine ───────────────────────────

interface Engine { name: string; type: DbType; caseSensitive: boolean; autoIndexesForeignKeys: boolean; url: string; cleanup(): Promise<void> }
const B12 = bcrypt.hashSync("pw", 12);
const MD5 = "e10adc3949ba59abbe56e057f20f883e";
type Dialect = { text: string; int: string; dec: string };
const D: Record<string, Dialect> = {
  postgres: { text: "VARCHAR(200)", int: "INTEGER", dec: "NUMERIC(12,2)" }, sqlite: { text: "TEXT", int: "INTEGER", dec: "REAL" },
  mysql: { text: "VARCHAR(200)", int: "INT", dec: "DECIMAL(12,2)" }, sqlserver: { text: "NVARCHAR(200)", int: "INT", dec: "DECIMAL(12,2)" }, oracle: { text: "VARCHAR2(200)", int: "NUMBER(10)", dec: "NUMBER(12,2)" },
};
function seedSql(type: string, caseSensitive: boolean): string[] {
  const d = D[type];
  const emails = caseSensitive ? ["Ali@x.com", "ali@x.com", "b@x.com"] : ["a@x.com", "ali@x.com", "b@x.com"];
  return [
    `CREATE TABLE users (id ${d.int} PRIMARY KEY, email ${d.text} UNIQUE, username ${d.text}, password_hash ${d.text}, balance ${d.dec})`,
    `CREATE TABLE stores (id ${d.int} PRIMARY KEY, name ${d.text})`,
    // A table-level FOREIGN KEY: MySQL ignores REFERENCES written on the column itself (db-schema reports that table as having no key)
    `CREATE TABLE orders (id ${d.int} PRIMARY KEY, user_id ${d.int}, store_id ${d.int}, total ${d.dec}, status ${type === "sqlite" ? "TEXT" : "VARCHAR(20)"}, FOREIGN KEY (user_id) REFERENCES users (id))`,
    "CREATE INDEX orders_status ON orders (status)",
    "CREATE INDEX orders_status_total ON orders (status, total)",
    `CREATE TABLE products (id ${d.int} PRIMARY KEY, sku ${type === "sqlite" ? "TEXT" : type === "oracle" ? "VARCHAR2(50)" : "VARCHAR(50)"} UNIQUE, stock ${d.int} CHECK (stock >= 0))`,
    `CREATE TABLE logs (message ${d.text})`,
    `INSERT INTO users (id, email, username, password_hash, balance) VALUES (1, '${emails[0]}', 'ali', '${B12}', 10)`,
    `INSERT INTO users (id, email, username, password_hash, balance) VALUES (2, '${emails[1]}', 'ali', '${MD5}', -5)`,
    `INSERT INTO users (id, email, username, password_hash, balance) VALUES (3, '${emails[2]}', 'bob', 'secret123', 0)`,
    "INSERT INTO stores (id, name) VALUES (1, 'Main')",
    "INSERT INTO orders (id, user_id, store_id, total, status) VALUES (1, 1, 1, 10, 'paid')",
    "INSERT INTO orders (id, user_id, store_id, total, status) VALUES (2, 2, 99, 5, 'new')",
    "INSERT INTO products (id, sku, stock) VALUES (1, 'SKU-1', 5)",
    "INSERT INTO logs (message) VALUES ('hello')",
  ];
}
const tag = `veriq_p3_${process.pid}`;
const ENGINES: Array<{ name: string; skip: string | false; open(): Promise<Engine> }> = [
  { name: "PGlite", skip: false, async open() {
    const dir = path.join(root, "pglite"), lite = new PGlite(dir);
    for (const s of seedSql("postgres", true)) await lite.exec(s);
    await lite.close();
    return { name: "PGlite", type: "postgres", caseSensitive: true, autoIndexesForeignKeys: false, url: `pglite://${dir}`, cleanup: async () => undefined };
  } },
  { name: "SQLite", skip: false, async open() {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(root, "app.db"), db = new DatabaseSync(file, { enableForeignKeyConstraints: false } as never);
    for (const s of seedSql("sqlite", true)) db.exec(s);
    // A declared foreign key SQLite never checked (foreign keys are off unless each connection turns them on)
    db.exec("INSERT INTO orders (id, user_id, store_id, total, status) VALUES (3, 77, 1, 1, 'new')");
    db.close();
    return { name: "SQLite", type: "sqlite", caseSensitive: true, autoIndexesForeignKeys: false, url: `file:${file}`, cleanup: async () => undefined };
  } },
  { name: "PostgreSQL", skip: process.env.QA_TEST_PG_URL ? false : "set QA_TEST_PG_URL (a user that may create databases)", async open() {
    const pg = (await import("pg")).default;
    const admin = new pg.Client({ connectionString: process.env.QA_TEST_PG_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${tag}`); await admin.query(`CREATE DATABASE ${tag}`);
    const u = new URL(process.env.QA_TEST_PG_URL!); u.pathname = `/${tag}`;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    for (const s of seedSql("postgres", true)) await c.query(s);
    await c.end();
    return { name: "PostgreSQL", type: "postgres", caseSensitive: true, autoIndexesForeignKeys: false, url: u.toString(),
      cleanup: async () => { await admin.query(`DROP DATABASE IF EXISTS ${tag} WITH (FORCE)`).catch(() => undefined); await admin.end(); } };
  } },
  { name: "MySQL/MariaDB", skip: process.env.QA_TEST_MYSQL_URL ? false : "set QA_TEST_MYSQL_URL (a user that may create databases; needs mysql2)", async open() {
    const mysql = await optional("mysql2/promise");
    if (!mysql) throw new Error("npm install --no-save mysql2");
    const admin = await mysql.createConnection({ uri: process.env.QA_TEST_MYSQL_URL });
    await admin.query(`DROP DATABASE IF EXISTS ${tag}`); await admin.query(`CREATE DATABASE ${tag}`); await admin.query(`USE ${tag}`);
    for (const s of seedSql("mysql", false)) await admin.query(s);
    const u = new URL(process.env.QA_TEST_MYSQL_URL!); u.pathname = `/${tag}`;
    return { name: "MySQL/MariaDB", type: "mysql", caseSensitive: false, autoIndexesForeignKeys: true, url: u.toString(),
      cleanup: async () => { await admin.query(`DROP DATABASE IF EXISTS ${tag}`).catch(() => undefined); await admin.end(); } };
  } },
  { name: "SQL Server", skip: process.env.QA_TEST_MSSQL_URL ? false : "set QA_TEST_MSSQL_URL (sqlserver://…; needs mssql)", async open() {
    const mssql = (await optional("mssql"))?.default;
    if (!mssql) throw new Error("npm install --no-save mssql");
    const cfg = sqlServerConfig(process.env.QA_TEST_MSSQL_URL!);
    const admin = await new mssql.ConnectionPool({ ...cfg, database: "master" }).connect();
    await admin.request().query(`IF DB_ID('${tag}') IS NOT NULL DROP DATABASE ${tag}`); await admin.request().query(`CREATE DATABASE ${tag}`);
    const db = await new mssql.ConnectionPool({ ...cfg, database: tag }).connect();
    for (const s of seedSql("sqlserver", false)) await db.request().query(s);
    await db.close();
    return { name: "SQL Server", type: "sqlserver", caseSensitive: false, autoIndexesForeignKeys: false,
      url: `sqlserver://${cfg.server}:${cfg.port};database=${tag};user=${cfg.user};password=${cfg.password};trustServerCertificate=true`,
      cleanup: async () => { await admin.request().query(`ALTER DATABASE ${tag} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${tag}`).catch(() => undefined); await admin.close(); } };
  } },
  { name: "Oracle", skip: process.env.QA_TEST_ORACLE_URL ? false : "set QA_TEST_ORACLE_URL (oracle://user:pw@host:1521/SERVICE; needs oracledb)", async open() {
    const oracledb = (await optional("oracledb"))?.default;
    if (!oracledb) throw new Error("npm install --no-save oracledb");
    const m = /^oracle:\/\/([^:]+):([^@]+)@(.+)$/.exec(process.env.QA_TEST_ORACLE_URL!)!;
    const c = await oracledb.getConnection({ user: m[1], password: m[2], connectString: m[3] });
    const drop = async () => { for (const t of ["ORDERS", "USERS", "STORES", "PRODUCTS", "LOGS"]) await c.execute(`DROP TABLE ${t} CASCADE CONSTRAINTS PURGE`).catch(() => undefined); };
    await drop();
    for (const s of seedSql("oracle", true)) await c.execute(s);
    await c.commit();
    return { name: "Oracle", type: "oracle", caseSensitive: true, autoIndexesForeignKeys: false, url: process.env.QA_TEST_ORACLE_URL!, cleanup: async () => { await drop(); await c.close(); } };
  } },
];

for (const e of ENGINES) {
  test(`${e.name}: indexes, unique values, references, password storage and balances read from the database`, { skip: e.skip }, async () => {
    const eng = await e.open();
    try {
      await withDb(eng.url, async () => {
        const schema = await run(dbSchemaPlugin, ctx({ noBackend: true }));
        const expected = [
          "medium orders.store_id refers to stores without a foreign key",
          "high orders.store_id: 1 row points at stores rows that don't exist",
          "medium users.username has no unique index",
          "high users.username: 1 value appears more than once",
          ...(eng.caseSensitive ? ["medium users.email: 1 value exists more than once in different letter case"] : []),
          ...(eng.autoIndexesForeignKeys ? [] : ["low orders.user_id has no index"]),
          "low orders.store_id has no index",
          "low orders: index orders_status repeats orders_status_total",
          "medium logs has no primary key",
          ...(eng.type === "sqlite" ? ["high orders.user_id: 1 row points at users rows that don't exist"] : []),
        ].map((t) => t.toLowerCase()).sort();
        assert.deepEqual(titles(schema), expected, JSON.stringify(schema.cases));
        assert.ok(schema.findings.every((f) => f.readiness?.length === 1));
        assert.ok(schema.cases!.some((c) => /^unique products\.sku \(enforced\)$/i.test(c.name) && c.status === "passed"), JSON.stringify(schema.cases));
        assert.ok((schema.readiness?.indexes ?? 0) >= 1 && (schema.readiness?.["unique-constraints"] ?? 0) >= 3 && (schema.readiness?.["foreign-keys"] ?? 0) >= 2, JSON.stringify(schema.readiness));

        const pw = await run(passwordStoragePlugin, ctx({ noBackend: true }));
        assert.deepEqual(titles(pw), ["critical users.password_hash: passwords stored as plain text", "high users.password_hash: passwords stored as md5 hex"]);
        assert.ok(pw.findings.every((f) => !JSON.stringify(f).includes("secret123") && !JSON.stringify(f).includes(MD5)), "no stored value is reported");
        assert.match(pw.findings[0].detail!, /1 bcrypt/);

        const lock = await run(rowLockingPlugin, ctx({ noBackend: true }));
        assert.deepEqual(titles(lock), ["high users.balance: 1 row(s) below zero"]);
        assert.ok(lock.cases!.some((c) => /^products\.stock: kept at zero or above by the database, 0 below zero$/i.test(c.name) && c.status === "passed"), JSON.stringify(lock.cases));
      });
    } finally { await eng.cleanup(); }
  });
}

test("MongoDB: orphans, unique values, password storage and balances read from the database", { skip: process.env.QA_TEST_MONGO_URL ? false : "set QA_TEST_MONGO_URL to a throwaway MongoDB server" }, async () => {
  const client = new MongoClient(process.env.QA_TEST_MONGO_URL!);
  await client.connect();
  const db = client.db(tag);
  try {
    await db.dropDatabase();
    await db.createCollection("products", { validator: { $jsonSchema: { properties: { stock: { bsonType: "int", minimum: 0 } } } } });
    const [u1, u2, u3, s1] = [new ObjectId(), new ObjectId(), new ObjectId(), new ObjectId()];
    await db.collection("users").insertMany([
      { _id: u1, email: "Ali@x.com", username: "ali", password_hash: B12, balance: 10 },
      { _id: u2, email: "ali@x.com", username: "ali", password_hash: MD5, balance: -5 },
      { _id: u3, email: "b@x.com", username: "bob", password_hash: "secret123", balance: 0 }]);
    await db.collection("users").createIndex({ email: 1 }, { unique: true });
    await db.collection("stores").insertOne({ _id: s1, name: "Main" });
    await db.collection("orders").insertMany([{ user: u1, store: s1, total: 10 }, { user: u2, store: new ObjectId(), total: 5 }]);
    await db.collection("products").insertOne({ sku: "SKU-1", stock: 5 });
    const u = new URL(process.env.QA_TEST_MONGO_URL!); u.pathname = `/${tag}`;
    await withDb(u.toString(), async () => {
      const schema = await run(dbSchemaPlugin, ctx({ noBackend: true, settings: { "db-schema": { database: { database: tag } } } }));
      assert.deepEqual(titles(schema), [
        "high orders.store: 1 document points at stores documents that don't exist",
        "high users.username: 1 value appears more than once",
        "medium products.sku has no unique index",
        "medium users.email: 1 value exists more than once in different letter case",
        "medium users.username has no unique index",
      ]);
      const pw = await run(passwordStoragePlugin, ctx({ noBackend: true, settings: { "password-storage": { database: { database: tag } } } }));
      assert.deepEqual(titles(pw), ["critical users.password_hash: passwords stored as plain text", "high users.password_hash: passwords stored as md5 hex"]);
      const lock = await run(rowLockingPlugin, ctx({ noBackend: true, settings: { "row-locking": { database: { database: tag } } } }));
      assert.deepEqual(titles(lock), ["high users.balance: 1 row(s) below zero"]);
    });
  } finally { await db.dropDatabase().catch(() => undefined); await client.close(); }
});

test("database checks: a remote DATABASE_URL is not read unless named; nothing to read skips", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@db.example.com:5432/app";
  try {
    const r = await run(dbSchemaPlugin, ctx({ noBackend: true }));
    assert.equal(r.status, "skipped");
    assert.match(r.reason!, /DATABASE_URL points at a database on another machine/);
    assert.doesNotMatch(r.reason!, /pw@/);
  } finally { delete process.env.DATABASE_URL; }
  const none = await run(dbSchemaPlugin, ctx({ noBackend: true }));
  assert.match(none.reason!, /set QA_DB_URL/);
});

// ─────────────────────────── queries and connections per request ───────────────────────────

/** A list API over a real database server: N+1 or joined, with a pool or a new connection per request */
async function listApi(type: "postgres" | "mysql", url: string, pooled: boolean) {
  let query: (sql: string, params?: unknown[]) => Promise<any[]>;
  let close: () => Promise<void>;
  if (type === "postgres") {
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    query = pooled ? async (s, p) => (await pool.query(s, p)).rows
      : async (s, p) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return (await c.query(s, p)).rows; } finally { await c.end(); } };
    close = () => pool.end();
  } else {
    const mysql = await optional("mysql2/promise");
    const pool = mysql.createPool({ uri: url, connectionLimit: 4 });
    const q = (s: string) => s.replace(/\$\d+/g, "?");
    query = pooled ? async (s, p) => (await pool.query(q(s), p))[0]
      : async (s, p) => { const c = await mysql.createConnection({ uri: url }); try { return (await c.query(q(s), p))[0]; } finally { await c.end(); } };
    close = () => pool.end();
  }
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const limit = Math.min(Number(u.searchParams.get("limit") ?? 20), 50);
    try {
      let data: unknown[];
      if (u.pathname === "/api/orders") {
        const orders = await query("SELECT id, user_id, total FROM orders ORDER BY id LIMIT $1", [limit]);
        // One query per order: the N+1
        data = []; for (const o of orders) data.push({ ...o, user: (await query("SELECT id, username FROM users WHERE id = $1", [o.user_id]))[0] });
      } else if (u.pathname === "/api/orders-joined") {
        data = await query("SELECT o.id, o.total, u.username FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id LIMIT $1", [limit]);
      } else { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
    } catch (e) { res.writeHead(500).end(String((e as Error).message)); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await close(); } };
}
const LIST_ROUTES: RouteInfo[] = ["/api/orders", "/api/orders-joined"].map((p) => ({ method: "GET", path: p, apiPath: p, module: "x", authRequired: false, roles: [], multipart: false, middlewares: [], source: { file: "x", line: 1 }, order: 0, routerFile: "x" }));

for (const [name, envName, type] of [["PostgreSQL", "QA_TEST_PG_URL", "postgres"], ["MySQL/MariaDB", "QA_TEST_MYSQL_URL", "mysql"]] as const) {
  test(`${name}: N+1 queries and connections per request are counted on the server`, { skip: process.env[envName] ? false : `set ${envName}` }, async () => {
    const qtag = `${tag}_q`;
    let dbUrl: string, cleanup: () => Promise<void>;
    if (type === "postgres") {
      const pg = (await import("pg")).default;
      const admin = new pg.Client({ connectionString: process.env[envName] }); await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${qtag}`); await admin.query(`CREATE DATABASE ${qtag}`);
      const u = new URL(process.env[envName]!); u.pathname = `/${qtag}`; dbUrl = u.toString();
      const c = new pg.Client({ connectionString: dbUrl }); await c.connect();
      await c.query("CREATE TABLE users (id int PRIMARY KEY, username text)"); await c.query("CREATE TABLE orders (id int PRIMARY KEY, user_id int, total numeric)");
      await c.query("INSERT INTO users SELECT g, 'u' || g FROM generate_series(1, 30) g"); await c.query("INSERT INTO orders SELECT g, g, g FROM generate_series(1, 30) g");
      await c.end();
      cleanup = async () => { await admin.query(`DROP DATABASE IF EXISTS ${qtag} WITH (FORCE)`).catch(() => undefined); await admin.end(); };
    } else {
      const mysql = await optional("mysql2/promise");
      const admin = await mysql.createConnection({ uri: process.env[envName] });
      await admin.query(`DROP DATABASE IF EXISTS ${qtag}`); await admin.query(`CREATE DATABASE ${qtag}`); await admin.query(`USE ${qtag}`);
      await admin.query("CREATE TABLE users (id int PRIMARY KEY, username varchar(50))"); await admin.query("CREATE TABLE orders (id int PRIMARY KEY, user_id int, total decimal(10,2))");
      for (let i = 1; i <= 30; i++) { await admin.query("INSERT INTO users VALUES (?, ?)", [i, `u${i}`]); await admin.query("INSERT INTO orders VALUES (?, ?, ?)", [i, i, i]); }
      const u = new URL(process.env[envName]!); u.pathname = `/${qtag}`; dbUrl = u.toString();
      cleanup = async () => { await admin.query(`DROP DATABASE IF EXISTS ${qtag}`).catch(() => undefined); await admin.end(); };
    }
    try {
      for (const pooled of [true, false]) {
        const api = await listApi(type, dbUrl, pooled);
        try {
          const r = await withDb(dbUrl, () => run(queryLoadPlugin, ctx({ noBackend: true, baseUrl: api.url, routes: LIST_ROUTES, settings: { "query-load": { burst: 10 } } })));
          const t = titles(r);
          assert.ok(t.some((x) => /^medium get \/api\/orders runs about one query per record \(n\+1\)$/.test(x)), `${pooled}: ${JSON.stringify(r.cases)} ${t}`);
          assert.ok(!t.some((x) => x.includes("orders-joined")), `${pooled}: ${t}`);
          assert.equal(t.some((x) => x.includes("opens a new database connection")), !pooled, `${pooled}: ${JSON.stringify(r.cases)}`);
          assert.ok((r.readiness?.["n-plus-one"] ?? 0) >= 2 && (r.readiness?.["connection-pooling"] ?? 0) >= 1, JSON.stringify(r.readiness));
        } finally { await api.stop(); }
      }
    } finally { await cleanup(); }
  });
}

test("query-load: the idle share is subtracted; SQLite and unknown databases skip", async () => {
  assert.deepEqual(net({ statements: 25, connections: 3, ms: 2000 }, { statements: 2, connections: 0, statementsPerSec: 1.5, connectionsPerSec: 0 }), { statements: 20, connections: 3 });
  assert.deepEqual(net({ statements: 1, connections: null, ms: 0 }, { statements: 2, connections: 0, statementsPerSec: 0, connectionsPerSec: 0 }), { statements: 0, connections: null });
  const r = await withDb(`file:${path.join(root, "x.db")}`, () => run(queryLoadPlugin, ctx({ noBackend: true, baseUrl: "http://127.0.0.1:9", routes: LIST_ROUTES })));
  assert.equal(r.status, "skipped");
  assert.match(r.reason!, /SQLite runs inside the app/);
});

// ─────────────────────────── migrations ───────────────────────────

const MIGRATION_PROJECTS: Record<string, Record<string, string>> = {
  knex: {
    "package.json": JSON.stringify({ dependencies: { knex: "3", pg: "8" } }),
    "migrations/20260101_users.js": "exports.up = (knex) => knex.schema.createTable('users', (t) => { t.increments(); });\nexports.down = (knex) => knex.schema.dropTable('users');",
    "migrations/20260201_orders.js": "exports.up = async (knex) => { await knex.schema.createTable('orders', (t) => { t.increments(); }); };\nexports.down = async () => { /* TODO */ };",
  },
  sequelize: {
    "package.json": JSON.stringify({ dependencies: { sequelize: "6", "sequelize-cli": "6" } }),
    "src/db.js": "const { Sequelize } = require('sequelize');\nconst sequelize = new Sequelize(process.env.DATABASE_URL);\nsequelize.sync({ alter: true });",
    "migrations/20260101-create-user.js": "module.exports = { up: async (q, S) => { await q.removeColumn('users', 'nickname'); }, down: async (q, S) => { await q.addColumn('users', 'nickname', S.STRING); } };",
  },
  typeorm: {
    "package.json": JSON.stringify({ dependencies: { typeorm: "0.3" } }),
    "src/data-source.ts": "import { DataSource } from 'typeorm';\nexport const ds = new DataSource({ type: 'postgres', synchronize: true });",
    "src/other.ts": "import { DataSource } from 'typeorm';\nexport const dev = new DataSource({ type: 'postgres', synchronize: process.env.NODE_ENV !== 'production' });",
  },
  prisma: {
    "package.json": JSON.stringify({ dependencies: { "@prisma/client": "6" }, devDependencies: { prisma: "6" }, scripts: { start: "prisma db push && node dist/main.js" } }),
    "prisma/schema.prisma": 'datasource db { provider = "postgresql" url = env("DATABASE_URL") }',
    "prisma/migrations/20260101_init/migration.sql": "CREATE TABLE users (id int);",
  },
  django: {
    "requirements.txt": "Django==5.1\n",
    "shop/migrations/0001_initial.py": "from django.db import migrations\nclass Migration(migrations.Migration):\n    operations = [migrations.CreateModel(name='User', fields=[])]",
    "shop/migrations/0002_fill.py": "from django.db import migrations\ndef fill(apps, schema_editor):\n    pass\nclass Migration(migrations.Migration):\n    operations = [migrations.RunPython(fill), migrations.RunSQL(\"UPDATE x SET y = 1\", reverse_sql=migrations.RunSQL.noop)]",
  },
  alembic: {
    "requirements.txt": "SQLAlchemy\nalembic\n",
    "alembic.ini": "[alembic]\n",
    "alembic/versions/a1_init.py": "def upgrade():\n    op.create_table('users')\n\ndef downgrade():\n    op.drop_table('users')\n",
    "alembic/versions/b2_drop.py": "def upgrade():\n    op.drop_column('users', 'nickname')\n\ndef downgrade():\n    pass\n",
  },
  laravel: {
    "composer.json": JSON.stringify({ require: { "laravel/framework": "^11" } }),
    "database/migrations/2026_01_01_000000_create_users_table.php": "<?php\nreturn new class extends Migration {\n  public function up(): void { Schema::create('users', function (Blueprint $t) { $t->id(); }); }\n  public function down(): void { Schema::dropIfExists('users'); }\n};",
    "database/migrations/2026_02_01_000000_add_points.php": "<?php\nreturn new class extends Migration {\n  public function up(): void { Schema::table('users', function (Blueprint $t) { $t->integer('points'); }); }\n};",
  },
  plain: { "package.json": JSON.stringify({ dependencies: { pg: "8", "drizzle-orm": "0.30" } }) },
  mongo: { "package.json": JSON.stringify({ dependencies: { mongoose: "8" } }) },
};

test("migrations in code: tools, start-up schema changes, rollbacks that are missing, empty or refuse, and dropped data", async () => {
  for (const [p, files] of Object.entries(MIGRATION_PROJECTS)) for (const [f, t] of Object.entries(files)) write(`mig/${p}/${f}`, t);
  const at = (p: string) => path.join(root, "mig", p);
  const summary = (p: string) => findMigrations(at(p)).migrations.map((m) => `${m.file} ${m.rollback}${m.destructive.length ? " destructive" : ""}`);
  assert.deepEqual(summary("knex"), ["migrations/20260101_users.js yes", "migrations/20260201_orders.js empty"]);
  assert.deepEqual(summary("sequelize"), ["migrations/20260101-create-user.js yes destructive"]);
  assert.deepEqual(summary("prisma"), ["prisma/migrations/20260101_init/migration.sql forward-only"]);
  assert.deepEqual(summary("django"), ["shop/migrations/0001_initial.py yes", "shop/migrations/0002_fill.py refuses"]);
  assert.deepEqual(summary("alembic"), ["alembic/versions/a1_init.py yes", "alembic/versions/b2_drop.py empty destructive"]);
  assert.deepEqual(summary("laravel"), ["database/migrations/2026_01_01_000000_create_users_table.php yes", "database/migrations/2026_02_01_000000_add_points.php missing"]);
  assert.deepEqual(findMigrations(at("typeorm")).startupSchema.map((s) => `${s.severity} ${s.file}:${s.line} ${s.what}`), ["high src/data-source.ts:2 TypeORM synchronize: true"]);
  assert.deepEqual(findMigrations(at("sequelize")).startupSchema.map((s) => s.what), ["sequelize.sync({ alter: true })"]);
  assert.deepEqual(findMigrations(at("prisma")).startupSchema.map((s) => s.what), ["scripts.start runs prisma db push"]);
  assert.deepEqual(roundTripCommands(findMigrations(at("laravel")).tools), { down: "php artisan migrate:rollback --step=1 --force", up: "php artisan migrate --force" });

  const r = async (p: string) => run(migrationsPlugin, ctx({ dir: at(p) }));
  assert.deepEqual(titles(await r("knex")), ["medium the latest migration can't be rolled back (its rollback is empty)"]);
  assert.deepEqual(titles(await r("alembic")), ["low alembic/versions/b2_drop.py drops data that no rollback brings back", "medium the latest migration can't be rolled back (its rollback is empty)"]);
  assert.deepEqual(titles(await r("django")), ["medium the latest migration can't be rolled back (it refuses)"]);
  assert.deepEqual(titles(await r("laravel")), ["medium the latest migration can't be rolled back (no rollback)"]);
  assert.deepEqual(titles(await r("prisma")), ["low prisma migrations have no rollback scripts", "medium the schema is changed at start-up: scripts.start runs prisma db push"]);
  assert.deepEqual(titles(await r("typeorm")), ["high the schema is changed at start-up: typeorm synchronize: true"]);
  assert.deepEqual(titles(await r("plain")), ["medium drizzle is used but there are no migrations"]);
  const mongo = await r("mongo");
  assert.equal(mongo.status, "skipped");
  const knex = await r("knex");
  assert.ok(knex.findings.every((f) => f.readiness?.length === 1));
  assert.ok(knex.cases!.some((c) => c.status === "skipped" && /drift and round trip not run/.test(c.name)));
});

/** A migration tool for the round trip: the latest migration creates t2; its rollback is good, does nothing, leaves something behind or fails */
const TOOL = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.VERIQ_MIGRATIONS_DB_URL.replace(/^file:/, ""));
const mode = process.env.ROLLBACK_MODE, step = process.argv[2];
if (step === "up") db.exec("CREATE TABLE IF NOT EXISTS t2 (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX IF NOT EXISTS t2_name ON t2 (name)");
if (step === "down") {
  if (mode === "fails") { console.error("Error: cannot drop t2: dependent objects (password=hunter22)"); process.exit(1); }
  if (mode === "good" || mode === "leftover") db.exec("DROP TABLE t2");
  if (mode === "leftover") db.exec("CREATE TABLE t2_backup (id INTEGER)");
}
if (step === "seed") db.exec("INSERT INTO t1 (id) VALUES (2)");`;

test("migrations round trip on a throwaway database: a good rollback passes; one that fails, does nothing or leaves something behind is found; output is redacted", async () => {
  write("trip/package.json", JSON.stringify({ dependencies: { knex: "3" } }));
  write("trip/migrations/001_t1.js", "exports.up = (k) => k.schema.createTable('t1', () => {});\nexports.down = (k) => k.schema.dropTable('t1');");
  write("trip/migrations/002_t2.js", "exports.up = (k) => k.schema.createTable('t2', () => {});\nexports.down = (k) => k.schema.dropTable('t2');");
  write("trip/tool.cjs", TOOL);
  const dbFile = path.join(root, "trip.db");
  const outcomes: Record<string, string[]> = {};
  for (const mode of ["good", "noop", "leftover", "fails"]) {
    fs.rmSync(dbFile, { force: true });
    const { DatabaseSync } = await import("node:sqlite");
    const d = new DatabaseSync(dbFile); d.exec("CREATE TABLE t1 (id INTEGER PRIMARY KEY); CREATE TABLE t2 (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX t2_name ON t2 (name)"); d.close();
    process.env.ROLLBACK_MODE = mode;
    const settings = { migrations: { rollback: { down: "node tool.cjs down", up: "node tool.cjs up" }, seed: "node tool.cjs seed" } };
    const res = await withDb(`file:${dbFile}`, () => run(migrationsPlugin, ctx({ dir: path.join(root, "trip"), settings, mutations: true })));
    outcomes[mode] = titles(res);
    if (mode === "good") {
      assert.ok(res.cases!.some((c) => c.name === "round trip: node tool.cjs down, then node tool.cjs up: schema restored" && c.status === "passed"), JSON.stringify(res.cases));
      const { DatabaseSync: D2 } = await import("node:sqlite");
      assert.equal((new D2(dbFile).prepare("SELECT COUNT(*) AS n FROM t1").get() as { n: number }).n, 1, "the seed ran again after the round trip");
    }
    if (mode === "fails") assert.ok(!JSON.stringify(res.findings).includes("hunter22"), "secrets in a command's output are redacted");
  }
  delete process.env.ROLLBACK_MODE;
  assert.deepEqual(outcomes, {
    good: [],
    noop: ["medium rolling back the latest migration changed nothing"],
    leftover: ["high rolling back and re-applying the latest migration changes the schema"],
    fails: ["high rolling back the latest migration fails"],
  });
  // Not on a database VeriQ may change: the round trip is not run
  const ro = await withDb(`file:${dbFile}`, () => run(migrationsPlugin, ctx({ dir: path.join(root, "trip"), settings: { migrations: { rollback: { down: "node tool.cjs down", up: "node tool.cjs up" } } } })));
  assert.ok(ro.cases!.some((c) => c.status === "skipped" && /set allowMutations and disposable/.test(c.name)), JSON.stringify(ro.cases));
  const remote = await withDb("postgres://u:p@db.example.com/app", () => run(migrationsPlugin, ctx({ dir: path.join(root, "trip"), mutations: true, settings: { migrations: { rollback: { down: "exit 1", up: "exit 1" } } } })));
  assert.ok(remote.cases!.some((c) => c.status === "skipped" && /not on this machine/.test(c.name)), JSON.stringify(remote.cases));
  await sleep(0);
});
