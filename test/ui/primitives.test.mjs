import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  QuietRegion,
  StatusRegion,
  createButton,
  createIdFactory,
  createSelectField,
  createTextField,
  setButtonState
} from "../../src/ui/index.mjs";
import { FakeDocument, dispatch } from "./fake-dom.mjs";

test("buttons use native semantics and expose toggle state without markup injection", () => {
  const document = new FakeDocument();
  let clicks = 0;
  const payload = "<b>literal</b>";
  const button = createButton({
    document,
    label: payload,
    accessibleName: "Toggle literal",
    pressed: false,
    onClick: () => {
      clicks += 1;
    }
  });
  document.body.append(button);

  assert.equal(button.tagName, "BUTTON");
  assert.equal(button.getAttribute("type"), "button");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(button.getAttribute("aria-label"), "Toggle literal");
  assert.equal(button.textContent, payload);
  assert.equal(button.children.length, 0);

  dispatch(button, "click");
  assert.equal(clicks, 1);
  setButtonState(button, { pressed: true, disabled: true, label: "Updated" });
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Updated");
});

test("form primitives provide names, descriptions, invalid state and native controls", () => {
  const document = new FakeDocument();
  const textField = createTextField({
    document,
    id: "endpoint",
    label: "Endpoint",
    hint: "HTTPS URL",
    required: true
  });
  document.body.append(textField.root);

  assert.equal(textField.label.getAttribute("for"), "endpoint");
  assert.equal(textField.input.tagName, "INPUT");
  assert.equal(textField.input.getAttribute("id"), "endpoint");
  assert.equal(textField.input.getAttribute("aria-describedby"), "endpoint-hint");
  assert.equal(textField.input.getAttribute("required"), "");

  textField.setError("Enter a valid URL");
  assert.equal(textField.error.hidden, false);
  assert.equal(textField.error.getAttribute("role"), "alert");
  assert.equal(textField.input.getAttribute("aria-invalid"), "true");
  assert.match(textField.input.getAttribute("aria-describedby"), /endpoint-hint/);
  assert.match(textField.input.getAttribute("aria-describedby"), /endpoint-error/);

  textField.setError("");
  assert.equal(textField.error.hidden, true);
  assert.equal(textField.input.getAttribute("aria-invalid"), "false");
  assert.equal(textField.input.getAttribute("aria-describedby"), "endpoint-hint");

  const selectField = createSelectField({
    document,
    id: "language",
    label: "Target language",
    value: "zh",
    options: [
      { value: "en", label: "English" },
      { value: "zh", label: "Chinese" }
    ]
  });
  document.body.append(selectField.root);
  assert.equal(selectField.label.getAttribute("for"), "language");
  assert.equal(selectField.select.tagName, "SELECT");
  assert.equal(selectField.select.value, "zh");
  assert.equal(selectField.select.children.length, 2);
});

test("live status deduplicates announcements while caption updates stay non-live", () => {
  const document = new FakeDocument();
  const status = new StatusRegion(document, { politeness: "polite" });
  assert.equal(status.element.getAttribute("role"), "status");
  assert.equal(status.element.getAttribute("aria-live"), "polite");
  assert.equal(status.element.getAttribute("aria-atomic"), "true");
  assert.equal(status.update("Saved"), true);
  assert.equal(status.update("Saved"), false);
  assert.equal(status.element.childNodes.length, 1);
  assert.equal(status.update("Failed"), true);
  assert.equal(status.element.textContent, "Failed");

  const captions = new QuietRegion(document);
  assert.equal(captions.element.hasAttribute("role"), false);
  assert.equal(captions.element.hasAttribute("aria-live"), false);
  captions.update("first caption");
  captions.update("second caption");
  assert.equal(captions.element.textContent, "second caption");
});

test("shared styling defines visible focus, color fallback, wrapping and reduced motion", async () => {
  const css = await readFile(new URL("../../src/ui/primitives.css", import.meta.url), "utf8");
  assert.match(css, /\.ext-ui:focus-visible\s*\{[^}]*outline:\s*2px solid/s);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(css, /@media \(prefers-contrast: more\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /animation:\s*none/);
  assert.match(css, /transition:\s*none/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /min-inline-size:\s*0/);
  assert.match(css, /\.ext-menu\s*\{[^}]*position:\s*absolute/s);
  assert.doesNotMatch(css, /(?:^|\s)(?:min-)?width:\s*\d+px/s);
});

test("id factory produces deterministic, safe unique IDs", () => {
  const nextId = createIdFactory("x:surface");
  assert.equal(nextId(), "xsurface-1");
  assert.equal(nextId(), "xsurface-2");
  assert.equal(createIdFactory("...")(), "ext-1");
});

test("default field IDs are slugified, valid and unique across repeated labels", () => {
  const document = new FakeDocument();
  const textA = createTextField({ document, label: "Endpoint URL", hint: "First hint" });
  const textB = createTextField({ document, label: "Endpoint URL", hint: "Second hint" });
  const textC = createTextField({ document, label: "  API / Key!  " });
  const textD = createTextField({ document, label: "中文标签" });
  const selectA = createSelectField({
    document,
    label: "Target Language",
    hint: "Choose language",
    options: [{ value: "en", label: "English" }]
  });
  const selectB = createSelectField({
    document,
    label: "Target Language",
    options: [{ value: "zh", label: "Chinese" }]
  });

  const explicit = createTextField({
    document,
    id: "custom-input-1",
    label: "Custom"
  });
  const colliding = createTextField({
    document,
    label: "Custom"
  });

  const controls = [
    textA.input,
    textB.input,
    textC.input,
    textD.input,
    selectA.select,
    selectB.select,
    explicit.input,
    colliding.input
  ];
  const ids = controls.map((control) => control.getAttribute("id"));
  assert.equal(new Set(ids).size, ids.length, "generated and explicit IDs must be unique");
  for (const id of ids) {
    assert.match(id, /^[a-z][a-z0-9_-]*$/);
  }
  assert.equal(textA.label.getAttribute("for"), textA.input.getAttribute("id"));
  assert.equal(textB.label.getAttribute("for"), textB.input.getAttribute("id"));
  assert.equal(textA.input.getAttribute("aria-describedby"), textA.hint.getAttribute("id"));
  assert.equal(textB.input.getAttribute("aria-describedby"), textB.hint.getAttribute("id"));
  assert.equal(selectA.label.getAttribute("for"), selectA.select.getAttribute("id"));
  assert.equal(selectB.label.getAttribute("for"), selectB.select.getAttribute("id"));
  assert.equal(selectA.select.getAttribute("aria-describedby"), selectA.hint.getAttribute("id"));
  assert.notEqual(textA.hint.getAttribute("id"), textB.hint.getAttribute("id"));
  assert.notEqual(explicit.input.getAttribute("id"), colliding.input.getAttribute("id"));
});
