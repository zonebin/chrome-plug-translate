import type { RandomSource } from "../../contracts/index.js";
import type { TranslationExecutionPolicy } from "./types.js";

type RetryPolicy = TranslationExecutionPolicy["retry"];
type BoundedRetryPolicy = Extract<RetryPolicy, { readonly mode: "bounded" }>;

export interface BackoffInput {
  readonly attempt: number;
  readonly retry: BoundedRetryPolicy;
  readonly retryAfterMs: number | null;
  readonly random?: RandomSource;
}

const MAX_EXPONENT = 30;

export const computeBackoffDelayMs = (input: BackoffInput): number => {
  const { attempt, retry, retryAfterMs, random } = input;
  const exponent = Math.min(Math.max(attempt - 1, 0), MAX_EXPONENT);
  const rawDelay = Math.min(
    retry.maxDelayMs,
    retry.baseDelayMs * 2 ** exponent,
  );
  const jitterUnit = random ? random.nextUnit() : 1;
  const jittered = Math.round(rawDelay * (0.5 + 0.5 * jitterUnit));
  const boundedBackoff = Math.min(retry.maxDelayMs, Math.max(0, jittered));
  const delay =
    retryAfterMs === null
      ? boundedBackoff
      : Math.max(boundedBackoff, retryAfterMs);
  return Number.isSafeInteger(delay) ? delay : retry.maxDelayMs;
};
