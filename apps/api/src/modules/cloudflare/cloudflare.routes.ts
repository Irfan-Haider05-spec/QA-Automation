/**
 * A project's Cloudflare token: lets each CI run allow its own runner's IP through Cloudflare's
 * bot protection for the run and remove it afterwards. Checked against Cloudflare before it is
 * saved, encrypted in the vault, never shown again; the dashboard sees only the zones it works on.
 */
import { Router } from "express";
import { z } from "zod";
import { checkToken, CloudflareError, CLOUDFLARE_TOKEN_RE } from "@qa/shared";
import { auth } from "../../middleware/auth.js";
import { badRequest, handle, validate } from "../../lib/http.js";
import { audit, deps, loadProject, scoped } from "../../lib/context.js";

export const CloudflareRouter = Router({ mergeParams: true });

const status = (r: { cloudflare_zones: string[] | null; cloudflare_set_at: Date | null }) =>
  r.cloudflare_set_at ? { configured: true, zones: r.cloudflare_zones ?? [], setAt: r.cloudflare_set_at } : { configured: false, zones: [], setAt: null };

CloudflareRouter.get("/", auth("owner", "admin", "developer"), validate({}), handle(async (req, res) => {
  const row = await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    const [r] = await q<any>("select cloudflare_zones, cloudflare_set_at from projects where id = $1", [req.params.projectId]);
    return r;
  });
  res.json({ cloudflare: status(row) });
}));

CloudflareRouter.put("/", auth("owner", "admin"), validate({ body: z.object({ token: z.string().trim().regex(CLOUDFLARE_TOKEN_RE, "doesn't look like a Cloudflare API token") }).strict() }), handle(async (req, res) => {
  const { vault, config } = deps(req);
  await scoped(req, (q) => loadProject(q, req, req.params.projectId));
  let zones;
  try {
    zones = await checkToken({ token: req.body.token, apiUrl: config.CLOUDFLARE_API_URL });
  } catch (e) {
    if (e instanceof CloudflareError) throw badRequest(`This token can't be used: ${e.message}`);
    throw e;
  }
  const names = zones.map((z) => z.name);
  const row = await scoped(req, async (q) => {
    const [r] = await q<any>("update projects set cloudflare_token_blob = $2, cloudflare_zones = $3, cloudflare_set_at = now() where id = $1 returning cloudflare_zones, cloudflare_set_at",
      [req.params.projectId, vault.encrypt(req.body.token, `${req.member!.orgId}:cloudflare:${req.params.projectId}`), names]);
    await audit(q, req, "cloudflare.token_set", "project", req.params.projectId, { zones: names });
    return r;
  });
  res.json({ cloudflare: status(row) });
}));

CloudflareRouter.delete("/", auth("owner", "admin"), validate({}), handle(async (req, res) => {
  await scoped(req, async (q) => {
    await loadProject(q, req, req.params.projectId);
    await q("update projects set cloudflare_token_blob = null, cloudflare_zones = null, cloudflare_set_at = null where id = $1", [req.params.projectId]);
    await audit(q, req, "cloudflare.token_removed", "project", req.params.projectId, {});
  });
  res.status(204).end();
}));
