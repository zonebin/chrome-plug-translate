import { describe, expect, it } from "vitest";
import {
  CacheInvalidationRequestSchema,
  CacheReferenceSchema,
  ErrorCategorySchema,
  PageObservationSchema,
  PublicSettingsSchema,
  RetryPolicySchema,
  SafeTranslationErrorSchema,
  SessionLeaseSchema,
  TranslationExecutionPolicySchema,
  TranslationViewModelSchema,
  canSenderSendMessageType,
  decodePageObservation,
  decodeRuntimeMessage,
  enumValue,
  parseRuntimeMessage,
  parseRuntimeMessageAt,
  parseRuntimeMessageFrom,
  validate,
  validatePageObservation,
} from "../../src/contracts/index.js";
import {
  CACHE_KEY,
  FAKE_TEST_SECRET,
  SOURCE_TEXT_HASH,
  credentialSetMessage,
  fakeContentRef,
  fakeSettings,
  pageObservation,
  settingsCommitMessage,
  translationRequestMessage,
  translationResultMessage,
} from "./fixtures.js";

const cloneRecord = (value: unknown): Record<string, unknown> =>
  structuredClone(value) as Record<string, unknown>;

describe("runtime protocol validation", () => {
  it("accepts valid versioned request and response messages", () => {
    expect(parseRuntimeMessage(settingsCommitMessage()).ok).toBe(true);
    expect(
      parseRuntimeMessageFrom(settingsCommitMessage(), "trusted-extension-page").ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageFrom(translationRequestMessage(), "site-script").ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageFrom(translationResultMessage(), "trusted-background").ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageFrom(
        {
          protocolVersion: 1,
          messageId: "snapshot-message-1",
          requestId: "settings-get-1",
          type: "settings.snapshot",
          issuedAt: 1_100,
          payload: {
            snapshot: {
              revision: 3,
              settings: fakeSettings,
            },
          },
        },
        "trusted-background",
      ).ok,
    ).toBe(true);
  });

  it("rejects missing fields, unknown versions, and unknown fields", () => {
    const missing = cloneRecord(settingsCommitMessage());
    delete missing["payload"];
    const missingResult = parseRuntimeMessage(missing);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.issues.some((issue) => issue.code === "missing_field")).toBe(
        true,
      );
    }

    const unknownVersion = {
      ...settingsCommitMessage(),
      protocolVersion: 2,
    };
    expect(parseRuntimeMessage(unknownVersion).ok).toBe(false);

    const unknownField = {
      ...settingsCommitMessage(),
      pageClaimedRole: "trusted-extension-page",
    };
    const unknownResult = parseRuntimeMessage(unknownField);
    expect(unknownResult.ok).toBe(false);
    if (!unknownResult.ok) {
      expect(unknownResult.issues.some((issue) => issue.code === "unknown_field")).toBe(
        true,
      );
    }
  });

  it("rejects mismatched request correlation and uncorrelated responses", () => {
    const mismatchedRequest = {
      ...settingsCommitMessage(),
      requestId: "another-message",
    };
    expect(parseRuntimeMessage(mismatchedRequest).ok).toBe(false);

    const uncorrelatedResponse = {
      ...translationResultMessage(),
      requestId: null,
    };
    expect(parseRuntimeMessage(uncorrelatedResponse).ok).toBe(false);
  });

  it("enforces sender capabilities using transport-provided roles", () => {
    const forgedCredentialCommand = credentialSetMessage();
    expect(parseRuntimeMessage(forgedCredentialCommand).ok).toBe(true);
    expect(
      parseRuntimeMessageFrom(forgedCredentialCommand, "site-script").ok,
    ).toBe(false);
    expect(
      parseRuntimeMessageFrom(forgedCredentialCommand, "trusted-background").ok,
    ).toBe(false);
    expect(
      parseRuntimeMessageFrom(forgedCredentialCommand, "trusted-extension-page").ok,
    ).toBe(true);
    expect(
      parseRuntimeMessageFrom(translationRequestMessage(), "trusted-background").ok,
    ).toBe(false);
    expect(canSenderSendMessageType("site-script", "credential.set")).toBe(false);
  });

  it("rejects stale, future-dated, duplicate, and oversized messages", () => {
    const valid = parseRuntimeMessageAt(settingsCommitMessage(), {
      senderRole: "trusted-extension-page",
      now: 1_500,
      maxAgeMs: 1_000,
      maxFutureSkewMs: 100,
    });
    expect(valid.ok).toBe(true);

    expect(
      parseRuntimeMessageAt(settingsCommitMessage(), {
        senderRole: "trusted-extension-page",
        now: 5_000,
        maxAgeMs: 1_000,
        maxFutureSkewMs: 100,
      }).ok,
    ).toBe(false);
    expect(
      parseRuntimeMessageAt(settingsCommitMessage(), {
        senderRole: "trusted-extension-page",
        now: 100,
        maxAgeMs: 1_000,
        maxFutureSkewMs: 100,
      }).ok,
    ).toBe(false);
    expect(
      parseRuntimeMessageAt(
        settingsCommitMessage(),
        {
          senderRole: "trusted-extension-page",
          now: 1_500,
          maxAgeMs: 1_000,
          maxFutureSkewMs: 100,
          seenMessageIds: new Set(["message-1"]),
        },
      ).ok,
    ).toBe(false);

    const oversized = structuredClone(translationRequestMessage());
    if (oversized.type === "translation.request") {
      oversized.payload.sourceText = "x".repeat(500);
    }
    expect(
      parseRuntimeMessage(oversized, {
        limits: { maxBytes: 300 },
      }).ok,
    ).toBe(false);
    expect(
      decodeRuntimeMessage(JSON.stringify(oversized), {
        limits: { maxBytes: 300 },
      }).ok,
    ).toBe(false);
  });
});

describe("trusted data boundaries", () => {
  it("rejects credential or HTML fields in public settings and results", () => {
    const settingsWithSecret = cloneRecord(fakeSettings);
    settingsWithSecret["apiKey"] = FAKE_TEST_SECRET;
    const settingsResult = validate(PublicSettingsSchema, settingsWithSecret);
    expect(settingsResult.ok).toBe(false);
    if (!settingsResult.ok) {
      expect(settingsResult.issues.some((issue) => issue.code === "unknown_field")).toBe(
        true,
      );
    }

    const result = structuredClone(translationResultMessage());
    if (result.type === "translation.result") {
      const payload = cloneRecord(result.payload);
      payload["html"] = "<strong>not accepted</strong>";
      const message = { ...result, payload };
      expect(parseRuntimeMessage(message).ok).toBe(false);
    }

    const rawProviderError = validate(SafeTranslationErrorSchema, {
      category: "authentication",
      code: "provider-auth",
      messageKey: "errors.authentication",
      attempt: 1,
      maxAttempts: 1,
      httpStatus: 401,
      retryAfterMs: null,
      providerCode: null,
      rawMessage: `provider echoed ${FAKE_TEST_SECRET}`,
    });
    expect(rawProviderError.ok).toBe(false);

    const credentialResult = parseRuntimeMessageFrom(
      {
        protocolVersion: 1,
        messageId: "credential-result-1",
        requestId: "credential-message-1",
        type: "credential.command.result",
        issuedAt: 1_100,
        payload: {
          credentialId: "fixture-provider",
          configured: true,
        },
      },
      "trusted-background",
    );
    expect(credentialResult.ok).toBe(true);
    expect(
      parseRuntimeMessage({
        protocolVersion: 1,
        messageId: "credential-result-2",
        requestId: "credential-message-1",
        type: "credential.command.result",
        issuedAt: 1_100,
        payload: {
          credentialId: "fixture-provider",
          configured: true,
          secret: FAKE_TEST_SECRET,
        },
      }).ok,
    ).toBe(false);
  });

  it("keeps cache references strict and free of credential fields", () => {
    const reference = {
      key: CACHE_KEY,
      parts: {
        content: fakeContentRef,
        segmentId: "segment-1",
        sourceTextHash: SOURCE_TEXT_HASH,
        targetLanguage: "en",
        providerId: "provider-a",
        modelId: "model-a",
        promptVersion: "prompt-v2",
      },
      entryVersion: 0,
      byteLength: 128,
    };
    expect(validate(CacheReferenceSchema, reference).ok).toBe(true);
    expect(
      validate(CacheReferenceSchema, { ...reference, credentialId: "not-allowed" }).ok,
    ).toBe(false);
  });
});

describe("translation errors and explicit policy", () => {
  it("classifies errors without requiring a default policy", () => {
    const categories = [
      "cancelled",
      "retryable",
      "rate-limited",
      "non-retryable",
      "configuration",
      "authentication",
      "invalid-response",
      "unknown",
    ];
    for (const category of categories) {
      expect(validate(ErrorCategorySchema, category).ok).toBe(true);
    }
  });

  it("accepts explicit policies and rejects internally inconsistent values", () => {
    const policy = {
      policyVersion: "fixture-policy-1",
      attemptTimeoutMs: 2_500,
      requestDeadlineMs: 8_000,
      concurrency: {
        globalJobs: 4,
        perSessionJobs: 2,
      },
      retry: {
        mode: "bounded",
        maxAttempts: 3,
        baseDelayMs: 250,
        maxDelayMs: 2_000,
        respectRetryAfter: true,
      },
      fallback: {
        mode: "disabled",
      },
      recovery: {
        mode: "manual",
      },
    };
    expect(validate(TranslationExecutionPolicySchema, policy).ok).toBe(true);
    expect(
      validate(TranslationExecutionPolicySchema, {
        ...policy,
        retry: {
          mode: "bounded",
          maxAttempts: 3,
          baseDelayMs: 2_001,
          maxDelayMs: 2_000,
          respectRetryAfter: true,
        },
      }).ok,
    ).toBe(false);
    expect(
      validate(RetryPolicySchema, {
        mode: "bounded",
        maxAttempts: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
        respectRetryAfter: true,
      }).ok,
    ).toBe(false);
  });
});

describe("session, page observations, and view models", () => {
  it("validates lease time ordering and cache invalidation filters", () => {
    expect(
      validate(SessionLeaseSchema, {
        leaseId: "lease-1",
        sessionId: "session-1",
        ownerDocumentId: "document-1",
        content: fakeContentRef,
        settingsRevision: 1,
        issuedAt: 1_000,
        expiresAt: 2_000,
      }).ok,
    ).toBe(true);
    expect(
      validate(SessionLeaseSchema, {
        leaseId: "lease-1",
        sessionId: "session-1",
        ownerDocumentId: "document-1",
        content: fakeContentRef,
        settingsRevision: 1,
        issuedAt: 1_000,
        expiresAt: 1_000,
      }).ok,
    ).toBe(false);
    expect(
      validate(CacheInvalidationRequestSchema, {
        scope: "content",
        contentSourceId: null,
        targetLanguage: null,
        providerId: null,
        clearAll: false,
      }).ok,
    ).toBe(false);
  });

  it("treats page observation content as bounded data", () => {
    const limits = {
      maxBytes: 4_096,
      maxCues: 4,
      maxTextCharacters: 256,
    };
    const observation = pageObservation();
    expect(validatePageObservation(observation, limits).ok).toBe(true);

    const firstCue = observation.cues[0]!;
    const overCueCount = {
      ...observation,
      cues: [
        firstCue,
        { ...firstCue, cueId: "cue-2" },
        { ...firstCue, cueId: "cue-3" },
        { ...firstCue, cueId: "cue-4" },
        { ...firstCue, cueId: "cue-5" },
      ],
    };
    expect(
      validatePageObservation(overCueCount, { ...limits, maxCues: 4 }).ok,
    ).toBe(false);

    const overlongText = {
      ...observation,
      cues: [{ ...firstCue, text: "x".repeat(257) }],
    };
    expect(
      validatePageObservation(overlongText, {
        ...limits,
        maxTextCharacters: 256,
      }).ok,
    ).toBe(false);

    expect(
      decodePageObservation(JSON.stringify(observation), {
        ...limits,
        maxBytes: 128,
      }).ok,
    ).toBe(false);
    expect(validate(PageObservationSchema, { ...observation, version: 2 }).ok).toBe(
      false,
    );
  });

  it("renders hostile text as literal strings and rejects status incoherence", () => {
    const hostileText = "<img src=x onerror=alert(1)><style>body{display:none}</style>";
    const view = {
      kind: "subtitle",
      content: fakeContentRef,
      settingsRevision: 2,
      activeSegmentId: "segment-1",
      provider: {
        requestedProviderId: "provider-a",
        effectiveProviderId: "provider-a",
        fellBack: false,
        fallbackReason: null,
      },
      cues: [
        {
          segmentId: "segment-1",
          startMs: 0,
          endMs: 1_000,
          sourceText: hostileText,
          translatedText: hostileText,
          status: "translated",
          error: null,
        },
      ],
    };
    const parsed = validate(TranslationViewModelSchema, view);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.kind === "subtitle") {
      expect(parsed.value.cues[0]?.translatedText).toBe(hostileText);
    }

    expect(
      validate(TranslationViewModelSchema, {
        ...view,
        cues: [{ ...view.cues[0], status: "failed", error: null }],
      }).ok,
    ).toBe(false);
    expect(
      validate(TranslationViewModelSchema, { ...view, html: hostileText }).ok,
    ).toBe(false);
  });

  it("rejects malformed primitive identifiers", () => {
    expect(validate(enumValue(["a", "b"] as const), "c").ok).toBe(false);
    expect(
      validate(
        enumValue(["a", "b"] as const),
        "b",
      ).ok,
    ).toBe(true);
  });
});
