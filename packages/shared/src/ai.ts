/**
 * AI controls: VeriQ brings its own AI, set up on the server; an organization only decides
 * whether to use it. Off until an owner or admin turns it on. Rules: docs/AI.md.
 */
import { z } from "zod";

export const AI_RULES = {
  /** What was sent and answered is deleted after this; the call and its size stay */
  keepTextDays: 30,
  /** Tokens an answer may have when a caller doesn't say */
  defaultAnswerTokens: 2000,
} as const;

export const AiSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type AiSettings = z.infer<typeof AiSettingsSchema>;

/** done: answered; failed: refused or not reached, nothing counted; unknown: no answer came, the most it can use is counted */
export const AI_CALL_STATUSES = ["pending", "done", "failed", "unknown"] as const;
export type AiCallStatus = (typeof AI_CALL_STATUSES)[number];
