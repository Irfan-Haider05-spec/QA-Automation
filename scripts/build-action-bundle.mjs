#!/usr/bin/env node
/**
 * Packs the VeriQ GitHub Action (action.yml, its run script and the engine source) into
 * dist/veriq-action.tgz. The API serves this file to CI with a project API key, so customer
 * workflows download the action from their VeriQ server instead of naming a GitHub repository:
 * nothing to configure, the action always matches the server, and the source repository can
 * stay private.
 *
 *   npm run build:action          (the Docker image runs this; tar must be on PATH)
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The action installs the engine's dependencies with `npm ci -w @qa/shared --include-workspace-root`;
// npm checks every workspace in the lockfile, so the other workspaces' manifests come along (only those).
const entries = [
  "action.yml", "action", "package.json", "package-lock.json", "tsconfig.json", "src",
  "packages/shared/package.json", "packages/shared/src",
  "apps/api/package.json", "apps/runner/package.json", "apps/dashboard/package.json",
];
for (const e of entries) if (!fs.existsSync(path.join(root, e))) throw new Error(`build-action-bundle: ${e} is missing`);

const out = path.join(root, "dist", "veriq-action.tgz");
fs.mkdirSync(path.dirname(out), { recursive: true });
// Sorted names, fixed owner and time: the same source always gives the same bundle
const tarball = execFileSync("tar", ["-c", "-f", "-", "--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--exclude=*.test.ts", "-C", root, ...entries], { maxBuffer: 256 * 1024 * 1024 });
const gz = zlib.gzipSync(tarball, { level: 9 });
fs.writeFileSync(out, gz);
const sha = crypto.createHash("sha256").update(gz).digest("hex");
console.log(`dist/veriq-action.tgz  ${(gz.length / 1024).toFixed(0)} KB  sha256 ${sha.slice(0, 16)}…`);
