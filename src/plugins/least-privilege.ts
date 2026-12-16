/**
 * Each role can reach only what it needs (readiness "least-privilege"; api-auth, route-auth and
 * authz-matrix test the API's own roles).
 *
 * In the repository's infrastructure and automation files:
 *  - cloud permissions: IAM statements allowing every action ("*") on every resource, or every
 *    action of a service on every resource; AdministratorAccess/PowerUserAccess attached; GCP
 *    roles/owner or roles/editor granted; Azure Owner/Contributor assigned (Terraform,
 *    CloudFormation/SAM, Serverless Framework, JSON policy documents);
 *  - Kubernetes: bindings to cluster-admin, and roles with every verb on every resource;
 *  - GitHub Actions: permissions: write-all, workflows with no permissions block (the token may
 *    then write everywhere), and pull_request_target workflows that check out the pull
 *    request's code (it runs with write access and secrets);
 *  - containers whose final image runs as root.
 * In the database, when VeriQ reads one that is not a throwaway: whether the user it connects
 * with is an administrator (PostgreSQL superuser or role creator, MySQL global ALL/SUPER/GRANT,
 * SQL Server sysadmin, Oracle DBA, MongoDB root or any-database admin roles). With QA_DB_URL that
 * is VeriQ's own user, which should only read; with the app's DATABASE_URL, the app's.
 * Cloud console users, access keys and staff accounts outside the repository aren't read.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { configFiles, lineOf } from "../core/code-scan.js";
import { openDb, type DbConn } from "../core/db.js";
import { dbTarget, dbTargetSchema, isTarget } from "../core/db-target.js";
import { type CaseResult, type Finding, type QaPlugin, type Severity } from "../core/types.js";

export const leastPrivilegeSchema = z.object({
  database: dbTargetSchema.optional(),
  ignore: z.array(z.string().max(300)).max(100).default([]),
}).strict();

export interface Grant { file: string; line: number; severity: Severity; title: string; detail: string; fix: string }

const WILDCARD_FIX = "Grant only the actions the service calls on the resources it uses (for example s3:GetObject on arn:aws:s3:::bucket/uploads/*); IAM Access Analyzer can generate a policy from the role's recent activity.";

/** Over-broad grants in infrastructure and workflow files */
export function scanGrants(files: Array<{ rel: string; text: string }>): Grant[] {
  const out: Grant[] = [];
  const add = (f: { rel: string; text: string }, index: number, severity: Severity, title: string, detail: string, fix: string) => {
    const line = lineOf(f.text, index);
    if (!out.some((g) => g.file === f.rel && g.line === line)) out.push({ file: f.rel, line, severity, title, detail, fix });
  };
  for (const f of files) {
    const t = f.text, r = f.rel;
    // IAM statements: every action, or every action of one service, on every resource
    const statement = /(?:["']?Action["']?\s*[:=]\s*|\bactions\s*=\s*)(\[\s*)?["']([\w-]*:?\*)["']\s*\]?[\s\S]{0,300}?(?:["']?Resource["']?\s*[:=]\s*|\bresources\s*=\s*)(\[\s*)?["']\*["']/gi;
    for (const m of t.matchAll(statement)) {
      const all = m[2] === "*";
      if (/["']?Effect["']?\s*[:=]\s*["']Deny/i.test(t.slice(Math.max(0, m.index! - 200), m.index! + m[0].length))) continue;
      add(f, m.index!, all ? "high" : "medium", all ? `${r}: a policy allows every action on every resource` : `${r}: a policy allows ${m[2]} on every resource`,
        all ? "Action \"*\" with Resource \"*\" is administrator access: a leaked key or a bug in this service can read, change or delete anything in the account." : `Every ${m[2].split(":")[0]} action on every resource: the service can also delete or expose resources it never uses.`, WILDCARD_FIX);
    }
    for (const m of t.matchAll(/arn:aws:iam::aws:policy\/(AdministratorAccess|PowerUserAccess|IAMFullAccess)\b/g))
      add(f, m.index!, "high", `${r}: ${m[1]} is attached`, `The AWS managed ${m[1]} policy gives near-total control of the account to whatever assumes this role or user.`, WILDCARD_FIX);
    for (const m of t.matchAll(/["']?(roles\/owner|roles\/editor)["']?/g))
      if (/role\s*[:=]|members|member\s*=|google_project_iam|bindings/.test(t)) add(f, m.index!, "high", `${r}: ${m[1]} is granted`, `${m[1]} is a basic role that can change (and for owner, administer) almost everything in the project.`, "Grant predefined roles for the services used (roles/storage.objectViewer, roles/run.invoker, …) to a dedicated service account.");
    for (const m of t.matchAll(/role_definition_name\s*=\s*"(Owner|Contributor|User Access Administrator)"|roleDefinitionName:\s*'?(Owner|Contributor)'?/g))
      add(f, m.index!, "medium", `${r}: the ${m[1] ?? m[2]} role is assigned`, `${m[1] ?? m[2]} can manage every resource in its scope.`, "Assign a built-in role for the specific service (Storage Blob Data Reader, AcrPull, …) at the narrowest scope.");
    // Kubernetes
    if (/\.ya?ml$/.test(r)) {
      for (const m of t.matchAll(/^kind:\s*ClusterRoleBinding[\s\S]*?roleRef:[\s\S]*?name:\s*cluster-admin\b/gm))
        if (!/namespace:\s*kube-system/.test(m[0])) add(f, m.index!, "high", `${r}: a binding grants cluster-admin`, "cluster-admin can do anything in every namespace, including reading every secret.", "Bind a Role with only the verbs and resources the workload uses, in its own namespace.");
      for (const m of t.matchAll(/verbs:\s*\[\s*["']?\*["']?\s*\][\s\S]{0,200}?resources:\s*\[\s*["']?\*["']?\s*\]|resources:\s*\[\s*["']?\*["']?\s*\][\s\S]{0,200}?verbs:\s*\[\s*["']?\*["']?\s*\]/g))
        add(f, m.index!, "high", `${r}: a role allows every verb on every resource`, "verbs: [\"*\"] on resources: [\"*\"] is cluster administration under another name.", "List the verbs (get, list, watch…) and resources the workload uses.");
    }
    // GitHub Actions
    if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(r)) {
      const wa = /^\s*permissions:\s*write-all\b/m.exec(t);
      if (wa) add(f, wa.index, "medium", `${r}: the workflow's token can write everywhere`, "permissions: write-all lets every step (and every action it uses) push code, change releases and edit pull requests.", "Set permissions per job to what it needs, e.g. contents: read.");
      else if (!/^\s*permissions:/m.test(t)) add(f, 0, "low", `${r}: the workflow doesn't limit its token`, "Without a permissions block the token gets the repository's default, which is read and write in repositories created before February 2023 and in many organisations.", "Add permissions: { contents: read } at the top, and widen it per job only where needed.");
      if (/^on:[\s\S]*?\bpull_request_target\b/m.test(t) && /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(sha|ref)\s*\}\}/.test(t))
        add(f, t.search(/pull_request_target/), "high", `${r}: pull_request_target runs the pull request's code with write access`, "The workflow checks out the pull request's head under pull_request_target, so code from any fork runs with the repository's secrets and a write token.", "Use pull_request for anything that runs the PR's code; keep pull_request_target for steps that never execute it.");
    }
    // Containers that run as root
    if (/(^|\/)Dockerfile[^/]*$/.test(r)) {
      const last = t.split(/^FROM\s/m).pop() ?? "";
      if (!/^\s*USER\s+(?!root\b|0\b)\S+/m.test(last) && !/distroless.*nonroot|:nonroot\b/.test(t)) add(f, t.lastIndexOf("FROM"), "low", `${r}: the container runs as root`, "No USER in the final stage, so the app runs as root: a code-execution bug is root in the container, one step from the host.", "Add USER node (or a created user) after installing dependencies; use a distroless :nonroot image.");
    }
  }
  return out;
}

/** Whether the database user is an administrator, per engine */
export async function dbAdmin(conn: DbConn): Promise<{ admin: boolean; what: string } | null> {
  const row = async (sql: string) => (await conn.run({ sql })).rows[0] ?? null;
  try {
    if (conn.type === "postgres") { const r = await row("SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = current_user"); if (!r) return null;
      const what = [r.rolsuper && "superuser", r.rolcreaterole && "can create roles", r.rolbypassrls && "bypasses row security"].filter(Boolean).join(", "); return { admin: !!(r.rolsuper || r.rolcreaterole || r.rolbypassrls), what: what || "an ordinary role" }; }
    if (conn.type === "mysql") { const rows = (await conn.run({ sql: "SELECT PRIVILEGE_TYPE AS p, IS_GRANTABLE AS g FROM information_schema.USER_PRIVILEGES WHERE GRANTEE = CONCAT(CHAR(39), SUBSTRING_INDEX(CURRENT_USER(), '@', 1), CHAR(39), '@', CHAR(39), SUBSTRING_INDEX(CURRENT_USER(), '@', -1), CHAR(39))" })).rows;
      const p = new Set(rows.map((x) => String(x.p))); const strong = ["SUPER", "GRANT OPTION", "CREATE USER", "SHUTDOWN", "FILE", "DROP"].filter((x) => p.has(x));
      const grantable = rows.some((x) => x.g === "YES"); return { admin: strong.length > 0 || grantable || p.size > 20, what: strong.length || grantable ? `global ${[...strong, ...(grantable ? ["WITH GRANT OPTION"] : [])].join(", ")}` : `${p.size} global privilege(s)` }; }
    if (conn.type === "sqlserver") { const r = await row("SELECT IS_SRVROLEMEMBER('sysadmin') AS sa, IS_MEMBER('db_owner') AS owner"); return { admin: Number(r?.sa) === 1 || Number(r?.owner) === 1, what: Number(r?.sa) === 1 ? "sysadmin" : Number(r?.owner) === 1 ? "db_owner" : "an ordinary login" }; }
    if (conn.type === "oracle") { const r = await row("SELECT COUNT(*) AS n FROM user_role_privs WHERE granted_role IN ('DBA', 'IMP_FULL_DATABASE', 'DATAPUMP_IMP_FULL_DATABASE')"); return { admin: Number(r?.n) > 0, what: Number(r?.n) > 0 ? "DBA role" : "an ordinary user" }; }
    if (conn.type === "mongodb" && conn.command) {
      const s = await conn.command({ connectionStatus: 1 }) as { authInfo?: { authenticatedUserRoles?: Array<{ role: string }> } };
      const roles = (s.authInfo?.authenticatedUserRoles ?? []).map((r) => r.role);
      const strong = roles.filter((r) => /^(root|dbOwner|userAdmin|userAdminAnyDatabase|dbAdminAnyDatabase|readWriteAnyDatabase|clusterAdmin|__system)$/.test(r));
      return { admin: strong.length > 0 || !s.authInfo?.authenticatedUserRoles, what: strong.length ? strong.join(", ") : roles.length ? roles.join(", ") : "no authentication (anyone can connect)" };
    }
  } catch { return null; }
  return null;
}

export const leastPrivilegePlugin: QaPlugin = {
  name: "least-privilege",
  layer: "static",
  description: "No administrator-level grants in the repository's cloud, Kubernetes, GitHub Actions and container files, and no administrator database user",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = leastPrivilegeSchema.parse(ctx.config.pluginSettings?.["least-privilege"] ?? {});
    const files = configFiles(ctx.configDir, /\.(tf|json|ya?ml|bicep)$|(^|\/)Dockerfile[^/]*$/)
      .filter((f) => !s.ignore.some((p) => f.rel.startsWith(p)) && !/(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json|composer\.(json|lock)|pnpm-lock\.yaml|\.eslintrc[^/]*)$/.test(f.rel));
    const grants = scanGrants(files);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    for (const g of grants) findings.push({ plugin: "least-privilege", severity: g.severity, category: "security", confidence: "medium", target: `${g.file}:${g.line}`, key: g.title, readiness: ["least-privilege"], cwe: ["CWE-269"],
      title: g.title, detail: `${g.file} line ${g.line}. ${g.detail}`, remediation: g.fix });
    cases.push({ name: `grants in ${files.length} infrastructure and workflow file(s): ${grants.length} too broad`, status: grants.length ? "failed" : "passed", tags: ["readiness:least-privilege"] });

    // The database user, unless it is a throwaway database
    const target = dbTarget(ctx, s.database);
    if (isTarget(target) && process.env.QA_FRESH_DB !== "true") {
      let conn: DbConn | null = null;
      try {
        conn = await openDb(target.spec, ctx.config.target.timeoutMs);
        const a = await dbAdmin(conn);
        const veriqs = target.source === "QA_DB_URL" || !target.source.includes("this machine");
        if (a?.admin) findings.push({ plugin: "least-privilege", severity: veriqs ? "medium" : "high", category: "security", confidence: "high", target: target.source, key: "db-admin", readiness: ["least-privilege"], cwe: ["CWE-250"],
          title: veriqs ? "The database user VeriQ was given is an administrator" : "The app connects to the database as an administrator",
          detail: `${target.source}: the user is ${a.what}. ${veriqs ? "VeriQ only reads; an administrator's password in CI is a much bigger loss if it leaks." : "A SQL injection or a leaked connection string then reaches every database, every table and every user's password, and can drop them."}`,
          remediation: veriqs ? "Give VeriQ a user that can only read (GRANT SELECT / db_datareader / read role)." : "Connect as a user that owns only the app's schema (or has only SELECT/INSERT/UPDATE/DELETE on it); run migrations with a separate, stronger user." });
        if (a) cases.push({ name: `database user (${target.source}): ${a.what}`, status: a.admin ? "failed" : "passed", tags: ["readiness:least-privilege"] });
      } catch (e) { cases.push({ name: `database user not checked: ${(e as Error).message}`, status: "skipped" }); }
      finally { await conn?.close(); }
    }
    return { findings, cases };
  },
};
