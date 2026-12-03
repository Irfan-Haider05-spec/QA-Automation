/**
 * The VeriQ GitHub Action as a tarball (scripts/build-action-bundle.mjs), served to CI with a
 * project API key. Read once and kept in memory; re-read when the file changes (local builds).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";

export interface ActionBundle { data: Buffer; sha256: string; etag: string }

/** <repo>/dist/veriq-action.tgz: where the build script writes it and the Docker image keeps it */
const DEFAULT_PATH = fileURLToPath(new URL("../../../../dist/veriq-action.tgz", import.meta.url));

let cached: { path: string; mtimeMs: number; bundle: ActionBundle } | undefined;

export function actionBundle(config: Config): ActionBundle | undefined {
  const file = config.ACTION_BUNDLE_PATH ?? DEFAULT_PATH;
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return undefined; }
  if (cached?.path === file && cached.mtimeMs === stat.mtimeMs) return cached.bundle;
  const data = fs.readFileSync(file);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  cached = { path: file, mtimeMs: stat.mtimeMs, bundle: { data, sha256, etag: `"${sha256}"` } };
  return cached.bundle;
}
