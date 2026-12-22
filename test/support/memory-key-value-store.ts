import type { KeyValueStore } from "../../src/contracts/index.js";

const clone = <T>(value: T): T => structuredClone(value);

export class MemoryKeyValueStore implements KeyValueStore {
  readonly #entries = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    if (!this.#entries.has(key)) {
      return undefined;
    }
    return clone(this.#entries.get(key) as T);
  }

  async set<T>(key: string, value: T): Promise<void> {
    if (key.length === 0) {
      throw new TypeError("Storage key must not be empty.");
    }
    this.#entries.set(key, clone(value));
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key);
  }

  async clear(): Promise<void> {
    this.#entries.clear();
  }

  keys(): readonly string[] {
    return [...this.#entries.keys()].sort();
  }
}
