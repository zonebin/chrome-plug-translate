export function createIdFactory(prefix = "ext") {
  let nextId = 0;
  const safePrefix = String(prefix || "ext").replaceAll(/[^a-zA-Z0-9_-]/g, "") || "ext";
  return () => `${safePrefix}-${++nextId}`;
}

export function appendText(document, element, value) {
  const text = String(value ?? "");
  const textNode = document.createTextNode(text);
  element.append(textNode);
  return textNode;
}

export function replaceWithText(document, element, value) {
  const text = String(value ?? "");
  const textNode = document.createTextNode(text);
  if (typeof element.replaceChildren === "function") {
    element.replaceChildren(textNode);
  } else {
    while (element.firstChild) element.removeChild(element.firstChild);
    element.append(textNode);
  }
  return textNode;
}

export function setAttributes(element, attributes = {}) {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    element.setAttribute(name, value === true ? "" : String(value));
  }
  return element;
}

export function createElement(document, tagName, options = {}) {
  const element = document.createElement(tagName);
  if (options.className) {
    element.className = options.className;
  }
  setAttributes(element, options.attributes);
  if (options.text !== undefined) {
    appendText(document, element, options.text);
  }
  for (const child of options.children ?? []) {
    if (typeof child === "string") appendText(document, element, child);
    else if (child) element.append(child);
  }
  return element;
}
