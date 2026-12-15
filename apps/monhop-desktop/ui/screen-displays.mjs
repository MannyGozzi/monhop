import { computerStatus, isSessionStatus } from "./computer-status.mjs";
import { displayName, findComputer } from "./computers-model.mjs";
import { pairingStep, platformLabel } from "./pairing-model.mjs";
import {
  arrangedPeers,
  arrangementForSharing,
  arrangementResetTarget,
  arrangementsListed,
  canApplySetup,
  canLoadArrangement,
  canResetArrangement,
  canSaveArrangement,
  displayNoticeCopy,
  displayUseChoices,
  groupFromView,
  hasAppliedCurrentLayout,
  hasAppliedLayout,
  isBusySharing,
  isConnected,
  isSyncing,
  sharedMonitorChoices,
  storedLayoutTiles,
} from "./sharing-model.mjs";
import { isPlacement } from "./arrangement-model.mjs";
import { createArrangementView } from "./arrangement-view.mjs";
import { membersFromOptions } from "./arrangement-view-model.mjs";
import { createCanvasMenu, createDisplaysPage, createSavedPage } from "./canvas-menus.mjs";
import { displayOwner, displaySections, savedEntryKey } from "./canvas-menus-model.mjs";
import { GLIDE_MOTION, watchSize } from "./arrangement-render.mjs";
import { newestFirst, resolveEnabledList } from "./computer-card-model.mjs";
import { leaveSlot } from "./studio-model.mjs";
import { forgetPresence, presence } from "./accordion.mjs";
import { moved } from "./glide-model.mjs";
import { createDashboardArrangement, createLocalPicture } from "./dashboard-arrangement.mjs";
import { UPDATE_READY_NOTE, canInstall, installHint } from "./updates-model.mjs";
import { ESCAPE_SENTENCE, escapeKeys } from "./escape-model.mjs";
import {
  badge,
  button,
  clear,
  copyAnimation,
  el,
  forgetSwap,
  icon,
  motionEase,
  motionEnabled,
  motionMs,
  motionToken,
  note,
  platformIcon,
  reducedMotion,
  setLabel,
  sinceChanged,
  stableLabel,
  stateCard,
  swap,
} from "./dom.mjs";

// The picture's motion runs on the same tokens and helpers as every other UI motion.
const MOTION = {
  enabled: motionEnabled,
  ms: motionMs,
  ease: motionEase,
  copy: copyAnimation,
  token: motionToken,
};
// A computer in these states cannot be reached, so its displays are drawn offline.
const OFFLINE_KEYS = new Set(["error", "attention"]);
// A first guess at the height of the card under a picture, corrected once the card is laid out.
const CARD_ESTIMATE = 148;
const SLOT_COPY = { title: "New computer", detail: "Its displays appear here" };

// The view on the canvas, kept across renders so its state changes transition in place; it is
// replaced, cross-fading, only when what it shows changes.
let shown = null;
let stageWatch = null;
let escapePlatform = null;
// The Apply bar and its parts, nodes for the life of the window, and the height it was last laid
// out at.
let dockBar = null;
let dockParts = null;
let dockHeight = 0;
let dockSlide = null;
// Where the bar's running slide is heading, in the pane's layout, which its slide does not move.
let dockLaidTop = null;
// Whether the bar keeps a place for its way out until it sinks (studio-model.mjs leaveSlot), and
// the label it showed last, which it keeps while it fades.
let leaveHeld = false;
let leaveLabel = 1;
// The bar's controls still gliding to where the last render put them, by key: the node, its
// animation, the offset it set off from and where in the bar it comes to rest.
let controlGlides = new Map();
// A bar rewritten this render, not measured yet: whether it was up already, and where it was drawn.
let dockPending = null;
let canvasStage = null;
let canvasPane = null;
// What the last frame drew, read before the render writes anything, so reading it forces no layout.
let drawn = null;

// Call first in a render: where the view, the Apply bar and its controls were drawn, and how opaque
// the view was.
export function captureCanvas() {
  const element = shown?.element?.isConnected ? shown.element : null;
  const motion = motionEnabled();
  const dockShown = motion && dockBar?.dataset.shown === "true";
  drawn = {
    element,
    box: element && motion ? { width: element.offsetWidth, height: element.offsetHeight } : null,
    opacity: element && motion ? Number(getComputedStyle(element).opacity) : 0,
    dockTop: dockShown ? dockBar.getBoundingClientRect().top : null,
    controls: dockShown ? controlOffsets(dockBar) : null,
  };
}

// The canvas: its banners, the arrangement (read only, or the live editor while arranging), the
// Apply bar and the status bar. A new view is written with the dock before anything is measured,
// so one layout gives the stage size it keeps and its card's height, and it is drawn once at both
// while the one leaving fades in the box it had.
export function renderCanvas(nodes, ctx) {
  canvasStage = nodes.canvasStage;
  canvasPane = nodes.canvasPane;
  noteApplyReach(ctx.sharing);
  watchStage(nodes.canvasStage);
  renderBanners(nodes.canvasBanners, ctx);
  const mode = canvasMode(ctx);
  const wasArranging = dockBar?.dataset.shown === "true";
  nodes.canvasPane.dataset.mode = mode;
  if (mode !== "edit") releaseEditor();
  else editorFor(ctx);
  const signature = viewSignature(mode, ctx);
  const stays = shown?.signature === signature && shown.element.isConnected;
  if (!stays) holdLeaving(shown?.element);
  renderDock(nodes.canvasDock, ctx, mode);
  if (stays) shown.update(ctx);
  else {
    const view = buildView(mode, ctx);
    showView(nodes.canvasStage, { ...view, signature });
    const stage = stageSize(nodes.canvasStage);
    settleDock({ restage: false });
    view.mounted?.(stage);
  }
  renderMenus(nodes, ctx, mode);
  // Hidden while arranging, the status bar takes its words without a cross-fade nobody sees.
  renderStatusBar(nodes, ctx, { quiet: wasArranging || ctx.arrange.active });
}

// Call once the whole render is written: what changed size is measured in the layout the frame
// needs anyway. A bar that changed height slides from where it was drawn and the view refits.
export function settleCanvas() {
  settleDock({ restage: true });
  shown?.settle?.();
}

// A view on its way out keeps the box it was drawn in, so the stage taking its new size under it
// never reflows the picture while it fades.
function holdLeaving(element) {
  if (!element?.isConnected || !motionEnabled()) return;
  const { width, height } =
    drawn?.element === element && drawn.box
      ? drawn.box
      : { width: element.offsetWidth, height: element.offsetHeight };
  Object.assign(element.style, {
    inset: "0 auto auto 0",
    width: `${width}px`,
    height: `${height}px`,
    minHeight: "0",
  });
}

// The Apply bar comes and goes by CSS transform and opacity, out of flow once leaving, so the stage
// takes its final size in one layout; settleDock measures what it became.
function renderDock(dock, ctx, mode) {
  if (!dockBar) {
    dockParts = {
      status: el("div", { className: "apply-bar-status" }),
      drawers: el("div", { className: "apply-bar-drawers" }),
      tools: el("div", { className: "apply-bar-tools" }),
      actions: el("div", { className: "apply-bar-actions" }),
    };
    // The tools wrap as one group and the way out as another, so Apply never strays from Done.
    dockParts.tools.append(dockParts.drawers);
    dockBar = el("div", {
      className: "apply-bar",
      dataset: { shown: "false" },
      attrs: { role: "region", "aria-label": "Arranging", "aria-hidden": "true" },
      children: [dockParts.status, dockParts.tools, dockParts.actions],
    });
    dockBar.inert = true;
    dock.append(dockBar);
  }
  const bar = dockBar;
  const show = ctx.arrange.active;
  const was = bar.dataset.shown === "true";
  const leave = leaveSlot({
    active: show,
    leavable: ctx.arrange.leavable,
    applied: appliedDraft(ctx.sharing),
    held: leaveHeld,
  });
  leaveHeld = leave.holds;
  if (!show) {
    if (was) leaveDock(bar);
    dockPending = null;
    return;
  }
  // A bar coming back starts clean: a note the last one showed is not replayed leaving.
  if (!was) {
    forgetPresence(NOTE_KEY);
    forgetSwap(`${NOTE_KEY}-text`);
  }
  dockPending = {
    was,
    drawnTop: was ? (drawn?.dockTop ?? null) : null,
    controls: was ? (drawn?.controls ?? null) : null,
  };
  writeBar(dockParts, ctx, mode, leave.slot);
  bar.dataset.shown = "true";
  bar.inert = false;
  bar.removeAttribute("aria-hidden");
}

// A new height slides the bar from where it was drawn, and a slide still heading for the same
// place carries on; with `restage`, the view on the stage refits: a picture from where it is
// drawn, the editor with the bar, by the same slide.
function settleDock({ restage }) {
  const pending = dockPending;
  if (!pending || !dockBar) return;
  dockPending = null;
  const laidTop = dockBar.parentElement.offsetTop + dockBar.offsetTop;
  const height = dockBar.offsetHeight;
  const resized = pending.was && moved(height, dockHeight);
  dockHeight = height;
  const heading = dockSlide?.playState === "running" && !moved(laidTop, dockLaidTop ?? laidTop);
  dockLaidTop = laidTop;
  let shift = 0;
  if (!heading) {
    dockSlide?.cancel();
    dockSlide = null;
    const top = dockBar.getBoundingClientRect().top;
    if (pending.drawnTop !== null && moved(pending.drawnTop, top)) {
      shift = pending.drawnTop - top;
      dockSlide = dockBar.animate(
        { translate: [`0 ${shift}px`, "0 0"] },
        { duration: motionMs(GLIDE_MOTION[0]), easing: motionEase(GLIDE_MOTION[1]) },
      );
    }
  }
  glideControls(pending.controls);
  if (!restage || !resized || !shown?.element.isConnected) return;
  if (shown.restage) shown.restage(shift);
  else shown.refit?.(stageSize(canvasStage));
}

// Where each of the bar's controls is drawn, from the bar's own corner so the bar's slide does not
// count, under what stays the same across renders: a rebuilt one's focus key, else the node the
// editor keeps.
function controlOffsets(bar) {
  const origin = bar.getBoundingClientRect();
  return new Map(
    Array.from(bar.querySelectorAll(":is(.apply-bar-tools, .apply-bar-actions) button"), (node) => {
      const box = node.getBoundingClientRect();
      return [
        node.dataset.focusKey ?? node,
        { node, x: box.left - origin.left, y: box.top - origin.top },
      ];
    }),
  );
}

// A control this render moved within the bar glides over from where it was drawn, and one new to a
// bar already up fades in where it lands. A glide still heading where its control rests carries on,
// onto the rebuilt node if there is one. Read after the bar's own slide starts, as the controls are.
function glideControls(drawnAt) {
  const running = controlGlides;
  controlGlides = new Map();
  const timing = { duration: motionMs("--motion-base"), easing: motionEase("--ease-glide") };
  for (const [key, { node, x, y }] of drawnAt ? controlOffsets(dockBar) : []) {
    const glide = running.get(key);
    running.delete(key);
    const live = glide?.animation.playState === "running" ? glide : null;
    const lift = live?.node === node ? glideOffset(live) : { x: 0, y: 0 };
    const rest = { x: x - lift.x, y: y - lift.y };
    if (live && !moved(live.rest.x, rest.x) && !moved(live.rest.y, rest.y)) {
      controlGlides.set(key, live.node === node ? live : carryGlide(live, node));
      continue;
    }
    live?.animation.cancel();
    const from = drawnAt.get(key);
    const shift = from ? { x: from.x - rest.x, y: from.y - rest.y } : null;
    if (!shift)
      controlGlides.set(key, {
        node,
        rest,
        shift,
        animation: node.animate({ opacity: [0, 1] }, timing),
      });
    else if (moved(shift.x, 0) || moved(shift.y, 0))
      controlGlides.set(key, {
        node,
        rest,
        shift,
        animation: node.animate({ translate: [`${shift.x}px ${shift.y}px`, "0 0"] }, timing),
      });
  }
  for (const glide of running.values()) glide.animation.cancel();
}

// How far a running control glide holds its node from where it rests; a fade moves nothing.
function glideOffset({ animation, shift }) {
  if (!shift) return { x: 0, y: 0 };
  const left = 1 - (animation.effect.getComputedTiming().progress ?? 1);
  return { x: shift.x * left, y: shift.y * left };
}

// Copied before the old one is cancelled, which would clear the timing the copy starts from.
function carryGlide(glide, node) {
  const animation = copyAnimation(glide.animation, node);
  glide.animation.cancel();
  return { ...glide, node, animation };
}

// The bar keeps what it last showed while it sinks away, as a copy would, out of reach of focus.
function leaveDock(bar) {
  bar.dataset.shown = "false";
  bar.inert = true;
  bar.setAttribute("aria-hidden", "true");
  for (const node of bar.querySelectorAll("[id], [data-focus-key]")) {
    node.removeAttribute("id");
    delete node.dataset.focusKey;
  }
}

export function canvasMode(ctx) {
  const { arrange, sharing, studio, computers } = ctx;
  if (arrange.active)
    return isConnected(sharing) && hasEditableArrangement(sharing) ? "edit" : "waiting";
  if (!computers.items.length) return "empty";
  return studio.canvasComputer?.setup?.saved === true ? "saved" : "unarranged";
}

// Every computer of the connected group, this one included, has displays to draw, and they have a
// place the editor can draw them at. Groups of more than two are keyed by fingerprint, so no member
// name is assumed.
function hasEditableArrangement(sharing) {
  const { groups, placement } = arrangementForSharing(sharing) ?? {};
  const localKey = groupFromView(sharing.view)?.localKey;
  return Boolean(
    groups?.order?.length >= 2 &&
    localKey &&
    groups.order.includes(localKey) &&
    groups.order.every((key) => groups.byKey[key]?.displays?.length) &&
    isPlacement(groups, placement),
  );
}

// Each computer's picture is its own view, so moving between computers cross-fades.
function viewSignature(mode, ctx) {
  const fingerprint = ctx.studio.canvasComputer?.fingerprint ?? "";
  if (mode === "waiting") return `${mode}:${isConnected(ctx.sharing)}`;
  return mode === "saved" || mode === "unarranged" ? `${mode}:${fingerprint}` : mode;
}

// Built off screen; `mounted(stage)` draws what needs the stage size once it is in the document.
function buildView(mode, ctx) {
  if (mode === "edit") return editView(ctx);
  if (mode === "saved") return savedView(ctx);
  if (mode === "waiting") return waitingView(ctx);
  if (mode === "unarranged") return unarrangedView(ctx);
  return emptyView(ctx);
}

function stageSize(node) {
  return { width: node.clientWidth, height: node.clientHeight };
}

// One watch for the life of the window: while the canvas box glides, whether a banner, the dock or
// the window moved it, the picture holds its fit, and it refits once the box settles.
function watchStage(stage) {
  stageWatch ??= watchSize(stage, {
    change: (size) => shown?.hold?.(size),
    settle: (size) => shown?.refit?.(size),
  });
}

// The outgoing view fades where it stands while the new one rises in; a view replaced mid-fade
// leaves from the opacity it had reached.
function showView(stage, view) {
  const leaving = shown?.element?.isConnected ? shown.element : null;
  if (leaving) {
    const opacity =
      drawn?.element === leaving ? drawn.opacity : Number(getComputedStyle(leaving).opacity);
    rises.get(leaving)?.cancel();
    leaving.dataset.exit = "true";
    leaving.inert = true;
    leaving.setAttribute("aria-hidden", "true");
    for (const node of [leaving, ...leaving.querySelectorAll("[id], [data-focus-key]")]) {
      node.removeAttribute("id");
      delete node.dataset.focusKey;
    }
    if (motionEnabled() && opacity > 0)
      leaving
        .animate([{ opacity }, { opacity: 0 }], {
          duration: motionMs("--motion-fast"),
          easing: motionEase("--ease-in-out"),
          fill: "forwards",
        })
        .finished.then(
          () => leaving.remove(),
          () => leaving.remove(),
        );
    else leaving.remove();
  }
  for (const stale of stage.querySelectorAll(":scope > :not([data-exit='true'])")) stale.remove();
  stage.append(view.element);
  shown = view;
  if (leaving) riseIn(view.element);
}

// Reduced motion turned on mid-glide lands everything on the canvas, its bar and menus included.
reducedMotion.addEventListener("change", () => {
  if (!reducedMotion.matches || !canvasPane) return;
  for (const animation of canvasPane.getAnimations({ subtree: true }))
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
});

// Each view's rise, the one animation a view itself runs: asking the view would force a layout.
const rises = new WeakMap();

function riseIn(element) {
  if (!motionEnabled()) return;
  const rise = element.animate(
    [
      {
        opacity: 0,
        transform: `translateY(${motionToken("--motion-rise")}) scale(${motionToken("--scale-sheet")})`,
      },
      { opacity: 1, transform: "none" },
    ],
    { duration: motionMs("--motion-base"), easing: motionEase() },
  );
  rises.set(element, rise);
}

// --- banners ------------------------------------------------------------------

function renderBanners(container, ctx) {
  clear(container);
  const canvas = ctx.studio.view === "canvas";
  const banners = [
    ["canvas-alert", canvas ? ctx.pageAlert : null],
    ...attentionBanners(ctx),
    ["canvas-display-notice", displayNoticeBanner(ctx)],
    ["canvas-update-ready", updateReadyBanner(ctx)],
  ];
  for (const [key, node] of banners) {
    const panel = presence(key, canvas ? node : null);
    if (panel) container.append(panel);
  }
}

export function banner({ tone, iconName, title, body, actions = [], id }) {
  return el("section", {
    className: "banner",
    dataset: { tone },
    attrs: { id, role: tone === "danger" ? "alert" : "status" },
    children: [
      el("span", {
        className: "banner-glyph",
        attrs: { "aria-hidden": "true" },
        children: [icon(iconName, 16)],
      }),
      el("div", {
        className: "banner-copy",
        children: [
          title ? el("strong", { text: title }) : null,
          body ? el("p", { text: body, attrs: { title: body } }) : null,
        ],
      }),
      actions.length ? el("div", { className: "banner-actions", children: actions }) : null,
    ],
  });
}

// A computer switched on that cannot connect says so above the canvas, with a way to retry or let go.
function attentionBanners(ctx) {
  const { computers, sharing, active, actions, busy } = ctx;
  const local = localName(ctx);
  const enabled = resolveEnabledList(sharing.view, computers, active);
  const known = new Set(enabled);
  const shownBanners = [];
  for (const computer of computers.items) {
    const key = `canvas-attention-${computer.fingerprint}`;
    const status = known.has(computer.fingerprint)
      ? computerStatus(computer, sharing.view, active, local)
      : null;
    const attention = status && OFFLINE_KEYS.has(status.key);
    shownBanners.push([
      key,
      attention
        ? banner({
            tone: status.key === "error" ? "danger" : "warning",
            iconName: "triangle-alert",
            title: `${displayName(computer)}: ${status.label}`,
            body: status.detail,
            actions: [
              button("Turn off", {
                variant: "ghost",
                size: "sm",
                disabled: busy,
                focusKey: `${key}-pause`,
                onClick: () => actions.setComputerEnabled(computer.fingerprint, false),
              }),
              button("Try again", {
                variant: "secondary",
                size: "sm",
                iconName: "refresh-cw",
                disabled: busy,
                focusKey: `${key}-retry`,
                onClick: () => actions.setComputerEnabled(computer.fingerprint, true),
              }),
            ],
          })
        : null,
    ]);
  }
  return shownBanners;
}

// Only the computer in use has displays to rearrange, so the notice needs one to point at. A notice
// MonHop is already settling is a line in that computer's inspector instead.
function displayNoticeBanner(ctx) {
  const { actions, busy, peerName, sharing, activeComputer } = ctx;
  const notice = sharing.view?.displayNotice;
  if (!notice || !activeComputer) return null;
  const copy = displayNoticeCopy(notice.kind, peerName);
  if (!copy || copy.presentation !== "banner") return null;
  return banner({
    id: "canvas-display-notice",
    tone: "notice",
    iconName: "monitor",
    title: copy.title,
    body: copy.body,
    actions: [
      button(copy.secondaryLabel, {
        variant: "ghost",
        size: "sm",
        disabled: busy,
        focusKey: "canvas-display-notice-dismiss",
        onClick: actions.dismissDisplayNotice,
      }),
      button(copy.primaryLabel, {
        size: "sm",
        disabled: busy,
        focusKey: "canvas-display-notice-arrange",
        onClick: actions.changeLayout,
      }),
    ],
  });
}

// Shown whenever a downloaded build is ready, whether or not a computer is paired or in use.
function updateReadyBanner({ updates, actions }) {
  const { view, pending } = updates;
  if (view.phase !== "ready") return null;
  const hint = installHint(view);
  // A hint says why Restart waits; it is information, so it never takes an alarming tone.
  return banner({
    id: "canvas-update-ready",
    tone: hint ? "neutral" : "success",
    iconName: "refresh-cw",
    title: `MonHop ${view.availableVersion} is ready`,
    body: hint || UPDATE_READY_NOTE,
    actions: [
      button("Restart to update", {
        id: "canvas-updates-install",
        size: "sm",
        disabled: pending || !canInstall(view),
        busy: pending,
        onClick: actions.installUpdate,
      }),
    ],
  });
}

// --- the read-only views ----------------------------------------------------------

function localPlatformOf(ctx) {
  return ctx.state.snapshot?.platform ?? ctx.platform;
}

function localName(ctx) {
  return platformLabel(localPlatformOf(ctx), true);
}

// The sidebar's own words for this computer, so its label never disagrees with its row.
function localStatus(ctx) {
  const local = ctx.studio.rows.find((entry) => entry.kind === "local");
  return local ? { label: local.label, tone: local.tone } : null;
}

// `live` while input crosses to this computer, which lights the crossings on the canvas.
function peerStatus(ctx, computer) {
  const status = computerStatus(computer, ctx.sharing.view, ctx.active, localName(ctx));
  return {
    label: status.label,
    tone: status.tone,
    offline: OFFLINE_KEYS.has(status.key),
    live: isSessionStatus(status),
  };
}

// A pairing on screen draws the place the new computer will take, and quiets the others; once it
// has paired, the new computer has its own place.
function pairingLive(ctx) {
  if (ctx.pairing && pairingStep(ctx.pairing, ctx.now) === "paired") return false;
  return ctx.studio.selection.kind === "new" || ctx.pairing?.view?.phase === "showing";
}

// A view outlives renames and fresh reports of its computer, so each update reads the computer
// again by fingerprint, falling back to the last one it saw.
function followComputer(computer) {
  let latest = computer;
  return (context) => (latest = findComputer(context.computers, computer.fingerprint) ?? latest);
}

function savedView(ctx) {
  const currentComputer = followComputer(ctx.studio.canvasComputer);
  const element = el("div", { className: "canvas-view", dataset: { view: "saved" } });
  const toast = el("p", {
    className: "canvas-toast",
    attrs: { role: "status" },
    children: [el("span"), el("span")],
  });
  let setupKey = null;
  let picture = null;
  let latest = ctx;
  let toastWords = null;
  const pictureNames = (context, computer) => {
    const peer = peerStatus(context, computer);
    return {
      local: localName(context),
      peer: displayName(computer),
      localPlatform: localPlatformOf(context),
      peerPlatform: computer.platform,
      statuses: { local: localStatus(context), peer },
      live: peer.live,
      quiet: pairingLive(context) ? ["peer"] : [],
      slot: pairingLive(context) ? SLOT_COPY : null,
    };
  };
  function draw(context, stage = null) {
    const current = currentComputer(context);
    const key = JSON.stringify(current.setup ?? null);
    const names = pictureNames(context, current);
    if (key !== setupKey || !picture?.update) {
      setupKey = key;
      const next = createDashboardArrangement(current.setup, {
        ...names,
        motionKey: `canvas-${current.fingerprint}-layout`,
        stage: stage ?? stageSize(element.parentElement ?? element),
        motion: MOTION,
      });
      if (picture) picture.element.replaceWith(next.element);
      else element.prepend(next.element);
      picture = next;
    } else picture.update(names);
  }
  function update(context) {
    latest = context;
    // Until it is mounted the picture waits for the stage size the render measures.
    if (picture) draw(context);
    const applied = hasAppliedLayout(context.sharing) && !isSessionStatus(context.status);
    // Named while shown only, so the words never change under the toast's fade.
    const words = receiptWords(context.sharing);
    if (applied && words !== toastWords) {
      toastWords = words;
      toast.firstElementChild.replaceWith(badge(words, "success", "check"));
    }
    toast.lastElementChild.textContent = applied
      ? `Sharing with ${context.peerName} starts in a moment.`
      : "";
    toast.dataset.shown = String(applied);
  }
  element.append(toast);
  update(ctx);
  return {
    element,
    update,
    mounted: (stage) => draw(latest, stage),
    hold: (size) => picture?.hold(size),
    refit: (size) => picture?.refit(size),
  };
}

// A canvas without an arrangement draws this computer's own displays above a card that says what
// comes next. `card(context)` builds that card; `slot(context)` names the place still empty. A
// card's `refresh(node)` updates it in place and returns true when its words changed, which may
// change its height.
function pictureView(ctx, { view, card, slot }) {
  const host = el("div", { className: "canvas-picture" });
  const element = el("div", { className: "canvas-view", dataset: { view }, children: [host] });
  let cardHeight = CARD_ESTIMATE;
  let latest = ctx;
  // A card replaced or rewritten on screen, measured once the render is written.
  let cardMoved = false;
  let cardRewritten = false;
  let cardGlide = null;
  const pictureNames = (context) => ({
    local: localName(context),
    localPlatform: localPlatformOf(context),
    statuses: { local: localStatus(context) },
    slot: slot(context),
    card: cardHeight,
  });
  let displaysKey = null;
  let picture = null;
  let cardKey = null;
  let cardNode = null;
  // The card sits under the picture, where the picture's fit puts it, and glides with it.
  function placeCard() {
    const top = picture?.cardTop();
    if (top !== null && top !== undefined) element.style.setProperty("--canvas-card-y", `${top}px`);
  }
  // A card still gliding is measured lifted off its glide, which carries on when its target stands.
  function measureCard({ glide = false } = {}) {
    const panel = cardNode?.firstElementChild ?? null;
    const running = cardGlide?.panel === panel ? cardGlide.animation : null;
    const shownHeight = running ? panel.getBoundingClientRect().height : cardHeight;
    if (running) running.effect.target = null;
    const height = cardNode?.isConnected ? cardNode.offsetHeight : 0;
    if (running) running.effect.target = panel;
    if (height > 0 && Math.abs(height - cardHeight) >= 1) {
      if (glide) glideCard(panel, shownHeight, height);
      cardHeight = height;
      picture?.setCard(height);
    }
    placeCard();
  }
  // A card rewritten in place grows or shrinks to its new height as it moves, clipped meanwhile.
  function glideCard(panel, from, to) {
    cardGlide?.animation.cancel();
    if (!panel || !motionEnabled() || !moved(from, to)) return;
    panel.style.overflow = "hidden";
    const animation = panel.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: motionMs("--motion-slow"),
      easing: motionEase("--ease-out"),
    });
    const glide = { panel, animation };
    cardGlide = glide;
    const done = () => {
      if (cardGlide !== glide) return;
      cardGlide = null;
      panel.style.removeProperty("overflow");
    };
    animation.addEventListener("finish", done);
    animation.addEventListener("cancel", done);
  }
  function draw(context, size = null) {
    const reported = context.state.snapshot?.displays ?? [];
    const key = JSON.stringify(reported);
    const names = pictureNames(context);
    if (key !== displaysKey) {
      displaysKey = key;
      picture = createLocalPicture(reported, {
        ...names,
        motionKey: `canvas-${view}-local`,
        stage: size ?? stageSize(element.parentElement ?? element),
        motion: MOTION,
      });
      host.replaceChildren(...(picture ? [picture.element] : []));
      element.dataset.picture = String(Boolean(picture));
    } else picture?.update(names);
  }
  function update(context) {
    latest = context;
    // Until it is mounted the picture waits for the stage size and card height one layout gives.
    if (displaysKey !== null) draw(context);
    const built = card(context);
    if (built.key !== cardKey) {
      cardKey = built.key;
      const next = el("div", { className: "canvas-card", children: [built.node] });
      if (cardNode) cardNode.replaceWith(next);
      else {
        // Its first place comes with the picture; gliding there from the top would read as a slip.
        next.dataset.placing = "";
        element.append(next);
      }
      cardNode = next;
      cardMoved = displaysKey !== null;
      cardRewritten = false;
    } else if (built.refresh?.(cardNode.firstElementChild)) {
      cardMoved = displaysKey !== null;
      cardRewritten = cardMoved;
    }
    placeCard();
  }
  update(ctx);
  return {
    element,
    update,
    mounted: (stage) => {
      const height = cardNode?.offsetHeight ?? 0;
      if (height > 0) cardHeight = height;
      draw(latest, stage);
      placeCard();
      // Drawn in place this frame; from the next one on it glides with the picture.
      const placed = cardNode;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => placed?.removeAttribute("data-placing")),
      );
    },
    settle: () => {
      if (!cardMoved) return;
      cardMoved = false;
      measureCard({ glide: cardRewritten });
      cardRewritten = false;
    },
    hold: (size) => {
      picture?.hold(size);
      placeCard();
    },
    refit: (size) => {
      picture?.refit(size);
      placeCard();
    },
  };
}

function placeholder({ title, body, actions = [] }) {
  return el("div", {
    className: "canvas-placeholder",
    children: [
      el("strong", { text: title }),
      body ? el("p", { text: body }) : null,
      actions.length ? el("div", { className: "card-actions", children: actions }) : null,
    ],
  });
}

// With nothing paired the canvas shows this computer's own displays, as the last check reported them.
function emptyView(ctx) {
  return pictureView(ctx, {
    view: "empty",
    slot: (context) => (pairingLive(context) ? SLOT_COPY : null),
    card: (context) => {
      const local = localName(context);
      const known = Boolean(context.state.snapshot?.displays?.length);
      const pairing = pairingLive(context);
      const title = known ? `${local}'s displays` : "No computer paired yet";
      if (pairing)
        return {
          key: `pairing:${title}`,
          node: placeholder({
            title,
            body: "The new computer's displays appear beside these once it pairs.",
          }),
        };
      const add = button("Add a computer", {
        disabled: context.busy,
        focusKey: "canvas-add-computer",
        onClick: () => context.actions.select("new"),
      });
      add.prepend(el("span", { className: "add-glyph", attrs: { "aria-hidden": "true" } }));
      return {
        key: `add:${title}`,
        node: placeholder({
          title,
          body: "Add a computer, then place its displays next to these so the pointer crosses where you expect.",
          actions: [add],
        }),
        refresh: (node) => {
          const control = node.querySelector('[data-focus-key="canvas-add-computer"]');
          if (control) control.disabled = context.busy;
        },
      };
    },
  });
}

function unarrangedView(ctx) {
  const currentComputer = followComputer(ctx.studio.canvasComputer);
  const { fingerprint } = ctx.studio.canvasComputer;
  const body = (context) =>
    `Place ${displayName(currentComputer(context))}'s displays next to this computer's, so the pointer crosses where you expect.`;
  return pictureView(ctx, {
    view: "unarranged",
    slot: (context) => ({ title: displayName(currentComputer(context)), detail: "Not placed yet" }),
    card: (context) => {
      const arrange = button("Arrange displays", {
        iconName: "monitor",
        disabled: context.busy || !context.studio.canArrange,
        focusKey: "canvas-arrange",
        onClick: () => context.actions.arrangeWith(fingerprint),
      });
      return {
        key: "unarranged",
        node: placeholder({ title: "Not arranged yet", body: body(context), actions: [arrange] }),
        // A rename rewrites the sentence in place, so the card keeps its button and its focus.
        refresh: (node) => {
          const control = node.querySelector('[data-focus-key="canvas-arrange"]');
          if (control) control.disabled = context.busy || !context.studio.canArrange;
          const sentence = node.querySelector(":scope > p");
          if (!sentence || sentence.textContent === body(context)) return false;
          sentence.textContent = body(context);
          return true;
        },
      };
    },
  });
}

// Arranging needs the link with the other computer; until it is up the canvas says what it waits for.
function waitingView(ctx) {
  if (isConnected(ctx.sharing)) {
    const element = el("div", {
      className: "canvas-view",
      dataset: { view: "blocked" },
      children: [
        el("div", {
          className: "canvas-card",
          children: [
            placeholder({
              title: "The displays cannot be arranged yet",
              body:
                arrangementForSharing(ctx.sharing)?.message ||
                "Reconnect every computer, then try again.",
            }),
          ],
        }),
      ],
    });
    return { element, update() {} };
  }
  const currentComputer = ctx.studio.canvasComputer
    ? followComputer(ctx.studio.canvasComputer)
    : () => null;
  return pictureView(ctx, {
    view: "waiting",
    slot: (context) => ({ title: context.peerName, detail: "Its displays appear once connected" }),
    card: (context) => {
      const { status } = context;
      const tone = status.tone === "error" ? "error" : "checking";
      const title = status.key === "connected" ? "Opening the arrangement" : status.label;
      return {
        key: `${tone}|${title}|${status.detail}`,
        node: stateCard({
          id: "canvas-waiting",
          tone,
          iconName:
            tone === "error" ? "triangle-alert" : platformIcon(currentComputer(context)?.platform),
          title,
          detail: status.detail,
        }),
      };
    },
  });
}

// --- arranging ----------------------------------------------------------------

function editView(ctx) {
  const element = el("div", { className: "canvas-view", dataset: { view: "edit" } });
  let mountedEditor = null;
  function update(context) {
    const editor = liveEditor(context);
    if (mountedEditor !== editor.element) {
      element.replaceChildren(editor.element);
      // An editor's first drawing does not bring its groups in, so a new one rises in as a view does.
      riseIn(editor.element);
      mountedEditor = editor.element;
    }
    // The editor is fed its new state only once it is in the document, so a moved group animates there.
    editor.mounted();
  }
  let first = liveEditor(ctx);
  element.append(first.element);
  mountedEditor = first.element;
  return {
    element,
    update,
    mounted: () => {
      first?.mounted();
      first = null;
    },
    restage: (shift) => live?.editor.restage?.(shift),
  };
}

// Reset returns to the applied arrangement, so it stays off while the draft already matches it.
function resetControl({ sharing, actions, busy }) {
  const target = arrangementResetTarget(sharing);
  const enabled = !busy && canResetArrangement(sharing);
  return {
    enabled,
    hint:
      target?.origin === "applied"
        ? `Go back to the arrangement applied on ${everyComputer(sharing)}`
        : "Go back to the default side-by-side placement",
    apply: () => {
      if (target) actions.resetArrangement();
    },
  };
}

// Apply and the way out, the editor's own Reset and Fit, and the saved arrangements and the
// displays in use a press away in menus over the canvas. The bar's parts stay put, so the editor's
// controls never leave the document between renders and keep their focus.
function writeBar(parts, ctx, mode, leave) {
  const { sharing, canvasMenu } = ctx;
  const applying = sharing.pending?.kind === "apply" || isSyncing(sharing);
  const editing = mode === "edit";
  if (!sharing.view?.editing) draftChanged = false;
  else if (isConnected(sharing) && !isBusySharing(sharing))
    draftChanged = canResetArrangement(sharing);
  const toggles = editing
    ? [
        menuToggle(ctx, "saved", "Saved arrangements", sharing.arrangements.length),
        Object.values(displayUseChoices(sharing)).some((list) => list.length)
          ? menuToggle(ctx, "use", "Displays in use")
          : null,
      ]
    : [];
  parts.status.replaceChildren(
    ...[statusCell(ctx, editing), noteLine(editing ? sharing.message : "")].filter(Boolean),
  );
  parts.drawers.replaceChildren(...toggles.filter(Boolean));
  const controls = (editing && live?.controls) || null;
  const shownControls = parts.drawers.nextElementSibling;
  if (shownControls !== controls) {
    shownControls?.remove();
    if (controls) parts.tools.append(controls);
  }
  parts.actions.replaceChildren(
    ...[
      leave ? leaveButton(ctx, applying, leave === "gone") : null,
      applyButton(ctx, editing, applying),
    ].filter(Boolean),
  );
  function menuToggle(context, kind, label, count = 0) {
    const open = canvasMenu?.kind === kind && !canvasMenu.display;
    const toggle = button("", {
      variant: "ghost",
      size: "sm",
      pressed: open,
      focusKey: `apply-bar-${kind}`,
      onClick: () => context.actions.toggleCanvasMenu(kind),
    });
    toggle.append(el("span", { text: label, children: [count ? countLabel(kind, count) : null] }));
    toggle.classList.add("apply-bar-drawer-toggle");
    toggle.dataset.menuOpener = "true";
    toggle.setAttribute("aria-haspopup", "dialog");
    toggle.setAttribute("aria-expanded", String(open));
    const chevron = icon("chevron-right", 12);
    chevron.classList.add("apply-bar-chevron");
    // The toggle is rebuilt on every poll, so the chevron's turn carries on from when it was pressed.
    const elapsed = sinceChanged(`apply-bar-${kind}-open`, open);
    if (elapsed < motionMs("--motion-spring")) {
      chevron.dataset.enter = "true";
      chevron.style.setProperty("--motion-delay", `${-Math.round(elapsed)}ms`);
    }
    toggle.append(chevron);
    return toggle;
  }
}

// The count is read after the toggle is drawn, so it fades in instead of popping, across rebuilds.
function countLabel(kind, count) {
  const node = el("span", { className: "apply-bar-count", text: ` (${count})` });
  const elapsed = sinceChanged(`apply-bar-${kind}-count`, count);
  if (elapsed < motionMs("--motion-base")) {
    node.dataset.enter = "true";
    node.style.setProperty("--motion-delay", `${-Math.round(elapsed)}ms`);
  }
  return node;
}

// The only way out of arranging. Leaving keeps what both computers already run, so once the draft
// differs from it the button says it discards; before the edit opens there is nothing to discard.
// An Apply that ends the edit leaves it `gone`: it fades out where it stands until the bar sinks.
function leaveButton({ sharing, actions, busy }, applying, gone) {
  const leave = button("", {
    variant: "ghost",
    size: "sm",
    disabled: gone || (busy && !applying),
    focusKey: "apply-bar-leave",
    onClick: actions.leaveArrange,
  });
  if (!gone) leaveLabel = !sharing.view?.editing ? 0 : draftChanged ? 2 : 1;
  leave.append(stableLabel("apply-bar-leave", LEAVE_LABELS, leaveLabel));
  leave.dataset.gone = String(gone);
  leave.inert = gone;
  if (gone) leave.setAttribute("aria-hidden", "true");
  // Rebuilt on every poll, so the fade carries on from when the edit ended.
  const elapsed = sinceChanged("apply-bar-leave-gone", gone);
  if (elapsed < motionMs("--motion-base")) {
    leave.dataset.enter = "true";
    leave.style.setProperty("--motion-delay", `${-Math.round(elapsed)}ms`);
  }
  return leave;
}

// The error under the status comes and goes by height and fade, and a new one cross-fades in.
function noteLine(message) {
  return presence(
    NOTE_KEY,
    message ? swap(`${NOTE_KEY}-text`, note(message, "danger"), message, { block: true }) : null,
  );
}

function applyButton({ sharing, actions, busy }, editing, applying) {
  const apply = button("", {
    busy: applying,
    size: "sm",
    disabled: !editing || applying || busy || !canApplySetup(sharing),
    focusKey: "displays-apply",
    onClick: actions.applySetup,
  });
  const labels = [`Apply on ${everyComputer(sharing)}`, "Applying…"];
  apply.append(stableLabel("displays-apply", labels, applying ? 1 : 0));
  return apply;
}

// The status cross-fades between its states in one cell that keeps the height of the longest line
// this mode can show, so a change of state never resizes the bar under the canvas.
function statusCell(ctx, editing) {
  const words = statusCopy(ctx.sharing);
  const copy = editing ? [words.unchanged, words.moved] : [words.waiting];
  const line = editing
    ? syncStatus(ctx, draftChanged)
    : el("p", { className: "progress-line", text: words.waiting });
  return el("div", {
    className: "apply-bar-sync",
    children: [
      ...copy.map((sentence) =>
        el("p", {
          className: "progress-line",
          text: sentence,
          dataset: { sizer: "true" },
          attrs: { "aria-hidden": "true" },
        }),
      ),
      swap("apply-bar-sync", line, line.textContent, { block: true }),
    ],
  });
}

// The overall state on the left, and the way to take input back, drawn as the keys to hold.
function renderStatusBar(nodes, ctx, { quiet = false } = {}) {
  const { status } = ctx;
  const write = quiet ? writeLabel : setLabel;
  nodes.statusBarDot.dataset.tone = status.tone;
  const text = nodes.statusBarText;
  if (!text.querySelector(".status-bar-label")) {
    text.replaceChildren(
      el("span", { className: "status-bar-label" }),
      el("span", { className: "status-bar-detail" }),
    );
  }
  const detail = status.detail && status.detail !== status.label ? status.detail : "";
  write(text.querySelector(".status-bar-label"), status.label);
  write(text.querySelector(".status-bar-detail"), detail);
  text.title = detail ? `${status.label} · ${detail}` : status.label;
  renderEscape(nodes.statusBarText.closest(".status-bar"), ctx.platform);
}

function writeLabel(node, label) {
  if (node.textContent !== label) node.textContent = label;
}

function renderEscape(bar, platform) {
  const escape = bar?.querySelector(".status-bar-escape");
  if (!escape || escapePlatform === platform) return;
  escapePlatform = platform;
  escape.title = ESCAPE_SENTENCE;
  escape.replaceChildren(
    el("span", { className: "visually-hidden", text: ESCAPE_SENTENCE }),
    el("span", {
      className: "status-bar-keys",
      attrs: { "aria-hidden": "true" },
      children: [
        el("span", { text: "Hold" }),
        el("span", {
          className: "keycaps",
          children: escapeKeys(platform).map(keycap),
        }),
        el("span", { className: "status-bar-escape-long", text: "for 2 s to take input back" }),
        el("span", { className: "status-bar-escape-short", text: "for 2 s" }),
      ],
    }),
  );
}

function keycap(label) {
  return el("kbd", { className: "keycap", text: label });
}

// The app rebuilds this screen on every status poll; keeping the editor alive keeps a drag alive with it.
let live = null;
// Whether the draft differs from what both computers run. canResetArrangement reads false while a
// command is in flight or the link is down, so its last answer stands until it can answer again.
let draftChanged = false;
const LEAVE_LABELS = ["Cancel", "Done", "Discard changes"];
const NOTE_KEY = "apply-bar-note";
// Apply reaches the computers connected now, so the words name only those. One offline is carried
// with the displays it showed last and is sent the newer arrangement once it connects again.
function everyComputer(sharing) {
  return reachWords(groupReach(sharing));
}

function reachWords({ total, connected }) {
  if (connected < total) return `the ${connected} connected computer${connected === 1 ? "" : "s"}`;
  return total > 2 ? `all ${total} computers` : "both computers";
}

// What the last apply reached, taken while its links were up: its receipt outlives them.
let appliedReach = null;
function noteApplyReach(sharing) {
  const sync = sharing.view?.sync?.state;
  const applying =
    sharing.pending?.kind === "apply" || ["sending", "receiving", "applied"].includes(sync);
  const reach = groupReach(sharing);
  if (applying && reach.connected >= 2) appliedReach = reach;
}

function receiptWords(sharing) {
  return `Applied on ${reachWords(appliedReach ?? groupReach(sharing))}`;
}

// A view is replaced, never changed, so each one is counted once however many words ask.
const groupReaches = new WeakMap();
function groupReach({ view }) {
  if (!view) return { total: 0, connected: 0 };
  let reach = groupReaches.get(view);
  if (!reach) {
    const group = groupFromView(view);
    const order = group?.order ?? [];
    const connected = order.filter((key) => group.byKey[key].live !== false).length;
    reach = { total: order.length, connected };
    groupReaches.set(view, reach);
  }
  return reach;
}

function groupSize(sharing) {
  return groupReach(sharing).total;
}

function statusCopy(sharing) {
  const all = everyComputer(sharing);
  const { total, connected } = groupReach(sharing);
  const offline = total - connected;
  const later =
    offline > 0
      ? ` ${offline === 1 ? "The offline one gets it once it connects" : "The offline ones get it once they connect"}.`
      : "";
  return {
    waiting: `Sharing is paused while you arrange. Apply turns on once ${total > 2 ? "another computer connects" : "both computers connect"}.`,
    unchanged: `Apply saves this arrangement on ${all}.${later}`,
    moved: `You moved displays. Apply to use this arrangement on ${all}.${later}`,
  };
}

// Today's exactly-two-computer options (`localPlatform`/`peerPlatform`/`localLabel`/`peerLabel`) for
// up to two members, unchanged; past that the picture needs a member per computer, so this instead
// hands the view a `members` list (arrangement-view-model.mjs assigns each one the same "local",
// "peer", "peer-2".."peer-6" tones it always has) built from the connected group's own order.
function liveOptions(ctx) {
  const { sharing, computers } = ctx;
  const view = sharing.view;
  const group = groupFromView(view);
  if (!group || group.order.length <= 2)
    return {
      localPlatform: view.localPlatform,
      peerPlatform: view.peerPlatform,
      localLabel: platformLabel(view.localPlatform, true),
      peerLabel: ctx.peerName,
    };
  return { members: memberOptions(group, computers, ctx) };
}

// The label, platform and key for each member of the connected group, in the group's own order
// (local first): a paired computer's own name when one is found, `ctx.peerName`'s fallback chain
// otherwise, so a member MonHop has not read a name for yet still gets something to show.
function memberOptions(group, computers, ctx) {
  return group.order.map((memberKey) => {
    const member = group.byKey[memberKey];
    return {
      key: memberKey,
      platform: member.platform,
      label: member.local
        ? platformLabel(member.platform, true)
        : memberLabel(member, computers, ctx),
    };
  });
}

function memberLabel(member, computers, ctx) {
  const computer = member.fingerprint ? findComputer(computers, member.fingerprint) : null;
  return computer ? displayName(computer) : ctx.peerName;
}

// Every member is on the link while arranging, so each label's dot shows the same live state.
function labelTones(ctx, options) {
  const tone = ctx.status.tone;
  const keys = options.members?.map((member) => member.key) ?? ["local", "peer"];
  return Object.fromEntries(keys.map((key) => [key, { tone }]));
}

// What the editor is fed on each render, worked out once however many places ask for it.
const editorStates = new WeakMap();

function editorStateOf(ctx) {
  let state = editorStates.get(ctx);
  if (!state) editorStates.set(ctx, (state = editorState(ctx)));
  return state;
}

function editorState(ctx) {
  const { sharing, actions, busy } = ctx;
  const reset = resetControl(ctx);
  const setup = liveOptions(ctx);
  return {
    setup,
    key: JSON.stringify(setup),
    reset,
    arrangement: arrangementForSharing(sharing),
    handlers: {
      onCommit: (placement, moving) => actions.commitArrangement(placement, moving),
      onReset: reset.apply,
      onShowMonitor: (monitor, side) => actions.showMonitorOn(monitor, side),
      onPickDisplay: (id) => actions.pickDisplay(id),
      onLift: () => actions.closeCanvasMenu(),
      onScene: () => menus?.shell.reposition(),
    },
    shared: sharedMonitorChoices(sharing),
    selectedDisplay: ctx.canvasMenu?.kind === "use" ? (ctx.canvasMenu.display ?? null) : null,
    labelDetails: labelTones(ctx, setup),
    busy,
  };
}

// The editor for these computers, made again only when they change, so its Reset and Fit are in
// hand before the Apply bar that carries them is laid out.
function editorFor(ctx, state = editorStateOf(ctx)) {
  if (live?.key === state.key) return live;
  releaseEditor();
  const { setup, handlers, arrangement, shared, selectedDisplay, labelDetails, reset } = state;
  const view = createArrangementView({
    ...setup,
    ...handlers,
    arrangement,
    shared,
    selectedDisplay,
    labelDetails,
    disabled: state.busy,
    canReset: reset.enabled,
    resetHint: reset.hint,
  });
  // Reset and Fit ride in the Apply bar; the editor still drives them there.
  const controls = view.element.querySelector(".arrangement-controls");
  controls?.remove();
  live = { key: state.key, editor: view, handle: null, controls };
  return live;
}

function liveEditor(ctx) {
  const { actions } = ctx;
  const state = editorStateOf(ctx);
  const { setup, handlers, arrangement, shared, selectedDisplay, labelDetails, reset, busy } =
    state;
  const editor = editorFor(ctx, state).editor;
  // app.js destroys whatever view it holds on the next render; only the handle it still holds may tear the editor down.
  const handle = {
    element: editor.element,
    destroy() {
      if (live?.handle === handle) releaseEditor();
    },
  };
  live.handle = handle;
  actions.setArrangementView(handle);
  return {
    element: editor.element,
    mounted: () =>
      editor.update({
        arrangement,
        shared,
        selectedDisplay,
        labelDetails,
        disabled: busy,
        canReset: reset.enabled,
        resetHint: reset.hint,
        handlers,
        members: setup.members,
      }),
  };
}

function releaseEditor() {
  live?.editor.destroy();
  live = null;
}

function syncStatus(ctx, changed) {
  const { sharing, actions, busy } = ctx;
  const sync = sharing.view?.sync ?? { state: "idle", message: "" };
  const line = el("div", { className: "progress-line" });
  if (sharing.pending?.kind === "apply" || sync.state === "sending") {
    line.dataset.tone = "busy";
    line.append(
      el("span", { className: "spinner" }),
      el("span", { text: `Applying on ${everyComputer(sharing)}…` }),
    );
  } else if (sync.state === "receiving") {
    line.dataset.tone = "busy";
    line.append(
      el("span", { className: "spinner" }),
      el("span", { text: `Receiving an arrangement from ${ctx.peerName}…` }),
    );
  } else if (appliedDraft(sharing)) {
    line.dataset.tone = "success";
    line.append(badge(receiptWords(sharing), "success", "check"));
  } else if (sync.state === "rejected") {
    line.dataset.tone = "danger";
    const other = groupSize(sharing) > 2 ? "A computer" : "The other computer";
    const reason = sync.message || `${other} could not use this arrangement.`;
    line.append(
      badge("Not applied", "danger"),
      el("span", { className: "progress-line-text", text: reason, attrs: { title: reason } }),
      button("Try again", {
        variant: "ghost",
        size: "sm",
        iconName: "refresh-cw",
        disabled: !canApplySetup(sharing) || busy,
        focusKey: "apply-bar-retry",
        onClick: actions.applySetup,
      }),
    );
  } else {
    const words = statusCopy(sharing);
    line.append(el("span", { text: changed ? words.moved : words.unchanged }));
  }
  return line;
}

// Checking the draft validates every crossing, so each sharing state is checked once, however many
// parts of the render ask. Sharing states are replaced, never changed, so one is a draft revision.
const draftChecks = new WeakMap();

function draftCheck(sharing) {
  let check = draftChecks.get(sharing);
  if (!check) draftChecks.set(sharing, (check = {}));
  return check;
}

function savableDraft(sharing) {
  return (draftCheck(sharing).savable ??= canSaveArrangement(sharing, "draft"));
}

function appliedDraft(sharing) {
  return (draftCheck(sharing).applied ??= hasAppliedCurrentLayout(sharing));
}

// --- menus over the editor ---------------------------------------------------

// The menus and their pages, made with the pane and kept for the life of the window, and the
// actions of the latest render, which their controls call.
let menus = null;
let menuActions = null;
// Each saved entry's drawing, kept until the connected displays change.
const previews = new WeakMap();

function renderMenus(nodes, ctx, mode) {
  menuActions = ctx.actions;
  menus ??= {
    shell: createCanvasMenu(nodes.canvasPane, { onDismiss: () => menuActions.closeCanvasMenu() }),
    saved: createSavedPage(() => menuActions),
    displays: createDisplaysPage(() => menuActions),
    scope: null,
  };
  // Settings covering the canvas puts the menu away too, so its Escape and presses stop listening.
  const menu = mode === "edit" && ctx.studio.view === "canvas" ? ctx.canvasMenu : null;
  if (!menu) {
    menus.shell.hide();
    menus.scope = null;
    return;
  }
  const animate = menus.shell.isOpen() && motionEnabled();
  if (menu.kind === "saved") showSavedMenu(nodes, ctx, animate);
  else showDisplaysMenu(nodes, ctx, menu.display ?? null, animate);
}

function menuToggleOf(nodes, kind) {
  return nodes.canvasDock.querySelector(`[data-focus-key="apply-bar-${kind}"]`);
}

function memberTones(ctx) {
  const members = membersFromOptions(editorStateOf(ctx).setup);
  return members
    ? Object.fromEntries(members.order.map((key) => [key, members.byKey[key].tone]))
    : {};
}

function showSavedMenu(nodes, ctx, animate) {
  const { sharing, busy } = ctx;
  const canSave = savableDraft(sharing);
  const items = newestFirst(sharing.arrangements).map((entry) => ({
    key: savedEntryKey(entry),
    name: entry.name,
    entry,
    crossings: entry.crossings,
    loadable: !busy && canLoadArrangement(sharing, entry.name, entry.members ?? null),
    // A listed name is valid already, so any row can be overwritten exactly when the draft can be saved.
    overwritable: !busy && canSave,
    tiles: previewOf(sharing, entry),
  }));
  const steady = menus.scope === "saved";
  menus.scope = "saved";
  menus.shell.show({
    kind: "saved",
    page: menus.saved,
    label: "Saved arrangements",
    anchor: () => menuToggleOf(nodes, "saved")?.getBoundingClientRect() ?? null,
    prefer: "above",
    align: "start",
    openers: "[data-menu-opener]",
    returnFocus: () => menuToggleOf(nodes, "saved"),
    update: () =>
      menus.saved.update({
        items,
        busy,
        savable: !busy && canSave,
        canSave,
        listed: arrangementsListed(sharing),
        members: draftMemberKeys(sharing),
        tones: memberTones(ctx),
        animate: animate && steady,
      }),
  });
}

// The draft's computers as the library keys a set, sorted; null while the view leaves one unnamed.
// The other computers only: a pair's view names this computer once a record is applied, and Rust
// adds it before checking the set.
function draftMemberKeys(sharing) {
  const peers = arrangedPeers(sharing.view);
  return peers.length ? peers : null;
}

function previewOf(sharing, entry) {
  const kept = previews.get(entry);
  if (kept?.view === sharing.view) return kept.tiles;
  const tiles = storedLayoutTiles(sharing, entry.layout);
  previews.set(entry, { view: sharing.view, tiles });
  return tiles;
}

// From a display the menu lists that display's computer beside it; from the Apply bar, every
// computer above the bar.
function showDisplaysMenu(nodes, ctx, display, animate) {
  const { sharing, busy } = ctx;
  const choices = displayUseChoices(sharing);
  const members = membersFromOptions(editorStateOf(ctx).setup);
  const owner = display ? displayOwner(choices, display) : null;
  const scope = owner ?? "all";
  const rescoped = menus.scope !== scope;
  menus.scope = scope;
  const sections = displaySections({ choices, members, scope: owner, selected: display });
  menus.shell.show({
    kind: "displays",
    page: menus.displays,
    label: owner ? `${members.byKey[owner].label} displays` : "Displays in use",
    anchor: owner
      ? () => live?.editor.displayRect(display) ?? null
      : () => menuToggleOf(nodes, "use")?.getBoundingClientRect() ?? null,
    prefer: owner ? "below" : "above",
    align: owner ? "center" : "start",
    openers: "[data-menu-opener], .arrangement-display",
    swap: rescoped,
    returnFocus: () =>
      owner
        ? nodes.canvasStage.querySelector(`[data-focus-key="arrangement-group-${owner}"]`)
        : menuToggleOf(nodes, "use"),
    update: () =>
      menus.displays.update({
        sections,
        scoped: owner !== null,
        busy,
        animate: animate && !rescoped,
      }),
  });
}
