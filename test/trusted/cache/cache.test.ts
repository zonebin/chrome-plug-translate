import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "../../../src/contracts/index.js";
import type { KeyValueStore } from "../../../src/contracts/index.js";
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

const FAKE_SECRET = ["fixture", "fake", "secret", "sentinel"].join("-");

const defaultCapacities: CacheCapacities = {
  content: { maxEntries: 3, maxBytes: 1_000 },
  global: { maxEntries: 2, maxBytes: 500 },
};

interface PartsOverrides {
  readonly sourceId?: string;
  readonly contentVersion?: string;
  readonly sourceHash?: string;
  readonly segmentId?: string;
  readonly sourceTextHash?: string;
  readonly targetLanguage?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly promptVersion?: string;
}

const makeParts = (overrides: PartsOverrides = {}): CacheKeyParts => ({
  content: {
    sourceKind: "youtube",
    sourceId: overrides.sourceId ?? "video-1",
    contentVersion: overrides.contentVersion ?? "v1",
    sourceHash: overrides.sourceHash ?? "a".repeat(64),
  },
  segmentId: overrides.segmentId ?? "segment-1",
  sourceTextHash: overrides.sourceTextHash ?? "b".repeat(64),
  targetLanguage: overrides.targetLanguage ?? "zh-CN",
  providerId: overrides.providerId ?? "openai",
  modelId: overrides.modelId ?? "gpt-4o-mini",
  promptVersion: overrides.promptVersion ?? "prompt-v1",
});

const setup = (capacities: CacheCapacities = defaultCapacities) => {
  const store = new MemoryKeyValueStore();
  const clock = new ManualClock(1_000);
  const cache = new TranslationCache({ store, clock, capacities });
  return { store, clock, cache };
};

const writeEntry = async (
  cache: TranslationCache,
  parts: CacheKeyParts,
  text: string,
  options: {
    readonly scope?: "content" | "global";
    readonly expectedEntryVersion?: number | null;
    readonly expiresAt?: number | null;
  } = {},
) => {
  const reference = await createCacheReference(parts, text);
  return cache.write({
    scope: options.scope ?? "content",
    reference,
    translatedText: text,
    expiresAt: options.expiresAt ?? null,
    expectedEntryVersion: options.expectedEntryVersion ?? null,
  });
};

const readEntry = (
  cache: TranslationCache,
  reference: CacheReference,
  options: { readonly scope?: "content" | "global"; readonly touchOnRead?: boolean } = {},
) =>
  cache.read({
    scope: options.scope ?? "content",
    reference,
    touchOnRead: options.touchOnRead ?? false,
  });

class FlakyStore implements KeyValueStore {
  readonly #inner = new MemoryKeyValueStore();
  failNextGet = false;
  failNextSet = false;

  async get<T>(key: string): Promise<T | undefined> {
    if (this.failNextGet) {
      this.failNextGet = false;
      throw new Error("simulated get failure");
    }
    return this.#inner.get<T>(key);
  }

  async set<T>(key: string, value: T): Promise<void> {
    if (this.failNextSet) {
      this.failNextSet = false;
      throw new Error("simulated set failure");
    }
    return this.#inner.set(key, value);
  }

  async delete(key: string): Promise<void> {
    return this.#inner.delete(key);
  }

  async clear(): Promise<void> {
    return this.#inner.clear();
  }

  keys(): readonly string[] {
    return this.#inner.keys();
  }
}

describe("cache key derivation", () => {
  it("distinguishes content, source version, language, and provider configuration", async () => {
    const baseline = makeParts();
    const baselineKey = await computeCacheKey(baseline);
    expect(baselineKey).toMatch(/^[a-f0-9]{64}$/u);

    const variants: readonly PartsOverrides[] = [
      { sourceId: "video-2" },
      { contentVersion: "v2" },
      { sourceHash: "c".repeat(64) },
      { segmentId: "segment-2" },
      { sourceTextHash: "d".repeat(64) },
      { targetLanguage: "ja" },
      { providerId: "deepseek" },
      { modelId: "deepseek-chat" },
      { promptVersion: "prompt-v2" },
    ];
    const keys = new Set<string>([baselineKey]);
    for (const variant of variants) {
      const key = await computeCacheKey(makeParts(variant));
      expect(key).not.toBe(baselineKey);
      keys.add(key);
    }
    expect(keys.size).toBe(variants.length + 1);
    expect(await computeCacheKey(makeParts())).toBe(baselineKey);
  });

  it("is insensitive to object property insertion order", async () => {
    const parts = makeParts();
    const reordered: CacheKeyParts = {
      promptVersion: parts.promptVersion,
      modelId: parts.modelId,
      providerId: parts.providerId,
      targetLanguage: parts.targetLanguage,
      sourceTextHash: parts.sourceTextHash,
      segmentId: parts.segmentId,
      content: {
        sourceHash: parts.content.sourceHash,
        contentVersion: parts.content.contentVersion,
        sourceId: parts.content.sourceId,
        sourceKind: parts.content.sourceKind,
      },
    };
    expect(await computeCacheKey(reordered)).toBe(await computeCacheKey(parts));
  });

  it("creates references with UTF-8 byte lengths and rejects invalid parts", async () => {
    const text = "你好 world";
    const reference = await createCacheReference(makeParts(), text, 3);
    expect(reference.byteLength).toBe(utf8ByteLength(text));
    expect(reference.entryVersion).toBe(3);
    await expect(
      createCacheReference({ ...makeParts(), modelId: "" }, text),
    ).rejects.toThrow(TypeError);
  });
});

describe("cache reads and compare-write commits", () => {
  it("stores text by reference and returns versioned hits", async () => {
    const { cache } = setup();
    const parts = makeParts();
    const reference = await createCacheReference(parts, "你好");

    const committed = await cache.write({
      scope: "content",
      reference,
      translatedText: "你好",
      expiresAt: null,
      expectedEntryVersion: null,
    });
    expect(committed).toEqual({
      status: "committed",
      entryVersion: 1,
      evictedKeys: [],
    });

    const hit = await readEntry(cache, reference);
    expect(hit.status).toBe("hit");
    if (hit.status === "hit") {
      expect(hit.entry.translatedText).toBe("你好");
      expect(hit.entry.reference.entryVersion).toBe(1);
      expect(hit.entry.reference.byteLength).toBe(reference.byteLength);
      expect(hit.entry.reference.parts).toEqual(parts);
    }
  });

  it("requires matching expected entry versions and supports monotonic updates", async () => {
    const { cache } = setup();
    const parts = makeParts();
    const first = await createCacheReference(parts, "first");
    const second = await createCacheReference(parts, "second");

    expect(
      (await writeEntry(cache, parts, "first")).status,
    ).toBe("committed");

    expect(
      await cache.write({
        scope: "content",
        reference: second,
        translatedText: "second",
        expiresAt: null,
        expectedEntryVersion: null,
      }),
    ).toEqual({ status: "conflict", currentEntryVersion: 1 });

    expect(
      await cache.write({
        scope: "content",
        reference: second,
        translatedText: "second",
        expiresAt: null,
        expectedEntryVersion: 0,
      }),
    ).toEqual({ status: "conflict", currentEntryVersion: 1 });

    const updated = await cache.write({
      scope: "content",
      reference: second,
      translatedText: "second",
      expiresAt: null,
      expectedEntryVersion: 1,
    });
    expect(updated).toEqual({
      status: "committed",
      entryVersion: 2,
      evictedKeys: [],
    });

    const hit = await readEntry(cache, second);
    expect(hit.status).toBe("hit");
    if (hit.status === "hit") {
      expect(hit.entry.translatedText).toBe("second");
      expect(hit.entry.reference.entryVersion).toBe(2);
    }
    expect(first.key).toBe(second.key);
  });

  it("rejects mismatched byte lengths, stale references, and invalid requests", async () => {
    const { cache } = setup();
    const parts = makeParts();
    const reference = await createCacheReference(parts, "hello");

    const wrongLength = await cache.write({
      scope: "content",
      reference: { ...reference, byteLength: reference.byteLength + 1 },
      translatedText: "hello",
      expiresAt: null,
      expectedEntryVersion: null,
    });
    expect(wrongLength).toEqual({
      status: "invalid",
      code: "byte-length-mismatch",
    });

    expect((await writeEntry(cache, parts, "hello")).status).toBe("committed");

    const otherParts = makeParts({ targetLanguage: "ja" });
    const mismatchedReference: CacheReference = {
      ...reference,
      parts: otherParts,
    };
    expect(await readEntry(cache, mismatchedReference)).toEqual({
      status: "miss",
      reason: "reference-mismatch",
    });

    const keyMismatch = await cache.write({
      scope: "content",
      reference: mismatchedReference,
      translatedText: "hello",
      expiresAt: null,
      expectedEntryVersion: 1,
    });
    expect(keyMismatch).toEqual({
      status: "invalid",
      code: "key-parts-mismatch",
    });

    const invalidRequest = await cache.read({
      scope: "content",
      reference: { ...reference, key: "not-a-sha256" },
      touchOnRead: false,
    });
    expect(invalidRequest).toEqual({
      status: "invalid",
      code: "invalid-request",
    });
  });
});

describe("cache concurrency and transactions", () => {
  it("does not lose unrelated concurrent writes", async () => {
    const { cache } = setup({
      content: { maxEntries: 10, maxBytes: 10_000 },
      global: { maxEntries: 5, maxBytes: 5_000 },
    });
    const variants = [
      makeParts({ segmentId: "segment-1" }),
      makeParts({ segmentId: "segment-2" }),
      makeParts({ segmentId: "segment-3" }),
      makeParts({ segmentId: "segment-4" }),
    ];

    const results = await Promise.all(
      variants.map((parts, index) => writeEntry(cache, parts, `text-${index}`)),
    );
    expect(
      results.every((result) => result.status === "committed"),
    ).toBe(true);

    for (const [index, parts] of variants.entries()) {
      const reference = await createCacheReference(parts, `text-${index}`);
      const hit = await readEntry(cache, reference);
      expect(hit.status).toBe("hit");
      if (hit.status === "hit") {
        expect(hit.entry.translatedText).toBe(`text-${index}`);
      }
    }
    const stats = await cache.stats("content");
    expect(stats).toEqual({
      status: "ok",
      entries: 4,
      bytes: utf8ByteLength("text-0") * 4,
    });
  });

  it("gives exactly one winner to concurrent compare-writes on the same key", async () => {
    const { cache } = setup();
    const parts = makeParts();
    const [left, right] = await Promise.all([
      writeEntry(cache, parts, "left text"),
      writeEntry(cache, parts, "right text"),
    ]);
    const committed = [left, right].filter(
      (result) => result.status === "committed",
    );
    const conflicts = [left, right].filter(
      (result) => result.status === "conflict",
    );
    expect(committed).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    if (conflicts[0]?.status === "conflict") {
      expect(conflicts[0].currentEntryVersion).toBe(1);
    }
  });

  it("rolls back failed storage writes and reports storage errors", async () => {
    const store = new FlakyStore();
    const clock = new ManualClock(1_000);
    const cache = new TranslationCache({
      store,
      clock,
      capacities: defaultCapacities,
    });
    const parts = makeParts();

    store.failNextSet = true;
    expect(await writeEntry(cache, parts, "not committed")).toEqual({
      status: "error",
      code: "storage-failure",
    });
    const reference = await createCacheReference(parts, "not committed");
    expect(await readEntry(cache, reference)).toEqual({
      status: "miss",
      reason: "absent",
    });

    expect((await writeEntry(cache, parts, "committed")).status).toBe(
      "committed",
    );
    store.failNextGet = true;
    expect(await readEntry(cache, reference)).toEqual({
      status: "error",
      code: "storage-failure",
    });
    store.failNextSet = true;
    expect(
      await readEntry(cache, reference, { touchOnRead: true }),
    ).toEqual({
      status: "error",
      code: "storage-failure",
    });
  });
});

describe("cache eviction, expiry, persistence, and invalidation", () => {
  it("evicts the least recently used entry when entry or byte capacity is exceeded", async () => {
    const { cache, clock } = setup({
      content: { maxEntries: 2, maxBytes: 1_000 },
      global: { maxEntries: 2, maxBytes: 1_000 },
    });
    const partsA = makeParts({ segmentId: "a" });
    const partsB = makeParts({ segmentId: "b" });
    const partsC = makeParts({ segmentId: "c" });

    await writeEntry(cache, partsA, "translation-a");
    clock.advance(10);
    await writeEntry(cache, partsB, "translation-b");
    clock.advance(10);

    const refA = await createCacheReference(partsA, "translation-a");
    const refB = await createCacheReference(partsB, "translation-b");
    expect((await readEntry(cache, refA, { touchOnRead: true })).status).toBe(
      "hit",
    );
    clock.advance(10);

    const written = await writeEntry(cache, partsC, "translation-c");
    expect(written.status).toBe("committed");
    if (written.status === "committed") {
      expect(written.evictedKeys).toEqual([refB.key]);
    }
    expect((await readEntry(cache, refA)).status).toBe("hit");
    expect((await readEntry(cache, refB)).status).toBe("miss");

    const noTouch = setup({
      content: { maxEntries: 2, maxBytes: 1_000 },
      global: { maxEntries: 2, maxBytes: 1_000 },
    });
    await writeEntry(noTouch.cache, partsA, "translation-a");
    noTouch.clock.advance(10);
    await writeEntry(noTouch.cache, partsB, "translation-b");
    noTouch.clock.advance(10);
    await readEntry(noTouch.cache, refA, { touchOnRead: false });
    noTouch.clock.advance(10);
    const evicting = await writeEntry(noTouch.cache, partsC, "translation-c");
    expect(evicting.status).toBe("committed");
    expect(
      (await readEntry(noTouch.cache, refA)).status,
    ).toBe("miss");

    const bytesBound = setup({
      content: { maxEntries: 10, maxBytes: 10 },
      global: { maxEntries: 10, maxBytes: 10 },
    });
    await writeEntry(bytesBound.cache, partsA, "123456");
    bytesBound.clock.advance(10);
    const second = await writeEntry(bytesBound.cache, partsB, "abcdef");
    expect(second.status).toBe("committed");
    if (second.status === "committed") {
      expect(second.evictedKeys).toHaveLength(1);
    }
    expect(await bytesBound.cache.stats("content")).toEqual({
      status: "ok",
      entries: 1,
      bytes: 6,
    });

    const tooBig = await writeEntry(bytesBound.cache, partsC, "12345678901");
    expect(tooBig).toEqual({
      status: "invalid",
      code: "entry-exceeds-capacity",
    });
    expect(await bytesBound.cache.stats("content")).toEqual({
      status: "ok",
      entries: 1,
      bytes: 6,
    });
  });

  it("expires entries with the injected clock and never serves expired text", async () => {
    const { cache, clock } = setup();
    const expiringParts = makeParts({ segmentId: "expiring" });
    const permanentParts = makeParts({ segmentId: "permanent" });
    await writeEntry(cache, expiringParts, "temporary", { expiresAt: 2_000 });
    await writeEntry(cache, permanentParts, "permanent", { expiresAt: null });
    const expiringRef = await createCacheReference(expiringParts, "temporary");

    clock.advance(999);
    expect((await readEntry(cache, expiringRef)).status).toBe("hit");

    clock.advance(1);
    expect(await readEntry(cache, expiringRef)).toEqual({
      status: "miss",
      reason: "expired",
    });
    expect(await readEntry(cache, expiringRef)).toEqual({
      status: "miss",
      reason: "absent",
    });
    expect(await cache.stats("content")).toEqual({
      status: "ok",
      entries: 1,
      bytes: utf8ByteLength("permanent"),
    });
    expect(
      await writeEntry(cache, makeParts({ segmentId: "late" }), "late", {
        expiresAt: 2_000,
      }),
    ).toEqual({ status: "invalid", code: "already-expired" });
  });

  it("persists versions and LRU order across cache instances", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    const first = new TranslationCache({
      store,
      clock,
      capacities: { content: { maxEntries: 2, maxBytes: 1_000 }, global: { maxEntries: 2, maxBytes: 1_000 } },
    });
    const partsA = makeParts({ segmentId: "a" });
    const partsB = makeParts({ segmentId: "b" });
    const partsC = makeParts({ segmentId: "c" });
    await writeEntry(first, partsA, "aaa");
    clock.advance(10);
    await writeEntry(first, partsB, "bbb");
    clock.advance(10);
    await readEntry(first, await createCacheReference(partsA, "aaa"), {
      touchOnRead: true,
    });
    clock.advance(10);

    const second = new TranslationCache({
      store,
      clock,
      capacities: { content: { maxEntries: 2, maxBytes: 1_000 }, global: { maxEntries: 2, maxBytes: 1_000 } },
    });
    const refA = await createCacheReference(partsA, "aaa");
    const hit = await readEntry(second, refA);
    expect(hit.status).toBe("hit");
    if (hit.status === "hit") {
      expect(hit.entry.reference.entryVersion).toBe(1);
    }
    const evicted = await writeEntry(second, partsC, "ccc");
    expect(evicted.status).toBe("committed");
    if (evicted.status === "committed") {
      expect(evicted.evictedKeys).toEqual([
        (await createCacheReference(partsB, "bbb")).key,
      ]);
    }
  });

  it("ignores corrupted persisted state and self-heals on the next write", async () => {
    const store = new MemoryKeyValueStore();
    const clock = new ManualClock(1_000);
    await store.set("translation-cache.v1:state", {
      schemaVersion: 99,
      entries: "nope",
    });
    const cache = new TranslationCache({
      store,
      clock,
      capacities: defaultCapacities,
    });
    const parts = makeParts();
    const ref = await createCacheReference(parts, "fresh");
    expect(await readEntry(cache, ref)).toEqual({
      status: "miss",
      reason: "absent",
    });
    expect((await writeEntry(cache, parts, "fresh")).status).toBe("committed");
    expect((await readEntry(cache, ref)).status).toBe("hit");
  });

  it("isolates scopes and invalidates by content, language, provider, or clear-all", async () => {
    const { cache } = setup({
      content: { maxEntries: 10, maxBytes: 10_000 },
      global: { maxEntries: 10, maxBytes: 10_000 },
    });
    const a = makeParts({ sourceId: "video-1", segmentId: "a" });
    const b = makeParts({ sourceId: "video-2", segmentId: "b" });
    const c = makeParts({ sourceId: "video-1", segmentId: "c", targetLanguage: "en" });
    const d = makeParts({ sourceId: "video-1", segmentId: "d", providerId: "deepseek" });
    const e = makeParts({ sourceId: "video-1", segmentId: "e" });

    for (const parts of [a, b, c, d]) {
      await writeEntry(cache, parts, `text-${parts.segmentId}`);
    }
    await writeEntry(cache, e, "global-text", { scope: "global" });

    const filtered = await cache.invalidate({
      scope: "content",
      contentSourceId: "video-1",
      targetLanguage: "zh-CN",
      providerId: null,
      clearAll: false,
    });
    expect(filtered).toEqual({ status: "invalidated", removedEntries: 2 });

    const aRef = await createCacheReference(a, "text-a");
    const bRef = await createCacheReference(b, "text-b");
    const cRef = await createCacheReference(c, "text-c");
    const dRef = await createCacheReference(d, "text-d");
    expect((await readEntry(cache, aRef)).status).toBe("miss");
    expect((await readEntry(cache, dRef)).status).toBe("miss");
    expect((await readEntry(cache, bRef)).status).toBe("hit");
    expect((await readEntry(cache, cRef)).status).toBe("hit");

    const providerFiltered = await cache.invalidate({
      scope: "content",
      contentSourceId: null,
      targetLanguage: null,
      providerId: "openai",
      clearAll: false,
    });
    expect(providerFiltered).toEqual({
      status: "invalidated",
      removedEntries: 2,
    });
    expect((await readEntry(cache, bRef)).status).toBe("miss");
    expect((await readEntry(cache, cRef)).status).toBe("miss");

    const invalid = await cache.invalidate({
      scope: "content",
      contentSourceId: null,
      targetLanguage: null,
      providerId: null,
      clearAll: false,
    });
    expect(invalid).toEqual({ status: "invalid", code: "invalid-request" });

    const globalRef = await createCacheReference(e, "global-text");
    expect((await readEntry(cache, globalRef, { scope: "global" })).status).toBe(
      "hit",
    );
    expect((await cache.clear("content")).status).toBe("cleared");
    expect((await readEntry(cache, globalRef, { scope: "global" })).status).toBe(
      "hit",
    );
    expect(await cache.clear()).toEqual({
      status: "cleared",
      removedEntries: 1,
    });
    expect(await cache.stats("global")).toEqual({
      status: "ok",
      entries: 0,
      bytes: 0,
    });
  });

  it("never writes credentials or secrets into the persisted cache state", async () => {
    const { store, cache } = setup();
    const parts = makeParts();
    await writeEntry(cache, parts, "translated text");
    const persisted = await store.get<unknown>("translation-cache.v1:state");
    expect(persisted).toBeDefined();
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain(FAKE_SECRET);
    expect(serialized).not.toContain("Authorization");
    expect(serialized).not.toContain("apiKey");
  });
});
