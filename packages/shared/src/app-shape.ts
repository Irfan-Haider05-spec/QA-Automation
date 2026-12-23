/**
 * What the App Map knows about the inside of a route or a page: names and types, never values, and
 * the conditions under which the code refuses something.
 * CI and the checks collect it; people see it on the App map tab, and the Test Designer writes
 * test cases with it instead of guessing.
 */
import { z } from "zod";

const TYPES = ["string", "number", "integer", "boolean", "object", "array", "null", "unknown"] as const;
export type FieldType = (typeof TYPES)[number];

/** A field a route accepts, from its validation schema or OpenAPI: "email", "address.city", "items[].id" */
export const RouteFieldSchema = z.object({
  name: z.string().min(1).max(200),
  in: z.enum(["body", "query"]),
  type: z.enum(TYPES),
  required: z.boolean(),
  format: z.string().max(40).optional(),
  oneOf: z.array(z.string().max(60)).max(20).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
export type RouteField = z.infer<typeof RouteFieldSchema>;

/** A field a GET route answered with: "data[].id" is the id of each item in data */
export const AnswerFieldSchema = z.object({ path: z.string().min(1).max(300), type: z.enum(TYPES) });
export type AnswerField = z.infer<typeof AnswerFieldSchema>;

export const PageLabelsSchema = z.object({
  headings: z.array(z.string().max(60)).max(15),
  buttons: z.array(z.string().max(60)).max(25),
  fields: z.array(z.string().max(60)).max(25),
  columns: z.array(z.string().max(60)).max(25),
});
export type PageLabels = z.infer<typeof PageLabelsSchema>;

/** A refusal the code states: "amount > paid" → 400 "Can't refund more than was paid" */
export const CODE_RULE_LIMITS = { when: 300, says: 200, at: 200, perRoute: 12, perPage: 20 } as const;
export const CodeRuleSchema = z.object({
  /** The condition as it stands in the code, secrets taken out */
  when: z.string().min(1).max(CODE_RULE_LIMITS.when),
  /** The message of the refusal */
  says: z.string().max(CODE_RULE_LIMITS.says).optional(),
  status: z.number().int().min(400).max(499).optional(),
  /** File and line in the repository */
  at: z.string().min(1).max(CODE_RULE_LIMITS.at),
});
export type CodeRule = z.infer<typeof CodeRuleSchema>;

export const SHAPE_LIMITS = { requestFields: 60, answerFields: 60, answers: 500 } as const;

/** A key that is a name in the code, not data used as a key (an id, an email, a date) */
const isName = (k: string) => /^[A-Za-z_$][\w$-]{0,60}$/.test(k) && !/\d{4}/.test(k) && !/[0-9a-f]{12}/i.test(k);
const typeOf = (v: unknown): FieldType => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v === "string" || typeof v === "boolean" || typeof v === "object" ? typeof v as FieldType : "unknown");

/** The names and types in a JSON answer. Nothing of its values, and nothing below a key that is data itself. */
export function answerFields(answer: unknown): AnswerField[] {
  const out = new Map<string, FieldType>();
  const walk = (v: unknown, path: string, depth: number) => {
    if (out.size > SHAPE_LIMITS.answerFields * 4) return;
    const type = typeOf(v), was = out.get(path);
    if (path && (!was || was === "null" || (was === "integer" && type === "number"))) out.set(path, type);
    if (depth > 6) return;
    // Items can differ: the first few together show the fields
    if (Array.isArray(v)) for (const item of v.slice(0, 5)) walk(item, `${path}[]`, depth + 1);
    else if (v && typeof v === "object") {
      const keys = Object.keys(v);
      if (keys.length > 80 || !keys.every(isName)) return;
      for (const k of keys) walk((v as Record<string, unknown>)[k], path ? `${path}.${k}` : k, depth + 1);
    }
  };
  walk(answer, "", 0);
  return [...out].filter(([p]) => p.length <= 300).slice(0, SHAPE_LIMITS.answerFields).map(([path, type]) => ({ path, type }));
}
