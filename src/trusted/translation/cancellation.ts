import type {
  CancellationSignal,
  CancellationSource,
} from "../../contracts/index.js";
import type { Timer } from "./types.js";

export class CancelledError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Operation cancelled: ${reason}`);
    this.name = "CancelledError";
    this.reason = reason;
  }
}

export class LinkedCancellationSource implements CancellationSource {
  #cancelled = false;
  #reason: string | null = null;
  readonly #listeners = new Set<(reason: string) => void>();
  readonly #signal: CancellationSignal;

  constructor() {
    const readCancelled = (): boolean => this.#cancelled;
    const readReason = (): string | null => this.#reason;
    this.#signal = {
      get isCancelled() {
        return readCancelled();
      },
      get reason() {
        return readReason();
      },
      subscribe: (listener) => {
        if (this.#cancelled) {
          const reason = this.#reason;
          if (reason !== null) {
            listener(reason);
          }
          return () => undefined;
        }
        this.#listeners.add(listener);
        return () => {
          this.#listeners.delete(listener);
        };
      },
    };
  }

  get signal(): CancellationSignal {
    return this.#signal;
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  cancel(reason: string): void {
    if (reason.length === 0) {
      throw new TypeError("Cancellation reason must not be empty.");
    }
    if (this.#cancelled) {
      return;
    }
    this.#cancelled = true;
    this.#reason = reason;
    const listeners = [...this.#listeners];
    this.#listeners.clear();
    for (const listener of listeners) {
      listener(reason);
    }
  }
}

export const linkCancellation = (
  target: LinkedCancellationSource,
  parent: CancellationSignal | undefined,
): (() => void) => {
  if (!parent) {
    return () => undefined;
  }
  return parent.subscribe((reason) => {
    target.cancel(reason);
  });
};

export const raceWithCancellation = <T>(
  promise: Promise<T>,
  signal: CancellationSignal,
): Promise<T> => {
  if (signal.isCancelled) {
    return Promise.reject(new CancelledError(signal.reason ?? "cancelled"));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const unsubscribe = signal.subscribe((reason) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new CancelledError(reason));
    });

    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        unsubscribe();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        unsubscribe();
        reject(error);
      },
    );
  });
};

export const delayWithCancellation = (
  delayMs: number,
  timer: Timer,
  signal: CancellationSignal,
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (signal.isCancelled) {
      reject(new CancelledError(signal.reason ?? "cancelled"));
      return;
    }
    if (delayMs <= 0) {
      resolve();
      return;
    }

    let settled = false;
    let cancelTimer = (): void => undefined;
    let unsubscribe = (): void => undefined;
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimer();
      unsubscribe();
      callback();
    };

    cancelTimer = timer.schedule(delayMs, () => {
      finish(resolve);
    });
    unsubscribe = signal.subscribe((reason) => {
      finish(() => {
        reject(new CancelledError(reason));
      });
    });
  });
