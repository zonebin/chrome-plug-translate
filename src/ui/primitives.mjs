import { appendText, createElement, replaceWithText, setAttributes } from "./dom.mjs";

function requireDocument(document) {
  if (!document || typeof document.createElement !== "function") {
    throw new TypeError("A document is required");
  }
  return document;
}

export function createButton({
  document,
  label,
  onClick,
  disabled = false,
  pressed,
  className = "",
  accessibleName,
  id
}) {
  requireDocument(document);
  const button = createElement(document, "button", {
    className: `ext-ui ext-button ${className}`.trim(),
    attributes: {
      type: "button",
      id,
      "aria-label": accessibleName,
      disabled
    }
  });
  appendText(document, button, label);
  if (typeof pressed === "boolean") {
    button.setAttribute("aria-pressed", String(pressed));
  }
  if (typeof onClick === "function") {
    button.addEventListener("click", onClick);
  }
  return button;
}

export function setButtonState(button, state = {}) {
  if (typeof state.disabled === "boolean") {
    button.disabled = state.disabled;
    if (state.disabled) button.setAttribute("disabled", "");
    else button.removeAttribute("disabled");
  }
  if (typeof state.pressed === "boolean") {
    button.setAttribute("aria-pressed", String(state.pressed));
  }
  if (typeof state.label === "string") {
    button.textContent = state.label;
  }
  return button;
}

export class StatusRegion {
  constructor(document, options = {}) {
    this.document = requireDocument(document);
    this.element = createElement(this.document, "div", {
      className: `ext-ui ext-status ${options.className ?? ""}`.trim(),
      attributes: {
        id: options.id,
        role: options.role ?? "status",
        "aria-live": options.politeness ?? "polite",
        "aria-atomic": "true",
        "data-ext-status": "true"
      }
    });
    this.currentText = "";
  }

  update(text) {
    const next = String(text ?? "");
    if (next === this.currentText) return false;
    this.currentText = next;
    replaceWithText(this.document, this.element, next);
    return true;
  }

  clear() {
    return this.update("");
  }
}

export class QuietRegion {
  constructor(document, options = {}) {
    this.document = requireDocument(document);
    this.element = createElement(this.document, "div", {
      className: `ext-ui ext-quiet ${options.className ?? ""}`.trim(),
      attributes: {
        id: options.id,
        "data-ext-quiet": "true"
      }
    });
    this.currentText = "";
  }

  update(text) {
    const next = String(text ?? "");
    if (next === this.currentText) return false;
    this.currentText = next;
    replaceWithText(this.document, this.element, next);
    return true;
  }

  clear() {
    return this.update("");
  }
}

export function createLiveStatus(options) {
  return new StatusRegion(options.document, options);
}

export function createCaptionRegion(options) {
  return new QuietRegion(options.document, options);
}

function buildDescribedBy(input, id) {
  const current = (input.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((value) => value && value !== id);
  return current;
}

function updateDescription(input, id, active) {
  const ids = buildDescribedBy(input, id);
  if (active) ids.push(id);
  if (ids.length) input.setAttribute("aria-describedby", ids.join(" "));
  else input.removeAttribute("aria-describedby");
}

export function createTextField({
  document,
  id,
  label,
  value = "",
  type = "text",
  hint,
  required = false,
  disabled = false,
  autocomplete,
  onInput,
  onChange
}) {
  requireDocument(document);
  const inputId = id || `${label || "field"}-input`;
  const root = createElement(document, "div", {
    className: "ext-ui ext-field",
    attributes: { "data-ext-field": "true" }
  });
  const labelElement = createElement(document, "label", {
    className: "ext-ui ext-field-label",
    attributes: { for: inputId },
    text: label
  });
  const input = createElement(document, "input", {
    className: "ext-ui ext-input",
    attributes: {
      id: inputId,
      type,
      value,
      required,
      disabled,
      autocomplete
    }
  });
  root.append(labelElement, input);

  let hintElement = null;
  let errorElement = null;
  if (hint) {
    hintElement = createElement(document, "div", {
      className: "ext-ui ext-field-hint",
      attributes: { id: `${inputId}-hint` },
      text: hint
    });
    root.append(hintElement);
    input.setAttribute("aria-describedby", hintElement.getAttribute("id"));
  }

  errorElement = createElement(document, "div", {
    className: "ext-ui ext-field-error",
    attributes: { id: `${inputId}-error`, role: "alert" }
  });
  errorElement.hidden = true;
  root.append(errorElement);

  if (typeof onInput === "function") input.addEventListener("input", onInput);
  if (typeof onChange === "function") input.addEventListener("change", onChange);

  function setError(message) {
    const next = String(message ?? "");
    errorElement.hidden = !next;
    replaceWithText(document, errorElement, next);
    input.setAttribute("aria-invalid", String(Boolean(next)));
    updateDescription(input, errorElement.getAttribute("id"), Boolean(next));
    return errorElement;
  }

  function destroy() {
    root.remove();
    input.removeEventListener("input", onInput);
    input.removeEventListener("change", onChange);
  }

  return { root, label: labelElement, input, hint: hintElement, error: errorElement, setError, destroy };
}

export function createSelectField({
  document,
  id,
  label,
  value,
  options = [],
  disabled = false,
  onChange,
  hint
}) {
  requireDocument(document);
  const selectId = id || `${label || "field"}-select`;
  const root = createElement(document, "div", {
    className: "ext-ui ext-field",
    attributes: { "data-ext-field": "true" }
  });
  const labelElement = createElement(document, "label", {
    className: "ext-ui ext-field-label",
    attributes: { for: selectId },
    text: label
  });
  const select = createElement(document, "select", {
    className: "ext-ui ext-select",
    attributes: {
      id: selectId,
      disabled,
      "aria-describedby": hint ? `${selectId}-hint` : undefined
    }
  });
  for (const option of options) {
    const optionElement = createElement(document, "option", {
      attributes: {
        value: option.value,
        disabled: option.disabled
      },
      text: option.label
    });
    select.append(optionElement);
  }
  select.value = String(value ?? options[0]?.value ?? "");
  root.append(labelElement, select);

  let hintElement = null;
  if (hint) {
    hintElement = createElement(document, "div", {
      className: "ext-ui ext-field-hint",
      attributes: { id: `${selectId}-hint` },
      text: hint
    });
    root.append(hintElement);
  }
  if (typeof onChange === "function") select.addEventListener("change", onChange);

  function destroy() {
    root.remove();
    select.removeEventListener("change", onChange);
  }

  return { root, label: labelElement, select, hint: hintElement, destroy };
}

export function setElementStatus(element, state = {}) {
  setAttributes(element, {
    "aria-busy": state.busy === undefined ? undefined : String(Boolean(state.busy)),
    "aria-invalid": state.invalid === undefined ? undefined : String(Boolean(state.invalid)),
    "aria-disabled": state.disabled === undefined ? undefined : String(Boolean(state.disabled))
  });
  return element;
}
