/**
 * Test cases: one format for every kind of test a team (or, later, an agent) writes for a project
 * on the platform: API steps, a journey through a dashboard, a rule about the database, or steps
 * for a person. A case is data, never code: it can't run a script, read the runner's environment
 * or call another site.
 *
 * A case starts as a draft and does nothing. A person approves it:
 *   draft → advisory   runs with the project's runs; a failure is an issue, but doesn't fail the gate
 *         → blocking   a failure also fails the gate; only after it passed several runs in a row
 *         → retired    kept for its history, never runs
 * Changing what a case does makes a new revision and a draft again: nothing runs that nobody read.
 */
import { z } from "zod";
import { assertionSchema, jsonPathSchema, regexSchema } from "./json-assertion.js";

export const TEST_CASE_KINDS = ["api", "browser", "database", "manual"] as const;
export type TestCaseKind = (typeof TEST_CASE_KINDS)[number];
export const TEST_CASE_KIND_LABELS: Readonly<Record<TestCaseKind, string>> = { api: "API", browser: "Browser", database: "Database", manual: "Manual" };

export const TEST_CASE_STATES = ["draft", "advisory", "blocking", "retired"] as const;
export type TestCaseState = (typeof TEST_CASE_STATES)[number];

export const TEST_CASE_RULES = {
  /** A case may block only after its current revision passed this many runs in a row */
  passesToBlock: 3,
  /** Approved automatic cases of a project (every run carries them) */
  maxApproved: 200,
  /** Cases of a project that aren't retired */
  maxCases: 1000,
  /** Cases added in one request */
  maxImport: 200,
} as const;

/** What the platform calls a case everywhere: TC-12 */
export const caseRef = (n: number) => `TC-${n}`;

// ─── The format ──────────────────────────────────────────────────────────────

const text = (max: number) => z.string().trim().min(1).max(max);
const name = z.string().trim().min(1).max(100);
const varName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Variable names use letters, digits and _");
const localPath = z.string().min(1).max(2048).refine((p) => p.startsWith("/") && !p.startsWith("//") && !/[\\\r\n\0]/.test(p), "Use a path on the app, starting with /");

const common = {
  title: text(150),
  /** What goes wrong for users or the business when this fails */
  why: text(1000).optional(),
  /** The expected result in plain words: what a reviewer approves */
  expected: text(1000),
  severity: z.enum(["critical", "high", "medium", "low"]).default("high"),
  tags: z.array(z.string().min(1).max(50).regex(/^[A-Za-z0-9_.:-]+$/, "Tags use letters, digits, _ . : and -")).max(20).default([]),
  /** Where the expectation comes from, so a reviewer can check it */
  source: z.array(z.object({ kind: z.enum(["code", "page", "requirement", "issue"]), ref: text(300) }).strict()).max(10).default([]),
};

const HEADERS_OF_CLIENT = /^(host|content-length|connection|transfer-encoding)$/i;
const apiStep = z.object({
  name: text(200).optional(),
  /** Another test account for this step; null = not logged in */
  account: name.nullable().optional(),
  request: z.object({
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
    path: localPath,
    query: z.record(z.string().min(1).max(200), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
    headers: z.record(z.string().min(1).max(200).regex(/^[A-Za-z0-9-]+$/).refine((h) => !HEADERS_OF_CLIENT.test(h), "This header is set by the client"), z.string().max(2000)).optional(),
    json: z.unknown().optional(),
  }).strict(),
  /** Without status, any 2xx answer is expected */
  expect: z.object({
    status: z.union([z.number().int().min(100).max(599), z.array(z.number().int().min(100).max(599)).min(1).max(20)]).optional(),
    maxMs: z.number().int().min(1).max(60_000).optional(),
    json: z.array(assertionSchema).max(100).optional(),
    text: z.object({ contains: z.string().max(2000).optional(), notContains: z.string().max(2000).optional(), matches: regexSchema.optional() }).strict().optional(),
  }).strict().optional(),
  /** Values for later steps: a JSON path of the answer, or one of its headers */
  save: z.record(varName, z.union([jsonPathSchema, z.object({ header: z.string().min(1).max(200) }).strict()])).optional(),
}).strict();
export type ApiCaseStep = z.output<typeof apiStep>;

/** An element the way a person finds it: its role and name, its label, its text… (or a test id) */
const element = z.union([
  z.object({ role: z.enum(["button", "link", "textbox", "checkbox", "radio", "combobox", "tab", "menuitem", "option", "switch", "heading", "row", "cell"]), name: text(200) }).strict(),
  z.object({ label: text(200) }).strict(),
  z.object({ placeholder: text(200) }).strict(),
  z.object({ text: text(200) }).strict(),
  z.object({ testId: text(200) }).strict(),
]);
export type CaseElement = z.output<typeof element>;
const browserStep = z.discriminatedUnion("do", [
  z.object({ do: z.literal("open"), path: localPath }).strict(),
  z.object({ do: z.literal("click"), on: element }).strict(),
  z.object({ do: z.literal("fill"), on: element, value: z.string().max(2000) }).strict(),
  z.object({ do: z.literal("select"), on: element, option: text(200) }).strict(),
  z.object({ do: z.literal("check"), on: element }).strict(),
  z.object({ do: z.literal("uncheck"), on: element }).strict(),
  z.object({ do: z.literal("press"), key: z.enum(["Enter", "Escape", "Tab", "ArrowDown", "ArrowUp"]) }).strict(),
  z.object({ do: z.literal("see"), text: text(500) }).strict(),
  z.object({ do: z.literal("notSee"), text: text(500) }).strict(),
  z.object({ do: z.literal("atPath"), path: localPath }).strict(),
]);
export type BrowserCaseStep = z.output<typeof browserStep>;
const CHECKS_SOMETHING = new Set(["see", "notSee", "atPath"]);

const apiCase = z.object({
  kind: z.literal("api"), ...common,
  /** The test account of the steps; without one they aren't logged in */
  account: name.nullable().optional(),
  vars: z.record(varName, z.union([z.string().max(2000), z.number(), z.boolean()])).default({}),
  steps: z.array(apiStep).min(1).max(50),
  /** Always sent, also after a failure: removes what the case created */
  cleanup: z.array(apiStep).max(20).default([]),
}).strict();
const browserCase = z.object({
  kind: z.literal("browser"), ...common,
  /** The dashboard, by its name on the environment; logs in with its account unless another is named */
  app: name,
  account: name.optional(),
  /** Whether it changes data. When false, VeriQ stops the browser from sending writes */
  writes: z.boolean().default(true),
  vars: z.record(varName, z.string().max(2000)).default({}),
  steps: z.array(browserStep).min(1).max(60).refine((s) => s.some((x) => CHECKS_SOMETHING.has(x.do)), "Check a result with see, notSee or atPath: steps alone prove nothing"),
}).strict();
const databaseCase = z.object({
  kind: z.literal("database"), ...common,
  /** One read-only query: a MongoDB collection with filter or pipeline, or one SQL SELECT */
  query: z.object({
    collection: z.string().min(1).max(120).optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    pipeline: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
    sql: z.string().min(1).max(20_000).optional(),
    params: z.array(z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])).max(100).optional(),
  }).strict().refine((q) => !!q.collection !== !!q.sql, "Give either collection (MongoDB) or sql")
    .refine((q) => !q.sql || (!q.filter && !q.pipeline), "sql goes with params only")
    .refine((q) => !q.collection || (!q.params && !(q.filter && q.pipeline)), "A collection goes with filter or pipeline"),
  /** Rows expected; without it, none (the query looks for what must not exist) */
  expect: z.object({
    count: z.number().int().min(0).optional(), min: z.number().int().min(0).optional(), max: z.number().int().min(0).optional(),
    json: z.array(assertionSchema).max(100).optional(),
  }).strict().refine((e) => Object.values(e).some((v) => v !== undefined), "Say what is expected: count, min, max or json").default({ count: 0 }),
}).strict();
const manualCase = z.object({
  kind: z.literal("manual"), ...common,
  steps: z.array(text(500)).min(1).max(50),
}).strict();

const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const BUILT_IN = new Set(["unique", "uniqueDigits", "now", "today"]);
/** Every {{name}} in a value */
function templates(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 32) return out;
  if (typeof v === "string") for (const m of v.matchAll(TEMPLATE)) out.push(m[1]);
  else if (Array.isArray(v)) for (const x of v) templates(x, out, depth + 1);
  else if (v && typeof v === "object") for (const x of Object.values(v)) templates(x, out, depth + 1);
  return out;
}

/** Variables must exist before they are used. {{env.…}} is never available: a case can't read the runner's secrets */
function checkVariables(c: { kind: TestCaseKind; vars?: Record<string, unknown>; steps?: unknown[]; cleanup?: unknown[]; query?: unknown; expect?: unknown }, ctx: z.core.$RefinementCtx) {
  const known = new Set(BUILT_IN);
  const use = (v: unknown, path: (string | number)[]) => {
    for (const t of new Set(templates(v))) if (!known.has(t)) {
      ctx.addIssue({ code: "custom", path, message: /^env\./.test(t) ? `{{${t}}} isn't available: test cases can't read environment variables` : `{{${t}}} isn't defined before this point (vars, save, or one of ${[...BUILT_IN].map((b) => `{{${b}}}`).join(", ")})` });
    }
  };
  for (const [k, v] of Object.entries(c.vars ?? {})) use(v, ["vars", k]);
  for (const k of Object.keys(c.vars ?? {})) known.add(k);
  for (const list of ["steps", "cleanup"] as const) (c[list] ?? []).forEach((s, i) => {
    use(s, [list, i]);
    for (const k of Object.keys((s as { save?: Record<string, unknown> }).save ?? {})) known.add(k);
  });
  use(c.query, ["query"]);
  use(c.kind === "database" ? c.expect : undefined, ["expect"]);
}

export const TestCaseSpecSchema = z.discriminatedUnion("kind", [apiCase, browserCase, databaseCase, manualCase]).superRefine(checkVariables)
  .refine((c) => JSON.stringify(c).length <= 60_000, "The case is too large (60 KB at most)");
export type TestCaseSpec = z.output<typeof TestCaseSpecSchema>;
export type TestCaseInput = z.input<typeof TestCaseSpecSchema>;

/** The file format, for import and download */
export const TestCaseFileSchema = z.object({ version: z.literal(1), cases: z.array(TestCaseSpecSchema).min(1).max(TEST_CASE_RULES.maxImport) }).strict();

/** What a run receives: the approved automatic cases of its project */
export const ApprovedCasesSchema = z.array(z.object({
  id: z.string().uuid(),
  number: z.number().int().positive(),
  revision: z.number().int().positive(),
  gate: z.enum(["advisory", "blocking"]),
  spec: TestCaseSpecSchema,
})).max(TEST_CASE_RULES.maxApproved);
export type ApprovedCase = z.output<typeof ApprovedCasesSchema>[number];

// ─── Reading a case ──────────────────────────────────────────────────────────

/** Whether running it can change data: such a case runs only on an environment marked disposable */
export function caseWrites(c: TestCaseSpec): boolean {
  if (c.kind === "api") return [...c.steps, ...c.cleanup].some((s) => !["GET", "HEAD"].includes(s.request.method));
  return c.kind === "browser" && c.writes;
}

const el = (e: CaseElement) => ("role" in e ? `the ${e.role} "${e.name}"` : "label" in e ? `the field "${e.label}"` : "placeholder" in e ? `the field with the hint "${e.placeholder}"` : "text" in e ? `"${e.text}"` : `the element with test id "${e.testId}"`);
const brief = (v: unknown) => { const s = JSON.stringify(v) ?? "nothing"; return s.length > 80 ? `${s.slice(0, 77)}…` : s; };

/** One assertion as words: "$.data.total is 15" */
export function describeAssertion(a: z.output<typeof assertionSchema>): string {
  const has = (k: string) => Object.hasOwn(a, k);
  const parts = [
    ...(a.exists !== undefined ? [a.exists ? "exists" : "is absent"] : []),
    ...(has("equals") ? [`is ${brief(a.equals)}`] : []), ...(has("notEquals") ? [`is not ${brief(a.notEquals)}`] : []),
    ...(has("contains") ? [`contains ${brief(a.contains)}`] : []), ...(has("notContains") ? [`doesn't contain ${brief(a.notContains)}`] : []),
    ...(a.matches !== undefined ? [`matches /${a.matches}/`] : []), ...(a.type ? [`is of type ${a.type}`] : []),
    ...(a.gt !== undefined ? [`is more than ${a.gt}`] : []), ...(a.gte !== undefined ? [`is at least ${a.gte}`] : []),
    ...(a.lt !== undefined ? [`is less than ${a.lt}`] : []), ...(a.lte !== undefined ? [`is at most ${a.lte}`] : []),
    ...(a.length !== undefined ? [`has length ${a.length}`] : []), ...(a.minLength !== undefined ? [`has at least ${a.minLength}`] : []), ...(a.maxLength !== undefined ? [`has at most ${a.maxLength}`] : []),
    ...(a.oneOf ? [`is one of ${brief(a.oneOf)}`] : []),
    ...(a.every ? [`has only items where ${a.every.map(describeAssertion).join(" and ")}`] : []),
    ...(a.some ? [`has an item where ${a.some.map(describeAssertion).join(" and ")}`] : []),
  ];
  return `${a.path} ${parts.join(" and ")}`;
}

export function describeApiStep(s: ApiCaseStep, account: string | null | undefined): string {
  const who = s.account === undefined ? account : s.account;
  const status = s.expect?.status;
  const want = [
    status === undefined ? "a 2xx answer" : `${Array.isArray(status) ? status.join(" or ") : status}`,
    ...(s.expect?.json ?? []).map(describeAssertion),
    ...(s.expect?.text?.contains !== undefined ? [`the text contains ${brief(s.expect.text.contains)}`] : []),
    ...(s.expect?.text?.notContains !== undefined ? [`the text doesn't contain ${brief(s.expect.text.notContains)}`] : []),
    ...(s.expect?.text?.matches !== undefined ? [`the text matches /${s.expect.text.matches}/`] : []),
    ...(s.expect?.maxMs !== undefined ? [`within ${s.expect.maxMs} ms`] : []),
  ];
  const q = s.request.query ? ` with ${brief(s.request.query)}` : "";
  const body = s.request.json !== undefined ? ` sending ${brief(s.request.json)}` : "";
  return `${s.name ? `${s.name}: ` : ""}${s.request.method} ${s.request.path}${q}${body} ${who ? `as ${who}` : "without logging in"}; expect ${want.join(", ")}`;
}

export function describeBrowserStep(s: BrowserCaseStep): string {
  switch (s.do) {
    case "open": return `Open ${s.path}`;
    case "click": return `Click ${el(s.on)}`;
    case "fill": return `Type "${s.value}" into ${el(s.on)}`;
    case "select": return `Choose "${s.option}" in ${el(s.on)}`;
    case "check": return `Tick ${el(s.on)}`;
    case "uncheck": return `Untick ${el(s.on)}`;
    case "press": return `Press ${s.key}`;
    case "see": return `Expect to see "${s.text}"`;
    case "notSee": return `Expect not to see "${s.text}"`;
    case "atPath": return `Expect to be on ${s.path}`;
  }
}

/** The whole case as steps a person can read and follow */
export function describeCase(c: TestCaseSpec): string[] {
  switch (c.kind) {
    case "manual": return c.steps;
    case "browser": return [`Log in to ${c.app}${c.account ? ` as ${c.account}` : ""}`, ...c.steps.map(describeBrowserStep)];
    case "api": return [...c.steps.map((s) => describeApiStep(s, c.account)), ...c.cleanup.map((s) => `Afterwards: ${describeApiStep(s, c.account)}`)];
    case "database": {
      const q = c.query, e = c.expect;
      const rows = [e.count !== undefined ? `exactly ${e.count} row${e.count === 1 ? "" : "s"}` : "", e.min !== undefined ? `at least ${e.min}` : "", e.max !== undefined ? `at most ${e.max}` : "", ...(e.json ?? []).map(describeAssertion)].filter(Boolean);
      return [q.sql ? `Run: ${q.sql}` : `Look in ${q.collection} for ${brief(q.pipeline ?? q.filter ?? {})}`, `Expect ${rows.join(", ")}`];
    }
  }
}
