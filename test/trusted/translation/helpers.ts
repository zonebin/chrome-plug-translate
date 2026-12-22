import { ManualClock } from "../../support/manual-clock.js";
import { FakeRequestTransport } from "../../support/fake-request-transport.js";
import type { ProviderAdapter } from "../../../src/trusted/providers/index.js";
import type {
  CredentialAccessor,
  Timer,
  TranslationExecutionPolicy,
  TranslationJob,
  TranslationTarget,
} from "../../../src/trusted/translation/index.js";
import type { ResponseEnvelope } from "../../../src/contracts/index.js";

export { FakeRequestTransport, ManualClock };

export const FAKE_KEY = "fake-test-key-not-a-real-secret";

interface ScheduledTimer {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

export class ManualTimer implements Timer {
  readonly #clock: ManualClock;
  #tasks: ScheduledTimer[] = [];
  #nextId = 1;

  constructor(clock: ManualClock) {
    this.#clock = clock;
  }

  schedule(delayMs: number, callback: () => void): () => void {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
      throw new RangeError("Timer delay must be a non-negative safe integer.");
    }
    const task: ScheduledTimer = {
      id: this.#nextId,
      at: this.#clock.now() + delayMs,
      callback,
    };
    this.#nextId += 1;
    this.#tasks.push(task);
    return () => {
      this.#tasks = this.#tasks.filter((candidate) => candidate.id !== task.id);
    };
  }

  advance(deltaMs: number): void {
    const target = this.#clock.now() + deltaMs;
    for (;;) {
      const due = [...this.#tasks]
        .filter((task) => task.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!due) {
        break;
      }
      this.#tasks = this.#tasks.filter((task) => task.id !== due.id);
      this.#clock.advance(due.at - this.#clock.now());
      due.callback();
    }
    this.#clock.advance(target - this.#clock.now());
  }

  get pendingCount(): number {
    return this.#tasks.length;
  }
}

export const flush = async (): Promise<void> => {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

export class FakeCredentials implements CredentialAccessor {
  readonly #values = new Map<string, string>();
  readonly requestedProviders: string[] = [];

  constructor(entries: Readonly<Record<string, string>> = {}) {
    for (const [providerId, secret] of Object.entries(entries)) {
      this.#values.set(providerId, secret);
    }
  }

  getCredential(providerId: string): string | null {
    this.requestedProviders.push(providerId);
    return this.#values.get(providerId) ?? null;
  }
}

export const response = (
  bodyText: string,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): ResponseEnvelope => ({ status, headers, bodyText });

export interface FakeProviderOptions {
  readonly id?: string;
  readonly host?: string;
  readonly path?: string;
  readonly promptVersion?: string;
  readonly maxSegmentCharacters?: number;
  readonly supportedTargetLanguages?: "any" | readonly string[];
  readonly authKind?: "bearer" | "header" | "none";
  readonly authHeaderName?: string;
  readonly parseResponseBody?: (bodyText: string) => string | null;
}

export const createFakeProvider = (
  options: FakeProviderOptions = {},
): ProviderAdapter => {
  const id = options.id ?? "echo";
  const host = options.host ?? "api.example.test";
  const path = options.path ?? "/translate";
  const promptVersion = options.promptVersion ?? "prompt-v1";
  const authKind = options.authKind ?? "bearer";
  const authHeaderName = options.authHeaderName ?? "Authorization";
  const parseResponseBody =
    options.parseResponseBody ?? ((bodyText: string) => bodyText);

  return {
    id,
    displayNameKey: `provider.${id}`,
    hosts: [{ protocol: "https:", host }],
    auth:
      authKind === "none"
        ? { kind: "none" }
        : { kind: authKind, headerName: authHeaderName },
    capabilities: {
      supportedTargetLanguages: options.supportedTargetLanguages ?? "any",
      maxSegmentCharacters: options.maxSegmentCharacters ?? 1_000,
      promptVersion,
    },
    buildRequest(input) {
      return {
        url: `https://${host}${path}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.modelId,
          text: input.sourceText,
          targetLanguage: input.targetLanguage,
        }),
      };
    },
    parseResponse(envelope) {
      const translatedText = parseResponseBody(envelope.bodyText);
      if (translatedText === null) {
        return {
          ok: false,
          error: {
            code: "FAKE_INVALID_RESPONSE",
            messageKey: "translation.error.invalidResponse",
          },
        };
      }
      return { ok: true, translatedText };
    },
  };
};

export const makeTarget = (
  overrides: Partial<TranslationTarget> = {},
): TranslationTarget =>
  Object.freeze({
    providerId: "echo",
    modelId: "echo-model",
    baseUrl: "https://api.example.test",
    promptVersion: "prompt-v1",
    ...overrides,
  });

export const makeJob = (
  overrides: Partial<TranslationJob> = {},
): TranslationJob =>
  Object.freeze({
    jobId: "job-1",
    sessionId: "session-1",
    leaseId: "lease-1",
    settingsRevision: 1,
    content: Object.freeze({
      sourceKind: "fixture-site",
      sourceId: "item-1",
      contentVersion: "version-1",
      sourceHash: "a".repeat(64),
    }),
    segmentId: "segment-1",
    sourceText: "Hello world",
    sourceLanguage: null,
    targetLanguage: "zh-CN",
    primary: makeTarget(),
    ...overrides,
  });

export interface PolicyOverrides {
  readonly policyVersion?: string;
  readonly attemptTimeoutMs?: number;
  readonly requestDeadlineMs?: number;
  readonly globalJobs?: number;
  readonly perSessionJobs?: number;
  readonly retry?: TranslationExecutionPolicy["retry"];
  readonly fallback?: TranslationExecutionPolicy["fallback"];
  readonly recovery?: TranslationExecutionPolicy["recovery"];
}

export const makePolicy = (
  overrides: PolicyOverrides = {},
): TranslationExecutionPolicy => ({
  policyVersion: overrides.policyVersion ?? "test-policy-v1",
  attemptTimeoutMs: overrides.attemptTimeoutMs ?? 1_000,
  requestDeadlineMs: overrides.requestDeadlineMs ?? 5_000,
  concurrency: {
    globalJobs: overrides.globalJobs ?? 2,
    perSessionJobs: overrides.perSessionJobs ?? 1,
  },
  retry: overrides.retry ?? {
    mode: "bounded",
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    respectRetryAfter: true,
  },
  fallback: overrides.fallback ?? { mode: "disabled" },
  recovery: overrides.recovery ?? { mode: "manual" },
});
