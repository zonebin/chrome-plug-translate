import { describe, expect, it } from "vitest";
import type { RequestSpec } from "../../src/contracts/index.js";
import { ManualCancellationSource } from "./manual-cancellation-source.js";
import { ManualClock } from "./manual-clock.js";
import { MemoryKeyValueStore } from "./memory-key-value-store.js";
import { SequenceIdGenerator, SequenceRandomSource } from "./deterministic-sources.js";
import {
  FakeRequestError,
  FakeRequestTransport,
  RequestCancelledError,
} from "./fake-request-transport.js";
import { FAKE_TEST_SECRET } from "./fixtures.js";

const request = (
  signal: RequestSpec["signal"],
): RequestSpec => ({
  url: "https://fixture.invalid/translate",
  method: "POST",
  headers: {
    authorization: `Bearer ${FAKE_TEST_SECRET}`,
  },
  body: "fixture",
  signal,
});

describe("manual clock and cancellation", () => {
  it("advances deterministically and rejects backwards or invalid input", () => {
    const clock = new ManualClock(100);
    expect(clock.now()).toBe(100);
    expect(clock.advance(25)).toBe(125);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(1.5)).toThrow(RangeError);
  });

  it("notifies cancellation subscribers once and cleans them up", () => {
    const source = new ManualCancellationSource();
    const seen: string[] = [];
    const unsubscribe = source.signal.subscribe((reason) => seen.push(reason));
    expect(source.listenerCount).toBe(1);

    unsubscribe();
    expect(source.listenerCount).toBe(0);
    source.signal.subscribe((reason) => seen.push(reason));
    source.cancel("hidden");
    source.cancel("navigated");

    expect(source.signal.isCancelled).toBe(true);
    expect(source.signal.reason).toBe("hidden");
    expect(source.listenerCount).toBe(0);
    expect(seen).toEqual(["hidden"]);

    const late: string[] = [];
    source.signal.subscribe((reason) => late.push(reason));
    expect(late).toEqual(["hidden"]);
  });
});

describe("fake storage and deterministic sources", () => {
  it("performs CRUD and isolates stored values from caller mutation", async () => {
    const store = new MemoryKeyValueStore();
    const value = { nested: { count: 1 } };
    await store.set("settings", value);
    value.nested.count = 2;

    const firstRead = await store.get<typeof value>("settings");
    expect(firstRead).toEqual({ nested: { count: 1 } });
    if (firstRead) {
      firstRead.nested.count = 99;
    }
    expect(await store.get<typeof value>("settings")).toEqual({
      nested: { count: 1 },
    });
    expect(store.keys()).toEqual(["settings"]);

    await store.delete("settings");
    expect(await store.get("settings")).toBeUndefined();
  });

  it("emits deterministic IDs and bounded random values", () => {
    const ids = new SequenceIdGenerator("fixture");
    expect(ids.next()).toBe("fixture-1");
    expect(ids.next("request")).toBe("request-2");
    ids.reset();
    expect(ids.next()).toBe("fixture-1");

    const random = new SequenceRandomSource([0, 0.25, 0.999]);
    expect(random.nextUnit()).toBe(0);
    expect(random.nextUnit()).toBe(0.25);
    expect(random.nextUnit()).toBe(0.999);
    expect(() => random.nextUnit()).toThrow(RangeError);
    expect(() => new SequenceRandomSource([1])).toThrow(RangeError);
  });
});

describe("fake request transport", () => {
  it("returns queued responses and errors without network access", async () => {
    const transport = new FakeRequestTransport();
    const source = new ManualCancellationSource();
    transport.enqueueResponse({
      status: 200,
      headers: {},
      bodyText: "ok",
    });
    const response = await transport.send(request(source.signal));
    expect(response.bodyText).toBe("ok");
    expect(transport.requests).toHaveLength(1);

    transport.enqueueError(new FakeRequestError("FIXTURE_FAILURE"));
    await expect(transport.send(request(source.signal))).rejects.toBeInstanceOf(
      FakeRequestError,
    );
  });

  it("cancels in-flight work, removes listeners, and ignores late completion", async () => {
    const transport = new FakeRequestTransport();
    const source = new ManualCancellationSource();
    const deferred = transport.enqueueDeferred();
    const pending = transport.send(request(source.signal));
    expect(source.listenerCount).toBe(1);

    source.cancel("navigated");
    await expect(pending).rejects.toBeInstanceOf(RequestCancelledError);
    expect(source.listenerCount).toBe(0);

    deferred.resolve({
      status: 200,
      headers: {},
      bodyText: "late",
    });
    await Promise.resolve();
    expect(source.listenerCount).toBe(0);
  });
});
