import {
  MAX_TRANSLATION_SEGMENT_CHARS,
  TranslationExecutionPolicySchema,
  validate,
} from "../../contracts/index.js";
import type {
  CancellationSignal,
  RequestSpec,
  ResponseEnvelope,
} from "../../contracts/index.js";
import { ProviderInvocationError } from "../providers/index.js";
import type {
  ProviderAdapter,
  ProviderRegistry,
  ProviderRequest,
} from "../providers/index.js";
import { computeBackoffDelayMs } from "./backoff.js";
import {
  CancelledError,
  LinkedCancellationSource,
  delayWithCancellation,
  linkCancellation,
  raceWithCancellation,
} from "./cancellation.js";
import {
  cancelledClassification,
  classifyConfigurationFailure,
  classifyHttpStatus,
  classifyNonRetryableFailure,
  classifyProviderParseFailure,
  classifyTransportFailure,
  createSafeError,
  isAutomaticRetryCategory,
  parseRetryAfterMs,
  timeoutClassification,
} from "./classification.js";
import type { ErrorClassification } from "./classification.js";
import { JobConcurrencyLimiter, QueueCancellationError } from "./concurrency.js";
import { createSystemTimer } from "./timer.js";
import type {
  ExecuteOptions,
  ProviderDisclosure,
  SafeTranslationError,
  Timer,
  TranslationAttemptResult,
  TranslationErrorCategory,
  TranslationExecutionPolicy,
  TranslationExecutorDependencies,
  TranslationJob,
  TranslationTarget,
} from "./types.js";

type ProviderLoopOutcome =
  | {
      readonly ok: true;
      readonly translatedText: string;
      readonly providerId: string;
    }
  | {
      readonly ok: false;
      readonly providerId: string;
      readonly error: SafeTranslationError;
    };

type SingleAttemptOutcome =
  | { readonly kind: "success"; readonly translatedText: string }
  | { readonly kind: "failure"; readonly classification: ErrorClassification };

const failedResult = (
  providerId: string,
  error: SafeTranslationError,
): TranslationAttemptResult => ({
  status: "failed",
  providerId,
  error,
});

const translatedResult = (
  translatedText: string,
  requestedProviderId: string,
  effectiveProviderId: string,
  fellBack: boolean,
  fallbackReason: TranslationErrorCategory | null,
): TranslationAttemptResult => {
  const provider: ProviderDisclosure = {
    requestedProviderId,
    effectiveProviderId,
    fellBack,
    fallbackReason,
  };
  return { status: "translated", translatedText, provider };
};

export const plannedMaxAttempts = (
  policy: TranslationExecutionPolicy,
): number =>
  policy.retry.mode === "bounded" ? policy.retry.maxAttempts : 1;

export const deriveJobDedupeKey = (job: TranslationJob): string =>
  JSON.stringify([
    job.content.sourceKind,
    job.content.sourceId,
    job.content.contentVersion,
    job.content.sourceHash,
    job.segmentId,
    job.sourceText,
    job.sourceLanguage,
    job.targetLanguage,
    job.primary.providerId,
    job.primary.modelId,
    job.primary.baseUrl,
    job.primary.promptVersion,
  ]);

const inflightKeyFor = (
  dedupeKey: string,
  sourceLanguage: string | null,
  policy: TranslationExecutionPolicy,
  options: ExecuteOptions,
): string =>
  JSON.stringify([
    dedupeKey,
    sourceLanguage,
    policy.policyVersion,
    policy.attemptTimeoutMs,
    policy.requestDeadlineMs,
    policy.concurrency.globalJobs,
    policy.concurrency.perSessionJobs,
    policy.retry,
    policy.fallback,
    policy.recovery,
    options.resolveFallback ? "with-fallback-resolver" : "without-fallback-resolver",
  ]);

class SharedExecution {
  readonly #source = new LinkedCancellationSource();
  readonly #waiters = new Map<
    symbol,
    (result: TranslationAttemptResult) => void
  >();
  readonly #primaryProviderId: string;
  readonly #maxAttempts: number;
  readonly #run: (signal: CancellationSignal) => Promise<TranslationAttemptResult>;
  readonly #onCancelled: (() => void) | undefined;
  #settled = false;
  #result: TranslationAttemptResult | null = null;
  #resolveCompleted: () => void = () => undefined;
  readonly completed: Promise<void>;

  constructor(
    run: (signal: CancellationSignal) => Promise<TranslationAttemptResult>,
    primaryProviderId: string,
    maxAttempts: number,
    onCancelled?: () => void,
  ) {
    this.#run = run;
    this.#primaryProviderId = primaryProviderId;
    this.#maxAttempts = maxAttempts;
    this.#onCancelled = onCancelled;
    this.completed = new Promise<void>((resolve) => {
      this.#resolveCompleted = resolve;
    });
  }

  get isCancelled(): boolean {
    return this.#source.signal.isCancelled;
  }

  get isSettled(): boolean {
    return this.#settled;
  }

  start(): void {
    void this.#run(this.#source.signal).then(
      (result) => {
        this.#finishAll(result);
      },
      () => {
        const classification: ErrorClassification = {
          category: "unknown",
          code: "EXECUTOR_FAILURE",
          messageKey: "translation.error.unknown",
          httpStatus: null,
          retryAfterMs: null,
          providerCode: null,
        };
        this.#finishAll(
          failedResult(
            this.#primaryProviderId,
            createSafeError(classification, 1, this.#maxAttempts),
          ),
        );
      },
    );
  }

  join(ownerSignal?: CancellationSignal): Promise<TranslationAttemptResult> {
    if (this.#settled && this.#result !== null) {
      return Promise.resolve(this.#result);
    }
    if (this.#source.signal.isCancelled) {
      return Promise.resolve(this.#cancelled());
    }
    if (ownerSignal?.isCancelled) {
      if (this.#waiters.size === 0 && !this.#settled) {
        this.#cancelShared(ownerSignal.reason ?? "cancelled");
      }
      return Promise.resolve(
        failedResult(
          this.#primaryProviderId,
          createSafeError(
            cancelledClassification(),
            1,
            this.#maxAttempts,
          ),
        ),
      );
    }

    return new Promise<TranslationAttemptResult>((resolve) => {
      const token = Symbol("waiter");
      let unsubscribe = (): void => undefined;
      const finish = (result: TranslationAttemptResult): void => {
        if (!this.#waiters.has(token)) {
          return;
        }
        this.#waiters.delete(token);
        unsubscribe();
        resolve(result);
      };
      this.#waiters.set(token, finish);
      if (ownerSignal) {
        unsubscribe = ownerSignal.subscribe((reason) => {
          const wasLast = this.#waiters.size === 1;
          finish(
            failedResult(
              this.#primaryProviderId,
              createSafeError(
                cancelledClassification(),
                1,
                this.#maxAttempts,
              ),
            ),
          );
          if (wasLast && !this.#settled) {
            this.#cancelShared(reason);
          }
        });
      }
    });
  }

  #cancelShared(reason: string): void {
    this.#source.cancel(reason);
    this.#onCancelled?.();
  }

  #cancelled(): TranslationAttemptResult {
    return failedResult(
      this.#primaryProviderId,
      createSafeError(
        cancelledClassification(),
        1,
        this.#maxAttempts,
      ),
    );
  }

  #finishAll(result: TranslationAttemptResult): void {
    if (this.#settled) {
      return;
    }
    this.#settled = true;
    this.#result = result;
    for (const finish of [...this.#waiters.values()]) {
      finish(result);
    }
    this.#waiters.clear();
    this.#resolveCompleted();
  }
}

export class TranslationJobExecutor {
  readonly #clock: TranslationExecutorDependencies["clock"];
  readonly #timer: Timer;
  readonly #transport: TranslationExecutorDependencies["transport"];
  readonly #registry: ProviderRegistry;
  readonly #credentials: TranslationExecutorDependencies["credentials"];
  readonly #random: TranslationExecutorDependencies["random"];
  readonly #limiter = new JobConcurrencyLimiter();
  readonly #inflight = new Map<string, SharedExecution>();

  constructor(dependencies: TranslationExecutorDependencies) {
    this.#clock = dependencies.clock;
    this.#timer = dependencies.timer ?? createSystemTimer();
    this.#transport = dependencies.transport;
    this.#registry = dependencies.registry;
    this.#credentials = dependencies.credentials;
    this.#random = dependencies.random;
  }

  get concurrencyStats(): ReturnType<JobConcurrencyLimiter["getStats"]> {
    return this.#limiter.getStats();
  }

  async execute(
    job: TranslationJob,
    policy: TranslationExecutionPolicy,
    options: ExecuteOptions = {},
  ): Promise<TranslationAttemptResult> {
    const parsedPolicy = validate(TranslationExecutionPolicySchema, policy);
    if (!parsedPolicy.ok) {
      return failedResult(
        job.primary.providerId,
        createSafeError(classifyConfigurationFailure("POLICY_INVALID"), 1, 1),
      );
    }
    const validPolicy = parsedPolicy.value;
    const maxAttempts = plannedMaxAttempts(validPolicy);

    if (job.signal?.isCancelled) {
      return failedResult(
        job.primary.providerId,
        createSafeError(
          cancelledClassification(),
          1,
          maxAttempts,
        ),
      );
    }

    const dedupeKey = job.dedupeKey ?? deriveJobDedupeKey(job);
    const inflightKey = inflightKeyFor(
      dedupeKey,
      job.sourceLanguage,
      validPolicy,
      options,
    );
    let shared = this.#inflight.get(inflightKey);
    if (shared && (shared.isCancelled || shared.isSettled)) {
      this.#inflight.delete(inflightKey);
      shared = undefined;
    }
    if (!shared) {
      const createdRef: { current: SharedExecution | null } = { current: null };
      const detach = (): void => {
        if (
          createdRef.current !== null &&
          this.#inflight.get(inflightKey) === createdRef.current
        ) {
          this.#inflight.delete(inflightKey);
        }
      };
      const created = new SharedExecution(
        (signal) => this.#runSharedJob(job, validPolicy, options, signal),
        job.primary.providerId,
        maxAttempts,
        detach,
      );
      createdRef.current = created;
      shared = created;
      this.#inflight.set(inflightKey, created);
      created.start();
      void created.completed.then(detach);
    }

    return shared.join(job.signal);
  }

  async #runSharedJob(
    job: TranslationJob,
    policy: TranslationExecutionPolicy,
    options: ExecuteOptions,
    sharedSignal: CancellationSignal,
  ): Promise<TranslationAttemptResult> {
    const maxAttempts = plannedMaxAttempts(policy);
    const primaryId = job.primary.providerId;
    try {
      return await this.#limiter.schedule(
        {
          sessionId: job.sessionId,
          limits: policy.concurrency,
          signal: sharedSignal,
        },
        async () => {
          const deadlineAt = this.#clock.now() + policy.requestDeadlineMs;
          const primaryOutcome = await this.#executeProviderLoop(
            job,
            job.primary,
            policy,
            maxAttempts,
            deadlineAt,
            sharedSignal,
          );

          if (primaryOutcome.ok) {
            return translatedResult(
              primaryOutcome.translatedText,
              primaryId,
              primaryId,
              false,
              null,
            );
          }

          const primaryFailure = failedResult(
            primaryOutcome.providerId,
            primaryOutcome.error,
          );
          if (sharedSignal.isCancelled) {
            return primaryFailure;
          }

          const fallbackPolicy = policy.fallback;
          if (
            primaryOutcome.error.category === "cancelled" ||
            fallbackPolicy.mode !== "explicit" ||
            !options.resolveFallback ||
            !fallbackPolicy.triggerCategories.includes(
              primaryOutcome.error.category,
            ) ||
            this.#clock.now() >= deadlineAt
          ) {
            return primaryFailure;
          }

          const fallbackTarget = options.resolveFallback(
            fallbackPolicy.fallbackProviderId,
          );
          if (
            !fallbackTarget ||
            fallbackTarget.providerId !== fallbackPolicy.fallbackProviderId ||
            fallbackTarget.providerId === primaryId
          ) {
            return primaryFailure;
          }

          const fallbackOutcome = await this.#executeProviderLoop(
            job,
            fallbackTarget,
            policy,
            maxAttempts,
            deadlineAt,
            sharedSignal,
          );
          if (fallbackOutcome.ok) {
            return translatedResult(
              fallbackOutcome.translatedText,
              primaryId,
              fallbackTarget.providerId,
              true,
              primaryOutcome.error.category,
            );
          }
          // NOTE: TranslationAttemptResultSchema (failed branch) strictly rejects
          // unknown fields (`provider`, `requestedProviderId`, `fallbackReason`).
          // Keep the contract-valid failed shape here until test-foundation adds
          // optional fallback disclosure metadata to the failed result contract.
          return failedResult(
            fallbackOutcome.providerId,
            fallbackOutcome.error,
          );
        },
      );
    } catch (error) {
      if (error instanceof QueueCancellationError) {
        return failedResult(
          primaryId,
          createSafeError(
            cancelledClassification(),
            1,
            maxAttempts,
          ),
        );
      }
      throw error;
    }
  }

  #validateTarget(
    job: TranslationJob,
    target: TranslationTarget,
  ): ErrorClassification | null {
    const adapter = this.#registry.get(target.providerId);
    if (!adapter) {
      return classifyConfigurationFailure("UNKNOWN_PROVIDER");
    }
    if (target.promptVersion !== adapter.capabilities.promptVersion) {
      return classifyConfigurationFailure("PROMPT_VERSION_MISMATCH");
    }
    if (target.modelId.trim().length === 0) {
      return classifyConfigurationFailure("MODEL_REQUIRED");
    }
    if (job.targetLanguage.length === 0) {
      return classifyNonRetryableFailure("TARGET_LANGUAGE_REQUIRED");
    }
    const supported = adapter.capabilities.supportedTargetLanguages;
    if (supported !== "any" && !supported.includes(job.targetLanguage)) {
      return classifyNonRetryableFailure("UNSUPPORTED_TARGET_LANGUAGE");
    }
    if (job.sourceText.trim().length === 0) {
      return classifyNonRetryableFailure("EMPTY_SOURCE_TEXT");
    }
    const maxLength = Math.min(
      adapter.capabilities.maxSegmentCharacters,
      MAX_TRANSLATION_SEGMENT_CHARS,
    );
    if (job.sourceText.length > maxLength) {
      return classifyNonRetryableFailure("SEGMENT_TOO_LONG");
    }
    return null;
  }

  async #executeProviderLoop(
    job: TranslationJob,
    target: TranslationTarget,
    policy: TranslationExecutionPolicy,
    maxAttempts: number,
    deadlineAt: number,
    sharedSignal: CancellationSignal,
  ): Promise<ProviderLoopOutcome> {
    const adapter = this.#registry.get(target.providerId);
    if (!adapter) {
      return {
        ok: false,
        providerId: target.providerId,
        error: createSafeError(
          classifyConfigurationFailure("UNKNOWN_PROVIDER"),
          1,
          maxAttempts,
        ),
      };
    }

    const invalidTarget = this.#validateTarget(job, target);
    if (invalidTarget) {
      return {
        ok: false,
        providerId: target.providerId,
        error: createSafeError(invalidTarget, 1, maxAttempts),
      };
    }

    let attempt = 1;
    let lastError: SafeTranslationError | null = null;

    while (attempt <= maxAttempts) {
      if (sharedSignal.isCancelled) {
        return {
          ok: false,
          providerId: target.providerId,
          error: createSafeError(
            cancelledClassification(),
            attempt,
            maxAttempts,
          ),
        };
      }

      const now = this.#clock.now();
      if (now >= deadlineAt) {
        return {
          ok: false,
          providerId: target.providerId,
          error:
            lastError ??
            createSafeError(
              timeoutClassification("REQUEST_DEADLINE"),
              attempt,
              maxAttempts,
            ),
        };
      }

      let prepared: ProviderRequest;
      try {
        const credential = this.#credentials.getCredential(target.providerId);
        prepared = this.#registry.prepareRequest(
          target.providerId,
          {
            sourceText: job.sourceText,
            sourceLanguage: job.sourceLanguage,
            targetLanguage: job.targetLanguage,
            modelId: target.modelId,
            baseUrl: target.baseUrl,
          },
          credential,
        ).request;
      } catch (error) {
        const classification: ErrorClassification =
          error instanceof ProviderInvocationError
            ? {
                category: error.category,
                code: error.code,
                messageKey: error.messageKey,
                httpStatus: null,
                retryAfterMs: null,
                providerCode: null,
              }
            : classifyConfigurationFailure("INVALID_PROVIDER_REQUEST");
        return {
          ok: false,
          providerId: target.providerId,
          error: createSafeError(classification, attempt, maxAttempts),
        };
      }

      const attemptTimeoutMs = Math.min(
        policy.attemptTimeoutMs,
        Math.max(1, deadlineAt - now),
      );
      const outcome = await this.#attemptOnce(
        adapter,
        prepared,
        job,
        attemptTimeoutMs,
        deadlineAt,
        sharedSignal,
      );

      if (outcome.kind === "success") {
        return {
          ok: true,
          translatedText: outcome.translatedText,
          providerId: target.providerId,
        };
      }

      if (sharedSignal.isCancelled) {
        return {
          ok: false,
          providerId: target.providerId,
          error: createSafeError(
            cancelledClassification(),
            attempt,
            maxAttempts,
          ),
        };
      }

      const error = createSafeError(outcome.classification, attempt, maxAttempts);
      lastError = error;

      if (
        policy.retry.mode === "bounded" &&
        attempt < maxAttempts &&
        isAutomaticRetryCategory(error.category) &&
        !sharedSignal.isCancelled
      ) {
        const delayMs = computeBackoffDelayMs({
          attempt,
          retry: policy.retry,
          retryAfterMs: error.retryAfterMs,
          ...(this.#random ? { random: this.#random } : {}),
        });
        const current = this.#clock.now();
        if (current + delayMs < deadlineAt) {
          try {
            await delayWithCancellation(delayMs, this.#timer, sharedSignal);
          } catch {
            return {
              ok: false,
              providerId: target.providerId,
              error: createSafeError(
                cancelledClassification(),
                attempt,
                maxAttempts,
              ),
            };
          }
          attempt += 1;
          continue;
        }
      }

      return { ok: false, providerId: target.providerId, error };
    }

    return {
      ok: false,
      providerId: target.providerId,
      error:
        lastError ??
        createSafeError(
          classifyConfigurationFailure("EXECUTOR_LOOP_EXHAUSTED"),
          maxAttempts,
          maxAttempts,
        ),
    };
  }

  async #attemptOnce(
    adapter: ProviderAdapter,
    request: ProviderRequest,
    job: TranslationJob,
    attemptTimeoutMs: number,
    deadlineAt: number,
    sharedSignal: CancellationSignal,
  ): Promise<SingleAttemptOutcome> {
    const attemptSource = new LinkedCancellationSource();
    const unlink = linkCancellation(attemptSource, sharedSignal);
    let timeoutKind: "attempt-timeout" | "request-deadline" | null = null;
    const now = this.#clock.now();
    const remainingMs = Math.max(1, deadlineAt - now);
    const timerDelayMs = Math.min(attemptTimeoutMs, remainingMs);
    const timerIsDeadline = remainingMs <= attemptTimeoutMs;
    const cancelTimer = this.#timer.schedule(timerDelayMs, () => {
      timeoutKind = timerIsDeadline ? "request-deadline" : "attempt-timeout";
      attemptSource.cancel(timeoutKind);
    });

    try {
      const requestSpec: RequestSpec = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: attemptSource.signal,
      };

      let response: ResponseEnvelope;
      try {
        const pending = this.#transport.send(requestSpec);
        response = await raceWithCancellation(pending, attemptSource.signal);
      } catch (error) {
        if (sharedSignal.isCancelled) {
          return {
            kind: "failure",
            classification: cancelledClassification(),
          };
        }
        if (timeoutKind !== null) {
          return {
            kind: "failure",
            classification: timeoutClassification(
              timeoutKind === "request-deadline"
                ? "REQUEST_DEADLINE"
                : "ATTEMPT_TIMEOUT",
            ),
          };
        }
        if (error instanceof CancelledError) {
          return {
            kind: "failure",
            classification: cancelledClassification(),
          };
        }
        return {
          kind: "failure",
          classification: classifyTransportFailure(
            error,
            attemptSource.signal,
          ),
        };
      }

      if (sharedSignal.isCancelled) {
        return {
          kind: "failure",
          classification: cancelledClassification(),
        };
      }
      if (timeoutKind !== null) {
        return {
          kind: "failure",
          classification: timeoutClassification(
            timeoutKind === "request-deadline"
              ? "REQUEST_DEADLINE"
              : "ATTEMPT_TIMEOUT",
          ),
        };
      }

      if (response.status < 200 || response.status >= 300) {
        return {
          kind: "failure",
          classification: classifyHttpStatus(
            response.status,
            parseRetryAfterMs(response.headers, this.#clock.now()),
          ),
        };
      }

      const parsed = adapter.parseResponse(response, {
        sourceText: job.sourceText,
        targetLanguage: job.targetLanguage,
      });
      if (!parsed.ok) {
        return {
          kind: "failure",
          classification: classifyProviderParseFailure(parsed.error),
        };
      }
      const translatedText = parsed.translatedText.trim();
      if (translatedText.length === 0) {
        return {
          kind: "failure",
          classification: {
            category: "invalid-response",
            code: "EMPTY_TRANSLATION",
            messageKey: "translation.error.invalidResponse",
            httpStatus: response.status,
            retryAfterMs: null,
            providerCode: null,
          },
        };
      }
      if (translatedText.length > MAX_TRANSLATION_SEGMENT_CHARS) {
        return {
          kind: "failure",
          classification: {
            category: "invalid-response",
            code: "TRANSLATION_TOO_LONG",
            messageKey: "translation.error.invalidResponse",
            httpStatus: response.status,
            retryAfterMs: null,
            providerCode: null,
          },
        };
      }

      return { kind: "success", translatedText };
    } finally {
      cancelTimer();
      unlink();
    }
  }
}
