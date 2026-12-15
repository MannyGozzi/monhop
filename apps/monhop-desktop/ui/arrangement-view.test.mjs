// Drives the real editor through a minimal DOM: just the surface arrangement-view.mjs and the overlay
// reach. Motion is reduced unless a test turns it on, so groups land at their places at once.
import assert from "node:assert/strict";
import test from "node:test";

import { arrangementGeometry, chainPlacement, computerGroups } from "./arrangement-model.mjs";

const HTML_NS = "http://www.w3.org/1999/xhtml";
const STAGE = { width: 640, height: 360 };
const SELECTOR = /^([a-z][\w-]*)?((?:\.[\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/i;
const PART = /\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;

const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

function parse(selector) {
  const match = SELECTOR.exec(selector.trim());
  if (!match) throw new Error(`Unsupported selector: ${selector}`);
  const parts = [...match[2].matchAll(PART)].map(([, className, name, value]) =>
    className ? { className } : { name, value },
  );
  return { tag: match[1]?.toLowerCase() ?? null, parts };
}

function datasetOf(node) {
  return new Proxy(
    {},
    {
      get: (_, key) => node.getAttribute(`data-${kebab(String(key))}`) ?? undefined,
      set: (_, key, value) => {
        node.setAttribute(`data-${kebab(String(key))}`, value);
        return true;
      },
      deleteProperty: (_, key) => {
        node.removeAttribute(`data-${kebab(String(key))}`);
        return true;
      },
    },
  );
}

function styleOf() {
  const style = {
    setProperty: (name, value) => {
      style[name] = String(value);
    },
    removeProperty: (name) => {
      delete style[name];
    },
    getPropertyValue: (name) => style[name] ?? "",
  };
  return style;
}

class FakeElement {
  constructor(tagName, namespaceURI = HTML_NS) {
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = styleOf();
    this.dataset = datasetOf(this);
    this.text = "";
    this.hidden = false;
    this.inert = false;
    this.disabled = false;
    this.captured = new Set();
  }

  get parentElement() {
    return this.parentNode;
  }

  get firstChild() {
    return this.children[0] ?? null;
  }

  get firstElementChild() {
    return this.children.find((child) => child.tagName !== "#text") ?? null;
  }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === document.documentElement;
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

  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (list) => this.setAttribute("class", [...new Set(list)].join(" "));
    return {
      add: (...added) => write([...names(), ...added]),
      remove: (...removed) => write(names().filter((name) => !removed.includes(name))),
      contains: (name) => names().includes(name),
      toggle: (name, force = !names().includes(name)) => {
        if (force) write([...names(), name]);
        else write(names().filter((each) => each !== name));
        return force;
      },
    };
  }

  get textContent() {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.text = String(value);
  }

  get offsetWidth() {
    return STAGE.width;
  }

  get offsetHeight() {
    return STAGE.height;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  adopt(node, index = this.children.length) {
    const child = typeof node === "string" ? document.createTextNode(node) : node;
    child.remove();
    this.children.splice(index, 0, child);
    child.parentNode = this;
  }

  append(...nodes) {
    for (const node of nodes) this.adopt(node);
  }

  prepend(...nodes) {
    nodes.forEach((node, index) => this.adopt(node, index));
  }

  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  replaceChild(next, old) {
    const index = this.children.indexOf(old);
    if (index < 0) throw new Error("replaceChild: not a child");
    old.remove();
    this.adopt(next, index);
    return old;
  }

  replaceWith(next) {
    this.parentNode?.replaceChild(next, this);
  }

  contains(node) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }

  matches(selector) {
    const { tag, parts } = parse(selector);
    if (tag && this.tagName.toLowerCase() !== tag) return false;
    return parts.every((part) =>
      part.className
        ? this.classList.contains(part.className)
        : part.value === undefined
          ? this.hasAttribute(part.name)
          : this.getAttribute(part.name) === part.value,
    );
  }

  closest(selector) {
    for (let at = this; at; at = at.parentNode) if (at.matches(selector)) return at;
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.tagName !== "#text" && child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, listener, options = {}) {
    const list = this.listeners.get(type) ?? [];
    list.push({ listener, once: options?.once === true });
    this.listeners.set(type, list);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((entry) => entry.listener !== listener),
    );
  }

  dispatch(type, fields = {}) {
    const event = { type, target: this, preventDefault() {}, ...fields };
    for (const entry of this.listeners.get(type) ?? []) {
      if (entry.once) this.removeEventListener(type, entry.listener);
      entry.listener(event);
    }
  }

  focus() {
    document.activeElement = this;
  }

  getAnimations() {
    return [];
  }

  animate() {
    return { cancel() {}, finish() {}, finished: Promise.resolve(), playState: "finished" };
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
  }

  getScreenCTM() {
    return null;
  }

  setPointerCapture(id) {
    this.captured.add(id);
  }

  releasePointerCapture(id) {
    this.captured.delete(id);
  }
}

// Animation frames run only when a test flushes them, so a test sees exactly what one frame does.
const frames = new Map();
let frameSequence = 0;
let framesRequested = 0;

function flushFrames() {
  const due = [...frames.values()];
  frames.clear();
  for (const callback of due) callback(performance.now());
}

let reduced = true;
const windowListeners = new FakeElement("window");
globalThis.window = {
  matchMedia: (query) => ({
    media: query,
    get matches() {
      return reduced;
    },
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener: (type, listener) => windowListeners.addEventListener(type, listener),
  removeEventListener: (type, listener) => windowListeners.removeEventListener(type, listener),
};
const documentElement = new FakeElement("html");
const body = new FakeElement("body");
documentElement.append(body);
globalThis.document = {
  documentElement,
  body,
  hidden: false,
  activeElement: body,
  addEventListener() {},
  removeEventListener() {},
  createElement: (tag) => new FakeElement(tag),
  createElementNS: (namespace, tag) => new FakeElement(tag, namespace),
  createTextNode: (text) => {
    const node = new FakeElement("#text");
    node.text = String(text);
    return node;
  },
};
globalThis.getComputedStyle = () => ({
  transform: "none",
  opacity: "1",
  getPropertyValue: () => "",
});
globalThis.requestAnimationFrame = (callback) => {
  frameSequence += 1;
  framesRequested += 1;
  frames.set(frameSequence, callback);
  return frameSequence;
};
globalThis.cancelAnimationFrame = (id) => frames.delete(id);

const { createArrangementView } = await import("./arrangement-view.mjs");
const { createSeamOverlay } = await import("./arrangement-render.mjs");

const display = (id) => ({ id, name: `Monitor ${id}`, origin: [0, 0], size: [100, 100] });
const groups = computerGroups([
  { key: "local", displays: [display("1")] },
  { key: "peer", displays: [display("2")] },
]);
// A fresh object each time, as every status poll builds one.
const initial = () => arrangementGeometry(groups, chainPlacement(groups, "right"));

function mountEditor({ arrangement = initial, ...options } = {}) {
  const committed = [];
  const view = createArrangementView({
    ...options,
    arrangement: arrangement(),
    onCommit: (placement) => {
      committed.push(placement);
      // As the app does: the commit re-renders, and the render hands the editor what it stored.
      view.update({ arrangement: arrangementGeometry(groups, placement) });
    },
  });
  body.append(view.element);
  view.update({ ...options, arrangement: arrangement() });
  const svg = view.element.querySelector(".arrangement-canvas");
  const peer = () => svg.querySelector('[data-group="peer"]');
  return { view, svg, peer, committed };
}

function press(node, at) {
  node.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: at[0], clientY: at[1] });
}

function pointer(type, at) {
  windowListeners.dispatch(type, { pointerId: 1, clientX: at[0], clientY: at[1] });
}

function cleanUp(editor) {
  editor.view.destroy();
  editor.view.element.remove();
  frames.clear();
}

// Drops the peer at `end`, 56px lower by default, optionally while a status poll lands mid-drag, and
// returns where the peer is drawn once the commit's own update arrives.
function dropPeerLower({ pollMidDrag, end = [300, 206] }) {
  const editor = mountEditor();
  const start = [300, 150];
  press(editor.peer(), start);
  pointer("pointermove", end);
  flushFrames();
  if (pollMidDrag) editor.view.update({ arrangement: initial() });
  pointer("pointerup", end);
  const drawn = editor.peer().getAttribute("transform");
  const placement = editor.committed.at(-1);
  cleanUp(editor);
  return { drawn, placement };
}

test("a poll held back during a drag never replaces the arrangement the drop committed", () => {
  const steady = dropPeerLower({ pollMidDrag: false });
  const polled = dropPeerLower({ pollMidDrag: true });
  assert.ok(steady.placement, "the drop commits");
  assert.deepEqual(polled.placement, steady.placement);
  assert.equal(polled.drawn, steady.drawn);
});

test("a poll that ends a drag by reshaping it is not drawn over by one held back before it", () => {
  const editor = mountEditor();
  const before = editor.peer().getAttribute("transform");
  press(editor.peer(), [300, 150]);
  pointer("pointermove", [300, 206]);
  editor.view.update({ arrangement: initial() });
  const lowered = arrangementGeometry(groups, {
    positions: { ...initial().placement.positions, 2: [100, 40] },
  });
  editor.view.update({ arrangement: lowered });
  const drawn = editor.peer().getAttribute("transform");
  assert.notEqual(drawn, before);
  editor.view.update({ arrangement: lowered });
  assert.equal(editor.peer().getAttribute("transform"), drawn);
  cleanUp(editor);
});

test("a poll held back during a press lands once the press ends without moving", () => {
  const editor = mountEditor();
  press(editor.peer(), [300, 150]);
  editor.view.update({
    arrangement: { ...initial(), connected: false, message: "Waiting for the other computer." },
  });
  const status = editor.view.element.querySelector(".arrangement-status");
  assert.notEqual(status.textContent, "Waiting for the other computer.");
  pointer("pointerup", [300, 150]);
  assert.equal(status.textContent, "Waiting for the other computer.");
  cleanUp(editor);
});

test("the group follows every pointer move at once; its drop preview resolves once a frame", () => {
  const editor = mountEditor();
  press(editor.peer(), [300, 150]);
  const requested = framesRequested;
  pointer("pointermove", [300, 170]);
  const first = editor.peer().getAttribute("transform");
  pointer("pointermove", [300, 190]);
  pointer("pointermove", [300, 206]);
  assert.notEqual(editor.peer().getAttribute("transform"), first, "the group tracks each move");
  assert.equal(framesRequested - requested, 1, "one preview per frame");
  assert.equal(editor.svg.querySelectorAll(".arrangement-drop-outline").length, 0);
  flushFrames();
  assert.equal(editor.svg.querySelectorAll(".arrangement-drop-outline").length, 1);
  cleanUp(editor);
});

test("a release lands where the pointer let go, even before that move's frame runs", () => {
  const editor = mountEditor();
  press(editor.peer(), [300, 150]);
  pointer("pointermove", [300, 170]);
  flushFrames();
  pointer("pointermove", [300, 206]);
  // The release comes 14px past the last move, so landing at that move would show.
  pointer("pointerup", [300, 220]);
  assert.equal(frames.size, 0, "the release takes the pending preview's place");
  const released = dropPeerLower({ pollMidDrag: false, end: [300, 220] }).placement;
  assert.notDeepEqual(released, dropPeerLower({ pollMidDrag: false }).placement);
  assert.deepEqual(editor.committed.at(-1), released);
  cleanUp(editor);
});

test("a drop preview whose resolved place is unchanged keeps its nodes", () => {
  const editor = mountEditor();
  press(editor.peer(), [300, 150]);
  // Pulled clear to the right, the peer can only land back against the local display's edge.
  pointer("pointermove", [356, 150]);
  flushFrames();
  const preview = editor.svg.querySelector(".arrangement-preview");
  const guides = editor.svg.querySelector(".arrangement-guides");
  pointer("pointermove", [370, 150]);
  flushFrames();
  assert.equal(editor.svg.querySelector(".arrangement-preview"), preview);
  assert.equal(editor.svg.querySelector(".arrangement-guides"), guides);
  cleanUp(editor);
});

test("a cabled monitor's choice offers only the computers the model says can show it", () => {
  const three = computerGroups([
    { key: "local", displays: [display("1")] },
    { key: "peer", displays: [display("2")] },
    { key: "c3", displays: [display("3")] },
  ]);
  const members = [
    { key: "local", label: "Mac" },
    { key: "peer", label: "PC" },
    { key: "c3", label: "Laptop" },
  ];
  const choice = { monitor: "10ac-d0e5-30305455", name: "Dell", side: "local", canSwap: true };
  const segments = (shared) => {
    const editor = mountEditor({
      arrangement: () => arrangementGeometry(three, chainPlacement(three, "right")),
      members,
      shared: [shared],
    });
    const found = Object.fromEntries(
      editor.view.element
        .querySelectorAll(".segmented-option")
        .map((button) => [button.dataset.sharedSide, [button.disabled, button.title]]),
    );
    cleanUp(editor);
    return found;
  };
  const offered = "Dell shows PC, so the pointer crosses onto it as that computer.";
  // A model without the list yet offers every computer, as before.
  assert.deepEqual(segments(choice).peer, [false, offered]);
  const limited = segments({
    ...choice,
    available: ["local", "peer"],
    cabled: ["local", "peer", "c3"],
  });
  assert.deepEqual(limited.peer, [false, offered]);
  assert.deepEqual(limited.c3, [true, "Laptop would keep no display of its own."]);
  const uncabled = segments({ ...choice, available: ["local", "peer"], cabled: ["local", "peer"] });
  assert.deepEqual(uncabled.c3, [true, "Dell is not cabled to Laptop."]);
  assert.deepEqual(uncabled.local, [
    false,
    "Dell shows Mac, so the pointer crosses onto it as that computer.",
  ]);
});

test("Reset and Fit keep stable focus keys, so focus survives the dock moving them", () => {
  const editor = mountEditor();
  const reset = editor.view.element.querySelector("[data-arrangement-reset]");
  const fit = editor.view.element.querySelector("[data-arrangement-fit]");
  assert.equal(reset.dataset.focusKey, "arrangement-reset");
  assert.equal(fit.dataset.focusKey, "arrangement-fit");
  cleanUp(editor);
});

test("a group that left goes when its leave animation is cancelled, not only when it ends", () => {
  reduced = false;
  try {
    const editor = mountEditor();
    const alone = computerGroups([{ key: "local", displays: [display("1")] }]);
    editor.view.update({ arrangement: arrangementGeometry(alone, chainPlacement(alone)) });
    const layer = editor.svg.querySelector(".arrangement-leaving");
    const leaving = () => layer.querySelector('[data-group="peer"]');
    assert.ok(leaving(), "the peer fades out in the leaving layer");
    // Reduced motion turned on mid-leave removes the CSS animation, which cancels it.
    leaving().dispatch("animationcancel");
    assert.equal(leaving(), null);
    cleanUp(editor);
  } finally {
    reduced = true;
  }
});

test("a seam's wake ring goes when its pulse is cancelled, not only when it ends", () => {
  const overlay = createSeamOverlay({ enabled: () => true, ms: () => 0, ease: () => "linear" });
  overlay.draw([
    {
      key: "1>2",
      from: "1",
      to: "2",
      groups: [],
      axis: "v",
      x: 10,
      y: 0,
      length: 100,
      knob: { x: 10, y: 50 },
    },
  ]);
  overlay.wake();
  const [ended] = overlay.element.querySelectorAll(".seam-pulse");
  ended.dispatch("animationend");
  assert.equal(overlay.element.querySelectorAll(".seam-pulse").length, 0);
  overlay.wake();
  const [cancelled] = overlay.element.querySelectorAll(".seam-pulse");
  cancelled.dispatch("animationcancel");
  assert.equal(overlay.element.querySelectorAll(".seam-pulse").length, 0);
});
