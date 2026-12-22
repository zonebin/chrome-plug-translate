import { appendText, createElement } from "./dom.mjs";
import { createButton } from "./primitives.mjs";

function isEditableTarget(target) {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

function enabledItems(items) {
  return items.filter((item) => !item.disabled && !item.button.disabled);
}

export class MenuButton {
  constructor({
    document,
    id,
    label,
    menuLabel,
    items = [],
    idFactory = () => `${id || "menu"}-item`,
    onOpenChange
  }) {
    if (!document || typeof document.createElement !== "function") {
      throw new TypeError("A document is required");
    }
    this.document = document;
    this.label = label;
    this.menuLabel = menuLabel ?? label;
    this.idFactory = idFactory;
    this.onOpenChange = onOpenChange;
    this.isOpen = false;
    this.activeIndex = -1;
    this.cleanup = [];

    this.root = createElement(document, "div", {
      className: "ext-ui ext-menu-root",
      attributes: { "data-ext-menu-root": "true" }
    });
    this.triggerId = id || this.idFactory();
    this.menuId = `${this.triggerId}-menu`;
    this.trigger = createButton({
      document,
      id: this.triggerId,
      label,
      className: "ext-menu-trigger"
    });
    this.trigger.setAttribute("aria-haspopup", "menu");
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.setAttribute("aria-controls", this.menuId);

    this.menu = createElement(document, "div", {
      className: "ext-ui ext-menu",
      attributes: {
        id: this.menuId,
        role: "menu",
        "aria-label": this.menuLabel
      }
    });
    this.menu.hidden = true;
    this.items = items.map((item, index) => this.#createItem(item, index));
    for (const item of this.items) this.menu.append(item.button);
    this.root.append(this.trigger, this.menu);

    this.#listen(this.trigger, "keydown", (event) => this.#onTriggerKeyDown(event));
    this.#listen(this.trigger, "click", () => {
      if (this.isOpen) this.close();
      else this.open();
    });
    this.#listen(this.menu, "keydown", (event) => this.#onMenuKeyDown(event));
    this.#listen(this.menu, "click", (event) => this.#onMenuClick(event));

    if (document.addEventListener) {
      this.#listen(document, "pointerdown", (event) => this.#onDocumentPointerDown(event));
    }
  }

  #createItem(item, index) {
    const button = createButton({
      document: this.document,
      id: this.idFactory(),
      label: item.label,
      disabled: Boolean(item.disabled),
      className: "ext-menu-item"
    });
    button.setAttribute("role", "menuitem");
    button.setAttribute("tabindex", "-1");
    return { ...item, button, index };
  }

  #listen(target, type, listener) {
    target.addEventListener(type, listener);
    this.cleanup.push(() => target.removeEventListener(type, listener));
  }

  #onTriggerKeyDown(event) {
    if (isEditableTarget(event.target)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.open({ focus: event.key === "ArrowDown" ? "first" : "last" });
    }
  }

  #onDocumentPointerDown(event) {
    if (!this.isOpen) return;
    if (typeof this.root.contains === "function" && this.root.contains(event.target)) return;
    this.close({ restoreFocus: false });
  }

  #onMenuKeyDown(event) {
    if (isEditableTarget(event.target)) return;
    const available = enabledItems(this.items);
    if (!available.length) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.close();
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.key === "Tab") {
      this.close({ restoreFocus: false });
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      this.#focusItem(event.key === "Home" ? available[0] : available.at(-1));
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const current = available.findIndex((item) => item.button === event.target);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = current < 0
        ? 0
        : (current + delta + available.length) % available.length;
      this.#focusItem(available[nextIndex]);
    }
  }

  #onMenuClick(event) {
    if (isEditableTarget(event.target)) return;
    const button = event.target.closest?.("[role='menuitem']");
    if (!button) {
      this.close({ restoreFocus: false });
      return;
    }
    const item = this.items.find((candidate) => candidate.button === button);
    if (!item || item.disabled || item.button.disabled) return;
    item.onSelect?.();
    this.close();
  }

  #focusItem(item) {
    if (!item || item.disabled || item.button.disabled) return;
    this.activeIndex = item.index;
    item.button.focus();
  }

  open(options = {}) {
    if (this.isOpen) return;
    this.isOpen = true;
    this.menu.hidden = false;
    this.trigger.setAttribute("aria-expanded", "true");
    const available = enabledItems(this.items);
    const target = options.focus === "last" ? available.at(-1) : available[0];
    if (target) this.#focusItem(target);
    this.onOpenChange?.(true);
  }

  close(options = {}) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.menu.hidden = true;
    this.trigger.setAttribute("aria-expanded", "false");
    const focusWasInside = typeof this.menu.contains === "function" && this.menu.contains(this.document.activeElement);
    this.activeIndex = -1;
    if (options.restoreFocus !== false && focusWasInside) this.trigger.focus();
    this.onOpenChange?.(false);
  }

  destroy() {
    this.close({ restoreFocus: false });
    for (const cleanup of this.cleanup.splice(0).reverse()) cleanup();
    if (typeof this.root.remove === "function") this.root.remove();
  }
}
