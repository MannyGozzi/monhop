import {
  applySnapshot,
  autoSelectInterface,
  canSelectInterface,
  dismissMessages,
  errorMessages,
  initialState,
  nativeCheckState,
  networkLabel,
  pairingOpenGate,
  selectInterface,
  selectedInterface,
  setupVerdict,
} from "./model.mjs";
import {
  applyPairingView,
  canShowPairingCode,
  canSubmitPairingCode,
  choosePairingMode as withPairingMode,
  codeTimeLeft,
  editPairingEntry,
  entryEditRedraws,
  failPairingEntry,
  initialPairingState,
  isBusyPairing,
  isPairingAttemptLive,
  leavePairingPlan,
  openedPairingOn,
  pairingFailure,
  pairingPollDelay,
  pairingStep,
  platformLabel,
  settlePairingCommand,
  settledRuns,
  openAnswered,
  withPairingNetwork,
} from "./pairing-model.mjs";
import {
  COUNTDOWN_TEXT_ID,
  PAIRING_CODE_INPUT_ID,
  countdownText,
  pairingInspector,
} from "./screen-computers.mjs";
import {
  applySharingView,
  arrangementByName,
  arrangementsFor,
  arrangementsListed,
  arrangementsScope,
  forgetThrough,
  linkedMembers,
  beginPending,
  canApplySetup,
  canEditLayout,
  canLoadArrangement,
  canSaveArrangement,
  failPending,
  failSavedList,
  failSharingPoll,
  initialSavedList,
  initialSharingState,
  initializeArrangement,
  isActionBusy,
  isArrangement,
  isBusySharing,
  isConnected,
  isCurrentPending,
  isCurrentRead,
  isEditingLayout,
  isLinkActive,
  isSessionActive,
  layoutForSave,
  loadArrangement,
  loadArrangementLayout,
  normalizeSharingView,
  resetArrangement as resetSharingArrangement,
  sameSharingView,
  savedListEdit,
  savedListRead,
  savedListStale,
  setArrangement,
  setArrangements,
  staleArrangements,
  setDisplayInUse,
  setMonitorSide,
  settlePending,
  settleSavedList,
  shouldPollSharing,
} from "./sharing-model.mjs";
import {
  beginCopyFeedback,
  copyFeedbackFailure,
  copyFeedbackSuccess,
  emptyCopyFeedback,
  isCopyReplyCurrent,
} from "./copy-feedback-model.mjs";
import { accordionManager, glideWidth } from "./accordion.mjs";
import {
  canOpenPairingOnEntry,
  recordPairingOpenContext,
  selectedNetworkContextKey,
  shouldStartAutomaticSnapshot,
  snapshotCheckResult,
} from "./auto-check.mjs";
import {
  beginComputerArrangements,
  computerArrangements,
  coverComputersLoad,
  displayName,
  failComputerArrangements,
  findComputer,
  finishComputersLoad,
  followSetupRevision,
  initialComputerArrangements,
  initialComputers,
  initialComputersLoad,
  normalizeComputers,
  pruneComputerArrangements,
  requestComputersLoad,
  setComputerArrangements,
} from "./computers-model.mjs";
import { activeStatus, findPeer } from "./computer-status.mjs";
import {
  ARRANGE_PAUSES,
  clearForgetFor,
  keepForgetArmed,
  isComputerEnabled,
  isLinkedWith,
  keepForgetListed,
  loadGate,
  pressForget,
  renameEditAfter,
  resolveEnabledList,
} from "./computer-card-model.mjs";
import { clipboardContext, invokeSetComputerEnabled, pollFingerprint } from "./app-actions.mjs";
import { autoscrollContext } from "./autoscroll-model.mjs";
import { swipeContext } from "./swipe-model.mjs";
import { keyboardCommands, keyboardContext } from "./keyboard-model.mjs";
import {
  applyPointerSpeedStatus,
  choosePointerSpeed,
  failPointerSpeed,
  initialPointerSpeed,
  pointerSpeedContext,
  settlePointerSpeed,
} from "./pointer-speed-model.mjs";
import { forgetArrangementMotion } from "./dashboard-arrangement.mjs";
import {
  applyDimmingView,
  beginDimming,
  clampLevel,
  failDimming,
  initialDimming,
} from "./dimming-model.mjs";
import { setSlotPresent } from "./header-motion.mjs";
import {
  arrangeState,
  canvasFingerprint,
  computerSelection,
  inspectorKind,
  inspectorPresentation,
  isArrangeable,
  isPaused,
  listStep,
  localRowStatus,
  networkChip,
  networkMenuItems,
  pairedOnScreen,
  resolveSelection,
  resumeTarget,
  sameSelection,
  selectionFromKey,
  selectionKey,
  settleArrange,
  sidebarRows,
  toolbarState,
} from "./studio-model.mjs";
import {
  button,
  captureDims,
  clear,
  el,
  followDims,
  ghostOf,
  handOffFocus,
  handedOffFocus,
  icon,
  iconButton,
  motionEase,
  motionEnabled,
  motionMs,
  motionToken,
  nativeError,
  phaseLoops,
  reducedMotion,
  refocusTarget,
  setLabel,
  turnGlyph,
} from "./dom.mjs";
import {
  canCheck,
  canInstall,
  isNewerRead,
  normalizeUpdatesView,
  withSharingActive,
} from "./updates-model.mjs";
import { normalizeAutostartView } from "./autostart-model.mjs";
import { islandContext, normalizeIslandView } from "./island-model.mjs";
import {
  AIRDROP_RECHECK_MS,
  airdropWarning,
  normalizeAirDropView,
  hoppingWarning,
} from "./airdrop-model.mjs";
import { localInspector } from "./screen-ready.mjs";
import { computerInspector, forgetComputerMotion, forgetLayoutRows } from "./computer-card.mjs";
import { banner, captureCanvas, renderCanvas, settleCanvas } from "./screen-displays.mjs";
import { renderSettings, showSettingsPage } from "./screen-settings.mjs";
import { renderSidebar } from "./sidebar.mjs";
import { MOUSE_STEPS, emptyTrail, step as stepTrail, trackSwipe, visit } from "./history-model.mjs";

const core = window.__TAURI__?.core;
const nativeWindow = window.__TAURI__?.window;
const uiCheck = window.__MONHOP_UI_CHECK__ === true;
const nativePlatform = window.__MONHOP_PLATFORM__ ?? document.documentElement.dataset.platform;
const platform = ["macos", "windows"].includes(nativePlatform) ? nativePlatform : "other";
document.documentElement.dataset.platform = platform;

const SHARING_POLL_MS = 1000;
const THEMES = new Set(["system", "light", "dark"]);
const PAIRING_COUNTDOWN_TICK_MS = 250;
const LIST_UNREADABLE = "The computer list was not recognized.";

let state = initialState(Boolean(core?.invoke));
let pairing = initialPairingState();
let pairingGeneration = 0;
let pairingPending = false;
let pairingOperation = null;
// The pairing command and the snapshot in flight, so a step that needs them settled can wait.
let pairingRun = null;
let snapshotRun = null;
let pairingPollingAllowed = false;
let pairingPollTimer = null;
let pairingPollFailures = 0;
// Left while a Show or Enter was still starting: that attempt is cancelled as soon as it answers.
// The generation of the start that must be cancelled once it answers, since the user left it.
let pairingCancelOwed = null;
let pairedKey = null;
// A pairing this session finished keeps its match badge on screen until the user moves on.
let pairingResultShown = false;
let pairingCountdownTimer = null;
let sharing = initialSharingState();
let sharingPollTimer = null;
let sharingStatusPending = false;
let dropCopyFeedback = emptyCopyFeedback();
let dropCopyRequest = 0;
let dimming = initialDimming();
// Undefined until clipboard_status succeeds or a "clipboard" event arrives, so a backend built
// before clipboard sharing landed leaves the section hidden rather than showing a broken one.
let clipboardView;
let clipboardPending = false;
// The Mac's mouse and trackpad switches: each view is undefined until its status answers.
const pointerSwitches = {
  autoscroll: { view: undefined, pending: false },
  swipe: { view: undefined, pending: false },
};
// The switch for this computer's keyboard, undefined until its status answers.
const keyboardSwitch = { view: undefined, pending: false };
// This computer's pointer speed on the others, and whether a save is on its way to Rust.
let pointerSpeed = initialPointerSpeed();
let pointerSpeedSending = false;
let theme = "system";
let themePending = false;
let dimmingRequest = 0;
let dimPreview = null;
// A darkness drag previewed a level that no change has saved yet.
let dimPreviewUnsaved = false;
// A slider mid-drag keeps its Settings page; the other panes still render.
let sliderDrag = false;
let renderAfterDrag = false;
// The sidebar row the user picked; null follows the default. The harness may start on any row.
let chosen = selectionFromKey(window.MONHOP_SELECT);
let shownSelectionKey = null;
// The computer in use before Pause, which Resume brings back.
let lastActive = null;
// The toolbar's one sharing button, by what it does now.
const SHARING_LABELS = { start: "Start sharing", pause: "Pause sharing", resume: "Resume" };
const SHARING_ACTIONS = { start: startSharing, pause: pauseSharing, resume: resumeSharing };
// Arrange was pressed and the editor is on its way; the backend's own editing flag takes over.
let arrangeRequested = false;
// The computer Arrange switched on to open the link; leaving without applying switches it off again.
let arrangeSwitchedOn = null;
// Arrange the hint started from the keyboard owes its focus to the Apply bar's way out, which a
// command in flight disables; the focus lands there once it can.
let leaveFocusOwed = false;
// A Load pressed before its computer's link was up, as { fingerprint, layout }: Arrange opens with
// that computer and the layout goes into the draft once the link connects.
let loadOnConnect = null;
// The picks back and forward step through, and the horizontal swipe in progress.
let trail = emptyTrail();
let swipeGesture = null;
// Below the overlay width the details sheet can be closed; picking a row opens it again.
let inspectorDismissed = false;
// The menu open over the editor: { kind: "saved" }, { kind: "use" } for every computer's
// displays from the Apply bar, or { kind: "use", display } from a display on the canvas; or none.
let canvasMenu = null;
let networkMenuOpen = false;
// What the network menu was last built from; an unchanged menu keeps its nodes.
let networkMenuKey = null;
// This Mac's network list, opened under its checklist row with Change once a network is chosen.
let localNetworkOpen = false;
// The selection the inspector last drew, when that changed, and what it showed before, fading out.
let inspectorChange = null;
let updates = normalizeUpdatesView(null);
// When the updates view and the sharing view in hand were asked for, so the newer says whether
// sharing runs; a reply that arrives late keeps the time it was asked.
let readSequence = 0;
let updatesReadAt = 0;
let sharingReadAt = 0;
let updatesPending = false;
let autostart = normalizeAutostartView(null);
let autostartPending = false;
// Undefined until the Mac answers, so the section never shows on a platform that has no island.
let island;
let islandPending = false;
// Undefined until the Mac answers; the one pending re-ask while it warns.
let airdrop;
let airdropRecheck = null;
let hoppingNoteShown = false;
let computers = initialComputers();
let computersRequest = 0;
let computersLoad = initialComputersLoad();
let computersLoadFailure = "";
// Each computer's layout history, kept apart from `computers` so a `computers_load` poll never wipes it.
let computerArrangementsStore = initialComputerArrangements();
// The one Layouts row armed to forget, as { fingerprint, name }, and one read or forget per
// computer at a time so a reply that predates a newer one never lands.
let layoutForget = null;
const arrangementRequests = new Map();
// Lists due a background read that waits for the read or forget of their own still in flight.
const arrangementsRefreshAfter = new Set();
let renaming = null;
// What the user has typed into the name so far; polls re-render the field and must not erase it.
let renameDraft = null;
let renamePending = null;
let forgetConfirmed = null;
let snapshotCheck = { pending: false, automaticFailed: false, freshness: "Not checked yet." };
let refreshAfterReturn = false;
// The network context pairing was last opened for.
let pairingOpenedKey = null;
let arrangementView = null;
// A render owed to something the user did not just do, drawn once in the next frame; frames wait
// while the window is hidden, so it is drawn once on return.
let renderFrame = null;
// Settings has finished fading over the canvas, which is not drawn again until Settings leaves.
let canvasCovered = false;
// The connected editor's saved arrangements: which revision they were read for and the one retry.
let savedList = initialSavedList();
let savedListRetry = null;
let savedListFailure = "";

const nodes = {
  studio: document.querySelector("#studio"),
  sidebarList: document.querySelector("#sidebar-list"),
  sidebarCount: document.querySelector("#sidebar-count"),
  sidebarRefresh: document.querySelector("#sidebar-refresh"),
  sidebarSettings: document.querySelector("#sidebar-settings"),
  sidebarIndicator: document.querySelector("#sidebar-indicator"),
  sidebarVersion: document.querySelector("#sidebar-version"),
  pageTitle: document.querySelector("#page-title"),
  networkSlot: document.querySelector("#network-slot"),
  networkChip: document.querySelector("#network-chip"),
  networkChipDot: document.querySelector("#network-chip-dot"),
  networkChipName: document.querySelector("#network-chip-name"),
  networkChipAddress: document.querySelector("#network-chip-address"),
  networkTooltip: document.querySelector("#network-tooltip"),
  networkMenu: document.querySelector("#network-menu"),
  pauseSlot: document.querySelector("#pause-slot"),
  detailsSlot: document.querySelector("#details-slot"),
  workspace: document.querySelector(".workspace"),
  sidebarGlass: document.querySelector("#sidebar-glass"),
  windowControls: document.querySelector("#window-controls"),
  canvasPane: document.querySelector("#canvas-pane"),
  canvasBanners: document.querySelector("#canvas-banners"),
  canvasStage: document.querySelector("#canvas-stage"),
  canvasDock: document.querySelector("#canvas-dock"),
  statusBarDot: document.querySelector("#status-bar-dot"),
  statusBarText: document.querySelector("#status-bar-text"),
  inspector: document.querySelector("#inspector"),
  inspectorScrim: document.querySelector("#inspector-scrim"),
  inspectorClose: document.querySelector("#inspector-close"),
  inspectorScroll: document.querySelector("#inspector-scroll"),
  inspectorContent: document.querySelector("#inspector-content"),
  settingsView: document.querySelector("#settings-view"),
  settingsScroll: document.querySelector("#settings-scroll"),
  settingsContent: document.querySelector("#settings-content"),
};
// Scrollers whose position a render keeps.
const scrollers = [
  nodes.inspectorScroll,
  nodes.settingsScroll,
  nodes.canvasStage,
  nodes.sidebarList,
];

for (const caption of nodes.windowControls.querySelectorAll("[data-window-action]")) {
  caption.addEventListener("pointerdown", (event) => event.stopPropagation());
  caption.addEventListener("dblclick", (event) => event.stopPropagation());
  caption.addEventListener("click", (event) => {
    event.stopPropagation();
    runWindowAction(caption.dataset.windowAction);
  });
}
nodes.windowControls.hidden = platform !== "windows";
accordionManager.mount();
const toolbarControls = createToolbarControls();
const arrangeHint = createArrangeHint();
mountStaticGlyphs();

nodes.sidebarSettings.addEventListener("click", () => select("settings"));
// A primary click anywhere on a placed arrangement starts arranging; the side buttons still navigate.
nodes.canvasStage.addEventListener("click", (event) => {
  if (event.button === 0 && arrangeHint.arrangeable) arrangeWith();
});
document.addEventListener("mousedown", (event) => {
  if (MOUSE_STEPS[event.button]) event.preventDefault();
});
document.addEventListener("mouseup", (event) => {
  const direction = MOUSE_STEPS[event.button];
  if (!direction) return;
  event.preventDefault();
  navigate(direction);
});
document.addEventListener("wheel", onSwipeWheel, { passive: true });
nodes.inspectorClose.addEventListener("click", dismissInspector);
nodes.inspectorScrim.addEventListener("click", dismissInspector);
nodes.networkChip.addEventListener("click", () => setNetworkMenuOpen(!networkMenuOpen));
nodes.networkMenu.addEventListener("keydown", onNetworkMenuKey);
document.addEventListener("pointerdown", (event) => {
  if (networkMenuOpen && !nodes.networkSlot.contains(event.target)) setNetworkMenuOpen(false);
});
// Escape closes the network menu, else the sheet; a field or control that used the key keeps it.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (networkMenuOpen) {
    setNetworkMenuOpen(false);
    nodes.networkChip.focus({ preventScroll: true });
  } else if (
    nodes.inspector.dataset.mode === "overlay" &&
    nodes.inspector.dataset.open === "true" &&
    !event.target.closest?.("input, textarea")
  )
    dismissInspector();
});

// Only the sheet closes; a docked inspector always shows its selection.
function dismissInspector() {
  inspectorDismissed = true;
  render();
}

function showInspector() {
  inspectorDismissed = false;
  render();
}
// Once Settings has faded over it the canvas stops drawing and its loops hold still; it draws again,
// up to date, in the render that takes Settings away.
function coverCanvas(covered) {
  canvasCovered = covered;
  nodes.studio.toggleAttribute("data-canvas-covered", covered);
}
nodes.canvasPane.addEventListener("transitionend", (event) => {
  if (event.target === nodes.canvasPane && event.propertyName === "opacity")
    coverCanvas(nodes.studio.dataset.view === "settings");
});

// The inspector turns into a sheet, or back, as the window crosses the overlay width.
window.addEventListener("resize", () => {
  if (nodes.inspector.dataset.mode !== presentInspector(inspectorKind(currentSelection())).mode)
    render();
});

// The sidebar column snaps as the window crosses the narrow width, in one layout instead of one a
// frame; the sidebar's edge and everything it moved glide over from where they were drawn.
const narrowShell = window.matchMedia("(max-width: 900px)");
let shellGlides = [];
narrowShell.addEventListener("change", glideShell);

function glideShell() {
  if (!motionEnabled()) return;
  const indicator = nodes.sidebarIndicator.getAnimations().length ? [] : [nodes.sidebarIndicator];
  const stretched = [nodes.sidebarGlass, ...indicator];
  const moved = [
    nodes.workspace,
    ...nodes.studio.querySelectorAll(
      ".brand, .sidebar-heading-end, .sidebar-version, .sidebar-picture[data-shown='true']",
    ),
  ];
  const parts = [...stretched, ...moved];
  // Drawn where the old column put them, a glide still running included, so a reversal retargets.
  const was = narrowShell.matches ? "--sidebar-width" : "--sidebar-width-narrow";
  nodes.studio.style.gridTemplateColumns = `var(${was}) minmax(0, 1fr)`;
  const before = parts.map((node) => node.getBoundingClientRect());
  for (const glide of shellGlides) glide.cancel();
  nodes.studio.style.removeProperty("grid-template-columns");
  const after = parts.map((node) => node.getBoundingClientRect());
  const timing = { duration: motionMs("--motion-slow"), easing: motionEase("--ease-glide") };
  shellGlides = parts.flatMap((node, index) => {
    const [from, to] = [before[index], after[index]];
    const stretch = index < stretched.length;
    if (!to.width || Math.abs(stretch ? from.width - to.width : from.left - to.left) < 0.5)
      return [];
    const transform = stretch
      ? `scaleX(${from.width / to.width})`
      : `translateX(${from.left - to.left}px)`;
    const origin = "left center";
    return [
      node.animate(
        [
          { transform, transformOrigin: origin },
          { transform: "none", transformOrigin: origin },
        ],
        timing,
      ),
    ];
  });
  // The caption buttons belong to the window's edge, so they cancel the workspace's slide.
  const shift = before[stretched.length].left - after[stretched.length].left;
  if (Math.abs(shift) >= 0.5 && nodes.windowControls.getClientRects().length)
    shellGlides.push(
      nodes.windowControls.animate(
        [{ transform: `translateX(${-shift}px)` }, { transform: "none" }],
        timing,
      ),
    );
}

// Hidden or unfocused, the window holds its endless loops still: CSS pauses them under
// :root[data-window-idle="true"], the canvas's included.
function markWindowIdle(idle) {
  if (idle) document.documentElement.dataset.windowIdle = "true";
  else delete document.documentElement.dataset.windowIdle;
}

window.addEventListener("blur", () => {
  refreshAfterReturn = true;
  markWindowIdle(true);
});
window.addEventListener("focus", () => {
  markWindowIdle(false);
  onReturn();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    refreshAfterReturn = true;
    markWindowIdle(true);
    syncPairingCountdown();
    return;
  }
  if (document.visibilityState === "visible") {
    markWindowIdle(false);
    syncPairingCountdown();
    onReturn();
  }
});
markWindowIdle(document.visibilityState === "hidden" || !document.hasFocus());

render();
void loadTheme();
if (!uiCheck) {
  void loadComputers();
  void requestAutomaticSnapshot("startup");
  void refreshSharingStatus();
  void loadDimming();
  listenDimming();
  void loadClipboard();
  listenClipboard();
  if (platform === "macos") void loadPointerSwitches();
  void loadKeyboardSwitch();
  void loadPointerSpeed();
  void loadUpdatesStatus();
  void loadAutostartStatus();
  if (platform === "macos") void loadIslandStatus();
  if (platform === "macos") void loadAirDropStatus();
  listenUpdates();
}

function onReturn() {
  if (uiCheck || !refreshAfterReturn) return;
  refreshAfterReturn = false;
  if (showsReadiness(currentSelection())) void requestAutomaticSnapshot("focus");
  void refreshSharingStatus();
  void loadComputers();
  if (platform === "macos") void loadAirDropStatus();
}

// ---------- selection ----------

function justPaired() {
  return pairingResultShown && pairing.view?.phase === "paired"
    ? pairing.view.peerFingerprint
    : null;
}

function currentSelection() {
  return resolveSelection({
    chosen,
    fingerprints: computers.items.map((item) => item.fingerprint),
    active: activeFingerprint(),
    pairingLive: isPairingAttemptLive(pairing),
    paired: justPaired(),
  });
}

// This Mac and the pairing exchange are where readiness and the pairing entry are on screen.
function showsReadiness(selection) {
  return selection.kind === "local" || selection.kind === "new";
}

// A link to one control in Settings opens Settings on the page that holds it.
function openSettingsPage(page) {
  showSettingsPage(page);
  select("settings");
}

// Returns the pairing it opened on the way into the New computer row, if any.
function select(key, { fromHistory = false } = {}) {
  const next = selectionFromKey(key);
  if (!next) return null;
  setNetworkMenuOpen(false);
  inspectorDismissed = false;
  const previous = currentSelection();
  if (fromHistory) chosen = next;
  else choose(next);
  const opening = sameSelection(previous, next) ? null : enterSelection(previous, next);
  render();
  return opening;
}

// Every pick the user makes goes on the trail that back and forward step through.
function choose(next) {
  trail = visit(trail, selectionKey(currentSelection()), selectionKey(next));
  chosen = next;
}

// The side mouse buttons and a horizontal swipe step back and forward through the picks.
function navigate(direction) {
  const result = stepTrail(trail, selectionKey(currentSelection()), direction, canShowSelection);
  trail = result.trail;
  if (result.key) select(result.key, { fromHistory: true });
}

function canShowSelection(key) {
  const selection = selectionFromKey(key);
  if (selection?.kind !== "computer") return selection !== null;
  return computers.items.some((item) => item.fingerprint === selection.fingerprint);
}

function onSwipeWheel(event) {
  if (event.ctrlKey || ownsSideways(event.target)) {
    swipeGesture = null;
    return;
  }
  const result = trackSwipe(swipeGesture, {
    dx: event.deltaX,
    dy: event.deltaY,
    at: event.timeStamp,
  });
  swipeGesture = result.swipe;
  if (result.direction) navigate(result.direction);
}

// A slider, or anything that scrolls sideways, keeps the horizontal swipes made over it.
function ownsSideways(target) {
  for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
    if (node.matches('input[type="range"]')) return true;
    if (
      node.scrollWidth > node.clientWidth + 1 &&
      ["auto", "scroll"].includes(getComputedStyle(node).overflowX)
    )
      return true;
  }
  return false;
}

function enterSelection(previous, next) {
  // A shown code or a fresh match badge belongs to the exchange; moving on abandons it.
  const paired = justPaired();
  if (
    previous.kind === "new" ||
    (paired && next.kind !== "new" && !sameSelection(next, computerSelection(paired)))
  )
    leavePairing();
  if (next.kind === "computer") void loadComputers();
  if (next.kind === "settings") {
    void refreshSharingStatus();
    void loadUpdatesStatus();
    void loadAutostartStatus();
    if (platform === "macos") void loadIslandStatus();
  }
  if (showsReadiness(next)) void requestAutomaticSnapshot("entry");
  if (next.kind === "local") openPairingOnExplicitEntry();
  return next.kind === "new" ? enterPairing() : null;
}

// A shown code or a running handshake holds the sharing port; leaving the exchange abandons it so
// the supervisor can reconnect. Pairing again means a new code.
function leavePairing() {
  pairingResultShown = false;
  pairing = withPairingMode(pairing, null);
  const plan = leavePairingPlan({
    pending: pairingPending,
    operation: pairingOperation,
    live: isPairingAttemptLive(pairing),
  });
  if (plan === "after-start") pairingCancelOwed = pairingGeneration;
  if (plan === "cancel") void cancelPairing();
}

// ---------- render ----------

function captureInteraction() {
  const active = document.activeElement;
  const focused =
    active?.id || active?.dataset.focusKey
      ? {
          node: active,
          id: active.dataset.focusKey ? null : active.id || null,
          focusKey: active.dataset.focusKey || null,
          start: typeof active.selectionStart === "number" ? active.selectionStart : null,
          end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
        }
      : null;
  return { scroll: scrollers.map((node) => node.scrollTop), focused };
}

function restoreInteraction(interaction, { resetInspector }) {
  // A pane at the top stays there whatever the render rebuilt; writing it back would force a layout.
  scrollers.forEach((node, index) => {
    if (interaction.scroll[index]) node.scrollTop = interaction.scroll[index];
  });
  if (resetInspector) nodes.inspectorScroll.scrollTop = 0;
  if (!interaction.focused) return;
  const focused = refocusTarget(interaction.focused);
  // A control inside a pane that closed cannot take focus back; one inside a block that closed
  // goes where that block handed its focus.
  if (!focused || focused.disabled) return;
  const target = focused.closest("[inert]") ? handedOffFocus(focused) : focused;
  if (!target) return;
  target.focus({ preventScroll: true });
  if (
    target === focused &&
    interaction.focused.start !== null &&
    typeof focused.setSelectionRange === "function"
  )
    focused.setSelectionRange(interaction.focused.start, interaction.focused.end);
}

// Which computer MonHop shares input with. The sharing view is polled every second and the
// computer list is not, so the view wins whenever it has an answer.
function activeFingerprint() {
  return sharing.view?.active ?? computers.active;
}

function peerName(activeComputer) {
  if (activeComputer) return displayName(activeComputer);
  const candidate = findComputer(computers, pairing.view?.peerFingerprint ?? null);
  if (candidate) return displayName(candidate);
  if (pairing.view?.peerPlatform) return platformLabel(pairing.view.peerPlatform);
  if (sharing.view?.peerPlatform) return platformLabel(sharing.view.peerPlatform);
  return "the other computer";
}

function presentInspector(kind) {
  return inspectorPresentation({ width: window.innerWidth, kind, dismissed: inspectorDismissed });
}

// The shell's own state: what is selected, what the toolbar offers and what the canvas draws.
function studioContext(status, active) {
  const selection = currentSelection();
  const fingerprints = computers.items.map((item) => item.fingerprint);
  const localPlatform = state.snapshot?.platform ?? platform;
  const localName = platformLabel(localPlatform, true);
  const enabled = resolveEnabledList(sharing.view, computers, active);
  const arrange = arrangeState({
    connected: isConnected(sharing),
    editing: isEditingLayout(sharing),
    requested: arrangeRequested,
  });
  const canvasPrint = canvasFingerprint({ selection, active, fingerprints });
  const canvasComputer = findComputer(computers, canvasPrint);
  const canArrange = Boolean(canvasPrint) && canArrangeNow();
  const paused = isPaused({ sharingView: sharing.view, computers });
  const step = pairingStep(pairing);
  return {
    selection,
    selectionKey: selectionKey(selection),
    view: selection.kind === "settings" ? "settings" : "canvas",
    inspectorKind: inspectorKind(selection),
    rows: sidebarRows({
      computers,
      sharingView: sharing.view,
      active,
      localName,
      localPlatform,
      localStatus: localRowStatus({
        verdict: setupVerdict(state, {
          checking: snapshotCheck.pending,
          paired: computers.items.length > 0,
        }),
        session: status,
      }),
      selection,
      pairingStep: step,
      pairingPhase: pairing.view?.phase ?? null,
      paired: pairedOnScreen({ selection, pairingStep: step, view: pairing.view }),
    }),
    canvasComputer,
    canArrange,
    arrange,
    arrangeable: isArrangeable({
      selection,
      arrange,
      canArrange,
      placed: canvasComputer?.setup?.saved === true,
    }),
    toolbar: toolbarState({
      selection,
      enabledCount: enabled.length,
      pairedCount: fingerprints.length,
      paused,
    }),
    paused,
  };
}

// Arranging can start now: a network is chosen, no command is in flight and nothing is stopping.
function canArrangeNow() {
  return canEditLayout(sharing, state.selectedInterfaceId) && !controlsBusy();
}

function context() {
  const active = activeFingerprint();
  const activeComputer = findComputer(computers, active);
  const status = activeStatus({
    computers,
    sharingView: sharing.view,
    active,
    enabled: computers.enabled,
    nativeAvailable: state.nativeAvailable,
    localName: platformLabel(platform, true),
  });
  const studio = studioContext(status, active);
  return {
    core: Boolean(core?.invoke),
    platform,
    uiCheck,
    state,
    pairing,
    pairingResultShown,
    sharing,
    computers,
    computerArrangements: computerArrangementsStore,
    layoutForget,
    active,
    activeComputer,
    status,
    studio,
    arrange: studio.arrange,
    toolbar: studio.toolbar,
    canvasMenu,
    snapshotCheck,
    localNetworkOpen,
    pairingPending,
    pairingOperation,
    computersLoadPending: computersLoad.running,
    computersLoadFailure,
    renaming,
    renamePending,
    renameDraft,
    forgetConfirmed,
    now: Date.now(),
    dropCopyFeedback,
    dimming,
    clipboard: clipboardContext(clipboardView, clipboardPending),
    autoscroll: autoscrollContext(
      platform,
      pointerSwitches.autoscroll.view,
      pointerSwitches.autoscroll.pending,
    ),
    swipe: swipeContext(platform, pointerSwitches.swipe.view, pointerSwitches.swipe.pending),
    keyboard: keyboardContext(platform, keyboardSwitch.view, keyboardSwitch.pending),
    pointerSpeed: pointerSpeedContext(platform, pointerSpeed),
    updates: { view: currentUpdates(), pending: updatesPending },
    autostart: { view: autostart, pending: autostartPending },
    island: islandContext(platform, island, islandPending),
    airdropWarning: airdropWarning(platform, airdrop, selectedInterface(state)),
    airdrop,
    network: selectedInterface(state),
    theme,
    themePending,
    busy: controlsBusy(),
    peerName: peerName(activeComputer),
    gate: pairingOpenGate(state),
    actions: {
      select,
      openSettingsPage,
      startPairing,
      arrangeWith,
      leaveArrange,
      pauseSharing,
      resumeSharing,
      toggleCanvasMenu,
      pickDisplay,
      closeCanvasMenu,
      setTheme,
      refreshSnapshot,
      requestPermissions,
      requestWifiPermission,
      openSettings,
      chooseInterface,
      toggleLocalNetworkList,
      openPairing,
      beginPairing,
      dismissPairing,
      createPairingIdentity,
      choosePairingMode,
      switchPairingRole,
      showPairingCode,
      editPairingCode,
      submitPairingCode,
      cancelPairing,
      copyLastDrop,
      setDimmingEnabled,
      previewDimLevel,
      setDimLevel,
      toggleDimming,
      beginSliderDrag,
      endSliderDrag,
      useComputer,
      setComputerEnabled,
      setClipboardEnabled,
      setAutoscrollEnabled,
      setSwipeEnabled,
      setKeyboardSwitch,
      setPointerSpeed,
      startRename,
      draftRename,
      cancelRename,
      renameComputer,
      confirmForget,
      forgetComputer,
      loadComputers,
      beginLayoutEdit,
      endLayoutEdit,
      changeLayout,
      dismissDisplayNotice,
      setControl,
      applySetup,
      commitArrangement,
      showMonitorOn,
      useDisplay,
      resetArrangement,
      loadSavedArrangement,
      saveArrangement,
      deleteArrangement,
      loadComputerArrangements,
      loadComputerArrangement,
      pressLayoutForget,
      forgetComputerArrangement,
      revealLogFile,
      hideToTray,
      setUpdatesAutomatic,
      checkForUpdates,
      installUpdate,
      setAutostart,
      openAutostartSettings,
      setIslandEnabled,
      setIslandClipboardNotices,
      openLink,
      setArrangementView(view) {
        arrangementView = view;
      },
    },
  };
}

function render() {
  if (renderFrame !== null) {
    window.cancelAnimationFrame(renderFrame);
    renderFrame = null;
  }
  pairing = withPairingNetwork(pairing, pairingNetwork());
  // Everything a render measures of the last frame is read here, before anything is written.
  const interaction = captureInteraction();
  const covered = canvasCovered ? nodes.canvasPane : null;
  const dims = captureDims(nodes.studio, covered);
  // The canvas hands back the same editor across polls; only a view it dropped is torn down.
  const previousArrangementView = arrangementView;
  arrangementView = null;
  // An edit that ended any other way, an Apply included, keeps the computer switched on.
  ({
    requested: arrangeRequested,
    switchedOn: arrangeSwitchedOn,
    menu: canvasMenu,
  } = settleArrange({
    connected: isConnected(sharing),
    editing: isEditingLayout(sharing),
    requested: arrangeRequested,
    starting: sharing.pending?.kind === "edit",
    switchedOn: arrangeSwitchedOn,
    menu: canvasMenu,
  }));
  settleLoadOnConnect();
  lastActive = activeFingerprint() ?? lastActive;
  const ctx = context();
  const { studio } = ctx;
  const canvasShown = !canvasCovered || studio.view !== "settings";
  if (canvasShown) captureCanvas();
  else arrangementView = previousArrangementView;
  // The editor needs the whole canvas, so a sheet over it steps aside as arranging starts.
  if (studio.arrange.active && nodes.studio.dataset.arranging !== "true") inspectorDismissed = true;
  const selectionChanged = shownSelectionKey !== null && shownSelectionKey !== studio.selectionKey;
  shownSelectionKey = studio.selectionKey;
  nodes.studio.dataset.checkState = nativeCheckState(state);
  nodes.studio.dataset.selection = studio.selection.kind;
  ctx.pageAlert = pageAlertNode(ctx);
  renderShell(ctx);
  renderToolbar(ctx);
  renderSidebar(nodes, ctx);
  if (canvasShown) renderCanvas(nodes, ctx);
  renderArrangeHint(ctx);
  renderInspector(ctx);
  // A slider mid-drag must keep its element, so its page is drawn once the pointer lets go.
  if (sliderDrag) renderAfterDrag = true;
  else renderSettings(nodes, ctx);
  followDims(nodes.studio, dims, canvasCovered ? nodes.canvasPane : null);
  if (canvasShown) settleCanvas();
  phaseLoops();
  restoreInteraction(interaction, { resetInspector: selectionChanged });
  // A control that moved the selection and left with it hands focus to the selected row.
  if (selectionChanged && interaction.focused && document.activeElement === document.body)
    nodes.sidebarIndicator.parentElement?.focus({ preventScroll: true });
  settleLeaveFocus(studio);
  if (previousArrangementView && previousArrangementView !== arrangementView)
    previousArrangementView.destroy();
  syncArrangements();
  syncPairingCountdown();
  hoppingNoteShown = hoppingNoteShowing(studio);
  syncAirDropRecheck();
}

// For what the user did not just do (a poll, an event, a background read): one render in the next
// frame takes every such change since the last one.
function scheduleRender() {
  if (renderFrame === null)
    renderFrame = window.requestAnimationFrame(() => {
      renderFrame = null;
      render();
    });
}

// Settings takes over the canvas and inspector; it rises in over them, and they come back as it leaves.
function renderShell({ studio }) {
  const settings = studio.view === "settings";
  const was = nodes.studio.dataset.view;
  nodes.studio.dataset.view = studio.view;
  nodes.sidebarVersion.textContent = updates.currentVersion ? `v${updates.currentVersion}` : "";
  if (was === studio.view) return;
  // Without a fade there is nothing to wait for; with one, its end covers the canvas.
  coverCanvas(settings && !motionEnabled());
  if (!settings) handOffFocus(nodes.settingsView, nodes.sidebarSettings);
  nodes.settingsView.inert = !settings;
  nodes.settingsView.dataset.open = String(settings);
  nodes.canvasPane.inert = settings;
  nodes.inspector.toggleAttribute("data-covered", settings);
  if (settings) nodes.settingsScroll.scrollTop = 0;
}

function renderInspector(ctx) {
  const { studio } = ctx;
  const kind = studio.inspectorKind;
  const computer =
    kind === "computer" ? findComputer(computers, studio.selection.fingerprint) : null;
  const content =
    kind === "local"
      ? localInspector(ctx)
      : kind === "new"
        ? pairingInspector(ctx)
        : computer
          ? computerInspector(ctx, computer)
          : null;
  const presentation = presentInspector(kind);
  nodes.inspector.dataset.mode = presentation.mode;
  nodes.studio.dataset.inspector = presentation.mode;
  const open = presentation.open && studio.view === "canvas";
  if (nodes.inspector.dataset.open !== String(open)) {
    if (!open) handOffFocus(nodes.inspector, nodes.sidebarIndicator.parentElement);
    nodes.inspector.dataset.open = String(open);
  }
  nodes.inspector.inert = !open;
  nodes.inspectorScrim.dataset.open = String(open && presentation.mode === "overlay");
  nodes.inspectorClose.hidden = presentation.mode !== "overlay";
  placeInspectorContent(content, studio.selectionKey);
}

// A new selection's content rises in while what the inspector showed fades out over it. Renders
// during the change draw the new content at the same point of its entrance, so nothing restarts.
function placeInspectorContent(content, key) {
  const now = performance.now();
  const shown = nodes.inspectorContent.querySelector(":scope > [data-inspector-live]");
  if (inspectorChange?.key !== key) {
    const first = inspectorChange === null;
    inspectorChange?.ghost?.node.remove();
    inspectorChange = { key, at: first ? -Infinity : now, ghost: null };
    if (!first && shown && motionEnabled()) inspectorChange.ghost = leaveInspector(shown);
  }
  const { ghost, at } = inspectorChange;
  clear(nodes.inspectorContent);
  if (content) {
    content.dataset.inspectorLive = "true";
    nodes.inspectorContent.append(content);
  }
  if (ghost && ghost.animation.playState !== "finished") nodes.inspectorContent.append(ghost.node);
  const duration = motionMs("--motion-slow");
  const elapsed = now - at;
  if (!content || !motionEnabled() || elapsed >= duration) return;
  const rise = `translateY(${motionToken("--motion-slide") || "0px"})`;
  const entrance = content.animate(
    [
      { opacity: 0, transform: rise },
      { opacity: 1, transform: "none" },
    ],
    { duration, easing: motionEase("--ease-out"), fill: "backwards" },
  );
  entrance.currentTime = elapsed;
}

// What the inspector showed, drawn over the new content as it fades out from where it was.
function leaveInspector(shown) {
  const opacity = Number(getComputedStyle(shown).opacity);
  const ghost = ghostOf(shown);
  delete ghost.dataset.inspectorLive;
  const animation = ghost.animate(
    [
      { opacity },
      { opacity: 0, transform: `translateY(calc(${motionToken("--motion-rise")} * -1))` },
    ],
    { duration: motionMs("--motion-fast"), easing: motionEase("--ease-out"), fill: "forwards" },
  );
  const leaving = { node: ghost, animation };
  animation.onfinish = () => {
    ghost.remove();
    if (inspectorChange?.ghost === leaving) inspectorChange.ghost = null;
  };
  return leaving;
}

// The page alert sits above whichever pane is on screen. A pairing or arranging message that its
// own pane already shows is left out here.
function pageAlertNode(ctx) {
  const { studio, arrange } = ctx;
  const stateMessages = errorMessages(state);
  const messages = [...stateMessages];
  const pairingOnScreen = studio.view === "canvas" && studio.selection.kind === "new";
  const displaysOnScreen = studio.view === "canvas" && arrange.active && isConnected(sharing);
  if (pairing.view?.phase === "error" && pairing.view.message && !pairingOnScreen)
    messages.push(pairing.view.message);
  if (pairing.message && !pairingOnScreen) messages.push(pairing.message);
  if (sharing.message && !displaysOnScreen) messages.push(sharing.message);
  if (sharing.pollMessage) messages.push(sharing.pollMessage);
  if (computersLoadFailure) messages.push(computersLoadFailure);
  const unique = [...new Set(messages.filter(Boolean))];
  if (!unique.length) return null;
  const failure =
    stateMessages.length ||
    computersLoadFailure ||
    pairing.message ||
    sharing.pollMessage ||
    pairing.view?.phase === "error" ||
    sharing.view?.phase === "error";
  const actions = [];
  // A check's own errors stay until a check passes, so they offer the check instead of Dismiss.
  if (state.snapshot?.errors.length)
    actions.push(
      iconButton({
        id: "snapshot-retry",
        label: "Check this computer again",
        disabled: snapshotCheck.pending || controlsBusy(),
        busy: snapshotCheck.pending,
        size: "sm",
        variant: "ghost",
        onClick: refreshSnapshot,
      }),
    );
  if (computersLoadFailure)
    actions.push(
      iconButton({
        id: "computers-retry",
        label: "Read the paired computers again",
        disabled: computersLoad.running,
        busy: computersLoad.running,
        size: "sm",
        variant: "ghost",
        onClick: loadComputers,
      }),
    );
  if (state.messages.length || sharing.message || sharing.pollMessage)
    actions.push(
      iconButton({
        id: "dismiss-alert",
        label: "Dismiss",
        iconName: "x",
        variant: "ghost",
        size: "sm",
        onClick: () => {
          state = dismissMessages(state);
          sharing = { ...sharing, message: "", pollMessage: "" };
          savedListFailure = "";
          render();
        },
      }),
    );
  return banner({
    id: "page-alert",
    tone: failure ? "danger" : "notice",
    iconName: "triangle-alert",
    body: unique.join(" "),
    actions,
  });
}

// ---------- toolbar ----------

function mountStaticGlyphs() {
  document.querySelector("#sidebar-settings-glyph").replaceChildren(icon("settings", 15));
  document.querySelector("#network-chip-chevron").replaceChildren(icon("chevron-right", 12));
  const refresh = iconButton({
    id: "computers-refresh",
    label: "Check the paired computers again",
    variant: "ghost",
    size: "sm",
    onClick: loadComputers,
  });
  nodes.sidebarRefresh.replaceChildren(refresh);
}

// The toolbar's buttons outlive renders, so hover, focus and a label mid-change carry on. The sharing
// button draws both of its glyphs and cross-fades between them; short of room, a tooltip names each one.
function createToolbarControls() {
  const pause = button("", {
    variant: "secondary",
    size: "sm",
    focusKey: "toolbar-pause",
    onClick: () => SHARING_ACTIONS[toolbarControls.pauseMode]?.(),
  });
  pause.id = "toolbar-pause";
  // Bars to pause, a triangle to start or resume.
  const pauseLabel = el("span", { className: "toolbar-label", text: "Pause sharing" });
  pause.append(
    el("span", {
      className: "toolbar-glyph pause-glyph",
      attrs: { "aria-hidden": "true" },
      children: [el("span", { className: "pause-bars" }), icon("play", 12)],
    }),
    pauseLabel,
  );
  const pauseTip = toolbarTooltip("toolbar-pause-tooltip", pause);
  // Below the overlay width a closed details sheet comes back from here.
  const details = iconButton({
    id: "toolbar-details",
    label: "Show details",
    iconName: "app-window",
    variant: "secondary",
    size: "sm",
    onClick: showInspector,
  });
  nodes.pauseSlot.replaceChildren(pause, pauseTip);
  nodes.detailsSlot.replaceChildren(details);
  return { pause, pauseLabel, pauseTip, pauseMode: null };
}

function toolbarTooltip(id, control) {
  control.setAttribute("aria-describedby", id);
  return el("span", { className: "toolbar-tooltip", attrs: { id, role: "tooltip" } });
}

function renderToolbar(ctx) {
  const { studio, toolbar } = ctx;
  nodes.pageTitle.textContent = toolbar.title;
  const refresh = nodes.sidebarRefresh.firstElementChild;
  refresh.disabled = computersLoad.running || !core?.invoke;
  refresh.toggleAttribute("aria-busy", computersLoad.running);
  turnGlyph(refresh.querySelector(":scope > svg"), "computers-refresh", computersLoad.running);
  const canvas = toolbar.canvasActions;
  const busy = ctx.busy;
  const { pause, pauseLabel, pauseTip } = toolbarControls;
  toolbarControls.pauseMode = toolbar.pause;
  if (toolbar.pause) {
    const label = SHARING_LABELS[toolbar.pause];
    // Measured only when its words change, so the button glides on from the width it is drawn at.
    const width = pauseLabel.textContent === label ? 0 : pause.getBoundingClientRect().width;
    setLabel(pauseLabel, label);
    pauseTip.textContent = label;
    pause.dataset.mode = toolbar.pause;
    // While sharing the button steps back; at rest it is the way in, in the accent.
    pause.dataset.variant = toolbar.pause === "pause" ? "secondary" : "primary";
    pause.disabled = busy;
    // A switch in flight stays at full strength, so pausing or resuming reads as one morph.
    pause.toggleAttribute(
      "aria-busy",
      busy && ["active", "enabled"].includes(sharing.pending?.kind),
    );
    if (width) glideWidth(pause, width);
  }
  const movers = [nodes.networkSlot];
  setSlotPresent(nodes.pauseSlot, canvas && toolbar.pause !== null, movers, {
    focusTarget: nodes.networkChip,
  });
  const sheet = presentInspector(studio.inspectorKind);
  setSlotPresent(
    nodes.detailsSlot,
    canvas && sheet.mode === "overlay" && studio.inspectorKind !== null && !sheet.open,
    [...movers, nodes.pauseSlot],
    { focusTarget: nodes.inspectorClose },
  );
  renderNetworkChip(ctx);
  nodes.studio.dataset.arranging = String(studio.arrange.active);
}

function eligibleNetworks() {
  return (state.snapshot?.interfaces ?? []).filter(canSelectInterface);
}

// The chip names the network MonHop uses; its menu lists every network it could use instead, and
// the ones it cannot with the reason. Locked, the chip says why on hover and to assistive tech.
function renderNetworkChip(ctx) {
  const selected = selectedInterface(state);
  const chip = networkChip({
    selected,
    label: selected ? networkLabel(selected) : "",
    eligibleCount: eligibleNetworks().length,
    sessionActive: isSessionActive(sharing),
  });
  const { networkChipName: name, networkChipAddress: address } = nodes;
  // Measured only when its words change: a read here forces a layout of all the render wrote so far.
  if (
    name.textContent !== chip.name ||
    address.textContent !== chip.address ||
    address.hidden !== !chip.address
  ) {
    const width = nodes.networkChip.getBoundingClientRect().width;
    setLabel(name, chip.name);
    setLabel(address, chip.address);
    address.hidden = !chip.address;
    if (width) glideWidth(nodes.networkChip, width);
  }
  nodes.networkChip.disabled = chip.disabled || ctx.busy;
  nodes.networkSlot.dataset.locked = String(nodes.networkChip.disabled);
  if (nodes.networkTooltip.textContent !== chip.hint) nodes.networkTooltip.textContent = chip.hint;
  nodes.networkChipDot.dataset.tone = selected ? "connected" : "neutral";
  if (nodes.networkChip.disabled && networkMenuOpen) setNetworkMenuOpen(false, { render: false });
  const items = networkMenuItems(state.snapshot?.interfaces ?? [], state.selectedInterfaceId);
  const menuKey = JSON.stringify([items, chip.hint]);
  if (menuKey === networkMenuKey) return;
  networkMenuKey = menuKey;
  clear(nodes.networkMenu);
  nodes.networkMenu.append(
    el("p", { className: "menu-heading", text: "Network connection" }),
    ...items.map((item) => {
      const option = el("button", {
        className: "menu-item",
        attrs: {
          type: "button",
          role: "menuitemradio",
          "aria-checked": String(item.checked),
          "aria-disabled": item.disabled ? "true" : null,
          tabindex: "-1",
        },
        dataset: { focusKey: `network-menu-${item.id}`, disabled: String(item.disabled) },
        children: [
          el("span", {
            className: "menu-item-copy",
            children: [el("strong", { text: item.label }), el("span", { text: item.detail })],
          }),
          el("span", { className: "menu-check", children: [icon("check", 13)] }),
        ],
      });
      if (!item.disabled)
        option.addEventListener("click", () => {
          setNetworkMenuOpen(false);
          nodes.networkChip.focus({ preventScroll: true });
          chooseInterface(item.id);
        });
      return option;
    }),
    el("p", { className: "menu-note", text: chip.hint }),
  );
}

function menuOptions() {
  return [...nodes.networkMenu.querySelectorAll(".menu-item:not([aria-disabled='true'])")];
}

function setNetworkMenuOpen(open, { render: draw = true } = {}) {
  const next = open && !nodes.networkChip.disabled;
  if (next === networkMenuOpen) return;
  networkMenuOpen = next;
  if (!next) handOffFocus(nodes.networkMenu, nodes.networkChip);
  nodes.networkMenu.dataset.open = String(next);
  nodes.networkMenu.inert = !next;
  nodes.networkChip.setAttribute("aria-expanded", String(next));
  if (next && draw)
    (
      nodes.networkMenu.querySelector(".menu-item[aria-checked='true']") ?? menuOptions()[0]
    )?.focus();
}

// Up and Down walk the usable networks; Tab leaves the menu closed behind it.
function onNetworkMenuKey(event) {
  if (event.key === "Tab") {
    setNetworkMenuOpen(false);
    return;
  }
  const options = menuOptions();
  const index = listStep(options.length, options.indexOf(document.activeElement), event.key);
  if (index < 0) return;
  event.preventDefault();
  options[index].focus();
}

// ---------- arranging and pausing ----------

// The hint over a placed arrangement says a click on it arranges. Mouse clicks pass through it to the
// stage, so it is the keyboard's and assistive technology's way in; it outlives renders like the toolbar.
function createArrangeHint() {
  const detail = el("span", { className: "canvas-arrange-detail" });
  const note = el("span", {
    className: "visually-hidden",
    attrs: { id: "canvas-arrange-hint-note" },
  });
  const node = el("button", {
    className: "canvas-arrange-hint",
    attrs: {
      type: "button",
      id: "canvas-arrange-hint",
      "aria-label": "Arrange displays",
      "aria-describedby": note.id,
    },
    children: [
      el("span", {
        className: "canvas-arrange-glyph",
        attrs: { "aria-hidden": "true" },
        children: [icon("monitor", 14)],
      }),
      el("span", { className: "canvas-arrange-label", text: "Click to arrange" }),
      detail,
      note,
    ],
  });
  node.inert = true;
  node.addEventListener("click", () => arrangeWith());
  nodes.canvasStage.after(node);
  return { node, detail, note, arrangeable: false };
}

// The pane's flag turns on the pointer, the tiles' hover look and the hint. Leaving it, the hint
// hands its focus to the Apply bar's way out, drawn in the same pass, else to the selected row.
function renderArrangeHint({ studio }) {
  const { node, detail, note } = arrangeHint;
  const { arrangeable } = studio;
  arrangeHint.arrangeable = arrangeable;
  nodes.canvasPane.dataset.arrangeable = String(arrangeable);
  if (!arrangeable) {
    const leave = studio.arrange.active ? leaveControl() : null;
    if (leave && node.contains(document.activeElement)) leaveFocusOwed = true;
    handOffFocus(node, leave ?? nodes.sidebarIndicator.parentElement);
    // The Apply bar glides in hidden, so its button may not take the focus yet; the hint never keeps it.
    if (node.contains(document.activeElement)) node.blur();
  }
  node.inert = !arrangeable;
  // Arranging stops a session, so the hint says so then.
  const session = isSessionActive(sharing);
  note.textContent = session ? ARRANGE_PAUSES : "";
  const pauses = session ? "Sharing pauses" : "";
  if (detail.textContent === pauses) return;
  const width = node.getBoundingClientRect().width;
  setLabel(detail, pauses);
  if (width) glideWidth(node, width);
}

function leaveControl() {
  return nodes.canvasDock.querySelector('[data-focus-key="apply-bar-leave"]');
}

// The owed focus waits on the page until the way out can take it, and is dropped once the edit
// opens, arranging ends or the user puts the focus elsewhere.
function settleLeaveFocus({ arrange }) {
  if (!leaveFocusOwed) return;
  const leave = leaveControl();
  const active = document.activeElement;
  if (!arrange.active || (active !== document.body && active !== leave)) {
    leaveFocusOwed = false;
    return;
  }
  if (leave && !leave.disabled) leave.focus({ preventScroll: true });
  leaveFocusOwed = document.activeElement !== leave || !isEditingLayout(sharing);
}

// Arrange opens the editor with the computer on the canvas; the canvas waits for the link.
function arrangeWith(fingerprint) {
  const target =
    fingerprint ??
    canvasFingerprint({
      selection: currentSelection(),
      active: activeFingerprint(),
      fingerprints: computers.items.map((item) => item.fingerprint),
    });
  if (!target || !canEditLayout(sharing, state.selectedInterfaceId)) return;
  if (currentSelection().kind === "settings") choose(computerSelection(target));
  const enabled = resolveEnabledList(sharing.view, computers, activeFingerprint());
  arrangeSwitchedOn = isComputerEnabled(target, enabled) ? null : target;
  arrangeRequested = true;
  canvasMenu = null;
  settleLoadOnConnect();
  renderUnlessPending(() => beginLayoutEdit(target));
}

// Done and Cancel both end the edit; what was applied stays applied.
function leaveArrange() {
  const switchedOn = arrangeSwitchedOn;
  arrangeSwitchedOn = null;
  arrangeRequested = false;
  loadOnConnect = null;
  canvasMenu = null;
  renderUnlessPending(() => endLayoutEdit(switchedOn));
}

// Starting a sharing command renders its pending state in the same task, so a render just before it
// would never be drawn and would only double the work of the frame the change starts in.
function renderUnlessPending(command) {
  const pending = sharing.pending;
  void command();
  if (sharing.pending === pending) render();
}

// The Apply bar's button closes its own menu and takes over one a display opened.
function toggleCanvasMenu(kind) {
  canvasMenu = canvasMenu?.kind === kind && !canvasMenu.display ? null : { kind };
  render();
}

// A click on a display opens its computer's displays beside it; the same display again closes them.
function pickDisplay(display) {
  canvasMenu = canvasMenu?.display === display ? null : { kind: "use", display };
  render();
}

function closeCanvasMenu() {
  if (!canvasMenu) return;
  canvasMenu = null;
  render();
}

// The same as the tray's Pause sharing: every computer off, input stays here.
function pauseSharing() {
  lastActive = activeFingerprint() ?? lastActive;
  void useComputer(null);
}

// Switching one computer of the paused group on resumes the whole group.
function resumeSharing() {
  const target = resumeTarget({
    lastActive,
    enabled: resolveEnabledList(sharing.view, computers, activeFingerprint()),
  });
  if (target) void setComputerEnabled(target, true);
}

// Nothing switched on: share with the computer on the canvas, else the one last in use.
function startSharing() {
  const target = canvasFingerprint({
    selection: currentSelection(),
    active: lastActive,
    fingerprints: computers.items.map((item) => item.fingerprint),
  });
  if (target) void setComputerEnabled(target, true);
}

// ---------- snapshot / access / network ----------

async function refreshSnapshot() {
  await takeSnapshot({ automatic: false, trigger: "manual" });
}

async function requestAutomaticSnapshot(trigger) {
  if (
    !shouldStartAutomaticSnapshot({
      uiCheck,
      nativeAvailable: state.nativeAvailable,
      busy: controlsBusy(),
      checking: snapshotCheck.pending,
      automaticFailed: snapshotCheck.automaticFailed,
      trigger,
    })
  )
    return;
  await takeSnapshot({ automatic: true, trigger });
}

function takeSnapshot(options) {
  if (!core?.invoke || snapshotCheck.pending || controlsBusy()) return snapshotRun;
  return tracked(runSnapshot(options), (run) => {
    snapshotRun = run;
  });
}

// Keeps `run` reachable through `hold` until it settles, unless a newer run replaced it.
function tracked(run, hold) {
  hold(run);
  const release = () => {
    if (snapshotRun === run) snapshotRun = null;
    if (pairingRun === run) pairingRun = null;
  };
  void run.then(release, release);
  return run;
}

async function runSnapshot({ automatic, trigger }) {
  snapshotCheck = {
    pending: true,
    automaticFailed: automatic ? snapshotCheck.automaticFailed : false,
    freshness: "Checking this computer…",
  };
  state = { ...state, busy: true, actionFailed: false };
  render();
  try {
    const snapshot = await core.invoke("setup_snapshot");
    applySnapshotCheck({ ...state, messages: [] }, snapshot, snapshotFreshness(trigger));
  } catch (error) {
    snapshotCheck = {
      pending: false,
      automaticFailed: true,
      freshness: "Could not check this computer. Use refresh to try again.",
    };
    state = { ...state, actionFailed: true, snapshot: null, messages: [nativeError(error)] };
  } finally {
    state = { ...state, busy: false };
    render();
    if (showsReadiness(currentSelection())) openPairingOnExplicitEntry();
  }
}

function snapshotFreshness(trigger) {
  if (trigger === "startup") return "Checked on launch.";
  if (trigger === "focus") return "Checked after returning to MonHop.";
  if (trigger === "entry") return "Checked as setup opened.";
  return "Checked just now.";
}

async function requestPermissions() {
  await runNative("request_permissions", undefined, (snapshot) =>
    applySnapshotCheck({ ...state, messages: [] }, snapshot, "Checked after requesting access."),
  );
}

async function requestWifiPermission() {
  await runNative("request_wifi_permission", undefined, async () => {
    const snapshot = await core.invoke("setup_snapshot");
    applySnapshotCheck(
      {
        ...state,
        messages: [
          "macOS may show a Location Services prompt. Complete it, then return to MonHop.",
        ],
      },
      snapshot,
      "Checked after requesting Location access.",
    );
  });
}

function applySnapshotCheck(nextState, snapshot, freshness) {
  state = autoSelectInterface(applySnapshot(nextState, snapshot), computers.interfaceId);
  snapshotCheck = { pending: false, ...snapshotCheckResult(state.snapshot, freshness) };
}

function toggleLocalNetworkList() {
  localNetworkOpen = !localNetworkOpen;
  render();
}

// A new network reopens pairing on it, so a code is only ever shown or entered on the network the
// user selected; a finished snapshot does the same from takeSnapshot.
function chooseInterface(id) {
  if (controlsBusy() || isSessionActive(sharing)) return;
  state = selectInterface(state, id);
  render();
  if (showsReadiness(currentSelection())) openPairingOnExplicitEntry();
}

async function openSettings(pane) {
  await runNative("open_permission_settings", { pane }, () => {
    state = {
      ...state,
      messages: [
        pane === "local-network"
          ? "In System Settings, open Privacy & Security, then Local Network, and allow MonHop. Then pair again."
          : pane === "location-services"
            ? "Allow Location Services for MonHop in System Settings, then return here."
            : "Enable MonHop in the Settings pane that opened, then return here. MonHop checks again automatically.",
      ],
    };
  });
}

async function runNative(command, payload, onSuccess) {
  if (!core?.invoke) {
    state = { ...state, messages: ["Open MonHop to run this action. The browser preview cannot."] };
    render();
    return;
  }
  state = { ...state, busy: true, actionFailed: false };
  render();
  try {
    const result =
      payload === undefined ? await core.invoke(command) : await core.invoke(command, payload);
    await onSuccess(result);
  } catch (error) {
    state = {
      ...state,
      actionFailed: true,
      snapshot: ["setup_snapshot", "request_permissions", "request_wifi_permission"].includes(
        command,
      )
        ? null
        : state.snapshot,
      messages: [nativeError(error)],
    };
  } finally {
    state = { ...state, busy: false };
    render();
  }
}

// ---------- pairing ----------

function pairingEntryContext() {
  const selected = selectedNetworkContextKey(selectedInterface(state));
  return selected ? JSON.stringify([selected, state.snapshot?.platform]) : "";
}

function openPairingOnExplicitEntry() {
  const contextKey = pairingEntryContext();
  if (
    !canOpenPairingOnEntry({
      uiCheck,
      nativeAvailable: state.nativeAvailable,
      busy: controlsBusy(),
      eligible: pairingOpenGate(state).allowed,
      contextKey,
      openedKey: pairingOpenedKey,
    })
  )
    return;
  void openPairing();
}

async function openPairing() {
  const contextKey = pairingEntryContext();
  const interfaceId = state.selectedInterfaceId;
  if (!pairingOpenGate(state).allowed || !contextKey || !interfaceId) return;
  pairing = withPairingMode(pairing, null);
  await invokePairing("pairing_open", { interfaceId }, openedOn(contextKey));
}

// Only an open that reached the identity counts; a rejected or failed one is opened nowhere, so the
// next entry opens again.
function openedOn(contextKey) {
  return (answered) => {
    const opened = answered && openAnswered(pairing);
    pairingOpenedKey = opened ? recordPairingOpenContext(pairingOpenedKey, contextKey) : null;
    pairing = openedPairingOn(pairing, opened ? contextKey : null);
  };
}

// The network pairing may open on now: the selected one's whole context while the open gate allows.
function pairingNetwork() {
  return pairingOpenGate(state).allowed ? pairingEntryContext() : "";
}

// The exchange opens on the step that picks a role, reading the identity first when it is closed
// or open on a network the user has since moved away from.
function enterPairing() {
  pairingResultShown = false;
  const elsewhere = !isBusyPairing(pairing) && pairingEntryContext() !== pairingOpenedKey;
  if (!pairing.view || pairing.view.phase === "closed" || elsewhere)
    return pairingOpenGate(state).allowed ? openPairing() : null;
  if (!isBusyPairing(pairing)) pairing = withPairingMode(pairing, "choose");
  return null;
}

// Pair another computer: back to the New computer row and a fresh exchange.
function beginPairing() {
  if (currentSelection().kind === "new") {
    void enterPairing();
    render();
    return;
  }
  void select("new");
}

// Show a code or Enter a code from This Mac's inspector, which first selects the New computer row.
// The entry's snapshot and any pairing open it leads to settle first, so Show answers for them.
async function startPairing(mode) {
  const opening = select("new");
  if (opening) await opening;
  await settledRuns(() => snapshotRun ?? pairingRun);
  if (currentSelection().kind !== "new") return;
  if (mode === "show") await showPairingCode();
  else choosePairingMode("enter");
}

// Close or Done: the exchange gives way to the computer it added, or to the default row.
function dismissPairing() {
  const paired = pairing.view?.phase === "paired" ? pairing.view.peerFingerprint : null;
  leavePairing();
  if (paired) choose(computerSelection(paired));
  else if (chosen?.kind === "new") chosen = null;
  render();
}

async function createPairingIdentity() {
  const interfaceId = state.selectedInterfaceId;
  if (!pairingOpenGate(state).allowed || !interfaceId) return;
  await invokePairing("pairing_create_identity", { interfaceId }, openedOn(pairingEntryContext()));
}

// The role switch: Show a code asks for a code (a fresh one once it expired); Enter a code gives
// up a code on screen first, since only one exchange runs at a time.
async function switchPairingRole(role) {
  if (role === "show") {
    await showPairingCode();
    return;
  }
  if (isPairingAttemptLive(pairing)) await cancelPairing();
  choosePairingMode("enter");
}

// Picking a way in ("choose" or "enter") is local until the user shows or submits a code.
function choosePairingMode(mode) {
  pairing = withPairingMode(pairing, mode);
  render();
  if (mode === "enter") document.getElementById(PAIRING_CODE_INPUT_ID)?.focus();
}

function editPairingCode(value) {
  const before = pairing;
  pairing = editPairingEntry(pairing, value);
  if (entryEditRedraws(before, pairing)) render();
}

// Also the New code action: showing again burns the code on screen and shows a fresh one.
async function showPairingCode() {
  pairing = withPairingNetwork(pairing, pairingNetwork());
  if (pairingPending || !canShowPairingCode(pairing) || !state.selectedInterfaceId) return;
  pairingPollingAllowed = true;
  await invokePairing("pairing_show_code", { interfaceId: state.selectedInterfaceId });
}

async function submitPairingCode() {
  pairing = withPairingNetwork(pairing, pairingNetwork());
  if (pairingPending || !canSubmitPairingCode(pairing) || !state.selectedInterfaceId) return;
  pairingPollingAllowed = true;
  await invokePairing("pairing_enter_code", {
    code: pairing.entry,
    interfaceId: state.selectedInterfaceId,
  });
}

// Cancelling a running attempt unwinds through `stopping`, which the poll follows back to ready.
// A start still on its way is cancelled once it answers, as leaving does, so its reply is never lost.
async function cancelPairing() {
  pairing = withPairingMode(pairing, null);
  const plan = leavePairingPlan({
    pending: pairingPending,
    operation: pairingOperation,
    live: true,
  });
  if (plan === "after-start") {
    pairingCancelOwed = pairingGeneration;
    render();
    return;
  }
  pairingPollingAllowed = true;
  await invokePairing("pairing_cancel");
}

function invokePairing(command, payload, onSettled) {
  return tracked(runPairing(command, payload, onSettled), (run) => {
    pairingRun = run;
  });
}

async function runPairing(command, payload, onSettled) {
  if (!core?.invoke) {
    pairing = pairingFailure(pairing, "Open MonHop to pair computers. The browser preview cannot.");
    render();
    return;
  }
  const generation = ++pairingGeneration;
  stopPairingPoll();
  pairingPending = true;
  pairingOperation = command;
  pairing = { ...pairing, message: "" };
  render();
  try {
    const result =
      payload === undefined ? await core.invoke(command) : await core.invoke(command, payload);
    if (generation !== pairingGeneration) return;
    applyPairingResult(result);
    onSettled?.(true);
  } catch (error) {
    if (generation !== pairingGeneration) return;
    // A typo or an address off this network is caught before anything is sent; it belongs under
    // the field, which keeps what was typed.
    pairing =
      command === "pairing_enter_code"
        ? failPairingEntry(pairing, nativeError(error))
        : pairingFailure(pairing, nativeError(error));
    onSettled?.(false);
  } finally {
    if (generation === pairingGeneration) {
      const next = settlePairingCommand({
        generation,
        cancelOwedBy: pairingCancelOwed,
        state: pairing,
      });
      if (pairingCancelOwed === generation) pairingCancelOwed = null;
      pairingPending = false;
      pairingOperation = null;
      pairingPollingAllowed = next.poll;
      if (next.poll) schedulePairingPoll();
      if (next.cancel) void cancelPairing();
      else render();
      if (command === "pairing_enter_code" && pairing.entryError)
        document.getElementById(PAIRING_CODE_INPUT_ID)?.focus();
    }
  }
}

// Runs while hidden too: a finished or failed attempt must release the controls it holds.
function schedulePairingPoll() {
  if (!pairingPollingAllowed || pairingPollTimer || !isBusyPairing(pairing)) return;
  pairingPollTimer = window.setTimeout(async () => {
    pairingPollTimer = null;
    const generation = pairingGeneration;
    try {
      const result = await core.invoke("pairing_status");
      if (generation !== pairingGeneration) return;
      pairingPollFailures = 0;
      const before = { pairing, shown: pairingResultShown };
      applyPairingResult(result);
      // A poll that changes nothing leaves the inspector alone, so a press held across it still lands.
      if (!sameSharingView(before, { pairing, shown: pairingResultShown })) scheduleRender();
      if (isBusyPairing(pairing)) schedulePairingPoll();
      else pairingPollingAllowed = false;
    } catch (error) {
      if (generation !== pairingGeneration) return;
      // The attempt may have finished natively, so it is read again rather than left holding the window.
      pairingPollFailures += 1;
      const shown = pairing.message;
      pairing = pairingFailure(
        pairing,
        `Could not update the pairing status: ${nativeError(error)}`,
      );
      if (pairing.message !== shown) scheduleRender();
      schedulePairingPoll();
    }
  }, pairingPollDelay(pairingPollFailures));
}

function stopPairingPoll() {
  if (pairingPollTimer !== null) window.clearTimeout(pairingPollTimer);
  pairingPollTimer = null;
  pairingPollFailures = 0;
}

// Between status polls the countdown text ticks on its own, and the code leaves the screen the
// moment it expires. Hidden, nothing ticks; the next render rebuilds the countdown from the expiry.
function syncPairingCountdown() {
  const ticking =
    pairing.view?.phase === "showing" && codeTimeLeft(pairing.view) > 0 && !document.hidden;
  if (!ticking) {
    if (pairingCountdownTimer !== null) window.clearInterval(pairingCountdownTimer);
    pairingCountdownTimer = null;
    return;
  }
  if (pairingCountdownTimer !== null) return;
  pairingCountdownTimer = window.setInterval(() => {
    const left = codeTimeLeft(pairing.view);
    if (!left) {
      window.clearInterval(pairingCountdownTimer);
      pairingCountdownTimer = null;
      scheduleRender();
      return;
    }
    // Ticks four times a second but reads in whole seconds, so most ticks leave the text alone.
    const text = document.getElementById(COUNTDOWN_TEXT_ID);
    const next = countdownText(left);
    if (text && text.textContent !== next) text.textContent = next;
  }, PAIRING_COUNTDOWN_TICK_MS);
}

function applyPairingResult(result) {
  const current = pairing;
  pairing = applyPairingView(current, result);
  // One exchange ends once: the new computer joins the list and the supervisor connects to it.
  // Leaving `paired` re-arms it, so pairing the same computer again is still a new exchange.
  const key = pairing.view?.phase === "paired" ? pairing.view.peerFingerprint : null;
  if (!key) {
    pairedKey = null;
    return;
  }
  if (key === pairedKey) return;
  pairedKey = key;
  // Only an attempt finishing here shows its badge; a paired state read back on open does not.
  // The exchange stays selected on its result, its row already the new computer, until Done.
  pairingResultShown = isBusyPairing(current);
  void loadComputers();
  void refreshSharingStatus();
}

// ---------- computers ----------

async function loadComputers() {
  if (!core?.invoke) return;
  const requested = requestComputersLoad(computersLoad);
  computersLoad = requested.load;
  if (requested.start) await readComputerList();
}

// One read, then the one more that any request made meanwhile asked for.
async function readComputerList() {
  const request = ++computersRequest;
  scheduleRender();
  try {
    // Read before the list, so the list is at least as new as this revision.
    const status = await core.invoke("sharing_status").catch(() => null);
    computersLoad = coverComputersLoad(computersLoad, normalizeSharingView(status).setupRevision);
    applyComputers(await readComputers("computers_load"), request);
    if (request === computersRequest) refreshComputerArrangements();
  } catch {
    // Not covered after all, so the next status poll reads again.
    computersLoad = coverComputersLoad(computersLoad, null);
    if (request === computersRequest)
      computersLoadFailure = "The paired computers could not be read.";
  }
  const finished = finishComputersLoad(computersLoad);
  computersLoad = finished.load;
  if (request === computersRequest) scheduleRender();
  if (finished.again) await readComputerList();
}

// Called with every sharing view applied: a commit, or a display change on either computer.
function followComputers() {
  const followed = followSetupRevision(computersLoad, sharing.view?.setupRevision);
  computersLoad = followed.load;
  if (followed.start) void readComputerList();
}

async function readComputers(command, payload) {
  const next = normalizeComputers(
    payload === undefined ? await core.invoke(command) : await core.invoke(command, payload),
  );
  if (!next.loaded) throw new Error(LIST_UNREADABLE);
  return next;
}

function applyComputers(next, request) {
  if (request !== computersRequest) return;
  const kept = new Set(next.items.map((item) => item.fingerprint));
  for (const item of computers.items)
    if (!kept.has(item.fingerprint)) forgetComputerMotion(item.fingerprint);
  computers = next;
  computersLoadFailure = "";
  if (!state.selectedInterfaceId && state.snapshot)
    state = autoSelectInterface(state, next.interfaceId);
  if (renaming && !findComputer(computers, renaming)) renaming = renameDraft = null;
  if (forgetConfirmed && !findComputer(computers, forgetConfirmed)) forgetConfirmed = null;
  layoutForget = keepForgetArmed(
    layoutForget,
    computers.items.map((item) => item.fingerprint),
  );
  // A forgotten computer's drawn positions must not seed a slide if it is ever paired again.
  for (const fingerprint of Object.keys(computerArrangementsStore))
    if (!kept.has(fingerprint)) forgetArrangementMotion(fingerprint);
  computerArrangementsStore = pruneComputerArrangements(computerArrangementsStore, computers);
  scheduleSharingPoll();
}

function startRename(fingerprint) {
  if (renamePending) return;
  renaming = fingerprint;
  renameDraft = findComputer(computers, fingerprint)?.name ?? "";
  render();
  const field = document.getElementById(`rename-field-${fingerprint}`);
  field?.focus({ preventScroll: true });
  field?.select();
}

function draftRename(name) {
  renameDraft = name;
}

function cancelRename() {
  renaming = renameDraft = null;
  render();
}

async function renameComputer(fingerprint, name) {
  const trimmed = name.trim();
  if (!core?.invoke || !trimmed || trimmed.length > 48 || renamePending) return;
  renamePending = fingerprint;
  const request = ++computersRequest;
  render();
  try {
    applyComputers(
      await readComputers("computers_rename", { fingerprint, name: trimmed }),
      request,
    );
    ({ renaming, draft: renameDraft } = renameEditAfter(
      { renaming, draft: renameDraft },
      fingerprint,
    ));
    // A newer read took this reply's place and may predate the rename, so the list is read again.
    if (request !== computersRequest) void loadComputers();
  } catch (error) {
    state = { ...state, messages: [`Could not rename the computer: ${nativeError(error)}`] };
  } finally {
    if (renamePending === fingerprint) renamePending = null;
    render();
  }
}

function confirmForget(fingerprint, checked) {
  forgetConfirmed = checked === true ? fingerprint : null;
  render();
}

async function forgetComputer(fingerprint) {
  if (!core?.invoke || forgetConfirmed !== fingerprint || controlsBusy()) return;
  forgetConfirmed = null;
  const request = ++computersRequest;
  state = { ...state, busy: true };
  render();
  try {
    applyComputers(await readComputers("pairing_forget", { fingerprint }), request);
  } catch (error) {
    state = { ...state, messages: [`Could not forget the computer: ${nativeError(error)}`] };
  } finally {
    state = { ...state, busy: false };
    render();
  }
  await refreshSharingStatus();
}

// ---------- the connection ----------

async function useComputer(fingerprint) {
  const interfaceId = state.selectedInterfaceId ?? null;
  await runSharing("active", () => core.invoke("sharing_set_active", { fingerprint, interfaceId }));
}

// Switches one computer on or off within the group everything else is enabled. Falls back to
// today's single-active-computer command on its own (see invokeSetComputerEnabled) so this keeps
// working unchanged against a backend built before sharing_set_enabled existed.
async function setComputerEnabled(fingerprint, enabled) {
  const interfaceId = state.selectedInterfaceId ?? null;
  await runSharing("enabled", () =>
    invokeSetComputerEnabled(
      (command, payload) => core.invoke(command, payload),
      fingerprint,
      enabled,
      interfaceId,
    ),
  );
}

async function beginLayoutEdit(fingerprint = activeFingerprint()) {
  const interfaceId = state.selectedInterfaceId;
  if (!fingerprint || !canEditLayout(sharing, interfaceId)) return;
  await runSharing("edit", () => core.invoke("sharing_edit_begin", { interfaceId, fingerprint }));
}

// `switchOff` goes back off in the same backend step, so no session starts with it in between.
async function endLayoutEdit(switchOff = null) {
  if (!isEditingLayout(sharing)) return;
  await runSharing("edit-end", () => core.invoke("sharing_edit_end", { switchOff }));
}

// A display notice's way in: arranging with the computer in use.
function changeLayout() {
  arrangeWith(activeFingerprint());
}

async function dismissDisplayNotice() {
  if (!sharing.view?.displayNotice) return;
  await runSharing("dismiss-notice", () => core.invoke("sharing_dismiss_display_notice"));
}

// Either direction can be turned off independently; the backend refuses turning off the last one.
async function setControl(fingerprint, direction, allowed) {
  if (!core?.invoke) return;
  await runSharing("control", () =>
    core.invoke("sharing_set_control", { fingerprint, direction, allowed }),
  );
}

async function applySetup() {
  const layout = layoutForSave(sharing);
  if (!core?.invoke || !layout || !canApplySetup(sharing)) return;
  await runSharing("apply", () =>
    core.invoke("sharing_apply_setup", { revision: sharing.view.revision, layout }),
  );
}

// A connected link always has a draft to edit, so every view settles into one.
// A new drop invalidates whatever copy feedback the previous one left behind.
function applySharing(current, view, askedAt = ++readSequence) {
  if (current.view?.lastFailure !== view?.lastFailure) {
    dropCopyRequest += 1;
    dropCopyFeedback = emptyCopyFeedback();
  }
  sharingReadAt = askedAt;
  return initializeArrangement(applySharingView(current, view));
}

async function copyLastDrop() {
  const text = sharing.view?.lastFailure;
  if (!text || dropCopyFeedback.state === "pending") return;
  const request = ++dropCopyRequest;
  const isCurrent = () =>
    isCopyReplyCurrent(request, dropCopyRequest, text, sharing.view?.lastFailure);
  if (!core?.invoke) {
    dropCopyFeedback = copyFeedbackFailure(text, request, "Open MonHop to copy this.");
    render();
    return;
  }
  dropCopyFeedback = beginCopyFeedback(text, request);
  render();
  try {
    await core.invoke("sharing_copy_last_drop");
    if (!isCurrent()) return;
    dropCopyFeedback = copyFeedbackSuccess(text, request, "Copied.");
    window.setTimeout(() => {
      if (isCurrent()) {
        dropCopyFeedback = emptyCopyFeedback();
        render();
      }
    }, 1500);
  } catch (error) {
    if (!isCurrent()) return;
    dropCopyFeedback = copyFeedbackFailure(text, request, `Could not copy: ${nativeError(error)}`);
  }
  render();
}

async function loadDimming() {
  await runDimming(() => core.invoke("dimming_status"));
}

// A shortcut press changes the overlay outside this window; Rust announces every change.
function listenDimming() {
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== "function") return;
  void listen("dimming", (event) => {
    dimming = applyDimmingView(dimming, event.payload);
    scheduleRender();
  });
}

// One dimming request at a time; a reply that predates a newer one is dropped.
async function runDimming(invoke) {
  if (!core?.invoke || dimming.pending) return;
  const request = ++dimmingRequest;
  dimming = beginDimming(dimming);
  render();
  try {
    const view = await invoke();
    if (request !== dimmingRequest) return;
    dimming = applyDimmingView(dimming, view);
  } catch (error) {
    if (request !== dimmingRequest) return;
    dimming = failDimming(dimming, nativeError(error));
  }
  render();
}

function setDimmingEnabled(enabled) {
  void runDimming(() => core.invoke("dimming_set_enabled", { enabled }));
}

function setDimLevel(level) {
  const clamped = clampLevel(dimming.view, level);
  dimPreviewUnsaved = false;
  void runDimming(() => core.invoke("dimming_set_level", { level: clamped }));
}

// Drag steps go straight to the overlay, one per frame; the view changes on the settled value.
function previewDimLevel(level) {
  const clamped = clampLevel(dimming.view, level);
  if (!core?.invoke) return;
  dimPreviewUnsaved = true;
  if (dimPreview) {
    dimPreview.level = clamped;
    return;
  }
  dimPreview = { level: clamped };
  window.requestAnimationFrame(() => {
    if (!dimPreview) return;
    const { level: settled } = dimPreview;
    dimPreview = null;
    core.invoke("dimming_preview_level", { level: settled }).catch(() => {});
  });
}

function toggleDimming() {
  void runDimming(() => core.invoke("dimming_toggle"));
}

function beginSliderDrag() {
  sliderDrag = true;
}

// A drag the system took away saves nothing, so the overlay goes back to the saved darkness.
function endSliderDrag({ cancelled = false } = {}) {
  sliderDrag = false;
  if (cancelled && dimPreviewUnsaved && core?.invoke && dimming.view) {
    dimPreview = null;
    dimPreviewUnsaved = false;
    core.invoke("dimming_preview_level", { level: dimming.view.level }).catch(() => {});
  }
  if (!renderAfterDrag) return;
  renderAfterDrag = false;
  render();
}

// ---------- clipboard ----------

async function loadClipboard() {
  if (!core?.invoke) return;
  try {
    clipboardView = await core.invoke("clipboard_status");
    scheduleRender();
  } catch {
    // No such command on this backend yet (or a transient failure): the card stays hidden until a
    // status read succeeds or a "clipboard" event proves the backend actually has it.
  }
}

// Rust announces every change (a toggle here, on the other computer, or a peer attaching), so the
// card stays live without polling.
function listenClipboard() {
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== "function") return;
  void listen("clipboard", (event) => {
    clipboardView = event.payload;
    scheduleRender();
  });
}

// One in-flight clipboard command at a time; a failure surfaces in the page alert like updates and
// autostart do, since the card itself carries no failure text of its own.
async function runClipboardCommand(invoke) {
  if (!core?.invoke || clipboardPending) return;
  clipboardPending = true;
  render();
  try {
    clipboardView = await invoke();
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    clipboardPending = false;
    render();
  }
}

function setClipboardEnabled(enabled) {
  void runClipboardCommand(() => core.invoke("clipboard_set_enabled", { enabled }));
}

// ---------- mouse and trackpad ----------

// Both answers land in one render, so the card enters whole instead of growing a row. A backend
// without a command leaves that row out.
async function loadPointerSwitches() {
  if (!core?.invoke) return;
  const status = (command) => core.invoke(command).catch(() => undefined);
  const [autoscroll, swipe] = await Promise.all([
    status("autoscroll_status"),
    status("swipe_status"),
  ]);
  pointerSwitches.autoscroll.view = autoscroll;
  pointerSwitches.swipe.view = swipe;
  scheduleRender();
}

// One in-flight change per switch; a failed call surfaces in the page alert, a failed save on the card.
async function setSavedSwitch(entry, command, enabled) {
  if (!core?.invoke || entry.pending) return;
  entry.pending = true;
  render();
  try {
    entry.view = await core.invoke(command, { enabled });
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    entry.pending = false;
    render();
  }
}

function setAutoscrollEnabled(enabled) {
  void setSavedSwitch(pointerSwitches.autoscroll, "autoscroll_set_enabled", enabled);
}

function setSwipeEnabled(enabled) {
  void setSavedSwitch(pointerSwitches.swipe, "swipe_set_enabled", enabled);
}

async function loadPointerSpeed() {
  if (!core?.invoke) return;
  const view = await core.invoke("pointer_speed_status").catch(() => undefined);
  if (view === undefined) return;
  pointerSpeed = applyPointerSpeedStatus(pointerSpeed, view);
  scheduleRender();
}

function setPointerSpeed(step) {
  if (!core?.invoke) return;
  pointerSpeed = choosePointerSpeed(pointerSpeed, step);
  if (!pointerSpeedSending) void sendPointerSpeed();
}

// One save at a time, each sending the newest step chosen, so Rust always ends on the last choice.
async function sendPointerSpeed() {
  pointerSpeedSending = true;
  const sent = pointerSpeed.wanted;
  try {
    const view = await core.invoke("pointer_speed_set", { step: sent });
    pointerSpeed = settlePointerSpeed(pointerSpeed, sent, view);
  } catch {
    pointerSpeed = failPointerSpeed(pointerSpeed, sent);
  }
  pointerSpeedSending = false;
  if (pointerSpeed.wanted !== null) void sendPointerSpeed();
  else render();
}

// ---------- keyboard ----------

async function loadKeyboardSwitch() {
  const commands = keyboardCommands(platform);
  if (!core?.invoke || !commands) return;
  // A backend without the command leaves the page out.
  keyboardSwitch.view = await core.invoke(commands.status).catch(() => undefined);
  scheduleRender();
}

function setKeyboardSwitch(enabled) {
  const commands = keyboardCommands(platform);
  if (commands) void setSavedSwitch(keyboardSwitch, commands.set, enabled);
}

// ---------- updates ----------

function setUpdates(value, askedAt = ++readSequence) {
  if (!isNewerRead(askedAt, updatesReadAt)) return;
  updates = normalizeUpdatesView(value);
  updatesReadAt = askedAt;
}

async function loadUpdatesStatus() {
  if (!core?.invoke) return;
  const askedAt = ++readSequence;
  try {
    setUpdates(await core.invoke("updates_status"), askedAt);
    scheduleRender();
  } catch {
    // A stale card is safer than one that vanished; the next entry or event retries.
  }
}

// Rust announces every phase and download percent; a frame draws however many arrived since the last.
function listenUpdates() {
  const listen = window.__TAURI__?.event?.listen;
  if (typeof listen !== "function") return;
  void listen("updates", (event) => {
    setUpdates(event.payload);
    scheduleRender();
  });
}

// One in-flight updates command at a time; the pending flag alone guards re-entry.
async function runUpdatesCommand(invoke) {
  if (!core?.invoke || updatesPending) return;
  updatesPending = true;
  render();
  const askedAt = ++readSequence;
  try {
    setUpdates(await invoke(), askedAt);
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    updatesPending = false;
    render();
  }
}

function setUpdatesAutomatic(enabled) {
  void runUpdatesCommand(() => core.invoke("updates_set_automatic", { enabled }));
}

// What the updates card gates on: whether sharing runs is read from the newest sharing view.
function currentUpdates() {
  const view = sharing.view;
  return withSharingActive(
    updates,
    view && view.phase !== "unknown" && view.recognized ? view.sharingActive : undefined,
    sharingReadAt > updatesReadAt,
  );
}

function checkForUpdates() {
  if (!canCheck(currentUpdates())) return;
  void runUpdatesCommand(() => core.invoke("updates_check"));
}

function installUpdate() {
  if (!canInstall(currentUpdates())) return;
  void runUpdatesCommand(() => core.invoke("updates_install"));
}

// ---------- autostart ----------

async function loadAutostartStatus() {
  if (!core?.invoke) return;
  try {
    autostart = normalizeAutostartView(await core.invoke("autostart_status"));
    scheduleRender();
  } catch {
    // A stale switch is safer than one that vanished; the next page entry retries.
  }
}

// One in-flight autostart command at a time; the pending flag alone guards re-entry.
async function runAutostartCommand(invoke) {
  if (!core?.invoke || autostartPending) return;
  autostartPending = true;
  render();
  try {
    await invoke();
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    autostartPending = false;
    render();
  }
}

function setAutostart(enabled) {
  void runAutostartCommand(async () => {
    autostart = normalizeAutostartView(await core.invoke("autostart_set", { enabled }));
  });
}

function openAutostartSettings() {
  void runAutostartCommand(() => core.invoke("autostart_open_settings"));
}

// ---------- AirDrop ----------

// Asked at launch and on each return; while a note shows, asked again until the setting changes.
async function loadAirDropStatus() {
  if (!core?.invoke) return;
  window.clearTimeout(airdropRecheck);
  airdropRecheck = null;
  try {
    const next = normalizeAirDropView(await core.invoke("airdrop_status"));
    const changed =
      next.everyone !== airdrop?.everyone || next.universalControl !== airdrop?.universalControl;
    airdrop = next;
    if (changed) scheduleRender();
  } catch {
    // The card keeps what it last showed; the next return to MonHop asks again.
  }
  syncAirDropRecheck();
}

function hoppingNoteShowing({ inspectorKind: kind, selection }) {
  if (kind !== "computer" || nodes.inspector.dataset.open !== "true") return false;
  const peer = findPeer(sharing.view, selection.fingerprint);
  return hoppingWarning(platform, airdrop, selectedInterface(state), peer) !== null;
}

// Every render lands here, so a peer that starts hopping starts the recheck with its note.
function syncAirDropRecheck() {
  const wanted = (airdrop?.everyone || hoppingNoteShown) && document.visibilityState === "visible";
  if (!wanted) {
    window.clearTimeout(airdropRecheck);
    airdropRecheck = null;
  } else if (airdropRecheck === null) {
    airdropRecheck = window.setTimeout(() => void loadAirDropStatus(), AIRDROP_RECHECK_MS);
  }
}

// ---------- notch island ----------

async function loadIslandStatus() {
  if (!core?.invoke || islandPending) return;
  try {
    island = normalizeIslandView(await core.invoke("island_status"));
    scheduleRender();
  } catch {
    // The card keeps what it last showed; the next Settings visit asks again.
  }
}

async function setIslandEnabled(enabled) {
  if (!core?.invoke || islandPending) return;
  islandPending = true;
  render();
  try {
    island = normalizeIslandView(await core.invoke("island_set_enabled", { enabled }));
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    islandPending = false;
    render();
  }
}

async function setIslandClipboardNotices(enabled) {
  if (!core?.invoke || islandPending) return;
  islandPending = true;
  render();
  try {
    island = normalizeIslandView(await core.invoke("island_set_clipboard_notices", { enabled }));
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
  } finally {
    islandPending = false;
    render();
  }
}

async function openLink(target) {
  if (!core?.invoke) return;
  try {
    await core.invoke("app_open_link", { target });
  } catch (error) {
    state = { ...state, messages: [nativeError(error)] };
    render();
  }
}

// One in-flight connection command at a time; a reply that predates a newer one is dropped.
async function runSharing(kind, invoke) {
  if (!core?.invoke || isActionBusy(sharing)) return;
  sharing = beginPending(sharing, kind);
  const generation = sharing.generation;
  render();
  const askedAt = ++readSequence;
  try {
    const view = await invoke();
    if (!isCurrentPending(sharing, generation)) return;
    sharing = applySharing(settlePending(sharing, generation), view, askedAt);
  } catch (error) {
    sharing = failPending(sharing, generation, nativeError(error));
  }
  render();
  followComputers();
  scheduleSharingPoll();
}

function commitArrangement(placement, moving) {
  if (controlsBusy() || !isConnected(sharing)) return;
  sharing = setArrangement(sharing, placement, moving);
  touchSetupLink();
  render();
}

function showMonitorOn(monitor, side) {
  if (controlsBusy() || !isConnected(sharing)) return;
  sharing = setMonitorSide(sharing, monitor, side);
  touchSetupLink();
  render();
}

function useDisplay(id, inUse) {
  if (controlsBusy() || !isConnected(sharing)) return;
  sharing = setDisplayInUse(sharing, id, inUse);
  touchSetupLink();
  render();
}

function resetArrangement() {
  if (controlsBusy() || !isConnected(sharing)) return;
  sharing = resetSharingArrangement(sharing);
  touchSetupLink();
  render();
}

// Arranging keeps the setup link's idle window open for as long as the user is working.
function touchSetupLink() {
  if (core?.invoke && isLinkActive(sharing)) void core.invoke("sharing_touch").catch(() => {});
}

async function refreshSharingStatus() {
  if (!core?.invoke || sharingStatusPending) return;
  sharingStatusPending = true;
  const generation = sharing.generation;
  const before = sharing;
  const updatesBefore = currentUpdates();
  const askedAt = ++readSequence;
  try {
    const view = await core.invoke("sharing_status");
    // A reply that predates a newer command is stale, whatever it says.
    if (isCurrentRead(sharing, generation)) sharing = applySharing(sharing, view, askedAt);
  } catch (error) {
    sharing = failSharingPoll(
      sharing,
      generation,
      `Could not read the connection status: ${nativeError(error)}`,
    );
  } finally {
    sharingStatusPending = false;
  }
  // A render that only rebuilds what is already on screen is wasted work, so a poll that changes
  // neither the view nor a message skips it.
  // The update controls read whichever source is newer, so they can change when the view did not.
  if (
    sharingShownChanged(before, sharing) ||
    currentUpdates().sharingActive !== updatesBefore.sharingActive
  )
    scheduleRender();
  followComputers();
  scheduleSharingPoll();
}

function sharingShownChanged(before, after) {
  return (
    before.message !== after.message ||
    before.pollMessage !== after.pollMessage ||
    !sameSharingView(before.view, after.view)
  );
}

// Hidden, the window reads nothing it cannot show; returning reads once and polling picks up.
function scheduleSharingPoll() {
  if (
    sharingPollTimer !== null ||
    !core?.invoke ||
    document.visibilityState === "hidden" ||
    !shouldPollSharing(sharing, pollFingerprint(computers))
  )
    return;
  sharingPollTimer = window.setTimeout(() => {
    sharingPollTimer = null;
    void refreshSharingStatus();
  }, SHARING_POLL_MS);
}

// ---------- saved arrangements ----------

// The library lists only what fits the connected group, so the list follows the link's topology
// revision. Reads and edits share one request number, so only the newest reply lands.
function syncArrangements() {
  if (!core?.invoke) return;
  // Only a connected link has the inspection the library is filtered by; a dialing link would list nothing.
  const scope = sharing.view?.phase === "connected" ? arrangementsScope(sharing.view) : null;
  const followed = savedList.revision;
  const read = savedListRead(savedList, scope, Date.now());
  savedList = read.list;
  if (savedList.revision !== followed) {
    window.clearTimeout(savedListRetry);
    savedListRetry = null;
  }
  if (read.request !== null) void loadArrangements(scope, read.request);
}

async function loadArrangements(scope, request) {
  try {
    const list = await core.invoke("sharing_arrangements");
    const settled = settleSavedList(savedList, request);
    if (!settled.current) return;
    savedList = settled.list;
    if (arrangementsScope(sharing.view) !== scope || !isLinkActive(sharing)) return;
    sharing = setArrangements(sharing, list, scope);
    if (savedListFailure && sharing.message === savedListFailure)
      sharing = { ...sharing, message: "" };
    savedListFailure = "";
  } catch (error) {
    const failed = failSavedList(savedList, request, Date.now());
    if (!failed.current) return;
    savedList = failed.list;
    savedListFailure = `Could not read the saved arrangements: ${nativeError(error)}`;
    sharing = { ...sharing, message: savedListFailure };
    retrySavedList();
  }
  scheduleRender();
}

// A failed read is tried again once its backoff passes, whether or not anything else renders.
function retrySavedList() {
  window.clearTimeout(savedListRetry);
  savedListRetry = window.setTimeout(
    () => {
      savedListRetry = null;
      syncArrangements();
    },
    Math.max(savedList.retryAt - Date.now(), 0),
  );
}

// `replace` is the user's own Replace; without it, Rust refuses a name that already exists.
// `members` is the set of computers the row or draft showed; Rust refuses a save for any other.
async function saveArrangement(name, replace, members) {
  const layout = layoutForSave(sharing);
  if (!core?.invoke || !layout || controlsBusy() || !canSaveArrangement(sharing, name)) return;
  if (!Array.isArray(members) || !members.length) return;
  await runArrangementCommand(
    "sharing_arrangement_save",
    { revision: sharing.view.revision, name, layout, replace: replace === true, members },
    (list) => list,
  );
}

// The menu names the row's set of computers; forgetting goes through one paired computer of that set.
async function deleteArrangement(name, rowMembers) {
  const entry = arrangementsListed(sharing) ? arrangementByName(sharing, name, rowMembers) : null;
  const paired = computers.items.map((item) => item.fingerprint);
  const fingerprint = forgetThrough(entry, paired, activeFingerprint());
  const members = entry?.members;
  if (!core?.invoke || !fingerprint || controlsBusy() || !members?.length) return;
  // Forget answers with every arrangement made with that computer, across all of its sets.
  await runArrangementCommand(
    "sharing_arrangement_forget",
    { fingerprint, name: entry.name, members },
    (list) => arrangementsFor(list, members),
  );
}

// Save answers with the group's list and forget with the computer's, so `editorList` picks the
// editor's part. Each computer card holds another scope and is read again instead of overwritten.
async function runArrangementCommand(command, payload, editorList) {
  const fingerprint = activeFingerprint();
  const scope = arrangementsScope(sharing.view);
  sharing = beginPending(sharing, "arrangement");
  const generation = sharing.generation;
  const edit = savedListEdit(savedList);
  savedList = edit.list;
  window.clearTimeout(savedListRetry);
  savedListRetry = null;
  layoutForget = clearForgetFor(layoutForget, fingerprint);
  render();
  try {
    const list = await core.invoke(command, payload);
    const settled = settleSavedList(savedList, edit.request);
    savedList = settled.list;
    // Another command took over, so this answer is not shown and the list is read again.
    if (!isCurrentPending(sharing, generation)) {
      savedList = savedListStale(savedList);
      sharing = staleArrangements(sharing);
      syncArrangements();
      return;
    }
    sharing = settlePending(sharing, generation);
    if (settled.current) sharing = setArrangements(sharing, editorList(list), scope);
  } catch (error) {
    savedList = failSavedList(savedList, edit.request, Date.now(), { edit: true }).list;
    sharing = staleArrangements(failPending(sharing, generation, nativeError(error)));
  }
  syncArrangements();
  refreshComputerArrangements();
  render();
}

function loadSavedArrangement(name, members) {
  if (controlsBusy() || !canLoadArrangement(sharing, name, members)) return;
  sharing = loadArrangement(sharing, name, members);
  touchSetupLink();
  render();
}

// ---------- each computer's layout history ----------

// Read on demand (the disclosure opening, or after a forget) rather than polled, since it works
// disconnected and most cards never open it. Once read, it follows every read of the computers.
async function loadComputerArrangements(fingerprint) {
  if (
    !core?.invoke ||
    !fingerprint ||
    computerArrangements(computerArrangementsStore, fingerprint).loading
  )
    return;
  await readArrangementsFor(fingerprint, listArrangementsFor(fingerprint));
}

function listArrangementsFor(fingerprint) {
  return () => core.invoke("sharing_arrangements_for", { fingerprint });
}

// A commit remembers its layout beside the setup it writes, so every list already read is read
// again with the computers. One with its own read or forget in flight is read after that ends.
function refreshComputerArrangements({ except = null } = {}) {
  for (const fingerprint of Object.keys(computerArrangementsStore)) {
    if (fingerprint === except) continue;
    if (computerArrangements(computerArrangementsStore, fingerprint).loading)
      arrangementsRefreshAfter.add(fingerprint);
    else void readArrangementsFor(fingerprint, listArrangementsFor(fingerprint), { quiet: true });
  }
}

// Forget is armed on the first press and runs on the second, one row at a time across the app.
function pressLayoutForget(fingerprint, name, members = null) {
  const { armed, forget } = pressForget(layoutForget, fingerprint, name, members);
  layoutForget = armed;
  // Drawn first either way: a forget the app is too busy to run must not leave the row armed.
  render();
  if (forget) void forgetComputerArrangement(fingerprint, name, members);
}

// `members` names the exact entry, since one name can be saved for several sets of computers.
async function forgetComputerArrangement(fingerprint, name, members = null) {
  if (
    !core?.invoke ||
    !fingerprint ||
    controlsBusy() ||
    computerArrangements(computerArrangementsStore, fingerprint).loading
  )
    return;
  await readArrangementsFor(
    fingerprint,
    () => core.invoke("sharing_arrangement_forget", { fingerprint, name, members: members ?? [] }),
    { edited: true },
  );
}

// One command per computer at a time. Its reply is that computer's whole history, across every set
// it was saved with. A forget also changes the editor's list and the other members' histories, so
// those are read again. A quiet read leaves the rows as they are while it runs.
async function readArrangementsFor(fingerprint, invoke, { quiet = false, edited = false } = {}) {
  const request = (arrangementRequests.get(fingerprint) ?? 0) + 1;
  arrangementRequests.set(fingerprint, request);
  if (!quiet) {
    // The list is about to be replaced, so a confirm armed against the old one is dropped.
    layoutForget = clearForgetFor(layoutForget, fingerprint);
    computerArrangementsStore = beginComputerArrangements(computerArrangementsStore, fingerprint);
    render();
  }
  try {
    const list = await invoke();
    if (arrangementRequests.get(fingerprint) !== request) return;
    const before = computerArrangements(computerArrangementsStore, fingerprint).items;
    computerArrangementsStore = setComputerArrangements(
      computerArrangementsStore,
      fingerprint,
      list,
    );
    forgetLayoutRows(
      fingerprint,
      before,
      computerArrangements(computerArrangementsStore, fingerprint).items,
    );
    if (edited) {
      savedList = savedListStale(savedList);
      sharing = staleArrangements(sharing);
      syncArrangements();
      refreshComputerArrangements({ except: fingerprint });
    }
  } catch (error) {
    if (arrangementRequests.get(fingerprint) !== request) return;
    computerArrangementsStore = failComputerArrangements(
      computerArrangementsStore,
      fingerprint,
      nativeError(error),
    );
  }
  layoutForget = keepForgetListed(
    layoutForget,
    fingerprint,
    computerArrangements(computerArrangementsStore, fingerprint).items,
  );
  scheduleRender();
  if (arrangementsRefreshAfter.delete(fingerprint))
    void readArrangementsFor(fingerprint, listArrangementsFor(fingerprint), { quiet: true });
}

function linkedWith(fingerprint) {
  return isLinkedWith(fingerprint, {
    connected: isConnected(sharing),
    peerFingerprint: sharing.view?.peerFingerprint,
    active: activeFingerprint(),
    members: linkedMembers(sharing.view),
  });
}

// Loading from an inspector is gated and run against that computer's own list, so an enabled button
// always does something: it puts the layout into the draft the canvas is editing, opening Arrange
// with that computer first when its link is not up.
function loadComputerArrangement(fingerprint, name, members = null) {
  const store = computerArrangements(computerArrangementsStore, fingerprint);
  const entry = store.items.find((item) => isArrangement(item, name, members)) ?? null;
  const gate = loadGate({
    linked: linkedWith(fingerprint),
    canArrange: canArrangeNow(),
    entry,
    group: isConnected(sharing) ? linkedMembers(sharing.view) : null,
  });
  if (!gate.enabled || controlsBusy()) {
    sharing = { ...sharing, message: gate.reason || "The arrangement could not be loaded." };
    render();
    return;
  }
  if (currentSelection().kind === "settings") choose(computerSelection(fingerprint));
  if (gate.arrange) {
    loadOnConnect = { fingerprint, layout: entry.layout };
    arrangeWith(fingerprint);
    return;
  }
  loadIntoDraft(entry.layout);
  render();
}

// The listed fit can be older than the displays; the draft decides, and says so when it cannot.
function loadIntoDraft(layout) {
  sharing = loadArrangementLayout(sharing, layout);
  touchSetupLink();
}

// Run by every render: the waiting Load lands once its link is up, and is dropped once arranging ends.
function settleLoadOnConnect() {
  if (!loadOnConnect) return;
  if (!arrangeRequested && !isEditingLayout(sharing)) loadOnConnect = null;
  else if (linkedWith(loadOnConnect.fingerprint)) {
    loadIntoDraft(loadOnConnect.layout);
    loadOnConnect = null;
  }
}

// ---------- window ----------

async function revealLogFile() {
  if (!core?.invoke) return;
  try {
    await core.invoke("reveal_logs");
  } catch (error) {
    state = { ...state, messages: [`Could not open the log file: ${nativeError(error)}`] };
    render();
  }
}

// A pinned theme lives on the root element; without one the CSS follows the system scheme.
function applyTheme(next) {
  theme = THEMES.has(next) ? next : "system";
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

async function loadTheme() {
  if (!core?.invoke) return;
  try {
    const view = await core.invoke("appearance_status");
    applyTheme(view?.theme);
  } catch {
    // Without a readable preference the window keeps following the system.
  }
  render();
}

async function setTheme(next) {
  if (themePending || next === theme || !THEMES.has(next)) return;
  themePending = true;
  await withThemeTransition(() => {
    applyTheme(next);
    render();
  });
  if (core?.invoke) {
    try {
      const view = await core.invoke("appearance_set_theme", { theme: next });
      applyTheme(view?.theme ?? next);
    } catch (error) {
      state = { ...state, messages: [`Could not save the theme: ${nativeError(error)}`] };
    }
  }
  themePending = false;
  render();
}

// The whole window cross-fades between themes; without view transitions it switches at once.
async function withThemeTransition(update) {
  if (reducedMotion.matches || typeof document.startViewTransition !== "function") {
    update();
    return;
  }
  document.documentElement.dataset.themeSwitch = "true";
  try {
    await document.startViewTransition(update).finished;
  } catch {
    // An interrupted transition still applied the update.
  } finally {
    delete document.documentElement.dataset.themeSwitch;
  }
}

async function hideToTray() {
  if (!core?.invoke) return;
  try {
    await core.invoke("window_hide");
  } catch (error) {
    state = { ...state, messages: [`Could not hide this window: ${nativeError(error)}`] };
    render();
  }
}

// Minimize sends MonHop to the tray; closing the window hides it there too.
async function runWindowAction(action) {
  if (action === "minimize") {
    await hideToTray();
    return;
  }
  const method = { maximize: "toggleMaximize", close: "close" }[action];
  const currentWindow = nativeWindow?.getCurrentWindow?.();
  if (!method || !currentWindow) return;
  try {
    await currentWindow[method]();
  } catch (error) {
    state = { ...state, messages: [`Window action did not finish: ${nativeError(error)}`] };
    render();
  }
}

function controlsBusy() {
  return state.busy || pairingPending || isBusyPairing(pairing) || isBusySharing(sharing);
}
