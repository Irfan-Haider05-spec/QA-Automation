/**
 * JSON paths and value assertions, as data: used by API scenarios, database rules and test
 * cases. The engine evaluates them (src/core/json-assert.ts); the platform and the dashboard
 * only check that they are well formed.
 */
import { z } from "zod";

export const MAX_JSON_DEPTH = 64;
export type JsonPathSegment = { key: string } | { index: number };

/** `$`, `$.a.b`, `$.items[0]`, `$.items[-1]`, `$["odd key"]`, `$.items.length`. */
export function parsePath(path: string): JsonPathSegment[] {
  if (!path.startsWith("$")) throw new Error(`JSON path ${path} must start with $`);
  const out: JsonPathSegment[] = [];
  let i = 1;
  while (i < path.length) {
    if (path[i] === ".") {
      const m = /^[A-Za-z0-9_$-]+/.exec(path.slice(i + 1));
      if (!m) throw new Error(`Invalid JSON path ${path} at position ${i}`);
      out.push({ key: m[0] }); i += 1 + m[0].length;
    } else if (path[i] === "[") {
      const num = /^\[(-?\d{1,6})\]/.exec(path.slice(i));
      const str = /^\["((?:[^"\\]|\\.){1,200})"\]/.exec(path.slice(i));
      if (num) { out.push({ index: Number(num[1]) }); i += num[0].length; }
      else if (str) { out.push({ key: JSON.parse(`"${str[1]}"`) }); i += str[0].length; }
      else throw new Error(`Invalid JSON path ${path} at position ${i}`);
    } else throw new Error(`Invalid JSON path ${path} at position ${i}`);
    if (out.length > MAX_JSON_DEPTH) throw new Error(`JSON path ${path} is too deep`);
  }
  return out;
}

const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;
export const regexSchema = z.string().min(1).max(200).refine((r) => { try { new RegExp(r); return true; } catch { return false; } }, "Invalid regular expression");
export const jsonPathSchema = z.string().min(1).max(500).refine((p) => { try { parsePath(p); return true; } catch { return false; } }, "Invalid JSON path (use $.a.b[0])");

export interface Assertion {
  path: string; exists?: boolean; equals?: unknown; notEquals?: unknown; contains?: unknown; notContains?: unknown; matches?: string;
  type?: (typeof TYPES)[number]; gt?: number; gte?: number; lt?: number; lte?: number; length?: number; minLength?: number; maxLength?: number;
  oneOf?: unknown[]; every?: Assertion[]; some?: Assertion[];
}
export const assertionSchema: z.ZodType<Assertion> = z.lazy(() => z.object({
  path: jsonPathSchema,
  exists: z.boolean().optional(), equals: z.unknown().optional(), notEquals: z.unknown().optional(),
  contains: z.unknown().optional(), notContains: z.unknown().optional(), matches: regexSchema.optional(),
  type: z.enum(TYPES).optional(), gt: z.number().optional(), gte: z.number().optional(), lt: z.number().optional(), lte: z.number().optional(),
  length: z.number().int().min(0).optional(), minLength: z.number().int().min(0).optional(), maxLength: z.number().int().min(0).optional(),
  oneOf: z.array(z.unknown()).min(1).max(100).optional(),
  every: z.array(assertionSchema).min(1).max(50).optional(), some: z.array(assertionSchema).min(1).max(50).optional(),
}).strict().refine((a) => Object.keys(a).some((k) => k !== "path"), "Give the assertion an operator (equals, exists, type, …)")) as z.ZodType<Assertion>;
