import type {
  CacheInvalidationRequest,
  CacheKeyParts,
  CacheReadRequest,
  CacheReference,
  CacheScope,
  CacheWriteRequest,
  Clock,
  KeyValueStore,
} from "../../contracts/index.js";

export type {
  CacheInvalidationRequest,
  CacheKeyParts,
  CacheReadRequest,
  CacheReference,
  CacheScope,
  CacheWriteRequest,
};

export interface CacheCapacity {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export interface CacheCapacities {
  readonly content: CacheCapacity;
  readonly global: CacheCapacity;
}

export interface CacheEntrySnapshot {
  readonly reference: CacheReference;
  readonly translatedText: string;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly expiresAt: number | null;
}

export type CacheReadResult =
  | { readonly status: "hit"; readonly entry: CacheEntrySnapshot }
  | {
      readonly status: "miss";
      readonly reason: "absent" | "expired" | "reference-mismatch";
    }
  | { readonly status: "invalid"; readonly code: string }
  | { readonly status: "error"; readonly code: "storage-failure" };

export type CacheWriteResult =
  | {
      readonly status: "committed";
      readonly entryVersion: number;
      readonly evictedKeys: readonly string[];
    }
  | {
      readonly status: "conflict";
      readonly currentEntryVersion: number | null;
    }
  | { readonly status: "invalid"; readonly code: string }
  | { readonly status: "error"; readonly code: "storage-failure" };

export type CacheInvalidateResult =
  | { readonly status: "invalidated"; readonly removedEntries: number }
  | { readonly status: "invalid"; readonly code: string }
  | { readonly status: "error"; readonly code: "storage-failure" };

export type CacheClearResult =
  | { readonly status: "cleared"; readonly removedEntries: number }
  | { readonly status: "error"; readonly code: "storage-failure" };

export type CacheStatsResult =
  | {
      readonly status: "ok";
      readonly entries: number;
      readonly bytes: number;
    }
  | { readonly status: "error"; readonly code: "storage-failure" };

export interface TranslationCacheOptions {
  readonly store: KeyValueStore;
  readonly clock: Clock;
  readonly capacities: CacheCapacities;
  readonly namespace?: string;
}
