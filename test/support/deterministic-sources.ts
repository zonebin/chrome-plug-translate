import type {
  IdGenerator,
  RandomSource,
} from "../../src/contracts/index.js";

export class SequenceIdGenerator implements IdGenerator {
  readonly #prefix: string;
  readonly #start: number;
  #sequence: number;

  constructor(prefix = "id", start = 1) {
    if (prefix.length === 0) {
      throw new TypeError("ID prefix must not be empty.");
    }
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new RangeError("ID start must be a non-negative safe integer.");
    }
    this.#prefix = prefix;
    this.#start = start;
    this.#sequence = start;
  }

  next(prefix?: string): string {
    if (prefix !== undefined && prefix.length === 0) {
      throw new TypeError("ID prefix must not be empty.");
    }
    const value = `${prefix ?? this.#prefix}-${this.#sequence}`;
    if (this.#sequence >= Number.MAX_SAFE_INTEGER) {
      throw new RangeError("ID sequence exhausted.");
    }
    this.#sequence += 1;
    return value;
  }

  reset(): void {
    this.#sequence = this.#start;
  }
}

export class SequenceRandomSource implements RandomSource {
  readonly #values: readonly number[];
  #index = 0;

  constructor(values: readonly number[]) {
    if (values.length === 0) {
      throw new RangeError("Random sequence must not be empty.");
    }
    if (values.some((value) => !Number.isFinite(value) || value < 0 || value >= 1)) {
      throw new RangeError("Random values must be finite and in the interval [0, 1).");
    }
    this.#values = [...values];
  }

  nextUnit(): number {
    const value = this.#values[this.#index];
    if (value === undefined) {
      throw new RangeError("Random sequence exhausted.");
    }
    this.#index += 1;
    return value;
  }
}
