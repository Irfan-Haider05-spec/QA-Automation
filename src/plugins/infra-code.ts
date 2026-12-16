/**
 * Servers and cloud resources are defined in files (readiness "infrastructure-as-code";
 * container-iac scans those files for misconfiguration).
 *
 * Read from the repository:
 *  - the infrastructure in code: Terraform/OpenTofu, Pulumi, AWS CDK, CloudFormation/SAM,
 *    Serverless Framework, Bicep/ARM, Kubernetes manifests, Helm, Ansible, Docker Compose, and
 *    platform files (fly.toml, render.yaml, app.yaml, .do/app.yaml, railway.json, vercel.json,
 *    netlify.toml, Procfile);
 *  - how the app is deployed: deploy steps in GitHub workflows and scripts (aws, gcloud, az, doctl,
 *    heroku, flyctl, kubectl, helm, ssh/scp/rsync to a server, pm2, systemctl). A deploy to
 *    infrastructure that no file describes means it was built by hand: it can't be rebuilt,
 *    reviewed or compared after an incident;
 *  - Terraform hygiene: state files committed to the repository (they hold secrets in plain
 *    text), no remote backend (state on one machine), providers without version constraints or
 *    without .terraform.lock.hcl, and literal passwords or keys;
 *  - container images deployed as :latest or untagged.
 * Cloud accounts themselves aren't read: resources created by hand next to the code aren't seen.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { blockAfter, configFiles, lineOf } from "../core/code-scan.js";
import { type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const infraCodeSchema = z.object({
  ignore: z.array(z.string().max(300)).max(100).default([]),
}).strict();

export interface Infra { kinds: string[]; deploys: Array<{ file: string; line: number; how: string }>; problems: Array<{ severity: "high" | "medium" | "low"; file: string; line: number; title: string; detail: string; fix: string }> }

const DEPLOY: Array<[RegExp, string]> = [
  [/\baws\s+(ecs|lambda|s3|elasticbeanstalk|ec2|apprunner|cloudformation\s+deploy|deploy)\b/, "AWS CLI"],
  [/\bgcloud\s+(run|app|functions|compute)\b[^\n]*\bdeploy\b|\bgcloud\s+(run|app)\s+deploy/, "gcloud"],
  [/\baz\s+(webapp|containerapp|functionapp|aks|vm)\b/, "Azure CLI"],
  [/\bdoctl\s+(apps|compute|kubernetes)\b/, "doctl"],
  [/\bheroku\s+(container:release|deploy|releases)|git\s+push\s+heroku\b|akhileshns\/heroku-deploy/, "Heroku"],
  [/\b(fly|flyctl)\s+deploy\b|superfly\/flyctl-actions/, "Fly.io"],
  [/\bkubectl\s+(apply|set\s+image|rollout)\b|\bhelm\s+(upgrade|install)\b/, "Kubernetes"],
  [/\b(ssh|scp|rsync)\b[^\n]*@|appleboy\/(ssh-action|scp-action)|easingthemes\/ssh-deploy/, "a server over SSH"],
  [/\bpm2\s+(deploy|reload|restart)\b|\bsystemctl\s+(restart|reload)\b/, "a server process manager"],
  [/\bvercel\s+(deploy|--prod)|amondnet\/vercel-action|\bnetlify\s+deploy\b|railway\s+up\b|render\.com\/deploy|api\.render\.com\/deploy/, "a platform CLI"],
];

/** Lines of image: keys in Compose services that also have build: (the image is the name of what is built) */
export function builtComposeImages(text: string): Set<number> {
  const lines = text.split("\n"), out = new Set<number>();
  let block: number[] = [], indent = -1, build = false, image: number | null = null;
  const close = () => { if (build && image !== null) out.add(image); };
  lines.forEach((l, i) => {
    const m = /^(\s+)[\w.-]+:\s*$/.exec(l);
    // A service starts at the first indented key under services:
    if (m && (indent < 0 || m[1].length === indent) && lines.slice(0, i).some((x) => /^services:\s*$/.test(x))) { close(); indent = m[1].length; build = false; image = null; block = []; }
    if (indent >= 0 && /^\S/.test(l)) { close(); indent = -1; build = false; image = null; }
    if (indent < 0) return;
    block.push(i);
    if (/^\s+build\s*:/.test(l) && /^(\s*)/.exec(l)![1].length > indent) build = true;
    if (/^\s+image\s*:/.test(l) && /^(\s*)/.exec(l)![1].length > indent) image = i + 1;
  });
  close();
  return out;
}

export function inspectInfra(root: string, ignore: string[] = []): Infra {
  const files = configFiles(root, /\.(tf|tfvars|tfstate|bicep|ya?ml|json|toml|hcl|sh)$|(^|\/)(Dockerfile[^/]*|Procfile|Pulumi\.ya?ml|cdk\.json|Chart\.yaml)$|\.tfstate\.backup$/)
    .filter((f) => !ignore.some((p) => f.rel.startsWith(p)) && !/(^|\/)(package(-lock)?\.json|tsconfig[^/]*\.json|composer\.lock|yarn\.lock|pnpm-lock\.yaml)$/.test(f.rel));
  const kinds = new Set<string>();
  const deploys: Infra["deploys"] = [];
  const problems: Infra["problems"] = [];
  const tf = files.filter((f) => /\.tf$/.test(f.rel));
  if (tf.length) kinds.add("Terraform");
  for (const f of files) {
    const r = f.rel, t = f.text;
    if (/(^|\/)Pulumi\.ya?ml$/.test(r)) kinds.add("Pulumi");
    if (/(^|\/)cdk\.json$/.test(r)) kinds.add("AWS CDK");
    if (/AWSTemplateFormatVersion|Transform:\s*AWS::Serverless/.test(t)) kinds.add("CloudFormation/SAM");
    if (/(^|\/)serverless\.ya?ml$/.test(r)) kinds.add("Serverless Framework");
    if (/\.bicep$/.test(r) || /deploymentTemplate\.json#/.test(t)) kinds.add("Bicep/ARM");
    if (/(^|\/)Chart\.yaml$/.test(r)) kinds.add("Helm");
    if (/\.ya?ml$/.test(r) && /^apiVersion:\s*\S+[\s\S]*?^kind:\s*(Deployment|StatefulSet|Service|Ingress|CronJob|DaemonSet)\b/m.test(t)) kinds.add("Kubernetes");
    if (/\.ya?ml$/.test(r) && /^\s*-?\s*hosts:\s*\S+[\s\S]*?^\s*(tasks|roles):/m.test(t) && !/^on:/m.test(t)) kinds.add("Ansible");
    if (/(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(r)) kinds.add("Docker Compose");
    if (/(^|\/)(fly\.toml|render\.ya?ml|app\.ya?ml|railway\.(json|toml)|vercel\.json|netlify\.toml|Procfile)$/.test(r) || /(^|\/)\.do\/app\.ya?ml$/.test(r)) kinds.add(`platform file (${path.basename(r)})`);
    // Deploy steps: workflows and scripts
    if (/(^|\/)\.github\/workflows\/|\.sh$|(^|\/)(Makefile|deploy[^/]*)$/.test(r) || /(^|\/)package\.json$/.test(r))
      for (const [re, how] of DEPLOY) { const m = re.exec(t); if (m && !deploys.some((d) => d.file === r && d.how === how)) deploys.push({ file: r, line: lineOf(t, m.index), how }); }
    // Images that move under you (a Compose service with build: names the image it builds, it isn't pulled)
    const built = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(r) ? builtComposeImages(t) : new Set<number>();
    const images = [...t.matchAll(/^\s*(?:-\s*)?image:\s*["']?([\w./-]+(?::latest)?)["']?\s*$/gm)];
    // Names built in this file: other services that run them run the local build too
    const builtNames = new Set(images.filter((m) => built.has(lineOf(t, m.index!))).map((m) => m[1]));
    for (const m of images) {
      if (built.has(lineOf(t, m.index!)) || builtNames.has(m[1])) continue;
      if (problems.some((p) => p.file === r && p.title.includes(`image ${m[1]} `))) continue;
      if (/:latest$/.test(m[1]) || !/[:@]/.test(m[1])) problems.push({ severity: "low", file: r, line: lineOf(t, m.index!), title: `${r}: image ${m[1]} has no fixed version`,
        detail: `${m[1]} is pulled as ${m[1].endsWith(":latest") ? "latest" : "latest (no tag)"}: the next restart can run different code than was tested, and a rollback can't go back.`, fix: "Deploy a version tag (or a digest, image@sha256:…) built by CI." });
    }
  }
  // Terraform hygiene
  for (const f of files.filter((x) => /\.tfstate(\.backup)?$/.test(x.rel)))
    problems.push({ severity: "high", file: f.rel, line: 1, title: `Terraform state is committed: ${f.rel}`, detail: "State files hold every resource's attributes in plain text, including database passwords and keys; in the repository they are readable by everyone with access, and in its history for ever.",
      fix: "Remove it (git rm --cached, and purge it from history), rotate the secrets it held, move state to a remote backend, and add *.tfstate* to .gitignore." });
  if (tf.length) {
    const all = tf.map((f) => f.text).join("\n");
    if (!/\bbackend\s+"[\w-]+"\s*\{|\bcloud\s*\{/.test(all)) problems.push({ severity: "medium", file: tf[0].rel, line: 1, title: "Terraform keeps its state on one machine",
      detail: "No backend block: the state lives in a local terraform.tfstate, so a second person (or CI) works from a different picture of the infrastructure, and a lost laptop loses it.", fix: "Add a remote backend with locking (S3 + DynamoDB, GCS, azurerm, or HCP Terraform's cloud block)." });
    const providers = [...all.matchAll(/required_providers\s*\{/g)].map((m) => blockAfter(all, m.index!, "hcl")).join("\n");
    const unpinned = [...providers.matchAll(/(\w+)\s*=\s*\{([^}]*)\}/g)].filter((m) => !/\bversion\s*=/.test(m[2])).map((m) => m[1]);
    if (!providers.trim() || unpinned.length) problems.push({ severity: "low", file: tf[0].rel, line: 1, title: unpinned.length ? `Terraform providers without a version: ${unpinned.join(", ")}` : "Terraform providers have no version constraints",
      detail: "Without a version constraint, the next init can fetch a provider with breaking changes and plan to replace resources.", fix: "Pin them in required_providers (version = \"~> 5.0\") and commit .terraform.lock.hcl." });
    const dirsWithTf = [...new Set(tf.map((f) => path.posix.dirname(f.rel)))];
    const noLock = dirsWithTf.filter((d) => !fs.existsSync(path.join(root, d, ".terraform.lock.hcl")) && /required_providers|provider\s+"/.test(tf.filter((f) => path.posix.dirname(f.rel) === d).map((f) => f.text).join("")));
    if (noLock.length) problems.push({ severity: "low", file: noLock[0], line: 1, title: "Terraform's lock file isn't committed", detail: `${noLock.join(", ")}: no .terraform.lock.hcl, so each machine may install different provider builds.`, fix: "Run terraform init and commit .terraform.lock.hcl." });
    for (const f of tf) for (const m of f.text.matchAll(/^\s*(password|master_password|secret|secret_key|access_key|api_key|token|private_key)\s*=\s*"([^"$]{6,})"/gim))
      problems.push({ severity: "high", file: f.rel, line: lineOf(f.text, m.index!), title: `${f.rel}: ${m[1]} is written in the file`, detail: `A literal ${m[1]} in Terraform ends up in the repository and the state.`,
        fix: "Pass it as a sensitive variable from the CI's secrets, or generate it (random_password) and store it in a secret manager." });
  }
  return { kinds: [...kinds], deploys, problems };
}

export const infraCodePlugin: QaPlugin = {
  name: "infra-code",
  layer: "static",
  description: "Infrastructure the app is deployed to is defined in files (Terraform, Kubernetes, CloudFormation, Pulumi, platform files…), Terraform state is kept safely, and images have fixed versions",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = infraCodeSchema.parse(ctx.config.pluginSettings?.["infra-code"] ?? {});
    const root = ctx.configDir;
    const { kinds, deploys, problems } = inspectInfra(root, s.ignore);
    const findings: Finding[] = [], cases: CaseResult[] = [];
    const add = (f: Omit<Finding, "plugin" | "category" | "readiness">) => findings.push({ plugin: "infra-code", category: "config", readiness: ["infrastructure-as-code"], ...f });
    const real = kinds.filter((k) => k !== "Docker Compose" || deploys.some((d) => d.how === "a server over SSH"));
    if (!real.length && deploys.length) add({ severity: "medium", confidence: "medium", target: `${deploys[0].file}:${deploys[0].line}`, key: "by-hand",
      title: "The app is deployed to infrastructure that isn't in code",
      detail: `Deploy steps (${deploys.map((d) => `${d.how} in ${d.file}:${d.line}`).join("; ")}) reach servers or cloud services, but no file in the repository defines them (no Terraform, Pulumi, CloudFormation, Kubernetes manifests or platform file). They were set up by hand: they can't be rebuilt after a loss, reviewed in a pull request, or compared after an incident.`,
      remediation: "Describe them in code: Terraform/OpenTofu or Pulumi for cloud resources, Kubernetes manifests or Helm for clusters, or the platform's file (fly.toml, render.yaml, .do/app.yaml); import what exists (terraform import) rather than recreating it." });
    else if (!real.length) add({ severity: "low", confidence: "low", target: root, key: "none",
      title: "No infrastructure is defined in code",
      detail: "No infrastructure files and no deploy steps were found in the repository, so how and where the app runs isn't recorded anywhere VeriQ can read. If it runs on a platform configured in its dashboard, that configuration is not versioned.",
      remediation: "Put the infrastructure (or at least the platform's configuration file) in the repository, or mark this item not applicable if another repository holds it." });
    for (const p of problems) add({ severity: p.severity, confidence: "high", target: `${p.file}:${p.line}`, key: p.title, title: p.title, detail: p.detail, remediation: p.fix });
    cases.push({ name: `infrastructure in code: ${real.join(", ") || "none"}; deploys: ${deploys.map((d) => d.how).join(", ") || "none found"}; ${problems.length} problem(s)`, status: findings.length ? "failed" : "passed", tags: ["readiness:infrastructure-as-code"] });
    return { findings, cases };
  },
};
