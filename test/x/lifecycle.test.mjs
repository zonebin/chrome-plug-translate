import test from "node:test";
import assert from "node:assert/strict";

import {
  FakeMutationObserver,
  addBlock,
  createHarness,
  flush,
  markerFor
} from "./helpers.mjs";

test("navigation aborts old jobs, replaces observer ownership and ignores late responses", async () => {
  const harness = createHarness({ blocks: ["Old article paragraph."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  controller.start();
  const oldCall = queue.calls[0];
  const oldMarker = markerFor(document, "x-block-1");

  article.remove();
  const replacement = document.createElement("article");
  replacement.setAttribute("data-testid", "twitterArticleRichTextView");
  document.body.append(replacement);
  addBlock(document, replacement, "New article paragraph.");

  controller.navigate();
  assert.equal(oldCall.aborted, true);
  assert.equal(oldMarker.isConnected, false);
  assert.equal(FakeMutationObserver.activeCount(), 1);
  assert.equal(queue.calls.length, 2);

  oldCall.resolve({ text: "late old article result" });
  await flush();
  assert.equal(document.querySelector('[data-x-translate-state="translated"]'), null);

  queue.calls[1].resolve({ text: "New translation" });
  await flush();
  const newMarker = markerFor(document, queue.calls[1].request.blockId);
  assert.equal(newMarker.querySelector(".x-translate-text").textContent, "New translation");
  assert.equal(newMarker.parentNode, replacement);
});

test("suspend stops observation and work while preserving already completed output", async () => {
  const harness = createHarness({ blocks: ["Paragraph one to translate.", "Paragraph two to translate."], maxConcurrent: 2 });
  const { controller, queue, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "Completed translation" });
  await flush();
  const completedMarker = markerFor(document, "x-block-1");
  const runningCall = queue.calls[1];

  controller.suspend();
  assert.equal(runningCall.aborted, true);
  assert.equal(FakeMutationObserver.activeCount(), 0);
  assert.equal(completedMarker.isConnected, true);
  assert.equal(completedMarker.querySelector(".x-translate-text").textContent, "Completed translation");
  assert.equal(markerFor(document, "x-block-2"), null);
  const calls = queue.calls.length;

  controller.refresh();
  await flush();
  assert.equal(queue.calls.length, calls, "no work can be scheduled while suspended");

  controller.resume();
  assert.equal(FakeMutationObserver.activeCount(), 1);
  assert.equal(queue.calls.length, calls + 1);
  assert.equal(queue.calls.at(-1).request.blockId, "x-block-2");
  queue.calls.at(-1).resolve({ text: "Second translation" });
  await flush();
  assert.equal(markerFor(document, "x-block-1").querySelector(".x-translate-text").textContent, "Completed translation");
  assert.equal(markerFor(document, "x-block-2").querySelector(".x-translate-text").textContent, "Second translation");
});

test("disable and destroy release listeners, jobs and markers without altering host content", async () => {
  const harness = createHarness({ blocks: ["Host paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  controller.start();
  const call = queue.calls[0];

  controller.setSettings({ enabled: false, version: "settings-v2", targetLanguage: "zh" });
  assert.equal(call.aborted, true);
  assert.equal(FakeMutationObserver.activeCount(), 0);
  assert.equal(markerFor(document, "x-block-1"), null);
  assert.equal(article.children[0].textContent, "Host paragraph to translate.");

  controller.setSettings({ enabled: true, version: "settings-v3", targetLanguage: "zh" });
  assert.equal(FakeMutationObserver.activeCount(), 1);
  assert.equal(queue.calls.length, 2);
  queue.calls[1].resolve({ text: "Restored translation" });
  await flush();
  assert.notEqual(markerFor(document, "x-block-1"), null);

  controller.destroy();
  assert.equal(FakeMutationObserver.activeCount(), 0);
  assert.equal(markerFor(document, "x-block-1"), null);
  assert.equal(article.isConnected, true);
  assert.equal(article.children[0].textContent, "Host paragraph to translate.");
  assert.equal(controller.started, false);
  assert.equal(controller.destroyed, true);
});

test("missing article is isolated and can be recovered by an explicit refresh", async () => {
  FakeMutationObserver.reset();
  const harness = createHarness();
  harness.document.body.remove();
  harness.controller.start();
  assert.equal(FakeMutationObserver.activeCount(), 0);
  assert.equal(harness.diagnostics.at(-1).code, "X_ARTICLE_NOT_FOUND");

  harness.document.documentElement.append(harness.document.body);
  addBlock(harness.document, harness.article, "Article appeared later.");
  harness.controller.refresh();
  assert.equal(FakeMutationObserver.activeCount(), 1);
  assert.equal(harness.queue.calls.length, 1);
});
