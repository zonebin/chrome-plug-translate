import test from "node:test";
import assert from "node:assert/strict";

import {
  FakeMutationObserver,
  addBlock,
  createHarness,
  flush,
  markerFor
} from "./helpers.mjs";

test("moving a source block outside the article aborts its job and removes its marker", async () => {
  const harness = createHarness({ blocks: ["Moved paragraph to translate."], maxConcurrent: 1 });
  const { controller, queue, article, document } = harness;
  const block = article.children[0];
  controller.start();
  const call = queue.calls[0];
  const marker = markerFor(document, "x-block-1");

  block.remove();
  document.body.append(block);
  FakeMutationObserver.emit([{
    type: "childList",
    target: article,
    addedNodes: [],
    removedNodes: [block]
  }]);
  await flush();

  assert.equal(call.aborted, true);
  assert.equal(marker.isConnected, false);
  assert.deepEqual(controller.getSnapshot(), []);
});

test("inserting a paragraph before a translation keeps every marker directly after its source", async () => {
  const harness = createHarness({ blocks: ["First paragraph to translate."], maxConcurrent: 2 });
  const { controller, queue, article, document } = harness;
  const first = article.children[0];
  controller.start();
  queue.calls[0].resolve({ text: "First translation" });
  await flush();
  const firstMarker = markerFor(document, "x-block-1");

  const inserted = addBlock(document, article, "Inserted paragraph to translate.");
  inserted.remove();
  article.insertBefore(inserted, firstMarker);
  FakeMutationObserver.emit([{
    type: "childList",
    target: article,
    addedNodes: [inserted],
    removedNodes: []
  }]);
  await flush();
  queue.calls[1].resolve({ text: "Inserted translation" });
  await flush();

  const insertedMarker = markerFor(document, queue.calls[1].request.blockId);
  assert.equal(firstMarker.previousElementSibling === first, true, "first marker moved away from its source");
  assert.equal(insertedMarker.previousElementSibling === inserted, true, "inserted marker is not adjacent to its source");
});

test("reordering translated paragraphs keeps their translation markers attached to the moved block", async () => {
  const harness = createHarness({
    blocks: ["First paragraph to translate.", "Second paragraph to translate."],
    maxConcurrent: 2
  });
  const { controller, queue, article, document } = harness;
  const [first] = article.children;
  controller.start();
  queue.calls[0].resolve({ text: "First translation" });
  queue.calls[1].resolve({ text: "Second translation" });
  await flush();
  const firstMarker = markerFor(document, "x-block-1");

  article.append(first);
  FakeMutationObserver.emit([{
    type: "childList",
    target: article,
    addedNodes: [first],
    removedNodes: [first]
  }]);
  await flush();

  assert.equal(firstMarker.previousElementSibling === first, true, "moved block did not take its marker along");
});
