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
});
