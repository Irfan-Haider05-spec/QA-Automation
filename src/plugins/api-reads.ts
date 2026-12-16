/**
 * Read-only GETs of the API's list routes (no path parameters, or all of them configured in
 * target.pathParams), each with an account whose role may use it. Shared by the checks that
 * read responses (pagination, time format) so a run asks the API once per route.
 */
import type { RunContext } from "../core/context.js";
import { fillParams, type HttpResponse } from "../core/http.js";
import type { RouteInfo } from "../core/types.js";
import { isNotMountedResponse, routeKey } from "./util.js";

export interface Read { route: RouteInfo; key: string; path: string; headers?: Record<string, string>; res: HttpResponse }

const cache = new WeakMap<RunContext, Promise<Read[]>>();
export const MAX_READS = 25;

export function readGets(ctx: RunContext): Promise<Read[]> {
  let p = cache.get(ctx);
  if (!p) { p = load(ctx); cache.set(ctx, p); }
  return p;
}

async function load(ctx: RunContext): Promise<Read[]> {
  const out: Read[] = [];
  if (!ctx.http) return out;
  for (const r of ctx.targetRoutes) {
    if (out.length >= MAX_READS) break;
    if (r.method !== "GET") continue;
    const params = [...r.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    if (params.some((n) => !(n in ctx.config.target.pathParams))) continue;
    let headers: Record<string, string> | undefined;
    if (r.authRequired) {
      const label = ctx.auth?.accountForRoles(r.roles);
      headers = label ? await ctx.auth!.header(label).catch(() => undefined) : undefined;
      if (!headers) continue;
    }
    const path = fillParams(r.path, ctx.config.target.pathParams);
    const res = await ctx.http.send({ method: "GET", path, headers, retry: false });
    if (res.networkError || res.status < 200 || res.status >= 300 || isNotMountedResponse(res.status, res.text)) continue;
    out.push({ route: r, key: routeKey(r), path, headers, res });
  }
  return out;
}

/** The records of a list answer: the body itself, or its main array (data, items, results…) */
export function listOf(body: unknown): { items: unknown[]; at: string } | null {
  if (Array.isArray(body)) return { items: body, at: "" };
  if (!body || typeof body !== "object") return null;
  const o = body as Record<string, unknown>;
  for (const k of ["data", "items", "results", "docs", "records", "rows", "list", "entries", "nodes", "edges", "content", "hits"]) {
    if (Array.isArray(o[k])) return { items: o[k] as unknown[], at: k };
    // { data: { items: [...] } }
    if (o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) {
      const inner = listOf(o[k]);
      if (inner && inner.at) return { items: inner.items, at: `${k}.${inner.at}` };
    }
  }
  // Else the largest array of objects at the top level
  const arrays = Object.entries(o).filter(([, v]) => Array.isArray(v) && (v as unknown[]).every((x) => x && typeof x === "object")) as Array<[string, unknown[]]>;
  arrays.sort((a, b) => b[1].length - a[1].length);
  return arrays[0] ? { items: arrays[0][1], at: arrays[0][0] } : null;
}
