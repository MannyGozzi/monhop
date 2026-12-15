import assert from "node:assert/strict";
import test from "node:test";

import { installFakeDom } from "./fake-dom.test-support.mjs";

const { document } = installFakeDom();
Object.assign(window, { addEventListener() {}, removeEventListener() {} });
const { captureDims, el, followDims, reducedMotion, refocusTarget, sliderRow, stableLabel } =
  await import("./dom.mjs");

function keyed(focusKey) {
  const node = document.createElement("button");
  node.dataset.focusKey = focusKey;
  return node;
}

test("focus stays on the control the render kept, even when an earlier one shares its key", () => {
  const earlier = keyed("computer-switch");
  const kept = keyed("computer-switch");
  document.body.append(earlier, kept);
  const focused = { node: kept, id: null, focusKey: "computer-switch" };
  assert.equal(refocusTarget(focused, document.body), kept);
  // A replaced or closed control falls back to the first match by key.
  kept.remove();
  assert.equal(refocusTarget(focused, document.body), earlier);
  const pane = document.createElement("div");
  pane.setAttribute("inert", "");
  document.body.append(pane);
  pane.append(kept);
  assert.equal(refocusTarget(focused, document.body), earlier);
  kept.dataset.focusKey = "other";
  pane.removeAttribute("inert");
  assert.equal(refocusTarget(focused, document.body), earlier);
});

function pointer(type, pointerId, init = {}) {
  return {
    type,
    pointerId,
    button: 0,
    isPrimary: true,
    stopped: false,
    stopPropagation() {},
    preventDefault() {},
    ...init,
  };
}

test("a drag belongs to the pointer that pressed, and cancelling it puts the saved value back", async () => {
  const ends = [];
  const saved = [];
  const row = sliderRow("Darkness", {
    value: 50,
    min: 10,
    max: 99,
    format: (level) => `${level}%`,
    onChange: (level) => saved.push(level),
    onDragStart() {},
    onDragEnd: (end) => ends.push(end),
  });
  const input = row.querySelector("input");
  const readout = row.querySelector("output");
  input.dispatchEvent(pointer("pointerdown", 1));
  input.dispatchEvent(pointer("pointerdown", 2, { isPrimary: false }));
  input.value = "85";
  input.dispatchEvent(pointer("input", 1));
  assert.equal(readout.textContent, "85%");
  // Another pointer lifting or cancelling leaves this drag alone.
  input.dispatchEvent(pointer("pointercancel", 2));
  input.dispatchEvent(pointer("pointerup", 2));
  await new Promise((done) => setTimeout(done));
  assert.deepEqual(ends, []);
  input.dispatchEvent(pointer("pointercancel", 1));
  await new Promise((done) => setTimeout(done));
  assert.deepEqual(ends, [{ cancelled: true }]);
  assert.equal(input.value, "50");
  assert.equal(readout.textContent, "50%");
  // The change the cancelled release still sends saves nothing; the next real step does.
  input.dispatchEvent(pointer("change", 1));
  assert.deepEqual(saved, []);
  input.dispatchEvent(pointer("keydown", 1));
  input.dispatchEvent(pointer("change", 1));
  assert.deepEqual(saved, [50]);
});

const fades = (node) =>
  [...node.children].map((child) =>
    child.dataset.fading === "true" ? Number(child.style.getPropertyValue("--label-from")) : null,
  );

test("a label change mid-fade fades every label on from what is drawn, controls included", () => {
  const drawn = new Map();
  const realStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (node) => ({
    opacity: String(drawn.get(node.textContent) ?? 0),
    getPropertyValue: () => "",
  });
  try {
    const labels = ["Cancel", "Done", "Discard"];
    const first = stableLabel("test-leave", labels, 0);
    document.body.append(first);
    drawn.set("Cancel", 1);
    const second = stableLabel("test-leave", labels, 1);
    first.replaceWith(second);
    assert.deepEqual(fades(second), [1, 0, null]);
    // Discard arrives while Done is still fading in and Cancel still fading out.
    drawn.set("Cancel", 0.4).set("Done", 0.6);
    const third = stableLabel("test-leave", labels, 2);
    assert.deepEqual(fades(third), [0.4, 0.6, 0]);
    // A render that changes nothing keeps the same fade.
    second.replaceWith(third);
    assert.deepEqual(fades(stableLabel("test-leave", labels, 2)), [0.4, 0.6, 0]);
    // Controls taking turns carry the fade themselves.
    const controls = () => ["Download", "Install"].map((text) => el("button", { text }));
    document.body.append(stableLabel("test-controls", controls(), 0));
    drawn.set("Download", 1);
    const turned = stableLabel("test-controls", controls(), 1);
    assert.deepEqual(fades(turned), [1, 0]);
    assert.equal(turned.children[0].getAttribute("aria-hidden"), "true");
  } finally {
    globalThis.getComputedStyle = realStyle;
  }
});

test("dim fades read every style first, and leave a covered part alone", () => {
  const log = [];
  const realStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = (node) => {
    log.push(`read ${node.dataset?.focusKey ?? ""}`);
    return { opacity: node.disabled ? "0.5" : "1", getPropertyValue: () => "" };
  };
  reducedMotion.matches = false;
  try {
    const studio = el("div");
    const covered = el("div");
    document.body.append(studio);
    const build = (disabled) => {
      const controls = ["first", "second", "hidden"].map((focusKey) => {
        const node = el("button", { dataset: { focusKey } });
        node.disabled = disabled;
        node.animate = () => {
          log.push(`write ${focusKey}`);
          return { cancel() {}, playState: "running", effect: null };
        };
        return node;
      });
      covered.replaceChildren(controls[2]);
      studio.replaceChildren(controls[0], controls[1], covered);
    };
    build(false);
    const drawn = captureDims(studio, covered);
    assert.deepEqual([...drawn.keys()], ["first", "second"]);
    build(true);
    log.length = 0;
    followDims(studio, drawn, covered);
    const firstWrite = log.findIndex((entry) => entry.startsWith("write"));
    assert.ok(firstWrite > 0, log.join());
    assert.ok(
      log.slice(firstWrite).every((entry) => entry.startsWith("write")),
      log.join(),
    );
    assert.ok(!log.some((entry) => entry.endsWith("hidden")), log.join());
  } finally {
    reducedMotion.matches = true;
    globalThis.getComputedStyle = realStyle;
  }
});
