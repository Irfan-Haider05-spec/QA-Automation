/** Reading test cases from text (typed, pasted or a file): one case, a list, or the file format */
import { TEST_CASE_RULES, TestCaseSpecSchema, type TestCaseInput, type TestCaseKind, type TestCaseSpec } from "@qa/shared";

export const STARTERS: Record<TestCaseKind, TestCaseInput> = {
  api: {
    kind: "api", title: "A customer can't read another customer's order", expected: "The second customer gets 403 or 404", why: "Orders hold names, addresses and prices", severity: "critical",
    source: [{ kind: "requirement", ref: "Customers see only their own orders" }],
    account: "customerA",
    steps: [
      { name: "own orders", request: { method: "GET", path: "/api/v1/orders" }, expect: { status: 200 }, save: { orderId: "$.data[0].id" } },
      { name: "someone else's order", account: "customerB", request: { method: "GET", path: "/api/v1/orders/{{orderId}}" }, expect: { status: [403, 404] } },
    ],
  },
  browser: {
    kind: "browser", title: "The campaigns page lists campaigns", expected: "The page opens and shows the list", severity: "high", app: "admin", writes: false,
    steps: [{ do: "open", path: "/campaigns" }, { do: "see", text: "Campaigns" }, { do: "click", on: { role: "button", name: "Filter" } }, { do: "notSee", text: "Something went wrong" }],
  },
  database: {
    kind: "database", title: "No customer has a negative points balance", expected: "No rows", severity: "high",
    query: { sql: "SELECT id FROM customers WHERE points < 0" }, expect: { count: 0 },
  },
  manual: {
    kind: "manual", title: "The receipt prints with the discount", expected: "The printed receipt shows the discounted total", severity: "medium",
    steps: ["Place an order with a 10% coupon", "Print the receipt", "Compare the total with the order"],
  },
};

export const toText = (v: unknown) => JSON.stringify(v, null, 2);

export interface Parsed { cases: TestCaseSpec[]; problems: string[] }
export function parseCases(text: string): Parsed {
  let data: unknown;
  try { data = JSON.parse(text); } catch (e) { return { cases: [], problems: [`This isn't valid JSON: ${(e as Error).message}`] }; }
  const file = data as { version?: unknown; cases?: unknown };
  if (file && typeof file === "object" && "cases" in file && file.version !== 1) return { cases: [], problems: ["This file needs \"version\": 1"] };
  const list = Array.isArray(data) ? data : Array.isArray(file?.cases) ? file.cases : [data];
  if (!list.length) return { cases: [], problems: ["There is no test case in it"] };
  if (list.length > TEST_CASE_RULES.maxImport) return { cases: [], problems: [`At most ${TEST_CASE_RULES.maxImport} test cases at a time; this has ${list.length}`] };
  const out: Parsed = { cases: [], problems: [] };
  list.forEach((c, i) => {
    const r = TestCaseSpecSchema.safeParse(c);
    if (r.success) return void out.cases.push(r.data);
    const title = (c as { title?: unknown } | null)?.title;
    const which = list.length > 1 ? `Case ${i + 1}${typeof title === "string" ? ` (${title.slice(0, 60)})` : ""}, ` : "";
    for (const p of r.error.issues.slice(0, 5)) out.problems.push(`${which}${p.path.map((x) => (typeof x === "number" ? `[${x + 1}]` : String(x))).join(" ") || "the case"}: ${p.message}`);
  });
  return out;
}
