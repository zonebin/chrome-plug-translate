import { enumValue, nullable, object, refine } from "./validation.js";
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

export const SafeTranslationErrorSchema = refine(
  object({
    category: ErrorCategorySchema,
    code: IdentifierSchema,
    messageKey: IdentifierSchema,
    attempt: PositiveIntegerSchema,
    maxAttempts: PositiveIntegerSchema,
    httpStatus: nullable(HttpStatusSchema),
    retryAfterMs: nullable(NonNegativeIntegerSchema),
    providerCode: nullable(IdentifierSchema),
  }),
  (error) => {
    if (error.attempt > error.maxAttempts) {
      return false;
    }
    if (
      error.retryAfterMs !== null &&
      error.category !== "rate-limited" &&
      error.category !== "retryable"
    ) {
      return false;
    }
    if (error.category === "cancelled" && error.httpStatus !== null) {
      return false;
    }
    if (
      error.category === "rate-limited" &&
      error.httpStatus !== null &&
      error.httpStatus !== 429
    ) {
      return false;
    }
    if (
      error.category === "authentication" &&
      error.httpStatus !== null &&
      error.httpStatus !== 401 &&
      error.httpStatus !== 403
    ) {
      return false;
    }
    return true;
  },
  "Translation error fields must be internally consistent with attempt bounds and category.",
);

export const RateLimitDetailsSchema = object({
  retryAfterMs: nullable(NonNegativeIntegerSchema),
  limit: nullable(PositiveIntegerSchema),
  remaining: nullable(NonNegativeIntegerSchema),
  windowMs: nullable(PositiveIntegerSchema),
});

export type ErrorCategory = Infer<typeof ErrorCategorySchema>;
export type SafeTranslationError = Infer<typeof SafeTranslationErrorSchema>;
export type RateLimitDetails = Infer<typeof RateLimitDetailsSchema>;
