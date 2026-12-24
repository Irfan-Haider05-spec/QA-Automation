/**
 * The setup wizard: what VeriQ keeps while a project is being set up, and what it can suggest
 * from the repository so nobody has to type it (the staging branch, the roles, the name of each
 * app and test account, the deploy checks to wait for). Suggestions are shown and can be changed.
 */
import type { DetectedApp, FileSource } from "./detect.js";

/** An app the project tests. Its environment is filled in once its address is saved. */
export interface SetupApp {
  dir: string;
  /** Short name: "admin" for admin-dashboard-frontend */
  name: string;
  framework: string;
  loginPath?: string;
  /** APIs: the path that says the server is up */
  healthPath?: string;
  /** Frontends: the folder the host serves as it is, where the domain's proof can go */
  publicDir?: string;
  /** Roles found in its code, offered for its test accounts */
  roles: string[];
  environmentId?: string;
}

/** Kept on the project from the first step on, so an unfinished setup can be continued */
export interface ProjectSetup {
  installationId: number;
  repo: string;
  branch: string;
  apps: SetupApp[];
  deployChecks?: string;
}

const STAGING = ["staging", "stage", "stg", "uat", "preprod", "pre-production", "qa", "test", "testing", "develop", "development", "dev"];
/** The branch that most likely deploys to staging */
export function suggestBranch(branches: string[], defaultBranch: string): string {
  for (const name of STAGING) {
    const hit = branches.find((b) => b.toLowerCase() === name);
    if (hit) return hit;
  }
  return defaultBranch;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const PLAIN = new Set(["dashboard", "frontend", "front", "end", "backend", "back", "web", "website", "webapp", "app", "apps", "client", "ui", "panel", "portal", "code", "server", "api", "service", "packages", "src"]);
const unique = (base: string, taken: string[]) => {
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base}-${n}`;
  return name;
};

/** What to call the app in a folder: the words that tell it apart, or the last folder's name */
export function appName(dir: string, taken: string[] = []): string {
  const last = dir === "." ? "app" : slug(dir.split("/").pop()!);
  const words = last.split("-").filter((w) => w && !PLAIN.has(w));
  return unique((words.join("-") || last || "app").slice(0, 30).replace(/-+$/, ""), taken);
}

/** A test account's name from its role: "Business Owner" → "business-owner" */
export function accountName(role: string, taken: string[] = []): string {
  const base = slug(role).replace(/^[^a-z]+/, "").slice(0, 30).replace(/-+$/, "");
  return unique(base || "user", taken);
}

/** Cloudflare posts "Workers Builds: <worker>" on each commit it builds; other hosts' names vary */
export function suggestDeployChecks(paths: string[], dirs: string[]): string | undefined {
  const all = dirs.every((d) => ["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some((f) => paths.includes(d === "." ? f : `${d}/${f}`)));
  return dirs.length && all ? "Workers Builds*" : undefined;
}

/** The folder a web app's host serves as it is, when the repository has it */
export function publicDirOf(paths: string[], app: Pick<DetectedApp, "dir" | "framework" | "kind">): string | undefined {
  if (app.kind !== "frontend") return;
  const dir = `${app.dir === "." ? "" : `${app.dir}/`}${app.framework === "SvelteKit" ? "static" : "public"}`;
  return paths.some((p) => p.startsWith(`${dir}/`)) ? dir : undefined;
}
export const VERIFICATION_FILE = ".well-known/qa-verification.txt";

// ─── Roles ───────────────────────────────────────────────────────────────────

const ROLE_FILES = /\.(t|j)sx?$|\.prisma$|\.py$|\.php$/;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.next|coverage|tests?|__tests__|migrations|public|assets)(\/|$)|\.(test|spec|d)\.\w+$/;
const MAX_ROLE_FILES = 12, MAX_ROLES = 10;
/** A name in quotes, or the members of an enum that has no values */
const quoted = (s: string) => [...s.matchAll(/["'`]([^"'`\n]{2,40})["'`]/g)].map((m) => m[1]);
const members = (s: string) => {
  const body = s.replace(/\/\/.*|\/\*[\s\S]*?\*\/|@@?map\([^)]*\)/g, "");
  return quoted(body).length ? quoted(body) : body.split(/[,\n]/).map((x) => x.trim().split(/[\s=@]/)[0]);
};
const ROLE_LISTS: Array<[RegExp, (s: string) => string[]]> = [
  [/\benum\s+\w*Roles?\w*\s*(?::\s*string\s*)?\{([^}]{1,600})\}/gi, members],
  [/\b(?:const|let|var)\s+\w*roles?\w*\s*(?::[^=;\n]*)?=\s*(?:Object\.freeze\(\s*)?(?:new Set\(\s*)?[[{]([^\]}]{1,600})[\]}]/gi, quoted],
  [/\brole\w*\s*:\s*\{[^{}]{0,200}?enum\s*:\s*\[([^\]]{1,400})\]/gi, quoted],
  [/\brole\w*\s*:\s*(?:z\.)?enum\(\s*\[([^\]]{1,400})\]/gi, quoted],
  [/\bclass\s+\w*Role\w*\([^)]*(?:Enum|Choices)[^)]*\):\s*\n((?:[ \t]+[^\n]*\n?){1,20})/g, (s) => [...s.matchAll(/^\s+\w+\s*=\s*["']([^"'\n]{2,40})["']/gm)].map((m) => m[1])],
];
/** Quoted words near "role" that name something else: ARIA roles, HTTP words, field names, events (ROLE_CREATED) */
const NOT_A_ROLE = /^(button|dialog|alert|status|list|listbox|option|menu|menuitem|tab|tabpanel|img|link|row|cell|grid|group|search|switch|checkbox|radio|none|presentation|navigation|main|form|string|number|object|array|value|label|name|id|key|title|type|role|roles|all|any|true|false|null|undefined|read|write|system|assistant)$|_(created|updated|deleted|removed|changed|assigned)$/i;

/** The roles the code names, in the order found; empty when it names none VeriQ recognises */
export async function detectRoles(src: FileSource, dir = "."): Promise<string[]> {
  const inside = (p: string) => dir === "." || p.startsWith(`${dir}/`);
  const weight = (p: string) => (/role/i.test(p.split("/").pop()!) ? 0 : /schema\.prisma$/.test(p) ? 1 : /(user|account|admin|auth|permission)[\w.-]*$/i.test(p.split("/").pop()!) ? 2 : /(constant|enum|config|type)/i.test(p) ? 3 : 9);
  const files = src.paths.filter((p) => ROLE_FILES.test(p) && !SKIP.test(p) && inside(p) && weight(p) < 9)
    .sort((a, b) => weight(a) - weight(b) || a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, MAX_ROLE_FILES);
  const roles: string[] = [];
  for (const text of await Promise.all(files.map(async (f) => (await src.read(f)) ?? ""))) {
    for (const [re, names] of ROLE_LISTS) for (const m of text.matchAll(re)) for (const raw of names(m[1])) {
      const role = raw.trim();
      if (!/^[A-Za-z][\w -]{1,39}$/.test(role) || NOT_A_ROLE.test(role) || roles.some((r) => r.toLowerCase() === role.toLowerCase())) continue;
      roles.push(role);
      if (roles.length >= MAX_ROLES) return roles;
    }
  }
  return roles;
}
