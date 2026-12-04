/**
 * GitHub App client for "Connect GitHub repo".
 *
 * Auth: the App signs a short JWT with its private key (RS256, node:crypto) and trades it for
 * a one-hour installation token per installation (cached). A user's link of an installation is
 * proven with their own OAuth code: only installations their GitHub account can access are
 * returned, so nobody can attach someone else's repositories to an organization.
 *
 * Setup: VeriQ writes the CI secret (encrypted with the repository's public key, as GitHub
 * requires: a libsodium sealed box), the variables, then the workflow and config files on a new
 * branch, and opens a pull request into the team's staging branch (the default branch only when
 * the repository has no such branch). Files that already exist on that branch are never
 * overwritten. Tokens, keys and secret values are never logged or put in error messages.
 */
import crypto from "node:crypto";
import sodium from "libsodium-wrappers";
import type { Config } from "../config.js";
import { safeEqualHex } from "./crypto.js";

export interface GitHubInstallation { id: number; account: string; accountType: "User" | "Organization" }
export interface GitHubRepo { fullName: string; private: boolean; defaultBranch: string; archived: boolean }
export interface SetupFile { path: string; content: string }
export interface SetupRequest {
  installationId: number;
  repo: string;
  files: SetupFile[];
  secrets: Record<string, string>;
  variables: Record<string, string>;
  title: string;
  /** The pull request text, written once the branch it opens into is known */
  body: (base: SetupBase) => string;
  commitMessage: string;
  /** Open the pull request into this branch when the repository has it (else the default branch) */
  baseBranch?: string;
  /** Fail instead of falling back to the default branch when `baseBranch` is missing */
  baseRequired?: boolean;
}
export interface SetupBase { branch: string; defaultBranch: string }
export interface SetupResult { pullRequestUrl: string | null; branch: string | null; baseBranch: string; added: string[]; skipped: string[] }

export interface GitHubApp {
  slug: string;
  installUrl(state: string): string;
  authorizeUrl(state: string): string;
  /** Installations of this App that the GitHub user who signed in with `code` can access */
  userInstallations(code: string): Promise<GitHubInstallation[]>;
  repositories(installationId: number): Promise<GitHubRepo[]>;
  /** The repository, if the installation can reach it (else GitHubError 404) */
  repository(installationId: number, repo: string): Promise<GitHubRepo>;
  setUp(req: SetupRequest): Promise<SetupResult>;
}

/** A failed GitHub call. `message` is safe to show: no tokens, keys or request bodies. */
export class GitHubError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const PAGE = 100;

/** GitHub's webhook signature header: "sha256=<hex HMAC of the raw body>" */
export function verifyWebhookSignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header || !/^sha256=[a-f0-9]{64}$/.test(header)) return false;
  return safeEqualHex(header.slice(7), crypto.createHmac("sha256", secret).update(body).digest("hex"));
}

/** Encrypt a value for an Actions secret with the repository's public key (base64 sealed box). */
export async function sealSecret(publicKeyBase64: string, value: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  return sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(value), key), sodium.base64_variants.ORIGINAL);
}

const segments = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** undefined when the App isn't configured (the feature is off). */
export function githubApp(config: Config, fetchImpl: typeof fetch = fetch): GitHubApp | undefined {
  if (!config.GITHUB_APP_ID) return;
  const appId = config.GITHUB_APP_ID, slug = config.GITHUB_APP_SLUG!, clientId = config.GITHUB_APP_CLIENT_ID!, clientSecret = config.GITHUB_APP_CLIENT_SECRET!;
  const privateKey = crypto.createPrivateKey(Buffer.from(config.GITHUB_APP_PRIVATE_KEY_BASE64!, "base64").toString("utf8"));
  const api = config.GITHUB_API_URL, web = config.GITHUB_URL;
  const tokens = new Map<number, { token: string; until: number }>();

  function appJwt() {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
    return `${unsigned}.${crypto.sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
  }

  async function call<T = any>(method: string, url: string, token: string | null, body?: unknown, allow: number[] = []): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "VeriQ",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GitHubError(502, "GitHub could not be reached. Try again in a moment.");
    }
    const text = await res.text();
    let data: any = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
    if (!res.ok && !allow.includes(res.status)) {
      const why = typeof data?.message === "string" ? `: ${data.message.slice(0, 200)}` : "";
      const where = new URL(url).pathname.replace(/^\/api\/v3/, "");
      throw new GitHubError(res.status, `GitHub ${method} ${where} failed (${res.status})${why}`);
    }
    return { status: res.status, data };
  }

  async function installationToken(id: number): Promise<string> {
    const now = Date.now();
    for (const [k, v] of tokens) if (v.until <= now) tokens.delete(k);
    const hit = tokens.get(id);
    if (hit) return hit.token;
    const { data } = await call<{ token: string; expires_at: string }>("POST", `${api}/app/installations/${id}/access_tokens`, appJwt());
    if (typeof data?.token !== "string") throw new GitHubError(502, "GitHub did not return an installation token");
    // Refresh 5 minutes before GitHub's one-hour expiry
    tokens.set(id, { token: data.token, until: Math.min(Date.parse(data.expires_at) || now + 3_600_000, now + 3_600_000) - 300_000 });
    return data.token;
  }

  const toRepo = (r: any): GitHubRepo => ({ fullName: r.full_name, private: !!r.private, defaultBranch: r.default_branch, archived: !!r.archived });

  async function repository(installationId: number, repo: string): Promise<GitHubRepo> {
    if (!REPO_RE.test(repo)) throw new GitHubError(400, "Repository must look like owner/name");
    const t = await installationToken(installationId);
    const r = await call("GET", `${api}/repos/${segments(repo)}`, t, undefined, [404]);
    if (r.status === 404) throw new GitHubError(404, `Repository ${repo} was not found, or isn't shared with this VeriQ installation`);
    return toRepo(r.data);
  }

  return {
    slug,
    installUrl: (state) => `${web}/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`,
    authorizeUrl: (state) => `${web}/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=${encodeURIComponent(state)}`,

    async userInstallations(code) {
      const { data } = await call("POST", `${web}/login/oauth/access_token`, null, { client_id: clientId, client_secret: clientSecret, code });
      if (typeof data?.access_token !== "string") throw new GitHubError(401, "GitHub sign-in could not be verified. Start again.");
      const out: GitHubInstallation[] = [];
      for (let page = 1; page <= 5; page++) {
        const { data: d } = await call("GET", `${api}/user/installations?per_page=${PAGE}&page=${page}`, data.access_token);
        const list: any[] = Array.isArray(d?.installations) ? d.installations : [];
        for (const i of list) {
          if (i.app_id !== undefined && String(i.app_id) !== appId) continue;
          if (!Number.isSafeInteger(i.id) || typeof i.account?.login !== "string") continue;
          out.push({ id: i.id, account: i.account.login, accountType: i.account.type === "Organization" ? "Organization" : "User" });
        }
        if (list.length < PAGE) break;
      }
      return out;
    },

    async repositories(installationId) {
      const t = await installationToken(installationId);
      const out: GitHubRepo[] = [];
      for (let page = 1; page <= 10; page++) {
        const { data } = await call("GET", `${api}/installation/repositories?per_page=${PAGE}&page=${page}`, t);
        const list: any[] = Array.isArray(data?.repositories) ? data.repositories : [];
        out.push(...list.map(toRepo));
        if (list.length < PAGE) break;
      }
      return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
    },

    repository,

    async setUp(req) {
      const repo = await repository(req.installationId, req.repo);
      if (repo.archived) throw new GitHubError(409, `${req.repo} is archived on GitHub`);
      const t = await installationToken(req.installationId);
      const base = `${api}/repos/${segments(req.repo)}`;

      // 0. The branch the files go into: the team's staging branch when it exists, so
      //    production (the default branch) only gets them through the team's own release
      const headOf = async (branch: string) => {
        const r = await call("GET", `${base}/git/ref/heads/${segments(branch)}`, t, undefined, [404]);
        if (r.status === 404) return null;
        const sha = r.data?.object?.sha;
        if (typeof sha !== "string") throw new GitHubError(502, `GitHub did not return the commit of ${branch}`);
        return sha;
      };
      let baseBranch = repo.defaultBranch, baseSha: string | null = null;
      if (req.baseBranch && req.baseBranch !== repo.defaultBranch) {
        baseSha = await headOf(req.baseBranch);
        if (baseSha) baseBranch = req.baseBranch;
        else if (req.baseRequired) throw new GitHubError(400, `${req.repo} has no branch named "${req.baseBranch}". Enter the branch that deploys to staging`);
      }

      // 1. CI secret and variables first, so the pull request's own run can already report
      const secretNames = Object.keys(req.secrets);
      if (secretNames.length) {
        const { data: pk } = await call<{ key: string; key_id: string }>("GET", `${base}/actions/secrets/public-key`, t);
        for (const name of secretNames) {
          await call("PUT", `${base}/actions/secrets/${encodeURIComponent(name)}`, t, { encrypted_value: await sealSecret(pk.key, req.secrets[name]), key_id: pk.key_id }, [201, 204]);
        }
      }
      for (const [name, value] of Object.entries(req.variables)) {
        const r = await call("POST", `${base}/actions/variables`, t, { name, value }, [201, 409]);
        if (r.status === 409) await call("PATCH", `${base}/actions/variables/${encodeURIComponent(name)}`, t, { name, value }, [204]);
      }

      // 2. Only files the base branch doesn't have yet: never overwrite the team's own
      const missing: SetupFile[] = [], skipped: string[] = [];
      for (const f of req.files) {
        const r = await call("GET", `${base}/contents/${segments(f.path)}?ref=${encodeURIComponent(baseBranch)}`, t, undefined, [404]);
        if (r.status === 404) missing.push(f); else skipped.push(f.path);
      }
      if (!missing.length) return { pullRequestUrl: null, branch: null, baseBranch, added: [], skipped };

      // 3. A new branch from the base branch, the files, and the pull request into it
      const sha = baseSha ?? await headOf(baseBranch);
      if (!sha) throw new GitHubError(502, `GitHub did not return the commit of ${baseBranch}`);
      let branch = "veriq/setup";
      for (let attempt = 0; ; attempt++) {
        const r = await call("POST", `${base}/git/refs`, t, { ref: `refs/heads/${branch}`, sha }, [422]);
        if (r.status !== 422) break;
        if (attempt >= 4) throw new GitHubError(409, "Could not create a branch for the setup pull request");
        branch = `veriq/setup-${crypto.randomBytes(3).toString("hex")}`;
      }
      for (const f of missing) {
        await call("PUT", `${base}/contents/${segments(f.path)}`, t, { message: req.commitMessage, content: Buffer.from(f.content, "utf8").toString("base64"), branch });
      }
      const body = req.body({ branch: baseBranch, defaultBranch: repo.defaultBranch });
      const { data: pr } = await call("POST", `${base}/pulls`, t, { title: req.title, head: branch, base: baseBranch, body });
      return { pullRequestUrl: typeof pr?.html_url === "string" ? pr.html_url : null, branch, baseBranch, added: missing.map((f) => f.path), skipped };
    },
  };
}
