/**
 * CI wording and file generators: how a run was triggered, links to GitHub, and
 * the workflow + config files the CI setup tab hands to the user.
 */
import type { GitInfo, Run } from "../api/types.js"; // .js: also compiled by the engine's test (NodeNext)

/** Short, human description of why a run happened */
export function triggerText(r: Pick<Run, "trigger" | "source" | "git" | "deployment">): string {
  switch (r.trigger) {
    case "pr": return r.git?.pr ? `PR #${r.git.pr}` : "Pull request";
    case "deploy": return `Deploy ${r.deployment?.version ?? r.deployment?.sha?.slice(0, 7) ?? r.git?.sha?.slice(0, 7) ?? ""}`.trim();
    case "schedule": return "Schedule";
    case "push": return r.git?.ref ? `Push to ${r.git.ref}` : "Push";
    case "manual": return r.source === "hosted" ? "Run now" : "Manual";
    default: return r.source === "cli" ? "Local run" : r.source === "hosted" ? "Hosted runner" : "CI";
  }
}

/** Links to the commit, PR and CI job, when the run came from GitHub */
export function gitLinks(git: GitInfo | null | undefined) {
  if (!git?.repo) return { ciUrl: git?.ciUrl };
  // GitHub Enterprise: take the server from the job link
  let server = "https://github.com";
  try { if (git.ciUrl) server = new URL(git.ciUrl).origin; } catch { /* keep github.com */ }
  const repoUrl = `${server}/${git.repo}`;
  return {
    repoUrl,
    commitUrl: git.sha ? `${repoUrl}/commit/${git.sha}` : undefined,
    prUrl: git.pr ? `${repoUrl}/pull/${git.pr}` : undefined,
    ciUrl: git.ciUrl,
  };
}

// The workflow and qa.config.ts generators live in @qa/shared (the API opens the same files as a pull request)
export { APP_DATABASES, APP_LANGUAGES, APP_ENV_RE, appProblem, isLoopbackUrl, type AppDatabase, type AppInGitHub, type AppLanguage, type DetectedApp } from "@qa/shared";
export { accountName, appName, tenantPair, type ProjectSetup, type SetupApp } from "@qa/shared";
export { configTs, DEFAULT_DEPLOY_CHECKS, DEPLOY_CHECKS_RE, RUNNER_LABELS_RE, CLOUDFLARE_TOKEN_URL, isFrontend, workflowYaml, type WorkflowOptions } from "@qa/shared";
