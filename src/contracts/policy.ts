import { array, enumValue, literal, number, object, refine, union } from "./validation.js";
import type { Infer } from "./validation.js";
import { IdentifierSchema, PositiveIntegerSchema } from "./primitives.js";

export const FallbackTriggerCategorySchema = enumValue([
  "retryable",
  "rate-limited",
  "non-retryable",
  "configuration",
  "authentication",
  "invalid-response",
  "unknown",
] as const);

export const RetryPolicySchema = refine(
  union([
    object({
      mode: literal("never"),
    }),
    object({
      mode: literal("bounded"),
      maxAttempts: number({ integer: true, min: 2, max: 20 }),
      baseDelayMs: number({ integer: true, min: 0 }),
      maxDelayMs: number({ integer: true, min: 0 }),
      respectRetryAfter: literal(true),
    }),
  ] as const),
  (policy) => policy.mode === "never" || policy.baseDelayMs <= policy.maxDelayMs,
  "Retry base delay must not exceed the maximum delay.",
);

export const FallbackPolicySchema = union([
  object({
    mode: literal("disabled"),
  }),
  object({
    mode: literal("explicit"),
    fallbackProviderId: IdentifierSchema,
    triggerCategories: array(FallbackTriggerCategorySchema, { minLength: 1 }),
  }),
] as const);

export const RecoveryPolicySchema = union([
  object({
    mode: literal("manual"),
  }),
  object({
    mode: literal("automatic"),
    trigger: enumValue(["online", "settings-change", "content-change"] as const),
  }),
  object({
    mode: literal("automatic"),
    trigger: literal("timer"),
    delayMs: number({ integer: true, min: 1 }),
  }),
] as const);

export const ConcurrencyPolicySchema = object({
  globalJobs: PositiveIntegerSchema,
  perSessionJobs: PositiveIntegerSchema,
});

export const TranslationExecutionPolicySchema = object({
  policyVersion: IdentifierSchema,
  attemptTimeoutMs: PositiveIntegerSchema,
  requestDeadlineMs: PositiveIntegerSchema,
  concurrency: ConcurrencyPolicySchema,
  retry: RetryPolicySchema,
  fallback: FallbackPolicySchema,
  recovery: RecoveryPolicySchema,
});

export type FallbackTriggerCategory = Infer<
  typeof FallbackTriggerCategorySchema
>;
export type RetryPolicy = Infer<typeof RetryPolicySchema>;
export type FallbackPolicy = Infer<typeof FallbackPolicySchema>;
export type RecoveryPolicy = Infer<typeof RecoveryPolicySchema>;
export type ConcurrencyPolicy = Infer<typeof ConcurrencyPolicySchema>;
export type TranslationExecutionPolicy = Infer<
  typeof TranslationExecutionPolicySchema
>;
