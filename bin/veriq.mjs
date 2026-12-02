#!/usr/bin/env node
// Published entry point (`veriq` / `qa`). In this repo it runs the TypeScript source, so
// development and tests always use fresh code; the published package ships no source, so it
// runs the bundled engine (dist/veriq.mjs) instead. tsx is loaded either way so the user's
// qa.config.ts — a TypeScript file — imports at runtime; tsx and the runtime deps resolve
// from this package. Behaviour is identical to `node bin/qa.mjs`; only delivery differs.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, "src/cli.ts");
const entry = fs.existsSync(src) ? src : path.join(root, "dist/veriq.mjs");
const tsx = import.meta.resolve("tsx");
const r = spawnSync(process.execPath, ["--import", tsx, entry, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 2);
