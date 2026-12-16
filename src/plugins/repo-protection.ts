/**
 * The main branch can't be pushed to directly or force-pushed (readiness "branch-protection"), and
 * changes reach it only through a reviewed pull request (readiness "code-review").
 *
 * Read from GitHub with the token of the run: in GitHub Actions the workflow's own token
 * (QA_GITHUB_TOKEN, passed by VeriQ's action; it needs contents: read and pull-requests: read),
 * elsewhere QA_GITHUB_TOKEN or GITHUB_TOKEN. No GitHub App permission is added.
 *
 * Settings:
 *  - the rules that apply to the default branch (rulesets: pull_request with its required
 *    approvals, non_fast_forward, deletion, required_status_checks), readable with metadata
 *    access;
 *  - classic branch protection: whether it is on (any token), and its details when the token may
 *    read them (administration: read; the Actions token can't, so force-push and review
 *    settings of classic protection are then judged from its defaults and from history).
 * History (the last 90 days, up to `commits` commits on the default branch):
 *  - commits that arrived without a pull request (direct pushes), by people and by bots;
 *  - merged pull requests without an approving review from someone other than their author.
 * A repository where one person wrote everything can't have reviews by someone else: the
 * finding says so and is "low".
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const repoProtectionSchema = z.object({
  /** owner/name; default GITHUB_REPOSITORY */
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  /** default: the repository's default branch */
  branch: z.string().min(1).max(250).optional(),
  /** Commits read from history */
  commits: z.number().int().min(5).max(100).default(30),
  days: z.number().int().min(7).max(365).default(90),
}).strict();

export class GitHubReader {
  calls = 0;
  constructor(private api: string, private token: string) {}
  async get<T>(path: string): Promise<{ status: number; data: T }> {
    this.calls++;
    const res = await fetch(`${this.api}${path}`, { headers: { authorization: `Bearer ${this.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "veriq" }, signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, data: data as T };
  }
}

interface Rule { type: string; parameters?: Record<string, unknown> }
interface Commit { sha: string; author?: { login?: string; type?: string } | null; commit: { author?: { name?: string; date?: string }; message: string }; parents?: unknown[] }
interface Pull { number: number; merged_at: string | null; base: { ref: string }; user?: { login?: string; type?: string } | null; html_url?: string }
interface Review { state: string; user?: { login?: string; type?: string } | null }

const isBot = (u?: { login?: string; type?: string } | null) => !!u && (u.type === "Bot" || /\[bot\]$/.test(u.login ?? ""));

export interface Protection {
  branch: string;
  rules: Rule[];
  classic: boolean;
  /** Classic protection details, when the token could read them */
  details: { forcePushes: boolean; deletions: boolean; approvals: number; admins: boolean } | null;
  history: { commits: number; direct: Array<{ sha: string; who: string; bot: boolean }>; pulls: number; unreviewed: Array<{ number: number; who: string; url?: string }>; authors: Set<string> };
}

export async function readProtection(gh: GitHubReader, repo: string, s: z.output<typeof repoProtectionSchema>): Promise<Protection> {
  const r = await gh.get<{ default_branch?: string; message?: string }>(`/repos/${repo}`);
  if (r.status === 401) throw new SkipError("The GitHub token was refused (401)");
  if (r.status === 404 || r.status === 403) throw new SkipError(`${repo} can't be read with this token (${r.status})`);
  if (r.status >= 400 || !r.data?.default_branch) throw new Error(`GitHub answered ${r.status} for ${repo}`);
  const branch = s.branch ?? r.data.default_branch;
  const b = encodeURIComponent(branch);
  const rulesRes = await gh.get<Rule[]>(`/repos/${repo}/rules/branches/${b}`);
  const rules = rulesRes.status === 200 && Array.isArray(rulesRes.data) ? rulesRes.data : [];
  const br = await gh.get<{ protected?: boolean }>(`/repos/${repo}/branches/${b}`);
  if (br.status === 404) throw new SkipError(`The branch ${branch} doesn't exist in ${repo}`);
  // "protected" is set by classic protection and by rulesets alike. Classic protection's own settings need
  // administration: read; without it, a protected branch with no ruleset must be classic, and with a ruleset the
  // ruleset is what is judged
  let classic = false;
  let details: Protection["details"] = null;
  if (br.data?.protected) {
    const p = await gh.get<{ allow_force_pushes?: { enabled: boolean }; allow_deletions?: { enabled: boolean }; required_pull_request_reviews?: { required_approving_review_count?: number }; enforce_admins?: { enabled: boolean } }>(`/repos/${repo}/branches/${b}/protection`);
    if (p.status === 200 && p.data) {
      classic = true;
      details = { forcePushes: !!p.data.allow_force_pushes?.enabled, deletions: !!p.data.allow_deletions?.enabled,
        approvals: p.data.required_pull_request_reviews ? (p.data.required_pull_request_reviews.required_approving_review_count ?? 1) : 0, admins: !!p.data.enforce_admins?.enabled };
    } else if (p.status !== 404) classic = rules.length === 0;
  }
  // History
  const since = new Date(Date.now() - s.days * 86400_000).toISOString();
  const c = await gh.get<Commit[]>(`/repos/${repo}/commits?sha=${b}&since=${since}&per_page=${s.commits}`);
  const commits = c.status === 200 && Array.isArray(c.data) ? c.data : [];
  const direct: Protection["history"]["direct"] = [];
  const pulls = new Map<number, Pull>();
  const authors = new Set<string>();
  for (const commit of commits) {
    const who = commit.author?.login ?? commit.commit.author?.name ?? "unknown";
    if (!isBot(commit.author)) authors.add(who);
    const pr = await gh.get<Pull[]>(`/repos/${repo}/commits/${commit.sha}/pulls`);
    const merged = (pr.status === 200 && Array.isArray(pr.data) ? pr.data : []).filter((p) => p.merged_at && p.base.ref === branch);
    if (pr.status === 403) throw new SkipError("The token can't read pull requests (give the workflow pull-requests: read)");
    if (merged.length) merged.forEach((p) => pulls.set(p.number, p));
    else direct.push({ sha: commit.sha.slice(0, 7), who, bot: isBot(commit.author) });
  }
  const unreviewed: Protection["history"]["unreviewed"] = [];
  for (const p of pulls.values()) {
    const rv = await gh.get<Review[]>(`/repos/${repo}/pulls/${p.number}/reviews?per_page=100`);
    const approved = (rv.status === 200 && Array.isArray(rv.data) ? rv.data : []).some((x) => x.state === "APPROVED" && x.user?.login !== p.user?.login && !isBot(x.user));
    if (p.user?.login && !isBot(p.user)) authors.add(p.user.login);
    if (!approved && !isBot(p.user)) unreviewed.push({ number: p.number, who: p.user?.login ?? "unknown", url: p.html_url });
  }
  return { branch, rules, classic, details, history: { commits: commits.length, direct, pulls: pulls.size, unreviewed, authors } };
}

export const repoProtectionPlugin: QaPlugin = {
  name: "repo-protection",
  layer: "static",
  description: "The main branch is protected from direct and force pushes, and changes reach it through reviewed pull requests: GitHub's rules and the branch's recent history",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = repoProtectionSchema.parse(ctx.config.pluginSettings?.["repo-protection"] ?? {});
    const repo = s.repository ?? process.env.GITHUB_REPOSITORY;
    const token = process.env.QA_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
    if (!repo) throw new SkipError("No repository: runs in GitHub Actions, or set pluginSettings[\"repo-protection\"].repository");
    if (!token) throw new SkipError("No GitHub token: runs in GitHub Actions (VeriQ's action passes the workflow's token), or set QA_GITHUB_TOKEN");
    const gh = new GitHubReader((process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""), token);
    const p = await readProtection(gh, repo, s);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const add = (f: Omit<Finding, "plugin" | "category">) => findings.push({ plugin: "repo-protection", category: "security", ...f });
    const rule = (t: string) => p.rules.find((r) => r.type === t);
    const pr = rule("pull_request");
    const solo = p.history.authors.size <= 1;
    const where = `${repo}@${p.branch}`;

    // ── Branch protection ──
    const forceBlocked = !!rule("non_fast_forward") || (p.classic && !(p.details?.forcePushes));
    const deleteBlocked = !!rule("deletion") || (p.classic && !(p.details?.deletions));
    const prRequired = !!pr || (p.details ? p.details.approvals > 0 : false);
    if (!p.rules.length && !p.classic) add({ severity: "high", target: where, key: "unprotected", readiness: ["branch-protection"], confidence: "high",
      title: `${p.branch} is not protected`,
      detail: `No ruleset or branch protection applies to ${p.branch} in ${repo}: anyone who can push can push to it directly, rewrite its history with a force push, or delete it.`,
      remediation: `Settings → Rules → Rulesets → New branch ruleset for ${p.branch}: Restrict deletions, Block force pushes, Require a pull request before merging (1 approval), Require status checks to pass (VeriQ's check).` });
    else {
      if (!forceBlocked) add({ severity: "high", target: where, key: "force-push", readiness: ["branch-protection"], confidence: "high",
        title: `${p.branch} can be force-pushed`, detail: "A force push rewrites the branch's history: commits disappear and deployed code may no longer exist in the repository.",
        remediation: "Add \"Block force pushes\" to the branch's ruleset (or untick \"Allow force pushes\" in its classic protection)." });
      if (!deleteBlocked) add({ severity: "low", target: where, key: "deletion", readiness: ["branch-protection"], confidence: "high",
        title: `${p.branch} can be deleted`, detail: "Nothing stops someone with push access from deleting the branch.", remediation: "Add \"Restrict deletions\" to the branch's ruleset." });
      if (!prRequired) add({ severity: "medium", target: where, key: "direct-push", readiness: ["branch-protection"], confidence: p.details || p.rules.length ? "high" : "medium",
        title: `${p.branch} accepts direct pushes`,
        detail: p.classic && !p.details
          ? "Classic branch protection is on, but this token can't read whether it requires a pull request (that needs administration: read); no ruleset requires one."
          : "No rule requires a pull request, so a push lands on the branch without a review or the checks of a pull request.",
        remediation: "Add \"Require a pull request before merging\" to the branch's ruleset." });
    }
    const humanDirect = p.history.direct.filter((d) => !d.bot);
    if (humanDirect.length) add({ severity: "medium", target: where, key: "pushed", readiness: ["branch-protection"], confidence: "high",
      title: `${humanDirect.length} of the last ${p.history.commits} commits on ${p.branch} were pushed without a pull request`,
      detail: `${humanDirect.slice(0, 10).map((d) => `${d.sha} by ${d.who}`).join(", ")}${humanDirect.length > 10 ? ", …" : ""}. (${p.history.direct.length - humanDirect.length} by bots, not counted.)`,
      remediation: "Require a pull request for the branch; if someone must be able to bypass it in an emergency, add them as a ruleset bypass actor, so it is recorded." });
    cases.push({ name: `branch protection on ${p.branch}: ${p.rules.length ? `ruleset (${p.rules.map((r) => r.type).join(", ")})` : p.classic ? `classic${p.details ? "" : " (details not readable)"}` : "none"}; ${p.history.direct.length} of ${p.history.commits} recent commits pushed directly`,
      status: findings.some((f) => f.readiness?.[0] === "branch-protection") ? "failed" : "passed", tags: ["readiness:branch-protection"] });

    // ── Code review ──
    const approvals = Math.max(Number(pr?.parameters?.required_approving_review_count ?? 0), p.details?.approvals ?? 0);
    const before = findings.length;
    if (approvals < 1) add({ severity: solo ? "low" : "medium", target: where, key: "no-approval", readiness: ["code-review"], confidence: pr || p.details || !p.classic ? "high" : "medium",
      title: `Pull requests into ${p.branch} can merge without an approval`,
      detail: `${pr ? "The ruleset requires a pull request but 0 approvals" : "No rule requires an approving review"}, so a change can merge without anyone else reading it.${solo ? " Everything in the last 90 days is by one person: with a single developer this item may not apply (mark it so), or add a reviewer." : ""}`,
      remediation: "In the branch's ruleset, set \"Required approvals\" to 1 or more, with \"Dismiss stale pull request approvals when new commits are pushed\"." });
    if (p.history.unreviewed.length) add({ severity: solo ? "low" : "medium", target: where, key: "unreviewed", readiness: ["code-review"], confidence: "high",
      title: `${p.history.unreviewed.length} of ${p.history.pulls} recently merged pull requests had no approving review`,
      detail: `${p.history.unreviewed.slice(0, 10).map((u) => `#${u.number} by ${u.who}`).join(", ")}${p.history.unreviewed.length > 10 ? ", …" : ""}: merged without an approval from anyone but their author.`,
      remediation: "Require approvals in the ruleset so GitHub blocks the merge button until someone else approves." });
    cases.push({ name: `code review on ${p.branch}: ${approvals} required approval(s); ${p.history.pulls - p.history.unreviewed.length} of ${p.history.pulls} recent pull requests approved`,
      status: findings.length > before ? "failed" : "passed", tags: ["readiness:code-review"] });
    return { findings, cases, stats: { "GitHub calls": gh.calls, "commits read": p.history.commits, "pull requests read": p.history.pulls } };
  },
};
