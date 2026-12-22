import { describe, expect, it } from "vitest";
import { ManualCancellationSource } from "../../support/manual-cancellation-source.js";
import { SequenceRandomSource } from "../../support/deterministic-sources.js";
import {
  classifyHttpStatus,
  classifyTransportFailure,
  computeBackoffDelayMs,
  createSafeError,
  isAutomaticRecoveryCategory,
  isAutomaticRetryCategory,
  parseRetryAfterMs,
} from "../../../src/trusted/translation/index.js";
import { makePolicy } from "./helpers.js";

describe("HTTP error classification", () => {
  it.each([
    [401, "authentication", "HTTP_401"],
    [402, "authentication", "HTTP_402"],
    [403, "authentication", "HTTP_403"],
    [400, "non-retryable", "HTTP_400"],
    [404, "non-retryable", "HTTP_404"],
    [408, "retryable", "HTTP_408"],
    [409, "non-retryable", "HTTP_409"],
    [422, "non-retryable", "HTTP_422"],
    [429, "rate-limited", "HTTP_429"],
    [500, "retryable", "HTTP_500"],
    [503, "retryable", "HTTP_503"],
    [302, "invalid-response", "HTTP_302"],
  ] as const)("maps %i to %s", (status, category, code) => {
    const result = classifyHttpStatus(status, null);
    expect(result.category).toBe(category);
    expect(result.code).toBe(code);
    expect(result.httpStatus).toBe(status);
  });

  it("keeps the server retry interval on rate limits and retryable HTTP statuses", () => {
    const rateLimited = classifyHttpStatus(429, 2_500);
    expect(rateLimited.category).toBe("rate-limited");
    expect(rateLimited.retryAfterMs).toBe(2_500);

    const unavailable = classifyHttpStatus(503, 4_000);
    expect(unavailable.category).toBe("retryable");
    expect(unavailable.retryAfterMs).toBe(4_000);

    const timeout = classifyHttpStatus(408, 1_500);
    expect(timeout.category).toBe("retryable");
    expect(timeout.retryAfterMs).toBe(1_500);

    const unauthorized = classifyHttpStatus(401, 2_500);
    expect(unauthorized.category).toBe("authentication");
    expect(unauthorized.retryAfterMs).toBeNull();
  });

  it("rejects non-HTTP status values as invalid responses", () => {
    expect(classifyHttpStatus(99, null).category).toBe("invalid-response");
    expect(classifyHttpStatus(600, null).category).toBe("invalid-response");
  });
});

describe("Retry-After parsing", () => {
  it("parses delta seconds, HTTP dates, and rate-limit reset headers", () => {
    expect(parseRetryAfterMs({ "Retry-After": "2" }, 1_000)).toBe(2_000);
    expect(parseRetryAfterMs({ "retry-after": "0" }, 1_000)).toBe(0);

    const now = 1_700_000_000_000;
    const date = new Date(now + 7_500).toUTCString();
    expect(parseRetryAfterMs({ "Retry-After": date }, now)).toBeGreaterThanOrEqual(
      7_000,
    );
    expect(parseRetryAfterMs({ "x-ratelimit-reset-after": "1.5" }, 0)).toBe(1_500);
    expect(parseRetryAfterMs({ "x-ratelimit-reset": "1700000002" }, now)).toBe(2_000);
  });

  it("ignores malformed or unsafe intervals", () => {
    expect(parseRetryAfterMs({ "Retry-After": "soon" }, 0)).toBeNull();
    expect(parseRetryAfterMs({ "Retry-After": "-1" }, 0)).toBeNull();
    expect(
      parseRetryAfterMs(
        { "Retry-After": "999999999999999999999999" },
        0,
      ),
    ).toBeNull();
    expect(parseRetryAfterMs({}, 0)).toBeNull();
  });
});

describe("transport error classification", () => {
  const activeSignal = () => new ManualCancellationSource().signal;

  it("keeps offline and unknown failures distinct from retryable failures", () => {
    const offline = classifyTransportFailure(
      Object.assign(new Error("socket"), { code: "ENOTFOUND" }),
      activeSignal(),
    );
    expect(offline.category).toBe("unknown");
    expect(offline.code).toBe("NETWORK_UNAVAILABLE");

    const reset = classifyTransportFailure(
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      activeSignal(),
    );
    expect(reset.category).toBe("retryable");
    expect(reset.code).toBe("NETWORK_RESET");

    const timeout = classifyTransportFailure(
      Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
      activeSignal(),
    );
    expect(timeout.category).toBe("retryable");
    expect(timeout.code).toBe("NETWORK_TIMEOUT");

    const unknown = classifyTransportFailure(
      new Error("secret-like raw message must not leak"),
      activeSignal(),
    );
    expect(unknown.category).toBe("unknown");
    expect(unknown.code).toBe("TRANSPORT_ERROR");
    expect(JSON.stringify(unknown)).not.toContain("secret-like");
  });

  it("reports cancellation when the supplied signal is already cancelled", () => {
    const cancellation = new ManualCancellationSource();
    cancellation.cancel("hidden");
    const result = classifyTransportFailure(new Error("aborted"), cancellation.signal);
    expect(result.category).toBe("cancelled");
    expect(result.code).toBe("CANCELLED");
  });
});

describe("backoff computation", () => {
  const retry = {
    mode: "bounded" as const,
    maxAttempts: 5,
    baseDelayMs: 100,
    maxDelayMs: 500,
    respectRetryAfter: true as const,
  };

  it("uses deterministic exponential backoff without a random source", () => {
    expect(
      computeBackoffDelayMs({ attempt: 1, retry, retryAfterMs: null }),
    ).toBe(100);
    expect(
      computeBackoffDelayMs({ attempt: 2, retry, retryAfterMs: null }),
    ).toBe(200);
    expect(
      computeBackoffDelayMs({ attempt: 3, retry, retryAfterMs: null }),
    ).toBe(400);
    expect(
      computeBackoffDelayMs({ attempt: 4, retry, retryAfterMs: null }),
    ).toBe(500);
  });

  it("applies injected jitter and never undercuts Retry-After", () => {
    const random = new SequenceRandomSource([0, 0.5]);
    expect(
      computeBackoffDelayMs({
        attempt: 1,
        retry,
        retryAfterMs: null,
        random,
      }),
    ).toBe(50);
    expect(
      computeBackoffDelayMs({
        attempt: 2,
        retry,
        retryAfterMs: null,
        random,
      }),
    ).toBe(150);
    expect(
      computeBackoffDelayMs({
        attempt: 1,
        retry,
        retryAfterMs: 1_200,
      }),
    ).toBe(1_200);
  });
});

describe("automatic retry and recovery categories", () => {
  it("retries only transient categories automatically", () => {
    expect(isAutomaticRetryCategory("retryable")).toBe(true);
    expect(isAutomaticRetryCategory("rate-limited")).toBe(true);
    for (const category of [
      "cancelled",
      "non-retryable",
      "configuration",
      "authentication",
      "invalid-response",
      "unknown",
    ] as const) {
      expect(isAutomaticRetryCategory(category)).toBe(false);
    }
  });

  it("allows recovery for transient and ambiguous failures only", () => {
    for (const category of [
      "retryable",
      "rate-limited",
      "invalid-response",
      "unknown",
    ] as const) {
      expect(isAutomaticRecoveryCategory(category)).toBe(true);
    }
    for (const category of [
      "cancelled",
      "non-retryable",
      "configuration",
      "authentication",
    ] as const) {
      expect(isAutomaticRecoveryCategory(category)).toBe(false);
    }
  });

  it("sanitizes provider codes and keeps positive attempt bounds", () => {
    const safe = createSafeError(
      {
        category: "unknown",
        code: "TRANSPORT_ERROR",
        messageKey: "translation.error.network",
        httpStatus: null,
        retryAfterMs: null,
        providerCode: "bad value <script>",
      },
      -2,
      0,
    );
    expect(safe.attempt).toBe(1);
    expect(safe.maxAttempts).toBe(1);
    expect(safe.providerCode).toBe("bad_value__script_");
  });

  it("builds policies without implicit production values", () => {
    const policy = makePolicy();
    expect(policy.policyVersion).toBe("test-policy-v1");
    expect(policy.fallback).toEqual({ mode: "disabled" });
    expect(policy.recovery).toEqual({ mode: "manual" });
  });
});
