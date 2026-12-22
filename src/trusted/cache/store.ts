import {
  CacheInvalidationRequestSchema,
  CacheKeyPartsSchema,
  CacheReadRequestSchema,
  CacheWriteRequestSchema,
  MAX_TRANSLATION_SEGMENT_CHARS,
  utf8ByteLength,
  validate,
} from "../../contracts/index.js";
import type { Clock, KeyValueStore } from "../../contracts/index.js";
import { sameCacheParts } from "./key.js";
import type {
  CacheCapacities,
  CacheClearResult,
  CacheEntrySnapshot,
  CacheInvalidateResult,
  CacheInvalidationRequest,
  CacheKeyParts,
  CacheReadRequest,
  CacheReadResult,
  CacheScope,
  CacheStatsResult,
  CacheWriteRequest,
  CacheWriteResult,
  TranslationCacheOptions,
} from "./types.js";

const STATE_SCHEMA_VERSION = 1;
const DEFAULT_NAMESPACE = "translation-cache.v1";
const SCOPES: readonly CacheScope[] = ["content", "global"];
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface StoredEntry {
  readonly key: string;
  readonly parts: CacheKeyParts;
  readonly translatedText: string;
  readonly byteLength: number;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly lastAccessSequence: number;
  readonly expiresAt: number | null;
  readonly entryVersion: number;
}

interface CacheState {
  readonly schemaVersion: typeof STATE_SCHEMA_VERSION;
  readonly sequence: number;
  readonly scopes: Readonly<Record<CacheScope, Map<string, StoredEntry>>>;
}

interface PersistedState {
  readonly schemaVersion: typeof STATE_SCHEMA_VERSION;
  readonly sequence: number;
  readonly scopes: Readonly<
    Record<CacheScope, Readonly<Record<string, StoredEntry>>>
  >;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const emptyState = (): CacheState => ({
  schemaVersion: STATE_SCHEMA_VERSION,
  sequence: 0,
  scopes: {
    content: new Map<string, StoredEntry>(),
    global: new Map<string, StoredEntry>(),
  },
});

const cloneState = (state: CacheState): CacheState => ({
  schemaVersion: STATE_SCHEMA_VERSION,
  sequence: state.sequence,
  scopes: {
    content: new Map(state.scopes.content),
    global: new Map(state.scopes.global),
  },
});

const parseStoredEntry = (key: string, raw: unknown): StoredEntry | null => {
  if (!isRecord(raw) || raw["key"] !== key) {
    return null;
  }
  const parts = validate(CacheKeyPartsSchema, raw["parts"]);
  if (!parts.ok) {
    return null;
  }
  const translatedText = raw["translatedText"];
  if (
    typeof translatedText !== "string" ||
    translatedText.length === 0 ||
    translatedText.length > MAX_TRANSLATION_SEGMENT_CHARS
  ) {
    return null;
  }
  const byteLength = utf8ByteLength(translatedText);
  if (raw["byteLength"] !== byteLength) {
    return null;
  }
  const createdAt = raw["createdAt"];
  const lastAccessedAt = raw["lastAccessedAt"];
  const lastAccessSequence = raw["lastAccessSequence"];
  const entryVersion = raw["entryVersion"];
  const expiresAt = raw["expiresAt"];
  if (
    !isNonNegativeSafeInteger(createdAt) ||
    !isNonNegativeSafeInteger(lastAccessedAt) ||
    !isNonNegativeSafeInteger(lastAccessSequence) ||
    !isPositiveSafeInteger(entryVersion) ||
    (expiresAt !== null && !isNonNegativeSafeInteger(expiresAt))
  ) {
    return null;
  }
  return {
    key,
    parts: parts.value,
    translatedText,
    byteLength,
    createdAt,
    lastAccessedAt,
    lastAccessSequence,
    expiresAt,
    entryVersion,
  };
};

const parsePersistedState = (raw: unknown): CacheState => {
  if (!isRecord(raw) || raw["schemaVersion"] !== STATE_SCHEMA_VERSION) {
    return emptyState();
  }
  if (!isNonNegativeSafeInteger(raw["sequence"])) {
    return emptyState();
  }
  const rawScopes = raw["scopes"];
  if (!isRecord(rawScopes)) {
    return emptyState();
  }

  let maxSequence = raw["sequence"];
  const parsedScopes: Record<CacheScope, Map<string, StoredEntry>> = {
    content: new Map<string, StoredEntry>(),
    global: new Map<string, StoredEntry>(),
  };

  for (const scope of SCOPES) {
    const rawEntries = rawScopes[scope];
    if (!isRecord(rawEntries)) {
      return emptyState();
    }
    for (const [key, rawEntry] of Object.entries(rawEntries)) {
      if (UNSAFE_KEYS.has(key) || !/^[a-f0-9]{64}$/u.test(key)) {
        continue;
      }
      const entry = parseStoredEntry(key, rawEntry);
      if (!entry) {
        continue;
      }
      parsedScopes[scope].set(key, entry);
      if (entry.lastAccessSequence > maxSequence) {
        maxSequence = entry.lastAccessSequence;
      }
    }
  }

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    sequence: maxSequence,
    scopes: parsedScopes,
  };
};

const persistState = (state: CacheState): PersistedState => ({
  schemaVersion: STATE_SCHEMA_VERSION,
  sequence: state.sequence,
  scopes: {
    content: Object.fromEntries(state.scopes.content),
    global: Object.fromEntries(state.scopes.global),
  },
});

const totalBytes = (entries: ReadonlyMap<string, StoredEntry>): number => {
  let bytes = 0;
  for (const entry of entries.values()) {
    bytes += entry.byteLength;
  }
  return bytes;
};

const purgeExpired = (
  entries: Map<string, StoredEntry>,
  now: number,
): number => {
  let removed = 0;
  for (const [key, entry] of entries) {
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      entries.delete(key);
      removed += 1;
    }
  }
  return removed;
};

const toSnapshot = (entry: StoredEntry): CacheEntrySnapshot => ({
  reference: {
    key: entry.key,
    parts: structuredClone(entry.parts),
    entryVersion: entry.entryVersion,
    byteLength: entry.byteLength,
  },
  translatedText: entry.translatedText,
  createdAt: entry.createdAt,
  lastAccessedAt: entry.lastAccessedAt,
  expiresAt: entry.expiresAt,
});

const matchesInvalidation = (
  entry: StoredEntry,
  request: CacheInvalidationRequest,
): boolean => {
  if (request.clearAll) {
    return true;
  }
  if (
    request.contentSourceId !== null &&
    entry.parts.content.sourceId !== request.contentSourceId
  ) {
    return false;
  }
  if (
    request.targetLanguage !== null &&
    entry.parts.targetLanguage !== request.targetLanguage
  ) {
    return false;
  }
  if (
    request.providerId !== null &&
    entry.parts.providerId !== request.providerId
  ) {
    return false;
  }
  return true;
};

const assertValidCapacities = (capacities: CacheCapacities): void => {
  for (const scope of SCOPES) {
    const capacity = capacities[scope];
    if (
      !capacity ||
      !isPositiveSafeInteger(capacity.maxEntries) ||
      !isPositiveSafeInteger(capacity.maxBytes)
    ) {
      throw new TypeError(
        `Cache capacity for ${scope} must define positive maxEntries and maxBytes.`,
      );
    }
  }
};

export class TranslationCache {
  readonly #store: KeyValueStore;
  readonly #clock: Clock;
  readonly #capacities: CacheCapacities;
  readonly #stateKey: string;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: TranslationCacheOptions) {
    assertValidCapacities(options.capacities);
    const namespace =
      options.namespace === undefined || options.namespace.length === 0
        ? DEFAULT_NAMESPACE
        : options.namespace;
    this.#store = options.store;
    this.#clock = options.clock;
    this.#capacities = {
      content: { ...options.capacities.content },
      global: { ...options.capacities.global },
    };
    this.#stateKey = `${namespace}:state`;
  }

  read(request: CacheReadRequest): Promise<CacheReadResult> {
    const parsed = validate(CacheReadRequestSchema, request);
    if (!parsed.ok) {
      return Promise.resolve({ status: "invalid", code: "invalid-request" });
    }
    const valid = parsed.value;

    return this.#exclusive(async () => {
      let state: CacheState;
      try {
        state = await this.#loadState();
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }

      const now = this.#clock.now();
      const next = cloneState(state);
      const entries = next.scopes[valid.scope];
      const purged = purgeExpired(entries, now) > 0;
      const existing = state.scopes[valid.scope].get(valid.reference.key);

      let result: CacheReadResult;
      const dirty = purged;

      if (!existing) {
        result = { status: "miss", reason: "absent" };
      } else if (existing.expiresAt !== null && existing.expiresAt <= now) {
        result = { status: "miss", reason: "expired" };
      } else if (!sameCacheParts(existing.parts, valid.reference.parts)) {
        result = { status: "miss", reason: "reference-mismatch" };
      } else if (valid.touchOnRead) {
        const updated: StoredEntry = {
          ...existing,
          lastAccessedAt: now,
          lastAccessSequence: next.sequence + 1,
        };
        const updatedState: CacheState = {
          ...next,
          sequence: next.sequence + 1,
          scopes: { ...next.scopes, [valid.scope]: entries },
        };
        entries.set(existing.key, updated);
        try {
          await this.#saveState(updatedState);
        } catch {
          return { status: "error", code: "storage-failure" } as const;
        }
        return { status: "hit", entry: toSnapshot(updated) } as const;
      } else {
        result = { status: "hit", entry: toSnapshot(existing) };
      }

      if (dirty) {
        try {
          await this.#saveState(next);
        } catch {
          return { status: "error", code: "storage-failure" } as const;
        }
      }
      return result;
    });
  }

  write(request: CacheWriteRequest): Promise<CacheWriteResult> {
    const parsed = validate(CacheWriteRequestSchema, request);
    if (!parsed.ok) {
      return Promise.resolve({ status: "invalid", code: "invalid-request" });
    }
    const valid = parsed.value;
    const byteLength = utf8ByteLength(valid.translatedText);
    if (byteLength !== valid.reference.byteLength) {
      return Promise.resolve({
        status: "invalid",
        code: "byte-length-mismatch",
      });
    }
    if (byteLength > this.#capacities[valid.scope].maxBytes) {
      return Promise.resolve({
        status: "invalid",
        code: "entry-exceeds-capacity",
      });
    }

    const now = this.#clock.now();
    if (valid.expiresAt !== null && valid.expiresAt <= now) {
      return Promise.resolve({ status: "invalid", code: "already-expired" });
    }

    return this.#exclusive(async () => {
      let state: CacheState;
      try {
        state = await this.#loadState();
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }

      const next = cloneState(state);
      const entries = next.scopes[valid.scope];
      purgeExpired(entries, now);
      const existing = entries.get(valid.reference.key) ?? null;
      const currentVersion = existing ? existing.entryVersion : null;

      if (existing && !sameCacheParts(existing.parts, valid.reference.parts)) {
        return { status: "invalid", code: "key-parts-mismatch" } as const;
      }
      if (valid.expectedEntryVersion !== currentVersion) {
        return { status: "conflict", currentEntryVersion: currentVersion } as const;
      }

      const entryVersion = existing ? existing.entryVersion + 1 : 1;
      if (!Number.isSafeInteger(entryVersion)) {
        return { status: "invalid", code: "version-overflow" } as const;
      }

      const sequence = next.sequence + 1;
      const entry: StoredEntry = {
        key: valid.reference.key,
        parts: structuredClone(valid.reference.parts),
        translatedText: valid.translatedText,
        byteLength,
        createdAt: now,
        lastAccessedAt: now,
        lastAccessSequence: sequence,
        expiresAt: valid.expiresAt,
        entryVersion,
      };
      entries.set(entry.key, entry);

      const nextState: CacheState = {
        ...next,
        sequence,
        scopes: { ...next.scopes, [valid.scope]: entries },
      };
      const capacity = this.#capacities[valid.scope];
      const evictedKeys: string[] = [];

      while (
        entries.size > capacity.maxEntries ||
        totalBytes(entries) > capacity.maxBytes
      ) {
        let victimKey: string | null = null;
        let victimSequence = Number.POSITIVE_INFINITY;
        for (const [key, candidate] of entries) {
          if (key === entry.key) {
            continue;
          }
          if (candidate.lastAccessSequence < victimSequence) {
            victimSequence = candidate.lastAccessSequence;
            victimKey = key;
          }
        }
        if (victimKey === null) {
          return {
            status: "invalid",
            code: "entry-exceeds-capacity",
          } as const;
        }
        entries.delete(victimKey);
        evictedKeys.push(victimKey);
      }

      try {
        await this.#saveState(nextState);
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }
      return {
        status: "committed",
        entryVersion,
        evictedKeys,
      } as const;
    });
  }

  invalidate(
    request: CacheInvalidationRequest,
  ): Promise<CacheInvalidateResult> {
    const parsed = validate(CacheInvalidationRequestSchema, request);
    if (!parsed.ok) {
      return Promise.resolve({ status: "invalid", code: "invalid-request" });
    }
    const valid = parsed.value;

    return this.#exclusive(async () => {
      let state: CacheState;
      try {
        state = await this.#loadState();
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }

      const next = cloneState(state);
      const entries = next.scopes[valid.scope];
      const now = this.#clock.now();
      let removed = purgeExpired(entries, now);
      for (const [key, entry] of [...entries]) {
        if (matchesInvalidation(entry, valid)) {
          entries.delete(key);
          removed += 1;
        }
      }

      if (removed > 0) {
        try {
          await this.#saveState({
            ...next,
            scopes: { ...next.scopes, [valid.scope]: entries },
          });
        } catch {
          return { status: "error", code: "storage-failure" } as const;
        }
      }
      return { status: "invalidated", removedEntries: removed } as const;
    });
  }

  clear(scope?: CacheScope): Promise<CacheClearResult> {
    const scopes: readonly CacheScope[] = scope === undefined ? SCOPES : [scope];
    return this.#exclusive(async () => {
      let state: CacheState;
      try {
        state = await this.#loadState();
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }

      let removed = 0;
      const nextScopes: Record<CacheScope, Map<string, StoredEntry>> = {
        content: new Map(state.scopes.content),
        global: new Map(state.scopes.global),
      };
      for (const currentScope of scopes) {
        removed += nextScopes[currentScope].size;
        nextScopes[currentScope].clear();
      }
      if (removed > 0) {
        try {
          await this.#saveState({
            schemaVersion: STATE_SCHEMA_VERSION,
            sequence: state.sequence,
            scopes: nextScopes,
          });
        } catch {
          return { status: "error", code: "storage-failure" } as const;
        }
      }
      return { status: "cleared", removedEntries: removed } as const;
    });
  }

  stats(scope: CacheScope): Promise<CacheStatsResult> {
    return this.#exclusive(async () => {
      let state: CacheState;
      try {
        state = await this.#loadState();
      } catch {
        return { status: "error", code: "storage-failure" } as const;
      }
      const entries = state.scopes[scope];
      return {
        status: "ok",
        entries: entries.size,
        bytes: totalBytes(entries),
      } as const;
    });
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(operation, operation);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #loadState(): Promise<CacheState> {
    const raw = await this.#store.get<unknown>(this.#stateKey);
    return raw === undefined ? emptyState() : parsePersistedState(raw);
  }

  async #saveState(state: CacheState): Promise<void> {
    await this.#store.set(this.#stateKey, persistState(state));
  }
}
