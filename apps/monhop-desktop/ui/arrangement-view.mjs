import {
  arrangementBounds,
  arrangementGeometry,
  constrainTransform,
  describeArrangement,
  groupRects,
  movePlacement,
  movingIds,
  resolvePlacement,
  samePlacement,
  sameTransform,
  snapPlacement,
  tileRects,
  tiles,
} from "./arrangement-model.mjs";
import {
  createGroupLabelNode,
  createGroupNode,
  createGuideLayer,
  createLegend,
  carriedPlace,
  createOutlineNode,
  createSeamOverlay,
  createSeamPreview,
  createTilePaint,
  labelBoxes,
  GLIDE_MOTION,
  matrixOf,
  SPRING_MOTION,
  seamPlaces,
  tileMarks,
  refineText,
  removeAfterAnimation,
  setPosition,
  svgNode,
  watchSize,
} from "./arrangement-render.mjs";
import { revealPanel, setRevealOpen } from "./accordion.mjs";
import { motionEase, motionEnabled, motionMs } from "./dom.mjs";
import { icon } from "./icons.mjs";
import {
  cappedFit,
  groupAriaText,
  heldShift,
  membersFromOptions,
  nudgePixels,
  nudgeTarget,
  tileAriaText,
} from "./arrangement-view-model.mjs";

const MIN_STAGE_WIDTH = 280;
const MIN_STAGE_HEIGHT = 190;
const SNAP_PIXELS = 14;
// Below this a group moved or resized by a rounding difference, not a change worth animating.
const GROUP_MOVE_EPSILON = 0.5;
const INSTRUCTIONS =
  "Drag a computer against another; the edge where they touch is where the pointer crosses. With a computer selected, arrow keys nudge it and Shift with an arrow moves it further. Click a display to choose which of its computer's displays are in use.";
const HINT = "Drag to move, click a display for options";
// A press lifts its group once the pointer travels this far; a release short of it is a click.
const DRAG_SLOP = 4;
// Room around the arrangement: a label band above, the legend strip below, air at the sides.
const EDIT_INSETS = Object.freeze({ top: 32, right: 24, bottom: 48, left: 24 });
const LABEL_INSETS = Object.freeze({ top: 0, right: 8, bottom: 0, left: 8 });

// Only one editor is mounted at a time, so the fitted view survives the rebuild a commit triggers.
let storedView = null;
let refitNext = true;

function shapeOf(value) {
  return `${value.tiles.map((t) => `${t.id}:${t.group ?? t.side}:${t.x}:${t.y}:${t.width}:${t.height}`).join(",")}`;
}

function focusKeyOf(node) {
  return node?.dataset?.focusKey ?? null;
}

function emptyPreview() {
  const layer = svgNode("g");
  layer.classList.add("arrangement-preview");
  return layer;
}

// Which groups are on screen for the first time, and which are gone (their last node is handed to
// the leaving layer instead of being discarded).
function groupChanges(previous, current) {
  const entered = Object.keys(current ?? {}).filter((key) => !previous?.[key]);
  const left = Object.keys(previous ?? {}).filter((key) => !current?.[key]);
  return { entered, left };
}

function sameSize(a, b) {
  return Boolean(a && b) && a.width === b.width && a.height === b.height;
}

function stageBox(box) {
  return {
    width: Math.max(MIN_STAGE_WIDTH, Math.round(box?.width || MIN_STAGE_WIDTH)),
    height: Math.max(MIN_STAGE_HEIGHT, Math.round(box?.height || MIN_STAGE_HEIGHT)),
  };
}

// How far a group is into its enter animation, or null once it has finished or never entered.
function enterElapsed(node) {
  if (node.dataset.motion !== "enter") return null;
  const running = node
    .getAnimations({ subtree: true })
    .find((animation) => "animationName" in animation && animation.playState === "running");
  return running ? running.currentTime : null;
}

function resting(from, to) {
  return (
    Math.abs(from.x - to.x) < GROUP_MOVE_EPSILON &&
    Math.abs(from.y - to.y) < GROUP_MOVE_EPSILON &&
    Math.abs(from.width - to.width) < GROUP_MOVE_EPSILON &&
    Math.abs(from.height - to.height) < GROUP_MOVE_EPSILON
  );
}

function memberMaps(members) {
  const labels = {};
  const platforms = {};
  const tones = {};
  for (const key of members.order) {
    labels[key] = members.byKey[key].label;
    platforms[key] = members.byKey[key].platform;
    tones[key] = members.byKey[key].tone;
  }
  return { labels, platforms, tones };
}

export function createArrangementView(options) {
  let arrangement = options.arrangement;
  let shared = Array.isArray(options.shared) ? options.shared : [];
  let members = membersFromOptions(options) ?? membersFromOptions({});
  let { labels, platforms, tones } = memberMaps(members);
  let labelDetails = options.labelDetails ?? {};
  let disabled = options.disabled === true;
  let handlers = {
    onCommit: options.onCommit,
    onReset: options.onReset,
    onShowMonitor: options.onShowMonitor,
    onPickDisplay: options.onPickDisplay,
    onLift: options.onLift,
    onScene: options.onScene,
  };
  // The display a menu was opened from, ringed while it stays open.
  let selectedDisplay = options.selectedDisplay ?? null;

  const root = document.createElement("section");
  root.className = "arrangement-editor";
  root.setAttribute("aria-labelledby", "arrangement-title");

  const heading = document.createElement("div");
  heading.className = "arrangement-heading";
  const title = document.createElement("h3");
  title.id = "arrangement-title";
  title.textContent = "Arrange displays";
  const status = document.createElement("p");
  status.className = "arrangement-status";
  status.setAttribute("aria-live", "polite");
  heading.append(title, status);

  // The full instructions are what assistive technology reads; the stage shows a short hint.
  const instructions = document.createElement("p");
  instructions.id = "arrangement-instructions";
  instructions.className = "visually-hidden";
  instructions.textContent = INSTRUCTIONS;

  const stage = document.createElement("div");
  stage.className = "arrangement-stage";
  stage.dataset.sharedTransition = "active-arrangement";

  const svg = svgNode("svg");
  svg.classList.add("arrangement-canvas");
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", "Display arrangement");
  svg.setAttribute("aria-describedby", "arrangement-instructions");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const paint = createTilePaint();
  svg.append(paint.defs);
  const seams = createSeamOverlay({ enabled: motionEnabled, ms: motionMs, ease: motionEase });
  stage.append(svg, seams.element);

  let legend = legendFor(false);
  stage.append(legend);
  function legendFor(withShared) {
    const strip = createLegend([
      { kind: "hint", label: HINT },
      { kind: "primary", label: "Primary display" },
      ...(withShared ? [{ kind: "shared", label: "Cabled to both" }] : []),
      { kind: "seam", label: "Pointer crossing" },
    ]);
    strip.title = INSTRUCTIONS;
    return strip;
  }

  // One row per monitor cabled to more than one computer: which computer shows on it decides which one draws it.
  const sharedRow = document.createElement("div");
  sharedRow.className = "arrangement-shared";
  const sharedPanel = revealPanel(sharedRow);
  let sharedSignature = null;

  const controls = document.createElement("div");
  controls.className = "arrangement-controls";
  controls.setAttribute("aria-label", "Arrangement actions");
  const spacer = document.createElement("span");
  spacer.className = "arrangement-controls-spacer";
  const reset = controlButton(
    "Reset",
    options.resetHint ?? "Restore the last applied arrangement",
    disabled || options.canReset !== true,
  );
  // The Apply bar re-homes both on every render; their focus keys let that render hand focus back.
  reset.dataset.arrangementReset = "true";
  reset.dataset.focusKey = "arrangement-reset";
  reset.addEventListener("click", () => {
    refitNext = true;
    handlers.onReset?.();
  });
  const fit = controlButton("Fit", "Fit every computer in this canvas", false);
  fit.dataset.arrangementFit = "true";
  fit.dataset.focusKey = "arrangement-fit";
  fit.addEventListener("click", () => {
    refitNext = true;
    renderScene();
  });
  controls.append(spacer, reset, fit);

  root.append(heading, instructions, stage, sharedPanel, controls);

  if (!arrangement?.groups?.order?.length || !arrangement.placement) {
    status.textContent = arrangement?.message || "These displays cannot be arranged yet.";
    stage.dataset.state = "empty";
    const empty = document.createElement("p");
    empty.className = "arrangement-empty";
    empty.textContent =
      "No displays to arrange. Reconnect every computer, then come back to this step.";
    stage.append(empty);
    for (const control of controls.querySelectorAll("button")) control.disabled = true;
    return { element: root, update() {}, destroy() {} };
  }

  let groups = arrangement.groups;
  let pending = null;
  let destroyed = false;
  let drag = null;
  let transform = null;
  let stageSize = { width: MIN_STAGE_WIDTH, height: MIN_STAGE_HEIGHT };
  let rects = { tiles: {}, groups: {} };
  let nodes = {};
  let rendered = { shape: null, scale: null, disabled: null };
  // What the last render drew from and at which stage size; a render with both unchanged is skipped.
  let drawnFor = null;
  // The stage size the resize watch last saw, and how far a glide holding the drawing moved it.
  let observed = null;
  let held = null;
  // A drag just ended: the next render carries each group and its crossings from where they show,
  // and a crossing on the dropped group rides with it rather than with the group it lands against.
  let landing = false;
  // What that carry moves on, and the stage foot's slide with the Apply bar.
  let landingMotion = SPRING_MOTION;
  let footSlides = [];
  let dropped = null;
  let groupLayer = null;
  // Each group's running spring to its place, cancelled when a new one starts or the group lifts.
  const groupGlides = new WeakMap();
  // The crossings drawn last, where the overlay lays them.
  let places = [];
  let previewLayer = null;
  let guideLayer = null;
  // A block that leaves the group keeps fading here after `nodes`/`groupLayer` no longer hold it;
  // it removes itself once its leave animation stops, so this layer persists across rebuilds.
  const leavingLayer = svgNode("g");
  leavingLayer.classList.add("arrangement-leaving");
  leavingLayer.setAttribute("aria-hidden", "true");
  let announced = "";

  const stageWatch = watchSize(stage, { change: holdScene, settle: () => renderScene() });

  function announce(message) {
    if (message === announced) return;
    announced = message;
    status.textContent = message;
    // The status is one quiet line; the whole sentence stays a hover away.
    status.title = message;
  }

  function restingStatus() {
    announce(
      arrangement.connected
        ? describeArrangement(arrangement)
        : arrangement.message || "These computers are not connected yet.",
    );
  }

  // `bounds` is the stage's own box, which the viewBox `size` may exceed on a very small stage.
  function setViewBox(x, y, size, bounds) {
    svg.setAttribute("viewBox", `${x} ${y} ${size.width} ${size.height}`);
    seams.frame({ x, y, ...size }, bounds);
  }

  // While the stage glides the drawing keeps its scale and follows the centre the refit will give
  // it, by viewBox alone; the render once the stage settles refits from where it is held.
  function holdScene(size) {
    observed = size.width && size.height ? size : null;
    if (destroyed || drag || !drawnFor?.transform || !observed) return;
    const next = stageBox(observed);
    held = sameSize(next, drawnFor.size)
      ? null
      : heldShift(
          drawnFor.transform,
          cappedFit(arrangement.tiles, next, EDIT_INSETS),
          arrangementBounds(arrangement.tiles),
        );
    setViewBox(held ? -held.x : 0, held ? -held.y : 0, next, observed);
  }

  function contentSignature() {
    return JSON.stringify([
      arrangement.tiles,
      arrangement.seams,
      arrangement.connected,
      arrangement.valid,
      arrangement.message,
      labels,
      platforms,
      tones,
      labelDetails,
      disabled,
      shared,
    ]);
  }

  function renderShared({ instant = false } = {}) {
    const withShared = arrangement.tiles.some((tile) => tile.shared);
    if (Boolean(legend.dataset.shared) !== withShared) {
      const next = legendFor(withShared);
      if (withShared) next.dataset.shared = "true";
      legend.replaceWith(next);
      legend = next;
    }
    // A block on its way out keeps what it last showed while it glides shut. The same monitors
    // and computers keep their controls, so a choice glides its thumb instead of being redrawn.
    const signature = JSON.stringify([
      shared.map((choice) => [choice.monitor, choice.name]),
      groups.order.map((key) => labels[key]),
    ]);
    if (shared.length && signature !== sharedSignature) {
      sharedSignature = signature;
      sharedRow.replaceChildren(...shared.map(sharedItem));
    }
    for (const choice of shared) refreshShared(choice);
    setRevealOpen(sharedPanel, shared.length > 0, { focusTarget: fit, instant });
  }

  function sharedItem(choice) {
    const copy = document.createElement("span");
    copy.className = "arrangement-shared-copy";
    copy.title = `${choice.name} is cabled to both computers. Choose which one it shows.`;
    const cable = icon("link", 12);
    cable.classList.add("arrangement-shared-glyph");
    const name = document.createElement("strong");
    name.textContent = choice.name;
    copy.append(cable, name, document.createTextNode(" shows"));
    const control = document.createElement("div");
    control.className = "segmented is-compact";
    control.setAttribute("role", "radiogroup");
    control.setAttribute("aria-label", `Which computer shows on ${choice.name}`);
    control.style.setProperty("--segment-count", String(groups.order.length));
    const thumb = document.createElement("span");
    thumb.className = "segmented-thumb";
    thumb.setAttribute("aria-hidden", "true");
    control.append(thumb);
    for (const key of groups.order) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "segmented-option";
      button.dataset.focusKey = `arrangement-shared-${choice.monitor}-${key}`;
      button.dataset.sharedMonitor = choice.monitor;
      button.dataset.sharedSide = key;
      button.dataset.tone = tones[key];
      button.setAttribute("role", "radio");
      const swatch = document.createElement("span");
      swatch.className = "segmented-swatch";
      swatch.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.textContent = labels[key];
      button.append(swatch, text);
      button.addEventListener("click", () => {
        const current = shared.find((entry) => entry.monitor === choice.monitor);
        if (disabled || !current || current.side === key || button.disabled) return;
        refitNext = true;
        handlers.onShowMonitor?.(current.monitor, key);
      });
      control.append(button);
    }
    const item = document.createElement("div");
    item.className = "arrangement-shared-item";
    item.dataset.sharedItem = choice.monitor;
    item.append(copy, control);
    return item;
  }

  function refreshShared(choice) {
    const item = [...sharedRow.children].find((node) => node.dataset.sharedItem === choice.monitor);
    if (!item) return;
    const control = item.querySelector(".segmented");
    // With no computer chosen yet the thumb fades out where it stands rather than marking one.
    control.dataset.chosen = String(choice.side !== null);
    if (choice.side !== null)
      control.style.setProperty(
        "--segment-index",
        String(Math.max(0, groups.order.indexOf(choice.side))),
      );
    // A model that does not list them yet leaves every computer cabled and free to choose.
    const cabled = new Set(Array.isArray(choice.cabled) ? choice.cabled : groups.order);
    const available = new Set(Array.isArray(choice.available) ? choice.available : groups.order);
    for (const button of control.querySelectorAll(".segmented-option")) {
      const key = button.dataset.sharedSide;
      const locked = !available.has(key) || (choice.side !== key && !choice.canSwap);
      button.setAttribute("aria-checked", String(choice.side === key));
      button.disabled = disabled || locked || !cabled.has(key);
      button.title = !cabled.has(key)
        ? `${choice.name} is not cabled to ${labels[key]}.`
        : locked
          ? `${labels[key]} would keep no display of its own.`
          : `${choice.name} shows ${labels[key]}, so the pointer crosses onto it as that computer.`;
    }
  }

  // `force` redraws an unchanged scene, as a cancelled drag needs to put its group back.
  function renderScene({ force = false } = {}) {
    if (destroyed || drag || !root.isConnected) return;
    if (pending) {
      arrangement = pending;
      groups = arrangement.groups;
      pending = null;
    }
    // A new editor rises in whole, its cabled monitors' row with it, so its stage is measured once at
    // the size it keeps, laid out rather than drawn (rising in scales it). Otherwise the stage size
    // and every drawn position are read before the first write.
    if (!drawnFor) renderShared({ instant: true });
    const bounds = observed ?? { width: stage.offsetWidth, height: stage.offsetHeight };
    const size = stageBox(bounds);
    const content = contentSignature();
    // While the stage glides the held drawing stands; the render once it settles refits it.
    if (drawnFor?.content === content && !force && !refitNext)
      if (sameSize(drawnFor.size, size) ? !held : stageWatch.settling()) return;
    const focused = svg.contains(document.activeElement)
      ? focusKeyOf(document.activeElement)
      : null;
    const all = arrangement.tiles;
    // Nothing to place means nothing to measure: the message alone is the scene until displays return.
    if (!all.length) {
      stageSize = size;
      held = null;
      drawnFor = { content, size, transform: null };
      setViewBox(0, 0, size, bounds);
      places = [];
      seams.draw(places);
      seams.hide(false);
      renderShared();
      svg.replaceChildren(paint.defs);
      nodes = {};
      rendered = { shape: null, scale: null, disabled: null };
      stage.dataset.state = "empty";
      stage.dataset.dragging = "false";
      announce(arrangement.message || "These displays cannot be arranged yet.");
      return;
    }
    const shape = shapeOf(arrangement);
    const key = `${shape}@${size.width}x${size.height}`;
    const ideal = cappedFit(all, size, EDIT_INSETS);
    const stored = storedView?.key === key && !refitNext ? storedView.transform : null;
    // Edits pan the kept view instead of rescaling it; only a layout too large for that scale is refitted.
    const next = constrainTransform(all, stored, size, EDIT_INSETS) ?? ideal;
    // The same displays at the same places and scale only need fresh seams; anything else is rebuilt.
    const sameSet =
      rendered.shape !== null &&
      rendered.shape === shape &&
      rendered.scale === next.scale &&
      rendered.disabled === disabled;
    // A rebuilt group, one the held view origin moved, or one just dropped starts where it shows.
    const drawn = motionEnabled() && (!sameSet || held || landing) ? drawnGroups() : null;
    landing = false;

    stageSize = size;
    transform = next;
    refitNext = false;
    held = null;
    storedView = { key, transform };
    setViewBox(0, 0, size, bounds);
    renderShared();
    fit.classList.toggle("is-current", sameTransform(transform, ideal));

    const previousNodes = nodes;
    const previousGroups = rects.groups;
    rects = { tiles: tileRects(all, transform), groups: groupRects(all, transform) };
    const boxes = labelBoxes(rects.groups, labels, stageSize, LABEL_INSETS, labelDetails);
    stage.dataset.state = arrangement.connected
      ? "connected"
      : arrangement.valid
        ? "loose"
        : "invalid";
    stage.dataset.dragging = "false";

    if (sameSet) {
      for (const groupKey of groups.order) refreshGroup(groupKey, boxes[groupKey], !drawn);
      replaceLayer("guideLayer", createGuideLayer([], stageSize));
      replaceLayer("previewLayer", emptyPreview());
    } else {
      guideLayer = createGuideLayer([], stageSize);
      groupLayer = svgNode("g");
      groupLayer.classList.add("arrangement-groups");
      const nextNodes = {};
      for (const groupKey of groups.order)
        nextNodes[groupKey] = buildGroup(groupKey, boxes[groupKey]);
      for (const groupKey of groups.order) groupLayer.append(nextNodes[groupKey]);
      nodes = nextNodes;
      previewLayer = emptyPreview();
      svg.replaceChildren(paint.defs, guideLayer, groupLayer, leavingLayer, previewLayer);
      // A first drawing appears with its view; only later ones bring groups in one by one.
      if (drawnFor) enterAndLeave(groupChanges(previousGroups, rects.groups), previousNodes);
    }
    places = arrangement.connected
      ? seamPlaces(arrangement.seams, transform, {
          keepClear: tileMarks(arrangement.tiles, rects.tiles),
        })
      : [];
    const entered = seams.draw(places);
    // Hidden through a drag, the crossings return with the render that lays them where they land.
    seams.hide(false);
    // A first drawing appears with its view; a crossing new to a later one fades in where it lands.
    if (drawnFor) for (const seamKey of entered) seams.appear(seamKey);
    if (drawn) flipGroups(drawn, { rebuilt: !sameSet, timing: landingMotion });
    rendered = { shape, scale: transform.scale, disabled };
    drawnFor = { content, size, transform };
    refineText(svg);
    restingStatus();
    markSelected();
    if (!disabled && focused)
      svg.querySelector(`[data-focus-key="${focused}"]`)?.focus({ preventScroll: true });
    handlers.onScene?.();
  }

  // The legend and the cabled monitors' row sit on the stage's foot, which moved with the bar, so
  // they slide from where they were drawn as the bar does; a new slide takes over from the last.
  function slideFoot(shift) {
    for (const slide of footSlides) slide.cancel();
    footSlides = [];
    if (!shift || !motionEnabled()) return;
    const timing = { duration: motionMs(GLIDE_MOTION[0]), easing: motionEase(GLIDE_MOTION[1]) };
    footSlides = [legend, sharedPanel].map((node) =>
      node.animate({ translate: [`0 ${shift}px`, "0 0"] }, timing),
    );
  }

  function markSelected() {
    for (const tile of svg.querySelectorAll(".arrangement-display"))
      if (tile.dataset.display === selectedDisplay) tile.dataset.selected = "true";
      else delete tile.dataset.selected;
  }

  // Where each group shows this frame in stage pixels, mid-glide or held, with how far it is into
  // entering or else the transform of any display inside still lifted or settling.
  function drawnGroups() {
    const shift = held ?? { x: 0, y: 0 };
    const drawn = {};
    for (const [groupKey, node] of Object.entries(nodes)) {
      const rect = rects.groups[groupKey];
      if (!rect || !node.isConnected) continue;
      const matrix = matrixOf(node) ?? { scale: 1, scaleY: 1, x: rect.x, y: rect.y };
      const entering = enterElapsed(node);
      const displays = {};
      if (entering === null)
        for (const tile of node.querySelectorAll(".arrangement-display")) {
          const value = getComputedStyle(tile).transform;
          if (value && value !== "none") displays[tile.dataset.display] = value;
        }
      drawn[groupKey] = {
        x: matrix.x + shift.x,
        y: matrix.y + shift.y,
        width: rect.width * matrix.scale,
        height: rect.height * matrix.scaleY,
        displays,
        entering,
      };
    }
    return drawn;
  }

  // Each group starts where it shows and springs to its place, its size included, so a drop or a
  // refit never jumps. A rebuilt group carries on entering, or its displays settling from the lift
  // they had. Each crossing rides with a group that moves, from where that group shows it. The spring
  // animates the CSS transform over the group's translate attribute, already at its place: WebKit
  // never transitions that attribute itself.
  function flipGroups(drawn, { rebuilt, timing }) {
    const starts = [];
    const lifted = [];
    const entering = [];
    for (const place of places) {
      const groupKey = [dropped, ...place.groups].find(
        (key) =>
          place.groups.includes(key) &&
          drawn[key] &&
          rects.groups[key] &&
          !resting(drawn[key], rects.groups[key]),
      );
      if (groupKey)
        seams.glide(
          place.key,
          carriedPlace(place, drawn[groupKey], rects.groups[groupKey]),
          timing,
        );
    }
    for (const [groupKey, node] of Object.entries(nodes)) {
      const from = drawn[groupKey];
      const to = rects.groups[groupKey];
      if (!from || !to?.width || !to.height) continue;
      groupGlides.get(node)?.cancel();
      node.style.transition = "none";
      setPosition(node, to.x, to.y);
      starts.push([node, from, to]);
      if (!rebuilt) continue;
      if (from.entering !== null) {
        node.dataset.motion = "enter";
        entering.push([node, from.entering]);
      }
      for (const tile of node.querySelectorAll(".arrangement-display")) {
        const lift = from.displays[tile.dataset.display];
        if (!lift) continue;
        tile.style.transition = "none";
        tile.style.transform = lift;
        lifted.push(tile);
      }
    }
    if (!starts.length) return;
    // One flush makes each start a computed value, so setting the true place below transitions.
    groupLayer.getBoundingClientRect();
    for (const [node, elapsed] of entering)
      for (const animation of node.getAnimations({ subtree: true }))
        if ("animationName" in animation) animation.currentTime = elapsed;
    for (const [node, from, to] of starts) {
      node.style.removeProperty("transition");
      if (resting(from, to)) continue;
      const start = `translate(${from.x}px, ${from.y}px) scale(${from.width / to.width}, ${from.height / to.height})`;
      groupGlides.set(
        node,
        node.animate(
          { transform: [start, `translate(${to.x}px, ${to.y}px)`] },
          { duration: motionMs(timing[0]), easing: motionEase(timing[1]) },
        ),
      );
    }
    for (const tile of lifted) tile.style.removeProperty("transition");
    for (const tile of lifted) tile.style.removeProperty("transform");
  }

  // A joining group fades and scales in (`data-motion="enter"`, styled in studio-canvas.css), and a
  // group that just left keeps its last node fading in `leavingLayer` until its leave animation stops.
  function enterAndLeave(changes, previousNodes) {
    if (!motionEnabled()) return;
    for (const groupKey of changes.entered) {
      const node = nodes[groupKey];
      if (node) node.dataset.motion = "enter";
    }
    for (const groupKey of changes.left) {
      const node = previousNodes?.[groupKey];
      if (!node) continue;
      node.dataset.motion = "leave";
      node.removeAttribute("tabindex");
      node.style.pointerEvents = "none";
      leavingLayer.append(node);
      removeAfterAnimation(node);
    }
  }

  function replaceLayer(name, next) {
    const layers = { guideLayer, previewLayer };
    svg.replaceChild(next, layers[name]);
    if (name === "guideLayer") guideLayer = next;
    else previewLayer = next;
  }

  function buildGroup(groupKey, labelBox) {
    const node = createGroupNode({
      tiles: arrangement.tiles.filter((t) => (t.group ?? t.side) === groupKey),
      tileRects: rects.tiles,
      groupKey,
      platform: platforms[groupKey],
      side: groupKey,
      tone: tones[groupKey],
      label: labels[groupKey],
      rect: rects.groups[groupKey],
      labelBox,
      paint,
      focusable: !disabled,
      focusTiles: false,
      ariaLabel: groupAria(groupKey),
      tileAria: (tile) => tileAria(tile, groupKey),
    });
    if (!disabled) {
      node.addEventListener("pointerdown", (event) => beginDrag(event, groupKey));
      node.addEventListener("keydown", (event) => onKeyDown(event, groupKey));
      node.addEventListener("focusout", (event) => {
        if (drag?.keyboard && !node.contains(event.relatedTarget)) cancelDrag();
      });
    }
    return node;
  }

  // Same displays at the same scale: move the tiles that exist instead of drawing them again. A
  // group flipped from where it shows takes its place in flipGroups instead.
  function refreshGroup(groupKey, labelBox, place) {
    const node = nodes[groupKey];
    node.classList.remove("is-dragging");
    node.setAttribute("aria-label", groupAria(groupKey));
    node.replaceChild(
      createGroupLabelNode(labels[groupKey], labelBox, rects.groups[groupKey]),
      node.firstChild,
    );
    if (place) setPosition(node, rects.groups[groupKey].x, rects.groups[groupKey].y);
  }

  function groupAria(groupKey) {
    return groupAriaText({
      key: groupKey,
      tiles: arrangement.tiles,
      groups,
      rects: rects.groups,
      labels,
      connected: arrangement.connected,
      crossingText: arrangement.connected ? describeArrangement(arrangement) : "",
    });
  }

  function tileAria(tile, groupKey) {
    return tileAriaText({
      tile,
      groupLabel: labels[groupKey],
      seams: arrangement.seams,
      otherGroupCount: groups.order.length - 1,
    });
  }

  function candidateFor(deltaX, deltaY) {
    const moved = movePlacement(groups, arrangement.placement, drag.moving, [
      deltaX / transform.scale,
      deltaY / transform.scale,
    ]);
    return resolvePlacement(
      groups,
      snapPlacement(groups, moved, drag.moving, SNAP_PIXELS / transform.scale),
      drag.moving,
    );
  }

  function drawPreview(candidate) {
    const layer = emptyPreview();
    const guides = [];
    const geometry = candidate ? arrangementGeometry(groups, candidate) : null;
    if (candidate) {
      const ids = new Set(movingIds(groups, drag.moving));
      const outline = tileRects(
        tiles(groups, candidate).filter((t) => ids.has(t.id)),
        transform,
      );
      layer.append(createOutlineNode(Object.values(outline), "arrangement-drop-outline"));
      if (geometry.connected) {
        layer.append(createSeamPreview(geometry.seams, transform));
        for (const seam of geometry.seams) {
          const vertical =
            Math.abs(seam.start[0] - seam.end[0]) < Math.abs(seam.start[1] - seam.end[1]);
          guides.push(
            vertical
              ? { axis: "x", at: transform.originX + seam.start[0] * transform.scale }
              : { axis: "y", at: transform.originY + seam.start[1] * transform.scale },
          );
        }
      }
    }
    replaceLayer("guideLayer", createGuideLayer(dedupeGuides(guides), stageSize));
    replaceLayer("previewLayer", layer);
    stage.dataset.drop = candidate ? "valid" : "none";
    if (!candidate) announce("No touching position here. Release to keep the current arrangement.");
    else announce(`Drop here. ${describeArrangement(geometry)}`);
  }

  function moveDrag(deltaX, deltaY) {
    trackDrag(deltaX, deltaY);
    previewDrag();
  }

  function trackDrag(deltaX, deltaY) {
    drag.deltaX = deltaX;
    drag.deltaY = deltaY;
    drag.moved ||= Math.abs(deltaX) > 1 || Math.abs(deltaY) > 1;
    setPosition(drag.node, drag.baseX + deltaX, drag.baseY + deltaY);
  }

  // Resolves where the latest move would land; the preview is redrawn only when that place changed.
  function previewDrag() {
    if (drag.frame !== null) cancelAnimationFrame(drag.frame);
    drag.frame = null;
    const { deltaX, deltaY, preview } = drag;
    if (preview?.deltaX === deltaX && preview.deltaY === deltaY) return;
    drag.resolved = candidateFor(deltaX, deltaY);
    const unchanged = preview && samePreview(preview.candidate, drag.resolved);
    drag.preview = { deltaX, deltaY, candidate: drag.resolved };
    if (!unchanged) drawPreview(drag.resolved);
  }

  // A keyboard drag lifts at once; a pointer press waits for DRAG_SLOP, so a click on a display
  // never lifts its group.
  function startDrag(moving, keyboard, display = null) {
    const node = nodes[moving.group];
    // Raising the group moves it in the DOM, which drops focus and so would cancel a keyboard drag:
    // that one is raised and focused before it exists.
    if (keyboard) raise(node);
    const base = rects.groups[moving.group];
    drag = {
      moving,
      node,
      keyboard,
      display,
      lifted: false,
      pointerId: null,
      startClientX: 0,
      startClientY: 0,
      baseX: base.x,
      baseY: base.y,
      deltaX: 0,
      deltaY: 0,
      moved: false,
      resolved: arrangement.placement,
      // The frame that draws the next pointer preview, and what the last one drew.
      frame: null,
      preview: null,
    };
    if (keyboard) liftGroup();
    return node;
  }

  function raise(node) {
    groupLayer.append(node);
    node?.focus({ preventScroll: true });
  }

  function liftGroup() {
    groupGlides.get(drag.node)?.cancel();
    if (!drag.keyboard) raise(drag.node);
    drag.lifted = true;
    stage.dataset.dragging = "true";
    stage.dataset.drop = "valid";
    seams.hide(true);
    drag.node?.classList.add("is-dragging");
    handlers.onLift?.();
  }

  function endDrag() {
    if (!drag) return null;
    const current = drag;
    drag = null;
    if (current.frame !== null) cancelAnimationFrame(current.frame);
    if (current.lifted) {
      landing = true;
      dropped = current.moving?.group ?? null;
      stage.dataset.dragging = "false";
      delete stage.dataset.drop;
      current.node?.classList.remove("is-dragging");
    }
    if (current.pointerId !== null) {
      listenForPointer(false);
      try {
        svg.releasePointerCapture(current.pointerId);
      } catch {
        // Capture is already gone after a cancelled pointer.
      }
    }
    return current;
  }

  // The app re-mounts this editor on every status poll, which drops pointer capture; the window
  // still sees every move and release, and capture is taken again once the editor is back.
  function listenForPointer(active) {
    for (const [type, handler] of pointerListeners) {
      if (active) window.addEventListener(type, handler);
      else window.removeEventListener(type, handler);
    }
  }

  function capturePointer() {
    if (!drag || drag.keyboard || drag.pointerId === null || !svg.isConnected) return;
    try {
      svg.setPointerCapture(drag.pointerId);
    } catch {
      // A pointer that is no longer pressed cannot be captured; its release already arrived.
    }
  }

  function cancelDrag() {
    const current = endDrag();
    if (!current?.lifted) {
      // An update held back for the press still lands.
      if (current && pending) renderScene();
      return;
    }
    renderScene({ force: true });
    announce("Move cancelled. The arrangement is unchanged.");
  }

  function commitDrag(current) {
    if (!current) return;
    if (!current.moved || !current.resolved) {
      renderScene({ force: true });
      if (current.moved) announce("No touching position there, so the arrangement is unchanged.");
      return;
    }
    refitNext = true;
    handlers.onCommit?.(current.resolved, current.moving);
  }

  const beginDrag = (event, groupKey) => {
    if (destroyed || disabled || event.button !== 0 || !transform) return;
    event.preventDefault();
    if (drag) cancelDrag();
    const display = event.target.closest?.(".arrangement-display")?.dataset.display ?? null;
    startDrag({ group: groupKey }, false, display);
    drag.pointerId = event.pointerId;
    drag.startClientX = event.clientX;
    drag.startClientY = event.clientY;
    listenForPointer(true);
    capturePointer();
  };

  const onPointerMove = (event) => {
    if (destroyed || !drag || drag.keyboard || event.pointerId !== drag.pointerId) return;
    const deltaX = event.clientX - drag.startClientX;
    const deltaY = event.clientY - drag.startClientY;
    if (!drag.lifted) {
      if (Math.hypot(deltaX, deltaY) < DRAG_SLOP) return;
      liftGroup();
    }
    // The group tracks every move; a fast mouse's several moves a frame resolve one drop preview.
    trackDrag(clampDelta(deltaX, stageSize.width), clampDelta(deltaY, stageSize.height));
    drag.frame ??= requestAnimationFrame(previewDrag);
  };

  const finishDrag = (event) => {
    if (destroyed || !drag || drag.keyboard || event.pointerId !== drag.pointerId) return;
    if (!drag.lifted) {
      const { display } = endDrag();
      // An update held back for the press lands now that it is over.
      if (pending) renderScene();
      if (display) handlers.onPickDisplay?.(display);
      return;
    }
    moveDrag(
      clampDelta(event.clientX - drag.startClientX, stageSize.width),
      clampDelta(event.clientY - drag.startClientY, stageSize.height),
    );
    commitDrag(endDrag());
  };

  const onPointerCancel = (event) => {
    if (
      !drag ||
      drag.keyboard ||
      (event?.pointerId !== undefined && event.pointerId !== drag.pointerId)
    )
      return;
    cancelDrag();
  };

  function onKeyDown(event, groupKey) {
    if (destroyed || disabled || !transform) return;
    const moving = { group: groupKey };
    const same = drag?.keyboard && drag.moving.group === moving.group;
    if (event.key === "Escape") {
      if (!drag) return;
      event.preventDefault();
      cancelDrag();
      return;
    }
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      if (same) {
        commitDrag(endDrag());
        return;
      }
      if (drag) endDrag();
      startDrag(moving, true);
      announce(
        `${labels[groupKey]} picked up. Arrow keys move it, Enter drops it, Escape cancels.`,
      );
      return;
    }
    const pixels = nudgePixels(event.key, event.shiftKey);
    if (!pixels) return;
    event.preventDefault();
    if (same) {
      moveDrag(drag.deltaX + pixels[0], drag.deltaY + pixels[1]);
      return;
    }
    const target = nudgeTarget(
      groups,
      arrangement.placement,
      moving,
      event.key,
      event.shiftKey,
      transform.scale,
    );
    if (!target) {
      announce("That direction has no touching position.");
      return;
    }
    handlers.onCommit?.(target, moving);
  }

  const onStageKeyDown = (event) => {
    if (event.key === "Escape" && drag) cancelDrag();
  };

  const pointerListeners = [
    ["pointermove", onPointerMove],
    ["pointerup", finishDrag],
    ["pointercancel", onPointerCancel],
  ];
  stage.addEventListener("keydown", onStageKeyDown);
  renderScene();

  return {
    element: root,
    // The app re-renders on every status poll; a live gesture must survive that, so state arrives here instead.
    update(next = {}) {
      if (destroyed) return;
      if (next.handlers) handlers = { ...handlers, ...next.handlers };
      if (next.selectedDisplay !== undefined && next.selectedDisplay !== selectedDisplay) {
        selectedDisplay = next.selectedDisplay;
        markSelected();
      }
      if (Array.isArray(next.shared)) shared = next.shared;
      if (next.labelDetails) labelDetails = next.labelDetails;
      if (Array.isArray(next.members)) {
        const nextMembers = membersFromOptions({ members: next.members });
        if (nextMembers) {
          members = nextMembers;
          ({ labels, platforms, tones } = memberMaps(members));
        }
      }
      if (typeof next.disabled === "boolean") disabled = next.disabled;
      reset.disabled = disabled || next.canReset !== true;
      if (next.resetHint) reset.title = next.resetHint;
      // A gesture cannot outlive the editing it belongs to, so going busy drops it.
      if (disabled && drag) endDrag();
      const incoming = next.arrangement;
      if (incoming?.groups?.order?.length && incoming.placement) {
        if (drag && shapeOf(incoming) === shapeOf(arrangement)) {
          pending = incoming;
          capturePointer();
          return;
        }
        if (drag) endDrag();
        // Newer than anything held back for a drag, which must not be drawn over it later.
        pending = null;
        arrangement = incoming;
        groups = arrangement.groups;
      }
      renderScene();
    },
    // The stage changed size in one step under the Apply bar, which slides `shift` px to its new
    // place: the drawing glides to its new fit from where it shows, on the bar's motion, instead of
    // holding until the resize watch settles, and what sits on the stage's foot rides with the bar.
    restage(shift = 0) {
      if (destroyed || drag || !drawnFor) return;
      observed = null;
      landing = true;
      landingMotion = GLIDE_MOTION;
      try {
        renderScene();
      } finally {
        landingMotion = SPRING_MOTION;
      }
      slideFoot(shift);
    },
    // Where a display rests on screen, its group's glide aside, for a menu to point at; null once
    // it is out of the picture.
    displayRect(id) {
      const rect = rects.tiles[id];
      const matrix = svg.isConnected ? svg.getScreenCTM() : null;
      if (destroyed || !rect || !matrix) return null;
      const start = new DOMPoint(rect.x, rect.y).matrixTransform(matrix);
      const end = new DOMPoint(rect.x + rect.width, rect.y + rect.height).matrixTransform(matrix);
      return new DOMRect(start.x, start.y, end.x - start.x, end.y - start.y);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      endDrag();
      stageWatch.disconnect();
      listenForPointer(false);
      stage.removeEventListener("keydown", onStageKeyDown);
    },
  };
}

function dedupeGuides(guides) {
  const seen = new Set();
  return guides.filter((guide) => {
    const key = `${guide.axis}:${Math.round(guide.at)}`;
    if (seen.has(key) || !Number.isFinite(guide.at)) return false;
    seen.add(key);
    return true;
  });
}

function samePreview(a, b) {
  return a === b || samePlacement(a, b);
}

function clampDelta(value, extent) {
  return Math.min(Math.max(value, -extent * 4), extent * 4);
}

function controlButton(label, title, disabled) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "arrangement-control";
  button.textContent = label;
  button.title = title;
  button.disabled = disabled;
  return button;
}
