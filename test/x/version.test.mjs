import test from "node:test";
import assert from "node:assert/strict";

import {
  BlockIdentityRegistry,
  createXTranslationPolicy,
  legacyEnglishTextPredicate,
  normalizeSourceText,
  sourceContentVersion
} from "../../src/x/index.mjs";

test("source versions normalize whitespace and change with source content", () => {
  assert.equal(normalizeSourceText("  one\n two\tthree  "), "one two three");
  assert.equal(sourceContentVersion("one  two\nthree"), sourceContentVersion(" one two three "));
  assert.notEqual(sourceContentVersion("same length text"), sourceContentVersion("same length TEXT"));
  assert.match(sourceContentVersion("paragraph"), /^text-v1:\d+:[0-9a-f]{16}$/);
});

test("block identity survives text changes and remains stable for the same node", () => {
  const registry = new BlockIdentityRegistry({ prefix: "article" });
  const first = {};
  const second = {};
  const id = registry.idFor(first);
  assert.equal(registry.idFor(first), id);
  assert.notEqual(registry.idFor(second), id);
  assert.equal(registry.release(first), true);
  assert.notEqual(registry.idFor(first), id);
});

test("translation policy requires explicit bounds and accepts an injected classifier", () => {
  assert.throws(
    () => createXTranslationPolicy({ maxSourceLength: 100, maxTranslationLength: 200 }),
    TypeError
  );
  const seen = [];
  const policy = createXTranslationPolicy({
    maxConcurrent: 3,
    maxSourceLength: 100,
    maxTranslationLength: 200,
    shouldTranslate: (text, context) => {
      seen.push({ text, context });
      return text === "translate me";
    }
  });
  assert.equal(policy.maxConcurrent, 3);
  assert.equal(policy.maxSourceLength, 100);
  assert.equal(policy.maxTranslationLength, 200);
  assert.equal(policy.shouldTranslate("translate me", { blockId: "b1" }), true);
  assert.equal(policy.shouldTranslate("other", { blockId: "b2" }), false);
  assert.equal(seen.length, 2);

  assert.equal(legacyEnglishTextPredicate("This is a complete English sentence."), true);
  assert.equal(legacyEnglishTextPredicate("这是一个完整的中文句子，包含足够多的字符。"), false);
  assert.equal(legacyEnglishTextPredicate("Too short"), false);
});
