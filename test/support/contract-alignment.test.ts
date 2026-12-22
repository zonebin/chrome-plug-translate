import { describe, expect, it } from "vitest";
import {
  CacheKeyPartsSchema,
  ProviderDisclosureSchema,
  TranslationAttemptResultSchema,
  TranslationFailurePayloadSchema,
  validate,
} from "../../src/contracts/index.js";
import { computeCacheKey } from "../../src/trusted/cache/key.js";
import { SOURCE_TEXT_HASH, fakeContentRef } from "./fixtures.js";

const rateLimitedError = {
  category: "rate-limited" as const,
  code: "RATE_LIMITED",
  messageKey: "errors.rate_limited",
  attempt: 1,
  maxAttempts: 2,
  httpStatus: 429,
  retryAfterMs: 1_000,
  providerCode: null,
};

describe("integrated contract alignment", () => {
  it("rejects cancelled as a fallbackReason in ProviderDisclosureSchema", () => {
    const result = validate(ProviderDisclosureSchema, {
      requestedProviderId: "openai",
      effectiveProviderId: "google-free",
      fellBack: true,
      fallbackReason: "cancelled",
    });
    expect(result.ok).toBe(false);
  });

  it("allows optional provider disclosure on failed translation attempts and payloads", () => {
    const disclosure = {
      requestedProviderId: "openai",
      effectiveProviderId: "google-free",
      fellBack: true,
      fallbackReason: "rate-limited" as const,
    };

    const attempt = validate(TranslationAttemptResultSchema, {
      status: "failed",
      providerId: "google-free",
      error: rateLimitedError,
      provider: disclosure,
    });
    expect(attempt.ok).toBe(true);

    const payload = validate(TranslationFailurePayloadSchema, {
      leaseId: "lease-1",
      jobId: "job-1",
      content: fakeContentRef,
      segmentId: "seg-1",
      targetLanguage: "zh-CN",
      settingsRevision: 1,
      providerId: "google-free",
      error: rateLimitedError,
      provider: disclosure,
    });
    expect(payload.ok).toBe(true);
  });

  it("isolates cache keys by optional sourceLanguage and endpointOrigin", async () => {
    const base = {
      content: fakeContentRef,
      segmentId: "seg-1",
      sourceTextHash: SOURCE_TEXT_HASH,
      targetLanguage: "zh-CN",
      providerId: "custom",
      modelId: "model-a",
      promptVersion: "v1",
    };
    expect(validate(CacheKeyPartsSchema, base).ok).toBe(true);

    const keyAuto = await computeCacheKey({ ...base, sourceLanguage: null, endpointOrigin: "https://a.example" });
    const keyEn = await computeCacheKey({ ...base, sourceLanguage: "en", endpointOrigin: "https://a.example" });
    const keyOtherOrigin = await computeCacheKey({ ...base, sourceLanguage: "en", endpointOrigin: "https://b.example" });

    expect(keyAuto).not.toBe(keyEn);
    expect(keyEn).not.toBe(keyOtherOrigin);
  });
});
