/**
 * Releases and the API carry clear version numbers (readiness "versioning"), and each release says
 * what changed (readiness "changelog").
 *
 * Versions: the version in package.json / pyproject.toml / setup.py / composer.json, the git tags
 * (local, or from GitHub when the checkout has none and a token is available) and GitHub
 * Releases. Reported: no version anywhere; a manifest version that disagrees with the latest
 * release; release tags that aren't version numbers; an API whose paths and code carry no
 * version (/v1/, Accept-Version, api-version, NestJS enableVersioning).
 * Changelog: CHANGELOG / CHANGES / HISTORY / RELEASES / NEWS files, changesets, release-please,
 * semantic-release, and GitHub Releases with notes. Reported: none of them; the latest release
 * missing from the changelog; GitHub Releases without notes.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { codeFiles } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";
import { GitHubReader } from "./repo-protection.js";

export const releaseHygieneSchema = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  /** The API is versioned another way (a separate host, GraphQL): don't ask for versions in paths */
  apiVersioning: z.enum(["auto", "not-needed"]).default("auto"),
}).strict();

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/;
const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const cmpVersion = (a: string, b: string) => { const x = SEMVER.exec(a)!, y = SEMVER.exec(b)!; for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]); return 0; };

export interface Releases { manifest: { file: string; version: string } | null; tags: string[]; releases: Array<{ tag: string; notes: boolean }>; source: string }

/** The version a project declares for itself */
export function manifestVersion(dirs: string[]): Releases["manifest"] {
  for (const d of dirs) {
    try { const v = (JSON.parse(read(path.join(d, "package.json")) || "{}") as { version?: string }).version; if (v) return { file: path.join(d, "package.json"), version: v }; } catch { /* not JSON */ }
    const py = /^\s*version\s*=\s*["']([^"']+)["']/m.exec(read(path.join(d, "pyproject.toml"))) ?? /\bversion\s*=\s*["']([^"']+)["']/.exec(read(path.join(d, "setup.py")));
    if (py) return { file: path.join(d, fs.existsSync(path.join(d, "pyproject.toml")) ? "pyproject.toml" : "setup.py"), version: py[1] };
    try { const v = (JSON.parse(read(path.join(d, "composer.json")) || "{}") as { version?: string }).version; if (v) return { file: path.join(d, "composer.json"), version: v }; } catch { /* not JSON */ }
  }
  return null;
}

const CHANGELOG = /^(CHANGELOG|CHANGES|HISTORY|RELEASES|RELEASE_NOTES|NEWS)(\.(md|rst|txt|adoc))?$/i;
export function changelogFiles(dirs: string[]): string[] {
  const out: string[] = [];
  for (const d of dirs) for (const sub of [".", "docs"]) {
    try { for (const f of fs.readdirSync(path.join(d, sub))) if (CHANGELOG.test(f)) out.push(path.join(d, sub, f)); } catch { /* none */ }
  }
  return [...new Set(out)];
}
export function releaseTooling(dir: string): string[] {
  const tools: string[] = [];
  if (fs.existsSync(path.join(dir, ".changeset"))) tools.push("changesets");
  if (["release-please-config.json", ".release-please-manifest.json"].some((f) => fs.existsSync(path.join(dir, f)))) tools.push("release-please");
  if ([".releaserc", ".releaserc.json", ".releaserc.yml", ".releaserc.yaml", "release.config.js", "release.config.cjs"].some((f) => fs.existsSync(path.join(dir, f))) || /"release"\s*:\s*\{/.test(read(path.join(dir, "package.json")))) tools.push("semantic-release");
  return tools;
}

export const releaseHygienePlugin: QaPlugin = {
  name: "release-hygiene",
  layer: "static",
  description: "Releases carry version numbers that agree with the code, the API's paths carry a version, and each release says what changed (changelog or release notes)",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = releaseHygieneSchema.parse(ctx.config.pluginSettings?.["release-hygiene"] ?? {});
    const root = ctx.configDir;
    const dirs = [...new Set([root, ...(ctx.config.backend.none ? [] : [ctx.config.backend.dir])])];
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const add = (f: Omit<Finding, "plugin" | "category">) => findings.push({ plugin: "release-hygiene", category: "quality", ...f });

    // ── Versions ──
    const manifest = manifestVersion(dirs);
    const git = spawnSync("git", ["tag", "--list", "--sort=-creatordate"], { cwd: root, encoding: "utf8" });
    let tags = git.status === 0 ? git.stdout.split("\n").map((t) => t.trim()).filter(Boolean) : [];
    let releases: Releases["releases"] = [];
    let source = tags.length ? "git tags" : "no tags in this checkout";
    const repo = s.repository ?? process.env.GITHUB_REPOSITORY;
    const token = process.env.QA_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
    if (repo && token) {
      const gh = new GitHubReader((process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""), token);
      try {
        if (!tags.length) { const t = await gh.get<Array<{ name: string }>>(`/repos/${repo}/tags?per_page=50`); if (t.status === 200 && Array.isArray(t.data)) { tags = t.data.map((x) => x.name); source = "GitHub tags"; } }
        const r = await gh.get<Array<{ tag_name: string; body: string | null; draft: boolean }>>(`/repos/${repo}/releases?per_page=20`);
        if (r.status === 200 && Array.isArray(r.data)) releases = r.data.filter((x) => !x.draft).map((x) => ({ tag: x.tag_name, notes: !!x.body?.trim() }));
      } catch (e) { ctx.log.warn(`release-hygiene: GitHub could not be read: ${(e as Error).message}`); }
    }
    const versionTags = tags.filter((t) => SEMVER.test(t)).sort((a, b) => cmpVersion(b, a));
    const latest = versionTags[0] ?? null;
    const placeholder = !manifest || /^0\.0\.0|^1\.0\.0$|^0\.1\.0$/.test(manifest.version);
    if (!latest && (!manifest || placeholder)) add({ severity: "medium", target: root, key: "no-version", readiness: ["versioning"], confidence: "medium",
      title: "Releases carry no version numbers",
      detail: `No version tags (${source}), no GitHub Releases, and ${manifest ? `${path.relative(root, manifest.file) || manifest.file} still says ${manifest.version}` : "no version in package.json, pyproject.toml or composer.json"}. Nobody can say which code a server is running, what a rollback goes back to, or which release a bug arrived in.`,
      remediation: "Tag each release with a version (git tag v1.4.0, or GitHub Releases), keep the manifest's version in step, and let a tool do both: release-please, changesets or semantic-release." });
    else if (latest && manifest && SEMVER.test(manifest.version) && cmpVersion(manifest.version, latest) !== 0 && !placeholder) add({ severity: "low", target: path.relative(root, manifest.file) || manifest.file, key: "mismatch", readiness: ["versioning"], confidence: "medium",
      title: `${path.basename(manifest.file)} says ${manifest.version}; the latest release is ${latest}`,
      detail: "The version in the code and the release tags disagree, so the version an app reports (health endpoint, error tracker release, user agent) doesn't match any release.",
      remediation: "Bump the manifest when tagging (npm version, poetry version, or a release tool that does both)." });
    const odd = tags.filter((t) => !SEMVER.test(t) && /^v?\d/.test(t));
    if (odd.length && !latest) add({ severity: "low", target: root, key: "odd-tags", readiness: ["versioning"], confidence: "medium",
      title: "Release tags aren't version numbers", detail: `Tags such as ${odd.slice(0, 5).join(", ")} don't follow MAJOR.MINOR.PATCH, so a breaking change can't be told from a fix by its number.`,
      remediation: "Use semantic versions: v2.0.0 for a breaking change, v1.5.0 for a feature, v1.4.1 for a fix." });

    // API versioning
    let apiNote = "not judged";
    if (s.apiVersioning === "auto" && !ctx.config.backend.none) {
      const code = codeFiles(ctx.config.backend.dir).map((f) => f.text).join("\n");
      const paths = ctx.routes.map((r) => r.apiPath ?? r.path);
      const versioned = paths.some((p) => /\/v\d+(\/|$)/.test(p)) || /\/v\d+['"`/]/.test(ctx.config.backend.apiPrefix ?? "")
        || /['"`]\/?(api\/)?v\d+[/'"`]|enableVersioning\(|Accept-Version|['"`]api-version['"`]|X-API-Version|@Version\(|version_prefix|URLPathVersioning|NamespaceVersioning|AcceptHeaderVersioning|prefix\(\s*['"]v\d+['"]\)/i.test(code);
      const hasApi = paths.length > 0 || /\b(app|router)\.(get|post|put|patch|delete)\(|@(Get|Post|Controller)\(|Route::(get|post|apiResource)|@app\.(get|post|route)|path\(\s*['"]/.test(code);
      apiNote = !hasApi ? "no API routes found" : versioned ? "versioned" : "no version in paths or headers";
      if (hasApi && !versioned) add({ severity: "low", target: ctx.config.backend.dir, key: "api-version", readiness: ["versioning"], confidence: "medium",
        title: "The API's paths carry no version",
        detail: `${paths.length ? `${paths.length} routes` : "The routes"} have no /v1/ in their path and the code reads no version header. A breaking change to a response then breaks every app already installed on users' phones, with no old version to keep serving them.`,
        remediation: "Serve the API under /v1 (or a version header), and introduce /v2 for breaking changes while /v1 keeps working. If the API is versioned another way, set pluginSettings[\"release-hygiene\"].apiVersioning = \"not-needed\"." });
    }
    cases.push({ name: `versions: ${manifest ? `${path.basename(manifest.file)} ${manifest.version}` : "no manifest version"}; latest release ${latest ?? "none"} (${source}${releases.length ? `, ${releases.length} GitHub release(s)` : ""}); API ${apiNote}`,
      status: findings.some((f) => f.readiness?.[0] === "versioning") ? "failed" : "passed", tags: ["readiness:versioning"] });

    // ── Changelog ──
    const before = findings.length;
    const logs = changelogFiles(dirs);
    const tools = releaseTooling(root);
    const withNotes = releases.filter((r) => r.notes);
    if (!logs.length && !tools.length && !withNotes.length) add({ severity: "medium", target: root, key: "no-changelog", readiness: ["changelog"], confidence: "medium",
      title: "Releases don't say what changed",
      detail: `No CHANGELOG (or CHANGES/HISTORY/RELEASES) file, no changesets, release-please or semantic-release, and ${releases.length ? "the GitHub Releases have no notes" : "no GitHub Releases with notes"}. Support, QA and the people upgrading can't tell what a release fixed or broke.`,
      remediation: "Keep a CHANGELOG.md (Keep a Changelog format) updated in each pull request, or let release-please / changesets / semantic-release write it from the commits; GitHub Releases can generate notes too." });
    else {
      const text = logs.map(read).join("\n");
      if (latest && logs.length && !text.includes(latest.replace(/^v/, ""))) add({ severity: "medium", target: path.relative(root, logs[0]) || logs[0], key: "stale", readiness: ["changelog"], confidence: "medium",
        title: `The latest release (${latest}) isn't in the changelog`,
        detail: `${path.basename(logs[0])} doesn't mention ${latest.replace(/^v/, "")}: it stopped being kept up to date.`,
        remediation: "Add the release's entry (and make it part of the release step, so it can't be skipped)." });
      const empty = releases.filter((r) => !r.notes);
      if (empty.length && !logs.length) add({ severity: "low", target: repo ?? root, key: "empty-releases", readiness: ["changelog"], confidence: "high",
        title: `${empty.length} GitHub release(s) have no notes`, detail: `${empty.slice(0, 5).map((r) => r.tag).join(", ")}: published without saying what changed.`,
        remediation: "Write notes, or tick \"Generate release notes\" when publishing (or generate_release_notes: true in the release step)." });
    }
    cases.push({ name: `changelog: ${[...logs.map((l) => path.relative(root, l) || l), ...tools, ...(withNotes.length ? [`${withNotes.length} release(s) with notes`] : [])].join(", ") || "none"}`,
      status: findings.length > before ? "failed" : "passed", tags: ["readiness:changelog"] });
    if (!manifest && !tags.length && !releases.length && !logs.length && ctx.config.backend.none) throw new SkipError("No project files to read");
    return { findings, cases };
  },
};
