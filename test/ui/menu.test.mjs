import test from "node:test";
import assert from "node:assert/strict";

import { MenuButton, createIdFactory } from "../../src/ui/index.mjs";
import { FakeDocument, dispatch } from "./fake-dom.mjs";

function createMenu(document, selected = []) {
  const ids = createIdFactory("menu");
  return new MenuButton({
    document,
    id: "actions",
    label: "Actions",
    menuLabel: "Article actions",
    idFactory: ids,
    items: [
      { label: "First", onSelect: () => selected.push("first") },
      { label: "Disabled", disabled: true, onSelect: () => selected.push("disabled") },
      { label: "Last", onSelect: () => selected.push("last") }
    ]
  });
}

test("menu opens from the trigger, exposes ARIA state and roves native buttons", () => {
  const document = new FakeDocument();
  const selected = [];
  const menu = createMenu(document, selected);
  document.body.append(menu.root);

  assert.equal(menu.trigger.tagName, "BUTTON");
  assert.equal(menu.trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(menu.trigger.getAttribute("aria-expanded"), "false");
  assert.equal(menu.trigger.getAttribute("aria-controls"), menu.menu.getAttribute("id"));
  assert.equal(menu.menu.getAttribute("role"), "menu");
  assert.equal(menu.menu.getAttribute("aria-label"), "Article actions");
  assert.equal(menu.menu.hidden, true);
  assert.equal(menu.menu.children.length, 3);
  assert.ok(menu.items.every((item) => item.button.tagName === "BUTTON" && item.button.getAttribute("role") === "menuitem"));

  const openEvent = dispatch(menu.trigger, "keydown", { key: "ArrowDown" });
  assert.equal(openEvent.defaultPrevented, true);
  assert.equal(menu.isOpen, true);
  assert.equal(menu.menu.hidden, false);
  assert.equal(menu.trigger.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, menu.items[0].button);

  dispatch(menu.items[0].button, "keydown", { key: "ArrowDown" });
  assert.equal(document.activeElement, menu.items[2].button, "disabled items are skipped");
  dispatch(menu.items[2].button, "keydown", { key: "ArrowDown" });
  assert.equal(document.activeElement, menu.items[0].button, "navigation wraps");
  dispatch(menu.items[0].button, "keydown", { key: "End" });
  assert.equal(document.activeElement, menu.items[2].button);
  dispatch(menu.items[2].button, "keydown", { key: "Home" });
  assert.equal(document.activeElement, menu.items[0].button);
});

test("menu activation, Escape and Tab close with predictable focus behavior", () => {
  const document = new FakeDocument();
  const selected = [];
  const menu = createMenu(document, selected);
  document.body.append(menu.root);

  dispatch(menu.trigger, "click");
  dispatch(menu.items[2].button, "click");
  assert.deepEqual(selected, ["last"]);
  assert.equal(menu.isOpen, false);
  assert.equal(menu.trigger.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, menu.trigger);

  dispatch(menu.trigger, "keydown", { key: "ArrowUp" });
  assert.equal(document.activeElement, menu.items[2].button);
  const escape = dispatch(menu.items[2].button, "keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(menu.isOpen, false);
  assert.equal(document.activeElement, menu.trigger);

  dispatch(menu.trigger, "click");
  const tab = dispatch(menu.items[0].button, "keydown", { key: "Tab" });
  assert.equal(tab.defaultPrevented, false);
  assert.equal(menu.isOpen, false);
});

test("outside pointer activation closes the menu without stealing focus", () => {
  const document = new FakeDocument();
  const menu = createMenu(document);
  document.body.append(menu.root);
  dispatch(menu.trigger, "click");

  dispatch(document.body, "pointerdown", { target: document.body });
  assert.equal(menu.isOpen, false);
  assert.notEqual(document.activeElement, menu.trigger);
});

test("menu key handlers do not intercept editable controls", () => {
  const document = new FakeDocument();
  const menu = createMenu(document);
  document.body.append(menu.root);
  dispatch(menu.trigger, "click");
  const input = document.createElement("input");
  menu.menu.append(input);
  input.focus();

  const event = dispatch(input, "keydown", { key: "ArrowDown" });
  assert.equal(event.defaultPrevented, false);
  assert.equal(menu.isOpen, true);
  assert.equal(document.activeElement, input);
});

test("destroy removes listeners and extension DOM", () => {
  const document = new FakeDocument();
  const menu = createMenu(document);
  document.body.append(menu.root);
  dispatch(menu.trigger, "click");
  menu.destroy();

  assert.equal(menu.root.parentNode, null);
  assert.equal(menu.trigger.listeners.get("click")?.length ?? 0, 0);
  assert.equal(menu.trigger.listeners.get("keydown")?.length ?? 0, 0);
  assert.equal(document.listeners.get("pointerdown")?.length ?? 0, 0);
});
