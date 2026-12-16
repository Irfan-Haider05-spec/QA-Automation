/**
 * Passwords are stored only as slow, salted hashes (bcrypt, scrypt, Argon2, or PBKDF2 with enough
 * iterations). Two kinds of evidence, each reported on its own:
 *
 *  - The code (Node.js, Python, PHP): fast digests applied to a password (MD5/SHA with
 *    createHash, hashlib, md5()/sha1()/hash()), bcrypt below cost 10, PBKDF2 below the OWASP
 *    iteration counts, scrypt or Argon2 below their memory floors, and framework settings that
 *    pick a weak hasher (Django PASSWORD_HASHERS, passlib schemes, Laravel's bcrypt rounds,
 *    Flask-Bcrypt's log rounds, werkzeug's method).
 *  - The database, when VeriQ may read it (db-target.ts): up to 500 values of every password
 *    column (users.password, password_hash, encrypted_password, …; MongoDB fields too), each
 *    classified by its format: bcrypt and its cost, Argon2 and its memory and passes, scrypt,
 *    PBKDF2 and its iterations, crypt formats, unsalted hex or base64 digests, or plain text.
 *    Only the counts per format are reported; a value never leaves this process.
 *
 * Thresholds are OWASP's Password Storage Cheat Sheet: bcrypt cost 10, Argon2id 19 MiB with 2
 * passes (or an equivalent pairing), scrypt N = 2^15, PBKDF2-HMAC-SHA256 600 000 iterations
 * (SHA-1 1 300 000, SHA-512 210 000).
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles, matches, type CodeFile, type CodeLang } from "../core/code-scan.js";
import { openDb, type DbConn } from "../core/db.js";
import { limitedSelect, quoteIdent, readSchema, tableKey, tableRef, type DbSchema } from "../core/db-catalog.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin, type Severity } from "../core/types.js";

const READINESS = ["password-hashing"];
const PBKDF2_MIN: Record<string, number> = { sha1: 1_300_000, sha256: 600_000, sha512: 210_000 };
const PW_WORD = /pass(word|wd|phrase)|\bpwd\b|\bpass\b|\bpw\b/i;
const PASSWORD_FUNCTION = /\bfunction\s+\w*pass(word|wd)\w*\s*\(|\b\w*pass(word|wd)\w*\s*=\s*(async\s*)?(function\b|\([^)]*\)\s*(:\s*\w+\s*)?=>|\w+\s*=>)|\bdef\s+\w*pass(word|wd)\w*\s*\(/i;
export const PASSWORD_COLUMN = /^(user_?)?(pass(word|wd)?|pwd)(_?(hash|hashed|digest|enc|encrypted|crypt))?$|^(hashed|encrypted|enc)_?(pass(word|wd)?|pwd)$|^pass_?hash$/i;

export const passwordStorageSchema = z.object({
  /** Read the database too (default: when a database is available) */
  database: dbTargetSchema.optional(),
  /** Values read per password column (most recent rows are not preferred: any rows) */
  sampleSize: z.number().int().min(10).max(2000).default(500),
  /** Columns or fields to read besides the ones found by name: "users.secret_hash" */
  columns: z.array(z.string().regex(/^[\w.$-]+\.[\w$-]+$/)).max(50).default([]),
}).strict();

// ---------- the stored values ----------

export type Strength = "strong" | "weak" | "broken" | "plain" | "unknown";
export interface HashFormat { kind: string; strength: Strength; why?: string }

const argon = (m: number, t: number): Strength =>
  (m >= 47104) || (m >= 19456 && t >= 2) || (m >= 12288 && t >= 3) || (m >= 9216 && t >= 4) || (m >= 7168 && t >= 5) ? "strong" : "weak";
const pbkdf2 = (digest: string, iterations: number): HashFormat => {
  const min = PBKDF2_MIN[digest.toLowerCase()] ?? PBKDF2_MIN.sha256;
  return { kind: `PBKDF2-${digest.toUpperCase()}`, strength: iterations >= min ? "strong" : "weak", why: iterations >= min ? undefined : `${iterations.toLocaleString("en")} iterations (OWASP: ${min.toLocaleString("en")})` };
};

/** What a stored password value is (never returned or logged: only its kind) */
export function hashFormat(raw: string): HashFormat {
  const v = raw.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(?:bcrypt(?:_sha256)?\$)?\$2[abxy]?\$(\d{2})\$[./A-Za-z0-9]{53}$/.exec(v))) {
    const cost = Number(m[1]);
    return { kind: "bcrypt", strength: cost >= 10 ? "strong" : "weak", why: cost >= 10 ? undefined : `cost ${cost} (OWASP: 10 or more)` };
  }
  if ((m = /^(?:argon2\$)?\$argon2(id|i|d)\$(?:v=\d+\$)?m=(\d+),t=(\d+),p=(\d+)\$/.exec(v))) {
    const mem = Number(m[2]), t = Number(m[3]);
    const s = argon(mem, t);
    return { kind: `Argon2${m[1]}`, strength: s, why: s === "strong" ? undefined : `${Math.round(mem / 1024)} MiB, ${t} pass(es) (OWASP: 19 MiB with 2 passes or equivalent)` };
  }
  if ((m = /^\$scrypt\$ln=(\d+),r=(\d+),p=(\d+)\$/.exec(v)) || (m = /^scrypt:(\d+):(\d+):(\d+)\$/.exec(v))) {
    const n = /^\$scrypt/.test(v) ? 2 ** Number(m[1]) : Number(m[1]);
    return { kind: "scrypt", strength: n >= 32768 ? "strong" : "weak", why: n >= 32768 ? undefined : `N = ${n} (OWASP: 2^15 or more)` };
  }
  if (/^\$(7|y|gy)\$/.test(v)) return { kind: "scrypt/yescrypt", strength: "strong" };
  if ((m = /^pbkdf2_(sha1|sha256|sha512)\$(\d+)\$/.exec(v)) || (m = /^pbkdf2:(sha1|sha256|sha512):(\d+)\$/.exec(v))) return pbkdf2(m[1], Number(m[2]));
  if ((m = /^\$pbkdf2(?:-(sha256|sha512))?\$(\d+)\$/.exec(v))) return pbkdf2(m[1] ?? "sha1", Number(m[2]));
  if (/^\$1\$/.test(v)) return { kind: "MD5-crypt", strength: "broken", why: "MD5-based, fast to brute-force" };
  if ((m = /^\$(5|6)\$(?:rounds=(\d+)\$)?/.exec(v))) {
    const rounds = Number(m[2] ?? 5000);
    return { kind: m[1] === "5" ? "SHA256-crypt" : "SHA512-crypt", strength: "weak", why: `${rounds.toLocaleString("en")} rounds; prefer bcrypt, scrypt or Argon2` };
  }
  if (/^\$[PH]\$/.test(v)) return { kind: "phpass (WordPress portable)", strength: "weak", why: "MD5-based; WordPress 6.8+ uses bcrypt" };
  if (/^\$S\$/.test(v)) return { kind: "Drupal SHA-512", strength: "weak", why: "SHA-512 based; prefer bcrypt or Argon2" };
  if (/^(unsalted_)?(md5|sha1)\$|^crypt\$/.test(v)) return { kind: `Django ${v.split("$")[0]}`, strength: "broken", why: "a fast digest" };
  if (/^[a-f0-9]+$/i.test(v) && [32, 40, 56, 64, 96, 128].includes(v.length))
    return { kind: ({ 32: "MD5", 40: "SHA-1", 56: "SHA-224", 64: "SHA-256", 96: "SHA-384", 128: "SHA-512" } as Record<number, string>)[v.length] + " hex", strength: "broken", why: "a fast digest: billions of guesses per second on one GPU" };
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(v) && [24, 28, 44, 64, 88].includes(v.length) && /[0-9]/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v))
    return { kind: "base64 digest", strength: "broken", why: "the length of an MD5/SHA digest in base64" };
  // Short, or with spaces: nothing a hash function writes
  if (v.length < 20 || /\s/.test(v)) return { kind: "plain text", strength: "plain" };
  return { kind: "unrecognised format", strength: "unknown" };
}

// ---------- the code ----------

export interface CodeHit { file: string; line: number; severity: Severity; title: string; why: string }
interface Rule { langs: CodeLang[]; re: RegExp; check(m: RegExpExecArray, f: CodeFile, index: number): Omit<CodeHit, "file" | "line"> | null }

/** The statement a match starts (to the next ; or blank line, at most 300 characters) and the 3 lines before it */
function statementOf(f: CodeFile, index: number) {
  const rest = f.text.slice(index, index + 300);
  const end = rest.search(/;|\n\s*\n/);
  const before = f.text.slice(0, index).split("\n").slice(-4).join("\n");
  return { stmt: end < 0 ? rest : rest.slice(0, end), before };
}
const aboutPassword = (f: CodeFile, index: number) => {
  const { stmt, before } = statementOf(f, index);
  // Or inside a function named for passwords (hashPassword, def set_password)
  return PW_WORD.test(stmt) ? "statement" : PASSWORD_FUNCTION.test(before) ? "nearby" : null;
};
const fast = (algo: string) => ({ severity: "high" as Severity, title: `Password hashed with a fast digest (${algo.toUpperCase()})`,
  why: `${algo.toUpperCase()} is built to be fast, so a leaked hash table is cracked at billions of guesses per second.` });
const lowCost = (n: number) => (n < 10 ? { severity: "medium" as Severity, title: `bcrypt cost ${n} is below 10`, why: `Each step down halves the work an attacker needs; OWASP's minimum is 10.` } : null);
const fileUses = (f: CodeFile, re: RegExp) => re.test(f.text);

const RULES: Rule[] = [
  // Node.js
  { langs: ["js"], re: /\bcreate(Hash|Hmac)\(\s*['"`](md5|sha1|sha224|sha256|sha384|sha512|sha3-\d+|ripemd160)['"`]/i,
    check: (m, f, i) => (aboutPassword(f, i) ? fast(m[2]) : null) },
  { langs: ["js"], re: /\b(?:CryptoJS\.)?(MD5|SHA1|SHA256|SHA512|SHA3|md5|sha1|sha256|sha512)\s*\(\s*([^)]{0,120})\)/,
    check: (m, f, i) => (/require\(|import /.test(statementOf(f, i).before.split("\n").pop() ?? "") ? null : PW_WORD.test(m[2]) ? fast(m[1]) : null) },
  { langs: ["js"], re: /\bbcrypt\w*\.(?:hash|hashSync)\(\s*[^,()]+(?:\([^()]*\))?\s*,\s*(\d{1,2})\s*[,)]/, check: (m) => lowCost(Number(m[1])) },
  { langs: ["js", "py"], re: /\bgen_?[sS]alt(?:Sync)?\(\s*(?:rounds\s*=\s*)?(\d{1,2})\s*[,)]/, check: (m, f) => (fileUses(f, /bcrypt/i) ? lowCost(Number(m[1])) : null) },
  { langs: ["js"], re: /\b(?:salt_?rounds|SALT_ROUNDS|saltRounds|BCRYPT_ROUNDS|bcryptRounds|HASH_ROUNDS)\s*[=:]\s*(\d{1,2})\b/, check: (m, f) => (fileUses(f, /bcrypt/i) ? lowCost(Number(m[1])) : null) },
  { langs: ["js"], re: /\bpbkdf2(?:Sync)?\(\s*[^,]+,\s*[^,]+,\s*([\d_]+)\s*,\s*\d+\s*,\s*['"`](sha1|sha256|sha512)['"`]/i, check: (m) => pbkdf2Hit(m[2], Number(m[1].replace(/_/g, ""))) },
  { langs: ["js"], re: /\bscrypt(?:Sync)?\([^;]{0,200}?\b(?:N|cost)\s*:\s*(\d+|2\s*\*\*\s*\d+)/, check: (m) => scryptHit(m[1]) },
  { langs: ["js"], re: /\bmemoryCost\s*:\s*(\d+|2\s*\*\*\s*\d+)/, check: (m, f) => (fileUses(f, /argon2/i) ? argonHit(evalPow(m[1])) : null) },
  // Python
  { langs: ["py"], re: /\bhashlib\.(md5|sha1|sha224|sha256|sha384|sha512|sha3_\d+|blake2[bs])\(/, check: (m, f, i) => (aboutPassword(f, i) ? fast(m[1]) : null) },
  { langs: ["py"], re: /\bhashlib\.new\(\s*['"](\w+)['"]/, check: (m, f, i) => (aboutPassword(f, i) ? fast(m[1]) : null) },
  { langs: ["py"], re: /\bpbkdf2_hmac\(\s*['"](sha1|sha256|sha512)['"]\s*,[^,]+,[^,]+,\s*([\d_]+)/i, check: (m) => pbkdf2Hit(m[1], Number(m[2].replace(/_/g, ""))) },
  { langs: ["py"], re: /\bPASSWORD_HASHERS\s*=\s*[[(]\s*['"]([\w.]+)['"]/, check: (m) =>
    /MD5|SHA1|Unsalted|Crypt/i.test(m[1]) ? { severity: "high", title: `Django's first password hasher is ${m[1].split(".").pop()}`, why: "New passwords are stored with the first hasher in PASSWORD_HASHERS; this one is a fast digest." } : null },
  { langs: ["py"], re: /\bCryptContext\(\s*schemes\s*=\s*\[\s*['"](\w+)['"]/, check: (m) =>
    /^(plaintext|md5_crypt|hex_\w+|ldap_\w+|unix_disabled|des_crypt|bsdi_crypt|apr_md5_crypt|mysql\d*|postgres_md5|oracle\d+|msdcc\d?|nthash|lmhash)$/.test(m[1])
      ? { severity: m[1] === "plaintext" ? "critical" : "high", title: `passlib's default scheme is ${m[1]}`, why: "The first scheme of the CryptContext hashes every new password." } : null },
  { langs: ["py"], re: /\bbcrypt\.using\(\s*rounds\s*=\s*(\d{1,2})/, check: (m) => lowCost(Number(m[1])) },
  { langs: ["py"], re: /\bBCRYPT_LOG_ROUNDS\s*=\s*(\d{1,2})\b/, check: (m) => lowCost(Number(m[1])) },
  { langs: ["py"], re: /\bgenerate_password_hash\([^)]*method\s*=\s*['"]([\w:]+)['"]/, check: (m) => {
    const p = m[1].split(":");
    if (p[0] === "pbkdf2") return pbkdf2Hit(p[1] ?? "sha256", Number(p[2] ?? 600000));
    if (p[0] === "scrypt") return scryptHit(p[1] ?? "32768");
    return fast(p[0]);
  } },
  // PHP
  { langs: ["php"], re: /\b(md5|sha1|crc32)\s*\(([^;]{0,160})\)/i, check: (m) => (PW_WORD.test(m[2]) ? fast(m[1]) : null) },
  { langs: ["php"], re: /\bhash\(\s*['"](md5|sha1|sha256|sha384|sha512|whirlpool)['"]\s*,([^;]{0,160})\)/i, check: (m) => (PW_WORD.test(m[2]) ? fast(m[1]) : null) },
  { langs: ["php"], re: /\bpassword_hash\([^;]{0,200}['"]cost['"]\s*=>\s*(\d{1,2})/, check: (m) => lowCost(Number(m[1])) },
  { langs: ["php"], re: /['"]rounds['"]\s*=>\s*(?:env\(\s*['"]BCRYPT_ROUNDS['"]\s*,\s*)?(\d{1,2})\b/, check: (m, f) => (f.rel.endsWith("config/hashing.php") ? lowCost(Number(m[1])) : null) },
  { langs: ["php"], re: /['"]memory['"]\s*=>\s*(\d+)/, check: (m, f) => (f.rel.endsWith("config/hashing.php") ? argonHit(Number(m[1])) : null) },
  { langs: ["php"], re: /['"]driver['"]\s*=>\s*(?:env\(\s*['"]HASH_DRIVER['"]\s*,\s*)?['"](\w+)['"]/, check: (m, f) =>
    f.rel.endsWith("config/hashing.php") && !/^(bcrypt|argon|argon2id)$/.test(m[1]) ? { severity: "high", title: `Laravel hashes passwords with the ${m[1]} driver`, why: "Only bcrypt, argon and argon2id are password hashers." } : null },
];
function evalPow(s: string) { const p = /^2\s*\*\*\s*(\d+)$/.exec(s.trim()); return p ? 2 ** Number(p[1]) : Number(s); }
function pbkdf2Hit(digest: string, iterations: number): Omit<CodeHit, "file" | "line"> | null {
  const min = PBKDF2_MIN[digest.toLowerCase()] ?? PBKDF2_MIN.sha256;
  if (!Number.isFinite(iterations) || iterations >= min) return null;
  return { severity: iterations < min / 10 ? "medium" : "low", title: `PBKDF2-${digest.toUpperCase()} with ${iterations.toLocaleString("en")} iterations`,
    why: `OWASP recommends ${min.toLocaleString("en")} for PBKDF2-HMAC-${digest.toUpperCase()}; fewer iterations make each guess cheaper.` };
}
function scryptHit(n: string): Omit<CodeHit, "file" | "line"> | null {
  const v = evalPow(n);
  return Number.isFinite(v) && v < 32768 ? { severity: v < 16384 ? "medium" : "low", title: `scrypt cost N = ${v}`, why: "OWASP's floor is N = 2^15 (32768) with r = 8 and p = 3, or 2^17 with p = 1." } : null;
}
function argonHit(kib: number): Omit<CodeHit, "file" | "line"> | null {
  return Number.isFinite(kib) && kib < 19456 ? { severity: kib < 7168 ? "medium" : "low", title: `Argon2 memory ${Math.round(kib / 1024)} MiB`, why: "OWASP's floor is 19 MiB with 2 passes (or 46 MiB with 1)." } : null;
}

const HASHER_USE = /\bbcrypt|\bargon2|\bscrypt|\bpassword_hash\(|Hash::make|\bmake_password\(|generate_password_hash|CryptContext|pbkdf2|PASSWORD_HASHERS|set_password\(|password_verify\(|check_password_hash/i;

/** Weak password handling in the code; `uses` says whether any password hasher appears at all */
export function scanCode(files: CodeFile[]): { hits: CodeHit[]; uses: number } {
  const hits: CodeHit[] = [];
  let uses = 0;
  for (const f of files) {
    if (HASHER_USE.test(f.text)) uses++;
    for (const r of RULES) {
      if (!r.langs.includes(f.lang)) continue;
      for (const { m, line } of matches(f, r.re)) {
        const hit = r.check(m, f, m.index);
        if (hit && !hits.some((h) => h.file === f.rel && h.line === line)) hits.push({ ...hit, file: f.rel, line });
      }
    }
  }
  return { hits, uses };
}

// ---------- the database ----------

interface Column { label: string; values: () => Promise<string[]> }

/** Password columns (or MongoDB fields) found by name, and any configured ones */
export function passwordColumns(conn: DbConn, schema: DbSchema, extra: string[], sampleSize: number): Column[] {
  const type = conn.type;
  const wanted = new Map<string, { table: string; column: string }>();
  for (const c of schema.columns) {
    if (!PASSWORD_COLUMN.test(c.name)) continue;
    if (type !== "mongodb" && !/char|text|string|clob|blob|binary/.test(c.type)) continue;
    if (type === "mongodb" && c.type !== "string") continue;
    wanted.set(`${c.table}.${c.name}`.toLowerCase(), { table: c.table, column: c.name });
  }
  for (const e of extra) { const i = e.lastIndexOf("."); wanted.set(e.toLowerCase(), { table: e.slice(0, i), column: e.slice(i + 1) }); }
  return [...wanted.values()].map(({ table, column }) => ({
    label: `${table}.${column}`,
    values: async () => {
      if (type === "mongodb") {
        const r = await conn.run({ collection: table, pipeline: [{ $match: { [column]: { $type: "string" } } }, { $limit: sampleSize }, { $project: { _id: 0, v: `$${column}` } }] });
        return r.rows.map((x) => String(x.v));
      }
      const t = schema.tables.find((x) => tableKey(type, x) === table);
      const from = t ? tableRef(type, t) : quoteIdent(type, table);
      const col = quoteIdent(type, column);
      const r = await conn.run({ sql: limitedSelect(type, `${col} AS v`, from, `${col} IS NOT NULL`, sampleSize) });
      return r.rows.map((x) => (x.v == null ? "" : String(x.v))).filter((v) => v !== "" && !v.startsWith("[binary"));
    },
  }));
}

const RANK: Record<Strength, number> = { plain: 0, broken: 1, weak: 2, unknown: 3, strong: 4 };

export const passwordStoragePlugin: QaPlugin = {
  name: "password-storage",
  layer: "static",
  description: "Passwords are stored only as slow salted hashes: weak hashing in Node.js, Python and PHP code, and the stored format of every password column",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const c = passwordStorageSchema.parse(ctx.config.pluginSettings?.["password-storage"] ?? {});
    const findings: Finding[] = [], cases: CaseResult[] = [], warnings: string[] = [];
    const stats: Record<string, number> = {};

    // The code
    let codeChecked = false;
    if (!ctx.config.backend.none) {
      const files = codeFiles(ctx.config.backend.dir, warnings);
      const { hits, uses } = scanCode(files);
      stats["source files read"] = files.length;
      if (hits.length || uses) {
        codeChecked = true;
        for (const h of hits) findings.push({
          plugin: "password-storage", severity: h.severity, category: "security", target: `${h.file}:${h.line}`, key: `${h.file}:${h.line}:${h.title}`, title: h.title,
          detail: `${h.file} line ${h.line}: ${h.why}`, readiness: READINESS, cwe: ["CWE-916"], owasp: ["A02:2021"], confidence: "medium",
          remediation: "Hash passwords with Argon2id, scrypt or bcrypt (cost 10 or more) through the framework's own hasher (bcrypt/argon2 packages, password_hash(PASSWORD_DEFAULT), Django's default PBKDF2/Argon2). Rehash on the next login: verify with the old scheme, then store the new hash.",
        });
        cases.push({ name: `code: ${files.length} file(s), ${uses} using a password hasher${hits.length ? `, ${hits.length} weak use(s)` : ""}`, status: hits.length ? "failed" : "passed", tags: ["readiness:password-hashing"] });
      }
    }

    // The database
    let dbReason: string | null = null;
    const target = dbTarget(ctx, c.database);
    if (!isTarget(target)) dbReason = target.reason;
    else {
      let conn: DbConn | null = null;
      try {
        conn = await openDb(target.spec, ctx.config.target.timeoutMs);
        const schema = await readSchema(conn);
        const columns = passwordColumns(conn, schema, c.columns, c.sampleSize);
        if (!columns.length) dbReason = `no password column in the ${schema.tables.length} table(s) of the database (${target.source})`;
        for (const col of columns) {
          let values: string[];
          try { values = await col.values(); }
          catch (e) { warnings.push(`${col.label} could not be read: ${(e as Error).message}`); continue; }
          if (!values.length) { cases.push({ name: `${col.label}: empty`, status: "skipped" }); continue; }
          const byKind = new Map<string, { f: HashFormat; n: number }>();
          for (const v of values) {
            const f = hashFormat(v);
            const k = `${f.kind}|${f.why ?? ""}`;
            byKind.set(k, { f, n: (byKind.get(k)?.n ?? 0) + 1 });
          }
          const kinds = [...byKind.values()].sort((a, b) => RANK[a.f.strength] - RANK[b.f.strength] || b.n - a.n);
          const summary = kinds.map((k) => `${k.n} ${k.f.kind}${k.f.why ? ` (${k.f.why})` : ""}`).join(", ");
          const bad = kinds.filter((k) => k.f.strength === "plain" || k.f.strength === "broken" || k.f.strength === "weak");
          stats[`${col.label} values read`] = values.length;
          for (const k of bad) {
            const sev: Severity = k.f.strength === "plain" ? "critical" : k.f.strength === "broken" ? "high" : "medium";
            findings.push({
              plugin: "password-storage", severity: sev, category: "security", target: col.label, key: `${col.label}:${k.f.kind}`,
              title: k.f.strength === "plain" ? `${col.label}: passwords stored as plain text` : `${col.label}: passwords stored as ${k.f.kind}`,
              detail: `${k.n} of ${values.length} value(s) read from ${col.label} ${k.f.strength === "plain" ? "look like the password itself, not a hash" : `are ${k.f.kind}${k.f.why ? `: ${k.f.why}` : ""}`}. All values: ${summary}. The values themselves were not kept.`,
              readiness: READINESS, cwe: [k.f.strength === "plain" ? "CWE-256" : "CWE-916"], owasp: ["A02:2021"], confidence: k.f.strength === "plain" ? "medium" : "high",
              remediation: k.f.strength === "plain"
                ? "Hash every stored password now (with Argon2id, scrypt or bcrypt), and treat the plain values as leaked: ask those users to set a new password."
                : "Store new hashes with Argon2id, scrypt or bcrypt (cost 10+). Upgrade the old ones at the next login (verify with the old scheme, store the new hash), or wrap them now (bcrypt of the old hash) and unwrap at login.",
            });
          }
          cases.push({ name: `${col.label}: ${values.length} value(s) — ${summary}`, status: bad.length ? "failed" : "passed", tags: ["readiness:password-hashing"] });
        }
      } catch (e) { dbReason = `the database (${target.source}) could not be read: ${(e as Error).message}`; }
      finally { await conn?.close(); }
    }
    if (dbReason) cases.push({ name: `database not checked: ${dbReason}`, status: "skipped" });
    if (!codeChecked && !cases.some((x) => x.status !== "skipped"))
      throw new SkipError(`No password hashing found in the code${ctx.config.backend.none ? " (no backend source)" : ""}, and ${dbReason ?? "no password column was read"}`);
    for (const w of warnings.slice(0, 5)) ctx.log.warn(`password-storage: ${w}`);
    return { findings, cases, stats };
  },
};
