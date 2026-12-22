import type {
  CancellationSignal,
  CancellationSource,
} from "../../src/contracts/index.js";

export class ManualCancellationSource implements CancellationSource {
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
