import { describe, expect, it } from "vitest";
import { MAX_TRANSLATION_SEGMENT_CHARS } from "../../../src/contracts/index.js";
import { ManualCancellationSource } from "../../support/manual-cancellation-source.js";
import { ProviderRegistry } from "../../../src/trusted/providers/index.js";
import type { ProviderAdapter } from "../../../src/trusted/providers/index.js";
import { TranslationJobExecutor } from "../../../src/trusted/translation/index.js";
import {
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

const createExecutor = (adapters: readonly ProviderAdapter[]) => {
  const clock = new ManualClock(10_000);
  const timer = new ManualTimer(clock);
  const transport = new FakeRequestTransport();
  const registration = new ProviderRegistry(adapters);
  const credentials = new FakeCredentials(
    Object.fromEntries(adapters.map((adapter) => [adapter.id, "fixture-fake-key"])),
  );
  const executor = new TranslationJobExecutor({
    clock,
    timer,
    transport,
    registry: registration,
    credentials,
  });
  return { clock, timer, transport, registration, credentials, executor };
};

describe("translation lifecycle regressions", () => {
  it("issues fresh work when the same job is requested immediately after cancellation", async () => {
    const { executor, transport, timer } = createExecutor([createFakeProvider()]);
    const policy = makePolicy({
      requestDeadlineMs: 30_000,
      retry: { mode: "never" },
    });
    const cancellation = new ManualCancellationSource();
    transport.enqueueDeferred();

    const cancelledPromise = executor.execute(
      makeJob({ jobId: "job-a", signal: cancellation.signal }),
      policy,
    );
    await flush();
    expect(transport.requests).toHaveLength(1);

    cancellation.cancel("paused");
    transport.enqueueResponse(response("fresh translation"));
    const freshPromise = executor.execute(
      makeJob({ jobId: "job-b" }),
      policy,
    );

    const [cancelled, fresh] = await Promise.all([
      cancelledPromise,
      freshPromise,
    ]);
    expect(cancelled.status).toBe("failed");
    if (cancelled.status === "failed") {
      expect(cancelled.error.category).toBe("cancelled");
    }
    expect(fresh.status).toBe("translated");
    if (fresh.status === "translated") {
      expect(fresh.translatedText).toBe("fresh translation");
    }
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0]?.signal.isCancelled).toBe(true);
    expect(timer.pendingCount).toBe(0);
  });

  it("rejects a provider response longer than the translation result contract allows", async () => {
    const { executor, transport, timer } = createExecutor([createFakeProvider()]);
    const oversized = "x".repeat(MAX_TRANSLATION_SEGMENT_CHARS + 1);
    transport.enqueueResponse(response(oversized));

    const result = await executor.execute(
      makeJob(),
      makePolicy({ retry: { mode: "never" } }),
    );

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error.category).toBe("invalid-response");
    }
    expect(transport.requests).toHaveLength(1);
    expect(timer.pendingCount).toBe(0);
  });

  it("keeps source-language variants on separate in-flight requests", async () => {
    const languageEcho: ProviderAdapter = {
      id: "language-echo",
      displayNameKey: "provider.languageEcho",
      hosts: [{ protocol: "https:", host: "api.example.test" }],
      auth: { kind: "none" },
      capabilities: {
        supportedTargetLanguages: "any",
        maxSegmentCharacters: 1_000,
        promptVersion: "prompt-v1",
      },
      buildRequest(input) {
        const sourceLanguage = input.sourceLanguage ?? "auto";
        return {
          url: `https://api.example.test/translate?sl=${encodeURIComponent(sourceLanguage)}`,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceLanguage,
            sourceText: input.sourceText,
            targetLanguage: input.targetLanguage,
          }),
        };
      },
      parseResponse(envelope) {
        return { ok: true, translatedText: envelope.bodyText };
      },
    };
    const { executor, transport } = createExecutor([languageEcho]);
    const policy = makePolicy({
      globalJobs: 2,
      perSessionJobs: 2,
      requestDeadlineMs: 30_000,
      retry: { mode: "never" },
    });
    const primary = makeTarget({ providerId: "language-echo" });
    const firstResponse = transport.enqueueDeferred();
    const secondResponse = transport.enqueueDeferred();

    const englishPromise = executor.execute(
      makeJob({
        jobId: "job-en",
        sourceText: "Hello",
        sourceLanguage: "en",
        primary,
      }),
      policy,
    );
    const autoPromise = executor.execute(
      makeJob({
        jobId: "job-auto",
        sourceText: "Hello",
        sourceLanguage: null,
        primary,
      }),
      policy,
    );
    await flush();

    expect(transport.requests).toHaveLength(2);
    expect(
      transport.requests
        .map((request) => new URL(request.url).searchParams.get("sl"))
        .sort(),
    ).toEqual(["auto", "en"]);

    firstResponse.resolve(response("translated-en"));
    secondResponse.resolve(response("translated-auto"));
    const [english, auto] = await Promise.all([
      englishPromise,
      autoPromise,
    ]);
    expect(english.status === "translated" ? english.translatedText : null).toBe(
      "translated-en",
    );
    expect(auto.status === "translated" ? auto.translatedText : null).toBe(
      "translated-auto",
    );
  });

  it("enforces the stricter active global and per-session bounds across mixed policies", async () => {
    const { executor, transport } = createExecutor([createFakeProvider()]);
    const strict = makePolicy({
      globalJobs: 1,
      perSessionJobs: 1,
      requestDeadlineMs: 30_000,
      retry: { mode: "never" },
    });
    const relaxed = makePolicy({
      globalJobs: 2,
      perSessionJobs: 2,
      requestDeadlineMs: 30_000,
      retry: { mode: "never" },
    });
    const firstResponse = transport.enqueueDeferred();
    const secondResponse = transport.enqueueDeferred();

    const first = executor.execute(
      makeJob({
        jobId: "job-strict",
        sessionId: "session-a",
        segmentId: "seg-1",
        sourceText: "First",
      }),
      strict,
    );
    const second = executor.execute(
      makeJob({
        jobId: "job-relaxed",
        sessionId: "session-b",
        segmentId: "seg-2",
        sourceText: "Second",
      }),
      relaxed,
    );
    await flush();

    expect(transport.requests).toHaveLength(1);
    expect(executor.concurrencyStats.runningGlobal).toBe(1);
    expect(executor.concurrencyStats.queued).toBe(1);

    firstResponse.resolve(response("first-done"));
    await flush();
    expect(transport.requests).toHaveLength(2);

    secondResponse.resolve(response("second-done"));
    const results = await Promise.all([first, second]);
    expect(results.every((result) => result.status === "translated")).toBe(true);
    expect(executor.concurrencyStats.runningGlobal).toBe(0);
    expect(executor.concurrencyStats.queued).toBe(0);
  });
});
