#!/usr/bin/env node
/**
 * Bundle the engine + CLI into a single self-contained file (dist/veriq.mjs) so VeriQ
 * can run on a project without cloning this monorepo. @qa/shared and all local source
 * are inlined; the real npm dependencies stay external (installed alongside the published
 * package). The user's qa.config.ts is still loaded at runtime via tsx, so nothing about
 * how a run behaves changes — this only changes how the CLI is delivered.
 */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
// Keep real dependencies external (they install with the package); bundle everything else,
// including @qa/shared. Cover subpath imports (playwright/test, lighthouse/core/...).
const external = Object.keys(pkg.dependencies ?? {}).flatMap((d) => [d, `${d}/*`]);

await build({
  entryPoints: [path.join(root, "src/cli.ts")],
  outfile: path.join(root, "dist/veriq.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external,
  logLevel: "info",
});
