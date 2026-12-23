/** The fields a route accepts, read from an OpenAPI document (written by hand, or built from the code's validation schemas). */
import { SHAPE_LIMITS, type FieldType, type RouteField } from "@qa/shared";
import { resolveRef } from "./import.js";

const KNOWN = new Set<FieldType>(["string", "number", "integer", "boolean", "object", "array"]);

export function requestFields(doc: Record<string, any>, method: string, path: string): RouteField[] {
  const op = doc.paths?.[path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")]?.[method.toLowerCase()];
  if (!op) return [];
  const out: RouteField[] = [];
  const add = (where: RouteField["in"], name: string, raw: any, required: boolean, depth: number) => {
    if (out.length >= SHAPE_LIMITS.requestFields || name.length > 200) return;
    let s = resolveRef(doc, raw) ?? {};
    // "a string or nothing" and a refined type are still that type
    const parts = [...(s.allOf ?? []), ...(s.anyOf ?? s.oneOf ?? [])].map((x) => resolveRef(doc, x)).filter((x) => x && x.type !== "null");
    if (!s.type && parts.length) s = { ...parts[0], ...s, type: parts[0].type };
    const type = (Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type) as FieldType;
    const min = s.minimum ?? s.minLength ?? s.minItems, max = s.maximum ?? s.maxLength ?? s.maxItems;
    if (name) out.push({
      name, in: where, type: KNOWN.has(type) ? type : "unknown", required,
      ...(typeof s.format === "string" ? { format: s.format.slice(0, 40) } : {}),
      ...(Array.isArray(s.enum) && s.enum.length && s.enum.every((v: unknown) => typeof v === "string" && v.length <= 60) ? { oneOf: s.enum.slice(0, 20) } : {}),
      ...(typeof min === "number" ? { min } : {}), ...(typeof max === "number" ? { max } : {}),
    });
    if (depth >= 3) return;
    if (type === "object" || s.properties) for (const [k, v] of Object.entries<any>(s.properties ?? {})) add(where, name ? `${name}.${k}` : k, v, (s.required ?? []).includes(k), depth + 1);
    else if (type === "array" && s.items) {
      const item = resolveRef(doc, s.items);
      for (const [k, v] of Object.entries<any>(item?.properties ?? {})) add(where, `${name}[].${k}`, v, (item.required ?? []).includes(k), depth + 1);
    }
  };
  for (const p of op.parameters ?? []) {
    const param = resolveRef(doc, p);
    if (param?.in === "query" && typeof param.name === "string") add("query", param.name, param.schema, !!param.required, 2);
  }
  const body = resolveRef(doc, op.requestBody)?.content?.["application/json"]?.schema;
  if (body) add("body", "", body, true, 0);
  return out;
}
