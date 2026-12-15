import assert from "node:assert/strict";
import test from "node:test";
import {
  arrangementGeometry,
  chainPlacement,
  computerGroups,
  constrainTransform,
  describeArrangement,
  displayGroups,
  drawnDisplays,
  fitTransform,
  groupRects,
  groupedPlacement,
  hiddenDisplays,
  hiddenDisplaysAcross,
  hiddenFromLayout,
  ownSeams,
  innerBox,
  isPlacement,
  labelPlacement,
  layoutArrangement,
  matchesCrossings,
  movePlacement,
  placeGroup,
  placeNewGroup,
  placementFromCrossings,
  placementFromLayout,
  placementOffset,
  placementOffsets,
  resolvePlacement,
  sameTransform,
  seamCrossings,
  sharedMonitors,
  sharedMonitorsAcross,
  sideRects,
  snapPlacement,
  tileRects,
  tiles,
  transformFits,
  truncateToWidth,
  truncationSteps,
} from "./arrangement-model.mjs";

const monitor = (id, x, y, width, height, primary = false) => ({
  id,
  name: `Monitor ${id}`,
  origin: [x, y],
  size: [width, height],
  primary,
});
const groups = () =>
  displayGroups(
    [monitor("18446744073709551615", -100, -50, 200, 100, true), monitor("2", 0, 50, 100, 100)],
    [monitor("3", 0, 0, 100, 100)],
  );
const grouped = (g, offset) => groupedPlacement(g, offset);
const geometryAt = (g, offset) => arrangementGeometry(g, grouped(g, offset));
const all = (g, placement) => tiles(g, placement);
const measure = (value) => Array.from(value).length * 10;
const link = (from, to) => ({
  fromDisplay: from,
  fromEdge: "right",
  fromSpan: [0, 1],
  toDisplay: to,
  toEdge: "left",
  toSpan: [0, 1],
  hysteresis: 1,
});

test("computer groups preserve OS offsets, dimensions and full display identifiers", () => {
  const g = groups();
  assert.equal(g.local.displays[0].id, "18446744073709551615");
  assert.deepEqual(
    g.local.displays.map((d) => [d.x, d.y, d.width, d.height]),
    [
      [0, 0, 200, 100],
      [100, 100, 100, 100],
    ],
  );
  assert.deepEqual([g.local.width, g.local.height], [200, 200]);
  const saved = structuredClone(g);
  geometryAt(g, [200, 50]);
  assert.deepEqual(g, saved);
});

test("a grouped placement is each computer's own layout with one translation between them", () => {
  const g = groups();
  const placement = grouped(g, [200, 50]);
  assert.deepEqual(placement.positions, {
    "18446744073709551615": [0, 0],
    2: [100, 100],
    3: [200, 50],
  });
  assert.deepEqual(placementOffset(g, placement), [200, 50]);
  assert.deepEqual(
    placementOffset(g, movePlacement(g, placement, { side: "local" }, [-30, 7])),
    [230, 43],
  );
  // Moving anything other than a whole computer's block is not a supported gesture any more.
  assert.deepEqual(movePlacement(g, placement, { id: "2" }, [0, 1]), placement);
  assert.equal(groupedPlacement(g, [NaN, 0]), null);
});

test("only grouped placements exist: bare positions, with no per-tile move and no mode to switch", () => {
  const g = groups();
  const placement = grouped(g, [200, 50]);
  assert.deepEqual(Object.keys(placement), ["positions"]);
  assert.equal(isPlacement(g, placement), true);
});

test("one physical seam can cross two stacked monitors without stretching either edge", () => {
  const result = geometryAt(groups(), [200, 50]);
  assert.equal(result.connected, true);
  assert.equal(result.seams.length, 2);
  assert.deepEqual(
    result.seams.map((s) => [s.fromSpan, s.toSpan]),
    [
      [
        [0.5, 1],
        [0, 0.5],
      ],
      [
        [0, 0.5],
        [0.5, 1],
      ],
    ],
  );
  assert.deepEqual(
    result.seams.map((s) => [s.start, s.end]),
    [
      [
        [200, 50],
        [200, 100],
      ],
      [
        [200, 100],
        [200, 150],
      ],
    ],
  );
  assert.deepEqual(
    placementFromCrossings(groups(), seamCrossings(result.seams)),
    grouped(groups(), [200, 50]),
  );
});

test("gaps, overlap, corner-only contact and non-finite positions never authorize a seam", () => {
  const g = groups();
  for (const offset of [
    [201, 50],
    [190, 50],
    [200, 200],
    [NaN, 50],
    [Infinity, 0],
    [21_000_000, 0],
  ])
    assert.equal(geometryAt(g, offset).connected, false);
});

test("snap only within the requested distance, without snapping through another monitor", () => {
  const g = groups();
  const snapped = (offset, distance) =>
    placementOffset(g, snapPlacement(g, grouped(g, offset), { side: "peer" }, distance));
  assert.deepEqual(snapped([206, 50], 8), [200, 50]);
  assert.deepEqual(snapped([220, 50], 8), [220, 50]);
  assert.deepEqual(snapped([201, 200], 8), [201, 200]);
});

test("all four quick placements produce real opposite-edge contacts", () => {
  for (const side of ["left", "right", "top", "bottom"]) {
    const pose = placeGroup(groups(), side);
    const geometry = arrangementGeometry(groups(), pose);
    assert.equal(geometry.connected, true, side);
    assert.ok(
      geometry.seams.some((s) => s.fromEdge === side),
      side,
    );
  }
  assert.equal(placeGroup(groups(), "__proto__"), null);
});

test("saved translations reconstruct exactly and legacy stretched edges are not misrepresented", () => {
  const g = displayGroups([monitor("1", 0, 0, 2560, 1440)], [monitor("2", 0, 0, 1728, 1117)]);
  const old = [
    {
      fromDisplay: "1",
      toDisplay: "2",
      fromEdge: "right",
      toEdge: "left",
      fromSpan: [0, 1],
      toSpan: [0, 1],
    },
  ];
  assert.equal(placementFromCrossings(g, old), null);
  const actual = geometryAt(g, [2560, 78.5]);
  assert.deepEqual(
    placementFromCrossings(g, seamCrossings(actual.seams)),
    grouped(g, [2560, 78.5]),
  );
  const tampered = seamCrossings(actual.seams);
  tampered[0].toSpan[1] = 0.5;
  assert.equal(placementFromCrossings(g, tampered), null);
});

test("saved positions restore a grouped placement, checked against the saved crossings, displays and offset", () => {
  const g = groups();
  const placed = grouped(g, [200, 50]);
  const geometry = arrangementGeometry(g, placed);
  assert.equal(geometry.connected, true);
  const saved = layoutArrangement(placed);
  assert.deepEqual(saved, {
    positions: [
      { display: "18446744073709551615", x: 0, y: 0 },
      { display: "2", x: 100, y: 100 },
      { display: "3", x: 200, y: 50 },
    ],
    hidden: [],
  });
  assert.deepEqual(placementFromLayout(g, saved, seamCrossings(geometry.seams)), placed);
  // Positions that no longer match the saved crossings are rejected.
  assert.equal(placementFromLayout(g, saved, seamCrossings(geometryAt(g, [400, 50]).seams)), null);
  // A missing display's position can never be a real placement.
  assert.equal(placementFromLayout(g, { positions: saved.positions.slice(1) }, null), null);
  // Neither can an extra one that names a display the groups do not have.
  assert.equal(
    placementFromLayout(g, { positions: [...saved.positions, { display: "9", x: 0, y: 0 }] }, null),
    null,
  );
  // Positions that do not describe one rigid translation between the two computers are rejected,
  // even though every display still has exactly one position.
  const skewed = saved.positions.map((p) => (p.display === "2" ? { ...p, y: p.y + 5 } : p));
  assert.equal(placementFromLayout(g, { positions: skewed }, null), null);
  // A save that omits positions still comes back from the crossings alone.
  const crossings = seamCrossings(geometry.seams);
  assert.deepEqual(placementFromLayout(g, { positions: [] }, crossings), placed);
  assert.deepEqual(placementFromLayout(g, null, crossings), placed);
});

test("mirrored or overlapping monitors stay visible but cannot create ambiguous routes", () => {
  const g = displayGroups(
    [monitor("1", 0, 0, 100, 100), monitor("2", 0, 0, 100, 100)],
    [monitor("3", 0, 0, 100, 100)],
  );
  const view = geometryAt(g, [100, 0]);
  assert.equal(view.groups.local.displays.length, 2);
  assert.equal(view.valid, false);
  assert.match(view.message, /mirrored|overlapping/i);
  // The editor still draws them, so the message points at something on screen.
  assert.deepEqual(
    view.tiles.map((t) => t.id),
    ["1", "2", "3"],
  );
});

test("a grouped drop never keeps an overlap: it resolves to the nearest touching placement or to nothing", () => {
  const g = groups();
  const resolved = (offset) => {
    const p = resolvePlacement(g, grouped(g, offset), { side: "peer" });
    return p && placementOffset(g, p);
  };
  assert.deepEqual(resolved([200, 50]), [200, 50]);
  assert.equal(geometryAt(g, [150, 50]).valid, false);
  assert.deepEqual(resolved([150, 50]), [200, 50]);
  assert.deepEqual(resolved([260, 50]), [200, 50]);
  assert.deepEqual(resolved([0, -140]), [0, -100]);
  for (const offset of [
    [NaN, 0],
    [Infinity, 0],
    [21_000_000, 0],
  ])
    assert.equal(resolvePlacement(g, grouped(g, offset), { side: "peer" }), null);
  assert.equal(resolvePlacement(null, null, { side: "peer" }), null);
});

test("every resolved grouped drop is a valid connected arrangement, wherever it is dropped", () => {
  const g = groups();
  for (let x = -260; x <= 260; x += 37) {
    for (let y = -260; y <= 260; y += 41) {
      const resolved = resolvePlacement(g, grouped(g, [x, y]), { side: "local" });
      assert.ok(resolved, `${x},${y}`);
      const geometry = arrangementGeometry(g, resolved);
      assert.equal(geometry.valid, true, `${x},${y}`);
      assert.equal(geometry.connected, true, `${x},${y}`);
    }
  }
});

test("fit frames the whole arrangement and reports a view that no longer frames it", () => {
  const stage = { width: 400, height: 220 };
  const g = groups();
  const near = all(g, grouped(g, [200, 50]));
  const far = all(g, grouped(g, [4000, 50]));
  const fitted = fitTransform(near, stage);
  assert.equal(transformFits(near, fitted, stage), true);
  assert.equal(transformFits(far, fitted, stage), false);
  assert.equal(transformFits(far, fitTransform(far, stage), stage), true);
  assert.equal(sameTransform(fitted, fitTransform(near, stage)), true);
  assert.equal(sameTransform(fitted, fitTransform(far, stage)), false);
  const box = innerBox(stage);
  for (const rect of [
    ...Object.values(tileRects(near, fitted)),
    ...Object.values(sideRects(near, fitted)),
  ]) {
    assert.ok(rect.x >= box.x - 1 && rect.x + rect.width <= box.x + box.width + 1);
    assert.ok(rect.y >= box.y - 1 && rect.y + rect.height <= box.y + box.height + 1);
  }
});

test("group labels stay on the canvas, off the other computer and off each other", () => {
  const stage = { width: 420, height: 200 };
  const size = { width: 130, height: 16 };
  const g = displayGroups([monitor("1", 0, 0, 200, 100, true)], [monitor("2", 0, 0, 200, 100)]);
  for (const offset of [
    [200, 0],
    [-200, 0],
    [0, 100],
    [0, -100],
  ]) {
    const placed = all(g, grouped(g, offset));
    const rects = sideRects(placed, fitTransform(placed, stage));
    const first = { ...labelPlacement(rects.local, rects.peer, stage, size), ...size };
    const second = {
      ...labelPlacement(rects.peer, rects.local, stage, size, undefined, [first]),
      ...size,
    };
    const where = JSON.stringify(offset);
    for (const [label, other] of [
      [first, rects.peer],
      [second, rects.local],
    ]) {
      assert.notEqual(label.placement, "inside", where);
      assert.ok(label.x >= 0 && label.x + size.width <= stage.width, where);
      assert.ok(label.y >= 0 && label.y + size.height <= stage.height, where);
      assert.equal(boxesOverlap(label, other), false, where);
    }
    assert.equal(boxesOverlap(first, second), false, where);
  }
});

test("names are shortened by measured width, never mid-character, and vanish before they spill", () => {
  assert.equal(truncateToWidth("Built-in Retina Display", 300, measure), "Built-in Retina Display");
  assert.equal(truncateToWidth("Built-in Retina Display", 55, measure), "Buil…");
  assert.equal(truncateToWidth("Built-in Retina Display", 5, measure), "");
  assert.equal(truncateToWidth("🖥🖥🖥 Studio", 25, measure), "🖥…");
  assert.equal(truncateToWidth("", 100, measure), "");
  assert.equal(truncateToWidth("Name", 0, measure), "");
});

test("shortening one measurement at a time asks for the full text first and lands where a measure would", () => {
  const settle = (value, maxWidth) => {
    const steps = truncationSteps(value, maxWidth);
    const asked = [];
    let step = steps.next();
    while (!step.done) {
      asked.push(step.value);
      step = steps.next(measure(step.value));
    }
    return { text: step.value, asked };
  };
  const long = settle("Built-in Retina Display", 55);
  assert.equal(long.text, "Buil…");
  assert.equal(long.asked[0], "Built-in Retina Display");
  assert.ok(long.asked.slice(1).every((candidate) => candidate.endsWith("…")));
  assert.deepEqual(settle("Short", 300), { text: "Short", asked: ["Short"] });
  assert.deepEqual(settle("Name", 0), { text: "", asked: [] });
  for (const [value, maxWidth] of [
    ["Built-in Retina Display", 300],
    ["Built-in Retina Display", 5],
    ["🖥🖥🖥 Studio", 25],
    ["", 100],
  ])
    assert.equal(settle(value, maxWidth).text, truncateToWidth(value, maxWidth, measure));
});

test("the crossing is described in words, and an unconnected arrangement says why", () => {
  const connected = geometryAt(groups(), [200, 50]);
  assert.match(
    describeArrangement(connected),
    /crosses on 2 edges, starting at the right edge of Monitor 1844/,
  );
  const single = geometryAt(
    displayGroups([monitor("1", 0, 0, 200, 100, true)], [monitor("2", 0, 0, 200, 100)]),
    [200, 0],
  );
  assert.equal(
    describeArrangement(single),
    "The pointer crosses on the right edge of Monitor 1, into Monitor 2.",
  );
  assert.match(describeArrangement(geometryAt(groups(), [400, 50])), /touch/i);
});

function boxesOverlap(a, b) {
  return (
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 0 &&
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 0
  );
}

test("an edit pans the kept view instead of rescaling it, and fit restores the ideal frame", () => {
  const stage = { width: 600, height: 600 };
  const g = groups();
  const near = all(g, grouped(g, [200, 50]));
  const moved = all(g, grouped(g, [200, 150]));
  const fitted = fitTransform(near, stage);
  const panned = constrainTransform(moved, fitted, stage);
  assert.equal(panned.scale, fitted.scale);
  assert.equal(transformFits(moved, panned, stage), true);
  assert.equal(sameTransform(panned, fitted), false);
  assert.equal(sameTransform(panned, fitTransform(moved, stage)), false);
  assert.equal(constrainTransform(near, fitted, stage).originY, fitted.originY);
  assert.equal(constrainTransform(all(g, grouped(g, [4000, 50])), fitted, stage), null);
  assert.equal(constrainTransform(near, null, stage), null);
});

const shared = () => {
  const key = "10ac-4123-0000abcd";
  return {
    key,
    local: [
      monitor("1", 0, 0, 200, 100, true),
      { ...monitor("2", 200, 0, 100, 100), monitor: key },
    ],
    peer: [monitor("3", 0, 0, 100, 100, true), { ...monitor("4", 100, 0, 100, 100), monitor: key }],
  };
};

test("a monitor reporting another product code on each input still pairs by vendor, serial and name", () => {
  // The Dell on the HDMI input the Mac uses and the DisplayPort input the PC uses.
  const dell = (id, product, extra = {}) => ({
    ...monitor(id, 100, 0, 100, 100),
    name: "S2719DGF",
    monitor: `10ac-${product}-30305455`,
    ...extra,
  });
  const local = [monitor("1", 0, 0, 100, 100, true), dell("2", "d0e5")];
  const peer = [monitor("3", 0, 0, 100, 100, true), dell("4", "d0e6")];
  const pairs = sharedMonitors(local, peer);
  assert.deepEqual(
    pairs.map((p) => [p.monitor, p.local.id, p.peer.id]),
    [["10ac-d0e5-30305455", "2", "4"]],
  );
  assert.deepEqual(hiddenDisplays(local, peer), ["4"]);
  // The name is the monitor's model either way, so it settles the pairing on both computers alike.
  assert.deepEqual(
    sharedMonitors(peer, local).map((p) => [p.monitor, p.local.id, p.peer.id]),
    [["10ac-d0e5-30305455", "4", "2"]],
  );
  // A placeholder serial names only the model, even when both computers report the same one.
  for (const serial of ["00000000", "01010101"])
    assert.deepEqual(
      sharedMonitors(
        [local[0], dell("2", "d0e5", { monitor: `10ac-d0e5-${serial}` })],
        [peer[0], dell("4", "d0e6", { monitor: `10ac-d0e6-${serial}` })],
      ),
      [],
    );
  // Another serial, another name or another vendor is another monitor.
  for (const other of [
    dell("4", "d0e6", { monitor: "10ac-d0e6-30305456" }),
    dell("4", "d0e6", { name: "S2721DGF" }),
    dell("4", "d0e6", { monitor: "1e6d-d0e6-30305455" }),
    dell("4", "d0e6", { name: "" }),
  ])
    assert.deepEqual(sharedMonitors(local, [peer[0], other]), []);
  // Two such copies on one computer leave it ambiguous which one is the other's.
  assert.deepEqual(sharedMonitors(local, [...peer, dell("5", "d0e7", { origin: [200, 0] })]), []);
  // An exact match pairs first, and a display it paired is never also paired loosely.
  const exact = [monitor("6", 0, 0, 100, 100, true), dell("7", "d0e5"), dell("8", "d0e6")];
  assert.deepEqual(
    sharedMonitors(local, exact).map((p) => [p.local.id, p.peer.id]),
    [["2", "7"]],
  );
});

const inputDell = (id, product, extra = {}) => ({
  ...monitor(id, 100, 0, 100, 100),
  name: "S2719DGF",
  monitor: `10ac-${product}-30305455`,
  ...extra,
});
const sharedIds = (members) =>
  sharedMonitorsAcross(members).map(({ monitor: key, copies }) => [
    key,
    copies.map((copy) => copy.display.id),
  ]);
const assertUniqueMonitors = (members) => {
  const keys = sharedMonitorsAcross(members).map((entry) => entry.monitor);
  assert.equal(new Set(keys).size, keys.length, `monitor ids repeat: ${keys}`);
};

test("a copy on another input joins the exact pair its vendor, serial and name all match", () => {
  const members = (products) =>
    products.map((product, index) => ({
      key: index ? `c${index + 1}` : "local",
      displays: [
        monitor(`${index * 2 + 1}`, 0, 0, 100, 100, true),
        inputDell(`${index * 2 + 2}`, product),
      ],
    }));
  assert.deepEqual(sharedIds(members(["d0e5", "d0e5", "d0e6"])), [
    ["10ac-d0e5-30305455", ["2", "4", "6"]],
  ]);
  // Copies stay in member order wherever the odd input sits.
  assert.deepEqual(sharedIds(members(["d0e6", "d0e5", "d0e5"])), [
    ["10ac-d0e5-30305455", ["2", "4", "6"]],
  ]);
  assert.deepEqual(hiddenDisplaysAcross(members(["d0e6", "d0e5", "d0e5"])), ["4", "6"]);
  // Two exact pairs it matches leave it unclear which one it belongs to.
  const two = members(["d0e5", "d0e5", "d0e6", "d0e6", "d0e7"]);
  assert.deepEqual(sharedIds(two), [
    ["10ac-d0e5-30305455", ["2", "4"]],
    ["10ac-d0e6-30305455", ["6", "8"]],
  ]);
  // A pair whose copies disagree on the name is not that monitor for certain.
  const renamed = members(["d0e5", "d0e5", "d0e6"]);
  renamed[1].displays[1] = inputDell("4", "d0e5", { name: "DELL S2719DGF" });
  assert.deepEqual(sharedIds(renamed), [["10ac-d0e5-30305455", ["2", "4"]]]);
  // A member of the pair showing that identity twice leaves which of its displays matches unclear.
  const doubled = members(["d0e5", "d0e5", "d0e7"]);
  doubled[0].displays.push(inputDell("9", "d0e6", { origin: [200, 0] }));
  assert.deepEqual(sharedIds(doubled), [["10ac-d0e5-30305455", ["2", "4"]]]);
  assert.deepEqual(hiddenDisplaysAcross(doubled), ["4"]);
  // A member of the pair with a second input's copy of it cannot add that one too.
  const twice = members(["d0e5", "d0e5"]);
  twice[1].displays.push(inputDell("9", "d0e6", { origin: [200, 0] }));
  assert.deepEqual(sharedIds(twice), [["10ac-d0e5-30305455", ["2", "4"]]]);
  for (const list of [members(["d0e5", "d0e5", "d0e6"]), two, renamed, doubled, twice])
    assertUniqueMonitors(list);
});

test("a display whose exact key repeats on its own computer never pairs loosely either", () => {
  // Two displays reporting one EDID on the Mac, each matching a copy elsewhere only by name.
  const members = [
    {
      key: "local",
      displays: [
        monitor("1", 0, 0, 100, 100, true),
        inputDell("2", "d0e5"),
        inputDell("3", "d0e5", { name: "S2719DGF (2)", origin: [200, 0] }),
      ],
    },
    { key: "c2", displays: [monitor("4", 0, 0, 100, 100, true), inputDell("5", "d0e6")] },
    {
      key: "c3",
      displays: [
        monitor("6", 0, 0, 100, 100, true),
        inputDell("7", "d0e7", { name: "S2719DGF (2)" }),
      ],
    },
  ];
  assertUniqueMonitors(members);
  assert.deepEqual(sharedIds(members), []);
});

test("a monitor cabled to both computers is drawn once, on the peer's copy unless marked otherwise", () => {
  const { key, local, peer } = shared();
  const pairs = sharedMonitors(local, peer);
  assert.deepEqual(
    pairs.map((p) => [p.monitor, p.local.id, p.peer.id]),
    [[key, "2", "4"]],
  );
  assert.deepEqual(hiddenDisplays(local, peer), ["4"]);
  assert.deepEqual(hiddenDisplays(local, peer, null), ["4"]);
  assert.deepEqual(hiddenDisplays(local, peer, ["2"]), ["2"]);
  // A list is exact: any display can be marked not in use, both copies can, and an unknown id is nothing.
  assert.deepEqual(hiddenDisplays(local, peer, []), []);
  assert.deepEqual(hiddenDisplays(local, peer, ["9"]), []);
  assert.deepEqual(hiddenDisplays(local, peer, ["2", "4"]), ["2", "4"]);
  assert.deepEqual(hiddenDisplays(local, peer, ["1", "4"]), ["1", "4"]);
  // A computer never loses its last display, and two single-display computers both keep theirs.
  assert.deepEqual(hiddenDisplays(local, peer, ["2", "1"]), ["1"]);
  assert.deepEqual(hiddenDisplays(local, [peer[1]]), ["2"]);
  assert.deepEqual(hiddenDisplays(local, [peer[1]], ["4"]), []);
  assert.deepEqual(hiddenDisplays([local[1]], [peer[1]]), []);
  // A key that repeats on one side identifies nothing; a missing key never matches.
  assert.deepEqual(
    sharedMonitors([...local, { ...monitor("5", 0, 100, 100, 100), monitor: key }], peer),
    [],
  );
  assert.deepEqual(sharedMonitors(local, [monitor("6", 0, 0, 100, 100)]), []);
  assert.deepEqual(
    drawnDisplays(local, ["2"], pairs).map((d) => [d.id, d.shared === true]),
    [["1", false]],
  );
  assert.deepEqual(
    drawnDisplays(peer, ["2"], pairs).map((d) => [d.id, d.shared === true]),
    [
      ["3", false],
      ["4", true],
    ],
  );
  const drawnGroups = displayGroups(
    drawnDisplays(local, ["2"], pairs),
    drawnDisplays(peer, ["2"], pairs),
  );
  assert.deepEqual(
    drawnGroups.peer.displays.map((d) => [d.id, d.shared, d.monitor]),
    [
      ["3", false, null],
      ["4", true, key],
    ],
  );
  assert.equal(drawnGroups.local.width, 200);
});

test("a stored layout lists what it left out, and an older one shows the copies its links use", () => {
  const { local, peer } = shared();
  assert.deepEqual(
    hiddenFromLayout(
      { links: [link("1", "3")], arrangement: { positions: [], hidden: ["2"] } },
      local,
      peer,
    ),
    ["2"],
  );
  // An empty list is a choice too: every display in use.
  assert.deepEqual(
    hiddenFromLayout(
      { links: [link("1", "3")], arrangement: { positions: [], hidden: [] } },
      local,
      peer,
    ),
    [],
  );
  assert.deepEqual(hiddenFromLayout({ links: [link("1", "4"), link("4", "1")] }, local, peer), [
    "2",
  ]);
  assert.deepEqual(hiddenFromLayout({ links: [link("2", "3"), link("3", "2")] }, local, peer), [
    "4",
  ]);
  assert.deepEqual(hiddenFromLayout({ links: [link("1", "3")] }, local, peer), ["4"]);
  // Links on both copies leave which computer shows it open, so neither copy leaves.
  assert.deepEqual(hiddenFromLayout({ links: [link("2", "4")] }, local, peer), []);
  assert.deepEqual(hiddenFromLayout({ links: [link("1", "4"), link("2", "3")] }, local, peer), []);
  // An unrelated field on the layout object is simply ignored.
  assert.deepEqual(hiddenFromLayout({ extra: "ignored", links: [link("1", "3")] }, local, peer), [
    "4",
  ]);
  assert.deepEqual(layoutArrangement({ positions: { 1: [0, 0] } }, ["4", "2"]), {
    positions: [{ display: "1", x: 0, y: 0 }],
    hidden: ["2", "4"],
  });
  assert.deepEqual(layoutArrangement({ positions: {} }), {
    positions: [],
    hidden: [],
  });
  // The order localeCompare gives, mixed case and digit runs included.
  const ids = ["b", "A", "a", "10", "9", "\\\\.\\DISPLAY2", "4387096063190498813"];
  const byLocaleCompare = ids.toSorted((a, b) => a.localeCompare(b));
  const placed = layoutArrangement(
    { positions: Object.fromEntries(ids.map((id) => [id, [0, 0]])) },
    ids,
  );
  assert.deepEqual(
    placed.positions.map((entry) => entry.display),
    byLocaleCompare,
  );
  assert.deepEqual(placed.hidden, byLocaleCompare);
});

test("own seams mirror the native edge inheritance", () => {
  const a = { id: "1", name: "A", origin: [-100, -100], size: [200, 100] };
  const b = { id: "2", name: "B", origin: [0, 0], size: [100, 100] };
  assert.deepEqual(
    ownSeams([a, b]).map((s) => [
      s.fromDisplay,
      s.fromEdge,
      s.fromSpan,
      s.toDisplay,
      s.toEdge,
      s.toSpan,
    ]),
    [
      ["1", "bottom", [0.5, 1], "2", "top", [0, 1]],
      ["2", "top", [0, 1], "1", "bottom", [0.5, 1]],
    ],
  );
  assert.deepEqual(ownSeams([a, b], ["2"]), []);
  assert.deepEqual(ownSeams([a, { ...b, origin: [0, 1] }]), []);
});

// --- N-computer groups -----------------------------------------------------

function threeGroups() {
  return computerGroups([
    { key: "c1", displays: [monitor("1", 0, 0, 100, 100, true)] },
    { key: "c2", displays: [monitor("2", 0, 0, 100, 100, true)] },
    { key: "c3", displays: [monitor("3", 0, 0, 100, 100, true)] },
  ]);
}

test("computer groups generalize to any number of members, keyed however the caller names them", () => {
  const g = threeGroups();
  assert.deepEqual(g.order, ["c1", "c2", "c3"]);
  assert.equal(g.byKey.c2, g.c2);
  assert.equal(g.c1.displays[0].id, "1");
  // displayGroups is exactly the two-member case of the same engine.
  const two = displayGroups([monitor("1", 0, 0, 100, 100)], [monitor("2", 0, 0, 100, 100)]);
  assert.deepEqual(two.order, ["local", "peer"]);
  assert.equal(two.local, two.byKey.local);
  // No members, a duplicate key, or a reserved key never makes a valid group set.
  assert.equal(computerGroups([]), null);
  assert.equal(
    computerGroups([
      { key: "c1", displays: [monitor("1", 0, 0, 100, 100)] },
      { key: "c1", displays: [monitor("2", 0, 0, 100, 100)] },
    ]),
    null,
  );
  assert.equal(computerGroups([{ key: "order", displays: [monitor("1", 0, 0, 100, 100)] }]), null);
});

test("three groups seam on every touching pair and never within one group", () => {
  const g = threeGroups();
  const placement = groupedPlacement(g, { c2: [100, 0], c3: [200, 0] });
  const geometry = arrangementGeometry(g, placement);
  assert.equal(geometry.valid, true);
  assert.equal(geometry.connected, true);
  assert.deepEqual(
    geometry.seams.map((s) => [s.fromGroup, s.toGroup]),
    [
      ["c1", "c2"],
      ["c2", "c3"],
    ],
  );
  // c1 and c3 do not touch directly, and no seam is ever reported within a single group.
  assert.ok(!geometry.seams.some((s) => s.fromGroup === "c1" && s.toGroup === "c3"));
  assert.ok(!geometry.seams.some((s) => s.fromGroup === s.toGroup));
});

test("a drop is legal once the moved block touches any other block; full connectivity is only required to apply", () => {
  const g = threeGroups();
  // c2 and c3 touch; c1 sits far from both, so the whole picture is not yet connected.
  const placement = groupedPlacement(g, { c2: [300, 0], c3: [400, 0] });
  const geometry = arrangementGeometry(g, placement);
  assert.equal(geometry.valid, true);
  assert.deepEqual(
    geometry.seams.map((s) => [s.fromGroup, s.toGroup]),
    [["c2", "c3"]],
  );
  assert.equal(geometry.connected, false);
  // The drop itself is still legal: c3 touches c2, which is all a drop ever requires.
  assert.deepEqual(resolvePlacement(g, placement, { group: "c3" }), placement);
});

test("connectivity reaches every group through the whole contact graph, and the message names who is left out", () => {
  const g = threeGroups();
  const placement = groupedPlacement(g, { c2: [100, 0], c3: [10_000, 10_000] });
  const geometry = arrangementGeometry(g, placement);
  assert.equal(geometry.valid, true);
  assert.equal(geometry.connected, false);
  assert.match(geometry.message, /c3/);
  assert.doesNotMatch(geometry.message, /c1|c2/);
});

test("placementOffsets reports every group's offset from the anchor, and rejects anything that is not one rigid move per group", () => {
  const g = threeGroups();
  const placement = groupedPlacement(g, { c2: [100, 0], c3: [200, 0] });
  assert.deepEqual(placementOffsets(g, placement), { c1: [0, 0], c2: [100, 0], c3: [200, 0] });
  // A group with more than one display can be checked for internal rigidity: moving one of its own
  // displays independently of the other breaks the single translation every group must be.
  const pair = computerGroups([
    { key: "c1", displays: [monitor("1", 0, 0, 100, 100, true), monitor("1b", 100, 0, 100, 100)] },
    { key: "c2", displays: [monitor("2", 0, 0, 100, 100, true)] },
  ]);
  const pairPlacement = groupedPlacement(pair, { c2: [200, 0] });
  assert.deepEqual(placementOffsets(pair, pairPlacement), { c1: [0, 0], c2: [200, 0] });
  const skewed = {
    positions: { ...pairPlacement.positions, "1b": [pairPlacement.positions["1b"][0], 5] },
  };
  assert.equal(placementOffsets(pair, skewed), null);
});

test("a saved translation reconstructs by chaining crossings across different group pairs", () => {
  const g = threeGroups();
  const placement = groupedPlacement(g, { c2: [100, 0], c3: [200, 0] });
  const geometry = arrangementGeometry(g, placement);
  assert.equal(geometry.connected, true);
  const crossings = seamCrossings(geometry.seams);
  // The crossing only carries display-level fields; which groups it connects is derived, not stored.
  assert.equal(Object.hasOwn(crossings[0], "fromGroup"), false);
  assert.deepEqual(placementFromCrossings(g, crossings), placement);
  assert.equal(matchesCrossings(g, placement, crossings), true);
  // A crossing set that never reaches c3 cannot place it.
  assert.equal(placementFromCrossings(g, [crossings[0]]), null);
});

test("chain placement seats every group touching what came before it, and a new member can join later", () => {
  const g = threeGroups();
  const chained = chainPlacement(g);
  const geometry = arrangementGeometry(g, chained);
  assert.equal(geometry.valid, true);
  assert.equal(geometry.connected, true);

  const four = computerGroups([
    { key: "c1", displays: [monitor("1", 0, 0, 100, 100, true)] },
    { key: "c2", displays: [monitor("2", 0, 0, 100, 100, true)] },
    { key: "c3", displays: [monitor("3", 0, 0, 100, 100, true)] },
    { key: "c4", displays: [monitor("4", 0, 0, 100, 100, true)] },
  ]);
  const joined = placeNewGroup(four, chained, "c4");
  const finalGeometry = arrangementGeometry(four, joined);
  assert.equal(finalGeometry.valid, true);
  assert.equal(finalGeometry.connected, true);
});

test("a monitor cabled to three computers is drawn once, keeping the local copy by default", () => {
  const key = "10ac-4123-0000abcd";
  // Every member keeps a display of its own besides the shared one, so hiding the shared copy never
  // runs into the "a computer always keeps at least one display" floor.
  const members = [
    {
      key: "local",
      displays: [
        monitor("1", 0, 0, 100, 100, true),
        { ...monitor("2", 100, 0, 100, 100), monitor: key },
      ],
    },
    {
      key: "c2",
      displays: [
        monitor("5", 0, 0, 100, 100, true),
        { ...monitor("3", 100, 0, 100, 100), monitor: key },
      ],
    },
    {
      key: "c3",
      displays: [
        monitor("6", 0, 0, 100, 100, true),
        { ...monitor("4", 100, 0, 100, 100), monitor: key },
      ],
    },
  ];
  const pairs = sharedMonitorsAcross(members);
  assert.equal(pairs.length, 1);
  assert.deepEqual(
    pairs[0].copies.map((c) => [c.key, c.display.id]).toSorted(([a], [b]) => a.localeCompare(b)),
    [
      ["c2", "3"],
      ["c3", "4"],
      ["local", "2"],
    ],
  );
  assert.deepEqual(hiddenDisplaysAcross(members).toSorted(), ["3", "4"]);
  // Explicit choices are exact, same as the two-computer version.
  assert.deepEqual(hiddenDisplaysAcross(members, ["2"]).toSorted(), ["2"]);
  // Lacking a local copy, the first listed member with one wins.
  assert.deepEqual(hiddenDisplaysAcross(members.slice(1)), ["4"]);
});

test("labels for three groups stay on the canvas and clear every other group and label", () => {
  const stage = { width: 640, height: 200 };
  const size = { width: 100, height: 16 };
  const g = threeGroups();
  const placement = groupedPlacement(g, { c2: [110, 0], c3: [220, 0] });
  const placed = tiles(g, placement);
  const rects = groupRects(placed, fitTransform(placed, stage));
  const placedLabels = [];
  for (const key of ["c1", "c2", "c3"]) {
    const others = Object.entries(rects)
      .filter(([k]) => k !== key)
      .map(([, r]) => r);
    const label = {
      ...labelPlacement(rects[key], others[0], stage, size, undefined, [
        ...others.slice(1),
        ...placedLabels,
      ]),
      ...size,
    };
    for (const other of [...others, ...placedLabels])
      assert.equal(boxesOverlap(label, other), false, key);
    assert.ok(label.x >= 0 && label.x + size.width <= stage.width, key);
    assert.ok(label.y >= 0 && label.y + size.height <= stage.height, key);
    placedLabels.push(label);
  }
});
