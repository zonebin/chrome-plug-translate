import { enumValue, nullable, object } from "./validation.js";
import type { Infer } from "./validation.js";
import {
  HttpStatusSchema,
  IdentifierSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
} from "./primitives.js";

export const ErrorCategorySchema = enumValue([
  "cancelled",
  "retryable",
  "rate-limited",
  "non-retryable",
  "configuration",
  "authentication",
  "invalid-response",
  "unknown",
] as const);

export const SafeTranslationErrorSchema = object({
  category: ErrorCategorySchema,
  code: IdentifierSchema,
  messageKey: IdentifierSchema,
  attempt: PositiveIntegerSchema,
  maxAttempts: PositiveIntegerSchema,
  httpStatus: nullable(HttpStatusSchema),
  retryAfterMs: nullable(NonNegativeIntegerSchema),
  providerCode: nullable(IdentifierSchema),
});

export const RateLimitDetailsSchema = object({
  retryAfterMs: nullable(NonNegativeIntegerSchema),
  limit: nullable(PositiveIntegerSchema),
  remaining: nullable(NonNegativeIntegerSchema),
  windowMs: nullable(PositiveIntegerSchema),
});

export type ErrorCategory = Infer<typeof ErrorCategorySchema>;
export type SafeTranslationError = Infer<typeof SafeTranslationErrorSchema>;
export type RateLimitDetails = Infer<typeof RateLimitDetailsSchema>;
