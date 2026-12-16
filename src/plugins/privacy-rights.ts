/**
 * Users can delete their account and their personal data goes with it (readiness
 * "account-deletion"), and users can download their personal data (readiness "data-export").
 *
 * An estimate, read from the API's routes and the code (Node.js, Python, PHP): no request is
 * made and no account is deleted, so every finding says "estimate" and has low or medium
 * confidence. Only for apps with user accounts (a sign-up or register route, or a user model).
 *  - Deletion: a DELETE on /me, /account, /profile, /users/me, or a route or handler named for
 *    deleting, closing or erasing an account. When the handler only marks the account deleted
 *    (deletedAt, isDeleted, status = "deleted") and neither removes nor anonymises anything, the
 *    personal data stays: reported.
 *  - Export: a route or handler that exports or downloads the user's own data.
 * Apple's App Store and Google Play require in-app account deletion for apps that let users
 * sign up; GDPR gives users in the EU both rights.
 */
import { z } from "zod";
import type { RunContext } from "../core/context.js";
import { around, codeFiles, lineOf, type CodeFile } from "../core/code-scan.js";
import { SkipError, type CaseResult, type Finding, type QaPlugin } from "../core/types.js";

export const privacyRightsSchema = z.object({
  /** Routes that do it, when VeriQ can't recognise them: "DELETE /api/v1/customers/self" */
  deletionRoute: z.string().max(300).optional(),
  exportRoute: z.string().max(300).optional(),
}).strict();

const SELF = "(me|self|account|profile|users?\\/me|users?\\/self|my-?account|current-?user)";
const DELETE_PATH = new RegExp(`(delete|close|remove|erase|deactivate|terminate|destroy)[-_]?(my[-_]?)?(account|profile|user|me)|account[-_/](delete|close|removal|erase|deletion|deactivate)|gdpr[-_/](delete|erase|erasure)|forget[-_]?me|right[-_]to[-_]be[-_]forgotten`, "i");
const DELETE_HANDLER = /\b(delete|destroy|close|remove|erase|deactivate)_?(My)?(Account|Me|Profile|Self|CurrentUser|OwnAccount)\b|\b(delete|destroy|close|erase)_(my_)?(account|profile|me|self)\b|\banonymi[sz]e_?(User|Account|Customer)\b/i;
const EXPORT_PATH = /(export|download|takeout|portability)[-_/]?(my[-_/]?)?(data|account|profile|info)|(data|account|profile|gdpr)[-_/](export|download|portability)|my[-_]?data/i;
const EXPORT_HANDLER = /\b(export|download)_?(My|User|Account|Profile|Personal|Customer)_?(Data|Info|Archive)\b|\b(export|download)_(my|user|account|personal)_(data|info)\b|\bdataExport\b|\bportability\b/i;
const SIGNUP = /sign-?up|register|registration|create-?account|onboard/i;

export interface RightsFound { accounts: boolean; deletion: Array<{ where: string; how: string }>; softOnly: Array<{ where: string }>; exports: Array<{ where: string; how: string }> }

export function findRights(routes: Array<{ method: string; path: string }>, files: CodeFile[]): RightsFound {
  const accounts = routes.some((r) => SIGNUP.test(r.path)) || files.some((f) => /\b(model\s+User\b|class\s+User\b|class\s+\w*User\w*\(AbstractUser|AbstractBaseUser|Authenticatable|model\(\s*['"]User['"]|createUserWithEmailAndPassword|\/register['"`]|\/signup['"`]|['"`]\/sign-up)/.test(f.text));
  const deletion: RightsFound["deletion"] = [], exports: RightsFound["exports"] = [], softOnly: RightsFound["softOnly"] = [];
  for (const r of routes) {
    const p = r.path.toLowerCase();
    if ((r.method === "DELETE" && new RegExp(`/${SELF}/?$`, "i").test(p)) || DELETE_PATH.test(p)) deletion.push({ where: `${r.method} ${r.path}`, how: "route" });
    if (EXPORT_PATH.test(p) && !/admin|report|csv|orders|transactions|invoices/.test(p)) exports.push({ where: `${r.method} ${r.path}`, how: "route" });
  }
  for (const f of files) {
    // Route paths written in the code (any framework), and handlers named for it
    for (const m of f.text.matchAll(/['"`](\/[\w\-/:{}<>.]*)['"`]/g)) {
      const p = m[1];
      if (DELETE_PATH.test(p)) deletion.push({ where: `${f.rel}:${lineOf(f.text, m.index!)}`, how: `path ${p}` });
      if (EXPORT_PATH.test(p) && !/admin|report|orders|transactions|invoices/.test(p)) exports.push({ where: `${f.rel}:${lineOf(f.text, m.index!)}`, how: `path ${p}` });
    }
    for (const m of f.text.matchAll(new RegExp(DELETE_HANDLER.source, "gi"))) {
      const where = `${f.rel}:${lineOf(f.text, m.index!)}`;
      deletion.push({ where, how: `handler ${m[0]}` });
      const body = around(f.text, m.index!, 0, 30);
      const soft = /deleted_?at|is_?deleted|softDelete|\.delete\(\s*\)\s*;?\s*\/\/\s*soft|status\s*[:=]\s*['"](deleted|inactive|closed)|deactivated|is_active\s*=\s*False|active\s*:\s*false/i.test(body);
      const hard = /deleteOne\(|deleteMany\(|findByIdAndDelete\(|\.destroy\(|forceDelete\(|DELETE\s+FROM|\.delete\(\s*\)|\.delete\(\s*\{|\.remove\(|anonymi[sz]|\bnull\b[\s\S]{0,40}email|email\s*[:=]\s*[`'"][^`'"]*(deleted|anonym|removed)/i.test(body);
      if (soft && !hard) softOnly.push({ where });
    }
    for (const m of f.text.matchAll(new RegExp(EXPORT_HANDLER.source, "gi"))) exports.push({ where: `${f.rel}:${lineOf(f.text, m.index!)}`, how: `handler ${m[0]}` });
  }
  return { accounts, deletion, softOnly, exports };
}

export const privacyRightsPlugin: QaPlugin = {
  name: "privacy-rights",
  layer: "static",
  description: "Users can delete their account (with their personal data) and download their data: an estimate from the API's routes and the code",
  usesTarget: () => false,
  async run(ctx: RunContext) {
    const s = privacyRightsSchema.parse(ctx.config.pluginSettings?.["privacy-rights"] ?? {});
    const files = ctx.config.backend.none ? [] : codeFiles(ctx.config.backend.dir);
    const routes = ctx.routes.map((r) => ({ method: r.method.toUpperCase(), path: r.apiPath ?? r.path }));
    if (!files.length && !routes.length) throw new SkipError("No backend source or routes to read");
    const found = findRights(routes, files);
    if (s.deletionRoute) found.deletion.unshift({ where: s.deletionRoute, how: "configured" });
    if (s.exportRoute) found.exports.unshift({ where: s.exportRoute, how: "configured" });
    if (!found.accounts && !found.deletion.length) throw new SkipError("No user accounts found (no sign-up route or user model), so there is no account to delete or export");
    const findings: Finding[] = [], cases: CaseResult[] = [];
    if (!found.deletion.length) findings.push({ plugin: "privacy-rights", severity: "medium", category: "quality", confidence: "low", target: ctx.config.backend.dir, key: "no-deletion", readiness: ["account-deletion"],
      title: "Users can't delete their account (estimate)",
      detail: "No route or handler that deletes or closes the user's own account was found among the API's routes and the code. Apple's App Store and Google Play require in-app account deletion for apps where users sign up, and GDPR gives EU users the right to erasure. This is read from names, so a differently named route may exist: if so, set pluginSettings[\"privacy-rights\"].deletionRoute.",
      remediation: "Add an authenticated DELETE /me (or /account) that deletes or anonymises the user's personal data (profile, addresses, devices, tokens) and their content, signs them out everywhere, and keeps only what the law requires (invoices) without their identity." });
    for (const s2 of found.softOnly) findings.push({ plugin: "privacy-rights", severity: "low", category: "quality", confidence: "low", target: s2.where, key: `soft:${s2.where}`, readiness: ["account-deletion"],
      title: "Account deletion only hides the account (estimate)",
      detail: `${s2.where}: the handler marks the account deleted but neither removes nor anonymises anything, so name, email, phone and history stay in the database.`,
      remediation: "After the grace period (or at once), erase or anonymise the personal fields and related personal data; keep a record of the deletion, not of the person." });
    if (!found.exports.length) findings.push({ plugin: "privacy-rights", severity: "low", category: "quality", confidence: "low", target: ctx.config.backend.dir, key: "no-export", readiness: ["data-export"],
      title: "Users can't download their data (estimate)",
      detail: "No route or handler that exports the user's own data was found. Under GDPR (data portability), EU users can ask for it in a machine-readable form; without a feature, each request is handled by hand within a month. If one exists under another name, set pluginSettings[\"privacy-rights\"].exportRoute.",
      remediation: "Add an authenticated export (GET /me/export) that returns the user's profile and content as JSON (or a ZIP sent by email for large accounts), rate-limited." });
    cases.push({ name: `account deletion (estimate): ${found.deletion.length ? found.deletion.slice(0, 3).map((d) => `${d.where} (${d.how})`).join("; ") : "none found"}${found.softOnly.length ? ", hides only" : ""}`,
      status: !found.deletion.length || found.softOnly.length ? "failed" : "passed", tags: ["readiness:account-deletion"] });
    cases.push({ name: `data export (estimate): ${found.exports.length ? found.exports.slice(0, 3).map((d) => `${d.where} (${d.how})`).join("; ") : "none found"}`, status: found.exports.length ? "passed" : "failed", tags: ["readiness:data-export"] });
    return { findings, cases };
  },
};
