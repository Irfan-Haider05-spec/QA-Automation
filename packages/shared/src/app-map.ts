/**
 * The App Map: one machine-readable picture of a project, put together from what VeriQ already
 * holds (the project and its environments, the route list from CI, the pages its browser checks
 * visited, the test accounts' roles, the checks that ran). It is the input for anything that plans
 * tests for the project, people or agents, and it lists what VeriQ doesn't know yet ("gaps").
 *
 * Never in it: logins, passwords, tokens, or values from a page or response (only the names of
 * fields, headings and buttons). Versioned: a
 * reader checks `version` and refuses one it doesn't know.
 */
import { z } from "zod";
import { AnswerFieldSchema, CodeRuleSchema, PageLabelsSchema, RouteFieldSchema } from "./app-shape.js";

export const APP_MAP_VERSION = 1 as const;

/** How a route is protected, from the route list: anyone, any logged-in user, or only some roles */
export const ROUTE_ACCESS = ["public", "login", "roles"] as const;

const Account = z.object({ name: z.string(), role: z.string() });

export const AppMapSchema = z.object({
  version: z.literal(APP_MAP_VERSION),
  generatedAt: z.string().datetime(),
  project: z.object({
    id: z.string().uuid(),
    name: z.string(),
    /** backend, frontend, fullstack, mobile or other (Settings → Stack) */
    stack: z.string(),
    /** The kinds of code it has */
    sides: z.array(z.enum(["backend", "frontend", "mobile"])),
    client: z.string().nullable(),
    repository: z.string().nullable(),
    /** Runs before this moment don't count (fresh start) */
    countedFrom: z.string().datetime().nullable(),
  }),
  environments: z.array(z.object({
    id: z.string().uuid(),
    name: z.string(),
    verified: z.boolean(),
    disposable: z.boolean(),
    apiBaseUrl: z.string().nullable(),
    dashboards: z.array(z.object({ name: z.string(), baseUrl: z.string(), loginPath: z.string(), account: z.string().nullable() })),
    accounts: z.array(Account),
  })),
  /** Each role with the test accounts that have it, and how many routes need it */
  roles: z.array(z.object({ role: z.string(), accounts: z.array(z.object({ environment: z.string(), name: z.string() })), routes: z.number().int().nonnegative() })),
  api: z.object({
    /** Where the route list came from: the last run from CI that sent it */
    from: z.object({ uploadedAt: z.string().datetime(), commit: z.string().nullable() }),
    prefix: z.string(),
    healthPath: z.string(),
    login: z.object({ path: z.string(), strategy: z.string() }),
    routes: z.array(z.object({
      method: z.string(),
      path: z.string(),
      module: z.string(),
      access: z.enum(ROUTE_ACCESS),
      roles: z.array(z.string()),
      multipart: z.boolean(),
      /** What it accepts; absent when the code has no validation schema VeriQ can read */
      fields: z.array(RouteFieldSchema).optional(),
      /** What a GET route answered with in the latest run that called it: names and types */
      answer: z.array(AnswerFieldSchema).optional(),
      /** What its code refuses, and when */
      rules: z.array(CodeRuleSchema).optional(),
    })),
    counts: z.object({ total: z.number().int(), public: z.number().int(), login: z.number().int(), roles: z.number().int() }),
    /** Tenant isolation: which accounts play owner and attacker, and the resources shared on purpose */
    tenancy: z.object({ owner: z.string(), attacker: z.string(), sharedResources: z.array(z.string()) }).nullable(),
  }).nullable(),
  dashboards: z.array(z.object({
    name: z.string(),
    loginPath: z.string(),
    account: z.string().nullable(),
    /** Pages VeriQ's browser checks visited (counted runs, latest first), with the last status seen */
    pages: z.array(z.object({ path: z.string(), template: z.string(), status: z.number().int().nullable(), lastSeen: z.string().datetime(), labels: PageLabelsSchema.optional(), rules: z.array(CodeRuleSchema).optional() })),
  })),
  /** The checks that ran in counted runs of the last 30 days, with their last outcome */
  checks: z.array(z.object({ plugin: z.string(), name: z.string(), kind: z.string(), lastRunAt: z.string().datetime(), lastStatus: z.string() })),
  /** What VeriQ doesn't know yet, and how to tell it */
  gaps: z.array(z.object({ id: z.string(), text: z.string(), fix: z.string() })),
});
export type AppMap = z.infer<typeof AppMapSchema>;
