/**
 * What a push to the staging branch changed. When it touched only VeriQ's own files (the
 * workflow, the config, the known-issues list), the app's code is what is deployed already:
 * typically the merge of the setup pull request. Then the staging job tests the current
 * deployment at once instead of waiting for a new deploy, so connecting a repository gives a
 * first run on the code that is already live.
 *
 * Anything uncertain (first push of a branch, more files than GitHub lists, an API error)
 * counts as an app change, so the job waits for the deploy as usual.
 */
export interface PushChangesOptions {
  repo: string;
  before: string;
  sha: string;
  token: string;
  /** Repository-relative paths that belong to VeriQ */
  ownFiles: string[];
  apiUrl?: string;
  fetch?: typeof fetch;
}

export interface PushChanges { appChanged: boolean; reason: string; files: string[] }

const ZERO = /^0+$/;
/** GitHub's compare API lists at most 300 files */
const LISTED = 300;

/** VeriQ's files for this workflow run: the workflow itself, the config, the known-issues list */
export function veriqFiles(env: { workflowRef?: string; repo?: string; config?: string }): string[] {
  const files = new Set(["qa.config.ts", "qa-known-issues.json"]);
  // GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/qa.yml@refs/heads/staging"
  const ref = env.workflowRef && env.repo && env.workflowRef.startsWith(`${env.repo}/`) ? env.workflowRef.slice(env.repo.length + 1).replace(/@.*$/, "") : "";
  if (ref) files.add(ref);
  if (env.config) files.add(env.config.replace(/^\.\/+/, ""));
  return [...files];
}

export async function pushChanges(o: PushChangesOptions): Promise<PushChanges> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`Not a repository: ${o.repo}`);
  const valid = (s: string) => /^[0-9a-f]{7,40}$/i.test(s);
  if (!valid(o.sha)) throw new Error(`Not a commit: ${o.sha}`);
  if (!valid(o.before) || ZERO.test(o.before)) return { appChanged: true, reason: "no earlier commit to compare with (a new branch)", files: [] };
  const api = (o.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(`${api}/repos/${o.repo}/compare/${o.before}...${o.sha}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${o.token}`, "x-github-api-version": "2022-11-28", "user-agent": "veriq" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { appChanged: true, reason: `couldn't ask GitHub what changed (${(e as Error).message})`, files: [] };
  }
  if (!res.ok) return { appChanged: true, reason: `couldn't ask GitHub what changed (HTTP ${res.status})`, files: [] };
  const body = (await res.json().catch(() => ({}))) as { files?: Array<{ filename?: string; previous_filename?: string }> };
  const list = Array.isArray(body.files) ? body.files : [];
  if (list.length >= LISTED) return { appChanged: true, reason: `${list.length}+ files changed`, files: [] };
  // A rename counts on both sides: moving app code into a VeriQ path still changes the app
  const files = [...new Set(list.flatMap((f) => [f.filename, f.previous_filename]).filter((f): f is string => typeof f === "string"))];
  if (!files.length) return { appChanged: true, reason: "GitHub listed no changed files", files };
  const own = new Set(o.ownFiles);
  // The domain's proof, wherever the app serves its static files from, changes nothing in the app
  const app = files.filter((f) => !own.has(f) && !/(^|\/)\.well-known\/qa-verification\.txt$/.test(f));
  return app.length
    ? { appChanged: true, reason: `${app.length} app file${app.length > 1 ? "s" : ""} changed`, files }
    : { appChanged: false, reason: `only VeriQ's files changed (${files.join(", ")})`, files };
}
