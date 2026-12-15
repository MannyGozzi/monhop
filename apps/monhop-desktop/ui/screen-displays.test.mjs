import assert from "node:assert/strict";
import test from "node:test";

import { installFakeDom } from "./fake-dom.test-support.mjs";

const { document, event } = installFakeDom();
const { canvasMode, captureCanvas, renderCanvas, settleCanvas } =
  await import("./screen-displays.mjs");
const {
  applySharingView,
  initialSharingState,
  initializeArrangement,
  placeArrangement,
  setArrangements,
} = await import("./sharing-model.mjs");

const display = (id, name, size) => ({ id, name, origin: [0, 0], size, scale: 1, primary: true });
const macDisplay = display("18446744073709551615", "Mac Built-in", [1512, 982]);
const deskDisplay = display("18446744073709551614", "Windows Desk", [1920, 1080]);
const thirdDisplay = display("18446744073709551613", "Third PC", [1920, 1080]);

const connectedView = {
  phase: "connected",
  revision: "42",
  localPlatform: "macos",
  peerPlatform: "windows",
  busy: false,
  sharingActive: false,
  message: "Connected.",
  link: { attempt: 1, since: "2026-09-12T03:00:00Z" },
  sync: { state: "idle", message: "" },
  localDisplays: [macDisplay],
  peerDisplays: [deskDisplay],
};

function arranging(view) {
  return {
    arrange: { active: true },
    sharing: initializeArrangement(applySharingView(initialSharingState(), view)),
    studio: {},
    computers: { items: [] },
  };
}

test("two connected computers open the editor while arranging", () => {
  assert.equal(canvasMode(arranging(connectedView)), "edit");
});

function trio(displays = [macDisplay, deskDisplay, thirdDisplay], offline = []) {
  return ["a", "b", "c"].map((mark, index) => ({
    fingerprint: mark.repeat(64),
    local: index === 0,
    platform: index === 0 ? "macos" : "windows",
    displays: [displays[index]],
    live: !offline.includes(index),
  }));
}

test("three connected computers open the editor too, not the waiting card", () => {
  assert.equal(canvasMode(arranging({ ...connectedView, members: trio() })), "edit");
});

test("displays too large to place wait instead of opening an editor with nothing to draw", () => {
  const huge = ["1", "2", "3"].map((id) => display(id, `Wall ${id}`, [11_000_000, 1080]));
  assert.equal(canvasMode(arranging({ ...connectedView, members: trio(huge) })), "waiting");
});

test("arranging waits while the link is down or the other computer has no displays yet", () => {
  assert.equal(canvasMode(arranging({ ...connectedView, phase: "connecting" })), "waiting");
  assert.equal(canvasMode(arranging({ ...connectedView, peerDisplays: [] })), "waiting");
});

// The canvas pane the app builds, once for the whole file: the canvas keeps its bar and menus for
// the life of the window.
const pane = document.createElement("div");
const statusBar = document.createElement("div");
statusBar.className = "status-bar";
const nodes = {
  canvasPane: pane,
  canvasBanners: document.createElement("div"),
  canvasStage: document.createElement("div"),
  canvasDock: document.createElement("div"),
  statusBarDot: document.createElement("span"),
  statusBarText: document.createElement("span"),
};
statusBar.append(nodes.statusBarDot, nodes.statusBarText);
pane.append(nodes.canvasBanners, nodes.canvasStage, nodes.canvasDock, statusBar);
document.body.append(pane);

const sharing = arranging(connectedView).sharing;
const ignore = () => {};
const actions = new Proxy({}, { get: () => ignore });

function render(patch = {}) {
  const ctx = {
    arrange: { active: true, leavable: true },
    sharing,
    studio: { view: "canvas", rows: [], selection: { kind: "computer" }, canvasComputer: null },
    computers: { items: [] },
    actions,
    busy: false,
    peerName: "Windows Desk",
    status: { key: "connected", tone: "success", label: "Connected", detail: "" },
    canvasMenu: null,
    updates: { view: { phase: "idle" }, pending: false },
    state: { snapshot: { platform: "macos", displays: [] } },
    platform: "macos",
    active: null,
    activeComputer: null,
    now: 0,
    ...patch,
  };
  captureCanvas();
  renderCanvas(nodes, ctx);
  settleCanvas();
}

test("the editor's Reset keeps keyboard focus through a status refresh", () => {
  // A draft moved off the default placement, so Reset is on and can take focus.
  const moved = placeArrangement(sharing, "left");
  render({ sharing: moved });
  const reset = nodes.canvasDock.querySelector('[data-focus-key="arrangement-reset"]');
  assert.equal(reset.disabled, false);
  reset.focus();
  assert.equal(document.activeElement, reset);
  render({ sharing: moved });
  assert.equal(reset.isConnected, true);
  assert.equal(document.activeElement, reset);
});

test("Apply names only the computers it reaches while one of the group is offline", () => {
  const members = trio(undefined, [2]);
  render({ sharing: arranging({ ...connectedView, members }).sharing });
  const words = nodes.canvasDock.textContent;
  assert.match(words, /Apply on the 2 connected computers/);
  assert.match(words, /The offline one gets it once it connects\./);
  assert.doesNotMatch(words, /all 3 computers/);
  render();
});

test("Apply names every computer of a group of three", () => {
  render({ sharing: arranging({ ...connectedView, members: trio() }).sharing });
  const words = nodes.canvasDock.textContent;
  assert.match(words, /Apply on all 3 computers/);
  assert.doesNotMatch(words, /both computers/);
  render();
  assert.match(nodes.canvasDock.textContent, /Apply on both computers/);
});

test("a canvas menu left open under Settings is put away and stops taking Escape", () => {
  render({ canvasMenu: { kind: "saved" } });
  const menu = pane.querySelector(".canvas-menu");
  assert.equal(menu.dataset.open, "true");
  render({
    canvasMenu: { kind: "saved" },
    studio: { view: "settings", rows: [], selection: { kind: "settings" }, canvasComputer: null },
  });
  assert.equal(menu.dataset.open, "false");
  const escape = event("keydown", { key: "Escape" });
  document.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, false);
  render();
});

// The canvas for one paired computer whose displays are not arranged yet.
function unarrangedCtx(computer) {
  return {
    arrange: { active: false },
    computers: { items: [computer] },
    studio: {
      view: "canvas",
      rows: [],
      selection: { kind: "computer" },
      canvasComputer: computer,
      canArrange: true,
    },
    state: {
      snapshot: {
        platform: "macos",
        displays: [{ name: "Built-in", width: 1512, height: 982, primary: true }],
      },
    },
  };
}

test("a rename that rewrites the unarranged card moves the picture to fit its new height", () => {
  const peer = {
    fingerprint: "b".repeat(64),
    name: "Old desk",
    platform: "windows",
    setup: { saved: false },
  };
  Object.defineProperty(nodes.canvasStage, "clientWidth", { value: 900, configurable: true });
  Object.defineProperty(nodes.canvasStage, "clientHeight", { value: 600, configurable: true });
  try {
    render(unarrangedCtx(peer));
    const view = nodes.canvasStage.querySelector('[data-view="unarranged"]');
    const card = view.querySelector(".canvas-card");
    const before = view.style.getPropertyValue("--canvas-card-y");
    // The longer name wraps the sentence onto more lines.
    card.laidOutHeight = 160;
    render(unarrangedCtx({ ...peer, name: "A much longer desk name" }));
    assert.equal(view.querySelector(".canvas-card"), card, "the card is rewritten in place");
    assert.match(card.textContent, /A much longer desk name/);
    assert.notEqual(view.style.getPropertyValue("--canvas-card-y"), before);
  } finally {
    delete nodes.canvasStage.clientWidth;
    delete nodes.canvasStage.clientHeight;
    render();
  }
});

test("a rewritten unarranged card glides to its new height, and a refresh to the same height keeps the glide", () => {
  const peer = {
    fingerprint: "b".repeat(64),
    name: "Old desk",
    platform: "windows",
    setup: { saved: false },
  };
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  Object.defineProperty(nodes.canvasStage, "clientWidth", { value: 900, configurable: true });
  Object.defineProperty(nodes.canvasStage, "clientHeight", { value: 600, configurable: true });
  reduced.matches = false;
  try {
    render(unarrangedCtx(peer));
    const card = nodes.canvasStage.querySelector('[data-view="unarranged"] .canvas-card');
    const panel = card.firstElementChild;
    card.laidOutHeight = 160;
    const renamed = { ...peer, name: "A much longer desk name" };
    render(unarrangedCtx(renamed));
    const glide = panel
      .getAnimations()
      .find((animation) => animation.effect.getKeyframes().some((frame) => frame.height));
    const heights = glide?.effect.getKeyframes().map((frame) => frame.height);
    assert.equal(heights?.at(-1), "160px");
    assert.notEqual(heights[0], "160px");
    assert.equal(panel.style.overflow, "hidden", "clipped while it changes height");
    render(unarrangedCtx({ ...renamed, name: "A much longer desk name, again" }));
    assert.equal(glide.playState, "running", "the same height keeps its glide");
    glide.finish();
    assert.equal(panel.style.overflow, "");
  } finally {
    reduced.matches = true;
    delete nodes.canvasStage.clientWidth;
    delete nodes.canvasStage.clientHeight;
    render();
  }
});

test("the Apply receipt names the computers the apply reached, after its links have closed", () => {
  const pair = trio().slice(0, 2);
  const applying = arranging({
    ...connectedView,
    members: pair,
    sync: { state: "sending", message: "" },
  }).sharing;
  render({ sharing: applying });
  const computer = {
    fingerprint: pair[1].fingerprint,
    name: "Windows Desk",
    platform: "windows",
    setup: { saved: true },
  };
  // Sharing has not started yet: the setup links are down and the other computer reads offline.
  const closed = applySharingView(initialSharingState(), {
    ...connectedView,
    phase: "starting",
    members: [pair[0], { ...pair[1], live: false }],
  });
  render({
    arrange: { active: false },
    sharing: { ...closed, syncApplied: true },
    computers: { items: [computer] },
    studio: { view: "canvas", rows: [], selection: { kind: "computer" }, canvasComputer: computer },
  });
  const toast = nodes.canvasStage.querySelector('[data-view="saved"] .canvas-toast');
  assert.equal(toast?.dataset.shown, "true");
  assert.match(toast.textContent, /Applied on both computers/);
  render();
});

test("a pair that has not applied a layout yet can still save one", () => {
  // Before the first Apply the view names only the other computer; Rust adds this one itself.
  const peer = "b".repeat(64);
  const fresh = initializeArrangement(
    applySharingView(initialSharingState(), { ...connectedView, enabled: [peer] }),
  );
  render({ sharing: setArrangements(fresh, []), canvasMenu: { kind: "saved" } });
  const input = pane.querySelector(".canvas-menu-save input");
  assert.equal(input.disabled, false);
  render();
});
