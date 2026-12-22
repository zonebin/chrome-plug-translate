import type { CancellationSignal } from "../../contracts/index.js";
import type { ProviderParseFailure } from "../providers/index.js";
import type {
  SafeTranslationError,
  TranslationErrorCategory,
} from "./types.js";

export interface ErrorClassification {
  readonly category: TranslationErrorCategory;
  readonly code: string;
  readonly messageKey: string;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly providerCode: string | null;
}

const RETRYABLE_NETWORK_CODES = new Map<string, readonly [string, string]>([
  ["ECONNRESET", ["NETWORK_RESET", "translation.error.network"]],
  ["EPIPE", ["NETWORK_RESET", "translation.error.network"]],
  ["NETWORK_RESET", ["NETWORK_RESET", "translation.error.network"]],
  ["ETIMEDOUT", ["NETWORK_TIMEOUT", "translation.error.timeout"]],
  ["TIMEOUT", ["NETWORK_TIMEOUT", "translation.error.timeout"]],
  ["UND_ERR_CONNECT_TIMEOUT", ["NETWORK_TIMEOUT", "translation.error.timeout"]],
  ["UND_ERR_SOCKET", ["NETWORK_RESET", "translation.error.network"]],
  ["NETWORK_ERROR", ["NETWORK_RESET", "translation.error.network"]],
]);

const UNKNOWN_NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ERR_INTERNET_DISCONNECTED",
  "NETWORK_OFFLINE",
  "OFFLINE",
]);

const classification = (
  category: TranslationErrorCategory,
  code: string,
  messageKey: string,
  overrides: Partial<
    Pick<
      ErrorClassification,
      "httpStatus" | "retryAfterMs" | "providerCode"
    >
  > = {},
): ErrorClassification => ({
  category,
  code,
  messageKey,
  httpStatus: overrides.httpStatus ?? null,
  retryAfterMs: overrides.retryAfterMs ?? null,
  providerCode: overrides.providerCode ?? null,
});

export const cancelledClassification = (): ErrorClassification =>
  classification("cancelled", "CANCELLED", "translation.error.cancelled");

export const timeoutClassification = (
  code: "ATTEMPT_TIMEOUT" | "REQUEST_DEADLINE",
): ErrorClassification =>
  classification("retryable", code, "translation.error.timeout");

export const parseRetryAfterMs = (
  headers: Readonly<Record<string, string>>,
  now: number,
): number | null => {
  let retryAfter: string | undefined;
  let resetAfter: string | undefined;
  let resetAt: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (normalized === "retry-after") {
      retryAfter = value;
    } else if (normalized === "x-ratelimit-reset-after") {
      resetAfter = value;
    } else if (normalized === "x-ratelimit-reset") {
      resetAt = value;
    }
  }

  if (retryAfter !== undefined) {
    const trimmed = retryAfter.trim();
    if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) {
      if (!/^\d+$/u.test(trimmed)) {
        return null;
      }
      const seconds = Number(trimmed);
      const milliseconds = seconds * 1000;
      return Number.isSafeInteger(milliseconds) && milliseconds >= 0
        ? milliseconds
        : null;
    }
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      const delta = dateMs - now;
      if (!Number.isSafeInteger(delta)) {
        return null;
      }
      return delta < 0 ? 0 : delta;
    }
  }

  if (resetAfter !== undefined && /^\d+(?:\.\d+)?$/u.test(resetAfter.trim())) {
    const milliseconds = Math.ceil(Number(resetAfter.trim()) * 1000);
    return Number.isSafeInteger(milliseconds) && milliseconds >= 0
      ? milliseconds
      : null;
  }

  if (resetAt !== undefined && /^\d+(?:\.\d+)?$/u.test(resetAt.trim())) {
    const milliseconds = Math.ceil(Number(resetAt.trim()) * 1000 - now);
    if (!Number.isSafeInteger(milliseconds)) {
      return null;
    }
    return milliseconds < 0 ? 0 : milliseconds;
  }

  return null;
};

export const classifyHttpStatus = (
  status: number,
  retryAfterMs: number | null,
): ErrorClassification => {
  if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
    return classification(
      "invalid-response",
      "HTTP_STATUS_INVALID",
      "translation.error.invalidResponse",
    );
  }

  if (status === 401) {
    return classification(
      "authentication",
      "HTTP_401",
      "translation.error.authentication",
      { httpStatus: status },
    );
  }
  if (status === 402) {
    return classification(
      "authentication",
      "HTTP_402",
      "translation.error.quota",
      { httpStatus: status },
    );
  }
  if (status === 403) {
    return classification(
      "authentication",
      "HTTP_403",
      "translation.error.forbidden",
      { httpStatus: status },
    );
  }
  if (status === 408) {
    return classification(
      "retryable",
      "HTTP_408",
      "translation.error.timeout",
      { httpStatus: status, retryAfterMs },
    );
  }
  if (status === 429) {
    return classification(
      "rate-limited",
      "HTTP_429",
      "translation.error.rateLimited",
      { httpStatus: status, retryAfterMs },
    );
  }
  if (status >= 400 && status < 500) {
    return classification(
      "non-retryable",
      `HTTP_${status}`,
      status === 404
        ? "translation.error.notFound"
        : "translation.error.invalidRequest",
      { httpStatus: status },
    );
  }
  if (status >= 500 && status < 600) {
    return classification(
      "retryable",
      `HTTP_${status}`,
      "translation.error.server",
      { httpStatus: status, retryAfterMs },
    );
  }

  return classification(
    "invalid-response",
    `HTTP_${status}`,
    "translation.error.invalidResponse",
    { httpStatus: status },
  );
};

const errorCodeOf = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : null;
};

export const classifyTransportFailure = (
  error: unknown,
  signal: CancellationSignal,
): ErrorClassification => {
  if (signal.isCancelled) {
    return cancelledClassification();
  }

  const code = errorCodeOf(error);
  if (code !== null) {
    const retryable = RETRYABLE_NETWORK_CODES.get(code);
    if (retryable) {
      return classification("retryable", retryable[0], retryable[1]);
    }
    if (UNKNOWN_NETWORK_CODES.has(code)) {
      return classification(
        "unknown",
        "NETWORK_UNAVAILABLE",
        "translation.error.networkUnavailable",
      );
    }
    return classification(
      "unknown",
      "TRANSPORT_ERROR",
      "translation.error.network",
      {
        providerCode: code.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 64),
      },
    );
  }

  return classification("unknown", "TRANSPORT_ERROR", "translation.error.network");
};

export const classifyProviderParseFailure = (
  failure: ProviderParseFailure,
): ErrorClassification =>
  classification(
    "invalid-response",
    failure.code,
    failure.messageKey,
    failure.providerCode === undefined
      ? {}
      : { providerCode: failure.providerCode },
  );

export const classifyConfigurationFailure = (
  code: string,
  messageKey = "translation.error.configuration",
): ErrorClassification => classification("configuration", code, messageKey);

export const classifyNonRetryableFailure = (
  code: string,
  messageKey = "translation.error.invalidRequest",
): ErrorClassification =>
  classification("non-retryable", code, messageKey);

export const classifyAuthenticationFailure = (
  code: string,
  messageKey = "translation.error.authentication",
): ErrorClassification => classification("authentication", code, messageKey);

export const isAutomaticRetryCategory = (
  category: TranslationErrorCategory,
): boolean => category === "retryable" || category === "rate-limited";

export const isAutomaticRecoveryCategory = (
  category: TranslationErrorCategory,
): boolean =>
  category === "retryable" ||
  category === "rate-limited" ||
  category === "invalid-response" ||
  category === "unknown";

export const createSafeError = (
  classificationValue: ErrorClassification,
  attempt: number,
  maxAttempts: number,
): SafeTranslationError => {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1;
  const safeMaxAttempts = Number.isSafeInteger(maxAttempts) && maxAttempts >= 1
    ? maxAttempts
    : 1;
  const providerCode = classificationValue.providerCode;
  return {
    category: classificationValue.category,
    code: classificationValue.code,
    messageKey: classificationValue.messageKey,
    attempt: safeAttempt,
    maxAttempts: safeMaxAttempts,
    httpStatus: classificationValue.httpStatus,
    retryAfterMs: classificationValue.retryAfterMs,
    providerCode:
      providerCode === null
        ? null
        : providerCode.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 64),
  };
};
