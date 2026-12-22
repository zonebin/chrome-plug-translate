import { describe, expect, it } from "vitest";
import { ManualCancellationSource } from "../../support/manual-cancellation-source.js";
import { ProviderRegistry } from "../../../src/trusted/providers/index.js";
import { TranslationJobExecutor } from "../../../src/trusted/translation/index.js";
import type {
  TranslationExecutionPolicy,
  TranslationTarget,
} from "../../../src/trusted/translation/index.js";
import {
  FAKE_KEY,
  FakeCredentials,
  FakeRequestTransport,
  ManualClock,
  ManualTimer,
  createFakeProvider,
  flush,
  makeJob,
  makePolicy,
  makeTarget,
  response,
} from "./helpers.js";

const backupTarget: TranslationTarget = makeTarget({
  providerId: "backup",
  modelId: "backup-model",
  baseUrl: "https://backup.example.test",
  promptVersion: "backup-prompt-v1",
});

const setup = () => {
  const clock = new ManualClock(10_000);
  const timer = new ManualTimer(clock);
  const transport = new FakeRequestTransport();
  const registry = new ProviderRegistry([
    createFakeProvider({
      id: "echo",
      host: "api.example.test",
      promptVersion: "prompt-v1",
      parseResponseBody: (bodyText) =>
        bodyText === "BAD_RESPONSE" ? null : bodyText,
    }),
    createFakeProvider({
      id: "backup",
      host: "backup.example.test",
      promptVersion: "backup-prompt-v1",
    }),
    createFakeProvider({
      id: "limited",
      host: "limited.example.test",
      promptVersion: "prompt-v1",
      supportedTargetLanguages: ["en"],
    }),
    createFakeProvider({
      id: "tiny",
      host: "tiny.example.test",
      promptVersion: "prompt-v1",
      maxSegmentCharacters: 5,
    }),
  ]);
  const credentials = new FakeCredentials({
    echo: FAKE_KEY,
    backup: FAKE_KEY,
    limited: FAKE_KEY,
    tiny: FAKE_KEY,
  });
  const executor = new TranslationJobExecutor({
    clock,
    timer,
    transport,
    registry,
    credentials,
  });
  return { clock, timer, transport, registry, credentials, executor };
};

const neverRetry = (
  overrides: Parameters<typeof makePolicy>[0] = {},
): TranslationExecutionPolicy =>
  makePolicy({ ...overrides, retry: { mode: "never" } });

describe("translation executor success path", () => {
  it("translates and returns a matching provider disclosure without exposing keys", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueResponse(response("你好"));

    const job = makeJob();
    const result = await executor.execute(job, makePolicy());

    expect(result).toEqual({
      status: "translated",
      translatedText: "你好",
      provider: {
        requestedProviderId: "echo",
        effectiveProviderId: "echo",
        fellBack: false,
        fallbackReason: null,
      },
    });
    expect(transport.requests).toHaveLength(1);
    const request = transport.requests[0];
    expect(request?.url).toBe("https://api.example.test/translate");
    expect(request?.headers["Authorization"]).toBe(`Bearer ${FAKE_KEY}`);
    expect(request?.url).not.toContain(FAKE_KEY);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    expect(timer.pendingCount).toBe(0);
    expect(Object.isFrozen(job)).toBe(true);
  });

  it("validates policy and target constraints before touching the network", async () => {
    const { executor, transport, timer } = setup();

    const invalidPolicy = {
      ...makePolicy(),
      attemptTimeoutMs: 0,
    } as unknown as TranslationExecutionPolicy;
    const policyResult = await executor.execute(makeJob(), invalidPolicy);
    expect(policyResult.status).toBe("failed");
    if (policyResult.status === "failed") {
      expect(policyResult.error.category).toBe("configuration");
      expect(policyResult.error.code).toBe("POLICY_INVALID");
    }

    const unknownProvider = await executor.execute(
      makeJob({
        primary: makeTarget({ providerId: "missing" }),
      }),
      makePolicy(),
    );
    expect(unknownProvider.status).toBe("failed");
    if (unknownProvider.status === "failed") {
      expect(unknownProvider.error.category).toBe("configuration");
      expect(unknownProvider.error.code).toBe("UNKNOWN_PROVIDER");
    }

    const promptMismatch = await executor.execute(
      makeJob({
        primary: makeTarget({ promptVersion: "other-prompt" }),
      }),
      makePolicy(),
    );
    expect(promptMismatch.status).toBe("failed");
    if (promptMismatch.status === "failed") {
      expect(promptMismatch.error.code).toBe("PROMPT_VERSION_MISMATCH");
    }

    const missingModel = await executor.execute(
      makeJob({ primary: makeTarget({ modelId: " " }) }),
      makePolicy(),
    );
    expect(missingModel.status).toBe("failed");
    if (missingModel.status === "failed") {
      expect(missingModel.error.code).toBe("MODEL_REQUIRED");
    }

    const unsupportedLanguage = await executor.execute(
      makeJob({
        primary: makeTarget({
          providerId: "limited",
          baseUrl: "https://limited.example.test",
        }),
      }),
      makePolicy(),
    );
    expect(unsupportedLanguage.status).toBe("failed");
    if (unsupportedLanguage.status === "failed") {
      expect(unsupportedLanguage.error.category).toBe("non-retryable");
      expect(unsupportedLanguage.error.code).toBe("UNSUPPORTED_TARGET_LANGUAGE");
    }

    const tooLong = await executor.execute(
      makeJob({
        sourceText: "123456",
        primary: makeTarget({
          providerId: "tiny",
          baseUrl: "https://tiny.example.test",
        }),
      }),
      makePolicy(),
    );
    expect(tooLong.status).toBe("failed");
    if (tooLong.status === "failed") {
      expect(tooLong.error.code).toBe("SEGMENT_TOO_LONG");
    }

    const emptyText = await executor.execute(
      makeJob({ sourceText: "   " }),
      makePolicy(),
    );
    expect(emptyText.status).toBe("failed");
    if (emptyText.status === "failed") {
      expect(emptyText.error.code).toBe("EMPTY_SOURCE_TEXT");
    }

    expect(transport.requests).toHaveLength(0);
    expect(timer.pendingCount).toBe(0);
  });

  it("fails with configuration when the credential is missing", async () => {
    const clock = new ManualClock(0);
    const timer = new ManualTimer(clock);
    const transport = new FakeRequestTransport();
    const registry = new ProviderRegistry([createFakeProvider()]);
    const executor = new TranslationJobExecutor({
      clock,
      timer,
      transport,
      registry,
      credentials: new FakeCredentials({}),
    });

    const result = await executor.execute(makeJob(), makePolicy());
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("configuration");
      expect(result.error.code).toBe("MISSING_CREDENTIAL");
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    }
    expect(transport.requests).toHaveLength(0);
  });
});

describe("retry policy and error handling", () => {
  it("retries 503 with bounded backoff and exhausts at maxAttempts", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueResponse(response("unavailable", 503));
    transport.enqueueResponse(response("still unavailable", 503));
    transport.enqueueResponse(response("recovered"));

    const promise = executor.execute(makeJob(), makePolicy());
    await flush();
    expect(transport.requests).toHaveLength(1);

    timer.advance(100);
    await flush();
    expect(transport.requests).toHaveLength(2);

    timer.advance(200);
    await flush();
    const result = await promise;
    expect(result).toEqual({
      status: "translated",
      translatedText: "recovered",
      provider: {
        requestedProviderId: "echo",
        effectiveProviderId: "echo",
        fellBack: false,
        fallbackReason: null,
      },
    });
    expect(transport.requests).toHaveLength(3);

    const failing = setup();
    failing.transport.enqueueResponse(response("unavailable", 503));
    failing.transport.enqueueResponse(response("unavailable", 503));
    failing.transport.enqueueResponse(response("unavailable", 503));
    const failPromise = failing.executor.execute(makeJob(), makePolicy());
    await flush();
    failing.timer.advance(100);
    await flush();
    failing.timer.advance(200);
    await flush();
    const failed = await failPromise;
    expect(failed.status).toBe("failed");
    if (failed.status === "failed") {
      expect(failed.error.category).toBe("retryable");
      expect(failed.error.httpStatus).toBe(503);
      expect(failed.error.attempt).toBe(3);
      expect(failed.error.maxAttempts).toBe(3);
    }
    expect(failing.transport.requests).toHaveLength(3);
    expect(failing.timer.pendingCount).toBe(0);
  });

  it("never retries when retry mode is never", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueResponse(response("unavailable", 503));

    const result = await executor.execute(makeJob(), neverRetry());
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.attempt).toBe(1);
      expect(result.error.maxAttempts).toBe(1);
      expect(result.error.httpStatus).toBe(503);
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });

  it("does not retry deterministic auth, input, format, or unknown failures", async () => {
    const cases = [
      { name: "401", response: response("nope", 401), category: "authentication" },
      { name: "400", response: response("bad input", 400), category: "non-retryable" },
      {
        name: "invalid format",
        response: response("BAD_RESPONSE"),
        category: "invalid-response",
      },
    ] as const;

    for (const testCase of cases) {
      const { executor, transport, timer } = setup();
      transport.enqueueResponse(testCase.response);
      const result = await executor.execute(makeJob(), makePolicy());
      expect(result.status, testCase.name).toBe("failed");
      if (result.status === "failed") {
        expect(result.error.category, testCase.name).toBe(testCase.category);
        expect(result.error.attempt, testCase.name).toBe(1);
        expect(result.error.maxAttempts, testCase.name).toBe(3);
      }
      expect(transport.requests, testCase.name).toHaveLength(1);
      expect(timer.pendingCount, testCase.name).toBe(0);
    }

    const { executor, transport, timer } = setup();
    transport.enqueueError(
      Object.assign(new Error("offline"), { code: "ENOTFOUND" }),
    );
    const offline = await executor.execute(makeJob(), makePolicy());
    expect(offline.status).toBe("failed");
    if (offline.status === "failed") {
      expect(offline.error.category).toBe("unknown");
      expect(offline.error.code).toBe("NETWORK_UNAVAILABLE");
      expect(JSON.stringify(offline)).not.toContain("offline");
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });

  it("waits at least the server Retry-After interval before retrying 429", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueResponse(response("slow down", 429, { "Retry-After": "2" }));
    transport.enqueueResponse(response("after wait"));

    const promise = executor.execute(makeJob(), makePolicy());
    await flush();
    expect(transport.requests).toHaveLength(1);

    timer.advance(1_999);
    await flush();
    expect(transport.requests).toHaveLength(1);

    timer.advance(1);
    await flush();
    const result = await promise;
    expect(result.status).toBe("translated");
    expect(transport.requests).toHaveLength(2);
  });

  it("does not schedule a retry when the server interval exceeds the deadline", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueResponse(response("slow down", 429, { "Retry-After": "10" }));

    const result = await executor.execute(
      makeJob(),
      makePolicy({ requestDeadlineMs: 1_000 }),
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("rate-limited");
      expect(result.error.retryAfterMs).toBe(10_000);
      expect(result.error.attempt).toBe(1);
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });

  it("times out an attempt, aborts the request, and retries within the job", async () => {
    const { executor, transport, timer } = setup();
    const first = transport.enqueueDeferred();
    transport.enqueueResponse(response("recovered after timeout"));

    const promise = executor.execute(
      makeJob(),
      makePolicy({ attemptTimeoutMs: 500, requestDeadlineMs: 5_000 }),
    );
    await flush();
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.signal.isCancelled).toBe(false);

    timer.advance(500);
    await flush();
    expect(transport.requests[0]?.signal.isCancelled).toBe(true);
    expect(transport.requests).toHaveLength(1);

    timer.advance(100);
    await flush();
    const result = await promise;
    expect(result.status).toBe("translated");
    if (result.status === "translated") {
      expect(result.translatedText).toBe("recovered after timeout");
    }
    expect(transport.requests).toHaveLength(2);

    first.resolve(response("late response"));
    await flush();
    expect(transport.requests).toHaveLength(2);
  });

  it("stops at the total request deadline without starting another attempt", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueDeferred();

    const promise = executor.execute(
      makeJob(),
      makePolicy({
        attemptTimeoutMs: 5_000,
        requestDeadlineMs: 300,
      }),
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    timer.advance(300);
    await flush();
    const result = await promise;
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("retryable");
      expect(result.error.code).toBe("REQUEST_DEADLINE");
      expect(result.error.messageKey).toBe("translation.error.timeout");
      expect(result.error.attempt).toBe(1);
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });
});

describe("cancellation semantics", () => {
  it("cancels an in-flight request and ignores a late response", async () => {
    const { executor, transport, timer } = setup();
    const cancellation = new ManualCancellationSource();
    const deferred = transport.enqueueDeferred();
    const job = makeJob({ signal: cancellation.signal });

    const promise = executor.execute(job, makePolicy());
    await flush();
    expect(transport.requests).toHaveLength(1);

    cancellation.cancel("hidden");
    await flush();
    const result = await promise;
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("cancelled");
      expect(result.error.code).toBe("CANCELLED");
    }
    expect(transport.requests[0]?.signal.isCancelled).toBe(true);
    expect(transport.requests[0]?.signal.reason).toBe("hidden");

    deferred.resolve(response("late"));
    await flush();
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });

  it("does not send a request for an already-cancelled job", async () => {
    const { executor, transport, timer } = setup();
    const cancellation = new ManualCancellationSource();
    cancellation.cancel("disabled");

    const result = await executor.execute(
      makeJob({ signal: cancellation.signal }),
      makePolicy(),
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("cancelled");
    }
    expect(transport.requests).toHaveLength(0);
    expect(timer.pendingCount).toBe(0);
  });

  it("cancels during retry backoff without issuing another request", async () => {
    const { executor, transport, timer } = setup();
    const cancellation = new ManualCancellationSource();
    transport.enqueueResponse(response("unavailable", 503));

    const promise = executor.execute(
      makeJob({ signal: cancellation.signal }),
      makePolicy(),
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    cancellation.cancel("settings-changed");
    await flush();
    const result = await promise;
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("cancelled");
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });
});

describe("explicit fallback planning", () => {
  const explicitFallbackPolicy = (
    triggerCategories: readonly (
      | "rate-limited"
      | "authentication"
      | "retryable"
      | "unknown"
    )[],
  ): TranslationExecutionPolicy =>
    neverRetry({
      fallback: {
        mode: "explicit",
        fallbackProviderId: "backup",
        triggerCategories: [...triggerCategories],
      },
    });

  it("never calls the backup provider when fallback policy is disabled", async () => {
    const { executor, transport, credentials } = setup();
    transport.enqueueResponse(response("slow down", 429));

    const result = await executor.execute(
      makeJob(),
      neverRetry({ fallback: { mode: "disabled" } }),
      { resolveFallback: () => backupTarget },
    );
    expect(result.status).toBe("failed");
    expect(transport.requests).toHaveLength(1);
    expect(credentials.requestedProviders).toEqual(["echo"]);
  });

  it("falls back only for listed categories and reports the requested and effective providers", async () => {
    const { executor, transport, credentials } = setup();
    transport.enqueueResponse(response("slow down", 429));
    transport.enqueueResponse(response("from backup"));

    const result = await executor.execute(
      makeJob(),
      explicitFallbackPolicy(["rate-limited"]),
      { resolveFallback: (providerId) => (providerId === "backup" ? backupTarget : null) },
    );

    expect(result).toEqual({
      status: "translated",
      translatedText: "from backup",
      provider: {
        requestedProviderId: "echo",
        effectiveProviderId: "backup",
        fellBack: true,
        fallbackReason: "rate-limited",
      },
    });
    expect(transport.requests.map((request) => request.url)).toEqual([
      "https://api.example.test/translate",
      "https://backup.example.test/translate",
    ]);
    expect(transport.requests[1]?.headers["Authorization"]).toBe(
      `Bearer ${FAKE_KEY}`,
    );
    expect(credentials.requestedProviders).toEqual(["echo", "backup"]);
  });

  it("does not fall back for a category absent from the explicit allow-list", async () => {
    const { executor, transport } = setup();
    transport.enqueueResponse(response("invalid key", 401));

    const result = await executor.execute(
      makeJob(),
      explicitFallbackPolicy(["rate-limited"]),
      { resolveFallback: () => backupTarget },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.providerId).toBe("echo");
      expect(result.error.category).toBe("authentication");
    }
    expect(transport.requests).toHaveLength(1);
  });

  it("surfaces a fallback failure under the effective provider", async () => {
    const { executor, transport } = setup();
    transport.enqueueResponse(response("slow down", 429));
    transport.enqueueResponse(response("backup unavailable", 503));

    const result = await executor.execute(
      makeJob(),
      explicitFallbackPolicy(["rate-limited"]),
      { resolveFallback: () => backupTarget },
    );
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.providerId).toBe("backup");
      expect(result.error.httpStatus).toBe(503);
      expect(result.error.category).toBe("retryable");
    }
    expect(transport.requests).toHaveLength(2);
  });

  it("returns the primary failure when no fallback target or different target is available", async () => {
    const first = setup();
    first.transport.enqueueResponse(response("slow down", 429));
    const missing = await first.executor.execute(
      makeJob(),
      explicitFallbackPolicy(["rate-limited"]),
      { resolveFallback: () => null },
    );
    expect(missing.status).toBe("failed");
    if (missing.status === "failed") {
      expect(missing.providerId).toBe("echo");
    }
    expect(first.transport.requests).toHaveLength(1);

    const second = setup();
    second.transport.enqueueResponse(response("slow down", 429));
    const sameProvider = await second.executor.execute(
      makeJob(),
      explicitFallbackPolicy(["rate-limited"]),
      { resolveFallback: () => makeTarget() },
    );
    expect(sameProvider.status).toBe("failed");
    expect(second.transport.requests).toHaveLength(1);
  });
});

describe("concurrency limits and deduplication", () => {
  it("enforces the global concurrency limit across sessions", async () => {
    const { executor, transport, timer } = setup();
    const first = transport.enqueueDeferred();
    const second = transport.enqueueDeferred();
    const third = transport.enqueueDeferred();
    const policy = makePolicy({
      globalJobs: 2,
      perSessionJobs: 2,
      requestDeadlineMs: 30_000,
    });

    const jobA = executor.execute(
      makeJob({
        jobId: "job-a",
        sessionId: "session-a",
        content: { ...makeJob().content, sourceId: "a" },
      }),
      policy,
    );
    const jobB = executor.execute(
      makeJob({
        jobId: "job-b",
        sessionId: "session-b",
        content: { ...makeJob().content, sourceId: "b" },
      }),
      policy,
    );
    const jobC = executor.execute(
      makeJob({
        jobId: "job-c",
        sessionId: "session-c",
        content: { ...makeJob().content, sourceId: "c" },
      }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(2);
    expect(executor.concurrencyStats.runningGlobal).toBe(2);
    expect(executor.concurrencyStats.queued).toBe(1);

    first.resolve(response("a"));
    await flush();
    expect(transport.requests).toHaveLength(3);

    second.resolve(response("b"));
    third.resolve(response("c"));
    const results = await Promise.all([jobA, jobB, jobC]);
    expect(results.every((result) => result.status === "translated")).toBe(true);
    expect(executor.concurrencyStats.runningGlobal).toBe(0);
    expect(executor.concurrencyStats.queued).toBe(0);
    expect(timer.pendingCount).toBe(0);
  });

  it("enforces the per-session concurrency limit and allows cancelling a queued job", async () => {
    const { executor, transport, timer } = setup();
    const first = transport.enqueueDeferred();
    transport.enqueueResponse(response("second"));
    const policy = makePolicy({
      globalJobs: 2,
      perSessionJobs: 1,
      requestDeadlineMs: 30_000,
    });
    const cancellation = new ManualCancellationSource();

    const running = executor.execute(
      makeJob({ jobId: "job-1", sessionId: "same" }),
      policy,
    );
    const queued = executor.execute(
      makeJob({
        jobId: "job-2",
        sessionId: "same",
        segmentId: "segment-2",
        sourceText: "Second text",
        signal: cancellation.signal,
      }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(1);
    expect(executor.concurrencyStats.queued).toBe(1);

    cancellation.cancel("content-changed");
    await flush();
    const queuedResult = await queued;
    expect(queuedResult.status).toBe("failed");
    if (queuedResult.status === "failed") {
      expect(queuedResult.error.category).toBe("cancelled");
    }
    expect(transport.requests).toHaveLength(1);
    expect(executor.concurrencyStats.queued).toBe(0);

    first.resolve(response("first"));
    await flush();
    expect(transport.requests).toHaveLength(1);
    const runningResult = await running;
    expect(runningResult.status).toBe("translated");
    expect(timer.pendingCount).toBe(0);
  });

  it("runs the next queued job when the session becomes free", async () => {
    const { executor, transport } = setup();
    const first = transport.enqueueDeferred();
    const second = transport.enqueueDeferred();
    const policy = makePolicy({
      globalJobs: 2,
      perSessionJobs: 1,
      requestDeadlineMs: 30_000,
    });

    const jobA = executor.execute(
      makeJob({ jobId: "job-a", sessionId: "same" }),
      policy,
    );
    const jobB = executor.execute(
      makeJob({
        jobId: "job-b",
        sessionId: "same",
        segmentId: "segment-2",
        sourceText: "Second",
      }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    first.resolve(response("first"));
    await flush();
    expect(transport.requests).toHaveLength(2);

    second.resolve(response("second"));
    const results = await Promise.all([jobA, jobB]);
    expect(results[0]?.status).toBe("translated");
    expect(results[1]?.status).toBe("translated");
  });

  it("deduplicates identical in-flight work into one network request", async () => {
    const { executor, transport } = setup();
    const deferred = transport.enqueueDeferred();
    const policy = makePolicy({ requestDeadlineMs: 30_000 });

    const first = executor.execute(
      makeJob({ jobId: "job-a", sessionId: "session-a" }),
      policy,
    );
    const second = executor.execute(
      makeJob({ jobId: "job-b", sessionId: "session-b" }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    deferred.resolve(response("shared translation"));
    const results = await Promise.all([first, second]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.status).toBe("translated");
    expect(transport.requests).toHaveLength(1);
  });

  it("keeps different source text and segments on separate requests", async () => {
    const { executor, transport } = setup();
    transport.enqueueResponse(response("first translation"));
    transport.enqueueResponse(response("second translation"));
    const policy = makePolicy({
      requestDeadlineMs: 30_000,
      globalJobs: 2,
      perSessionJobs: 2,
    });

    const results = await Promise.all([
      executor.execute(makeJob({ jobId: "job-a" }), policy),
      executor.execute(
        makeJob({
          jobId: "job-b",
          segmentId: "segment-2",
          sourceText: "Another sentence",
        }),
        policy,
      ),
    ]);
    expect(transport.requests).toHaveLength(2);
    expect(results.map((result) => result.status)).toEqual([
      "translated",
      "translated",
    ]);
  });

  it("keeps results associated with their job when responses arrive out of order", async () => {
    const { executor, transport } = setup();
    const first = transport.enqueueDeferred();
    const second = transport.enqueueDeferred();
    const policy = makePolicy({
      requestDeadlineMs: 30_000,
      globalJobs: 2,
      perSessionJobs: 2,
    });

    const jobA = executor.execute(
      makeJob({
        jobId: "job-a",
        sessionId: "session-a",
        segmentId: "segment-a",
        sourceText: "Alpha sentence",
      }),
      policy,
    );
    const jobB = executor.execute(
      makeJob({
        jobId: "job-b",
        sessionId: "session-b",
        segmentId: "segment-b",
        sourceText: "Beta sentence",
      }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(2);

    second.resolve(response("Beta translation"));
    await flush();
    const beta = await jobB;
    expect(beta.status).toBe("translated");
    if (beta.status === "translated") {
      expect(beta.translatedText).toBe("Beta translation");
    }

    first.resolve(response("Alpha translation"));
    const alpha = await jobA;
    expect(alpha.status).toBe("translated");
    if (alpha.status === "translated") {
      expect(alpha.translatedText).toBe("Alpha translation");
    }
  });

  it("keeps shared work alive while another waiter still needs it", async () => {
    const { executor, transport } = setup();
    const deferred = transport.enqueueDeferred();
    const cancellation = new ManualCancellationSource();
    const policy = makePolicy({ requestDeadlineMs: 30_000 });

    const cancelling = executor.execute(
      makeJob({ jobId: "job-a", signal: cancellation.signal }),
      policy,
    );
    const waiting = executor.execute(makeJob({ jobId: "job-b" }), policy);
    await flush();
    expect(transport.requests).toHaveLength(1);

    cancellation.cancel("navigated");
    await flush();
    const cancelled = await cancelling;
    expect(cancelled.status).toBe("failed");
    if (cancelled.status === "failed") {
      expect(cancelled.error.category).toBe("cancelled");
    }
    expect(transport.requests[0]?.signal.isCancelled).toBe(false);

    deferred.resolve(response("still shared"));
    const shared = await waiting;
    expect(shared.status).toBe("translated");
    expect(transport.requests).toHaveLength(1);
  });

  it("aborts shared work once every waiter cancels", async () => {
    const { executor, transport, timer } = setup();
    transport.enqueueDeferred();
    const first = new ManualCancellationSource();
    const second = new ManualCancellationSource();
    const policy = makePolicy({ requestDeadlineMs: 30_000 });

    const firstPromise = executor.execute(
      makeJob({ jobId: "job-a", signal: first.signal }),
      policy,
    );
    const secondPromise = executor.execute(
      makeJob({ jobId: "job-b", signal: second.signal }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    first.cancel("hidden");
    await flush();
    expect(transport.requests[0]?.signal.isCancelled).toBe(false);
    second.cancel("disabled");
    await flush();

    const results = await Promise.all([firstPromise, secondPromise]);
    expect(
      results.every(
        (result) =>
          result.status === "failed" && result.error.category === "cancelled",
      ),
    ).toBe(true);
    expect(transport.requests[0]?.signal.isCancelled).toBe(true);
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });
});
