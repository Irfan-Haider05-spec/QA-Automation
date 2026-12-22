/** What leaves for an AI provider: no secret, no personal data, and still a text that makes sense. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AI_MODELS, aiCostMicros, aiRedactor, AiSettingsSchema, DEFAULT_AI_MODEL } from "@qa/shared";

const clean = (text: string, known: string[] = []) => aiRedactor(known).redact(text);
// Put together here, so no scanner takes this file for a leak
const j = (...parts: string[]) => parts.join("");
const JWT = j("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U");

test("no secret gets through, however it is written", () => {
  const S = "Tr0ub4dor";
  const cases: Array<[string, string]> = [
    [`{"email":"x","password":"${S}"}`, S], [`{\\"password\\":\\"${S}\\"}`, S], [`{ password: '${S}' }`, S], [`DB_PASSWORD=${S}`, S], [`QA_DB_PASS=${S}`, S],
    [`password: ${S}\nrole: admin`, S], [`const apiKey = "${S}";`, S], [`https://x.test/reset?token=${S}&a=1`, S], [`client_secret = \`${S}\``, S],
    [`<password>${S}</password>`, S], [`<input type="password" id="p" value="${S}">`, S], [`Cookie: sid=${S}; theme=dark`, S],
    [`postgres://admin:${S}@db.internal:5432/app`, S], [`mongodb+srv://root:${S}@cluster0.example.net`, S], [`redis://:${S}@cache:6379`, S],
    [`Authorization: Bearer ${S}abc`, S], [`curl -H 'authorization: Basic ${S}=='`, S], [`"password" : "a \\"${S}\\" b"`, S],
    [`session ${JWT} end`, JWT.slice(-20)], [j("key ", "sk-", "ant-api03-abcdefghijklmnopqrstuv"), "abcdefghij"], [j("AK", "IAIOSFODNN7EXAMPLE"), "IOSFODNN7"],
    [j("gh", "p_0123456789abcdefghijABCDEFGHIJ012345"), "0123456789ab"], [j("sk_", "live_51H8abcdefghijklmnop"), "51H8abc"],
    [j("-----BEGIN RSA ", "PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc\n-----END RSA ", "PRIVATE KEY-----"), "MIIEow"],
    [j("-----BEGIN ", "PRIVATE KEY-----\nMIIEcutoff"), "MIIEcutoff"], ["sent Zx9kQ2mN7pR4sT1vW8yB3cD6fG0hJ5lK as is", "Zx9kQ2mN"], ["hash 5f4dcc3b5aa765d61d8327deb882cf99.", "5f4dcc3b"],
  ];
  for (const [text, secret] of cases) {
    const out = clean(text);
    assert.ok(!out.includes(secret), `${text}\n→ ${out}`);
    assert.match(out, /\[SECRET_1\]/, text);
  }
});

test("a secret VeriQ stores is found anywhere, also encoded", () => {
  const s = 'p@ss "w/ü" 1';
  for (const text of [`typed ${s} there`, JSON.stringify({ note: s }), `?q=${encodeURIComponent(s)}`, `log ${Buffer.from(s).toString("base64")}`]) {
    const out = clean(text, [s]);
    assert.match(out, /\[SECRET_\d\]/, text);
    for (const form of [s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s), Buffer.from(s).toString("base64").replace(/=+$/, "")]) assert.ok(!out.includes(form), out);
  }
  // The longer secret first, so its rest doesn't stay behind
  assert.equal(clean("x summer2026! y", ["summer", "summer2026!"]), "x [SECRET_1] y");
});

test("personal data becomes placeholders; the same value keeps the same one", () => {
  const r = aiRedactor();
  assert.equal(r.redact("Log in as Sara@Shop.pk, then as ali@shop.pk, then sara@shop.pk"), "Log in as [EMAIL_1], then as [EMAIL_2], then [EMAIL_1]");
  assert.equal(r.redact("and sara@shop.pk again"), "and [EMAIL_1] again");
  assert.deepEqual(r.counts(), { EMAIL: 4 });
  for (const [text, kind, gone] of [
    ["call +92 300 1234567 now", "PHONE", "1234567"], ["call 0300-1234567 now", "PHONE", "1234567"], ["call (415) 555-2671 now", "PHONE", "2671"],
    ["cnic 35202-1234567-1", "ID_NUMBER", "1234567"], ["ssn 078-05-1120", "ID_NUMBER", "1120"], ["paid with 4242 4242 4242 4242", "CARD", "4242"],
    ["to PK36SCBL0000001123456702", "IBAN", "1123456702"], ["from 203.0.113.9:443", "IP", "203.0"], ["from 2001:db8:85a3:0:0:8a2e:370:7334", "IP", "8a2e"],
    ['{"fullName":"Sara Khan"}', "PERSONAL", "Khan"], ['{"shippingAddress": "12 Mall Road"}', "PERSONAL", "Mall"], ['{"dateOfBirth":"1990-01-02"}', "PERSONAL", "1990"],
  ] as const) {
    const out = clean(text);
    assert.ok(!out.includes(gone) && out.includes(`[${kind}_1]`), `${text} → ${out}`);
  }
});

test("what a test needs stays readable", () => {
  for (const text of [
    "GET /api/v1/orders/42?page=2 → 200 in 153 ms", "id 3f2504e0-4f89-41d3-9a0c-0305e82c3301", "password: z.string().min(8)", "password: string;", '{"password": "{{account.password}}"}',
    "const token = req.headers.authorization", "http://127.0.0.1:4100 and 192.168.1.20", "version 5.6.1, at 2026-12-22T10:15:30.123Z", "total 1797918429521", "price: 12.50, name: Blue shirt",
    "getUserByIdAndTenantForAdminPanelV2Controller", "emailAddress: required", "src/modules/testcases/testcases.routes.ts:120",
  ]) assert.equal(clean(text), text);
  // Cleaning twice changes nothing more
  const once = clean(`password=abc123 Authorization: Bearer abcdefgh12 sara@shop.pk`);
  assert.equal(clean(once), once);
});

test("large and awkward texts are cleaned in reasonable time", () => {
  for (const text of ["a-".repeat(200_000), "password".repeat(50_000), "1 ".repeat(200_000), "a".repeat(400_000), "0:".repeat(200_000), "a.".repeat(200_000), '"token":"'.repeat(44_000), "<input ".repeat(57_000), "x://".repeat(100_000), "A1b".repeat(133_000), "eyJabcde.".repeat(44_000), "- ".repeat(200_000)]) {
    const t = Date.now();
    clean(text);
    assert.ok(Date.now() - t < 4000, `${text.slice(0, 12)}… took ${Date.now() - t} ms`);
  }
});

test("the cost of a call, and settings that make sense", () => {
  assert.equal(aiCostMicros("claude-opus-5-6", 50_000, 15_000), 500_000); // the provider's own example: $0.20 + $0.30
  assert.equal(aiCostMicros("claude-haiku-5-5", 100_000, 1000), 10_500);
  assert.equal(aiCostMicros("claude-haiku-5-5", 100_001, 1000), 52_501); // the long-input price holds for the whole call, rounded up
  assert.throws(() => aiCostMicros("someone-elses-model", 1, 1), /No price/);
  assert.ok(AI_MODELS.some((m) => m.id === DEFAULT_AI_MODEL));
  const ok = { enabled: true, monthlyBudgetUsd: 10, model: DEFAULT_AI_MODEL };
  assert.ok(AiSettingsSchema.safeParse(ok).success);
  for (const bad of [{ ...ok, monthlyBudgetUsd: -1 }, { ...ok, monthlyBudgetUsd: 1e6 }, { ...ok, model: "gpt" }, { ...ok, key: "x" }]) assert.ok(!AiSettingsSchema.safeParse(bad).success);
});
