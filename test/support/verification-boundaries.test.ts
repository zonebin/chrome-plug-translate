import { describe, expect, it } from "vitest";
import {
  SafeTranslationErrorSchema,
  SettingsPatchSchema,
  TranslationExecutionPolicySchema,
  decodePageObservation,
  jsonByteLength,
  parseRuntimeMessage,
  parseRuntimeMessageAt,
  string,
  validate,
  validatePageObservation,
} from "../../src/contracts/index.js";
import type { RequestSpec } from "../../src/contracts/index.js";
import { FakeRequestTransport } from "./fake-request-transport.js";
import { ManualCancellationSource } from "./manual-cancellation-source.js";
import {
  settingsCommitMessage,
  translationRequestMessage,
} from "./fixtures.js";

const validPolicy = () => ({
  policyVersion: "fixture-policy-1",
  attemptTimeoutMs: 2_500,
  requestDeadlineMs: 8_000,
  concurrency: {
    globalJobs: 4,
    perSessionJobs: 2,
  },
  retry: {
    mode: "never" as const,
  },
  fallback: {
    mode: "disabled" as const,
  },
  recovery: {
    mode: "manual" as const,
  },
});

describe("verification boundary invariants", () => {
  it("accepts exact message-age and future-skew boundaries", () => {
    expect(
      parseRuntimeMessageAt(settingsCommitMessage(), {
        senderRole: "trusted-extension-page",
        now: 2_000,
        maxAgeMs: 1_000,
        maxFutureSkewMs: 100,
      }).ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageAt(settingsCommitMessage(), {
        senderRole: "trusted-extension-page",
        now: 900,
        maxAgeMs: 1_000,
        maxFutureSkewMs: 100,
      }).ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageAt(settingsCommitMessage(), {
        senderRole: "trusted-extension-page",
        now: 899,
        maxAgeMs: 1_000,
        maxFutureSkewMs: 100,
      }).ok,
    ).toBe(false);
  });

  it("rejects values that JSON serialization cannot represent", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;

    expect(jsonByteLength(cyclic).ok).toBe(false);
    expect(jsonByteLength(1n).ok).toBe(false);
  });

  it("rejects invalid page-observation limits and byte-heavy Unicode payloads", () => {
    const observation = {
      protocolVersion: 1,
      type: "subtitle.observation",
      messageId: "observation-1",
      requestId: "observation-request-1",
      sessionId: "session-1",
      sequence: 1,
      issuedAt: 1_000,
      content: {
        sourceKind: "fixture-site",
        sourceId: "item-42",
        contentVersion: "version-7",
        sourceHash: "a".repeat(64),
      },
      sourceRevision: "b".repeat(64),
      cues: [
        {
          cueId: "cue-1",
          startMs: 0,
          endMs: 1_000,
          text: "界".repeat(10),
        },
      ],
    };

    expect(
      validatePageObservation(observation, {
        maxBytes: 4_096,
        maxCues: 0,
        maxTextCharacters: 256,
      }).ok,
    ).toBe(false);

    const json = JSON.stringify(observation);
    const asciiLimit = json.length - 5;
    expect(asciiLimit).toBeLessThan(Buffer.byteLength(json, "utf8"));
    expect(
      decodePageObservation(json, {
        maxBytes: asciiLimit,
        maxCues: 4,
        maxTextCharacters: 256,
      }).ok,
    ).toBe(false);
  });

  it("keeps validation deterministic for schemas using patterned strings", () => {
    const schema = string({ pattern: /^a+$/gu });
    expect(validate(schema, "aaa").ok).toBe(true);
    expect(validate(schema, "aaa").ok).toBe(true);

    const sticky = /a+/y;
    sticky.lastIndex = 2;
    const stickySchema = string({ pattern: sticky });
    expect(validate(stickySchema, "aaa").ok).toBe(true);
    expect(validate(stickySchema, "aaa").ok).toBe(true);
    expect(validate(stickySchema, "baaa").ok).toBe(false);
    expect(sticky.lastIndex).toBe(2);
  });

  it("requires at least one defined field for patch objects and runtime settings.commit", () => {
    expect(validate(SettingsPatchSchema, {}).ok).toBe(false);
    expect(validate(SettingsPatchSchema, { enabled: undefined }).ok).toBe(false);
    expect(
      validate(SettingsPatchSchema, {
        enabled: undefined,
        preferredProviderId: undefined,
      }).ok,
    ).toBe(false);
    expect(
      validate(SettingsPatchSchema, {
        subtitles: { enabled: undefined },
      }).ok,
    ).toBe(false);

    const invalidType = validate(SettingsPatchSchema, { enabled: "not-boolean" });
    expect(invalidType.ok).toBe(false);
    if (!invalidType.ok) {
      expect(invalidType.issues.map((issue) => issue.code)).toEqual(["expected_type"]);
    }

    const partial = validate(SettingsPatchSchema, {
      enabled: false,
      preferredProviderId: undefined,
    });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.value).toEqual({ enabled: false });
    }

    const emptyCommit = {
      ...settingsCommitMessage(),
      payload: {
        expectedRevision: 3,
        patch: { enabled: undefined },
      },
    };
    const emptyCommitResult = parseRuntimeMessage(emptyCommit);
    expect(emptyCommitResult.ok).toBe(false);
    if (!emptyCommitResult.ok) {
      expect(
        emptyCommitResult.issues.some((issue) => issue.code === "too_small"),
      ).toBe(true);
    }

    const emptyNestedCommit = {
      ...settingsCommitMessage(),
      payload: {
        expectedRevision: 3,
        patch: { subtitles: { enabled: undefined } },
      },
    };
    expect(parseRuntimeMessage(emptyNestedCommit).ok).toBe(false);

    const validCommit = {
      ...settingsCommitMessage(),
      payload: {
        expectedRevision: 3,
        patch: { enabled: false, preferredProviderId: undefined },
      },
    };
    const validCommitResult = parseRuntimeMessageAt(validCommit, {
      senderRole: "trusted-extension-page",
      now: 1_000,
      maxAgeMs: 1_000,
      maxFutureSkewMs: 100,
    });
    expect(validCommitResult.ok).toBe(true);
    if (validCommitResult.ok && validCommitResult.value.type === "settings.commit") {
      expect(validCommitResult.value.payload.patch).toEqual({ enabled: false });
    }
  });
});

describe("error and policy consistency", () => {
  it("rejects a safe error whose attempt exceeds maxAttempts", () => {
    const result = validate(SafeTranslationErrorSchema, {
      category: "rate-limited",
      code: "provider-rate-limit",
      messageKey: "errors.rateLimited",
      attempt: 3,
      maxAttempts: 2,
      httpStatus: 429,
      retryAfterMs: 1_000,
      providerCode: null,
    });
    expect(result.ok).toBe(false);
  });

  it("enforces category-specific safe error invariants", () => {
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "cancelled",
        code: "request-cancelled",
        messageKey: "errors.cancelled",
        attempt: 1,
        maxAttempts: 3,
        httpStatus: null,
        retryAfterMs: null,
        providerCode: null,
      }).ok,
    ).toBe(true);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "cancelled",
        code: "request-cancelled",
        messageKey: "errors.cancelled",
        attempt: 1,
        maxAttempts: 3,
        httpStatus: 429,
        retryAfterMs: null,
        providerCode: null,
      }).ok,
    ).toBe(false);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "cancelled",
        code: "request-cancelled",
        messageKey: "errors.cancelled",
        attempt: 1,
        maxAttempts: 3,
        httpStatus: null,
        retryAfterMs: 500,
        providerCode: null,
      }).ok,
    ).toBe(false);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "rate-limited",
        code: "provider-rate-limit",
        messageKey: "errors.rateLimited",
        attempt: 1,
        maxAttempts: 2,
        httpStatus: 503,
        retryAfterMs: 1_000,
        providerCode: null,
      }).ok,
    ).toBe(false);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "authentication",
        code: "provider-auth",
        messageKey: "errors.authentication",
        attempt: 1,
        maxAttempts: 1,
        httpStatus: 500,
        retryAfterMs: null,
        providerCode: null,
      }).ok,
    ).toBe(false);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "configuration",
        code: "provider-config",
        messageKey: "errors.configuration",
        attempt: 1,
        maxAttempts: 1,
        httpStatus: null,
        retryAfterMs: 1_000,
        providerCode: null,
      }).ok,
    ).toBe(false);
    expect(
      validate(SafeTranslationErrorSchema, {
        category: "retryable",
        code: "provider-unavailable",
        messageKey: "errors.retryable",
        attempt: 2,
        maxAttempts: 3,
        httpStatus: 503,
        retryAfterMs: 1_500,
        providerCode: null,
      }).ok,
    ).toBe(true);
  });

  it("rejects fallback policies that could turn cancellation into new work", () => {
    const result = validate(TranslationExecutionPolicySchema, {
      ...validPolicy(),
      fallback: {
        mode: "explicit",
        fallbackProviderId: "fixture-fallback",
        triggerCategories: ["cancelled"],
      },
    });
    expect(result.ok).toBe(false);

    expect(
      validate(TranslationExecutionPolicySchema, {
        ...validPolicy(),
        fallback: {
          mode: "explicit",
          fallbackProviderId: "fixture-fallback",
          triggerCategories: ["retryable", "cancelled"],
        },
      }).ok,
    ).toBe(false);

    expect(
      validate(TranslationExecutionPolicySchema, {
        ...validPolicy(),
        fallback: {
          mode: "explicit",
          fallbackProviderId: "fixture-fallback",
          triggerCategories: ["retryable", "rate-limited"],
        },
      }).ok,
    ).toBe(true);
  });
});

describe("fake request cancellation", () => {
  const send = (signal: RequestSpec["signal"]): RequestSpec => ({
    url: "https://fixture.invalid/translate",
    method: "POST",
    headers: {},
    body: "fixture",
    signal,
  });

  it("does not record or consume a queued outcome for an already-cancelled request", async () => {
    const transport = new FakeRequestTransport();
    const cancelledSource = new ManualCancellationSource();
    cancelledSource.cancel("hidden");
    transport.enqueueResponse({
      status: 200,
      headers: {},
      bodyText: "still-available",
    });

    await expect(
      transport.send(send(cancelledSource.signal)),
    ).rejects.toMatchObject({
      name: "RequestCancelledError",
      reason: "hidden",
    });
    expect(transport.requests).toHaveLength(0);

    const liveSource = new ManualCancellationSource();
    const response = await transport.send(send(liveSource.signal));
    expect(response.bodyText).toBe("still-available");
    expect(transport.requests).toHaveLength(1);
  });

  it("does not consume a queued outcome before rejecting a cancelled signal", async () => {
    const transport = new FakeRequestTransport();
    const cancelledSource = new ManualCancellationSource();
    cancelledSource.cancel("navigated");
    transport.enqueueResponse({
      status: 200,
      headers: {},
      bodyText: "available-for-live-request",
    });

    await expect(
      transport.send(send(cancelledSource.signal)),
    ).rejects.toMatchObject({
      name: "RequestCancelledError",
      reason: "navigated",
    });

    const liveSource = new ManualCancellationSource();
    const response = await transport.send(send(liveSource.signal));
    expect(response.bodyText).toBe("available-for-live-request");
  });
  it("rejects already-cancelled requests even with an empty queue and ignores late rejections", async () => {
    const transport = new FakeRequestTransport();
    const cancelledSource = new ManualCancellationSource();
    cancelledSource.cancel("user");

    await expect(
      transport.send(send(cancelledSource.signal)),
    ).rejects.toMatchObject({
      name: "RequestCancelledError",
      reason: "user",
    });
    expect(transport.requests).toHaveLength(0);

    const inflightSource = new ManualCancellationSource();
    const deferred = transport.enqueueDeferred();
    const pending = transport.send(send(inflightSource.signal));
    expect(inflightSource.listenerCount).toBe(1);

    inflightSource.cancel("shutdown");
    await expect(pending).rejects.toMatchObject({
      name: "RequestCancelledError",
      reason: "shutdown",
    });
    expect(inflightSource.listenerCount).toBe(0);

    deferred.reject(new Error("late failure"));
    await Promise.resolve();
    expect(inflightSource.listenerCount).toBe(0);
    expect(transport.requests).toHaveLength(1);
  });
});

describe("contract boundary checks", () => {
  it("keeps source text empty payloads invalid for translation requests", () => {
    const message = structuredClone(translationRequestMessage());
    if (message.type === "translation.request") {
      message.payload.sourceText = "";
    }
    expect(parseRuntimeMessageAt(message, {
      senderRole: "site-script",
      now: 1_000,
      maxAgeMs: 1_000,
      maxFutureSkewMs: 100,
    }).ok).toBe(false);
  });
});
