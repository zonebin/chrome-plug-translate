import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "../../../src/contracts/index.js";
import { ManualClock } from "../../support/manual-clock.js";
import { MemoryKeyValueStore } from "../../support/memory-key-value-store.js";
import {
  TranslationCache,
  computeCacheKey,
  createCacheReference,
} from "../../../src/trusted/cache/index.js";
import type {
  CacheCapacities,
  CacheKeyParts,
  CacheReference,
} from "../../../src/trusted/cache/index.js";

const capacities: CacheCapacities = {
  content: { maxEntries: 10, maxBytes: 10_000 },
  global: { maxEntries: 10, maxBytes: 10_000 },
};

const makeParts = (segmentId: string): CacheKeyParts => ({
  content: {
    sourceKind: "youtube",
    sourceId: "video-1",
    contentVersion: "v1",
    sourceHash: "a".repeat(64),
  },
  segmentId,
  sourceTextHash: "b".repeat(64),
  targetLanguage: "zh-CN",
  providerId: "openai",
  modelId: "gpt-4o-mini",
  promptVersion: "prompt-v1",
});

describe("cache concurrency regressions", () => {
  it("serializes concurrent writes across cache instances sharing one store", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    const first = new TranslationCache({ store, clock, capacities });
    const second = new TranslationCache({ store, clock, capacities });
    const partsA = makeParts("segment-a");
    const partsB = makeParts("segment-b");
    const referenceA = await createCacheReference(partsA, "translation-a");
    const referenceB = await createCacheReference(partsB, "translation-b");

    const [writeA, writeB] = await Promise.all([
      first.write({
        scope: "content",
        reference: referenceA,
        translatedText: "translation-a",
        expiresAt: null,
        expectedEntryVersion: null,
      }),
      second.write({
        scope: "content",
        reference: referenceB,
        translatedText: "translation-b",
        expiresAt: null,
        expectedEntryVersion: null,
      }),
    ]);

    expect(writeA.status).toBe("committed");
    expect(writeB.status).toBe("committed");
    expect(
      (
        await first.read({
          scope: "content",
          reference: referenceA,
          touchOnRead: false,
        })
      ).status,
    ).toBe("hit");
    expect(
      (
        await first.read({
          scope: "content",
          reference: referenceB,
          touchOnRead: false,
        })
      ).status,
    ).toBe("hit");
    expect(await first.stats("content")).toEqual({
      status: "ok",
      entries: 2,
      bytes:
        utf8ByteLength("translation-a") + utf8ByteLength("translation-b"),
    });
  });

  it("refuses a cache reference whose key is not derived from its parts", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    const cache = new TranslationCache({ store, clock, capacities });
    const parts = makeParts("segment-a");
    const computedKey = await computeCacheKey(parts);
    const forgedReference: CacheReference = {
      key: "f".repeat(64),
      parts,
      entryVersion: 0,
      byteLength: utf8ByteLength("forged"),
    };
    expect(forgedReference.key).not.toBe(computedKey);

    const result = await cache.write({
      scope: "content",
      reference: forgedReference,
      translatedText: "forged",
      expiresAt: null,
      expectedEntryVersion: null,
    });

    expect(result.status).toBe("invalid");
  });

  it("drops tampered persisted entries with forged keys on load and rejects forged reads", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    const parts = makeParts("segment-a");
    const validReference = await createCacheReference(parts, "legit");
    const forgedKey = "f".repeat(64);
    await store.set("translation-cache.v1:state", {
      schemaVersion: 1,
      sequence: 1,
      scopes: {
        content: {
          [forgedKey]: {
            key: forgedKey,
            parts,
            translatedText: "tampered",
            byteLength: utf8ByteLength("tampered"),
            createdAt: 1_000,
            lastAccessedAt: 1_000,
            lastAccessSequence: 1,
            expiresAt: null,
            entryVersion: 1,
          },
          [validReference.key]: {
            key: validReference.key,
            parts,
            translatedText: "legit",
            byteLength: utf8ByteLength("legit"),
            createdAt: 1_000,
            lastAccessedAt: 1_000,
            lastAccessSequence: 1,
            expiresAt: null,
            entryVersion: 1,
          },
        },
        global: {},
      },
    });

    const cache = new TranslationCache({ store, clock, capacities });
    expect(
      await cache.read({
        scope: "content",
        reference: {
          key: forgedKey,
          parts,
          entryVersion: 0,
          byteLength: utf8ByteLength("tampered"),
        },
        touchOnRead: false,
      }),
    ).toEqual({ status: "miss", reason: "reference-mismatch" });

    expect(await cache.stats("content")).toEqual({
      status: "ok",
      entries: 1,
      bytes: utf8ByteLength("legit"),
    });
  });

  it("purges expired entries during stats() without requiring a prior read", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    const cache = new TranslationCache({ store, clock, capacities });
    const expiringParts = makeParts("expiring");
    const liveParts = makeParts("live");
    const expiringRef = await createCacheReference(expiringParts, "temp");
    const liveRef = await createCacheReference(liveParts, "keep");

    await cache.write({
      scope: "content",
      reference: expiringRef,
      translatedText: "temp",
      expiresAt: 1_500,
      expectedEntryVersion: null,
    });
    await cache.write({
      scope: "content",
      reference: liveRef,
      translatedText: "keep",
      expiresAt: null,
      expectedEntryVersion: null,
    });

    clock.advance(500);
    expect(await cache.stats("content")).toEqual({
      status: "ok",
      entries: 1,
      bytes: utf8ByteLength("keep"),
    });
  });

  it("captures now inside the write critical section after earlier queued work", async () => {
    const clock = new ManualClock(1_000);
    let releaseFirstGet: (() => void) | undefined;
    const firstGetGate = new Promise<void>((resolve) => {
      releaseFirstGet = resolve;
    });
    let gated = false;
    const inner = new MemoryKeyValueStore();
    const store = {
      async get<T>(key: string): Promise<T | undefined> {
        if (!gated) {
          gated = true;
          await firstGetGate;
        }
        return inner.get<T>(key);
      },
      async set<T>(key: string, value: T): Promise<void> {
        return inner.set(key, value);
      },
      async delete(key: string): Promise<void> {
        return inner.delete(key);
      },
    };
    const cache = new TranslationCache({ store, clock, capacities });
    const refA = await createCacheReference(makeParts("a"), "aaa");
    const refB = await createCacheReference(makeParts("b"), "bbb");

    const firstWrite = cache.write({
      scope: "content",
      reference: refA,
      translatedText: "aaa",
      expiresAt: null,
      expectedEntryVersion: null,
    });
    const secondWrite = cache.write({
      scope: "content",
      reference: refB,
      translatedText: "bbb",
      expiresAt: 1_500,
      expectedEntryVersion: null,
    });

    clock.advance(600);
    releaseFirstGet?.();

    const [firstResult, secondResult] = await Promise.all([
      firstWrite,
      secondWrite,
    ]);
    expect(firstResult.status).toBe("committed");
    expect(secondResult).toEqual({
      status: "invalid",
      code: "already-expired",
    });
  });
});
