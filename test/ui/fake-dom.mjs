class FakeNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }

  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument) return true;
      node = node.parentNode;
    }
    return false;
  }
}

export class FakeText extends FakeNode {
  constructor(ownerDocument, data = "") {
    super(3, ownerDocument);
    this.data = String(data);
  }

  get textContent() {
    return this.data;
  }

  set textContent(value) {
    this.data = String(value ?? "");
  }
}

function parseSimpleSelector(selector) {
  const parts = selector.trim().split(/\s+/);
  if (parts.length !== 1) return null;
  const source = parts[0];
  const matchers = [];
  let cursor = 0;
  while (cursor < source.length) {
    if (source[cursor] === ".") {
      const match = /^\.([a-zA-Z0-9_-]+)/.exec(source.slice(cursor));
      if (!match) return null;
      matchers.push((element) => element.classList.includes(match[1]));
      cursor += match[0].length;
      continue;
    }
    if (source[cursor] === "#") {
      const match = /^#([a-zA-Z0-9_-]+)/.exec(source.slice(cursor));
      if (!match) return null;
      matchers.push((element) => element.id === match[1]);
      cursor += match[0].length;
      continue;
    }
    if (source[cursor] === "[") {
      const match = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(source.slice(cursor));
      if (!match) return null;
      const [, name, doubleQuoted, singleQuoted, bare] = match;
      const expected = doubleQuoted ?? singleQuoted ?? bare;
      matchers.push((element) => expected === undefined
        ? element.hasAttribute(name)
        : element.getAttribute(name) === expected);
      cursor += match[0].length;
      continue;
    }
    const tag = /^([a-zA-Z][a-zA-Z0-9-]*|\*)/.exec(source.slice(cursor));
    if (!tag) return null;
    if (tag[1] !== "*") {
      matchers.push((element) => element.tagName.toLowerCase() === tag[1].toLowerCase());
    }
    cursor += tag[0].length;
  }
  return matchers.length ? matchers : null;
}

function parseSelector(selector) {
  return String(selector)
    .split(",")
    .map((part) => parseSimpleSelector(part));
}

export class FakeElement extends FakeNode {
  constructor(ownerDocument, tagName) {
    super(1, ownerDocument);
    this.tagName = String(tagName).toUpperCase();
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.value = "";
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] ?? null;
  }

  get nextSibling() {
    if (!this.parentNode || this.parentNode.nodeType === 9) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get nextElementSibling() {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings.slice(siblings.indexOf(this) + 1).find((node) => node.nodeType === 1) ?? null;
  }

  get previousElementSibling() {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings.slice(0, siblings.indexOf(this)).reverse().find((node) => node.nodeType === 1) ?? null;
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }

  set textContent(value) {
    this.replaceChildren();
    const text = String(value ?? "");
    if (text) this.append(new FakeText(this.ownerDocument, text));
  }

  get innerHTML() {
    throw new Error("innerHTML must not be read by production DOM code");
  }

  set innerHTML(_value) {
    throw new Error("innerHTML must not be assigned by production DOM code");
  }

  get className() {
    return this.attributes.get("class") ?? "";
  }

  set className(value) {
    this.setAttribute("class", value);
  }

  get classList() {
    return this.className.split(/\s+/).filter(Boolean);
  }

  get id() {
    return this.getAttribute("id") ?? "";
  }

  set id(value) {
    this.setAttribute("id", value);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "value") this.value = String(value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = reference ? this.childNodes.indexOf(reference) : this.childNodes.length;
    node.parentNode = this;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
    return node;
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  after(node) {
    if (!this.parentNode) throw new Error("Cannot insert after a detached node");
    this.parentNode.insertBefore(node, this.nextSibling);
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  matches(selector) {
    const groups = parseSelector(selector);
    if (groups.some((matchers) => matchers === null)) {
      throw new SyntaxError(`Unsupported fake selector: ${selector}`);
    }
    return groups.some((matchers) => matchers.every((matcher) => matcher(this)));
  }

  closest(selector) {
    let current = this;
    while (current?.nodeType === 1) {
      if (current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (element) => {
      for (const child of element.children) {
        if (child.matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }

  dispatchEvent(event) {
    let current = this;
    while (current) {
      if (current.listeners?.has(event.type)) {
        for (const listener of [...current.listeners.get(event.type)]) {
          if (event.propagationStopped) break;
          event.currentTarget = current;
          listener.call(current, event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      current = current.parentNode ?? null;
    }
    return !event.defaultPrevented;
  }

  focus() {
    if (this.ownerDocument.activeElement === this) return;
    const previous = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    previous?.dispatchEvent(createEvent("blur", { bubbles: false }));
    this.dispatchEvent(createEvent("focus", { bubbles: false }));
  }
}

export function createEvent(type, init = {}) {
  return {
    type,
    key: init.key ?? "",
    bubbles: init.bubbles ?? true,
    target: init.target ?? null,
    currentTarget: null,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    }
  };
}

export function dispatch(target, type, init = {}) {
  const event = createEvent(type, init);
  event.target = init.target ?? target;
  target.dispatchEvent(event);
  return event;
}

export class FakeDocument extends FakeNode {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement(this, "html");
    this.documentElement.parentNode = this;
    this.body = new FakeElement(this, "body");
    this.documentElement.append(this.body);
    this.activeElement = this.body;
    this.listeners = new Map();
  }

  createElement(tagName) {
    return new FakeElement(this, tagName);
  }

  createTextNode(value) {
    return new FakeText(this, value);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector) {
    const matches = [];
    if (this.documentElement.matches(selector)) matches.push(this.documentElement);
    matches.push(...this.documentElement.querySelectorAll(selector));
    return matches;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }
}
