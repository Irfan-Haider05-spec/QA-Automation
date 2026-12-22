/**
 * AI controls: what an organization decides about AI, the models it can pick, and what a call
 * costs. AI is off until an owner or admin turns it on. Format and rules: docs/AI.md.
 */
import { z } from "zod";

/** Money is counted in micro-dollars: a price of $1 per million tokens is 1 micro-dollar per token */
export const MICROS = 1_000_000;

export interface AiModel {
  id: string; name: string; note: string;
  /** Dollars per million tokens */
  input: number; output: number;
  /** Higher prices for the whole call when its input is longer than this */
  long?: { over: number; input: number; output: number };
}
/** List prices of the Claude API; check them against AI_PRICES_URL when changing a model */
export const AI_MODELS: readonly AiModel[] = [
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", note: "Cheapest and fastest", input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", note: "Good balance", input: 2, output: 10 },
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", note: "Strongest for code and long tasks", input: 4, output: 20 },
];
export const AI_PRICES_AS_OF = "2026-12-22";
export const AI_PRICES_URL = "https://platform.claude.com/docs/en/about-claude/pricing";
export const DEFAULT_AI_MODEL = "claude-sonnet-5-6";

export const AI_RULES = {
  defaultBudgetUsd: 10,
  maxBudgetUsd: 5000,
  /** What was sent and answered is deleted after this; the call and its cost stay */
  keepTextDays: 30,
  /** Characters in one call */
  maxPromptChars: 400_000,
  maxOutputTokens: 16_000,
} as const;

export const AiSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Whole dollars per calendar month (UTC); 0 stops every call */
  monthlyBudgetUsd: z.number().int().min(0).max(AI_RULES.maxBudgetUsd),
  model: z.string().refine((id) => AI_MODELS.some((m) => m.id === id), "Pick one of the listed models"),
}).strict();
export type AiSettings = z.infer<typeof AiSettingsSchema>;

/** The cost of a call in micro-dollars, rounded up */
export function aiCostMicros(modelId: string, inputTokens: number, outputTokens: number): number {
  const m = AI_MODELS.find((x) => x.id === modelId);
  if (!m) throw new Error(`No price for the model ${modelId}`);
  const p = m.long && inputTokens > m.long.over ? m.long : m;
  return Math.ceil(inputTokens * p.input + outputTokens * p.output);
}

/** done: answered; failed: the provider refused it, nothing was charged; unknown: no answer came, the most it can cost is counted */
export const AI_CALL_STATUSES = ["pending", "done", "failed", "unknown"] as const;
export type AiCallStatus = (typeof AI_CALL_STATUSES)[number];
