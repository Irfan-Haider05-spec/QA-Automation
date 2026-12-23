/**
 * All configuration comes from environment variables, validated once at boot.
 * A missing or malformed value stops the server with a clear message instead of
 * failing later at request time.
 */
import { z } from "zod";
import { BillingPlanSchema, DEFAULT_PLAN } from "@qa/shared";

const base64Key = z
  .string()
  .refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 random bytes, base64-encoded (openssl rand -base64 32)");

/** "true"/"1"/"yes" → true, "false"/"0"/"no"/"" → false. (z.coerce.boolean() would turn "false" into true.) */
/** Optional settings: an empty value (common in .env files and hosting panels) means "not set" */
const optional = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t.optional());

const orDefault = <T extends z.ZodTypeAny>(t: T, fallback: z.output<T>) => z.preprocess((v) => (v === "" ? undefined : v), t.default(fallback as any));

const envBool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === "") return fallback;
      const s = v.trim().toLowerCase();
      if (["true", "1", "yes"].includes(s)) return true;
      if (["false", "0", "no"].includes(s)) return false;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be true or false" });
      return z.NEVER;
    });

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4100),
  ISSUE_GATEWAY_URL: optional(z.string().url().refine((u) => { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && !x.search && !x.hash; })),
  ISSUE_GATEWAY_TOKEN: optional(z.string().min(32)),
  BILLING_PLANS: z.preprocess((v) => {
    if (!v) return [DEFAULT_PLAN];
    if (typeof v !== "string" || v.length > 50000) return null;
    try { return JSON.parse(v); } catch { return null; }
  }, z.array(BillingPlanSchema).min(1).max(30).refine((p) => new Set(p.map((v) => v.id)).size === p.length, "Plan IDs must be unique")),
  BILLING_GATEWAY_URL: optional(z.string().url().refine((u) => { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && !x.search && !x.hash; })),
  BILLING_GATEWAY_TOKEN: optional(z.string().min(32)),
  BILLING_WEBHOOK_SECRET: optional(z.string().min(32)),
  OIDC_ISSUER: optional(z.string().url().refine((u) => { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && !x.search && !x.hash; }, "must be an HTTPS issuer URL")),
  OIDC_CLIENT_ID: optional(z.string().min(1).max(300)),
  OIDC_CLIENT_SECRET: optional(z.string().min(1).max(2000)),
  OIDC_REDIRECT_URI: optional(z.string().url().refine((u) => { const x = new URL(u); return x.protocol === "https:" && !x.username && !x.password && !x.search && !x.hash; }, "must be a fixed HTTPS callback URL")),
  ARTIFACT_BUCKET: optional(z.string().min(3).max(63)),
  ARTIFACT_ENDPOINT: optional(z.string().url().refine((u) => { const url = new URL(u); return url.protocol === "https:" && !url.username && !url.password; }, "must be HTTPS without URL credentials")),
  ARTIFACT_REGION: z.string().default("us-east-1"),
  ARTIFACT_PATH_STYLE: envBool(false),
  ARTIFACT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * postgres://qa_app:...@host:5432/qa_platform  → real PostgreSQL (staging/production)
   * pglite://./.data/pg                         → embedded PostgreSQL in a folder (local dev)
   * pglite://memory                             → in-memory (tests)
   */
  DATABASE_URL: z.string().default("pglite://./.data/pg"),
  /** Owner connection used only to run migrations; defaults to DATABASE_URL */
  MIGRATION_DATABASE_URL: z.string().optional(),
  JWT_SECRET: z.string().min(32, "must be at least 32 characters"),
  ACCESS_TOKEN_TTL: z.string().default("15m"),
  REFRESH_TOKEN_DAYS: z.coerce.number().int().positive().default(30),
  /** Master key for the credentials vault (envelope encryption) */
  VAULT_MASTER_KEY: base64Key,
  /** Comma-separated dashboard origins allowed by CORS */
  CORS_ORIGINS: z.string().default("http://localhost:5173"),
  /** Allow http:// (not just https://) when verifying domain ownership; dev and test only */
  ALLOW_HTTP_VERIFICATION: envBool(false),
  /** Proxies in front of the API in production (Caddy → nginx → API = 2). Client IPs for rate limits come from X-Forwarded-For. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  /** open: anyone can create an account. invite: only the very first account, then people with an invite link. */
  SIGNUP_MODE: z.enum(["open", "invite"]).default("open"),
  INVITE_TTL_DAYS: z.coerce.number().int().positive().default(7),
  /** Shared secret of the hosted runners (≥ 32 chars). Unset = hosted runs disabled (jobs stay queued). */
  RUNNER_TOKEN: optional(z.string().min(32)),
  /** Run the scheduler (due schedules → jobs, stale-job cleanup) inside this API process */
  SCHEDULER_ENABLED: envBool(true),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(1000).default(30000),
  /** Run the uptime monitor (each monitored environment checked every minute or as set) inside this API process */
  UPTIME_ENABLED: envBool(true),
  UPTIME_TICK_MS: z.coerce.number().int().min(1000).default(15000),
  /** Uptime checks are kept this long */
  UPTIME_RETENTION_DAYS: z.coerce.number().int().min(7).max(400).default(90),
  /** A running job without a heartbeat for this long is retried once, then failed */
  JOB_STALE_SECONDS: z.coerce.number().int().min(30).default(180),
  /** Shortest allowed gap between two runs of a schedule */
  SCHEDULE_MIN_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(60),
  /** Outgoing mail for email notifications, e.g. smtp://user:pass@smtp.example.com:587. Unset = email channels can't be added. */
  SMTP_URL: optional(z.string().url()),
  MAIL_FROM: z.string().default("QA Platform <qa@localhost>"),
  /** Let webhooks/Slack point at private or plain-http addresses (dev and tests only; refused in production) */
  ALLOW_PRIVATE_WEBHOOKS: envBool(false),
  /** Let runs from VeriQ's server test 127.0.0.1/localhost environments (dev and tests only; refused in production) */
  ALLOW_LOCAL_TARGETS: envBool(false),
  NOTIFY_INTERVAL_MS: z.coerce.number().int().min(500).default(10000),
  /** Request logs: json (one JSON object per line), text, or off. Default: json in production, off in tests, text otherwise */
  LOG_FORMAT: z.enum(["json", "text", "off"]).optional(),
  /** Bearer token for GET /metrics (Prometheus). Unset = /metrics is off. */
  METRICS_TOKEN: optional(z.string().min(16)),
  /** Public dashboard URL, e.g. https://qa.example.com. Used for links in PR comments and commit statuses. */
  APP_URL: optional(z.string().url()).transform((u) => (u as string | undefined)?.replace(/\/+$/, "")),
  /** The VeriQ action tarball CI downloads (npm run build:action). Default: <repo>/dist/veriq-action.tgz */
  ACTION_BUNDLE_PATH: optional(z.string().min(1).max(500)),
  /** Public URL of this API as CI reaches it (written into generated workflows). Unset: taken from the request. */
  PUBLIC_API_URL: optional(z.string().url()).transform((u) => (u as string | undefined)?.replace(/\/+$/, "")),
  /**
   * GitHub App for "Connect GitHub repo" (all five set = on; none = off; some = boot error).
   * The private key is the App's .pem, base64-encoded onto one line.
   */
  GITHUB_APP_ID: optional(z.string().regex(/^\d{1,12}$/, "must be the numeric App ID")),
  GITHUB_APP_SLUG: optional(z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/i, "must be the App's URL name (github.com/apps/<slug>)")),
  GITHUB_APP_CLIENT_ID: optional(z.string().min(1).max(100)),
  GITHUB_APP_CLIENT_SECRET: optional(z.string().min(1).max(200)),
  GITHUB_APP_PRIVATE_KEY_BASE64: optional(z.string().max(20000).refine((v) => /-----BEGIN (RSA )?PRIVATE KEY-----/.test(Buffer.from(v, "base64").toString("utf8")), "must be the App's .pem private key, base64-encoded (base64 -w0 key.pem)")),
  /** Verifies webhooks from GitHub (installation removed). Unset = webhooks are refused. */
  GITHUB_WEBHOOK_SECRET: optional(z.string().min(16).max(200)),
  /** GitHub Enterprise Server: https://<host>/api/v3 and https://<host>. Defaults: github.com. */
  GITHUB_API_URL: z.string().url().default("https://api.github.com").transform((u) => u.replace(/\/+$/, "")),
  GITHUB_URL: z.string().url().default("https://github.com").transform((u) => u.replace(/\/+$/, "")),
  /** Cloudflare's API, to check a project's token before saving it (overridden in tests) */
  CLOUDFLARE_API_URL: z.string().url().default("https://api.cloudflare.com/client/v4").transform((u) => u.replace(/\/+$/, "")),
  /**
   * VeriQ's own AI: a service with the OpenAI chat API, up to and including its version, e.g.
   * http://127.0.0.1:11434/v1 for Ollama. Unset = no AI on this server. See docs/AI.md.
   */
  AI_API_URL: optional(z.string().url().regex(/^https?:/, "must be http:// or https://").transform((u) => u.replace(/\/+$/, ""))),
  AI_MODEL: optional(z.string().min(1).max(100)),
  /** Ollama needs none */
  AI_API_KEY: optional(z.string().min(8).max(400)),
  /** Tokens the model takes for text and answer together. A model server set lower cuts texts silently. */
  AI_CONTEXT_TOKENS: orDefault(z.coerce.number().int().min(2048).max(2_000_000), 8192),
  /** Calls the model answers at the same time; the others wait */
  AI_MAX_PARALLEL: orDefault(z.coerce.number().int().min(1).max(100), 1),
  /** Longest wait for a turn, and for an answer */
  AI_TIMEOUT_SECONDS: orDefault(z.coerce.number().int().min(10).max(3600), 600),
  /** Tokens per organization and calendar month, unless its plan says otherwise (monthlyAiTokens) */
  AI_ORG_MONTHLY_TOKENS: orDefault(z.coerce.number().int().min(0).max(1e12), 1_000_000),
  /** Dollars per million tokens of a paid model; leave unset on your own hardware */
  AI_PRICE_INPUT_USD: optional(z.coerce.number().min(0).max(1000)),
  AI_PRICE_OUTPUT_USD: optional(z.coerce.number().min(0).max(1000)),
  /** The most all organizations together may spend at those prices in a calendar month, in dollars */
  AI_PLATFORM_BUDGET_USD: orDefault(z.coerce.number().int().min(0).max(100_000), 20),
});

export type Config = z.infer<typeof schema>;

/** A host on this machine, its private network or a private VPN such as Tailscale (100.64–100.127), judged by its name or address alone */
export const ownNetwork = (host: string) => !host.includes(".") && !host.includes(":")
  || /\.(?:localhost|local|internal|lan)$/i.test(host)
  || /^(?:127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+$|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host)
  || /^\[(?:::1|f[cd][0-9a-f]{2}:.*)\]$/i.test(host);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  const c = parsed.data;
  c.LOG_FORMAT ??= c.NODE_ENV === "production" ? "json" : c.NODE_ENV === "test" ? "off" : "text";
  if (c.NODE_ENV === "production" && c.DATABASE_URL.startsWith("pglite://")) {
    throw new Error("Invalid configuration:\n  DATABASE_URL: production needs a real PostgreSQL URL, not pglite://");
  }
  if (c.NODE_ENV === "production" && c.ALLOW_HTTP_VERIFICATION) {
    throw new Error("Invalid configuration:\n  ALLOW_HTTP_VERIFICATION: must be false in production");
  }
  if (c.NODE_ENV === "production" && c.ALLOW_LOCAL_TARGETS) {
    throw new Error("Invalid configuration:\n  ALLOW_LOCAL_TARGETS: must be false in production");
  }
  if (c.NODE_ENV === "production" && c.ALLOW_PRIVATE_WEBHOOKS) {
    throw new Error("Invalid configuration:\n  ALLOW_PRIVATE_WEBHOOKS: must be false in production");
  }
  if (!c.AI_API_URL !== !c.AI_MODEL) throw new Error("Invalid configuration:\n  AI_API_URL / AI_MODEL: set both, or none");
  if (c.AI_API_URL && c.AI_API_KEY && (c.AI_PRICE_INPUT_USD === undefined || c.AI_PRICE_OUTPUT_USD === undefined)) {
    throw new Error("Invalid configuration:\n  AI_PRICE_INPUT_USD / AI_PRICE_OUTPUT_USD: set the model's prices per million tokens (0 if it is free), or its spending can't be limited");
  }
  if (c.NODE_ENV === "production" && c.AI_API_URL?.startsWith("http://") && !ownNetwork(new URL(c.AI_API_URL).hostname)) {
    throw new Error("Invalid configuration:\n  AI_API_URL: must be https:// outside the server's own network");
  }
  const github = [c.GITHUB_APP_ID, c.GITHUB_APP_SLUG, c.GITHUB_APP_CLIENT_ID, c.GITHUB_APP_CLIENT_SECRET, c.GITHUB_APP_PRIVATE_KEY_BASE64];
  if (github.some(Boolean) && !github.every(Boolean)) {
    throw new Error("Invalid configuration:\n  GITHUB_APP_*: set all of GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET and GITHUB_APP_PRIVATE_KEY_BASE64, or none");
  }
  if (c.NODE_ENV === "production" && [c.GITHUB_API_URL, c.GITHUB_URL].some((u) => !u.startsWith("https://"))) {
    throw new Error("Invalid configuration:\n  GITHUB_API_URL / GITHUB_URL: must be https:// in production");
  }
  return c;
}
