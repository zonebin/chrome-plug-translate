import test from "node:test";
import assert from "node:assert/strict";

import { FakeMutationObserver } from "./helpers.mjs";
import {
  click,
  createHarness,
  emitTextChange,
  flush,
  markerFor
} from "./helpers.mjs";

test("out-of-order results render only for their own blocks with target language isolation", async () => {
  const harness = createHarness({
    blocks: ["First paragraph to translate.", "Second paragraph to translate."],
    maxConcurrent: 2,
    targetLanguage: "ar"
  });
  const { controller, queue, document, article } = harness;
  controller.start();

  const blocks = article.children;
  const firstId = "x-block-1";
  const secondId = "x-block-2";
  assert.equal(queue.calls.length, 2);
  queue.calls[1].resolve({ text: "الترجمة الثانية" });
  await flush();

  const secondMarker = markerFor(document, secondId);
  assert.equal(secondMarker.getAttribute("data-x-translate-state"), "translated");
  assert.equal(secondMarker.querySelector(".x-translate-text").textContent, "الترجمة الثانية");
  assert.equal(markerFor(document, firstId).getAttribute("data-x-translate-state"), "running");

  queue.calls[0].resolve({ text: "الترجمة الأولى" });
  await flush();
  const firstMarker = markerFor(document, firstId);
  assert.equal(firstMarker.getAttribute("data-x-translate-state"), "translated");
  assert.equal(firstMarker.querySelector(".x-translate-text").textContent, "الترجمة الأولى");
  assert.equal(firstMarker.querySelector(".x-translate-text").getAttribute("lang"), "ar");
  assert.equal(firstMarker.querySelector(".x-translate-text").getAttribute("dir"), "rtl");
  assert.equal(firstMarker.querySelector(".x-translate-failure").getAttribute("lang"), "en");
  assert.equal(firstMarker.querySelector(".x-translate-failure").getAttribute("dir"), "ltr");
  assert.equal(firstMarker.getAttribute("data-x-translate-source"), queue.calls[0].request.sourceVersion);
  assert.equal(firstMarker.getAttribute("data-x-translate-settings"), "settings-v1");
  assert.equal(firstMarker.parentNode, article);
  assert.equal(firstMarker.previousElementSibling, blocks[0]);
});

test("server text containing script, event attributes and links stays a text node", async () => {
  const source = '<script>window.sourceExecuted=1</script> A source paragraph with unsafe markup.';
  const payload = '<img src=x onerror="window.pwned=1"><a href="javascript:alert(1)">link</a><style>body{display:none}</style>';
  const harness = createHarness({ blocks: [source], maxConcurrent: 1 });
  const { controller, queue, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: payload });
  await flush();

  const marker = markerFor(document, "x-block-1");
  const textElement = marker.querySelector(".x-translate-text");
  assert.equal(textElement.textContent, payload);
  assert.equal(textElement.childNodes.length, 1);
  assert.equal(textElement.childNodes[0].nodeType, 3);
  assert.equal(marker.querySelectorAll("img, a, style, script").length, 0);
  assert.equal(typeof globalThis.window?.pwned, "undefined");
});

test("changed content aborts old work, persists failure, and retries only with the matching version", async () => {
  const harness = createHarness({ blocks: ["Original paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  const block = article.children[0];
  controller.start();
  const originalCall = queue.calls[0];

  block.textContent = "Replacement paragraph to translate.";
  emitTextChange(block);
  await flush();
  assert.equal(originalCall.aborted, true);
  assert.equal(queue.calls.length, 2);

  originalCall.resolve({ text: "obsolete translation" });
  await flush();
  assert.equal(document.querySelector('[data-x-translate-state="translated"]'), null);

  queue.calls[1].reject({ code: "RATE_LIMITED", message: "secret raw provider response" });
  await flush();
  let marker = markerFor(document, "x-block-1");
  assert.equal(marker.getAttribute("data-x-translate-state"), "failed");
  assert.equal(marker.querySelector(".x-translate-failure").textContent, "Rate limited");
  assert.equal(marker.querySelector(".x-translate-retry").hidden, false);
  assert.doesNotMatch(marker.textContent, /secret raw provider response/);
  const failedSnapshot = controller.getSnapshot()[0];
  assert.equal(failedSnapshot.errorCode, "RATE_LIMITED");
  assert.equal(failedSnapshot.sourceVersion, queue.calls[1].request.sourceVersion);

  click(marker.querySelector(".x-translate-retry"));
  assert.equal(queue.calls.length, 3);
  assert.equal(queue.calls[2].request.sourceVersion, failedSnapshot.sourceVersion);
  assert.equal(queue.calls[2].request.settingsVersion, "settings-v1");
  queue.calls[2].resolve({ text: "Replacement translation" });
  await flush();
  marker = markerFor(document, "x-block-1");
  assert.equal(marker.getAttribute("data-x-translate-state"), "translated");
  assert.equal(marker.querySelector(".x-translate-text").textContent, "Replacement translation");
  assert.equal(marker.querySelector(".x-translate-retry").hidden, true);
});

test("manual retry rejects a changed source and does not reuse the old failure", async () => {
  const harness = createHarness({ blocks: ["Stable paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  const block = article.children[0];
  controller.start();
  queue.calls[0].reject({ code: "AUTH_FAILED" });
  await flush();
  const marker = markerFor(document, "x-block-1");
  const oldSourceVersion = queue.calls[0].request.sourceVersion;

  block.textContent = "Changed without observer notification.";
  assert.equal(controller.retry("x-block-1", {
    sourceVersion: oldSourceVersion,
    settingsVersion: "settings-v1"
  }), false);
  await flush();
  assert.equal(queue.calls.length, 2);
  assert.notEqual(queue.calls[1].request.sourceVersion, oldSourceVersion);
  assert.equal(marker.isConnected, false);
});

test("settings version changes cancel old work and late results cannot render", async () => {
  const harness = createHarness({ blocks: ["Paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, document } = harness;
  controller.start();
  const first = queue.calls[0];

  controller.setSettings({ enabled: true, version: "settings-v2", targetLanguage: "ja" });
  assert.equal(first.aborted, true);
  assert.equal(queue.calls.length, 2);
  assert.equal(queue.calls[1].request.settingsVersion, "settings-v2");
  assert.equal(queue.calls[1].request.targetLanguage, "ja");

  first.resolve({ text: "late old translation" });
  await flush();
  assert.equal(document.querySelector('[data-x-translate-state="translated"]'), null);

  queue.calls[1].resolve({ text: "新しい翻訳" });
  await flush();
  const marker = markerFor(document, "x-block-1");
  assert.equal(marker.getAttribute("data-x-translate-settings"), "settings-v2");
  assert.equal(marker.querySelector(".x-translate-text").getAttribute("lang"), "ja");
  assert.equal(controller.getSnapshot()[0].targetLanguage, "ja");
});

test("a settings behavior change cannot reuse the previous settings version", async () => {
  const harness = createHarness({ blocks: ["Paragraph to translate."], maxConcurrent: 1 });
  const { controller } = harness;
  controller.start();
  assert.throws(
    () => controller.setSettings({ enabled: true, version: "settings-v1", targetLanguage: "ja" }),
    /new settings.version/
  );
  assert.throws(
    () => controller.setSettings({ enabled: false, version: "settings-v1", targetLanguage: "zh" }),
    /new settings.version/
  );
  assert.equal(controller.getSnapshot()[0].targetLanguage, "zh");
});

test("mutations invalidate only changed blocks and release deleted blocks", async () => {
  const harness = createHarness({
    blocks: ["First stable paragraph.", "Second stable paragraph."],
    maxConcurrent: 2
  });
  const { controller, queue, article, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "第一段" });
  queue.calls[1].resolve({ text: "第二段" });
  await flush();
  assert.equal(queue.calls.length, 2);
  const firstMarker = markerFor(document, "x-block-1");
  const secondMarker = markerFor(document, "x-block-2");

  article.children[0].textContent = "First changed paragraph.";
  emitTextChange(article.children[0]);
  await flush();
  assert.equal(queue.calls.length, 3);
  assert.equal(queue.calls[2].request.blockId, "x-block-1");
  assert.equal(firstMarker.isConnected, false);
  assert.equal(secondMarker.getAttribute("data-x-translate-state"), "translated");
  queue.calls[2].resolve({ text: "第一段更新" });
  await flush();

  const removed = article.querySelectorAll(".longform-unstyled")[1];
  removed.remove();
  FakeMutationObserver.emit([{ type: "childList", target: article, addedNodes: [], removedNodes: [removed] }]);
  await flush();
  assert.equal(secondMarker.isConnected, false);
  assert.equal(controller.getSnapshot().length, 1);

  const added = document.createElement("div");
  added.className = "longform-unstyled";
  added.textContent = "Third newly added paragraph.";
  article.append(added);
  FakeMutationObserver.emit([{ type: "childList", target: article, addedNodes: [added], removedNodes: [] }]);
  await flush();
  assert.equal(queue.calls.length, 4);
  assert.equal(queue.calls[3].request.blockId, "x-block-3");
});

test("extension-owned DOM mutations are ignored, preventing self-triggered rescans", async () => {
  const harness = createHarness({ blocks: ["Paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "翻译" });
  await flush();
  const marker = markerFor(document, "x-block-1");
  const calls = queue.calls.length;

  FakeMutationObserver.emit([{
    type: "childList",
    target: article,
    addedNodes: [marker],
    removedNodes: []
  }]);
  await flush();
  assert.equal(queue.calls.length, calls);
  assert.equal(marker.getAttribute("data-x-translate-state"), "translated");
});

test("a host re-render that removes an owned marker restores the view without retranslating", async () => {
  const harness = createHarness({ blocks: ["Paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "Cached translation" });
  await flush();
  const firstMarker = markerFor(document, "x-block-1");
  firstMarker.remove();

  FakeMutationObserver.emit([{
    type: "childList",
    target: article,
    addedNodes: [],
    removedNodes: [firstMarker]
  }]);
  await flush();

  assert.equal(queue.calls.length, 1);
  const restored = markerFor(document, "x-block-1");
  assert.notEqual(restored, null);
  assert.notEqual(restored, firstMarker);
  assert.equal(restored.querySelector(".x-translate-text").textContent, "Cached translation");
});

test("concurrency comes from injected policy and oversized sources are skipped", async () => {
  const harness = createHarness({
    blocks: [
      "First paragraph to translate.",
      "Second paragraph to translate.",
      "Third paragraph to translate.",
      "x".repeat(120)
    ],
    maxConcurrent: 1,
    maxSourceLength: 100
  });
  const { controller, queue } = harness;
  controller.start();
  assert.equal(queue.calls.length, 1);
  assert.equal(queue.calls[0].request.blockId, "x-block-1");
  assert.equal(controller.getSnapshot().length, 3);

  queue.calls[0].resolve({ text: "一" });
  await flush();
  assert.equal(queue.calls.length, 2);
  assert.equal(queue.calls[1].request.blockId, "x-block-2");
  queue.calls[1].resolve({ text: "二" });
  await flush();
  assert.equal(queue.calls.length, 3);
  assert.equal(queue.calls[2].request.blockId, "x-block-3");
});

test("invalid response shapes become persistent format failures without automatic retry", async () => {
  const harness = createHarness({
    blocks: ["Paragraph to translate."],
    maxConcurrent: 1,
    maxTranslationLength: 10
  });
  const { controller, queue, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "x".repeat(11) });
  await flush();

  assert.equal(queue.calls.length, 1);
  assert.equal(controller.getSnapshot()[0].errorCode, "RESPONSE_FORMAT_ERROR");
  const marker = markerFor(document, "x-block-1");
  assert.equal(marker.getAttribute("data-x-translate-state"), "failed");
  assert.equal(marker.querySelector(".x-translate-failure").textContent, "Invalid response");
});

test("selector failure is diagnostic and removes only extension-owned output", async () => {
  const harness = createHarness({ blocks: ["Host paragraph remains."], maxConcurrent: 1 });
  const { controller, queue, host, article, diagnostics, document } = harness;
  controller.start();
  queue.calls[0].resolve({ text: "Host translated text." });
  await flush();
  assert.notEqual(markerFor(document, "x-block-1"), null);

  host.queryBlocks = () => ({ ok: false, reason: "block-query-failed" });
  controller.refresh();
  assert.equal(markerFor(document, "x-block-1"), null);
  assert.equal(article.children[0].textContent, "Host paragraph remains.");
  assert.equal(article.isConnected, true);
  assert.equal(FakeMutationObserver.activeCount(), 0);
  assert.deepEqual(diagnostics.at(-1), { code: "X_HOST_UNAVAILABLE", reason: "block-query-failed" });
});

test("renderer failures are isolated and never escape into the host page", async () => {
  const harness = createHarness({ blocks: ["Host text remains untouched."], maxConcurrent: 1 });
  const { controller, queue, renderer, article, diagnostics } = harness;
  renderer.mount = () => {
    throw new Error("host structure changed");
  };
  assert.doesNotThrow(() => controller.start());
  assert.equal(queue.calls.length, 1);
  queue.calls[0].resolve({ text: "Translation without a view" });
  await flush();

  assert.equal(article.children[0].textContent, "Host text remains untouched.");
  assert.equal(article.children.length, 1);
  assert.equal(controller.getSnapshot()[0].state, "translated");
  assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "X_RENDER_FAILED"));
});

test("an invalid container selector is reported without touching host DOM", () => {
  const harness = createHarness({ blocks: ["Host text remains."], maxConcurrent: 1 });
  const { controller, host, article, diagnostics } = harness;
  host.findContainer = () => {
    throw new SyntaxError("invalid selector");
  };
  assert.doesNotThrow(() => controller.start());
  assert.equal(article.children[0].textContent, "Host text remains.");
  assert.equal(article.isConnected, true);
  assert.deepEqual(diagnostics.at(-1), {
    code: "X_HOST_UNAVAILABLE",
    reason: "container-query-failed"
  });
});
