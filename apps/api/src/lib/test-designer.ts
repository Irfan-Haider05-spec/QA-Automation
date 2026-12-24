/**
 * The Test Designer's thinking, without its queue (design-jobs.ts): what a project has to write
 * tests for, what the model is told about one part of it, and how its answer becomes test cases.
 *
 * The model only chooses: which route, as whom, with which values, and what to check, from the
 * lists of the App Map. It never writes a URL, a status code or a JSON path. This code turns its
 * choices into the test-case format and leaves out every case that names something VeriQ doesn't
 * know, contradicts what it knows, or repeats what VeriQ's own checks do. Each refusal says why.
 */
import { z } from "zod";
import { TestCaseSpecSchema, type AnswerField, type AppMap, type Assertion, type CodeRule, type RouteField, type TestCaseInput, type TestCaseSpec } from "@qa/shared";

type Route = NonNullable<AppMap["api"]>["routes"][number];
type Page = AppMap["dashboards"][number]["pages"][number];
export type DesignPart = { area: string; name: string } & ({ kind: "api"; routes: string[] } | { kind: "page"; app: string; path: string });
export interface DesignArea {
  id: string; kind: "api" | "page"; name: string; app: string | null;
  /** Routes of the module (1 for a page), and for how many VeriQ knows the fields or the labels */
  size: number; known: number;
  /** Refusals VeriQ read in its code */
  rules: number;
  /** AI calls it takes; 0 for a page whose labels aren't known, which can't be chosen */
  parts: number;
}

export const DESIGN_RULES = {
  /** AI calls of one job */
  maxParts: 20,
  maxNotes: 2000,
  /** Automatic and manual cases asked for per part */
  casesPerPart: 4, manualPerPart: 2,
  /** Longest answer: a page has fewer cases, and more to read */
  answerTokens: { api: 2400, page: 1600 },
  /** Rules the model may state per part, and refusals of the code it is shown per route and page */
  rulesPerPart: 4, codeRules: { route: 6, page: 14 },
  /** Room in the prompt for a page's refusals, and for each kind of its labels, in bytes */
  pageBytes: { rules: 2200, labels: 700 },
  routesPerPart: 8, factsPerPart: 4000,
} as const;

const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
const params = (path: string) => path.match(/:[A-Za-z0-9_]+/g) ?? [];
/** As many of the texts, from the first, as fit */
function within(texts: string[], bytes: number): string[] {
  let used = 0;
  const end = texts.findIndex((t) => (used += Buffer.byteLength(t) + 2) > bytes);
  return end < 0 ? texts : texts.slice(0, end);
}
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ─── What there is to test ───────────────────────────────────────────────────

/** Routes a case can call: not the login (every case logs in), the health check, or file uploads */
const usable = (m: AppMap) => (m.api?.routes ?? []).filter((r) => !r.multipart && r.path !== m.api!.login.path && !r.path.endsWith(m.api!.healthPath) && !/\/(?:logout|refresh(?:-token)?)$/i.test(r.path));
/** Pages with a fixed address: one with an id in it exists only as long as its record does */
function fixedPages(m: AppMap, app: string): Page[] {
  const pages = (m.dashboards.find((d) => d.name === app)?.pages ?? []).filter((p) => p.path === p.template && (p.status ?? 200) < 400);
  // The title and menu around every page: seeing them says nothing about the page itself
  const labelled = pages.filter((p) => labelsOf(p).length), onPages = new Map<string, number>();
  for (const p of labelled) for (const l of new Set(labelsOf(p))) onPages.set(l, (onPages.get(l) ?? 0) + 1);
  const around = (l: string) => labelled.length >= 3 && onPages.get(l)! > labelled.length * 0.8;
  return pages.map((p) => {
    if (!p.labels || labelsOf(p).every(around)) return p;
    const own = (v: string[]) => v.filter((l) => !around(l));
    return { ...p, labels: { headings: own(p.labels.headings), buttons: own(p.labels.buttons), fields: own(p.labels.fields), columns: own(p.labels.columns) } };
  });
}

export function planParts(m: AppMap): { areas: DesignArea[]; parts: DesignPart[] } {
  const areas: DesignArea[] = [], parts: DesignPart[] = [];
  const modules = new Map<string, Route[]>();
  for (const r of usable(m)) modules.set(r.module, [...(modules.get(r.module) ?? []), r]);
  for (const [module, routes] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
    const area = `api:${module}`, groups: Route[][] = [];
    let size = 0;
    for (const r of routes) {
      const n = routeFacts("R1", r, new Evidence()).length;
      if (!groups.length || groups.at(-1)!.length >= DESIGN_RULES.routesPerPart || size + n > DESIGN_RULES.factsPerPart) { groups.push([]); size = 0; }
      groups.at(-1)!.push(r); size += n;
    }
    groups.forEach((g, i) => parts.push({ area, name: groups.length > 1 ? `${module} (${i + 1} of ${groups.length})` : module, kind: "api", routes: g.map(key) }));
    areas.push({ id: area, kind: "api", name: module, app: null, size: routes.length, known: routes.filter((r) => r.fields?.length || readable(r).length).length, rules: routes.reduce((n, r) => n + (r.rules?.length ?? 0), 0), parts: groups.length });
  }
  for (const d of m.dashboards) for (const p of fixedPages(m, d.name)) {
    // Without its labels a model could only guess what the page shows
    const area = `page:${d.name}:${p.path}`, known = labelsOf(p).length ? 1 : 0;
    if (known) parts.push({ area, name: `${d.name} ${p.path}`, kind: "page", app: d.name, path: p.path });
    areas.push({ id: area, kind: "page", name: p.path, app: d.name, size: 1, known, rules: p.rules?.length ?? 0, parts: known });
  }
  return { areas, parts };
}

// ─── What the model is told ──────────────────────────────────────────────────

const labelsOf = (p: Page) => (p.labels ? [...p.labels.headings, ...p.labels.buttons, ...p.labels.fields, ...p.labels.columns] : []);
function fieldFacts(f: RouteField): string {
  const limits = [f.required ? "required" : "", f.in === "query" ? "in the query" : "", f.format ?? "", f.oneOf ? `one of ${f.oneOf.join("|")}` : "",
    f.min !== undefined ? `min ${f.min}` : "", f.max !== undefined ? `max ${f.max}` : ""].filter(Boolean);
  return `${f.name} ${f.type}${limits.length ? ` (${limits.join(", ")})` : ""}`;
}
/** Fields of an answer that a check can name: a list itself, not "each item of it" */
const readable = (r: Route) => (r.answer ?? []).filter((a) => !a.path.endsWith("[]") && a.type !== "null" && a.type !== "unknown");
function routeFacts(ref: string, r: Route, seen: Evidence): string {
  const who = r.access === "public" ? "anyone" : r.access === "login" ? "any logged-in user" : `only ${r.roles.join(", ")}`;
  return [`${ref} ${key(r)}, for ${who}`,
    ...(r.fields?.length ? [`  takes ${r.fields.slice(0, 25).map(fieldFacts).join("; ")}`] : ["GET", "DELETE"].includes(r.method) ? [] : ["  what it takes isn't known: don't use it"]),
    ...(readable(r).length ? [`  answers ${readable(r).slice(0, 30).map((a) => `${a.path} ${a.type}`).join("; ")}`] : []),
    ...seen.facts(r.rules, DESIGN_RULES.codeRules.route).map((l) => `  ${l}`)].join("\n");
}
/** The refusals in the code that one question shows, by the name the model uses for each: C1, C2 */
class Evidence {
  readonly code = new Map<string, CodeRule>();
  facts(rules: CodeRule[] | undefined, max: number, bytes = Infinity): string[] {
    const lines = (rules ?? []).slice(0, max).map((r) => {
      const ref = `C${this.code.size + 1}`;
      this.code.set(ref, r);
      return `${ref} code refuses${r.status ? ` with ${r.status}` : ""}${r.says ? ` "${clip(r.says, 80)}"` : ""} when: ${clip(r.when, 150)}`;
    });
    const shown = within(lines, bytes);
    // A line that wasn't shown can't be what a rule rests on
    for (const l of lines.slice(shown.length)) this.code.delete(l.split(" ", 1)[0]);
    return shown;
  }
}

const EXAMPLE_API = JSON.stringify({ rules: [{ rule: "A booking is at most 30 days long", from: "C1" }, { rule: "No room is free", from: "map" }], cases: [{
  rule: "1", title: "A booking can't be longer than 30 days", why: "Long bookings block a room for other guests", expected: "The booking is refused as invalid", severity: "high",
  steps: [{ route: "R2", as: "guest", id: "none", send: [{ field: "room", value: "A{{unique}}" }, { field: "days", value: "31" }], answer: "invalid", check: [] }],
}, {
  rule: "2", title: "Every room in the list has a price above zero", why: "A free room loses money", expected: "Each room has a price of at least 1", severity: "medium",
  steps: [{ route: "R1", as: "guest", id: "none", send: [], answer: "ok", check: [{ field: "rooms[].price", rule: "at_least", value: "1" }] }],
}], manual: [] });
const EXAMPLE_PAGE = JSON.stringify({ rules: [{ rule: "Staff see every room with its price", from: "map" }, { rule: "A filter leaves only rooms that match", from: "map" }], cases: [{
  rule: "1", title: "The rooms page shows its table", why: "Staff can't work without the list", expected: "The page shows the heading Rooms and the column Price", severity: "high",
  steps: [{ do: "open", page: "P1" }, { do: "see", text: "Rooms" }, { do: "see", text: "Price" }],
}], manual: [{ rule: "2", title: "Filtering by floor leaves only that floor's rooms", why: "Staff give guests the wrong room otherwise", expected: "Only rooms of floor 2 are left", severity: "medium", steps: ["Open Rooms", "Choose floor 2 in the filter", "Compare the list with the floor plan"] }] });

const SYSTEM = "You are a careful software tester. You find the rules of one part of an app and write test cases for them, using only the facts you are given. You never invent a route, an account, a field or a button, and every rule rests on a fact. Fewer good test cases are better than many weak ones. Answer only with JSON.";

/** A rule the model stated, and what it rests on: a line of code, the team's words, or only the map */
export interface DesignRule { rule: string; from: "code" | "team" | "map"; code?: CodeRule }
interface Context { map: AppMap; part: DesignPart; notes: string | null; titles: string[] }
export interface Designed { specs: TestCaseSpec[]; leftOut: LeftOut[]; rules: DesignRule[] }
export interface Asked { system: string; prompt: string; schema: z.ZodType; read(answer: any): Designed }
export interface LeftOut { title: string; why: string }

/** What to ask about one part, and how to read the answer; null when the map no longer has the part */
export function askAbout(c: Context): Asked | null {
  return c.part.kind === "api" ? askAboutRoutes(c, c.part) : askAboutPage(c, c.part);
}

const oneOf = (names: string[]) => z.enum([...new Set(names)] as [string, ...string[]]);
const severity = z.enum(["critical", "high", "medium", "low"]);
// No length limits here: some model servers are very slow with them. Longer texts are cut when read.
/** The rule a case tests: its place in the list of rules */
const RULE_REFS = ["none", "1", "2", "3", "4"] as const;
const about = { rule: z.enum(RULE_REFS), title: z.string(), why: z.string(), expected: z.string(), severity };
const manual = z.array(z.object({ ...about, steps: z.array(z.string()).min(1).max(12) })).max(DESIGN_RULES.manualPerPart);

/** The rules come first in the answer: the model thinks before it writes cases, and people see what it went by */
const rulesOf = (c: Context, seen: Evidence) => z.array(z.object({ rule: z.string(), from: oneOf([...seen.code.keys(), ...(c.notes ? ["team"] : []), "map"]) })).max(DESIGN_RULES.rulesPerPart);
const rulesAsk = (c: Context, seen: Evidence) => [
  `First write "rules": what must always be true here for the business, at most ${DESIGN_RULES.rulesPerPart}, the most important first, each one short sentence.`,
  `- "from": ${[...(seen.code.size ? ["the line of code it comes from (C1, C2, …)"] : []), ...(c.notes ? ['"team" for what the team says'] : []), `"map" if it follows only from the ${c.part.kind === "api" ? "routes and fields" : "page"} above`].join(", ")}.`,
  `Then write test cases for these rules. "rule" is the number of the rule a case tests (1 is the first), or "none".`,
];
const shared = (c: Context) => [
  ...(c.notes ? ["What the team says must work. Test this first:", `"""`, c.notes, `"""`, ""] : []),
  ...(c.titles.length ? ["Test cases that exist already, don't repeat them:", ...c.titles.slice(0, 10).map((t) => `- ${clip(t, 80)}`), ""] : []),
];
const MANUAL_RULE = `"manual" is for what a person has to look at: at most ${DESIGN_RULES.manualPerPart}, each with steps in plain words. Leave it empty if there is nothing worth a person's time.`;

// ─── API routes ──────────────────────────────────────────────────────────────

const ANSWERS = { ok: undefined, invalid: [400, 422], not_found: [400, 404, 422], refused: [401, 403, 404], conflict: [400, 409, 422] } as const;
const RULES = ["exists", "not_empty", "equals", "at_least", "at_most"] as const;
interface ApiStep { route: string; as: string; id: string; send: Array<{ field: string; value: string }>; answer: keyof typeof ANSWERS; check: Array<{ field: string; rule: (typeof RULES)[number]; value: string }> }

function askAboutRoutes(c: Context, part: Extract<DesignPart, { kind: "api" }>): Asked | null {
  const routes = usable(c.map).filter((r) => part.routes.includes(key(r)));
  if (!routes.length) return null;
  const refs = new Map(routes.map((r, i) => [`R${i + 1}`, r]));
  const roles = new Map(c.map.environments.flatMap((e) => e.accounts.map((a) => [a.name, a.role] as const)));
  const accounts = [...roles.keys()].slice(0, 12), seen = new Evidence();
  const prompt = [
    `App: ${c.map.project.name}. Part: ${part.name}.`, "", ...shared(c),
    "Routes you can use:", ...[...refs].map(([ref, r]) => routeFacts(ref, r, seen)), "",
    `Accounts: ${[...accounts.map((a) => `${a} (${roles.get(a)})`), "nobody (not logged in)"].join(", ")}.`, "",
    ...rulesAsk(c, seen), "",
    "A step calls one route:",
    `- "id": for a route with an id in its path: "step1" takes the id from the answer of step 1, "unknown" uses an id that doesn't exist. Otherwise "none".`,
    `- "send": only fields the route takes, values as text. {{unique}} in a value makes it new each time. "ok" needs every required field with allowed values.`,
    `- "answer": ok, invalid (what was sent is wrong), not_found, refused, or conflict.`,
    `- "check": fields of the answer, only with "ok" and only fields listed after "answers".`,
    `Good test cases: limits of the fields, a rule about every item of a list, one account's record refused to another account with the same role, a list and then one of its records.`,
    `Don't test that a route answers, or that it refuses people without login or role: that is tested already.`, MANUAL_RULE, "",
    `Example for another app:`, EXAMPLE_API, "",
    `Write at most ${DESIGN_RULES.casesPerPart} test cases for ${part.name}.`,
  ].join("\n");
  // "none" gives a model that has to name a field, but has none to name, a way out
  const takes = oneOf(["none", ...routes.flatMap((r) => (r.fields ?? []).map((f) => f.name))]), answers = oneOf(["none", ...routes.flatMap((r) => readable(r).map((a) => a.path))]);
  const schema = z.object({
    rules: rulesOf(c, seen),
    cases: z.array(z.object({ ...about, steps: z.array(z.object({
      route: z.enum([...refs.keys()] as [string, ...string[]]), as: z.enum(["nobody", ...accounts]), id: z.enum(["none", "unknown", "step1", "step2", "step3"]),
      send: z.array(z.object({ field: takes, value: z.string() })).max(15), answer: z.enum(Object.keys(ANSWERS) as [keyof typeof ANSWERS]),
      check: z.array(z.object({ field: answers, rule: z.enum(RULES), value: z.string() })).max(5),
    })).min(1).max(5) })).max(DESIGN_RULES.casesPerPart),
    manual,
  });
  const read = (written: { steps: ApiStep[] }, rule: DesignRule | undefined): Partial<TestCaseInput> => {
    const x = { steps: written.steps.map((s) => ({ ...s, send: s.send.filter((f) => f.field !== "none"), check: s.check.filter((f) => f.field !== "none") })) };
    const saves: Array<Record<string, string>> = x.steps.map(() => ({}));
    let proves = false;
    const steps = x.steps.map((s, i) => {
      const r = refs.get(s.route)!, role = roles.get(s.as), n = i + 1;
      const allowed = r.access === "public" || (role !== undefined && (r.access === "login" || r.roles.includes(role)));
      const { path, from } = pathFor(r, s, i, x.steps, refs, saves);
      const owner = from === null ? null : x.steps[from].as;
      // The case is about a refusal of this very route that VeriQ read in the code: that is reason enough
      const stated = rule?.code && routes.some((y) => y === r && y.rules?.some((z) => z.at === rule.code!.at)) ? rule.code : undefined;
      const reason = !!c.notes || !!stated;
      if (allowed && s.answer === "refused" && (owner === null || owner === s.as) && !(stated && [401, 403].includes(stated.status ?? 0))) throw new Refused(`step ${n} expects ${s.as} to be refused, but ${s.as} may use ${key(r)}`);
      if (!allowed && s.answer !== "refused") throw new Refused(`step ${n} expects ${s.as} to use ${key(r)}, which is only for ${r.access === "login" ? "logged-in users" : r.roles.join(", ")}`);
      if (allowed && s.answer === "not_found" && s.id === "none") throw new Refused(`step ${n} expects nothing to be found, but looks for no record`);
      if (allowed && s.answer === "ok" && s.id === "unknown") throw new Refused(`step ${n} expects a record that doesn't exist to be found`);
      if (allowed && s.answer === "conflict" && !reason && !x.steps.slice(0, i).some((e) => e.route === s.route)) throw new Refused(`step ${n} expects a conflict, but nothing before it causes one`);
      const sent = requestFor(r, s, n, reason);
      if (s.check.length && s.answer !== "ok") throw new Refused(`step ${n} checks fields of an answer that is an error`);
      const checks = s.check.map((k) => assertionFor(r, k, n));
      if (checks.length || (allowed && s.answer !== "ok")) proves = true;
      return {
        account: s.as === "nobody" ? null : s.as,
        request: { method: r.method, path, ...sent },
        expect: { ...(ANSWERS[s.answer] ? { status: [...new Set([...ANSWERS[s.answer]!, ...(stated?.status ? [stated.status] : [])])].sort() } : {}), ...(checks.length ? { json: checks } : {}) },
      };
    });
    if (!proves) throw new Refused("VeriQ's own checks already test this: that the routes answer, and refuse who may not use them");
    return { kind: "api", account: steps[0].account, steps: steps.map((s, i) => ({ ...s, ...(Object.keys(saves[i]).length ? { save: saves[i] } : {}) })),
      source: [...new Set(x.steps.map((s) => key(refs.get(s.route)!)))].slice(0, 9).map((ref) => ({ kind: "code" as const, ref: clip(ref, 300) })) } as Partial<TestCaseInput>;
  };
  return { system: SYSTEM, prompt, schema, read: (a) => readCases(a, c, seen, read) };
}

class Refused extends Error {}

/** The path with its id: one that doesn't exist, or the id an earlier step's answer had */
function pathFor(r: Route, s: ApiStep, i: number, steps: ApiStep[], refs: Map<string, Route>, saves: Array<Record<string, string>>): { path: string; from: number | null } {
  const ids = params(r.path);
  if (!ids.length) return { path: r.path, from: null };
  if (ids.length > 1) throw new Refused(`${key(r)} needs more than one id, which VeriQ can't fill in yet`);
  if (s.id === "none") throw new Refused(`step ${i + 1} doesn't say which record ${key(r)} is about`);
  if (s.id === "unknown") return { path: r.path.replace(ids[0]!, "0".repeat(24)), from: null };
  const from = Number(s.id.slice(4)) - 1;
  if (from >= i) throw new Refused(`step ${i + 1} takes its id from a step that comes later`);
  const found = steps[from].answer === "ok" ? idPath(refs.get(steps[from].route)!.answer) : null;
  if (!found) throw new Refused(`VeriQ doesn't know where the id is in the answer of ${key(refs.get(steps[from].route)!)}`);
  const name = `id${from + 1}`;
  saves[from][name] = found;
  return { path: r.path.replace(ids[0]!, `{{${name}}}`), from };
}
/** The id of the first item of a list, or of the one record an answer holds */
function idPath(answer: AnswerField[] | undefined): string | null {
  const ids = (answer ?? []).map((a) => a.path).filter((p) => /(?:^|[.\]])_?(?:id|uuid)$/.test(p) && (p.match(/\[\]/g)?.length ?? 0) <= 1);
  const p = ids.sort((a, b) => a.split(".").length - b.split(".").length)[0];
  return p ? jsonPath(p.replace("[]", "[0]")) : null;
}
const an = (word: string) => `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
const jsonPath = (p: string) => (p ? (p.startsWith("[") ? `$${p}` : `$.${p}`) : "$");

const isTemplate = (v: string) => /\{\{\s*(?:unique|uniqueDigits|now|today)\s*\}\}/.test(v);
/** A value as the field's type; undefined when it can't be one */
function typed(value: string, type: string): unknown {
  const v = value.trim();
  if (type === "number" || type === "integer") return v !== "" && Number.isFinite(Number(v)) && (type === "number" || Number.isInteger(Number(v))) ? Number(v) : undefined;
  if (type === "boolean") return v === "true" ? true : v === "false" ? false : undefined;
  if (type === "array" || type === "object") {
    try { const j = JSON.parse(v); return Array.isArray(j) === (type === "array") && j !== null && typeof j === "object" ? j : undefined; } catch { return undefined; }
  }
  return value;
}
/** What is wrong with a value, by what VeriQ knows of the field */
function wrongWith(f: RouteField, raw: string): string | null {
  const v = typed(raw, f.type);
  if (v === undefined) return `${f.name} must be ${an(f.type)}`;
  if (typeof v === "string" && isTemplate(v)) return null;
  if (f.oneOf && !f.oneOf.includes(String(v))) return `${f.name} must be one of ${f.oneOf.join(", ")}`;
  const size = typeof v === "number" ? v : typeof v === "string" || Array.isArray(v) ? v.length : null;
  if (size !== null && f.min !== undefined && size < f.min) return `${f.name} is below its minimum of ${f.min}`;
  if (size !== null && f.max !== undefined && size > f.max) return `${f.name} is above its maximum of ${f.max}`;
  if (typeof v === "string" && f.format === "email" && !/^\S+@\S+\.\S+$/.test(v)) return `${f.name} must be an email address`;
  if (typeof v === "string" && f.format === "uuid" && !/^[0-9a-f-]{36}$/i.test(v)) return `${f.name} must be a UUID`;
  return null;
}
function requestFor(r: Route, s: ApiStep, n: number, hasReason: boolean) {
  const known = new Map((r.fields ?? []).map((f) => [f.name, f]));
  const writes = !["GET", "DELETE"].includes(r.method);
  if (writes && !known.size) throw new Refused(`VeriQ doesn't know what ${key(r)} takes`);
  const query: Record<string, string | number | boolean> = {}, body: Record<string, unknown> = {}, wrong: string[] = [], sent = new Set<string>();
  for (const { field, value } of s.send) {
    const f = known.get(field);
    if (!f) throw new Refused(`step ${n} sends "${clip(field, 60)}", which ${key(r)} isn't known to take`);
    const problem = wrongWith(f, value);
    if (problem) wrong.push(problem);
    const v = typed(value, f.type) ?? value;
    sent.add(field);
    if (f.in === "query") query[field] = typeof v === "object" ? value : v as string | number | boolean;
    else put(body, field.split("."), v);
  }
  const sentInside = (name: string) => [...sent].some((x) => x.startsWith(`${name}.`) || x.startsWith(`${name}[].`));
  for (const f of known.values()) {
    if (!f.required || sent.has(f.name) || sentInside(f.name)) continue;
    // A required field inside an object counts only when other fields of that object are sent
    const parent = f.name.replace(/(?:\[\])?\.[^.]+$/, "");
    if (parent === f.name || sentInside(parent)) wrong.push(`the required field ${f.name} is missing`);
  }
  if (s.answer === "ok" && wrong.length) throw new Refused(`step ${n} expects ${key(r)} to accept it, but ${wrong[0]}`);
  // "invalid" must break a limit that VeriQ can see, unless the team or the code states the rule
  if (s.answer === "invalid" && !wrong.length && !hasReason) throw new Refused(`step ${n} expects ${key(r)} to find something invalid, but nothing it sends breaks a known limit`);
  return { ...(Object.keys(query).length ? { query } : {}), ...(writes ? { json: body } : {}) };
}
/** Puts a value at a path such as address.city or items[].id (one item) */
function put(into: Record<string, unknown>, path: string[], value: unknown) {
  const [head, ...rest] = path, list = head.endsWith("[]"), name = list ? head.slice(0, -2) : head;
  if (!rest.length) { into[name] = value; return; }
  const has = Object.hasOwn(into, name) ? into[name] : undefined;
  const next = (list ? Array.isArray(has) && has[0] : has) as Record<string, unknown> | undefined;
  const child = next && typeof next === "object" ? next : {};
  into[name] = list ? [child] : child;
  put(child, rest, value);
}
function assertionFor(r: Route, k: ApiStep["check"][number], n: number): Assertion {
  const f = readable(r).find((a) => a.path === k.field);
  if (!f) throw new Refused(`step ${n} checks "${clip(k.field, 60)}", which the answer of ${key(r)} isn't known to have`);
  const numeric = f.type === "number" || f.type === "integer";
  const op = (): Omit<Assertion, "path"> => {
    if (k.rule === "exists") return { exists: true };
    if (k.rule === "not_empty") {
      if (f.type !== "array" && f.type !== "string") throw new Refused(`step ${n} checks that ${f.path} isn't empty, but it is ${an(f.type)}`);
      return { minLength: 1 };
    }
    // An answer's whole numbers can be a price or a rating: either kind of number is fine
    const v = typed(k.value, numeric ? "number" : f.type);
    if (v === undefined) throw new Refused(`step ${n} compares ${f.path} (${f.type}) with "${clip(k.value, 40)}"`);
    if (k.rule === "equals") return { equals: v };
    if (!numeric) throw new Refused(`step ${n} compares the size of ${f.path}, which isn't a number`);
    return k.rule === "at_least" ? { gte: v as number } : { lte: v as number };
  };
  const nest = (path: string): Assertion => {
    const at = path.indexOf("[].");
    return at < 0 ? { path: jsonPath(path), ...op() } : { path: jsonPath(path.slice(0, at)), every: [nest(path.slice(at + 3))] };
  };
  return nest(f.path);
}

// ─── Pages ───────────────────────────────────────────────────────────────────

/** Buttons that can change data by themselves: a case only looks, so it doesn't press them */
const CHANGES = /\b(?:save|submit|create|add|new|delete|remove|update|edit|confirm|approve|reject|send|pay|refund|publish|import|upload|invite|block|activate|deactivate|enable|disable|reset|log ?out|sign ?out)\b/i;
type PageStep = { do: "open"; page: string } | { do: "on_page"; page: string } | { do: "see"; text: string } | { do: "click"; text: string }

function askAboutPage(c: Context, part: Extract<DesignPart, { kind: "page" }>): Asked | null {
  const all = fixedPages(c.map, part.app), main = all.find((p) => p.path === part.path);
  if (!main || !labelsOf(main).length) return null;
  const refs = new Map([main, ...all.filter((p) => p !== main).slice(0, 11)].map((p, i) => [`P${i + 1}`, p]));
  const l = main.labels, lines = (name: string, v: string[] | undefined) => (v?.length ? [`  ${name}: ${within(v.map((x) => `"${x}"`), DESIGN_RULES.pageBytes.labels).join(", ")}`] : []);
  const buttons = (l?.buttons ?? []).filter((b) => !CHANGES.test(b));
  const seen = new Evidence(), code = seen.facts(main.rules, DESIGN_RULES.codeRules.page, DESIGN_RULES.pageBytes.rules);
  const headings = [...refs.values()].slice(1).flatMap((p) => p.labels?.headings.slice(0, 1) ?? []);
  const prompt = [
    `App: ${c.map.project.name}. Dashboard: ${part.app}. Page: ${part.path}.`, "", ...shared(c),
    `The page P1 ${part.path} shows:`, ...lines("headings", l?.headings), ...lines("buttons that change nothing", buttons), ...lines("fields", l?.fields), ...lines("table columns", l?.columns), ...code.map((x) => `  ${x}`), "",
    ...(refs.size > 1 ? ["Other pages:", ...[...refs].slice(1).map(([ref, p]) => `${ref} ${p.path}${p.labels?.headings[0] ? `, with the heading "${p.labels.headings[0]}"` : ""}`), ""] : []),
    ...rulesAsk(c, seen), "",
    "The browser is logged in already. A step is one of:",
    `- "open" a "page"`, `- "see" a "text": a heading, button, field or column listed above`,
    ...(buttons.length ? [`- "click" a "text": one of the buttons that change nothing`, `- "on_page": after a click, the browser is now on "page"`] : []),
    `Good test cases: the parts a user needs for one job on this page are all there; a click brings what it should.`,
    ...(code.length ? [`What the code refuses needs a form to be filled in: write those as "manual", with the exact values to type and the message to expect.`] : []),
    `Don't test that something unexpected or wrong is missing.`, MANUAL_RULE, "",
    "Example for another app:", EXAMPLE_PAGE, "", `Write at most 2 test cases for ${part.path}.`,
  ].join("\n");
  // Each kind of step can only name what fits it, so a small model has nothing to invent
  const pages = z.enum([...refs.keys()] as [string, ...string[]]);
  const step = z.union([
    z.object({ do: z.literal("open"), page: pages }),
    z.object({ do: z.literal("see"), text: oneOf([...labelsOf(main), ...headings]) }),
    ...(buttons.length ? [z.object({ do: z.literal("click"), text: oneOf(buttons) }), z.object({ do: z.literal("on_page"), page: pages })] : []),
  ]);
  const schema = z.object({ rules: rulesOf(c, seen), cases: z.array(z.object({ ...about, steps: z.array(step).min(2).max(8) })).max(2), manual });
  const read = (x: { steps: PageStep[] }): Partial<TestCaseInput> => {
    let on = main, moved = false;
    // The browser starts on no page: the one this is about, unless the first step says another
    const asked: PageStep[] = x.steps[0].do === "open" ? x.steps : [{ do: "open", page: "P1" }, ...x.steps];
    const steps = asked.map((s, i) => {
      const n = i + 1;
      if (s.do === "open") { on = refs.get(s.page)!; moved = false; return { do: "open", path: on.path }; }
      if (s.do === "on_page") {
        if (!moved) throw new Refused(`step ${n} checks the page right after opening it`);
        return { do: "atPath", path: refs.get(s.page)!.path };
      }
      if (s.do === "click") {
        if (!on.labels?.buttons.includes(s.text) || moved) throw new Refused(`step ${n} clicks "${clip(s.text, 60)}", which isn't a button VeriQ saw on that page`);
        moved = true;
        return { do: "click", on: { role: "button", name: s.text } };
      }
      // What a click brings isn't known; what a page shows when it opens is
      if (!moved && !labelsOf(on).includes(s.text)) throw new Refused(`step ${n} looks for "${clip(s.text, 60)}" on ${on.path}, where VeriQ hasn't seen it`);
      return { do: "see", text: s.text };
    });
    if (!steps.some((s) => s.do === "see" || s.do === "atPath")) throw new Refused("it checks nothing");
    return { kind: "browser", app: part.app, writes: false, steps, source: [{ kind: "page", ref: clip(`${part.app} ${part.path}`, 300) }] } as Partial<TestCaseInput>;
  };
  return { system: SYSTEM, prompt, schema, read: (a) => readCases(a, c, seen, read) };
}

// ─── Reading the answer ──────────────────────────────────────────────────────

/** A value that was hidden from the model can't be part of a test case */
const HIDDEN = /\[(?:SECRET|EMAIL|PHONE|CARD|ID_NUMBER|IBAN|IP|PERSONAL)_\d+\]/;

function readCases(answer: { rules: Array<{ rule: string; from: string }>; cases: any[]; manual: any[] }, c: Context, seen: Evidence, read: (x: any, rule: DesignRule | undefined) => Partial<TestCaseInput>): Designed {
  const stated = answer.rules.map((r): DesignRule => {
    const code = seen.code.get(r.from);
    return { rule: clip(r.rule.replace(/\s+/g, " ").trim(), 200), from: code ? "code" : r.from === "team" ? "team" : "map", ...(code ? { code } : {}) };
  });
  const specs: TestCaseSpec[] = [], leftOut: LeftOut[] = [];
  const titles = new Set(c.titles.map((t) => t.toLowerCase())), bodies = new Set<string>();
  const page = c.part.kind === "page" ? [{ kind: "page" as const, ref: clip(c.part.name, 300) }] : [];
  for (const [x, manual] of [...answer.cases.map((x) => [x, false] as const), ...answer.manual.map((x) => [x, true] as const)]) {
    const title = clip(String(x.title).replace(/\s+/g, " ").trim(), 150);
    const rule = stated[Number(x.rule) - 1];
    try {
      const made = manual ? { kind: "manual" as const, steps: x.steps.map((s: string) => clip(s.trim(), 500)).filter(Boolean), source: page } : read(x, rule);
      const source = [...(made.source ?? []).slice(0, 8), ...(rule?.code ? [{ kind: "code" as const, ref: clip(`${rule.rule} (${rule.code.at})`, 300) }] : []), ...(c.notes ? [{ kind: "requirement" as const, ref: clip(c.notes.replace(/\s+/g, " "), 300) }] : [])];
      const parsed = TestCaseSpecSchema.safeParse({ ...made, title, why: clip(x.why.trim(), 1000) || undefined, expected: clip(x.expected.trim(), 1000), severity: x.severity, source });
      if (!parsed.success) throw new Refused(parsed.error.issues[0].message);
      if (HIDDEN.test(JSON.stringify(parsed.data))) throw new Refused("it uses a value that was hidden from the AI");
      const body = JSON.stringify((parsed.data as { steps?: unknown }).steps);
      if (titles.has(title.toLowerCase()) || bodies.has(body)) throw new Refused("there is a test case like it already");
      titles.add(title.toLowerCase()); bodies.add(body);
      specs.push(parsed.data);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      leftOut.push({ title: title || "(no title)", why: clip(e.message, 300) });
    }
  }
  return { specs, leftOut, rules: stated.filter((r, i) => r.rule && !HIDDEN.test(r.rule) && stated.findIndex((o) => o.rule === r.rule) === i) };
}
