/**
 * GET /orgs/:orgId/projects/:projectId/app-map: the project's App Map (packages/shared/src/app-map.ts).
 * Any member who can see the project can read it: it holds account names and roles, never their
 * logins. ?download=1 sends it as a file.
 */
import { Router } from "express";
import { z } from "zod";
import { auth } from "../../middleware/auth.js";
import { handle, validate } from "../../lib/http.js";
import { loadProject, scoped } from "../../lib/context.js";
import { buildAppMap } from "../../lib/app-map.js";

export const AppMapRouter = Router({ mergeParams: true });

AppMapRouter.get(
  "/",
  auth(),
  validate({ query: z.object({ download: z.enum(["1"]).optional() }).strict() }),
  handle(async (req, res) => {
    const map = await scoped(req, async (q) => {
      await loadProject(q, req, req.params.projectId);
      return buildAppMap(q, req.params.projectId);
    });
    res.set("cache-control", "no-store");
    if (req.query.download) {
      const slug = map.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "project";
      res.set("content-disposition", `attachment; filename="${slug}-app-map.json"`);
    }
    res.json(map);
  }),
);
