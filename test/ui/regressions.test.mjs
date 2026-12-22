import test from "node:test";
import assert from "node:assert/strict";

import { directionForLanguage } from "../../src/locales/index.mjs";
import { createTextField } from "../../src/ui/index.mjs";
import { FakeDocument } from "./fake-dom.mjs";

test("script-qualified right-to-left languages receive an RTL direction", () => {
  assert.equal(directionForLanguage("az-Arab"), "rtl");
});

test("default text-field IDs are valid HTML identifiers without ASCII whitespace", () => {
  const document = new FakeDocument();
  const field = createTextField({
    document,
    label: "Endpoint URL"
  });
  const id = field.input.getAttribute("id");

  assert.doesNotMatch(id, /\s/);
  assert.equal(field.label.getAttribute("for"), id);
});
