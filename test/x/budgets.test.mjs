import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_X_BUDGETS,
  createXTranslationPolicy
} from "../../src/x/index.mjs";
import { createHarness, flush, markerFor } from "./helpers.mjs";

test("policy supplies default bounded budgets and validates overrides", () => {
  const defaults = createXTranslationPolicy({
    maxConcurrent: 2,
    maxSourceLength: 500,
    maxTranslationLength: 1000
  });
  assert.equal(defaults.maxRecords, DEFAULT_X_BUDGETS.maxRecords);
  assert.equal(defaults.maxQueueSize, DEFAULT_X_BUDGETS.maxQueueSize);
  assert.equal(defaults.maxStateBytes, DEFAULT_X_BUDGETS.maxStateBytes);
  assert.equal(defaults.overflowBehavior, "skip");

  assert.throws(
    () => createXTranslationPolicy({
      maxConcurrent: 2,
      maxSourceLength: 500,
      maxTranslationLength: 1000,
      maxRecords: 0
    }),
    TypeError
  );
  assert.throws(
    () => createXTranslationPolicy({
      maxConcurrent: 2,
      maxSourceLength: 500,
      maxTranslationLength: 1000,
      maxQueueSize: -1
    }),
    TypeError
  );
  assert.throws(
    () => createXTranslationPolicy({
      maxConcurrent: 2,
      maxSourceLength: 500,
      maxTranslationLength: 1000,
      maxStateBytes: 1.5
    }),
    TypeError
  );
  assert.throws(
    () => createXTranslationPolicy({
      maxConcurrent: 2,
      maxSourceLength: 500,
      maxTranslationLength: 1000,
      overflowBehavior: "drop-all"
    }),
    TypeError
  );
});

test("skip overflow keeps records and queue bounded on large paragraph counts", async () => {
  const blocks = Array.from({ length: 100 }, (_, i) => `Paragraph number ${i + 1} to translate.`);
  const harness = createHarness({
    blocks,
    maxConcurrent: 2,
    maxRecords: 10,
    maxQueueSize: 6,
    overflowBehavior: "skip"
  });
  const { controller, queue, diagnostics } = harness;
  controller.start();

  const budget = controller.getBudgetState();
  assert.equal(budget.records, 6);
  assert.equal(budget.queue, 4);
  assert.equal(queue.calls.length, 2);
  assert.ok(diagnostics.some((event) => event.code === "X_BUDGET_EXCEEDED" && event.reason === "queue-limit"));

  for (let i = 0; i < queue.calls.length; i += 1) {
    queue.calls[i].resolve({ text: `Translated ${i + 1}` });
    await flush();
  }
  assert.equal(controller.getSnapshot().length, 6);
  assert.equal(queue.calls.length, 6);
  assert.equal(controller.getBudgetState().queue, 0);
});

test("skip overflow enforces maxRecords even when queue budget is larger", () => {
  const blocks = Array.from({ length: 40 }, (_, i) => `Record bounded paragraph ${i + 1}.`);
  const harness = createHarness({
    blocks,
    maxConcurrent: 2,
    maxRecords: 5,
    maxQueueSize: 50,
    overflowBehavior: "skip"
  });
  const { controller, diagnostics } = harness;
  controller.start();

  const budget = controller.getBudgetState();
  assert.equal(budget.records, 5);
  assert.equal(budget.queue, 3);
  assert.ok(diagnostics.some((event) => event.code === "X_BUDGET_EXCEEDED" && event.reason === "record-limit"));
});

test("evict-oldest overflow keeps newest records bounded and aborts evicted work", async () => {
  const blocks = Array.from({ length: 25 }, (_, i) => `Evictable paragraph ${i + 1}.`);
  const harness = createHarness({
    blocks,
    maxConcurrent: 2,
    maxRecords: 5,
    maxQueueSize: 5,
    overflowBehavior: "evict-oldest"
  });
  const { controller, queue, diagnostics, document } = harness;
  controller.start();

  assert.equal(controller.getBudgetState().records, 5);
  assert.equal(controller.getBudgetState().queue, 3);
  assert.deepEqual(
    controller.getSnapshot().map((entry) => entry.blockId),
    ["x-block-21", "x-block-22", "x-block-23", "x-block-24", "x-block-25"]
  );
  assert.ok(diagnostics.some((event) => event.code === "X_BUDGET_EVICTED"));

  for (let i = 0; i < queue.calls.length; i += 1) {
    queue.calls[i].resolve({ text: `T${i + 1}` });
    await flush();
  }
  assert.equal(markerFor(document, "x-block-1"), null);
  assert.equal(markerFor(document, "x-block-25").getAttribute("data-x-translate-state"), "translated");

  controller.destroy();
  assert.equal(controller.getBudgetState().bytes, 0);
  assert.equal(controller.getBudgetState().records, 0);
  assert.equal(controller.getBudgetState().queue, 0);
});

test("byte budget bounds retained UTF-8 state across source and translated text", async () => {
  const harness = createHarness({
    blocks: ["First block text.", "Second block text."],
    maxConcurrent: 1,
    maxRecords: 10,
    maxQueueSize: 10,
    maxStateBytes: 50,
    overflowBehavior: "skip"
  });
  const { controller, queue, diagnostics } = harness;
  controller.start();

  assert.ok(controller.getBudgetState().bytes <= 50);
  const firstCall = queue.calls[0];
  // 20 CJK characters = 60 UTF-8 bytes, exceeding the 50-byte budget.
  firstCall.resolve({ text: "中".repeat(20) });
  await flush();

  assert.equal(controller.getSnapshot()[0].errorCode, "STATE_BUDGET_EXCEEDED");
  assert.equal(controller.getSnapshot()[0].translatedText, "");
  assert.ok(controller.getBudgetState().bytes <= 50);
  assert.ok(diagnostics.some((event) => event.code === "X_BUDGET_EXCEEDED" && event.reason === "byte-limit"));
});
