// Test support only: a minimal fake DOM for node:test, no layout and reduced motion throughout.
const SVG_NS = "http://www.w3.org/2000/svg";

class FakeNode {
  constructor() {
    this.parentNode = null;
    this.childNodes = [];
  }
  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    const siblings = this.parentNode?.childNodes;
    return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
  }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === globalThis.document;
  }
  // As in a browser, a node that leaves the document takes the focus inside it along.
  remove() {
    if (!this.parentNode) return;
    const { document } = globalThis;
    if (this.isConnected && this.contains(document.activeElement))
      document.activeElement = document.body;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
  contains(node) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
}

class FakeText extends FakeNode {
  constructor(data) {
    super();
    this.nodeType = 3;
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
  set textContent(value) {
    this.data = String(value);
  }
  cloneNode() {
    return new FakeText(this.data);
  }
}

function adopt(parent, nodes, before = null) {
  for (const raw of nodes) {
    const node = typeof raw === "string" ? new FakeText(raw) : raw;
    if (node === before) continue;
    node.remove();
    const index = before ? parent.childNodes.indexOf(before) : -1;
    if (index < 0) parent.childNodes.push(node);
    else parent.childNodes.splice(index, 0, node);
    node.parentNode = parent;
  }
}

const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function datasetOf(element) {
  return new Proxy(
    {},
    {
      get: (_, key) => element.getAttribute(`data-${kebab(String(key))}`) ?? undefined,
      set: (_, key, value) => {
        element.setAttribute(`data-${kebab(String(key))}`, value);
        return true;
      },
      deleteProperty: (_, key) => {
        element.removeAttribute(`data-${kebab(String(key))}`);
        return true;
      },
    },
  );
}

function styleOf() {
  const values = new Map();
  return new Proxy(
    {
      setProperty: (name, value) => values.set(name, String(value)),
      removeProperty: (name) => values.delete(name),
      getPropertyValue: (name) => values.get(name) ?? "",
    },
    {
      get: (target, key) => (key in target ? target[key] : (values.get(kebab(String(key))) ?? "")),
      set: (_, key, value) => {
        if (value === "" || value === null) values.delete(kebab(String(key)));
        else values.set(kebab(String(key)), String(value));
        return true;
      },
    },
  );
}

// Reflected boolean attributes, so `[inert]` and friends match what a property set.
const FLAGS = ["inert", "hidden", "disabled"];

export class FakeElement extends FakeNode {
  constructor(tagName, namespace = null) {
    super();
    this.nodeType = 1;
    this.tagName = namespace === SVG_NS ? tagName : tagName.toUpperCase();
    this.namespaceURI = namespace;
    this.attributes = new Map();
    this.dataset = datasetOf(this);
    this.style = styleOf();
    this.listeners = [];
    this.animations = [];
    this.value = "";
    this.classList = {
      add: (...names) => this.setClasses([...this.classes(), ...names]),
      remove: (...names) => this.setClasses(this.classes().filter((name) => !names.includes(name))),
      contains: (name) => this.classes().includes(name),
      toggle: (name, force) => {
        const on = force ?? !this.classList.contains(name);
        if (on) this.classList.add(name);
        else this.classList.remove(name);
        return on;
      },
    };
  }
  classes() {
    return (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }
  setClasses(names) {
    this.setAttribute("class", [...new Set(names)].join(" "));
  }
  get className() {
    return this.getAttribute("class") ?? "";
  }
  set className(value) {
    this.setAttribute("class", value);
  }
  get id() {
    return this.getAttribute("id") ?? "";
  }
  set id(value) {
    this.setAttribute("id", value);
  }
  get title() {
    return this.getAttribute("title") ?? "";
  }
  set title(value) {
    this.setAttribute("title", value);
  }
  get children() {
    return this.childNodes.filter((node) => node instanceof FakeElement);
  }
  get nextElementSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get lastElementChild() {
    return this.children.at(-1) ?? null;
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value) {
    this.replaceChildren(...(value === "" ? [] : [String(value)]));
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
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
  toggleAttribute(name, force) {
    const on = force ?? !this.hasAttribute(name);
    if (on) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return on;
  }
  append(...nodes) {
    adopt(this, nodes);
  }
  prepend(...nodes) {
    adopt(this, nodes, this.firstChild);
  }
  insertBefore(node, before) {
    adopt(this, [node], before);
    return node;
  }
  replaceChildren(...nodes) {
    for (const node of this.childNodes.slice()) node.remove();
    adopt(this, nodes);
  }
  before(...nodes) {
    if (this.parentNode) adopt(this.parentNode, nodes, this);
  }
  replaceWith(...nodes) {
    const parent = this.parentNode;
    if (!parent) return;
    const after = this.nextSibling;
    this.remove();
    adopt(parent, nodes, after);
  }
  cloneNode(deep = false) {
    const copy = new FakeElement(this.tagName.toLowerCase(), this.namespaceURI);
    if (this.namespaceURI === SVG_NS) copy.tagName = this.tagName;
    for (const [name, value] of this.attributes) copy.setAttribute(name, value);
    if (deep) copy.append(...this.childNodes.map((node) => node.cloneNode(true)));
    return copy;
  }
  matches(selector) {
    return parseList(selector).some((complex) => matchComplex(this, complex));
  }
  closest(selector) {
    for (let at = this; at instanceof FakeElement; at = at.parentNode)
      if (at.matches(selector)) return at;
    return null;
  }
  querySelectorAll(selector) {
    const list = parseList(selector);
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (list.some((complex) => matchComplex(child, complex, this))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners.push({ type, listener, capture });
  }
  removeEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture),
    );
  }
  dispatchEvent(event) {
    return dispatch(this, event);
  }
  click() {
    dispatch(this, fakeEvent("click", { detail: 1 }));
  }
  // A disabled control cannot take focus, as in a browser.
  focus() {
    if (!this.disabled) globalThis.document.activeElement = this;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  }
  // One empty box while in the document and not hidden, none otherwise.
  getClientRects() {
    if (!this.isConnected || this.closest("[hidden]")) return [];
    return [this.getBoundingClientRect()];
  }
  get offsetWidth() {
    return 0;
  }
  // No layout runs, so a test sets `laidOutHeight` on the nodes whose height it needs.
  get offsetHeight() {
    return this.laidOutHeight ?? 0;
  }
  get offsetTop() {
    return 0;
  }
  get offsetLeft() {
    return 0;
  }
  get clientWidth() {
    return 0;
  }
  get clientHeight() {
    return 0;
  }
  animate(keyframes, options) {
    const animation = fakeAnimation(this, keyframes, options);
    this.animations.push(animation);
    return animation;
  }
  getAnimations() {
    return this.animations.filter((animation) => animation.playState === "running");
  }
}

for (const flag of FLAGS)
  Object.defineProperty(FakeElement.prototype, flag, {
    get() {
      return this.hasAttribute(flag);
    },
    set(value) {
      this.toggleAttribute(flag, Boolean(value));
    },
  });

function fakeAnimation(target, keyframes, options = {}) {
  const timing = typeof options === "number" ? { duration: options } : options;
  const listeners = { finish: [], cancel: [] };
  const animation = {
    playState: "running",
    currentTime: 0,
    startTime: null,
    effect: {
      target,
      getKeyframes: () => (Array.isArray(keyframes) ? keyframes : [keyframes]),
      getTiming: () => ({ ...timing }),
      getComputedTiming: () => ({ progress: animation.playState === "running" ? 0 : null }),
    },
    onfinish: null,
    addEventListener: (type, listener) => listeners[type]?.push(listener),
    finish() {
      if (animation.playState !== "running") return;
      animation.playState = "finished";
      for (const listener of listeners.finish) listener();
      animation.onfinish?.();
      resolve();
    },
    cancel() {
      if (animation.playState === "idle") return;
      animation.playState = "idle";
      for (const listener of listeners.cancel) listener();
      reject(new Error("cancelled"));
    },
  };
  let resolve;
  let reject;
  animation.finished = new Promise((ok, fail) => {
    resolve = () => ok(animation);
    reject = fail;
  });
  animation.finished.catch(() => {});
  return animation;
}

function fakeEvent(type, init = {}) {
  return {
    type,
    bubbles: true,
    detail: 0,
    ...init,
    target: null,
    currentTarget: null,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
}

function dispatch(target, event) {
  event.target = target;
  const path = [];
  for (let at = target; at; at = at.parentNode) path.push(at);
  if (!path.includes(globalThis.document)) path.push(globalThis.document);
  const run = (node, capture) => {
    event.currentTarget = node;
    for (const entry of node.listeners.slice())
      if (entry.type === event.type && entry.capture === capture) entry.listener.call(node, event);
  };
  for (const node of path.toReversed()) {
    if (event.stopped) break;
    run(node, true);
  }
  for (const node of path) {
    if (event.stopped || (!event.bubbles && node !== target)) break;
    run(node, false);
  }
  return !event.defaultPrevented;
}

// --- selectors: tags, classes, ids, attributes (=), :scope, descendant and child ---

function parseList(selector) {
  return split(selector, ",").map((part) => parseComplex(part.trim()));
}

function split(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "[" || char === "(") depth += 1;
    else if (char === "]" || char === ")") depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseComplex(text) {
  const steps = [];
  let combinator = " ";
  for (const token of text
    .replace(/\s*>\s*/g, " > ")
    .split(/\s+(?![^[]*\])/)
    .filter(Boolean)) {
    if (token === ">") combinator = ">";
    else {
      steps.push({ combinator, compound: token });
      combinator = " ";
    }
  }
  return steps;
}

function matchComplex(element, steps, scope = null) {
  const match = (node, index) => {
    if (!(node instanceof FakeElement) || !matchCompound(node, steps[index].compound, scope))
      return false;
    if (index === 0) return true;
    if (steps[index].combinator === ">") return match(node.parentNode, index - 1);
    for (let at = node.parentNode; at instanceof FakeElement; at = at.parentNode)
      if (match(at, index - 1)) return true;
    return false;
  };
  return match(element, steps.length - 1);
}

function matchCompound(element, compound, scope) {
  const pattern = /([#.]?[\w-]+|\[[^\]]+\]|:[\w-]+(?:\([^)]*\))?|\*)/g;
  for (const [part] of compound.matchAll(pattern)) {
    if (part === "*") continue;
    if (part === ":scope") {
      if (element !== scope) return false;
    } else if (part.startsWith(":not(")) {
      if (matchCompound(element, part.slice(5, -1), scope)) return false;
    } else if (part.startsWith(":")) return false;
    else if (part.startsWith(".")) {
      if (!element.classes().includes(part.slice(1))) return false;
    } else if (part.startsWith("#")) {
      if (element.id !== part.slice(1)) return false;
    } else if (part.startsWith("[")) {
      const [, name, op, quoted] = part.match(/^\[([\w-]+)(?:(=)["']?(.*?)["']?)?\]$/) ?? [];
      if (!name || !element.hasAttribute(name)) return false;
      if (op && element.getAttribute(name) !== quoted) return false;
    } else if (element.tagName.toLowerCase() !== part.toLowerCase()) return false;
  }
  return true;
}

// Installs the stand-in as the globals the UI modules read.
export function installFakeDom() {
  const document = new FakeNode();
  Object.assign(document, {
    nodeType: 9,
    listeners: [],
    hidden: false,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (namespace, tag) => new FakeElement(tag, namespace),
    createTextNode: (data) => new FakeText(data),
    addEventListener: FakeElement.prototype.addEventListener,
    removeEventListener: FakeElement.prototype.removeEventListener,
    dispatchEvent: (event) => dispatch(document, event),
  });
  document.documentElement = new FakeElement("html");
  document.body = new FakeElement("body");
  document.documentElement.append(document.body);
  adopt(document, [document.documentElement]);
  document.activeElement = document.body;
  const reduced = { matches: true, addEventListener() {} };
  Object.assign(globalThis, {
    document,
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    getComputedStyle: (node) => ({
      opacity: "1",
      height: `${node?.laidOutHeight ?? 0}px`,
      width: "0px",
      getPropertyValue: () => "",
    }),
    CSS: { supports: () => true },
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback) => setTimeout(() => callback(performance.now()), 0),
  });
  return { document, event: fakeEvent };
}
