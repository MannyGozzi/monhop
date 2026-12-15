import assert from "node:assert/strict";
import test from "node:test";

import { placementOffset } from "./arrangement-model.mjs";
import {
  CANVAS_MARGIN,
  arrangementMotion,
  canvasInsets,
  carryTransform,
  composeWithCard,
  createDashboardArrangement,
  createLocalPicture,
  dashboardCaption,
  DRAWN_DISPLAYS_CAPTION,
  extentLabel,
  flipFrom,
  localDisplayTiles,
  restingCarry,
  savedDashboardArrangement,
  slotTile,
} from "./dashboard-arrangement.mjs";
import { installFakeDom } from "./fake-dom.test-support.mjs";

installFakeDom();

function threeSetup() {
  return {
    saved: true,
    members: [
      {
        key: "local",
        displays: [
          { id: "1", name: "This display", origin: [-100, -50], size: [100, 100], primary: true },
        ],
      },
      {
        key: "c2",
        displays: [
          { id: "2", name: "Middle display", origin: [0, 0], size: [100, 100], primary: true },
        ],
      },
      {
        key: "c3",
        displays: [
          { id: "3", name: "Third display", origin: [0, 0], size: [100, 100], primary: true },
        ],
      },
    ],
    previewLayout: {
      links: [
        {
          fromDisplay: "1",
          fromEdge: "right",
          fromSpan: [0, 1],
          toDisplay: "2",
          toEdge: "left",
          toSpan: [0, 1],
          hysteresis: 1,
        },
        {
          fromDisplay: "2",
          fromEdge: "left",
          fromSpan: [0, 1],
          toDisplay: "1",
          toEdge: "right",
          toSpan: [0, 1],
          hysteresis: 1,
        },
        {
          fromDisplay: "2",
          fromEdge: "right",
          fromSpan: [0, 1],
          toDisplay: "3",
          toEdge: "left",
          toSpan: [0, 1],
          hysteresis: 1,
        },
        {
          fromDisplay: "3",
          fromEdge: "left",
          fromSpan: [0, 1],
          toDisplay: "2",
          toEdge: "right",
          toSpan: [0, 1],
          hysteresis: 1,
        },
      ],
    },
  };
}

const edges = {
  left: ["right", [-100, 0]],
  right: ["left", [100, 0]],
  top: ["bottom", [0, -100]],
  bottom: ["top", [0, 100]],
};

function setup(edge = "right") {
  const [destinationEdge] = edges[edge];
  return {
    saved: true,
    localDisplays: [
      { id: "1", name: "This display", origin: [-100, -50], size: [100, 100], primary: true },
    ],
    peerDisplays: [
      { id: "2", name: "Saved display", origin: [0, 0], size: [100, 100], primary: true },
    ],
    previewLayout: {
      links: [
        {
          fromDisplay: "1",
          fromEdge: edge,
          fromSpan: [0, 1],
          toDisplay: "2",
          toEdge: destinationEdge,
          toSpan: [0, 1],
          hysteresis: 1,
        },
        {
          fromDisplay: "2",
          fromEdge: destinationEdge,
          fromSpan: [0, 1],
          toDisplay: "1",
          toEdge: edge,
          toSpan: [0, 1],
          hysteresis: 1,
        },
      ],
    },
  };
}

test("saved dashboard arrangements preserve the crossing edge and offset", () => {
  for (const [edge, [, offset]] of Object.entries(edges)) {
    const value = setup(edge);
    const result = savedDashboardArrangement(value);
    assert.equal(result.available, true, edge);
    assert.deepEqual(placementOffset(result.groups, result.placement), offset, edge);
    assert.equal(result.seams.length, 1, edge);
    assert.equal(result.seams[0].fromEdge, edge, edge);
  }
});

test("saved preview keeps each computer's monitor geometry unchanged", () => {
  const value = setup();
  value.localDisplays.push({
    id: "3",
    name: "This side display",
    origin: [0, 50],
    size: [100, 100],
    primary: false,
  });
  value.previewLayout = {
    links: [
      {
        fromDisplay: "3",
        fromEdge: "right",
        fromSpan: [0, 1],
        toDisplay: "2",
        toEdge: "left",
        toSpan: [0, 1],
        hysteresis: 1,
      },
      {
        fromDisplay: "2",
        fromEdge: "left",
        fromSpan: [0, 1],
        toDisplay: "3",
        toEdge: "right",
        toSpan: [0, 1],
        hysteresis: 1,
      },
    ],
  };
  const before = structuredClone(value);
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, true);
  assert.deepEqual(value, before);
  assert.deepEqual(
    result.groups.local.displays.map((display) => [
      display.id,
      display.x,
      display.y,
      display.width,
      display.height,
    ]),
    [
      ["1", 0, 0, 100, 100],
      ["3", 100, 100, 100, 100],
    ],
  );
  assert.deepEqual([result.groups.local.width, result.groups.local.height], [200, 200]);
});

test("saved positions are drawn where they were applied, and a stale save falls back to the crossings", () => {
  const value = setup();
  value.previewLayout.arrangement = {
    positions: [
      { display: "1", x: 0, y: 0 },
      { display: "2", x: 100, y: 0 },
    ],
  };
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, true);
  assert.deepEqual(
    result.tiles.map((tile) => [tile.id, tile.x, tile.y]),
    [
      ["1", 0, 0],
      ["2", 100, 0],
    ],
  );
  assert.equal(result.seams.length, 1);

  // A position naming a display that no longer exists cannot cover every connected display, so the
  // translation is rebuilt from the crossings instead of trusting the stale positions.
  const stale = structuredClone(value);
  stale.previewLayout.arrangement.positions.push({ display: "9", x: 0, y: 300 });
  const fallback = savedDashboardArrangement(stale);
  assert.equal(fallback.available, true);
  assert.deepEqual(
    fallback.tiles.map((tile) => [tile.id, tile.x, tile.y]),
    [
      ["1", 0, 0],
      ["2", 100, 0],
    ],
  );
});

test("missing, stale, or malformed saved details get an honest unavailable preview", () => {
  const valid = setup();
  const cases = [
    { ...valid, previewLayout: null },
    // An odd link count has no reciprocal half.
    { ...valid, previewLayout: { links: [valid.previewLayout.links[0]] } },
    // Spans that no longer mirror each other are not a real reciprocal pair.
    {
      ...valid,
      previewLayout: {
        links: valid.previewLayout.links.map((link) => ({ ...link, fromSpan: [0, 0.5] })),
      },
    },
    // A link naming a display that does not exist breaks the reciprocal match.
    {
      ...valid,
      previewLayout: {
        links: [
          { ...valid.previewLayout.links[0], fromDisplay: "9" },
          valid.previewLayout.links[1],
        ],
      },
    },
    { ...valid, peerDisplays: [{ ...valid.peerDisplays[0], id: "1" }] },
  ];
  for (const value of cases) {
    const result = savedDashboardArrangement(value);
    assert.equal(result.available, false);
    assert.match(result.message, /saved|review|valid/i);
  }
});

test("a layout with no crossing yet still draws both computers' displays, just unconnected", () => {
  const value = setup();
  value.previewLayout = { links: [] };
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, true);
  assert.equal(result.noCrossingYet, true);
  assert.deepEqual(result.seams, []);
  assert.deepEqual(result.tiles.map((tile) => tile.id).toSorted(), ["1", "2"]);
  // The caption says what is missing rather than warning that the saved details need a review.
  assert.equal(dashboardCaption(result), "No crossing yet. Arrange the displays to connect them.");
  assert.equal(dashboardCaption(savedDashboardArrangement(setup())), DRAWN_DISPLAYS_CAPTION);
});

test("a redrawn viewport knows which displays moved, and which ones are new on screen", () => {
  const before = { 1: { x: 0, y: 0 }, 2: { x: 100, y: 0 } };
  const after = { 1: { x: 0, y: 0.2 }, 2: { x: 140, y: 30 }, 3: { x: 260, y: 0 } };
  const motion = arrangementMotion(before, after);
  // A display that stayed put, give or take a rounding difference, is left alone.
  assert.deepEqual(Object.keys(motion.moved), ["2"]);
  // The delta is where it was minus where it now is: the offset the move starts from.
  assert.deepEqual(motion.moved["2"], [-40, -30]);
  assert.deepEqual(motion.entered, ["3"]);
  // The first drawing has everything arriving and nothing moving.
  assert.deepEqual(arrangementMotion(undefined, after), { moved: {}, entered: ["1", "2", "3"] });
  // A display that vanished left with its node, so it is neither moved nor entering.
  assert.deepEqual(arrangementMotion(before, {}), { moved: {}, entered: [] });
});

test("the dashboard preview and the editor draw through one shared renderer", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["dashboard-arrangement.mjs", "arrangement-view.mjs"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, /from "\.\/arrangement-render\.mjs"/, file);
    assert.doesNotMatch(source, /createElementNS/, file);
  }
});

test("a monitor cabled to both computers is previewed once, on the local copy unless marked otherwise", () => {
  const key = "10ac-4123-0000abcd";
  const saved = setup("right");
  saved.localDisplays = [
    saved.localDisplays[0],
    { id: "3", name: "Desk", origin: [-100, 50], size: [100, 100], primary: false, monitor: key },
  ];
  saved.peerDisplays = [
    saved.peerDisplays[0],
    { id: "4", name: "Desk", origin: [100, 0], size: [100, 100], primary: false, monitor: key },
  ];
  // No hidden ids saved and the crossing never touches the shared monitor: this computer keeps its
  // own copy by default and the peer's is left out of the picture.
  let preview = savedDashboardArrangement(saved);
  assert.equal(preview.available, true);
  assert.deepEqual(preview.tiles.map((tile) => [tile.id, tile.side, tile.shared]).toSorted(), [
    ["1", "local", false],
    ["2", "peer", false],
    ["3", "local", true],
  ]);
  // Saved positions that hide this computer's copy draw the peer's instead.
  saved.previewLayout.arrangement = {
    positions: [
      { display: "1", x: 0, y: 0 },
      { display: "2", x: 100, y: 0 },
      { display: "4", x: 200, y: 0 },
    ],
    hidden: ["3"],
  };
  preview = savedDashboardArrangement(saved);
  assert.equal(preview.available, true);
  assert.deepEqual(preview.tiles.map((tile) => [tile.id, tile.side, tile.shared]).toSorted(), [
    ["1", "local", false],
    ["2", "peer", false],
    ["4", "peer", true],
  ]);
  assert.deepEqual(preview.placement.positions["4"], [200, 0]);
});

test("a 3-member saved preview keeps each member's geometry and seams", () => {
  const value = threeSetup();
  const before = structuredClone(value);
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, true);
  // The setup a screen hands in is read, never mutated.
  assert.deepEqual(value, before);
  assert.deepEqual(result.groups.order, ["local", "c2", "c3"]);
  assert.equal(result.groups.c2.displays[0].id, "2");
  assert.equal(result.seams.length, 2);
  assert.deepEqual(
    result.seams.map((seam) => [seam.fromGroup, seam.toGroup]),
    [
      ["local", "c2"],
      ["c2", "c3"],
    ],
  );
  assert.deepEqual(result.tiles.map((tile) => tile.id).toSorted(), ["1", "2", "3"]);
});

test("a 3-member preview with no crossing yet still draws all three, unconnected", () => {
  const value = threeSetup();
  value.previewLayout = { links: [] };
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, true);
  assert.equal(result.noCrossingYet, true);
  assert.deepEqual(result.seams, []);
  assert.deepEqual(result.tiles.map((tile) => tile.id).toSorted(), ["1", "2", "3"]);
});

test("a 3-member preview goes unavailable when the saved crossings never reach every member", () => {
  const value = threeSetup();
  // Only local and c2 are linked; c3 has no crossing to anyone, so no single placement can be built.
  value.previewLayout = { links: value.previewLayout.links.slice(0, 2) };
  const result = savedDashboardArrangement(value);
  assert.equal(result.available, false);
  assert.match(result.message, /geometry/i);
});

test("a 3-member preview goes unavailable when a member is malformed or two members' ids collide", () => {
  const missingKey = structuredClone(threeSetup());
  missingKey.members[1] = { displays: missingKey.members[1].displays };
  assert.equal(savedDashboardArrangement(missingKey).available, false);

  const collidingIds = structuredClone(threeSetup());
  collidingIds.members[2].displays[0].id = "1";
  assert.equal(savedDashboardArrangement(collidingIds).available, false);

  assert.equal(savedDashboardArrangement({ saved: true, members: [] }).available, false);
});

test("motion is tracked per display, so a three-member viewport knows which member's screen moved or newly arrived", () => {
  // Ids "1", "2" and "3" here each belong to a different member (see threeSetup above); a joining
  // fourth computer's display "4" is reported as entering, and only the member that actually moved
  // ("2") is reported as moved.
  const before = { 1: { x: 0, y: 0 }, 2: { x: 100, y: 0 }, 3: { x: 200, y: 0 } };
  const after = {
    1: { x: 0, y: 0 },
    2: { x: 100, y: 40 },
    3: { x: 200, y: 0 },
    4: { x: 300, y: 0 },
  };
  const motion = arrangementMotion(before, after);
  assert.deepEqual(Object.keys(motion.moved), ["2"]);
  assert.deepEqual(motion.entered, ["4"]);
});

test("canvas insets grow with the stage and keep half of it for the picture", () => {
  const small = canvasInsets({ width: 400, height: 300 });
  assert.deepEqual(small, {
    top: CANVAS_MARGIN.top,
    right: CANVAS_MARGIN.side,
    bottom: CANVAS_MARGIN.bottom,
    left: CANVAS_MARGIN.side,
  });
  const large = canvasInsets({ width: 2000, height: 1000 });
  assert.equal(large.left, 2000 * CANVAS_MARGIN.share);
  assert.equal(large.top, 1000 * CANVAS_MARGIN.share);
  assert.equal(
    canvasInsets({ width: 400, height: 300 }, { ruler: true }).bottom,
    CANVAS_MARGIN.bottom + CANVAS_MARGIN.ruler,
  );
  assert.equal(
    canvasInsets({ width: 400, height: 300 }, { reserve: 900 }).bottom,
    CANVAS_MARGIN.bottom + 150,
  );
});

test("this computer's displays stand side by side on one baseline", () => {
  const tiles = localDisplayTiles([
    { name: "Built-in", width: 1728, height: 1117, primary: true },
    { name: "", width: 2560, height: 1440 },
    { name: "Broken", width: 0, height: 900 },
  ]);
  assert.deepEqual(
    tiles.map((tile) => [tile.id, tile.name, tile.x, tile.y, tile.primary, tile.group]),
    [
      ["local-0", "Built-in", 0, 1440 - 1117, true, "local"],
      ["local-1", "Display", 1728 + 2560 * 0.06, 0, false, "local"],
    ],
  );
  assert.deepEqual(localDisplayTiles(null), []);
});

test("the pairing slot sits right of the arrangement, bottom aligned, at the average width", () => {
  const tiles = [
    { id: "a", x: 0, y: 0, width: 2000, height: 1000 },
    { id: "b", x: 2000, y: 200, width: 1000, height: 800 },
  ];
  const slot = slotTile(tiles);
  assert.equal(slot.width, 1500);
  assert.equal(slot.height, 1500 * (10 / 16));
  assert.equal(slot.x, 3000 + 1500 * 0.2);
  assert.equal(slot.y + slot.height, 1000);
  assert.equal(slotTile([]).id, "slot");
});

test("the ruler reads the whole arrangement's size", () => {
  assert.equal(
    extentLabel([
      { x: 0, y: 0, width: 2560, height: 1440 },
      { x: 2560, y: 300, width: 1920, height: 1080 },
    ]),
    "4480 × 1440",
  );
  assert.equal(extentLabel([]), "");
});

test("a refit carries the picture from where it was drawn", () => {
  const from = { scale: 0.1, originX: 40, originY: 60 };
  assert.ok(restingCarry(carryTransform({ scale: 1, x: 0, y: 0 }, from, from)));
  const to = { scale: 0.05, originX: 20, originY: 30 };
  const carry = carryTransform({ scale: 1, x: 0, y: 0 }, from, to);
  assert.equal(carry.scale, 2);
  // A display at desktop (100, 100) was drawn at (50, 70); under the carry it starts there again.
  assert.equal(carry.scale * (to.originX + 100 * to.scale) + carry.x, 50);
  assert.equal(carry.scale * (to.originY + 100 * to.scale) + carry.y, 70);
  assert.ok(!restingCarry(carry));
});

test("a moved display starts from the inverse of its move", () => {
  assert.deepEqual(
    flipFrom({ x: 10, y: 20, width: 100, height: 50 }, { x: 30, y: 10, width: 50, height: 50 }),
    { x: -20, y: 10, scaleX: 2, scaleY: 1 },
  );
});

test("a picture and its card are centred as one block", () => {
  const fit = { scale: 0.1, originX: 0, originY: 0 };
  const extent = { x: 0, y: 40, width: 300, height: 100 };
  const { fit: moved, cardTop } = composeWithCard(fit, extent, { width: 600, height: 600 }, 150);
  // The block is a 24 px label band, the 100 px picture, a 28 px gap and the 150 px card.
  const start = (600 - (24 + 100 + 28 + 150)) / 2;
  assert.equal(moved.originY, start + 24 - 40);
  assert.equal(cardTop, Math.round(start + 24 + 100 + 28));
  assert.deepEqual(composeWithCard(fit, extent, { width: 600, height: 600 }, 0), {
    fit,
    cardTop: null,
  });
});

test("a renamed computer is relabelled in place on the canvas picture", () => {
  const stage = { width: 900, height: 600 };
  const names = (peer) => ({ local: "Studio Mac", peer, stage });
  const picture = createDashboardArrangement(setup(), names("Old desk"));
  const groupOf = (key) => picture.element.querySelector(`.arrangement-group[data-group="${key}"]`);
  const scene = picture.element.querySelector(".arrangement-scene");
  const svg = picture.element.querySelector("svg");
  const peerGroup = groupOf("peer");
  picture.update(names("New desk"));
  assert.match(svg.getAttribute("aria-label"), /New desk/);
  assert.equal(groupOf("peer"), peerGroup, "the drawing stays; only its words change");
  assert.equal(groupOf("peer").getAttribute("aria-label"), "New desk");
  assert.match(groupOf("peer").querySelector(".arrangement-group-label").textContent, /New desk/);
  assert.equal(picture.element.querySelector(".arrangement-scene"), scene);
  assert.equal(groupOf("local").getAttribute("aria-label"), "Studio Mac");
});

test("this computer's own picture follows its new name", () => {
  const reported = [{ name: "Built-in", width: 1512, height: 982, primary: true }];
  const picture = createLocalPicture(reported, {
    local: "Studio Mac",
    stage: { width: 900, height: 600 },
  });
  picture.update({ local: "Desk Mac" });
  assert.equal(
    picture.element.querySelector("svg").getAttribute("aria-label"),
    "Desk Mac's displays",
  );
  const group = picture.element.querySelector('.arrangement-group[data-group="local"]');
  assert.equal(group.getAttribute("aria-label"), "Desk Mac");
});

// The opacities a node's running fade passes through.
function opacities(node) {
  return node
    .getAnimations()[0]
    ?.effect.getKeyframes()
    .map((frame) => frame.opacity);
}

test("a rename after the drawing settled cross-fades the old label out and the new one in", () => {
  const motion = { enabled: () => true, ms: () => 200, ease: () => "ease-out" };
  const stage = { width: 900, height: 600 };
  const names = (peer) => ({ local: "Studio Mac", peer, stage, motion });
  const picture = createDashboardArrangement(setup(), names("Old desk"));
  const group = picture.element.querySelector('.arrangement-group[data-group="peer"]');
  for (const node of picture.element.querySelectorAll("*"))
    for (const animation of node.getAnimations()) animation.finish();
  picture.update(names("New desk"));
  const labels = group.querySelectorAll(".arrangement-group-label");
  assert.equal(labels.length, 2, "both labels are drawn while they cross");
  const [incoming, outgoing] = labels;
  assert.match(incoming.textContent, /New desk/);
  assert.match(outgoing.textContent, /Old desk/);
  assert.equal(outgoing.dataset.exit, "true");
  assert.deepEqual(opacities(incoming), [0, 1]);
  assert.deepEqual(opacities(outgoing), [1, 0]);
  outgoing.getAnimations()[0].finish();
  assert.equal(outgoing.isConnected, false);
  // Renamed again halfway through its fade, the label fading in leaves from what it shows.
  incoming.getAnimations()[0].effect.getComputedTiming = () => ({ progress: 0.5 });
  picture.update(names("Third desk"));
  const [latest, leaving] = group.querySelectorAll(".arrangement-group-label");
  assert.match(latest.textContent, /Third desk/);
  assert.equal(leaving, incoming);
  assert.deepEqual(opacities(leaving), [0.5, 0]);
});

test("a refit during a rename cross-fade carries both labels on from what they show", () => {
  const motion = { enabled: () => true, ms: () => 200, ease: () => "ease-out" };
  const names = (peer) => ({
    local: "Studio Mac",
    peer,
    stage: { width: 900, height: 600 },
    motion,
  });
  const picture = createDashboardArrangement(setup(), names("Old desk"));
  for (const node of picture.element.querySelectorAll("*"))
    for (const animation of node.getAnimations()) animation.finish();
  picture.update(names("New desk"));
  const peerLabels = () =>
    picture.element.querySelectorAll(
      '.arrangement-group[data-group="peer"] .arrangement-group-label',
    );
  for (const label of peerLabels())
    label.getAnimations()[0].effect.getComputedTiming = () => ({ progress: 0.5 });
  picture.refit({ width: 800, height: 500 });
  const [incoming, outgoing] = peerLabels();
  assert.match(incoming?.textContent ?? "", /New desk/);
  assert.match(outgoing?.textContent ?? "", /Old desk/, "the outgoing label survives the redraw");
  assert.equal(outgoing.dataset.exit, "true");
  assert.deepEqual(opacities(incoming), [0.5, 1]);
  assert.deepEqual(opacities(outgoing), [0.5, 0]);
});
