/**
 * The Test Designer: what it can write for, what the model is told, and above all what is made of its
 * answer: only cases that use known routes, accounts, fields and labels, agree with what VeriQ knows
 * and add something to VeriQ's own checks. Then the queue: drafts only, projects take turns, a stop
 * that can go on, a cancel and a takeover that count. The model is a local stand-in.
 */
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AppMapSchema, TestCaseSpecSchema, type AppMap } from "@qa/shared";
import { addMember, sampleRun, signup, startApi, type TestApi } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Vault } from "../src/lib/crypto.js";
import { designTick } from "../src/lib/design-jobs.js";
import { askAbout, DESIGN_RULES, planParts, type DesignPart } from "../src/lib/test-designer.js";

// ─── The thinking, without a server ──────────────────────────────────────────

const f = (name: string, type: string, required = false, extra: object = {}) => ({ name, in: "body", type, required, ...extra });
const route = (method: string, path: string, over: object = {}) => ({ method, path: `/api/v1${path}`, module: "orders", access: "login", roles: [], multipart: false, ...over });
const ORDER = [f("title", "string", true, { min: 3, max: 10 }), f("discount", "integer", true, { min: 1, max: 100 }), f("kind", "string", false, { oneOf: ["a", "b"] }), f("mail", "string", false, { format: "email" }),
  f("open", "boolean"), f("tags", "array"), f("address", "object"), f("address.city", "string", true), f("address.zip", "string"), f("items", "array"), f("items[].sku", "string", true), f("items[].count", "integer")];
const LIST = [{ path: "data", type: "array" }, { path: "data[]", type: "object" }, { path: "data[].id", type: "string" }, { path: "data[].total", type: "integer" }, { path: "data[].lines", type: "array" }, { path: "data[].lines[].id", type: "string" }, { path: "count", type: "integer" }, { path: "note", type: "null" }];
const map: AppMap = AppMapSchema.parse({
  version: 1, generatedAt: "2026-12-23T00:00:00.000Z",
  project: { id: "00000000-0000-4000-8000-000000000001", name: "Shop", client: "", repository: null, stack: "node", sides: ["backend", "frontend"], countedFrom: null },
  environments: [{ id: "00000000-0000-4000-8000-000000000002", name: "staging", apiBaseUrl: "https://s.test", verified: true, disposable: false, production: false,
    dashboards: [{ name: "admin", baseUrl: "https://s.test/admin", loginPath: "/login", account: "boss" }], accounts: [{ name: "ann", role: "USER" }, { name: "bob", role: "USER" }, { name: "boss", role: "ADMIN" }] }],
  api: { from: { uploadedAt: "2026-12-23T00:00:00.000Z", commit: null }, prefix: "/api/v1", healthPath: "/health", login: { path: "/api/v1/auth/login", tokenPath: "t", strategy: "body" }, tenancy: null, counts: { total: 1, public: 0, login: 1, roles: 0 },
    routes: [
      route("GET", "/orders", { fields: [{ name: "limit", in: "query", type: "integer", required: false, max: 100 }], answer: LIST }),
      route("GET", "/orders/:id", { answer: [{ path: "id", type: "string" }, { path: "price", type: "number" }, { path: "name", type: "string" }] }),
      route("POST", "/orders", { fields: ORDER }),
      route("PATCH", "/orders/:id"),
      route("DELETE", "/orders/:id", { access: "roles", roles: ["ADMIN"] }),
      route("GET", "/orders/:id/lines/:line"),
      route("GET", "/open", { access: "public", answer: [{ path: "[]", type: "object" }, { path: "[].id", type: "string" }] }),
      route("POST", "/orders/import", { multipart: true }), route("POST", "/auth/login", { module: "auth", access: "public" }), route("GET", "/health", { module: "system", access: "public" }), route("POST", "/auth/logout", { module: "auth" }),
    ] },
  dashboards: [{ name: "admin", loginPath: "/login", account: "boss", pages: [
    { path: "/orders", template: "/orders", status: 200, lastSeen: "2026-12-23T00:00:00.000Z", labels: { headings: ["Orders"], buttons: ["Filter", "Delete order"], fields: ["Search"], columns: ["Total"] } },
    { path: "/clients", template: "/clients", status: 200, lastSeen: "2026-12-23T00:00:00.000Z", labels: { headings: ["Clients"], buttons: [], fields: [], columns: [] } },
    { path: "/orders/42", template: "/orders/:id", status: 200, lastSeen: "2026-12-23T00:00:00.000Z" }, { path: "/gone", template: "/gone", status: 404, lastSeen: "2026-12-23T00:00:00.000Z" }] }],
  roles: [], checks: [], gaps: [],
});
const plan = planParts(map);
const apiPart = plan.parts.find((p) => p.area === "api:orders")!, pagePart = plan.parts.find((p) => p.area === "page:admin:/orders")!;
const about = { rule: "none", title: "T", why: "W", expected: "E", severity: "high" };
type Step = { route: string; as?: string; id?: string; send?: Record<string, string>; answer?: string; check?: Array<[string, string, string?]> };
const steps = (list: Step[]) => list.map((s) => ({ route: s.route, as: s.as ?? "ann", id: s.id ?? "none", send: Object.entries(s.send ?? {}).map(([field, value]) => ({ field, value })), answer: s.answer ?? "ok", check: (s.check ?? []).map(([field, rule, value = ""]) => ({ field, rule, value })) }));
/** What becomes of one API case: its spec, or why it was left out */
function api1(list: Step[], over: { notes?: string; titles?: string[] } = {}): any {
  const asked = askAbout({ map, part: apiPart, notes: over.notes ?? null, titles: over.titles ?? [] })!;
  const { specs, leftOut } = asked.read(asked.schema.parse({ rules: [], cases: [{ ...about, steps: steps(list) }], manual: [] }));
  assert.equal(specs.length + leftOut.length, 1);
  return specs[0] ?? leftOut[0].why;
}
function page1(list: Array<[string, string]>): any {
  const asked = askAbout({ map, part: pagePart, notes: null, titles: [] })!;
  const { specs, leftOut } = asked.read(asked.schema.parse({ rules: [], cases: [{ ...about, steps: list.map(([d, v]) => (d === "open" || d === "on_page" ? { do: d, page: v, text: "" } : { do: d, page: "none", text: v })) }], manual: [] }));
  return specs[0] ?? leftOut[0].why;
}
const GOOD = { title: "Shoes{{unique}}", discount: "5" };

test("the plan: modules and fixed pages; no login, logout, health check or upload; long modules in parts", () => {
  assert.deepEqual(plan.areas.map((a) => [a.id, a.size, a.known, a.parts]), [["api:orders", 7, 4, 1], ["page:admin:/orders", 1, 1, 1], ["page:admin:/clients", 1, 1, 1]]);
  const many = structuredClone(map);
  many.api!.routes = Array.from({ length: 20 }, (_, i) => ({ ...map.api!.routes[0], path: `/api/v1/r${i}` }));
  const parts = planParts(many).parts.filter((p) => p.kind === "api") as Array<Extract<DesignPart, { kind: "api" }>>;
  assert.deepEqual([parts.length, parts[0].name, parts.flatMap((p) => p.routes).length], [3, "orders (1 of 3)", 20]);
  many.api!.routes = many.api!.routes.map((r) => ({ ...r, fields: Array.from({ length: 25 }, (_, i) => ({ name: `field_with_a_long_name_${i}`, in: "body" as const, type: "string" as const, required: true })) }));
  assert.ok(planParts(many).parts.filter((p) => p.kind === "api").length > 3, "many fields make smaller parts");
});

test("the model is told the facts, and can only name what is there", () => {
  const asked = askAbout({ map, part: apiPart, notes: "A discount is never above 50.", titles: ["Old one"] })!;
  for (const s of ["R1 GET /api/v1/orders, for any logged-in user", "limit integer (in the query, max 100)", "title string (required, min 3, max 10)", "one of a|b", "data[].total integer", "only ADMIN", "for anyone", "don't use it", "ann (USER)", "A discount is never above 50.", "- Old one"]) assert.ok(asked.prompt.includes(s), s);
  assert.ok(!/orders\/import|logout|auth\/login|data\[\] object|note null/.test(asked.prompt));
  const c = { ...about, steps: steps([{ route: "R1" }]) };
  assert.ok(asked.schema.safeParse({ rules: [], cases: [c], manual: [] }).success);
  assert.ok(!asked.schema.safeParse({ rules: [], cases: [{ ...c, steps: steps([{ route: "R99" }]) }], manual: [] }).success);
  assert.ok(!asked.schema.safeParse({ rules: [], cases: [{ ...c, steps: steps([{ route: "R1", as: "root" }]) }], manual: [] }).success);
  assert.ok(asked.prompt.length + asked.system.length < 8000);
  assert.equal(askAbout({ map: { ...map, api: null }, part: apiPart, notes: null, titles: [] }), null);
  assert.equal(askAbout({ map: { ...map, dashboards: [] }, part: pagePart, notes: null, titles: [] }), null);
});

test("the longest part still fits a model that takes 8192 tokens", () => {
  const big = structuredClone(map), long = (i: number) => `some_quite_long_field_name_${i}`;
  const rules = (n: number) => Array.from({ length: n }, (_, i) => ({ when: `${i} ${"a long condition ".repeat(17)}`, says: "a long message ".repeat(12), status: 400, at: `src/file.ts:${i}` }));
  big.api!.routes = Array.from({ length: 30 }, (_, i) => ({ ...map.api!.routes[0], path: `/api/v1/a/rather/long/path/number/${i}`, fields: Array.from({ length: i % 9 ? 6 : 60 }, (_, n) => ({ name: long(n), in: "body" as const, type: "string" as const, required: true, min: 1, max: 500 })), answer: Array.from({ length: i % 9 ? 6 : 60 }, (_, n) => ({ path: `data[].${long(n)}`, type: "string" as const })), rules: rules(12) }));
  big.environments[0].accounts = Array.from({ length: 30 }, (_, i) => ({ name: `account_number_${i}`, role: "MERCHANT_ADMIN" }));
  const labels = (n: number) => Array.from({ length: n }, (_, i) => `${i} a label as long as a label can be, which is sixty letters`.slice(0, 60));
  big.dashboards[0].pages = Array.from({ length: 12 }, (_, i) => ({ path: `/a/rather/long/path/number/${i}`, template: `/a/rather/long/path/number/${i}`, status: 200, lastSeen: map.generatedAt, labels: { headings: labels(15), buttons: labels(25), fields: labels(25), columns: labels(25) }, rules: rules(20) }));
  for (const part of planParts(big).parts) {
    const { system, prompt } = askAbout({ map: big, part, notes: "n".repeat(DESIGN_RULES.maxNotes), titles: Array(20).fill("t".repeat(150)) })!;
    const tokens = Buffer.byteLength(system + prompt) / 2 + 200 + DESIGN_RULES.answerTokens[part.kind];
    // Room for what was wrong, when it is asked again
    assert.ok(tokens <= 8000, `${part.name}: ${tokens}`);
  }
});

test("a list's rule and a created record become a case in VeriQ's format", () => {
  const spec = api1([{ route: "R1", send: { limit: "5" }, check: [["data", "not_empty"], ["data[].total", "at_least", "1"], ["count", "equals", "3"]] }]);
  assert.deepEqual(spec.steps, [{ account: "ann", request: { method: "GET", path: "/api/v1/orders", query: { limit: 5 } }, expect: { json: [{ path: "$.data", minLength: 1 }, { path: "$.data", every: [{ path: "$.total", gte: 1 }] }, { path: "$.count", equals: 3 }] } }]);
  assert.deepEqual(spec.source, [{ kind: "code", ref: "GET /api/v1/orders" }]);
  assert.equal(TestCaseSpecSchema.safeParse(spec).success, true);
  const root = api1([{ route: "R7", as: "nobody", check: [["[].id", "exists"]] }]);
  assert.deepEqual([root.steps[0].account, root.steps[0].expect.json], [null, [{ path: "$", every: [{ path: "$.id", exists: true }] }]]);
  const nested = api1([{ route: "R1", check: [["data[].lines[].id", "exists"]] }]);
  assert.deepEqual(nested.steps[0].expect.json, [{ path: "$.data", every: [{ path: "$.lines", every: [{ path: "$.id", exists: true }] }] }]);
  const sent = api1([{ route: "R3", send: { title: "abc", discount: "0", open: "true", tags: '["x"]', "address.city": "Lahore", "address.zip": "54000", "items[].sku": "s1", "items[].count": "2" }, answer: "invalid" }]);
  assert.deepEqual(sent.steps[0].request.json, { title: "abc", discount: 0, open: true, tags: ["x"], address: { city: "Lahore", zip: "54000" }, items: [{ sku: "s1", count: 2 }] });
  assert.deepEqual(sent.steps[0].expect, { status: [400, 422] });
});

test("records: the id of an earlier list, one that doesn't exist, and another account's", () => {
  const other = api1([{ route: "R1", as: "bob" }, { route: "R2", as: "ann", id: "step1", answer: "refused" }]);
  assert.deepEqual(other.steps.map((s: any) => [s.account, s.request.path, s.save, s.expect.status]), [["bob", "/api/v1/orders", { id1: "$.data[0].id" }, undefined], ["ann", "/api/v1/orders/{{id1}}", undefined, [401, 403, 404]]]);
  assert.match(api1([{ route: "R1" }, { route: "R2", id: "step1", answer: "refused" }]), /ann may use/, "their own record");
  assert.match(api1([{ route: "R2", id: "unknown", answer: "refused" }]), /ann may use/);
  const none = api1([{ route: "R2", id: "unknown", answer: "not_found" }]);
  assert.deepEqual([none.steps[0].request.path, none.steps[0].expect.status], [`/api/v1/orders/${"0".repeat(24)}`, [400, 404, 422]]);
  assert.match(api1([{ route: "R2", answer: "not_found" }]), /which record/);
  assert.match(api1([{ route: "R1", answer: "not_found" }]), /looks for no record/);
  assert.match(api1([{ route: "R2", id: "unknown", check: [["price", "at_least", "1"]] }]), /doesn't exist to be found/);
  assert.match(api1([{ route: "R2", id: "step1", check: [["price", "exists"]] }]), /comes later/);
  assert.match(api1([{ route: "R3", send: GOOD }, { route: "R2", id: "step1", check: [["price", "exists"]] }]), /where the id is/);
  assert.match(api1([{ route: "R6", id: "unknown", answer: "not_found" }]), /more than one id/);
  assert.match(api1([{ route: "R1", as: "nobody", answer: "refused" }, { route: "R2", id: "step1", check: [["price", "exists"]] }]), /where the id is/, "a refused list has no id");
});

test("what contradicts the known fields is left out", () => {
  const post = (send: Record<string, string>, answer = "ok") => api1([{ route: "R3", send, answer }, { route: "R1", check: [["count", "at_least", "1"]] }]);
  assert.equal(typeof post(GOOD), "object");
  for (const [send, why] of [
    [{ discount: "5" }, /title is missing/], [{ ...GOOD, title: "ab" }, /below its minimum of 3/], [{ ...GOOD, title: "abcdefghijk" }, /above its maximum of 10/], [{ ...GOOD, discount: "101" }, /above its maximum/],
    [{ ...GOOD, discount: "many" }, /must be an integer/], [{ ...GOOD, discount: "1.5" }, /must be an integer/], [{ ...GOOD, kind: "c" }, /one of a, b/], [{ ...GOOD, mail: "x" }, /email address/], [{ ...GOOD, open: "yes" }, /must be a boolean/],
    [{ ...GOOD, "address.zip": "1" }, /address\.city is missing/], [{ ...GOOD, "items[].count": "1" }, /items\[\]\.sku is missing/],
  ] as Array<[Record<string, string>, RegExp]>) assert.match(post(send), why);
  assert.match(post(GOOD, "invalid"), /breaks a known limit/);
  assert.equal(typeof api1([{ route: "R3", send: GOOD, answer: "invalid" }], { notes: "Shoes have no discount" }), "object", "the team knows rules VeriQ can't see");
  assert.match(post(GOOD, "conflict"), /nothing before it/);
  assert.equal(typeof api1([{ route: "R3", send: GOOD }, { route: "R3", send: GOOD, answer: "conflict" }]), "object");
  assert.match(api1([{ route: "R4", id: "unknown", answer: "not_found" }]), /doesn't know what PATCH/);
  assert.match(api1([{ route: "R1", check: [["price", "exists"]] }]), /isn't known to have/, "a field of another route");
  assert.match(api1([{ route: "R1", send: { title: "abc" }, check: [["count", "exists"]] }]), /"title", which GET/);
  assert.match(api1([{ route: "R1", check: [["count", "not_empty"]] }]), /it is an integer/);
  assert.match(api1([{ route: "R1", check: [["count", "equals", "lots"]] }]), /compares count/);
  assert.match(api1([{ route: "R2", id: "unknown", answer: "not_found", check: [["price", "exists"]] }]), /answer that is an error/);
  assert.match(api1([{ route: "R1" }, { route: "R2", id: "step1", check: [["name", "at_most", "x"]] }]), /isn't a number/);
  assert.equal(api1([{ route: "R1" }, { route: "R2", id: "step1", check: [["price", "at_least", "0.5"]] }]).steps[1].expect.json[0].gte, 0.5);
});

test("what VeriQ checks already, who may not use a route, and repeats are left out", () => {
  assert.match(api1([{ route: "R1" }]), /own checks already/);
  assert.match(api1([{ route: "R1", as: "nobody", answer: "refused" }]), /own checks already/);
  assert.match(api1([{ route: "R5", as: "ann", id: "unknown", answer: "refused" }]), /own checks already/);
  assert.match(api1([{ route: "R5", as: "ann", id: "unknown", answer: "not_found" }]), /only for ADMIN/);
  assert.match(api1([{ route: "R1", as: "nobody", check: [["count", "exists"]] }]), /only for logged-in users/);
  assert.match(api1([{ route: "R1", check: [["count", "exists"]] }], { titles: ["t"] }), /like it already/);
  const asked = askAbout({ map, part: apiPart, notes: null, titles: [] })!, body = steps([{ route: "R1", check: [["count", "exists"]] }]);
  const { specs, leftOut } = asked.read({ rules: [], cases: [{ ...about, steps: body }, { ...about, title: "Other words", steps: body }], manual: [{ ...about, title: "Look", steps: ["Ask [EMAIL_1]"] }, { ...about, title: "  Look   twice ", steps: ["Open it", " "] }] });
  assert.deepEqual(specs.map((s) => [s.kind, s.title]), [["api", "T"], ["manual", "Look twice"]]);
  assert.deepEqual((specs[1] as any).steps, ["Open it"]);
  assert.deepEqual(leftOut.map((l) => [l.title, /like it|hidden from the AI/.exec(l.why)?.[0]]), [["Other words", "like it"], ["Look", "hidden from the AI"]]);
  const long = asked.read({ rules: [], cases: [{ ...about, title: "x".repeat(400), why: "y".repeat(3000), expected: "z".repeat(3000), steps: body }], manual: [] });
  assert.equal(long.specs[0].title.length, 150);
  // The team's own words are kept as where the case comes from
  assert.deepEqual(api1([{ route: "R1", check: [["count", "exists"]] }], { notes: "Count\n  matters" }).source.at(-1), { kind: "requirement", ref: "Count matters" });
});

test("pages: the model can only name labels that were seen, and buttons that change nothing", () => {
  const asked = askAbout({ map, part: pagePart, notes: null, titles: [] })!;
  assert.ok(asked.prompt.includes('buttons that change nothing: "Filter"') && !asked.prompt.includes("Delete order") && asked.prompt.includes('P2 /clients, with the heading "Clients"') && !asked.prompt.includes("/gone"));
  const spec = page1([["open", "P1"], ["see", "Orders"], ["click", "Filter"], ["see", "Clients"], ["on_page", "P2"]]);
  assert.deepEqual(spec, { ...TestCaseSpecSchema.parse(spec), kind: "browser", app: "admin", writes: false, steps: [{ do: "open", path: "/orders" }, { do: "see", text: "Orders" }, { do: "click", on: { role: "button", name: "Filter" } }, { do: "see", text: "Clients" }, { do: "atPath", path: "/clients" }] });
  // What Qwen 2.5 7B answered on a real dashboard whose labels weren't known: none of it fits the form any more
  for (const step of [["see", "Audit Logs"], ["see", "none"], ["see", ""], ["not_see", "Unexpected Element"], ["click", "Back"], ["click", "Delete order"], ["click", "Orders"], ["open", "P9"], ["open", "none"]] as Array<[string, string]>)
    assert.throws(() => page1([["open", "P1"], step]), /invalid/i, step.join(" "));
  assert.deepEqual(page1([["see", "Orders"], ["see", "Total"]]).steps[0], { do: "open", path: "/orders" }, "it starts on its page when the model doesn't say so");
  assert.match(page1([["open", "P2"], ["click", "Filter"], ["see", "Orders"]]), /isn't a button VeriQ saw/);
  assert.match(page1([["open", "P1"], ["see", "Clients"]]), /on \/orders, where VeriQ hasn't seen it/);
  assert.match(page1([["open", "P1"], ["on_page", "P1"]]), /right after opening/);
  assert.match(page1([["open", "P1"], ["click", "Filter"]]), /checks nothing/);
});

test("a page whose labels aren't known is never asked about", () => {
  const blind = structuredClone(map);
  delete blind.dashboards[0].pages[0].labels;
  blind.dashboards[0].pages[1].labels = { headings: [], buttons: [], fields: [], columns: [] };
  const p = planParts(blind);
  assert.deepEqual(p.areas.filter((a) => a.kind === "page").map((a) => [a.id, a.known, a.parts]), [["page:admin:/orders", 0, 0], ["page:admin:/clients", 0, 0]]);
  assert.deepEqual(p.parts.map((x) => x.kind), ["api"]);
  assert.equal(askAbout({ map: blind, part: pagePart, notes: null, titles: [] }), null);
});

test("what stands on every page says nothing about one of them", () => {
  const app = structuredClone(map), of = (path: string, heading: string, button: string) => ({ path, template: path, status: 200, lastSeen: map.generatedAt, labels: { headings: ["Admin Dashboard", heading], buttons: [button, "Menu"], fields: [], columns: [] } });
  app.dashboards[0].pages = [of("/orders", "Orders", "Filter"), of("/audit-logs", "Audit Logs", "Refresh"), of("/users", "Users", "Filter")];
  const { prompt, schema } = askAbout({ map: app, part: pagePart, notes: null, titles: [] })!;
  assert.ok(!/Admin Dashboard|Menu/.test(prompt) && prompt.includes('P2 /audit-logs, with the heading "Audit Logs"') && prompt.includes('"Filter"'));
  const sees = (text: string) => schema.safeParse({ rules: [], cases: [{ ...about, steps: [{ do: "open", page: "P1" }, { do: "see", text }] }], manual: [] }).success;
  assert.deepEqual([sees("Orders"), sees("Admin Dashboard")], [true, false]);
  // With two pages nobody can tell; and a page with nothing else keeps what it has
  app.dashboards[0].pages.pop();
  assert.ok(askAbout({ map: app, part: pagePart, notes: null, titles: [] })!.prompt.includes("Admin Dashboard"));
  app.dashboards[0].pages = [of("/a", "A", "B"), of("/b", "C", "D"), of("/c", "E", "F"), of("/d", "G", "H"), of("/e", "I", "J"), { ...of("/orders", "x", "y"), labels: { headings: ["Admin Dashboard"], buttons: [], fields: [], columns: [] } }];
  assert.equal(planParts(app).areas.find((a) => a.name === "/orders")!.known, 1);
});

test("fields too can only be chosen; none is a way out", () => {
  const spec = api1([{ route: "R1", send: { none: "" }, check: [["none", "exists"], ["count", "exists"]] }]);
  assert.deepEqual([spec.steps[0].request.query, spec.steps[0].expect.json.length], [undefined, 1]);
  assert.throws(() => api1([{ route: "R3", send: { ...GOOD, color: "red" } }]), /invalid/i);
  assert.throws(() => api1([{ route: "R1", check: [["data[].price", "exists"]] }]), /invalid/i);
});

const PAID = { when: "payload.amount > order.paid", says: "Can't refund more than was paid", status: 400, at: "src/refund.service.ts:5" };
const OWNER = { when: "order.owner !== user.id", says: "Not your order", status: 403, at: "src/order.service.ts:9" };
const ruled: AppMap = structuredClone(map);
ruled.api!.routes[2].rules = [PAID, { when: "exists", status: 418, at: "src/refund.service.ts:9" }];
ruled.api!.routes[1].rules = [OWNER];
ruled.dashboards[0].pages[0].rules = [{ when: "title fails min(3)", says: "Title is too short", at: "src/pages/Orders.tsx:12" }];

test("rules: the model sees what the code refuses, says which line each rule rests on, and people see it", () => {
  assert.deepEqual(planParts(ruled).areas.map((a) => [a.id, a.rules]), [["api:orders", 3], ["page:admin:/orders", 1], ["page:admin:/clients", 0]]);
  const asked = askAbout({ map: ruled, part: apiPart, notes: null, titles: [] })!;
  assert.ok(asked.prompt.includes('  C1 code refuses with 403 "Not your order" when: order.owner !== user.id') && asked.prompt.includes('  C2 code refuses with 400 "Can\'t refund more than was paid" when: payload.amount > order.paid'));
  const post = { route: "R3", send: GOOD, answer: "invalid" };
  const answer = (rule: string, list: Step[], rules = [{ rule: " A refund is at most  what was paid ", from: "C2" }, { rule: "Titles are unique", from: "map" }, { rule: "Titles are unique", from: "map" }]) =>
    asked.read(asked.schema.parse({ rules, cases: [{ ...about, rule, steps: steps(list) }], manual: [] }));
  const out = answer("1", [post]);
  assert.deepEqual(out.rules, [{ rule: "A refund is at most what was paid", from: "code", code: PAID }, { rule: "Titles are unique", from: "map" }]);
  assert.deepEqual(out.leftOut, [], "the code states the reason, though no field limit is broken");
  assert.deepEqual([(out.specs[0] as any).steps[0].expect.status, out.specs[0].source], [[400, 422], [{ kind: "code", ref: "POST /api/v1/orders" }, { kind: "code", ref: "A refund is at most what was paid (src/refund.service.ts:5)" }]]);
  // Without that rule, or with a rule about another route, it is still a guess
  assert.match(answer("none", [post]).leftOut[0].why, /breaks a known limit/);
  assert.match(answer("2", [post]).leftOut[0].why, /breaks a known limit/);
  assert.match(answer("1", [post], [{ rule: "x", from: "C1" }]).leftOut[0].why, /breaks a known limit/);
  // The status the code gives is one of the expected ones, also when it isn't a usual one
  assert.deepEqual((answer("1", [post], [{ rule: "x", from: "C3" }]).specs[0] as any).steps[0].expect.status, [400, 418, 422]);
  const own: Step[] = [{ route: "R1" }, { route: "R2", id: "step1", answer: "refused" }];
  assert.match(answer("none", own).leftOut[0].why, /ann may use/);
  assert.equal(answer("1", own, [{ rule: "x", from: "C1" }]).specs.length, 1);
  assert.equal(asked.schema.safeParse({ rules: [{ rule: "x", from: "C9" }], cases: [], manual: [] }).success, false, "no line that doesn't exist");
  assert.equal(asked.schema.safeParse({ rules: [{ rule: "x", from: "team" }], cases: [], manual: [] }).success, false, "the team said nothing");
  assert.deepEqual(askAbout({ map: ruled, part: apiPart, notes: "N", titles: [] })!.read({ rules: [{ rule: "x", from: "team" }, { rule: "Mail [EMAIL_1]", from: "map" }], cases: [], manual: [] }).rules, [{ rule: "x", from: "team" }]);
});

test("a page with more in its code than fits: only lines that were shown can be named", () => {
  const long = structuredClone(ruled);
  long.dashboards[0].pages[0].rules = Array.from({ length: 14 }, (_, i) => ({ when: `${i} ${"x".repeat(200)}`, says: "y".repeat(100), at: `a.tsx:${i}` }));
  const asked = askAbout({ map: long, part: pagePart, notes: null, titles: [] })!, shown = asked.prompt.match(/^  C\d+ code refuses/gm)!.length;
  assert.ok(shown > 3 && shown < 14, String(shown));
  const fits = (n: number) => asked.schema.safeParse({ rules: [{ rule: "x", from: `C${n}` }], cases: [], manual: [] }).success;
  assert.deepEqual([fits(shown), fits(shown + 1)], [true, false]);
});

test("rules of a page: what a form refuses becomes steps for a person, with the line it comes from", () => {
  const asked = askAbout({ map: ruled, part: pagePart, notes: null, titles: [] })!;
  assert.ok(asked.prompt.includes('C1 code refuses "Title is too short" when: title fails min(3)') && asked.prompt.includes('write those as "manual"'));
  assert.ok(!askAbout({ map, part: pagePart, notes: null, titles: [] })!.prompt.includes('write those as "manual"'));
  const { specs, rules } = asked.read(asked.schema.parse({ rules: [{ rule: "A title has 3 letters", from: "C1" }], cases: [], manual: [{ ...about, rule: "1", steps: ["Type ab as the title", "Save"] }] }));
  assert.equal(rules[0].code!.at, "src/pages/Orders.tsx:12");
  assert.deepEqual(specs[0].source, [{ kind: "page", ref: "admin /orders" }, { kind: "code", ref: "A title has 3 letters (src/pages/Orders.tsx:12)" }]);
});

// ─── The queue ───────────────────────────────────────────────────────────────

let api: TestApi, off: TestApi, url = "", down = false;
let seen: any[] = [], during: (() => Promise<unknown>) | null = null, text: (n: number) => string = () => "{}";
const model = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  seen.push(JSON.parse(raw));
  if (down) return void res.destroy();
  await during?.();
  res.end(JSON.stringify({ choices: [{ message: { content: text(seen.length) }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
});
let o: Awaited<ReturnType<typeof signup>>, projectId = "";
const call = (method: string, path: string, body?: unknown, token = o.token, id = projectId) => api.call(method, `/orgs/${o.orgId}/projects/${id}${path}`, { token, body });
const designer = async () => (await call("GET", "/test-designer")).body;
const drafts = async (id = projectId) => (await call("GET", "/test-cases", undefined, o.token, id)).body.cases as any[];
// Two calls at a time: some tests act as a second server while the first one waits for the AI
const deps = () => ({ db: api.db, vault: new Vault(api.vaultKey), config: loadConfig({ NODE_ENV: "test", JWT_SECRET: "x".repeat(32), VAULT_MASTER_KEY: api.vaultKey, AI_API_URL: url, AI_MODEL: "m", AI_MAX_PARALLEL: "2" }) });
const tick = () => designTick(deps());
const caseOf = (title: string, field = "count", value = "1") => JSON.stringify({ rules: [], cases: [{ ...about, title, steps: steps([{ route: "R1", check: [[field, "at_least", value]] }]) }], manual: [] });

async function newProject(name: string) {
  const id = (await api.call("POST", `/orgs/${o.orgId}/projects`, { token: o.token, body: { name } })).body.project.id;
  const env = (await call("POST", "/environments", { name: "staging", apiBaseUrl: "https://s.test" }, o.token, id)).body.environment.id;
  assert.equal((await call("POST", `/environments/${env}/credentials`, { name: "ann", role: "USER", identifier: "ann@s.test", secret: "pw-ann-secret" }, o.token, id)).status, 201);
  const key = (await call("POST", "/api-keys", { name: "ci" }, o.token, id)).body.key;
  const r = (module: string) => ({ method: "GET", path: `/api/v1/${module}`, apiPath: `/${module}`, module, authRequired: true, roles: [], multipart: false, middlewares: [] });
  const run = sampleRun([]);
  run.results.push({ plugin: "api-smoke", status: "passed", durationMs: 5, findings: [], answers: ["orders", "refunds"].map((m) => ({ method: "GET", path: `/api/v1/${m}`, fields: [{ path: "count", type: "integer" }] })) } as any);
  const up = await api.call("POST", "/runner/runs", { token: key, body: { ...run, environmentId: env, profile: {
    version: 1, apiPrefix: "/api/v1", healthPath: "/health", login: { path: "/api/v1/auth/login", tokenPath: "t" }, accounts: { ann: { role: "USER" } }, publicRoutes: [], privilegedPrefixes: [],
    tenantIsolation: { owner: "ann", attacker: "ann", sharedResources: [], pairs: [], maxIdsPerRoute: 3 }, cors: { allowedOrigins: [], probeOrigin: "https://evil.example" }, pathParams: {}, gateFailOn: "high", web: { slowMs: 3000, ignoreConsole: [], apps: [] }, routes: [r("orders"), r("refunds")],
  } } });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  return id as string;
}
const start = (areas = ["api:orders"], extra: object = {}, token = o.token, id = projectId) => call("POST", "/test-designer", { areas, ...extra }, token, id);

describe("the queue", () => {
  before(async () => {
    await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
    api = await startApi({ AI_API_URL: url, AI_MODEL: "m" });
    off = await startApi();
  });
  beforeEach(async () => {
    seen = []; during = null; down = false; text = (n) => caseOf(`Case ${n}`);
    await api.db.raw("update design_jobs set status = 'cancelled' where status in ('queued', 'running')");
    o = await signup(api, "designer");
    assert.equal((await api.call("PUT", `/orgs/${o.orgId}/ai`, { token: o.token, body: { enabled: true } })).status, 200);
    projectId = await newProject("Shop");
  });
  after(async () => { await api.close(); await off.close(); model.close(); });

  test("from a request to drafts: nothing is approved, they are marked as AI's, and the log shows the call", async () => {
    const d = await designer();
    assert.deepEqual([d.unavailable, d.job, d.areas.map((a: any) => [a.id, a.known]), d.fate.written], [null, null, [["api:orders", 1], ["api:refunds", 1]], 0]);
    text = (n) => (n === 1 ? JSON.stringify({ rules: [{ rule: "Orders are counted", from: "team" }], cases: [...JSON.parse(caseOf("Count is right")).cases, ...JSON.parse(caseOf("Made up", "count", "lots")).cases], manual: [] }) : caseOf("Refund count"));
    const r = await start(["api:orders", "api:refunds"], { notes: "  Orders are counted.  " });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual([r.body.job.status, r.body.job.total, r.body.job.now, r.body.job.notes], ["queued", 2, "orders", "Orders are counted."]);
    assert.equal((await start()).status, 409, "one at a time");
    assert.equal(await tick(), true);
    let { job } = await designer();
    assert.deepEqual([job.status, job.done, job.now, job.added], ["queued", 1, "refunds", 1]);
    assert.equal(await tick(), true);
    assert.equal(await tick(), false, "nothing left");
    ({ job } = await designer());
    assert.deepEqual([job.status, job.done, job.added, job.now], ["done", 2, 2, null]);
    assert.deepEqual(job.leftOut.map((l: any) => [l.title, l.part]), [["Made up", "orders"]]);
    assert.deepEqual(job.rules, [{ rule: "Orders are counted", from: "team", part: "orders" }]);
    const cases = await drafts();
    assert.deepEqual(cases.map((c) => [c.number, c.title, c.state, c.byAi]), [[2, "Refund count", "draft", true], [1, "Count is right", "draft", true]]);
    assert.ok(seen[0].messages.at(-1).content.includes("Orders are counted."));
    assert.equal(seen[1].messages.at(-1).content.includes("- Count is right"), true, "it knows the cases that exist");
    assert.ok(!JSON.stringify(seen).includes("pw-ann-secret") && !JSON.stringify(seen).includes("ann@s.test"));
    const { calls } = (await api.call("GET", `/orgs/${o.orgId}/ai/calls`, { token: o.token })).body;
    assert.deepEqual([calls.length, calls[0].purpose, calls[0].projectName], [2, "test-designer", "Shop"]);
    const audit = JSON.stringify((await api.call("GET", `/orgs/${o.orgId}/audit`, { token: o.token })).body);
    assert.ok(audit.includes("test_designer.started"));

    // What became of them
    const set = (id: string, state: string, revision = 1) => call("POST", `/test-cases/${id}/state`, { revision, state });
    assert.equal((await set(cases[0].id, "advisory")).status, 200);
    const { spec } = (await call("GET", `/test-cases/${cases[1].id}`)).body.testCase;
    assert.equal((await call("PUT", `/test-cases/${cases[1].id}`, { revision: 1, spec: { ...spec, expected: "Better words" } })).status, 200);
    await call("POST", "/test-cases", { version: 1, cases: [{ ...spec, title: "By a person" }] });
    assert.deepEqual((await designer()).fate, { written: 2, approvedAsWritten: 1, changed: 1, retired: 0, waiting: 0 });
    assert.equal((await set(cases[1].id, "retired", 2)).status, 200);
    assert.deepEqual((await designer()).fate, { written: 2, approvedAsWritten: 1, changed: 0, retired: 1, waiting: 0 });
    assert.deepEqual((await drafts()).map((c) => [c.title, c.byAi]).sort(), [["By a person", false], ["Count is right", true], ["Refund count", true]]);
  });

  test("who may start it, and what it refuses", async () => {
    const viewer = await addMember(api, o, "viewer"), dev = await addMember(api, o, "developer");
    assert.equal((await call("GET", "/test-designer", undefined, viewer.token)).status, 200);
    assert.equal((await start(undefined, {}, viewer.token)).status, 403);
    // A page is known, what it shows isn't
    await api.db.raw("update plugin_results set pages = '[{\"app\":\"admin\",\"path\":\"/audit-logs\",\"template\":\"/audit-logs\",\"status\":200}]' where answers is not null and run_id in (select id from runs where project_id = $1)", [projectId]);
    await api.db.raw("update environments set web_apps = '[{\"name\":\"admin\",\"baseUrl\":\"https://s.test/admin\",\"loginPath\":\"/login\",\"account\":\"ann\"}]' where project_id = $1", [projectId]);
    assert.deepEqual((await designer()).areas.at(-1), { id: "page:admin:/audit-logs", kind: "page", name: "/audit-logs", app: "admin", size: 1, known: 0, rules: 0, parts: 0 });
    assert.match((await start(["api:orders", "page:admin:/audit-logs"])).body.error.message, /hasn't seen the headings and buttons of \/audit-logs yet: press Run now/);
    assert.match((await start(["api:gone"])).body.error.message, /choose again/);
    assert.equal((await start([])).status, 400);
    assert.equal((await start(undefined, { notes: "x".repeat(DESIGN_RULES.maxNotes + 1) })).status, 400);
    assert.equal((await start(undefined, { model: "other" })).status, 400);
    const job = (await start(undefined, {}, dev.token)).body.job;
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" }, viewer.token)).status, 403);
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "queued" })).status, 409);
    const stranger = await signup(api, "designer-stranger");
    assert.equal((await call("GET", "/test-designer", undefined, stranger.token)).status, 404);
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" }, stranger.token)).status, 404);
    const second = await newProject("Second");
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" }, o.token, second)).status, 404, "a job of another project");
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" })).status, 200);
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" })).status, 409);

    await api.call("PUT", `/orgs/${o.orgId}/ai`, { token: o.token, body: { enabled: false } });
    assert.match((await designer()).unavailable, /owner or admin can turn it on/);
    assert.equal((await start()).status, 409);
    const n = await signup(off, "designer-off");
    const p = (await off.call("POST", `/orgs/${n.orgId}/projects`, { token: n.token, body: { name: "P" } })).body.project.id;
    assert.match((await off.call("GET", `/orgs/${n.orgId}/projects/${p}/test-designer`, { token: n.token })).body.unavailable, /isn't set up/);
    assert.equal(seen.length, 0);
  });

  test("too many parts are refused before anything is sent", async () => {
    await api.db.raw("update project_profiles set profile = jsonb_set(profile, '{routes}', (select jsonb_agg(jsonb_build_object('method', 'GET', 'path', '/api/v1/m' || n, 'apiPath', '/m' || n, 'module', 'm' || n, 'authRequired', true, 'roles', '[]'::jsonb, 'multipart', false, 'middlewares', '[]'::jsonb)) from generate_series(1, 21) n)) where project_id = $1", [projectId]);
    const areas = (await designer()).areas.map((a: any) => a.id);
    assert.equal(areas.length, 21);
    assert.match((await start(areas)).body.error.message, /21 parts.*at most 20/);
    assert.equal((await start(areas.slice(1))).status, 201);
  });

  test("an unusable answer costs only its part; an AI that can't be reached stops the job, which goes on later", async () => {
    text = (n) => (n <= 2 ? "I would rather not" : caseOf("Refund count"));
    const { job } = (await start(["api:orders", "api:refunds"])).body;
    await tick();
    assert.equal(seen.length, 2, "asked again once");
    let d = await designer();
    assert.deepEqual([d.job.status, d.job.done, d.job.leftOut.length, d.job.leftOut[0].title], ["queued", 1, 1, "orders"]);
    down = true;
    await tick();
    d = await designer();
    assert.deepEqual([d.job.status, d.job.done, d.job.now], ["stopped", 1, "refunds"]);
    assert.ok(d.job.error.length > 10);
    assert.equal(await tick(), false, "it doesn't try by itself");
    down = false;
    assert.equal((await call("POST", `/test-designer/${job.id}/state`, { state: "queued" })).status, 200);
    await tick();
    d = await designer();
    assert.deepEqual([d.job.status, d.job.added, d.job.error], ["done", 1, null]);
  });

  test("cancelled, or taken over, while the AI works: the late answer adds nothing", async () => {
    const { job } = (await start()).body;
    during = () => call("POST", `/test-designer/${job.id}/state`, { state: "cancelled" });
    await tick();
    assert.deepEqual([(await designer()).job.status, (await drafts()).length], ["cancelled", 0]);

    await start();
    during = async () => { during = null; await api.db.raw("update design_jobs set heartbeat_at = now() - interval '3 minutes' where status = 'running'"); assert.equal(await tick(), true, "another server takes a stale one"); };
    await tick();
    assert.deepEqual([(await designer()).job.status, (await designer()).job.added, (await drafts()).length], ["done", 1, 1]);
  });

  test("a server that is still working keeps its job; projects take turns", async () => {
    await start(["api:orders", "api:refunds"]);
    const second = await newProject("Second");
    assert.equal((await start(["api:orders"], {}, o.token, second)).status, 201);
    during = async () => { during = null; assert.equal(await tick(), true); assert.equal(await tick(), false, "both are taken"); };
    // The first project's part 1 is being worked on: the other tick gets the second project
    await tick();
    assert.deepEqual([(await drafts()).length, (await drafts(second)).length], [1, 1]);
    await tick();
    assert.equal((await designer()).job.status, "done");
  });

  test("a long job doesn't hold up another project's", async () => {
    await start(["api:orders", "api:refunds"]);
    const second = await newProject("Second");
    await start(["api:orders"], {}, o.token, second);
    await tick(); await tick();
    assert.deepEqual([(await designer()).job.done, (await drafts(second)).length], [1, 1]);
  });

  test("the same title added by a person meanwhile isn't added twice; a part that left the map is said", async () => {
    await start(["api:orders", "api:refunds"]);
    during = async () => { during = null; const spec = { kind: "manual", title: "CASE 1", expected: "E", steps: ["Look"] }; assert.equal((await call("POST", "/test-cases", { version: 1, cases: [spec] })).status, 201); };
    await tick();
    assert.deepEqual([(await designer()).job.added, (await drafts()).map((c) => c.title)], [0, ["CASE 1"]]);
    await api.db.raw("update project_profiles set profile = jsonb_set(profile, '{routes}', '[]') where project_id = $1", [projectId]);
    await tick();
    const { job } = await designer();
    assert.deepEqual([job.status, job.leftOut.map((l: any) => l.why).at(-1)], ["done", "The App map no longer knows it, or what it shows"]);
    assert.equal(seen.length, 1);
  });
});
