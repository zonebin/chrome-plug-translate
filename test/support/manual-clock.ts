import type { Clock } from "../../src/contracts/index.js";

const assertNonNegativeSafeInteger = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer.`);
  }
};

export class ManualClock implements Clock {
  #currentTime: number;

  constructor(startTime = 0) {
    assertNonNegativeSafeInteger(startTime, "startTime");
    this.#currentTime = startTime;
  }

  now(): number {
    return this.#currentTime;
  }

  advance(deltaMs: number): number {
    assertNonNegativeSafeInteger(deltaMs, "deltaMs");
    const next = this.#currentTime + deltaMs;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError("Clock advancement overflowed a safe integer.");
    }
    this.#currentTime = next;
    return this.#currentTime;
  }
}
