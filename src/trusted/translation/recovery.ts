import { LinkedCancellationSource, linkCancellation } from "./cancellation.js";
import { isAutomaticRecoveryCategory } from "./classification.js";
import type { TranslationJobExecutor } from "./executor.js";
import type {
  ExecuteOptions,
  SafeTranslationError,
  Timer,
  TranslationAttemptResult,
  TranslationExecutionPolicy,
  TranslationJob,
} from "./types.js";

export type RecoveryTrigger = "online" | "settings-change" | "content-change";

export interface RecoveryRecord {
  readonly job: TranslationJob;
  readonly policy: TranslationExecutionPolicy;
  readonly options?: ExecuteOptions;
  readonly failure: SafeTranslationError;
}

export interface RecoveryRun {
  readonly jobId: string;
  readonly result: TranslationAttemptResult;
}

interface StoredRecovery {
  readonly job: TranslationJob;
  readonly policy: TranslationExecutionPolicy;
  readonly options?: ExecuteOptions;
  failure: SafeTranslationError;
  cancelTimer: () => void;
}

interface ActiveRecovery {
  readonly source: LinkedCancellationSource;
  cancelled: boolean;
}

export class TranslationRecoveryController {
  readonly #executor: TranslationJobExecutor;
  readonly #timer: Timer;
  readonly #records = new Map<string, StoredRecovery>();
  readonly #active = new Map<string, ActiveRecovery>();
  #disposed = false;

  constructor(executor: TranslationJobExecutor, timer: Timer) {
    this.#executor = executor;
    this.#timer = timer;
  }

  recordFailure(
    record: RecoveryRecord,
    config: { readonly scheduleTimer?: boolean } = {},
  ): void {
    if (this.#disposed) {
      return;
    }
    const jobId = record.job.jobId;
    this.#cancelTimer(jobId);
    const stored: StoredRecovery = {
      job: record.job,
      policy: record.policy,
      ...(record.options ? { options: record.options } : {}),
      failure: record.failure,
      cancelTimer: () => undefined,
    };
    this.#records.set(jobId, stored);

    const recovery = record.policy.recovery;
    const scheduleTimer = config.scheduleTimer ?? true;
    if (
      scheduleTimer &&
      recovery.mode === "automatic" &&
      recovery.trigger === "timer" &&
      isAutomaticRecoveryCategory(record.failure.category)
    ) {
      stored.cancelTimer = this.#timer.schedule(recovery.delayMs, () => {
        void this.#run(jobId, false);
      });
    }
  }

  pendingJobIds(): readonly string[] {
    return [...this.#records.keys()].sort();
  }

  has(jobId: string): boolean {
    return this.#records.has(jobId);
  }

  recover(jobId: string): Promise<TranslationAttemptResult | null> {
    return this.#run(jobId, false);
  }

  async notify(trigger: RecoveryTrigger): Promise<readonly RecoveryRun[]> {
    const eligibleJobIds = [...this.#records.entries()]
      .filter(([jobId, stored]) => {
        if (this.#active.has(jobId)) {
          return false;
        }
        const recovery = stored.policy.recovery;
        return (
          recovery.mode === "automatic" &&
          recovery.trigger === trigger &&
          isAutomaticRecoveryCategory(stored.failure.category)
        );
      })
      .map(([jobId]) => jobId);

    const runs = await Promise.all(
      eligibleJobIds.map(async (jobId) => {
        const result = await this.#run(jobId, false);
        return result === null ? null : { jobId, result };
      }),
    );

    return runs.filter((run): run is RecoveryRun => run !== null);
  }

  cancel(jobId: string): boolean {
    let cancelled = false;
    const stored = this.#records.get(jobId);
    if (stored) {
      stored.cancelTimer();
      this.#records.delete(jobId);
      cancelled = true;
    }
    const active = this.#active.get(jobId);
    if (active) {
      active.cancelled = true;
      active.source.cancel("cancelled");
      this.#active.delete(jobId);
      cancelled = true;
    }
    return cancelled;
  }

  dispose(): void {
    this.#disposed = true;
    for (const stored of this.#records.values()) {
      stored.cancelTimer();
    }
    this.#records.clear();
    for (const active of [...this.#active.values()]) {
      active.cancelled = true;
      active.source.cancel("shutdown");
    }
    this.#active.clear();
  }

  async #run(
    jobId: string,
    scheduleTimerOnFailure: boolean,
  ): Promise<TranslationAttemptResult | null> {
    if (this.#disposed) {
      return null;
    }
    const stored = this.#records.get(jobId);
    if (!stored || this.#active.has(jobId)) {
      return null;
    }
    stored.cancelTimer();
    this.#records.delete(jobId);

    const recoverySource = new LinkedCancellationSource();
    const unlink = linkCancellation(recoverySource, stored.job.signal);
    const activeEntry: ActiveRecovery = {
      source: recoverySource,
      cancelled: false,
    };
    this.#active.set(jobId, activeEntry);
    const recoveryJob: TranslationJob = {
      ...stored.job,
      signal: recoverySource.signal,
    };

    try {
      const result = await this.#executor.execute(
        recoveryJob,
        stored.policy,
        stored.options ?? {},
      );
      if (this.#disposed || activeEntry.cancelled) {
        return null;
      }
      if (
        result.status === "translated" ||
        result.error.category === "cancelled"
      ) {
        return result;
      }
      this.recordFailure(
        {
          job: stored.job,
          policy: stored.policy,
          ...(stored.options ? { options: stored.options } : {}),
          failure: result.error,
        },
        { scheduleTimer: scheduleTimerOnFailure },
      );
      return result;
    } finally {
      unlink();
      if (this.#active.get(jobId) === activeEntry) {
        this.#active.delete(jobId);
      }
    }
  }

  #cancelTimer(jobId: string): void {
    const existing = this.#records.get(jobId);
    if (existing) {
      existing.cancelTimer();
    }
  }
}
