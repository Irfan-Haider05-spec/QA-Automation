/**
 * Waiting for a deploy that GitHub can see: hosts such as Cloudflare Workers Builds, Vercel or
 * Netlify post a check run on the pushed commit while they build and deploy it. A frontend has
 * no health endpoint that says "I restarted", so the staging job waits for those check runs
 * instead, then tests the fresh deploy.
 *
 * - Check runs of this workflow run are ignored, so a pattern such as "*staging*" never waits
 *   on the staging job itself.
 * - A name without wildcards must appear; a pattern is satisfied by whatever matches it.
 * - All matching checks must finish, twice in a row with the same set (a second build that
 *   starts a moment later is not missed). A failed or cancelled deploy stops the wait at once:
 *   testing the previous deploy would report on the wrong code. Only skipped/neutral checks
 *   mean nothing was deployed, which is an error too.
 * - One job per environment: a check that names another environment of the project (its
 *   word, such as "business" in "Workers Builds: shop-staging-business") and none of this
 *   environment's own words is not waited on, so a failed build of one dashboard doesn't stop
 *   the test of another. If, after a grace period, every matching check belongs to another
 *   environment, this environment has no check of its own and all of them are waited on.
 * - Cloudflare reports every build of a Worker under one name: the deploy, the preview of another
 *   branch at the same commit, a retry, a second build connection. See deployOf().
 */
import picomatch from "picomatch";

export interface CheckRun { id: number; name: string; status: string; conclusion: string | null; details_url?: string | null; output?: { summary?: string | null } | null }

export interface WaitChecksOptions {
  /** Comma-separated check names or patterns (* matches anything), case-insensitive */
  checks: string;
  repo: string;
  sha: string;
  token: string;
  apiUrl?: string;
  /** This workflow run: its own check runs are never waited on */
  runId?: string;
  timeoutMs: number;
  pollMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** Words of this environment and of the project's other environments (from the platform) */
  environment?: EnvironmentWords;
  /** How long to wait for this environment's own check before waiting on all of them (default 2 min) */
  graceMs?: number;
}

/** own: words only this environment has; others: words only other environments have */
export interface EnvironmentWords { own: string[]; others: string[] }

export interface WaitChecksResult { ok: boolean; message: string; matched: CheckRun[]; failed?: CheckRun }

const words = (name: string) => name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** The other environment a check deploys (its word), or null when it may be this one's */
export function otherEnvironmentWord(name: string, env: EnvironmentWords | undefined): string | null {
  if (!env?.others.length) return null;
  const w = new Set(words(name));
  if (env.own.some((x) => w.has(x))) return null;
  return env.others.find((x) => w.has(x)) ?? null;
}

const BAD = new Set(["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]);
const NOT_DEPLOYED = new Set(["skipped", "neutral"]);
const LISTED = 15;
/** How long a failed Cloudflare build waits for another build of the same Worker to show up */
const ANOTHER_BUILD_MS = 60_000;

const isWorkersBuild = (r: CheckRun) => /^workers builds:/i.test(r.name);
/** A preview says so in its link (…/production/previews/<name>/builds/<id>) or its summary; without either nobody can tell */
const isPreview = (r: CheckRun) => /\/previews\/[^/]+\/builds\//.test(r.details_url ?? "") || /^\W*preview (?:alias )?url\b/im.test(r.output?.summary ?? "");

/**
 * The one build that tells whether this commit is live, out of all builds of one Worker for it.
 * A running build is waited for. Then one that deployed counts, also when another one failed later:
 * nothing takes a commit's deploy back but the deploy of another commit. Previews don't deploy; they
 * count only when there is nothing else, for environments that are a preview.
 */
export function deployOf(builds: CheckRun[]): CheckRun {
  const newest = [...builds].sort((a, b) => b.id - a.id);
  const deploys = newest.filter((r) => !isPreview(r)), from = deploys.length ? deploys : newest;
  return from.find((r) => r.status !== "completed") ?? from.find((r) => r.conclusion === "success") ?? from[0];
}

export function parseChecks(spec: string): { patterns: string[]; required: string[] } {
  const patterns = spec.split(",").map((s) => s.trim()).filter(Boolean);
  if (!patterns.length) throw new Error("Name at least one deploy check to wait for");
  if (patterns.some((p) => p.length > 200)) throw new Error("A deploy check name is longer than 200 characters");
  return { patterns, required: patterns.filter((p) => !/[*?[\]{}]/.test(p)) };
}

export async function waitForChecks(o: WaitChecksOptions): Promise<WaitChecksResult> {
  const { patterns, required } = parseChecks(o.checks);
  if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`Not a repository: ${o.repo}`);
  if (!/^[0-9a-f]{7,40}$/i.test(o.sha)) throw new Error(`Not a commit: ${o.sha}`);
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const pollMs = o.pollMs ?? 15_000;
  const api = (o.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const matchers = patterns.map((p) => picomatch(p, { nocase: true, dot: true }));
  const own = o.runId ? `/actions/runs/${o.runId}/` : null;
  const deadline = now() + o.timeoutMs;
  const short = o.sha.slice(0, 7);
  const graceUntil = now() + (o.graceMs ?? 120_000);
  const skippedLogged = new Set<string>();
  const failedSince = new Map<number, number>();
  let previous: string | null = null, lastLine = "", seen: string[] = [];

  while (true) {
    let runs: CheckRun[] | null = null;
    try {
      runs = await listRuns(doFetch, api, o.repo, o.sha, o.token);
    } catch (e) {
      const err = e as Error & { status?: number };
      if (err.status && [401, 403, 404].includes(err.status)) {
        return { ok: false, matched: [], message: `GitHub refused to list the checks of ${short} (HTTP ${err.status}). The workflow needs "checks: read" in its permissions.` };
      }
      log(`Couldn't read the checks yet (${err.message}); retrying`);
    }
    if (runs) {
      seen = [...new Set(runs.filter((r) => !own || !r.details_url?.includes(own)).map((r) => r.name))];
      // Latest run per name (a re-run replaces the earlier one), never this workflow's own jobs
      const latest = new Map<string, CheckRun>(), builds = new Map<string, CheckRun[]>();
      for (const r of runs) {
        if (own && r.details_url?.includes(own)) continue;
        if (!matchers.some((m) => m(r.name))) continue;
        const key = r.name.toLowerCase();
        if (isWorkersBuild(r)) { builds.set(key, [...(builds.get(key) ?? []), r]); continue; }
        if (!latest.has(key) || latest.get(key)!.id < r.id) latest.set(key, r);
      }
      for (const [key, list] of builds) {
        const r = deployOf(list), onlyPreviews = list.every(isPreview);
        const failed = r.status === "completed" && !!r.conclusion && BAD.has(r.conclusion);
        if (failed && !failedSince.has(r.id)) failedSince.set(r.id, now());
        // The deploy may be queued a moment after a preview or another build of the same commit
        const early = now() + pollMs <= deadline && (onlyPreviews ? now() < graceUntil : failed && now() - failedSince.get(r.id)! < ANOTHER_BUILD_MS);
        latest.set(key, early ? { ...r, status: onlyPreviews ? "only a preview so far" : `${r.conclusion}, waiting for another build`, conclusion: null } : r);
        const others = list.filter((x) => x.id !== r.id && x.status === "completed" && x.conclusion && BAD.has(x.conclusion));
        if (!early && r.conclusion === "success" && others.length && !skippedLogged.has(key)) {
          skippedLogged.add(key);
          log(`"${r.name}" deployed this commit. Another build of it for the same commit failed (${others.map((x) => x.details_url ?? x.id).join(", ").slice(0, 600)}): a preview, a retry or a second build connection. It doesn't change what is live.`);
        }
      }
      const all = [...latest.values()].sort((a, b) => a.name.localeCompare(b.name));
      const requiredKeys = new Set(required.map((n) => n.toLowerCase()));
      // Checks of the project's other environments: each environment's job waits for its own deploy
      const elsewhere = new Map(all.flatMap((r) => {
        const w = requiredKeys.has(r.name.toLowerCase()) ? null : otherEnvironmentWord(r.name, o.environment);
        return w ? [[r.name, w] as const] : [];
      }));
      let matched = all.filter((r) => !elsewhere.has(r.name));
      for (const [name, w] of elsewhere) {
        if (matched.length && !skippedLogged.has(name)) { log(`Not waiting for "${name}": it deploys another environment (${w})`); skippedLogged.add(name); }
      }
      if (!matched.length && all.length && now() >= graceUntil) {
        if (!skippedLogged.has("*all*")) { log(`No deploy check names this environment: waiting for all of them (${all.map((r) => r.name).join(", ")})`); skippedLogged.add("*all*"); }
        matched = all;
      }
      const failed = matched.find((r) => r.status === "completed" && r.conclusion && BAD.has(r.conclusion));
      if (failed) return { ok: false, matched, failed, message: `Deploy check "${failed.name}" ended with ${failed.conclusion}: not testing the previous deploy.${(builds.get(failed.name.toLowerCase())?.length ?? 0) > 1 ? ` None of the ${builds.get(failed.name.toLowerCase())!.length} builds of this commit deployed it.` : ""}` };
      const missing = required.filter((n) => !latest.has(n.toLowerCase()));
      const done = matched.length > 0 && !missing.length && matched.every((r) => r.status === "completed");
      const line = matched.length ? matched.map((r) => `${r.name} (${r.status === "completed" ? r.conclusion : r.status})`).join(", ") : "none yet";
      if (line !== lastLine) { log(`Deploy checks on ${short}: ${line}${missing.length ? `; waiting for ${missing.join(", ")}` : ""}`); lastLine = line; }
      const signature = matched.map((r) => `${r.name}:${r.id}`).join("|");
      if (done && previous === signature) {
        const deployed = matched.filter((r) => r.conclusion === "success");
        if (!deployed.length) return { ok: false, matched, message: `Deploy checks finished without deploying (${matched.map((r) => `${r.name}: ${r.conclusion}`).join(", ")}): nothing new to test.` };
        const notDeployed = matched.filter((r) => r.conclusion && NOT_DEPLOYED.has(r.conclusion));
        return { ok: true, matched, message: `Deployed: ${deployed.map((r) => r.name).join(", ")}${notDeployed.length ? ` (not deployed: ${notDeployed.map((r) => r.name).join(", ")})` : ""}` };
      }
      previous = done ? signature : null;
    }
    if (now() + pollMs > deadline) {
      const names = seen.length ? `Checks on this commit: ${seen.slice(0, LISTED).join(", ")}${seen.length > LISTED ? ", …" : ""}.` : "No other checks appeared on this commit.";
      return { ok: false, matched: [], message: `Timed out after ${Math.round(o.timeoutMs / 1000)}s waiting for deploy checks matching "${patterns.join(", ")}" on ${short}. ${names}` };
    }
    await sleep(pollMs);
  }
}

/** filter=all: by default GitHub leaves out all but the newest of the runs with one name */
async function listRuns(doFetch: typeof fetch, api: string, repo: string, sha: string, token: string): Promise<CheckRun[]> {
  const out: CheckRun[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await doFetch(`${api}/repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "veriq" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    const body = (await res.json()) as { total_count?: number; check_runs?: CheckRun[] };
    const runs = Array.isArray(body.check_runs) ? body.check_runs : [];
    out.push(...runs.filter((r) => r && typeof r.name === "string" && typeof r.id === "number"));
    if (runs.length < 100 || out.length >= (body.total_count ?? 0)) break;
  }
  return out;
}
