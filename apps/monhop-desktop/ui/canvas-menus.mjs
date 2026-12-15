// The floating menus over the arranging canvas: the saved arrangements, and the displays each
// computer uses, which a click on a display also opens. A menu, its pages and their rows outlive
// renders, so a menu glides between anchors and resizes in place, a row keeps its hover and focus,
// and a switch mid-flip carries on; each render only hands them new state.
import { svgNode } from "./arrangement-render.mjs";
import { MENU_GAP, MENU_INSET, menuPlacement, thumbnailRects } from "./canvas-menus-model.mjs";
import { layoutChipStrip } from "./computer-card.mjs";
import {
  button,
  el,
  forgetSwap,
  ghostOf,
  handOffFocus,
  motionEase,
  motionEnabled,
  motionMs,
  stableLabel,
} from "./dom.mjs";
import { moved } from "./glide-model.mjs";
import { MAX_ARRANGEMENT_NAME, normalizeArrangementName } from "./sharing-model.mjs";

// A saved arrangement's drawing in its own units; the stylesheet sets the size it shows at.
const THUMB_BOX = Object.freeze({ width: 44, height: 30 });
const THUMB_INSET = 0.75;
// Rows on their way out: out of the layout already, still drawn until they have closed.
const leavingRows = new WeakSet();
// Each node's running slide and each row's running reveal, so the next update carries them on or
// retargets them from where they are drawn.
const slides = new WeakMap();
const reveals = new WeakMap();
// Lists drawing rows that are leaving past their own edge, each with the rows still leaving.
const heldOpen = new WeakMap();
// A row fully shown: nothing clipped off its bottom, fully opaque.
const SHOWN = Object.freeze({ hidden: 0, opacity: 1 });

// --- the menu ----------------------------------------------------------------

// One menu shell for the pane. `show` points it at an anchor and writes a page into it; a menu
// already open glides to the new anchor, and cross-fades when it shows something else now.
// Escape, or a press outside it and its openers, asks `onDismiss` to close it.
export function createCanvasMenu(pane, { onDismiss }) {
  const body = el("div", { className: "canvas-menu-body" });
  const surface = el("div", {
    className: "canvas-menu-surface",
    attrs: { role: "dialog" },
    children: [body],
  });
  const root = el("div", {
    className: "canvas-menu",
    dataset: { open: "false", side: "below", glide: "true" },
    children: [surface],
  });
  root.inert = true;
  pane.append(root);

  let current = null;
  let open = false;
  let anchorBox = null;
  let sizeGlide = null;
  // Counts what the menu has shown, so a press outside that opened something else leaves that open.
  let shownCount = 0;
  // Whether the last press was a key, so a menu opened from the keyboard takes focus into itself.
  let keyed = false;
  // The page that asked for focus before it had a control to take it.
  let focusFor = null;
  document.addEventListener("keydown", () => (keyed = true), true);
  document.addEventListener(
    "pointerdown",
    () => {
      keyed = false;
      focusFor = null;
    },
    true,
  );

  // Rows that open or close resize the body as they go, and the surface, sized by it, follows them;
  // only the anchor point has to be worked out again.
  const sizeWatch = new ResizeObserver(() => place());
  sizeWatch.observe(body);
  sizeWatch.observe(pane);

  function show(next) {
    const opening = !open;
    const from = opening ? null : drawnSize();
    const replaced = !opening && (next.page !== current?.page || next.swap);
    if (opening || replaced) shownCount += 1;
    // What the menu showed before is put away, so nothing it was asking stays armed for later.
    if (replaced) current.page.close?.();
    const write = () => {
      if (body.firstElementChild !== next.page.element) body.replaceChildren(next.page.element);
      next.update();
    };
    if (replaced) crossFade(write);
    else write();
    current = next;
    if (focusFor && !opening && !replaced) queueMicrotask(focusWhenReady);
    root.dataset.kind = next.kind;
    surface.setAttribute("aria-label", next.label);
    if (!opening) {
      // The room beside the new anchor bounds the content, so it is set before the glide measures.
      fitRoom();
      glideSize(from);
      place();
      if (replaced) takeFocus(next);
      return;
    }
    open = true;
    root.inert = false;
    // A menu still fading out glides to its new place; a hidden one appears there.
    place({ jump: !shown() });
    root.dataset.open = "true";
    listen(true);
    takeFocus(next);
  }

  // A menu opened or switched from the keyboard takes focus into itself. The render that did it
  // hands focus back to the opener first, so this runs after it. A page with no control to take it
  // yet asks again on each render until one appears, focus leaves the opener, or the page goes.
  function takeFocus(next) {
    focusFor = keyed ? next.page : null;
    if (focusFor) queueMicrotask(focusWhenReady);
  }

  function focusWhenReady() {
    if (!focusFor) return;
    const from = document.activeElement;
    const waiting = !from || from === document.body || from.closest?.(current?.openers);
    if (!open || current?.page !== focusFor || !waiting) {
      focusFor = null;
      return;
    }
    const control = firstControl();
    if (!control) return;
    focusFor = null;
    control.focus({ preventScroll: true });
  }

  function firstControl() {
    return Array.from(body.querySelectorAll("input, button")).find(
      (node) => !node.disabled && !node.closest("[inert]") && node.getClientRects().length > 0,
    );
  }

  function hide() {
    if (!open) return;
    open = false;
    focusFor = null;
    handOffFocus(root, current?.returnFocus?.() ?? null);
    root.dataset.open = "false";
    root.inert = true;
    listen(false);
    current?.page.close?.();
  }

  // The anchor is read again on every call, so a display that moved takes the menu with it; one
  // that left the picture keeps the menu where it last pointed. Returns the pane's box, or null
  // while there is nothing to point at.
  function fitRoom() {
    const paneBox = pane.getBoundingClientRect();
    const rect = current.anchor();
    if (rect && (rect.width || rect.height))
      anchorBox = {
        left: rect.left - paneBox.left,
        top: rect.top - paneBox.top,
        right: rect.right - paneBox.left,
        bottom: rect.bottom - paneBox.top,
        width: rect.width,
        height: rect.height,
      };
    if (!anchorBox) return null;
    const room = Math.max(anchorBox.top, paneBox.height - anchorBox.bottom) - MENU_GAP - MENU_INSET;
    root.style.setProperty("--canvas-menu-room", `${Math.max(Math.floor(room), 0)}px`);
    root.style.setProperty("--canvas-menu-fit", `${Math.max(paneBox.width - MENU_INSET * 2, 0)}px`);
    return paneBox;
  }

  function place({ jump = false } = {}) {
    if (!open || !current) return;
    const paneBox = fitRoom();
    if (!paneBox) return;
    const bounds = { left: 0, top: 0, right: paneBox.width, bottom: paneBox.height };
    const box = measure();
    const spot = menuPlacement({
      anchor: anchorBox,
      size: box,
      bounds,
      prefer: current.prefer,
      align: current.align,
    });
    if (jump || !motionEnabled()) root.dataset.glide = "false";
    else if (spot.side !== root.dataset.side && shown()) pivot(spot.side);
    root.dataset.side = spot.side;
    root.style.setProperty("--canvas-menu-x", `${spot.x}px`);
    root.style.setProperty(
      "--canvas-menu-y",
      `${spot.side === "above" ? spot.y + box.height : spot.y}px`,
    );
    root.style.setProperty("--canvas-menu-origin", `${spot.origin}px`);
    if (root.dataset.glide === "false") {
      root.getBoundingClientRect();
      root.dataset.glide = "true";
    }
  }

  // The surface hangs from the point below its anchor and stands on the one above it, so turning to
  // the other side first moves that point to the edge it is drawn from, without a glide; the glide
  // then carries the surface from where it shows instead of flipping it by its own height.
  function pivot(side) {
    const [x, y = "0px"] = getComputedStyle(root).translate.split(" ");
    const height = surface.offsetHeight;
    const top = parseFloat(y) - (root.dataset.side === "above" ? height : 0);
    root.dataset.glide = "false";
    root.dataset.side = side;
    root.style.setProperty("--canvas-menu-x", x === "none" ? "0px" : x);
    root.style.setProperty("--canvas-menu-y", `${side === "above" ? top + height : top}px`);
    root.getBoundingClientRect();
    root.dataset.glide = "true";
  }

  // New content glides the surface from the size it showed, a glide still running included, before
  // the frame paints; one already heading for that size carries on. Rows slide and clip inside it
  // on the same timing, so the surface is the only box that changes size as it goes.
  function glideSize(from) {
    const next = measure();
    if (sizeGlide && sameSize(sizeGlide.to, next)) return;
    sizeGlide?.animation.cancel();
    sizeGlide = null;
    if (!motionEnabled() || !shown() || sameSize(from, next)) return;
    const animation = surface.animate(
      [
        { width: `${from.width}px`, height: `${from.height}px` },
        { width: `${next.width}px`, height: `${next.height}px` },
      ],
      menuTiming(),
    );
    const glide = { animation, to: next };
    sizeGlide = glide;
    const done = () => {
      if (sizeGlide === glide) sizeGlide = null;
    };
    animation.addEventListener("finish", done);
    animation.addEventListener("cancel", done);
  }

  // What the menu showed fades out over it while the new content rises in.
  function crossFade(write) {
    if (!motionEnabled() || !shown()) {
      write();
      return;
    }
    const ghost = ghostOf(body);
    ghost.classList.add("canvas-menu-ghost");
    ghost.style.width = `${body.offsetWidth}px`;
    surface.append(ghost);
    write();
    const fast = motionMs("--motion-fast");
    const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: fast,
      easing: motionEase("--ease-in-out"),
      fill: "forwards",
    });
    out.finished.then(
      () => ghost.remove(),
      () => ghost.remove(),
    );
    body.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: motionMs("--motion-base"),
      delay: fast / 2,
      easing: motionEase("--ease-out"),
      fill: "backwards",
    });
  }

  function measure() {
    return { width: body.offsetWidth, height: body.offsetHeight };
  }

  function drawnSize() {
    const style = getComputedStyle(surface);
    return { width: parseFloat(style.width), height: parseFloat(style.height) };
  }

  function shown() {
    return Number(getComputedStyle(surface).opacity) > 0.01;
  }

  // A press outside closes the menu once its click has landed: the render that closes it rebuilds
  // the Apply bar, and a button replaced under a press never gets the click.
  let pressedOn = null;
  function onPointerDown(event) {
    const outside = !root.contains(event.target) && !event.target.closest?.(current?.openers);
    pressedOn = outside ? shownCount : null;
  }
  function onPointerUp() {
    if (pressedOn === null) return;
    const shownThen = pressedOn;
    pressedOn = null;
    setTimeout(() => {
      if (open && shownCount === shownThen) onDismiss();
    });
  }

  // Taken before the window's own Escape, which would close the inspector sheet under the menu.
  function onKeyDown(event) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onDismiss();
  }

  function listen(active) {
    const method = active ? "addEventListener" : "removeEventListener";
    document[method]("pointerdown", onPointerDown, true);
    document[method]("pointerup", onPointerUp, true);
    document[method]("keydown", onKeyDown, true);
  }

  return {
    element: root,
    show,
    hide,
    reposition: () => place(),
    isOpen: () => open,
  };
}

function sameSize(a, b) {
  return Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

// --- rows --------------------------------------------------------------------

// Menu motion runs on one timing, so rows, what follows them and the surface move in step.
function menuTiming() {
  return { duration: motionMs("--motion-base"), easing: motionEase("--ease-out") };
}

// An update reads where every child of `containers` is drawn before it writes anything; `rows`
// names the containers that hold rows. syncRows records what came, left and came back on it, and
// playMotion animates all of it from one more read once everything is written.
function measureMotion(containers, rows) {
  const places = new Map();
  for (const container of containers)
    for (const [node, place] of placesIn(container, false)) places.set(node, place);
  const scrolls = new Set(rows.filter((list) => list.scrollHeight - list.clientHeight > 1));
  return { containers, rows: new Set(rows), places, scrolls, entered: [], left: [], revived: [] };
}

// Each visible child's top within its container, and its height as laid out. `layout` leaves out
// the child's own slide, giving where it rests; without it, where it is drawn now.
function placesIn(container, layout) {
  const places = new Map();
  if (!container.isConnected || !container.getClientRects().length) return places;
  const origin = container.getBoundingClientRect().top;
  for (const node of container.children) {
    if (!node.getClientRects().length) continue;
    const top = node.getBoundingClientRect().top - origin;
    places.set(node, {
      top: layout ? top - drawnShift(node) : top,
      height: Number.parseFloat(getComputedStyle(node).height) || 0,
    });
  }
  return places;
}

// Keeps `list` holding one node per item in order, reusing each key's row. With `motion`, a gone
// row leaves the layout at once and closes where it is, a returning one reopens, and new ones are
// recorded to open; without it, rows come and go at once. `dispose(row)` lets go of what a row
// gone for good kept elsewhere; `settled()` runs once a closing row has gone.
function syncRows(list, items, rows, { keyOf, create, update, motion, dispose, settled }) {
  const kept = new Set(items.map(keyOf));
  for (const [key, row] of rows)
    if (!kept.has(key) && !leavingRows.has(row.node)) {
      const height = motion?.places.get(row.node)?.height ?? 0;
      if (!height) {
        row.node.remove();
        rows.delete(key);
        dispose?.(row);
        continue;
      }
      leave(row, height);
      holdOpen(list, row.node, motion);
      motion.left.push({
        row,
        height,
        done: () => {
          if (rows.get(key) !== row || !leavingRows.has(row.node)) return;
          row.node.remove();
          rows.delete(key);
          release(list, row.node);
          dispose?.(row);
          settled?.();
        },
      });
    }
  let cursor = list.firstChild;
  for (const item of items) {
    const key = keyOf(item);
    let row = rows.get(key);
    if (row && leavingRows.has(row.node)) {
      stay(row);
      release(list, row.node);
      if (motion) motion.revived.push(row);
      else stopReveal(row.node);
    }
    const fresh = !row;
    if (fresh) {
      row = create(item);
      rows.set(key, row);
    }
    update(row, item);
    while (cursor && cursor !== row.node && leavingRows.has(cursor)) cursor = cursor.nextSibling;
    if (cursor === row.node) cursor = cursor.nextSibling;
    else list.insertBefore(row.node, cursor);
    if (fresh && motion) motion.entered.push(row);
  }
}

// A row on its way out gives its place back at once, by a negative margin as tall as it is, so
// what follows slides up while it closes over the spot it held.
function leave(row, height) {
  leavingRows.add(row.node);
  row.node.inert = true;
  row.node.dataset.exit = "true";
  row.node.style.marginBottom = `${-height}px`;
}

function stay(row) {
  leavingRows.delete(row.node);
  row.node.inert = false;
  delete row.node.dataset.exit;
  row.node.style.removeProperty("margin-bottom");
}

// A list clips what it holds, so one with rows leaving draws them past its edge until they have
// closed; a list that scrolls keeps its clip and its scroll position.
function holdOpen(list, node, motion) {
  const leaving = heldOpen.get(list) ?? new Set();
  if (!leaving.size && motion.scrolls.has(list)) return;
  if (!leaving.size) list.style.overflow = "visible";
  leaving.add(node);
  heldOpen.set(list, leaving);
}

function release(list, node) {
  const leaving = heldOpen.get(list);
  if (!leaving?.delete(node) || leaving.size) return;
  heldOpen.delete(list);
  list.style.removeProperty("overflow");
}

// Once an update has written everything, one read finds where each measured node rests now. New
// rows open, gone ones close, returning ones reopen from what they showed, a row that grew shows
// its new part, and every node that moved slides from where it was drawn. Only transform, clip-path
// and opacity animate, on the same timing as the surface around them.
function playMotion(motion) {
  const after = new Map();
  for (const container of motion.containers)
    for (const [node, place] of placesIn(container, true))
      after.set(node, { ...place, row: motion.rows.has(container) });
  const changed = new Set([...motion.entered, ...motion.revived].map((row) => row.node));
  for (const row of motion.entered) {
    const height = after.get(row.node)?.height ?? 0;
    if (height) reveal(row.node, { hidden: height, opacity: 0 }, SHOWN);
  }
  for (const row of motion.revived) reveal(row.node, revealState(row.node), SHOWN);
  for (const { row, height, done } of motion.left)
    reveal(row.node, revealState(row.node), { hidden: height, opacity: 0 }, done);
  for (const [node, before] of motion.places) {
    const place = after.get(node);
    if (!place) continue;
    const grown = place.height - before.height;
    if (place.row && moved(grown, 0) && grown > 0 && !changed.has(node) && !reveals.has(node))
      reveal(node, { hidden: grown, opacity: 1 }, SHOWN);
    slide(node, before.top, place.top);
  }
}

// A node drawn at `drawnTop` that now rests at `restTop` slides between them; one already sliding
// to that same place carries on, and one sent elsewhere sets off from where it is drawn.
function slide(node, drawnTop, restTop) {
  const running = slides.get(node);
  if (running?.animation.playState === "running" && !moved(running.to, restTop)) return;
  running?.animation.cancel();
  slides.delete(node);
  const from = drawnTop - restTop;
  if (!moved(from, 0)) return;
  const animation = node.animate(
    { transform: [`translateY(${from}px)`, "translateY(0)"] },
    menuTiming(),
  );
  const record = { animation, from, to: restTop };
  slides.set(node, record);
  animation.addEventListener("finish", () => {
    if (slides.get(node) === record) slides.delete(node);
  });
}

// How far a node's running slide holds it from where it rests, read from the slide's own timing.
function drawnShift(node) {
  const record = slides.get(node);
  if (record?.animation.playState !== "running") return 0;
  return record.from * (1 - (record.animation.effect.getComputedTiming().progress ?? 1));
}

// Clips a row from its bottom edge and fades it between two states; `done` runs once it lands,
// and a reveal that lands anywhere but fully shown holds there until then.
function reveal(node, from, to, done = null) {
  stopReveal(node);
  const animation = node.animate(
    [
      { clipPath: `inset(0 0 ${from.hidden}px 0)`, opacity: from.opacity },
      { clipPath: `inset(0 0 ${to.hidden}px 0)`, opacity: to.opacity },
    ],
    { ...menuTiming(), fill: to === SHOWN ? "none" : "forwards" },
  );
  const record = { animation, from, to };
  reveals.set(node, record);
  animation.addEventListener("finish", () => {
    if (reveals.get(node) !== record) return;
    reveals.delete(node);
    done?.();
  });
}

function stopReveal(node) {
  reveals.get(node)?.animation.cancel();
  reveals.delete(node);
}

// What a row's running reveal draws now, read from its timing, so a reversal never blinks.
function revealState(node) {
  const record = reveals.get(node);
  const progress = record?.animation.effect.getComputedTiming().progress;
  if (progress === null || progress === undefined) return SHOWN;
  const { from, to } = record;
  return {
    hidden: from.hidden + (to.hidden - from.hidden) * progress,
    opacity: from.opacity + (to.opacity - from.opacity) * progress,
  };
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

// --- saved arrangements ------------------------------------------------------

// The name field over the saved arrangements, newest first. A row loads its arrangement when
// pressed; Overwrite and Delete show on hover, and Delete asks once more in place before it acts.
export function createSavedPage(actions) {
  const count = el("span", { className: "canvas-menu-count" });
  const head = el("div", {
    className: "canvas-menu-head",
    children: [el("strong", { text: "Saved arrangements" }), count],
  });
  const input = el("input", {
    className: "input",
    attrs: {
      type: "text",
      id: "arrangement-name",
      placeholder: "Name the arrangement shown",
      maxlength: MAX_ARRANGEMENT_NAME,
      autocomplete: "off",
      "aria-label": "Name for the current arrangement",
    },
  });
  const save = button("", { size: "sm", focusKey: "arrangement-save", onClick: () => submit() });
  const note = el("p", { className: "canvas-menu-note" });
  const list = el("div", {
    className: "canvas-menu-list",
    attrs: { role: "list", "aria-label": "Saved arrangements" },
  });
  const empty = el("p", {
    className: "canvas-menu-empty",
    text: "MonHop remembers each arrangement you apply. Name one above to switch back to it later.",
  });
  const element = el("div", {
    className: "canvas-menu-page",
    dataset: { page: "saved" },
    children: [
      head,
      el("div", { className: "canvas-menu-save", children: [input, save] }),
      note,
      list,
      empty,
    ],
  });
  const rows = new Map();
  let savable = false;
  let armed = null;
  let tones = {};
  let busy = false;
  let names = new Set();
  let replacing = null;
  let draftMembers = null;
  syncSave();

  input.addEventListener("input", syncSave);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit();
  });
  // Any other press takes back a Delete waiting for its second press.
  element.addEventListener("pointerdown", (event) => {
    if (armed && !event.target.closest?.(".saved-row-delete")) arm(null);
  });

  // Saving under a listed name replaces that arrangement, and the button says so.
  function syncSave() {
    const name = normalizeArrangementName(input.value);
    save.disabled = !savable || !name;
    const replaces = names.has(name);
    if (replaces === replacing) return;
    replacing = replaces;
    save.replaceChildren(stableLabel("arrangement-save", ["Save", "Replace"], replaces ? 1 : 0));
  }

  function submit() {
    const name = normalizeArrangementName(input.value);
    if (!name || save.disabled || !draftMembers) {
      input.focus({ preventScroll: true });
      return;
    }
    // A listed name is replaced only when asked for, which the button says as Replace. The draft's
    // computers go along, so a save meant for one set never lands on another.
    const replace = names.has(name);
    input.value = "";
    syncSave();
    void actions().saveArrangement(name, replace, draftMembers);
  }

  // A Delete waits for its second press under the entry's whole identity, its set of computers
  // included, so another entry of the same name never inherits it.
  function arm(key) {
    armed = key;
    for (const row of rows.values()) markArmed(row);
  }

  function markArmed(row) {
    const on = row.item?.key === armed;
    if (on) row.node.dataset.armed = "true";
    else delete row.node.dataset.armed;
    row.remove.dataset.variant = on ? "destructive" : "ghost";
    row.remove.setAttribute("aria-pressed", String(on));
    row.remove.setAttribute(
      "aria-label",
      on ? `Delete ${row.item.name} for good` : `Delete ${row.item.name}`,
    );
  }

  function createRow() {
    const thumb = el("span", { className: "saved-thumb-frame" });
    const name = el("strong", { className: "saved-row-name" });
    const crossings = el("span", { className: "saved-row-crossings" });
    const chips = el("span", { className: "saved-row-chips" });
    const meta = el("span", {
      className: "saved-row-meta",
      children: [
        el("span", { className: "saved-row-info", children: [chips, crossings] }),
        el("span", { className: "saved-row-confirm", text: "Press delete again to remove it." }),
      ],
    });
    const main = el("button", {
      className: "saved-row-main",
      attrs: { type: "button" },
      children: [thumb, el("span", { className: "saved-row-copy", children: [name, meta] })],
    });
    const overwrite = tool("refresh-cw", "saved-row-overwrite");
    const remove = tool("trash-2", "saved-row-delete");
    const node = el("div", {
      className: "saved-row",
      attrs: { role: "listitem" },
      children: [main, el("div", { className: "saved-row-tools", children: [overwrite, remove] })],
    });
    const row = { node, main, thumb, name, chips, crossings, overwrite, remove, item: null };
    // Loading shows the arrangement on the canvas, so the menu steps aside for it.
    main.addEventListener("click", () => {
      if (!row.item?.loadable) return;
      actions().loadSavedArrangement(row.item.name, row.item.entry?.members ?? null);
      actions().closeCanvasMenu();
    });
    overwrite.addEventListener("click", () => {
      if (canOverwrite(row.item))
        void actions().saveArrangement(row.item.name, true, row.item.entry.members);
    });
    remove.addEventListener("click", () => {
      if (!row.item || busy) return;
      if (armed !== row.item.key) {
        arm(row.item.key);
        return;
      }
      arm(null);
      // Names repeat across sets of computers, so the delete names the set too.
      void actions().deleteArrangement(row.item.name, row.item.entry.members ?? null);
    });
    return row;
  }

  // The note for an empty list fades in where the list was, over rows still closing there, and a
  // copy of it fades out where it stood as the first row opens over that spot.
  function showEmpty(on, motion, place) {
    if (on === !empty.hidden) return;
    if (!on && place) {
      const ghost = ghostOf(empty);
      ghost.classList.add("canvas-menu-ghost");
      ghost.style.top = `${place.top}px`;
      ghost.style.left = `${place.left}px`;
      ghost.style.width = `${place.width}px`;
      element.append(ghost);
      const out = ghost.animate([{ opacity: revealState(empty).opacity }, { opacity: 0 }], {
        ...menuTiming(),
        fill: "forwards",
      });
      out.addEventListener("finish", () => ghost.remove());
      out.addEventListener("cancel", () => ghost.remove());
    }
    stopReveal(empty);
    empty.hidden = !on;
    if (on && motion) reveal(empty, { hidden: 0, opacity: 0 }, SHOWN);
  }

  // Overwriting names both sets, the draft's and the row's, so it waits until both are known.
  function canOverwrite(item) {
    return Boolean(item?.overwritable && draftMembers && item.entry.members);
  }

  function updateRow(row, item) {
    row.item = item;
    setText(row.name, item.name);
    row.name.title = item.name;
    setText(row.crossings, `${item.crossings} crossing${item.crossings === 1 ? "" : "s"}`);
    const chipKey = JSON.stringify([item.entry.automatic, item.entry.fits]);
    if (row.chipKey !== chipKey) {
      row.chipKey = chipKey;
      row.chips.replaceChildren(layoutChipStrip(`${item.key}-menu`, item.entry));
    }
    const drawn = thumbnailRects(item.tiles ?? [], THUMB_BOX, THUMB_INSET);
    const thumbKey = JSON.stringify([drawn, tones]);
    if (row.thumbKey !== thumbKey) {
      row.thumbKey = thumbKey;
      row.thumb.replaceChildren(thumbnail(drawn, tones));
    }
    row.main.disabled = !item.loadable;
    row.main.dataset.focusKey = `${item.key}-load`;
    row.main.setAttribute("aria-label", `Load ${item.name}`);
    row.overwrite.disabled = !canOverwrite(item);
    row.overwrite.dataset.focusKey = `${item.key}-overwrite`;
    row.overwrite.setAttribute("aria-label", `Overwrite ${item.name} with the arrangement shown`);
    row.overwrite.title = "Overwrite with the arrangement shown";
    row.remove.disabled = busy;
    row.remove.dataset.focusKey = `${item.key}-delete`;
    row.remove.title = "Delete";
  }

  return {
    element,
    update(next) {
      const motion = next.animate ? measureMotion([element, list], [list]) : null;
      const gap =
        !next.items.length && rows.size
          ? Number.parseFloat(getComputedStyle(element).rowGap) || 0
          : 0;
      const emptyPlace =
        motion && next.items.length && !empty.hidden
          ? { top: empty.offsetTop, left: empty.offsetLeft, width: empty.offsetWidth }
          : null;
      busy = next.busy;
      draftMembers = next.members ?? null;
      // A save names its set of computers, so none is offered until the draft's are known.
      savable = next.savable && Boolean(draftMembers);
      tones = next.tones;
      names = new Set(next.items.map((item) => item.name));
      syncSave();
      input.disabled = !savable;
      setText(count, next.items.length ? String(next.items.length) : "");
      // The hint only says what blocks saving: the list still loading, or displays that do not touch.
      note.hidden = next.busy || (next.canSave && Boolean(draftMembers));
      setText(
        note,
        next.listed === false || !draftMembers
          ? "Saving turns on once the saved arrangements have loaded."
          : "Arrange the displays so they touch, then save them under a name.",
      );
      if (armed && !next.items.some((item) => item.key === armed)) armed = null;
      syncRows(list, next.items, rows, {
        keyOf: (item) => item.key,
        create: createRow,
        update: updateRow,
        motion,
        dispose: (row) => forgetSwap(`${row.item.key}-menu-fits`),
        settled: () => {
          if (!list.firstChild) list.style.removeProperty("margin-bottom");
        },
      });
      for (const row of rows.values()) if (row.item) markArmed(row);
      // Rows still closing with none staying keep the list in the flow; it gives its gap back as
      // well, so the note takes the list's place and nothing moves once they have gone.
      if (!next.items.length && list.firstChild) list.style.marginBottom = `${-gap}px`;
      else list.style.removeProperty("margin-bottom");
      showEmpty(!next.items.length, motion, emptyPlace);
      if (motion) playMotion(motion);
    },
    close() {
      if (armed) arm(null);
    },
  };
}

function tool(iconName, className) {
  const node = button("", { variant: "ghost", size: "sm", iconName });
  node.classList.add("saved-row-tool", className);
  return node;
}

// The arrangement loading would draw, each display in its computer's color; a dashed frame when it
// no longer places on the displays connected now.
function thumbnail(rects, tones) {
  const svg = svgNode("svg");
  svg.classList.add("saved-thumb");
  svg.setAttribute("viewBox", `0 0 ${THUMB_BOX.width} ${THUMB_BOX.height}`);
  svg.setAttribute("aria-hidden", "true");
  if (!rects.length) {
    const frame = svgNode("rect");
    frame.classList.add("saved-thumb-missing");
    for (const [name, value] of Object.entries({ x: 2, y: 4, width: 40, height: 22, rx: 3 }))
      frame.setAttribute(name, String(value));
    svg.append(frame);
    return svg;
  }
  for (const box of rects) {
    const screen = svgNode("rect");
    screen.classList.add("saved-thumb-screen");
    screen.dataset.tone = tones[box.group] ?? "local";
    for (const name of ["x", "y", "width", "height"]) screen.setAttribute(name, String(box[name]));
    screen.setAttribute("rx", "1.5");
    svg.append(screen);
  }
  return svg;
}

// --- displays ----------------------------------------------------------------

let detailCount = 0;

function createSection(data) {
  const label = el("span");
  const rowsBox = el("div", {
    className: "canvas-menu-list",
    attrs: { role: "group" },
  });
  const node = el("section", {
    className: "canvas-menu-section",
    children: [
      el("div", {
        className: "canvas-menu-section-head",
        children: [el("span", { className: "canvas-menu-swatch" }), label],
      }),
      rowsBox,
    ],
  });
  return { node, label, rowsBox, rows: new Map(), key: data.key };
}

// Each computer's displays with a switch apiece; off leaves a display out of the picture and every
// route. Opened from a display it lists that display's computer, with that display marked.
export function createDisplaysPage(actions) {
  const swatch = el("span", { className: "canvas-menu-swatch" });
  const title = el("strong");
  const head = el("div", { className: "canvas-menu-head", children: [swatch, title] });
  const sectionsBox = el("div", { className: "canvas-menu-sections" });
  const element = el("div", {
    className: "canvas-menu-page",
    dataset: { page: "displays" },
    children: [
      head,
      sectionsBox,
      el("p", { className: "canvas-menu-note", text: "The pointer skips displays you turn off." }),
    ],
  });
  const sections = new Map();
  let busy = false;

  function updateSection(section, data, motion) {
    section.node.dataset.tone = data.tone;
    setText(section.label, data.label);
    section.rowsBox.setAttribute("aria-label", `${data.label} displays`);
    syncRows(section.rowsBox, data.rows, section.rows, {
      keyOf: (row) => row.id,
      create: createRow,
      update: updateRow,
      motion,
    });
  }

  // Every block of the page, each section and each section's rows move as one FLIP.
  function measured() {
    const shown = Array.from(sections.values(), (section) => section.node);
    const lists = Array.from(sections.values(), (section) => section.rowsBox);
    return measureMotion([element, sectionsBox, ...shown, ...lists], lists);
  }

  function createRow() {
    const name = el("strong");
    const detail = el("small", { attrs: { id: `display-row-detail-${++detailCount}` } });
    const control = el("button", {
      className: "switch",
      attrs: { type: "button", role: "switch", "aria-describedby": detail.id },
      children: [el("span", { className: "switch-thumb", attrs: { "aria-hidden": "true" } })],
    });
    const node = el("label", {
      className: "display-row",
      children: [
        el("span", {
          className: "display-glyph",
          attrs: { "aria-hidden": "true" },
          children: [el("span", { className: "display-glyph-screen" })],
        }),
        el("span", { className: "display-row-copy", children: [name, detail] }),
        control,
      ],
    });
    const row = { node, name, detail, control, item: null };
    control.addEventListener("click", () => {
      if (row.item && !control.disabled) actions().useDisplay(row.item.id, !row.item.inUse);
    });
    return row;
  }

  function updateRow(row, item) {
    row.item = item;
    setText(row.name, item.name);
    // Each fact keeps to one line, so a long detail wraps between them.
    if (row.detail.textContent !== item.detail)
      row.detail.replaceChildren(
        ...item.details.flatMap((part, index) => [
          ...(index ? [" · "] : []),
          el("span", { className: "display-row-fact", text: part }),
        ]),
      );
    row.node.dataset.useDisplay = item.id;
    row.node.dataset.inUse = String(item.inUse);
    row.node.dataset.selected = String(item.selected);
    row.node.style.setProperty("--display-aspect", String(item.aspect));
    row.control.setAttribute("aria-checked", String(item.inUse));
    row.control.setAttribute("aria-label", `Use ${item.name}`);
    row.control.dataset.focusKey = `arrangement-use-${item.id}`;
    row.control.disabled = busy || item.locked;
  }

  return {
    element,
    update(next) {
      const motion = next.animate ? measured() : null;
      busy = next.busy;
      element.dataset.scoped = String(next.scoped);
      const only = next.scoped ? next.sections[0] : null;
      if (only) swatch.dataset.tone = only.tone;
      swatch.hidden = !only;
      setText(title, only ? `${only.label} displays` : "Displays in use");
      const seen = new Set();
      let cursor = sectionsBox.firstChild;
      for (const data of next.sections) {
        seen.add(data.key);
        let section = sections.get(data.key);
        if (!section) {
          section = createSection(data);
          sections.set(data.key, section);
        }
        section.node.hidden = false;
        updateSection(section, data, motion);
        if (cursor === section.node) cursor = cursor.nextSibling;
        else sectionsBox.insertBefore(section.node, cursor);
      }
      for (const [key, section] of sections) if (!seen.has(key)) section.node.hidden = true;
      if (motion) playMotion(motion);
    },
  };
}
