import type { CancellationSignal } from "../../contracts/index.js";

export interface ConcurrencyLimits {
  readonly globalJobs: number;
  readonly perSessionJobs: number;
}

export interface ConcurrencySpec {
  readonly sessionId: string;
  readonly limits: ConcurrencyLimits;
  readonly signal: CancellationSignal;
}

export class QueueCancellationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Queued job cancelled: ${reason}`);
    this.name = "QueueCancellationError";
    this.reason = reason;
  }
}

interface QueueEntry {
  readonly spec: ConcurrencySpec;
  readonly start: () => void;
  unsubscribe: () => void;
}

export interface ConcurrencyStats {
  readonly runningGlobal: number;
  readonly queued: number;
  readonly runningBySession: Readonly<Record<string, number>>;
}

export class JobConcurrencyLimiter {
  #runningGlobal = 0;
  readonly #runningBySession = new Map<string, number>();
  readonly #queue: QueueEntry[] = [];

  schedule<T>(spec: ConcurrencySpec, task: () => Promise<T>): Promise<T> {
    if (spec.signal.isCancelled) {
      return Promise.reject(
        new QueueCancellationError(spec.signal.reason ?? "cancelled"),
      );
    }
    if (this.#canAdmit(spec)) {
      return this.#start(spec, task);
    }

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        spec,
        start: () => {
          this.#start(spec, task).then(resolve, reject);
        },
        unsubscribe: () => undefined,
      };
      entry.unsubscribe = spec.signal.subscribe((reason) => {
        const index = this.#queue.indexOf(entry);
        if (index >= 0) {
          this.#queue.splice(index, 1);
        }
        entry.unsubscribe();
        reject(new QueueCancellationError(reason));
      });
      this.#queue.push(entry);
    });
  }

  getStats(): ConcurrencyStats {
    return {
      runningGlobal: this.#runningGlobal,
      queued: this.#queue.length,
      runningBySession: Object.fromEntries(this.#runningBySession),
    };
  }

  #canAdmit(spec: ConcurrencySpec): boolean {
    if (spec.limits.globalJobs < 1 || spec.limits.perSessionJobs < 1) {
      return false;
    }
    if (this.#runningGlobal >= spec.limits.globalJobs) {
      return false;
    }
    const sessionRunning = this.#runningBySession.get(spec.sessionId) ?? 0;
    return sessionRunning < spec.limits.perSessionJobs;
  }

  #start<T>(spec: ConcurrencySpec, task: () => Promise<T>): Promise<T> {
    this.#runningGlobal += 1;
    this.#runningBySession.set(
      spec.sessionId,
      (this.#runningBySession.get(spec.sessionId) ?? 0) + 1,
    );

    return (async () => {
      try {
        return await task();
      } finally {
        this.#runningGlobal -= 1;
        const remaining =
          (this.#runningBySession.get(spec.sessionId) ?? 1) - 1;
        if (remaining <= 0) {
          this.#runningBySession.delete(spec.sessionId);
        } else {
          this.#runningBySession.set(spec.sessionId, remaining);
        }
        this.#drain();
      }
    })();
  }

  #drain(): void {
    let index = 0;
    while (index < this.#queue.length) {
      const entry = this.#queue[index];
      if (!entry) {
        index += 1;
        continue;
      }
      if (!this.#canAdmit(entry.spec)) {
        index += 1;
        continue;
      }
      this.#queue.splice(index, 1);
      entry.unsubscribe();
      entry.start();
    }
  }
}
