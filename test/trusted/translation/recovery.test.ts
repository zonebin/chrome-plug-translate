import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "../../../src/trusted/providers/index.js";
import {
  TranslationJobExecutor,
  TranslationRecoveryController,
} from "../../../src/trusted/translation/index.js";
import type {
  TranslationExecutionPolicy,
} from "../../../src/trusted/translation/index.js";
import {
  FAKE_KEY,
  FakeCredentials,
  FakeRequestTransport,
  ManualClock,
  ManualTimer,
  createFakeProvider,
  flush,
  makeJob,
  makePolicy,
  response,
} from "./helpers.js";

const setup = () => {
  const clock = new ManualClock(1_000);
  const timer = new ManualTimer(clock);
  const transport = new FakeRequestTransport();
  const registry = new ProviderRegistry([createFakeProvider()]);
  const executor = new TranslationJobExecutor({
    clock,
    timer,
    transport,
    registry,
    credentials: new FakeCredentials({ echo: FAKE_KEY }),
  });
  const recovery = new TranslationRecoveryController(executor, timer);
  return { clock, timer, transport, executor, recovery };
};

const neverRetry = (
  overrides: Parameters<typeof makePolicy>[0] = {},
): TranslationExecutionPolicy =>
  makePolicy({ ...overrides, retry: { mode: "never" } });

const failOnce = async (
  executor: TranslationJobExecutor,
  transport: FakeRequestTransport,
  policy: TranslationExecutionPolicy,
) => {
  transport.enqueueResponse(response("unavailable", 503));
  const job = makeJob();
  const result = await executor.execute(job, policy);
  expect(result.status).toBe("failed");
  if (result.status !== "failed") {
    throw new Error("Expected a failed translation result.");
  }
  return { job, failure: result.error };
};

describe("manual recovery", () => {
  it("waits for an explicit retry and clears the record on success", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry();
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });

    expect(recovery.pendingJobIds()).toEqual(["job-1"]);
    expect(await recovery.notify("online")).toEqual([]);
    expect(transport.requests).toHaveLength(1);

    transport.enqueueResponse(response("manual retry worked"));
    const result = await recovery.recover("job-1");
    expect(result?.status).toBe("translated");
    expect(transport.requests).toHaveLength(2);
    expect(recovery.pendingJobIds()).toEqual([]);
    expect(await recovery.recover("job-1")).toBeNull();
  });

  it("allows manual retry after an authentication failure", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry();
    transport.enqueueResponse(response("bad key", 401));
    const job = makeJob();
    const result = await executor.execute(job, policy);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    recovery.recordFailure({ job, policy, failure: result.error });

    transport.enqueueResponse(response("after fixing key"));
    const retried = await recovery.recover("job-1");
    expect(retried?.status).toBe("translated");
    expect(transport.requests).toHaveLength(2);
  });
});

describe("automatic recovery policies", () => {
  it("recovers transient failures only for the configured trigger", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "online" },
    });
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });

    expect(await recovery.notify("settings-change")).toEqual([]);
    expect(transport.requests).toHaveLength(1);

    transport.enqueueResponse(response("online again"));
    const runs = await recovery.notify("online");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.jobId).toBe("job-1");
    expect(runs[0]?.result.status).toBe("translated");
    expect(transport.requests).toHaveLength(2);
    expect(recovery.pendingJobIds()).toEqual([]);
  });

  it("does not automatically recover deterministic authentication failures", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "online" },
    });
    transport.enqueueResponse(response("bad key", 401));
    const job = makeJob();
    const result = await executor.execute(job, policy);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    recovery.recordFailure({ job, policy, failure: result.error });

    expect(await recovery.notify("online")).toEqual([]);
    expect(transport.requests).toHaveLength(1);
    expect(recovery.pendingJobIds()).toEqual(["job-1"]);
  });

  it("recovers once on the configured timer and does not loop on repeated failure", async () => {
    const { executor, transport, timer, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "timer", delayMs: 500 },
    });
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });
    expect(timer.pendingCount).toBe(1);

    timer.advance(499);
    await flush();
    expect(transport.requests).toHaveLength(1);

    transport.enqueueResponse(response("still unavailable", 503));
    timer.advance(1);
    await flush();
    expect(transport.requests).toHaveLength(2);
    expect(recovery.pendingJobIds()).toEqual(["job-1"]);
    expect(timer.pendingCount).toBe(0);

    timer.advance(10_000);
    await flush();
    expect(transport.requests).toHaveLength(2);
  });

  it("recovers unknown or offline failures when the trigger fires", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "online" },
    });
    transport.enqueueError(
      Object.assign(new Error("offline"), { code: "NETWORK_OFFLINE" }),
    );
    const job = makeJob();
    const result = await executor.execute(job, policy);
    expect(result.status).toBe("failed");
    if (result.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error.category).toBe("unknown");
    recovery.recordFailure({ job, policy, failure: result.error });

    transport.enqueueResponse(response("back online"));
    const runs = await recovery.notify("online");
    expect(runs[0]?.result.status).toBe("translated");
    expect(transport.requests).toHaveLength(2);
  });
});

describe("recovery lifecycle", () => {
  it("replaces and cancels pending timers without leaking records", async () => {
    const { executor, transport, timer, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "timer", delayMs: 500 },
    });
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });
    recovery.recordFailure({ job, policy, failure });
    expect(timer.pendingCount).toBe(1);
    expect(recovery.pendingJobIds()).toEqual(["job-1"]);

    expect(recovery.cancel("job-1")).toBe(true);
    expect(timer.pendingCount).toBe(0);
    expect(recovery.pendingJobIds()).toEqual([]);
    expect(recovery.cancel("job-1")).toBe(false);

    recovery.recordFailure({ job, policy, failure });
    expect(timer.pendingCount).toBe(1);
    recovery.dispose();
    expect(timer.pendingCount).toBe(0);
    expect(recovery.pendingJobIds()).toEqual([]);
  });

  it("aborts an in-flight recovery on cancel() and ignores late responses", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "online" },
    });
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });

    const deferred = transport.enqueueDeferred();
    const recoveryPromise = recovery.recover("job-1");
    await flush();
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1]?.signal.isCancelled).toBe(false);

    expect(recovery.cancel("job-1")).toBe(true);
    expect(transport.requests[1]?.signal.isCancelled).toBe(true);
    expect(recovery.cancel("job-1")).toBe(false);

    deferred.resolve(response("late translation"));
    const result = await recoveryPromise;
    expect(result).toBeNull();
    expect(recovery.pendingJobIds()).toEqual([]);
  });

  it("aborts in-flight recoveries on dispose() and prevents late re-recording", async () => {
    const { executor, transport, recovery } = setup();
    const policy = neverRetry({
      recovery: { mode: "automatic", trigger: "online" },
    });
    const { job, failure } = await failOnce(executor, transport, policy);
    recovery.recordFailure({ job, policy, failure });

    const deferred = transport.enqueueDeferred();
    const recoveryPromise = recovery.recover("job-1");
    await flush();
    expect(transport.requests).toHaveLength(2);

    recovery.dispose();
    expect(transport.requests[1]?.signal.isCancelled).toBe(true);

    deferred.resolve(response("still unavailable", 503));
    const result = await recoveryPromise;
    expect(result).toBeNull();
    expect(recovery.pendingJobIds()).toEqual([]);
  });
});
