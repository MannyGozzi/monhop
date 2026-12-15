import assert from "node:assert/strict";
import test from "node:test";

import { groupedPlacement, placementOffset } from "./arrangement-model.mjs";
import {
  MAX_CROSSINGS,
  applySharingView,
  arrangementForSharing,
  arrangementResetTarget,
  beginPending,
  canApplySetup,
  canEditLayout,
  canLoadArrangement,
  canResetArrangement,
  canSaveArrangement,
  displayNoticeCopy,
  failPending,
  failSharingPoll,
  forgetThrough,
  failSavedList,
  initialSavedList,
  savedListEdit,
  savedListRead,
  savedListStale,
  settleSavedList,
  arrangedPeers,
  arrangementByName,
  arrangementsListed,
  arrangementsFor,
  isArrangement,
  isCurrentRead,
  groupFromView,
  hasAppliedCurrentLayout,
  hasAppliedLayout,
  displayUseChoices,
  hiddenDisplayIds,
  initialSharingState,
  initializeArrangement,
  isBusySharing,
  isConnected,
  isSessionActive,
  isEditingLayout,
  layoutForSave,
  layoutSignature,
  loadArrangement,
  normalizeArrangements,
  noticePresentation,
  normalizeDisplayNotice,
  normalizeSharingView,
  normalizeStoredLayout,
  releaseToShareCopy,
  resetArrangement,
  sameSharingView,
  setDisplayInUse,
  setMonitorSide,
  sharedMonitorChoices,
  shouldPollSharing,
  setArrangement,
  setArrangements,
  staleArrangements,
  storedLayoutTiles,
  settlePending,
  validateLayout,
  shownPeers,
  linkedMembers,
} from "./sharing-model.mjs";

const localId = "18446744073709551615";
const peerId = "18446744073709551614";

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
  localDisplays: [
    {
      id: localId,
      name: "Mac Built-in",
      origin: [0, 0],
      size: [1512, 982],
      scale: 2,
      primary: true,
    },
  ],
  peerDisplays: [
    {
      id: peerId,
      name: "Windows Desk",
      origin: [0, 0],
      size: [1920, 1080],
      scale: 1,
      primary: true,
    },
  ],
};

const offView = {
  ...connectedView,
  phase: "off",
  localDisplays: [],
  peerDisplays: [],
  message: "Not connected.",
};

function connected(patch = {}) {
  return applySharingView(initialSharingState(), { ...connectedView, ...patch });
}

function savedLayout() {
  return {
    links: [
      {
        fromDisplay: peerId,
        fromEdge: "right",
        fromSpan: [0, 1],
        toDisplay: localId,
        toEdge: "left",
        toSpan: [0, 1],
        hysteresis: 1,
      },
      {
        fromDisplay: localId,
        fromEdge: "left",
        fromSpan: [0, 1],
        toDisplay: peerId,
        toEdge: "right",
        toSpan: [0, 1],
        hysteresis: 1,
      },
    ],
  };
}

const groupsOf = (state) => arrangementForSharing(state).groups;
// Drops the peer computer's whole block at an offset from the local computer's block.
const place = (state, offset) => setArrangement(state, groupedPlacement(groupsOf(state), offset));
const offsetOf = (state) =>
  placementOffset(groupsOf(state), arrangementForSharing(state).placement);

test("each computer's link quality survives normalizing and anything malformed reads as unknown", () => {
  const peer = (patch) =>
    normalizeSharingView({ ...connectedView, peers: [{ fingerprint: "b".repeat(64), ...patch }] })
      .peers[0];
  assert.deepEqual(
    (({ linkQuality, linkUnsteadyMs }) => ({ linkQuality, linkUnsteadyMs }))(
      peer({ linkQuality: "degraded", linkUnsteadyMs: 2400 }),
    ),
    { linkQuality: "degraded", linkUnsteadyMs: 2400 },
  );
  assert.equal(peer({ linkQuality: "bad" }).linkQuality, "bad");
  assert.equal(peer({ linkQuality: "awful" }).linkQuality, null);
  assert.equal(peer({}).linkQuality, null);
  assert.equal(peer({ linkUnsteadyMs: -1 }).linkUnsteadyMs, 0);
  assert.equal(peer({ linkUnsteadyMs: 1.5 }).linkUnsteadyMs, 0);
  assert.equal(peer({ linkUnsteadyMs: "3000" }).linkUnsteadyMs, 0);
  assert.equal(peer({ linkHopping: true }).linkHopping, true);
  assert.equal(peer({ linkHopping: "true" }).linkHopping, false);
  assert.equal(peer({}).linkHopping, false);
});

test("the view names which computer is live and which one is in use, in one case", () => {
  const view = normalizeSharingView({
    ...connectedView,
    peerFingerprint: "B".repeat(64),
    active: "B".repeat(64),
    editing: true,
  });
  assert.equal(view.peerFingerprint, "b".repeat(64));
  assert.equal(view.active, "b".repeat(64));
  assert.equal(view.editing, true);
  const idle = normalizeSharingView(offView);
  assert.equal(idle.peerFingerprint, null);
  assert.equal(idle.active, null);
  assert.equal(idle.editing, false);
  assert.equal(normalizeSharingView({ ...offView, active: "short" }).active, null);
  assert.equal(normalizeSharingView({ garbage: true }).peerFingerprint, null);
  assert.equal(isEditingLayout(applySharingView(initialSharingState(), connectedView)), false);
  assert.equal(
    isEditingLayout(applySharingView(initialSharingState(), { ...connectedView, editing: true })),
    true,
  );
});

test("the setup revision is a canonical counter or nothing at all", () => {
  assert.equal(normalizeSharingView(offView).setupRevision, null);
  assert.equal(normalizeSharingView({ ...offView, setupRevision: "12" }).setupRevision, "12");
  // A malformed one only stops the computers from following it; the view is still read.
  const malformed = normalizeSharingView({ ...offView, setupRevision: 12 });
  assert.equal(malformed.recognized, true);
  assert.equal(malformed.setupRevision, null);
  assert.equal(normalizeSharingView({ garbage: true, setupRevision: "12" }).setupRevision, null);
  // It is part of the view, so a poll that only moved it still counts as a change.
  assert.equal(
    sameSharingView(
      normalizeSharingView({ ...offView, setupRevision: "12" }),
      normalizeSharingView({ ...offView, setupRevision: "13" }),
    ),
    false,
  );
});

test("native link views reject malformed IDs, coordinates, phases, and empty connected topologies", () => {
  for (const patch of [
    { localDisplays: [{ ...connectedView.localDisplays[0], id: "1e3" }] },
    { localDisplays: [{ ...connectedView.localDisplays[0], id: "01" }] },
    { localDisplays: [{ ...connectedView.localDisplays[0], id: "18446744073709551616" }] },
    { peerDisplays: [{ ...connectedView.peerDisplays[0], origin: [0, Infinity] }] },
    { peerDisplays: [{ ...connectedView.peerDisplays[0], size: [0, 1080] }] },
    { revision: "revision-42" },
    { revision: "18446744073709551616" },
    { peerDisplays: [{ ...connectedView.peerDisplays[0], id: localId }] },
    { phase: "ready" },
    { phase: "connected", localDisplays: [] },
    { busy: "yes" },
  ]) {
    assert.equal(normalizeSharingView({ ...connectedView, ...patch }).recognized, false);
  }
  const view = normalizeSharingView({
    ...connectedView,
    sync: { state: "weird" },
    link: { attempt: -1 },
  });
  assert.equal(view.recognized, true);
  assert.equal(view.sync.state, "idle");
  assert.equal(view.link.attempt, 0);
  assert.equal(normalizeSharingView(offView).recognized, true);
});

test("control names which directions are allowed and preserves the backend sync window", () => {
  const view = normalizeSharingView({
    ...offView,
    phase: "sharing",
    sharingActive: true,
    control: { localToPeer: true, peerToLocal: false, syncing: true },
  });
  assert.equal(view.recognized, true);
  assert.deepEqual(view.control, { localToPeer: true, peerToLocal: false, syncing: true });
  const bothOff = normalizeSharingView({
    ...offView,
    control: { localToPeer: false, peerToLocal: false, syncing: false },
  });
  assert.equal(bothOff.control, null);
  const malformed = normalizeSharingView({
    ...offView,
    control: { localToPeer: "yes", peerToLocal: true, syncing: false },
  });
  assert.equal(malformed.control, null);
  // No active record yet: control is null, not a guess.
  assert.equal(normalizeSharingView(offView).control, null);
  assert.equal(normalizeSharingView(connectedView).control, null);
  assert.deepEqual(
    normalizeSharingView({ ...offView, control: { localToPeer: true, peerToLocal: true } }).control,
    { localToPeer: true, peerToLocal: true, syncing: false },
  );
});

test("the display notice normalizes to a known kind or drops to null", () => {
  assert.deepEqual(normalizeDisplayNotice({ kind: "waiting" }), { kind: "waiting" });
  assert.deepEqual(normalizeDisplayNotice({ kind: "continued" }), { kind: "continued" });
  assert.deepEqual(normalizeDisplayNotice({ kind: "updating" }), { kind: "updating" });
  assert.deepEqual(normalizeDisplayNotice({ kind: "peerDeciding" }), { kind: "peerDeciding" });
  for (const value of [null, undefined, {}, { kind: "confused" }, "waiting", 1, []])
    assert.equal(normalizeDisplayNotice(value), null);
  assert.equal(normalizeSharingView(connectedView).displayNotice, null);
  assert.deepEqual(
    normalizeSharingView({ ...connectedView, displayNotice: { kind: "waiting" } }).displayNotice,
    { kind: "waiting" },
  );
  assert.equal(
    normalizeSharingView({ ...connectedView, displayNotice: { kind: "nope" } }).displayNotice,
    null,
  );
  const notified = applySharingView(initialSharingState(), {
    ...connectedView,
    displayNotice: { kind: "continued" },
  });
  assert.deepEqual(notified.view.displayNotice, { kind: "continued" });
});

test("a display change the user must settle gets the banner; one MonHop is settling gets a line", () => {
  assert.equal(noticePresentation("waiting"), "banner");
  assert.equal(noticePresentation("continued"), "banner");
  assert.equal(noticePresentation("updating"), "inline");
  assert.equal(noticePresentation("peerDeciding"), "inline");
  assert.equal(noticePresentation("bogus"), null);

  const waiting = displayNoticeCopy("waiting", "Office Windows PC");
  assert.equal(waiting.presentation, "banner");
  assert.equal(waiting.title, "Your displays changed");
  assert.equal(waiting.body, "No saved arrangement fits. Arrange the displays to start sharing.");
  assert.equal(waiting.primaryLabel, "Arrange displays");
  assert.equal(waiting.secondaryLabel, "Dismiss");

  const continued = displayNoticeCopy("continued", "Office Windows PC");
  assert.equal(continued.presentation, "banner");
  assert.equal(continued.title, "Your displays changed");
  assert.equal(
    continued.body,
    "Sharing continues with an arrangement adapted to them. Arrange the displays if you want something different.",
  );
  assert.equal(continued.primaryLabel, "Arrange displays");
  assert.equal(continued.secondaryLabel, "Keep going");

  const updating = displayNoticeCopy("updating", "Office Windows PC");
  assert.equal(updating.presentation, "inline");
  assert.equal(updating.body, "Updating the arrangement…");
  assert.equal(updating.title, null);
  assert.equal(updating.primaryLabel, null);
  assert.equal(updating.secondaryLabel, null);

  const peerDeciding = displayNoticeCopy("peerDeciding", "Office Windows PC");
  assert.equal(peerDeciding.presentation, "inline");
  assert.equal(peerDeciding.body, "Office Windows PC is choosing the arrangement.");
  assert.equal(peerDeciding.primaryLabel, null);

  assert.equal(displayNoticeCopy("bogus", "Office Windows PC"), null);
});

test("a press held since sharing started is named so the user knows what to release", () => {
  assert.equal(releaseToShareCopy([]), "");
  assert.equal(releaseToShareCopy(undefined), "");
  assert.equal(releaseToShareCopy(["Left Arrow"]), "Release Left Arrow on this computer to share.");
  assert.equal(
    releaseToShareCopy(["Left Arrow", "Left Shift"]),
    "Release Left Arrow and Left Shift on this computer to share.",
  );
  assert.equal(
    releaseToShareCopy(["the middle mouse button"]),
    "Release the middle mouse button on this computer to share.",
  );
  assert.equal(
    releaseToShareCopy(["Left Shift", "A", "the left mouse button"]),
    "Release Left Shift, A and the left mouse button on this computer to share.",
  );
});

test("the view carries the held names it was sent and drops damaged ones", () => {
  const sharing = { ...offView, phase: "sharing", sharingActive: true };
  assert.deepEqual(normalizeSharingView(sharing).blockingPresses, []);
  assert.deepEqual(
    normalizeSharingView({ ...sharing, blockingPresses: ["Left Arrow", 7, "", "x".repeat(65)] })
      .blockingPresses,
    ["Left Arrow"],
  );
  assert.deepEqual(
    normalizeSharingView({ ...sharing, blockingPresses: "Left Arrow" }).blockingPresses,
    [],
  );
  assert.deepEqual(
    normalizeSharingView({ garbage: true, blockingPresses: ["Left Arrow"] }).blockingPresses,
    [],
  );
  // A press released since the last poll is a change worth drawing.
  assert.equal(
    sameSharingView(
      normalizeSharingView({ ...sharing, blockingPresses: ["Left Arrow"] }),
      normalizeSharingView(sharing),
    ),
    false,
  );
});

test("the link phases decide what the user can do", () => {
  let state = initialSharingState();
  assert.equal(canEditLayout(state, "en0"), true);
  assert.equal(canEditLayout(state, ""), false);
  state = beginPending(state, "edit");
  assert.equal(canEditLayout(state, "en0"), false);
  assert.equal(isBusySharing(state), true);
  state = applySharingView(settlePending(state, state.generation), {
    ...offView,
    phase: "connecting",
    link: { attempt: 2, since: "" },
  });
  assert.equal(isSessionActive(state), true);
  assert.equal(isConnected(state), false);
  // A dialing link is the supervisor's; the editor may open on it (the backend adopts the link).
  assert.equal(canEditLayout(state, "en0"), true);
  assert.equal(isBusySharing(state), false);
  state = applySharingView(state, connectedView);
  assert.equal(isConnected(state), true);
  state = applySharingView(state, {
    ...connectedView,
    phase: "reconnecting",
    localDisplays: [],
    peerDisplays: [],
  });
  assert.equal(isSessionActive(state), true);
  assert.equal(isConnected(state), false);
  state = applySharingView(state, offView);
  assert.equal(isSessionActive(state), false);
  assert.equal(canEditLayout(state, "en0"), true);
});

test("late or failed replies never overwrite a newer command", () => {
  let state = beginPending(initialSharingState(), "edit");
  const stale = state.generation;
  state = beginPending(state, "active");
  assert.equal(settlePending(state, stale), state);
  assert.equal(failPending(state, stale, "old failure"), state);
  state = failPending(state, state.generation, "That did not finish.");
  assert.equal(state.pending, null);
  assert.equal(state.message, "That did not finish.");
});

test("an unrecognized reply marks the connection unknown and reports it plainly", () => {
  let state = connected();
  state = applySharingView(state, { garbage: true });
  assert.equal(state.view.phase, "unknown");
  assert.equal(shouldPollSharing(state), true);
  assert.match(state.pollMessage, /not recognized/i);
  // The next real reply clears what the unreadable one reported.
  assert.equal(applySharingView(state, connectedView).pollMessage, "");
});

test("polling the same applied layout keeps the local draft", () => {
  let state = initializeArrangement(connected());
  const appliedView = {
    ...connectedView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: layoutForSave(state),
  };
  state = applySharingView(state, appliedView);
  state = place(state, [1512, 300]);
  const edited = state.layout;
  state = applySharingView(state, appliedView);
  assert.deepEqual(state.layout, edited);
});

test("every seam emits forward and reverse links", () => {
  const state = initializeArrangement(connected());
  const result = validateLayout(state);
  assert.equal(result.ok, true);
  assert.equal(result.layout.source, undefined);
  assert.deepEqual(
    result.layout.links.map((link) => [
      link.fromDisplay,
      link.fromEdge,
      link.toDisplay,
      link.toEdge,
      link.hysteresis,
    ]),
    [
      [localId, "right", peerId, "left", 1],
      [peerId, "left", localId, "right", 1],
    ],
  );
  assert.deepEqual(result.layout.links[0].fromSpan, [0, 1]);
  assert.deepEqual(result.layout.links[0].toSpan, [49 / 1080, 1031 / 1080]);
  assert.deepEqual(result.layout.links[1].fromSpan, [49 / 1080, 1031 / 1080]);
  assert.deepEqual(result.layout.links[1].toSpan, [0, 1]);
});

test("layouts reject duplicate directed edges, foreign displays, identical IDs, and too many crossings", () => {
  const state = connected();
  const crossing = {
    id: "one",
    fromDisplay: localId,
    fromEdge: "right",
    toDisplay: peerId,
    toEdge: "left",
  };
  for (const layout of [
    { crossings: [crossing, { ...crossing, id: "two" }] },
    { crossings: [{ ...crossing, fromDisplay: "999" }] },
    { crossings: [{ ...crossing, toDisplay: localId }] },
    {
      crossings: Array.from({ length: MAX_CROSSINGS + 1 }, (_, index) => ({
        ...crossing,
        id: String(index),
      })),
    },
  ]) {
    assert.equal(validateLayout(state, layout).ok, false);
  }
  assert.equal(validateLayout(applySharingView(state, offView)).ok, false);
});

test("a crossing on the peer's own native seam is rejected", () => {
  const lg = { id: "301", name: "LG", origin: [0, 0], size: [2560, 1440], scale: 1, primary: true };
  const dell = {
    id: "302",
    name: "Dell",
    origin: [-2560, 213],
    size: [2560, 1440],
    scale: 1,
    primary: false,
  };
  const mac = { ...connectedView.localDisplays[0], monitor: "10ac-d0e5-30305455" };
  const layout = {
    crossings: [
      { id: "one", fromDisplay: mac.id, fromEdge: "right", toDisplay: lg.id, toEdge: "left" },
    ],
  };
  const blocked = validateLayout(
    connected({ peerDisplays: [lg, dell], localDisplays: [mac] }),
    layout,
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /left edge of LG already leads to Dell/);
  // Marking the two as the same physical monitor removes the peer's own seam entirely.
  const shared = connected({
    peerDisplays: [lg, { ...dell, monitor: mac.monitor }],
    localDisplays: [mac],
  });
  assert.equal(validateLayout(shared, layout).ok, true);
});

test("a crossing on the local computer's own native seam is rejected too", () => {
  // The Mac's own OS stacks these two displays: the top one directly above the bottom one, touching.
  const macTop = {
    id: "401",
    name: "Mac Top",
    origin: [0, 0],
    size: [1512, 982],
    scale: 2,
    primary: true,
  };
  const macBottom = {
    id: "402",
    name: "Mac Bottom",
    origin: [0, 982],
    size: [1512, 982],
    scale: 2,
    primary: false,
  };
  const layout = {
    crossings: [
      {
        id: "one",
        fromDisplay: macBottom.id,
        fromEdge: "top",
        toDisplay: peerId,
        toEdge: "bottom",
      },
    ],
  };
  const blocked = validateLayout(connected({ localDisplays: [macTop, macBottom] }), layout);
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /top edge of Mac Bottom already leads to Mac Top/);
});

test("apply needs a connected link and no sync in flight", () => {
  let state = initializeArrangement(connected());
  assert.equal(canApplySetup(state), true);
  assert.equal(
    canApplySetup(
      applySharingView(state, { ...connectedView, sync: { state: "sending", message: "" } }),
    ),
    false,
  );
  assert.equal(canApplySetup(beginPending(state, "apply")), false);
  assert.equal(canApplySetup(applySharingView(state, { ...connectedView, busy: true })), false);
});

test("an applied sync becomes the current layout and stays applied until it changes", () => {
  let state = initializeArrangement(connected());
  const native = layoutForSave(state);
  state = applySharingView(state, {
    ...connectedView,
    sync: { state: "applied", message: "Layout applied on both computers." },
    synchronizedLayout: native,
  });
  assert.equal(hasAppliedCurrentLayout(state), true);
  assert.equal(layoutSignature(layoutForSave(state)), layoutSignature(native));
  state = place(state, [1512, 300]);
  assert.equal(hasAppliedCurrentLayout(state), false);
});

test("a rejected sync leaves the draft untouched", () => {
  let state = initializeArrangement(connected());
  const draft = state.layout;
  state = applySharingView(state, {
    ...connectedView,
    sync: { state: "rejected", message: "The displays changed. Arrange again." },
  });
  assert.deepEqual(state.layout, draft);
  assert.equal(hasAppliedCurrentLayout(state), false);
  // The rejection belongs to the sync it describes; the alert channel is for what only the UI knows.
  assert.equal(state.view.sync.message, "The displays changed. Arrange again.");
  assert.equal(state.message, "");
});

test("a topology change invalidates a draft that no longer fits and asks to arrange again", () => {
  let state = initializeArrangement(connected());
  state = applySharingView(state, {
    ...connectedView,
    revision: "43",
    peerDisplays: [{ ...connectedView.peerDisplays[0], id: "77" }],
  });
  assert.equal(state.layout.crossings.length, 0);
  assert.match(state.message, /displays changed/i);
  let same = initializeArrangement(connected());
  same = applySharingView(same, { ...connectedView, revision: "43" });
  assert.equal(same.layout.crossings.length, 1);
});

test("losing the link keeps the draft but nothing can be applied until it returns", () => {
  let state = initializeArrangement(connected());
  state = applySharingView(state, offView);
  assert.equal(state.layout.crossings.length, 1);
  assert.equal(canApplySetup(state), false);
  assert.equal(layoutForSave(state), null);
  // Dialing again shows no displays yet, which must not read as a draft that no longer fits.
  state = applySharingView(state, {
    ...offView,
    phase: "connecting",
    link: { attempt: 1, since: "" },
  });
  assert.equal(state.layout.crossings.length, 1);
  state = applySharingView(state, connectedView);
  assert.equal(state.layout.crossings.length, 1);
  assert.equal(validateLayout(state).ok, true);
});

test("an applied layout carries only links and positions, no source display and no mode, and restores the exact pose", () => {
  let state = initializeArrangement(connected());
  assert.equal(arrangementForSharing(state).connected, true);
  state = place(state, [1512, 0]);
  const placement = arrangementForSharing(state).placement;
  assert.equal(canApplySetup(state), true);
  const native = layoutForSave(state);
  assert.deepEqual(Object.keys(native).toSorted(), ["arrangement", "links"]);
  assert.deepEqual(Object.keys(native.arrangement).toSorted(), ["hidden", "positions"]);
  assert.deepEqual(native.links[0].toSpan, [0, 982 / 1080]);
  assert.deepEqual(native.arrangement, {
    positions: [
      { display: peerId, x: 1512, y: 0 },
      { display: localId, x: 0, y: 0 },
    ],
    hidden: [],
  });
  // The other computer applies the same layout: its editor shows the identical picture.
  let peer = connected();
  peer = applySharingView(peer, {
    ...connectedView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: native,
  });
  assert.deepEqual(arrangementForSharing(peer).placement, placement);
  assert.equal(hasAppliedCurrentLayout(peer), true);
  state = place(state, [1517, 0]);
  assert.deepEqual(offsetOf(state), [1512, 0]);
  assert.equal(arrangementForSharing(state).connected, true);
});

test("named arrangements list only well-formed entries and load only while they still fit", () => {
  let state = place(initializeArrangement(connected()), [1512, 300]);
  const native = layoutForSave(state);
  const listed = normalizeArrangements([
    { name: "  Desk  ", crossings: 1, layout: native },
    { name: "Desk", crossings: 1, layout: native },
    { name: "Couch", crossings: 2, layout: null },
    { name: "", crossings: 1, layout: native },
    { name: "x".repeat(65), crossings: 1, layout: native },
  ]);
  assert.deepEqual(
    listed.map((entry) => [entry.name, entry.crossings, Boolean(entry.layout)]),
    [
      ["Desk", 1, true],
      ["Couch", 2, false],
    ],
  );
  assert.deepEqual(normalizeArrangements("nope"), []);
  state = setArrangements(place(state, [1512, 49]), listed);
  assert.equal(canLoadArrangement(state, "Desk"), true);
  assert.equal(canLoadArrangement(state, "Couch"), false);
  assert.equal(canLoadArrangement(state, "Nope"), false);
  const loaded = loadArrangement(state, "Desk");
  assert.deepEqual(offsetOf(loaded), [1512, 300]);
  assert.equal(loaded.message, "");
  assert.equal(canSaveArrangement(state, "Desk"), true);
  assert.equal(canSaveArrangement(state, "   "), false);
  assert.equal(canSaveArrangement(applySharingView(state, offView), "Desk"), false);
  assert.deepEqual(applySharingView(state, offView).arrangements, []);
});

test("a stored layout previews as the boxes loading it would draw, and not once it no longer places", () => {
  const state = place(initializeArrangement(connected()), [1512, 300]);
  const native = layoutForSave(state);
  const drawn = arrangementForSharing(state).tiles;
  assert.deepEqual(
    storedLayoutTiles(place(state, [1512, 49]), native),
    drawn.map(({ id, group, x, y, width, height }) => ({ id, group, x, y, width, height })),
  );
  assert.equal(storedLayoutTiles(state, null), null);
  assert.equal(storedLayoutTiles(applySharingView(state, offView), native), null);
});

test("an arrangement is automatic only when the native reply says so exactly", () => {
  const native = layoutForSave(place(initializeArrangement(connected()), [1512, 300]));
  const [remembered, named, defaulted] = normalizeArrangements([
    { name: "Desk", crossings: 1, layout: native, automatic: true },
    { name: "Couch", crossings: 2, layout: native, automatic: false },
    { name: "Loft", crossings: 2, layout: native, automatic: "yes" },
  ]);
  assert.equal(remembered.automatic, true);
  assert.equal(named.automatic, false);
  assert.equal(defaulted.automatic, false);
});

test("an arrangement fits only when the native reply says so exactly", () => {
  const native = layoutForSave(place(initializeArrangement(connected()), [1512, 300]));
  const [fits, doesNotFit, defaulted] = normalizeArrangements([
    { name: "Desk", crossings: 1, layout: native, fits: true },
    { name: "Couch", crossings: 2, layout: null, fits: false },
    { name: "Loft", crossings: 2, layout: null },
  ]);
  assert.equal(fits.fits, true);
  assert.equal(doesNotFit.fits, false);
  assert.equal(defaulted.fits, false);
});

test("stored layouts carry their arrangement only when it is well-formed", () => {
  const layout = savedLayout();
  assert.equal(normalizeStoredLayout(layout).arrangement, undefined);
  const positions = [
    { display: peerId, x: 0, y: 0 },
    { display: localId, x: 1512, y: 0.5 },
  ];
  assert.deepEqual(normalizeStoredLayout({ ...layout, arrangement: { positions } }).arrangement, {
    positions,
  });
  assert.deepEqual(
    normalizeStoredLayout({ ...layout, arrangement: { positions, hidden: ["7"] } }).arrangement,
    { positions, hidden: ["7"] },
  );
  for (const arrangement of [
    { positions, hidden: [peerId] },
    { positions, hidden: ["7", "7"] },
    { positions, hidden: "none" },
    { positions: [...positions, { display: peerId, x: 1, y: 1 }] },
    { positions: [{ display: "01", x: 0, y: 0 }] },
    { positions: [{ display: peerId, x: Infinity, y: 0 }] },
    { positions: "everywhere" },
  ]) {
    assert.equal(normalizeStoredLayout({ ...layout, arrangement }), null);
  }
});

test("two partial contacts may share an edge endpoint but not overlap their interiors", () => {
  let state = connected({
    localDisplays: [
      { ...connectedView.localDisplays[0], size: [100, 100] },
      {
        ...connectedView.localDisplays[0],
        id: "77",
        origin: [0, 100],
        size: [100, 100],
        primary: false,
      },
    ],
    peerDisplays: [{ ...connectedView.peerDisplays[0], size: [100, 200] }],
  });
  state = place(initializeArrangement(state), [100, 0]);
  assert.equal(validateLayout(state).ok, true);
  assert.equal(layoutForSave(state).links.length, 4);
  assert.deepEqual(
    layoutForSave(state)
      .links.filter((l) => l.fromDisplay === peerId)
      .map((l) => l.fromSpan),
    [
      [0, 0.5],
      [0.5, 1],
    ],
  );
  const tampered = structuredClone(state);
  tampered.layout.crossings[1].fromSpan = [0.4, 1];
  assert.equal(validateLayout(tampered).ok, false);
  const off = applySharingView(state, offView);
  assert.equal(place(off, [100, 0]), off);
});

test("a running sharing session leaves the screen usable and still accepts a new setup link", () => {
  const live = applySharingView(initialSharingState(), {
    ...offView,
    phase: "sharing",
    sharingActive: true,
  });
  assert.equal(isSessionActive(live), true);
  assert.equal(isBusySharing(live), false);
  // Opening the editor stops the session natively, so changing a layout never needs it paused first.
  assert.equal(canEditLayout(live, "en0"), true);
  const starting = applySharingView(live, {
    ...offView,
    phase: "starting",
    link: { attempt: 3, since: "" },
    message: "Reaching the other computer.",
  });
  // The supervisor dials by itself, so a dialing session never freezes the rest of the screen.
  assert.equal(isBusySharing(starting), false);
  assert.equal(canEditLayout(starting, "en0"), true);
  const linking = applySharingView(live, { ...offView, phase: "connecting", busy: true });
  assert.equal(isBusySharing(linking), false);
  assert.equal(canEditLayout(linking, "en0"), true);
  const stopping = applySharingView(live, { ...offView, phase: "stopping", busy: true });
  assert.equal(isBusySharing(stopping), true);
  assert.equal(canEditLayout(stopping, "en0"), false);
});

test("status polling follows the computer in use, not the screen", () => {
  assert.equal(shouldPollSharing(initialSharingState()), false);
  const off = applySharingView(initialSharingState(), offView);
  assert.equal(shouldPollSharing(off), false);
  // The computer list learns of a new pairing before the sharing view is read again.
  assert.equal(shouldPollSharing(off, "b".repeat(64)), true);
  assert.equal(
    shouldPollSharing(applySharingView(off, { ...offView, active: "b".repeat(64) })),
    true,
  );
  assert.equal(shouldPollSharing(applySharingView(off, { ...offView, phase: "starting" })), true);
  assert.equal(shouldPollSharing(applySharingView(off, { garbage: true })), true);
  // Nothing in use and nothing running: an error is the last word until the user acts.
  assert.equal(
    shouldPollSharing(
      applySharingView(off, { ...offView, phase: "error", message: "It stopped." }),
    ),
    false,
  );
});

test("the applied receipt outlives the link that carried it and a later edit clears it", () => {
  let state = initializeArrangement(connected());
  assert.equal(hasAppliedLayout(state), false);
  state = applySharingView(state, {
    ...connectedView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: layoutForSave(state),
  });
  assert.equal(hasAppliedLayout(state), true);
  // Applying starts sharing and closes the link; the success state has to remain on screen.
  const shared = applySharingView(state, {
    ...offView,
    phase: "sharing",
    sharingActive: true,
  });
  assert.equal(hasAppliedLayout(shared), true);
  assert.equal(hasAppliedLayout(place(state, [1512, 300])), false);
  const reconnected = applySharingView(shared, connectedView);
  assert.equal(reconnected.syncApplied, false);
  assert.equal(hasAppliedLayout(reconnected), false);
});

test("the applied receipt survives the link closing itself, even if no poll saw it connected", () => {
  const state = initializeArrangement(connected());
  const appliedSync = {
    state: "applied",
    message: "Layout applied on both computers. Sharing is on.",
  };
  const stopping = applySharingView(state, {
    ...offView,
    phase: "stopping",
    busy: true,
    sync: appliedSync,
  });
  assert.equal(stopping.syncApplied, true);
  assert.equal(hasAppliedLayout(stopping), true);
  const off = applySharingView(stopping, { ...offView, phase: "off", sync: appliedSync });
  assert.equal(hasAppliedLayout(off), true);
  // The supervisor takes over: still applied, and still not an error.
  assert.equal(
    hasAppliedLayout(
      applySharingView(off, {
        ...offView,
        phase: "starting",
        message: "Connecting to the other computer for sharing.",
      }),
    ),
    true,
  );
});

test("an overlapping drop snaps to a touching one, and an unusable drop is never stored", () => {
  let state = initializeArrangement(connected());
  // The requested offset overlaps the local group; it snaps to the nearest offset that only touches.
  const resolved = place(state, [960, 100]);
  assert.notEqual(resolved, state);
  const geometry = arrangementForSharing(resolved);
  assert.equal(geometry.valid, true);
  assert.equal(geometry.connected, true);
  assert.deepEqual(offsetOf(resolved), [1512, 100]);
  assert.equal(validateLayout(resolved).ok, true);
  assert.equal(place(state, [NaN, 0]), state);
  assert.equal(place(state, [Infinity, 0]), state);
  // A placement missing one computer's positions is not a placement at all.
  assert.equal(setArrangement(state, { positions: { [peerId]: [0, 0] } }), state);
});

test("reset goes back to the applied arrangement, and is unavailable while nothing differs", () => {
  let state = initializeArrangement(connected());
  assert.equal(arrangementResetTarget(state).origin, "default");
  assert.equal(canResetArrangement(state), false);
  state = place(state, [1512, 300]);
  assert.equal(canResetArrangement(state), true);
  assert.deepEqual(
    placementOffset(groupsOf(state), arrangementResetTarget(state).placement),
    [1512, -49],
  );
  state = setArrangement(state, arrangementResetTarget(state).placement);
  assert.equal(canResetArrangement(state), false);

  state = place(state, [1512, 300]);
  state = applySharingView(state, {
    ...connectedView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: layoutForSave(state),
  });
  assert.equal(canResetArrangement(state), false);
  state = place(state, [1512, 0]);
  const target = arrangementResetTarget(state);
  assert.equal(target.origin, "applied");
  assert.deepEqual(placementOffset(groupsOf(state), target.placement), [1512, 300]);
  assert.equal(canResetArrangement(state), true);
  assert.deepEqual(offsetOf(setArrangement(state, target.placement)), [1512, 300]);
});

const sharedKey = "10ac-4123-0000abcd";
const macTwin = {
  id: "77",
  name: "Desk Monitor",
  origin: [1512, 0],
  size: [2560, 1440],
  scale: 1,
  primary: false,
  monitor: sharedKey,
};
const windowsTwin = {
  id: "88",
  name: "Desk Monitor",
  origin: [1920, 0],
  size: [2560, 1440],
  scale: 1,
  primary: false,
  monitor: sharedKey,
};
const twinView = {
  localDisplays: [connectedView.localDisplays[0], macTwin],
  peerDisplays: [connectedView.peerDisplays[0], windowsTwin],
};

test("a monitor cabled to both computers is arranged once and either computer can be marked as showing on it", () => {
  let state = initializeArrangement(connected(twinView));
  // This computer keeps its own copy by default; the peer's copy leaves the picture.
  assert.deepEqual(hiddenDisplayIds(state), ["88"]);
  assert.deepEqual(sharedMonitorChoices(state), [
    {
      monitor: sharedKey,
      name: "Desk Monitor",
      side: "local",
      canSwap: true,
      cabled: ["local", "peer"],
      available: ["local", "peer"],
    },
  ]);
  assert.equal(arrangementForSharing(state).connected, true);
  const native = layoutForSave(state);
  assert.deepEqual(native.arrangement.hidden, ["88"]);
  assert.ok(native.links.every((link) => link.fromDisplay !== "88" && link.toDisplay !== "88"));
  // Mark the peer as the computer showing on it: the tile changes sides and stays connected.
  const marked = setMonitorSide(state, sharedKey, "peer");
  assert.deepEqual(hiddenDisplayIds(marked), ["77"]);
  assert.deepEqual(sharedMonitorChoices(marked), [
    {
      monitor: sharedKey,
      name: "Desk Monitor",
      side: "peer",
      canSwap: true,
      cabled: ["local", "peer"],
      available: ["local", "peer"],
    },
  ]);
  assert.equal(arrangementForSharing(marked).connected, true);
  assert.equal(setMonitorSide(marked, sharedKey, "peer"), marked);
  assert.equal(setMonitorSide(marked, "0000-0000-00000000", "local"), marked);
  // The other computer adopts the applied layout with the same copy hidden.
  const appliedLayout = layoutForSave(marked);
  assert.deepEqual(appliedLayout.arrangement.hidden, ["77"]);
  let peer = applySharingView(connected(twinView), {
    ...connectedView,
    ...twinView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: appliedLayout,
  });
  assert.deepEqual(hiddenDisplayIds(peer), ["77"]);
  assert.equal(hasAppliedCurrentLayout(peer), true);
  // Reset goes back to the applied picture, including which computer shows on the monitor.
  const flipped = setMonitorSide(peer, sharedKey, "local");
  assert.deepEqual(hiddenDisplayIds(flipped), ["88"]);
  assert.equal(hasAppliedCurrentLayout(flipped), false);
  assert.equal(canResetArrangement(flipped), true);
  const reset = resetArrangement(flipped);
  assert.deepEqual(hiddenDisplayIds(reset), ["77"]);
  assert.equal(hasAppliedCurrentLayout(reset), true);
  assert.equal(canResetArrangement(reset), false);
});

test("a stored layout showing both inputs of one monitor offers the choice of which computer it shows", () => {
  // The same Dell reports one product code on the Mac's HDMI input and another on the PC's DisplayPort.
  const dellView = {
    localDisplays: [connectedView.localDisplays[0], { ...macTwin, monitor: "10ac-d0e5-30305455" }],
    peerDisplays: [
      connectedView.peerDisplays[0],
      { ...windowsTwin, monitor: "10ac-d0e6-30305455" },
    ],
  };
  const fresh = initializeArrangement(connected(dellView));
  assert.deepEqual(hiddenDisplayIds(fresh), ["88"]);
  // A layout applied while the two inputs looked like two monitors kept both in the picture.
  const both = setDisplayInUse(fresh, "88", true);
  const stored = applySharingView(connected(dellView), {
    ...connectedView,
    ...dellView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: layoutForSave(both),
  });
  assert.deepEqual(hiddenDisplayIds(stored), []);
  assert.deepEqual(sharedMonitorChoices(stored), [
    {
      monitor: "10ac-d0e5-30305455",
      name: "Desk Monitor",
      side: null,
      canSwap: true,
      cabled: ["local", "peer"],
      available: ["local", "peer"],
    },
  ]);
  const onMac = setMonitorSide(stored, "10ac-d0e5-30305455", "local");
  assert.deepEqual(hiddenDisplayIds(onMac), ["88"]);
  assert.equal(arrangementForSharing(onMac).connected, true);
  assert.ok(
    layoutForSave(onMac).links.every(
      (link) => link.fromDisplay !== "88" && link.toDisplay !== "88",
    ),
  );
});

test("a computer with only the shared monitor cannot give it away", () => {
  const lone = { ...windowsTwin, primary: true };
  let state = initializeArrangement(
    connected({ localDisplays: twinView.localDisplays, peerDisplays: [lone] }),
  );
  assert.deepEqual(hiddenDisplayIds(state), ["77"]);
  assert.deepEqual(sharedMonitorChoices(state), [
    {
      monitor: sharedKey,
      name: "Desk Monitor",
      side: "peer",
      canSwap: false,
      cabled: ["local", "peer"],
      available: ["peer"],
    },
  ]);
  const refused = setMonitorSide(state, sharedKey, "local");
  assert.deepEqual(hiddenDisplayIds(refused), ["77"]);
  assert.match(refused.message, /only display/);
});

test("any display can be marked not in use, and the last one a computer has stays", () => {
  let state = initializeArrangement(connected(twinView));
  assert.deepEqual(hiddenDisplayIds(state), ["88"]);
  const choice = (id, side, patch) => ({
    id,
    side,
    name: id === peerId ? "Windows Desk" : id === localId ? "Mac Built-in" : "Desk Monitor",
    size: id === peerId ? [1920, 1080] : id === localId ? [1512, 982] : [2560, 1440],
    primary: id === peerId || id === localId,
    cabledToBoth: id === "77" || id === "88",
    inUse: true,
    canLeave: true,
    ...patch,
  });
  assert.deepEqual(displayUseChoices(state), {
    local: [choice(localId, "local"), choice("77", "local")],
    peer: [choice(peerId, "peer", { canLeave: false }), choice("88", "peer", { inUse: false })],
  });
  // Both copies of the shared monitor can be in use at once; the picture stays connected.
  const both = setDisplayInUse(state, "88", true);
  assert.deepEqual(hiddenDisplayIds(both), []);
  assert.equal(arrangementForSharing(both).connected, true);
  // With both copies showing no computer is chosen, and choosing one takes the other copy out.
  assert.deepEqual(sharedMonitorChoices(both), [
    {
      monitor: sharedKey,
      name: "Desk Monitor",
      side: null,
      canSwap: true,
      cabled: ["local", "peer"],
      available: ["local", "peer"],
    },
  ]);
  assert.deepEqual(layoutForSave(both).arrangement.hidden, []);
  assert.deepEqual(hiddenDisplayIds(setMonitorSide(both, sharedKey, "peer")), ["77"]);
  assert.deepEqual(hiddenDisplayIds(setMonitorSide(both, sharedKey, "local")), ["88"]);
  // Turning the peer's own display off while both shared copies show still protects its last one.
  const noPeerMain = setDisplayInUse(both, peerId, false);
  assert.deepEqual(hiddenDisplayIds(noPeerMain), [peerId]);
  assert.equal(arrangementForSharing(noPeerMain).connected, true);
  const refusedPeer = setDisplayInUse(noPeerMain, "88", false);
  assert.deepEqual(hiddenDisplayIds(refusedPeer), [peerId]);
  assert.match(refusedPeer.message, /only display/);
  // The same protection holds for the local computer, whichever display was hidden first.
  const hideTwin = setDisplayInUse(state, "77", false);
  assert.deepEqual(hiddenDisplayIds(hideTwin), ["77", "88"]);
  const refusedLocal = setDisplayInUse(hideTwin, localId, false);
  assert.deepEqual(hiddenDisplayIds(refusedLocal), ["77", "88"]);
  assert.match(refusedLocal.message, /only display/);
  // Nothing changes for a mark that already holds or a display nobody reports.
  assert.equal(setDisplayInUse(state, "88", false), state);
  assert.equal(setDisplayInUse(state, "77", true), state);
  assert.equal(setDisplayInUse(state, "9", false), state);
  // The other computer adopts an applied layout that shows every display, and reset keeps it that way.
  const everyDisplay = layoutForSave(both);
  const peer = applySharingView(connected(twinView), {
    ...connectedView,
    ...twinView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: everyDisplay,
  });
  assert.deepEqual(hiddenDisplayIds(peer), []);
  assert.equal(hasAppliedCurrentLayout(peer), true);
  const hiddenAgain = setDisplayInUse(peer, "88", false);
  assert.deepEqual(hiddenDisplayIds(hiddenAgain), ["88"]);
  assert.equal(canResetArrangement(hiddenAgain), true);
  assert.deepEqual(hiddenDisplayIds(resetArrangement(hiddenAgain)), []);
});

test("sameSharingView compares nested arrays and null fields structurally, not by reference", () => {
  const a = normalizeSharingView(connectedView);
  const b = normalizeSharingView({
    ...connectedView,
    localDisplays: [...connectedView.localDisplays],
  });
  assert.notEqual(a, b);
  assert.equal(sameSharingView(a, b), true);
  assert.equal(sameSharingView(a, a), true);
  // offView carries a null control and empty display arrays where connectedView has neither.
  const off = normalizeSharingView(offView);
  assert.equal(off.control, null);
  assert.equal(sameSharingView(a, off), false);
  // A change buried inside a nested display array is still detected.
  const movedDisplay = normalizeSharingView({
    ...connectedView,
    localDisplays: [{ ...connectedView.localDisplays[0], origin: [10, 0] }],
  });
  assert.equal(sameSharingView(a, movedDisplay), false);
  // A field present on one side only (shape drift) is never mistaken for equal.
  assert.equal(sameSharingView({ x: 1 }, { x: 1, y: null }), false);
  assert.equal(sameSharingView(null, off), false);
  assert.equal(sameSharingView(null, null), true);
});

test("no input-computer or source wording remains in this model", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("sharing-model.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(
    source,
    new RegExp(["source[S]ide", "sharing[R]ole", "choose[S]ource", "input[S]ource"].join("|")),
  );
});

// --- N-member groups -------------------------------------------------------

const thirdId = "18446744073709551613";
const thirdFingerprint = "c".repeat(64);
const localFingerprint = "a".repeat(64);
const peerFingerprint = "b".repeat(64);

function threeMembers(patch = {}) {
  const thirdDisplay = {
    id: thirdId,
    name: "Third PC",
    origin: [0, 0],
    size: [1920, 1080],
    scale: 1,
    primary: true,
    ...patch.thirdDisplay,
  };
  return [
    {
      fingerprint: localFingerprint,
      local: true,
      platform: "macos",
      displays: connectedView.localDisplays,
    },
    {
      fingerprint: peerFingerprint,
      local: false,
      platform: "windows",
      displays: connectedView.peerDisplays,
    },
    { fingerprint: thirdFingerprint, local: false, platform: "windows", displays: [thirdDisplay] },
  ];
}

test("groupFromView keys a three-member view by fingerprint, local first", () => {
  const group = groupFromView({ ...connectedView, members: threeMembers() });
  assert.deepEqual(group.order, [localFingerprint, peerFingerprint, thirdFingerprint]);
  assert.equal(group.localKey, localFingerprint);
  assert.equal(group.byKey[localFingerprint].local, true);
  assert.equal(group.byKey[peerFingerprint].local, false);
});

test("groupFromView maps today's legacy fields to exactly two members", () => {
  const group = groupFromView(connectedView);
  assert.deepEqual(group.order, ["local", "peer"]);
  assert.equal(group.byKey.local.local, true);
  assert.equal(group.byKey.peer.local, false);
  assert.equal(group.localKey, "local");
  // The legacy `peers[]` shape (this computer's own displays plus one entry per remote one) maps the
  // same way, keeping the literal "local"/"peer" keys for exactly two members.
  const viaPeers = groupFromView({
    localDisplays: connectedView.localDisplays,
    localPlatform: "macos",
    peers: [
      { fingerprint: peerFingerprint, platform: "windows", displays: connectedView.peerDisplays },
    ],
  });
  assert.deepEqual(viaPeers.order, ["local", "peer"]);
});

test("a three-member draft produces an apply payload spanning every member", () => {
  const view = { ...connectedView, members: threeMembers() };
  const state = initializeArrangement(applySharingView(initialSharingState(), view));
  const arrangement = arrangementForSharing(state);
  assert.equal(arrangement.connected, true);
  assert.deepEqual(arrangement.groups.order, [localFingerprint, peerFingerprint, thirdFingerprint]);
  assert.equal(canApplySetup(state), true);
  const native = layoutForSave(state);
  const memberOf = {
    [localId]: localFingerprint,
    [peerId]: peerFingerprint,
    [thirdId]: thirdFingerprint,
  };
  assert.ok(native.links.length > 0);
  for (const link of native.links)
    assert.notEqual(memberOf[link.fromDisplay], memberOf[link.toDisplay]);
  assert.deepEqual(
    native.arrangement.positions.map((p) => p.display).toSorted(),
    [localId, peerId, thirdId].toSorted(),
  );
  assert.deepEqual(native.arrangement.hidden, []);
});

test("a crossing whose two ends fall in the same member is rejected, even with three members present", () => {
  const cLeft = {
    id: "601",
    name: "C Left",
    origin: [0, 0],
    size: [1024, 768],
    scale: 1,
    primary: true,
  };
  const cRight = {
    id: "602",
    name: "C Right",
    origin: [1024, 0],
    size: [1024, 768],
    scale: 1,
    primary: false,
  };
  const view = {
    ...connectedView,
    members: [
      {
        fingerprint: localFingerprint,
        local: true,
        platform: "macos",
        displays: connectedView.localDisplays,
      },
      {
        fingerprint: peerFingerprint,
        local: false,
        platform: "windows",
        displays: connectedView.peerDisplays,
      },
      {
        fingerprint: thirdFingerprint,
        local: false,
        platform: "windows",
        displays: [cLeft, cRight],
      },
    ],
  };
  const state = applySharingView(initialSharingState(), view);
  const layout = {
    crossings: [
      { id: "x", fromDisplay: "601", fromEdge: "right", toDisplay: "602", toEdge: "left" },
    ],
  };
  const result = validateLayout(state, layout);
  assert.equal(result.ok, false);
  assert.match(result.message, /different computers/);
});

test("a member's last display cannot be marked not in use, with three members present", () => {
  const view = { ...connectedView, members: threeMembers() };
  const state = initializeArrangement(applySharingView(initialSharingState(), view));
  const refused = setDisplayInUse(state, thirdId, false);
  assert.deepEqual(hiddenDisplayIds(refused), []);
  assert.match(refused.message, /only display/);
});

test("display ids must be unique across every member", () => {
  const members = threeMembers({ thirdDisplay: { ...connectedView.peerDisplays[0] } });
  // Standing alone (no legacy fields to fall back on) a duplicate id makes the whole group unusable.
  assert.equal(groupFromView({ members }), null);
  const normalized = normalizeSharingView({ ...connectedView, members });
  assert.equal(normalized.members, null);
  // The legacy fields still carry a valid two-member picture, so the reply is still usable.
  assert.equal(normalized.recognized, true);
});

test("a malformed members array is dropped without throwing", () => {
  const tooMany = Array.from({ length: 9 }, (_, index) => ({
    fingerprint: String(index).repeat(64).slice(0, 64),
    local: index === 0,
    platform: "macos",
    displays: connectedView.localDisplays,
  }));
  for (const members of [
    "nope",
    null,
    [null, undefined, 42],
    [{ fingerprint: "not-hex", local: true, displays: connectedView.localDisplays }],
    [{ fingerprint: localFingerprint, local: "yes", displays: connectedView.localDisplays }],
    [{ fingerprint: localFingerprint, local: true, displays: [] }],
    [
      { fingerprint: localFingerprint, local: true, displays: connectedView.localDisplays },
      { fingerprint: localFingerprint, local: false, displays: connectedView.peerDisplays },
    ],
    tooMany,
  ]) {
    assert.doesNotThrow(() => groupFromView({ members }));
    assert.doesNotThrow(() => normalizeSharingView({ ...connectedView, members }));
    const normalized = normalizeSharingView({ ...connectedView, members });
    assert.equal(normalized.recognized, true);
    assert.equal(normalized.members, null);
  }
});

test("polling continues while any paired computer is enabled, even with nothing active", () => {
  const state = applySharingView(initialSharingState(), { ...offView, enabled: [peerFingerprint] });
  assert.equal(shouldPollSharing(state), true);
  assert.equal(shouldPollSharing(applySharingView(initialSharingState(), offView)), false);
  // Bounded and deduplicated like every other fingerprint list; malformed entries are dropped.
  const bounded = normalizeSharingView({
    ...offView,
    enabled: [peerFingerprint, peerFingerprint, "not-hex", thirdFingerprint],
  });
  assert.deepEqual(bounded.enabled, [peerFingerprint, thirdFingerprint]);
});

test("control names which members may control each other in a group of more than two", () => {
  const view = normalizeSharingView({
    ...offView,
    phase: "sharing",
    sharingActive: true,
    control: {
      localToPeer: true,
      peerToLocal: true,
      members: [
        { fingerprint: "B".repeat(64), allowed: true },
        { fingerprint: "C".repeat(64), allowed: false },
      ],
    },
  });
  assert.deepEqual(view.control.members, [
    { fingerprint: peerFingerprint, allowed: true },
    { fingerprint: thirdFingerprint, allowed: false },
  ]);
  // A malformed members list drops just that field; the rest of control stays usable.
  const malformed = normalizeSharingView({
    ...offView,
    control: { localToPeer: true, peerToLocal: true, members: "nope" },
  });
  assert.equal(malformed.control.members, undefined);
});

const pairSet = ["a".repeat(64), "b".repeat(64)];
const groupSet = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];

test("one computer's history keeps a name saved for two different sets of computers", () => {
  const native = layoutForSave(place(initializeArrangement(connected()), [1512, 300]));
  const listed = normalizeArrangements([
    { name: "Desk", crossings: 1, layout: native, members: pairSet.map((m) => m.toUpperCase()) },
    { name: "Desk", crossings: 2, layout: null, members: groupSet.toReversed() },
    { name: "Desk", crossings: 3, layout: null, members: groupSet },
    { name: "Couch", crossings: 1, layout: null, members: [pairSet[0]] },
    { name: "Loft", crossings: 1, layout: null, members: [pairSet[0], pairSet[0]] },
  ]);
  assert.deepEqual(
    listed.map((entry) => [entry.name, entry.crossings, entry.members]),
    [
      ["Desk", 1, pairSet],
      ["Desk", 2, groupSet],
    ],
  );
  assert.equal(isArrangement(listed[1], "Desk", groupSet), true);
  assert.equal(isArrangement(listed[1], "Desk", pairSet), false);
  assert.equal(isArrangement(listed[0], "Desk", null), false);
  assert.deepEqual(
    arrangementsFor(listed, groupSet).map((entry) => entry.crossings),
    [2],
  );
  // A reply from before entries named their computers is one set, keyed by name alone.
  const legacy = normalizeArrangements([{ name: "Desk", crossings: 1, layout: null }]);
  assert.equal(legacy[0].members, null);
  assert.equal(isArrangement(legacy[0], "Desk"), true);
});

const namedEntries = (members, count) =>
  Array.from({ length: count }, (_, index) => ({ name: `Layout ${index}`, crossings: 1, members }));

test("a history over 32 entries keeps every set that stays within its own bound", () => {
  const listed = normalizeArrangements([
    ...namedEntries(pairSet, 20),
    ...namedEntries(groupSet, 33),
  ]);
  assert.equal(listed.filter((entry) => entry.members.length === 2).length, 20);
  assert.equal(listed.filter((entry) => entry.members.length === 3).length, 32);
});

test("a failed status read reports only while nothing newer started, and the next reply clears it", () => {
  const asked = connected();
  const failed = failSharingPoll(asked, asked.generation, "Could not read the connection status.");
  assert.equal(failed.pollMessage, "Could not read the connection status.");
  // A command started after the read was asked: its own outcome stands.
  const commanded = failPending(beginPending(asked, "active"), asked.generation + 1, "No route.");
  assert.equal(failSharingPoll(commanded, asked.generation, "late").pollMessage, "");
  assert.equal(
    failSharingPoll(beginPending(asked, "edit"), asked.generation, "late").pollMessage,
    "",
  );
  // A recovered read clears the poll's message and keeps what only the UI reported.
  const recovered = applySharingView({ ...failed, message: "No route." }, connectedView);
  assert.equal(recovered.pollMessage, "");
  assert.equal(recovered.message, "No route.");
});

test("a saved-arrangement read that answers after a save never puts the older list back", () => {
  let list = initialSavedList();
  const read = savedListRead(list, "42", 0);
  assert.notEqual(read.request, null);
  list = read.list;
  // Asked again for the same revision: nothing new is read.
  assert.equal(savedListRead(list, "42", 0).request, null);
  const save = savedListEdit(list);
  list = save.list;
  assert.equal(settleSavedList(list, read.request).current, false);
  assert.equal(failSavedList(list, read.request, 0).current, false);
  const saved = settleSavedList(list, save.request);
  assert.equal(saved.current, true);
  // Forgotten from a computer card: whatever the editor was reading is dropped and read anew.
  const stale = savedListStale(saved.list);
  assert.equal(settleSavedList(stale, save.request).current, false);
  assert.notEqual(savedListRead(stale, "42", 0).request, null);
});

test("a failed saved-arrangement read is read again after its backoff, never left empty", () => {
  let list = savedListRead(initialSavedList(), "42", 1000).list;
  const failed = failSavedList(list, list.request, 1000);
  assert.equal(failed.current, true);
  list = failed.list;
  // Due again for the same revision once the backoff passes, and backing off further each time.
  assert.equal(savedListRead(list, "42", 1000).request !== null, true);
  list = failSavedList(savedListRead(list, "42", 1000).list, list.request + 1, 1000).list;
  assert.equal(savedListRead(list, "42", 2999).request, null);
  assert.notEqual(savedListRead(list, "42", 3000).request, null);
  // A failed edit makes the list due at once.
  const edit = savedListEdit(list);
  const failedEdit = failSavedList(edit.list, edit.request, 0, { edit: true }).list;
  assert.notEqual(savedListRead(failedEdit, "42", 0).request, null);
});

test("leaving a link drops the read on its way and its backoff", () => {
  let list = savedListRead(initialSavedList(), "42", 0).list;
  const lost = list.request;
  list = savedListRead(list, null, 0).list;
  assert.equal(failSavedList(list, lost, 0).current, false);
  assert.equal(settleSavedList(list, lost).current, false);
  // Two failures back off; another revision reads at once all the same.
  list = savedListRead(list, "43", 0).list;
  list = failSavedList(list, list.request, 0).list;
  list = savedListRead(list, "43", 0).list;
  list = failSavedList(list, list.request, 0).list;
  assert.equal(savedListRead(list, "43", 1).request, null);
  assert.notEqual(savedListRead(list, "44", 1).request, null);
});

test("no read starts while a save is out, so the save's answer lands", () => {
  let list = savedListRead(initialSavedList(), "42", 0).list;
  list = failSavedList(list, list.request, 0).list;
  list = failSavedList(savedListRead(list, "42", 0).list, list.request + 1, 0).list;
  const save = savedListEdit(list);
  list = save.list;
  assert.equal(savedListRead(list, "42", 60_000).request, null);
  const settled = settleSavedList(list, save.request);
  assert.equal(settled.current, true);
  assert.equal(savedListRead(settled.list, "42", 60_000).request, null);
  // A stale mark during the save still ends the save's hold, then reads.
  const again = savedListEdit(settled.list);
  const stale = savedListStale(again.list);
  const ended = settleSavedList(stale, again.request);
  assert.equal(ended.current, false);
  assert.notEqual(savedListRead(ended.list, "42", 0).request, null);
});

test("choosing who shows a shared monitor never brings back a display the user took out", () => {
  // The PC lists its copy of the Dell first, both copies show, and the PC's own display is out of use.
  const dellFirst = {
    localDisplays: twinView.localDisplays,
    peerDisplays: [windowsTwin, connectedView.peerDisplays[0]],
  };
  const both = setDisplayInUse(initializeArrangement(connected(dellFirst)), "88", true);
  const peerMainOut = setDisplayInUse(both, peerId, false);
  assert.deepEqual(hiddenDisplayIds(peerMainOut), [peerId]);
  // Showing the Dell on the Mac would leave the PC nothing, so nothing changes.
  const refused = setMonitorSide(peerMainOut, sharedKey, "local");
  assert.deepEqual(hiddenDisplayIds(refused), [peerId]);
  assert.match(refused.message, /^Desk Monitor is the only display the other computer has left/);
  assert.deepEqual(sharedMonitorChoices(peerMainOut)[0].available, ["peer"]);
  // The same once the PC was chosen: its display stays out and the Mac stays unavailable.
  const onPeer = setMonitorSide(peerMainOut, sharedKey, "peer");
  assert.deepEqual(hiddenDisplayIds(onPeer).toSorted(), ["77", peerId].toSorted());
  const refusedAgain = setMonitorSide(onPeer, sharedKey, "local");
  assert.deepEqual(hiddenDisplayIds(refusedAgain).toSorted(), ["77", peerId].toSorted());
  assert.match(refusedAgain.message, /only display/);
  assert.deepEqual(sharedMonitorChoices(onPeer), [
    {
      monitor: sharedKey,
      name: "Desk Monitor",
      side: "peer",
      canSwap: false,
      cabled: ["local", "peer"],
      available: ["peer"],
    },
  ]);
});

test("a choice the computers can take moves exactly the shared copies and nothing else", () => {
  const side = { ...connectedView.peerDisplays[0], id: "99", name: "Side", primary: false };
  const three = {
    localDisplays: twinView.localDisplays,
    peerDisplays: [windowsTwin, connectedView.peerDisplays[0], { ...side, origin: [-1920, 0] }],
  };
  const both = setDisplayInUse(initializeArrangement(connected(three)), "88", true);
  const out = setDisplayInUse(both, peerId, false);
  assert.deepEqual(hiddenDisplayIds(setMonitorSide(out, sharedKey, "local")).toSorted(), [
    peerId,
    "88",
  ]);
  assert.deepEqual(hiddenDisplayIds(setMonitorSide(out, sharedKey, "peer")).toSorted(), [
    peerId,
    "77",
  ]);
});

test("a stored layout linking both copies of one monitor keeps both and leaves the choice open", () => {
  const both = setDisplayInUse(initializeArrangement(connected(twinView)), "88", true);
  // The PC sits under the Mac, so the Mac's Dell copy links to both of the PC's displays.
  const below = setArrangement(both, groupedPlacement(groupsOf(both), [0, 1440]));
  const saved = layoutForSave(below);
  const linked = new Set(saved.links.flatMap((link) => [link.fromDisplay, link.toDisplay]));
  assert.ok(linked.has("77") && linked.has("88"));
  // Saved before displays could be marked not in use: no hidden list.
  const { positions } = saved.arrangement;
  const stored = applySharingView(connected(twinView), {
    ...connectedView,
    ...twinView,
    sync: { state: "applied", message: "" },
    synchronizedLayout: { ...saved, arrangement: { positions } },
  });
  assert.deepEqual(hiddenDisplayIds(stored), []);
  assert.equal(stored.layout.crossings.length, 2);
  assert.equal(sharedMonitorChoices(stored)[0].side, null);
});

test("in a group, a monitor cabled to two computers never offers the third", () => {
  const members = threeMembers();
  members[0] = { ...members[0], displays: twinView.localDisplays };
  members[1] = { ...members[1], displays: twinView.peerDisplays };
  const state = initializeArrangement(connected({ members }));
  const [choice] = sharedMonitorChoices(state);
  assert.deepEqual(choice.cabled, [localFingerprint, peerFingerprint]);
  assert.deepEqual(choice.available, [localFingerprint, peerFingerprint]);
  assert.equal(choice.side, localFingerprint);
  assert.equal(choice.canSwap, true);
});

test("a name shared by two sets of computers resolves to the set the row names", () => {
  const base = place(initializeArrangement(connected()), [1512, 300]);
  const native = layoutForSave(base);
  const state = setArrangements(place(base, [1512, 49]), [
    { name: "Desk", crossings: 2, layout: null, members: groupSet },
    { name: "Desk", crossings: 1, layout: native, members: pairSet },
  ]);
  assert.equal(arrangementByName(state, "Desk", pairSet).crossings, 1);
  assert.equal(arrangementByName(state, "Desk", groupSet).crossings, 2);
  assert.equal(arrangementByName(state, "Desk", null), null);
  assert.equal(canLoadArrangement(state, "Desk", groupSet), false);
  assert.equal(canLoadArrangement(state, "Desk", pairSet), true);
  assert.deepEqual(offsetOf(loadArrangement(state, "Desk", pairSet)), [1512, 300]);
});

test("checking the applied layout reuses one validation per state", () => {
  const state = place(initializeArrangement(connected()), [1512, 300]);
  const layout = layoutForSave(state);
  assert.equal(layoutForSave(state), layout);
  assert.notEqual(layoutForSave(place(state, [1512, 49])), layout);
});

test("Save waits for the list of the connected group, so it never replaces a name unseen", () => {
  const unread = place(initializeArrangement(connected()), [1512, 300]);
  assert.equal(canSaveArrangement(unread, "Desk"), false);
  const listed = setArrangements(unread, []);
  assert.equal(canSaveArrangement(listed, "Desk"), true);
  assert.equal(canSaveArrangement(staleArrangements(listed), "Desk"), false);
  const older = setArrangements(unread, [], `${unread.view.revision}-old`);
  assert.equal(canSaveArrangement(older, "Desk"), false);
  assert.equal(applySharingView(listed, offView).arrangementsScope, null);
});

test("a status read asked while a command ran never lands after the command settled", () => {
  const running = beginPending(initialSharingState(), "start");
  const asked = running.generation;
  for (const settled of [
    settlePending(running, running.pending.generation),
    failPending(running, running.pending.generation, "Refused."),
  ]) {
    assert.equal(isCurrentRead(settled, asked), false);
    assert.equal(failSharingPoll(settled, asked, "No answer.").pollMessage, "");
    assert.equal(isCurrentRead(settled, settled.generation), true);
  }
});

test("a list read for one set of computers never answers for another at the same revision", () => {
  const [pc, laptop] = ["b", "c"].map((c) => c.repeat(64));
  const withPc = place(initializeArrangement(connected({ peerFingerprint: pc })), [1512, 300]);
  const native = layoutForSave(withPc);
  const listed = setArrangements(withPc, [{ name: "Desk", crossings: 1, layout: native }]);
  assert.equal(arrangementsListed(listed), true);
  assert.equal(canLoadArrangement(listed, "Desk"), true);
  // The peer changed and the revision did not: Save, Load and Delete wait for the new list.
  const moved = applySharingView(listed, { ...connectedView, peerFingerprint: laptop });
  assert.equal(moved.view.revision, listed.view.revision);
  assert.equal(arrangementsListed(moved), false);
  assert.equal(canSaveArrangement(moved, "Desk"), false);
  assert.equal(canLoadArrangement(moved, "Desk"), false);
});

test("a group's arrangement is forgotten through one of its paired computers", () => {
  const [mac, pc, laptop] = ["a", "b", "c"].map((c) => c.repeat(64));
  const trio = { name: "Desk", members: [mac, pc, laptop] };
  assert.equal(forgetThrough(trio, [pc, laptop], null), pc);
  assert.equal(forgetThrough(trio, [], pc), null);
  assert.equal(forgetThrough({ name: "Desk", members: null }, [pc], pc), pc);
  assert.equal(forgetThrough(null, [pc], pc), pc);
});

test("a first group of three, with no saved record yet, reaches the editor from its peers", () => {
  const [, peer, third] = threeMembers();
  // The native aggregate: no members yet, the pair fields cleared, one entry per connected peer.
  const aggregate = {
    ...connectedView,
    peerDisplays: [],
    members: [],
    peers: [peer, third].map(({ fingerprint, platform, displays }) => ({
      fingerprint,
      platform,
      phase: "connected",
      displays,
    })),
  };
  const state = initializeArrangement(applySharingView(initialSharingState(), aggregate));
  assert.equal(state.view.recognized, true);
  assert.deepEqual(groupFromView(state.view).order.slice(1), [peerFingerprint, thirdFingerprint]);
  assert.equal(arrangementForSharing(state).connected, true);
});

test("switching off an offline computer changes the editor's set, so the trio's list stops answering", () => {
  const [mac, pc, nas] = ["a", "b", "c"].map((c) => c.repeat(64));
  // PC connected, NAS switched on but offline: Rust saves for all three.
  const trio = place(
    initializeArrangement(connected({ peerFingerprint: pc, enabled: [nas, pc] })),
    [1512, 300],
  );
  assert.deepEqual(arrangedPeers(trio.view), [pc, nas]);
  const native = layoutForSave(trio);
  const listed = setArrangements(trio, [
    { name: "Desk", crossings: 1, layout: native, members: [mac, pc, nas] },
    { name: "Desk", crossings: 1, layout: native, members: [mac, pc] },
  ]);
  assert.deepEqual(
    listed.arrangements.map((entry) => entry.members.length),
    [3],
  );
  assert.equal(canSaveArrangement(listed, "Desk"), true);
  // NAS switched off at the same revision: nothing listed for the trio may be saved over.
  const pair = applySharingView(listed, { ...connectedView, peerFingerprint: pc, enabled: [pc] });
  assert.equal(pair.view.revision, listed.view.revision);
  assert.equal(arrangementsListed(pair), false);
  assert.equal(canSaveArrangement(pair, "Desk"), false);
});

test("a computer leaving at the same revision rebuilds a draft that no longer fits", () => {
  const trioView = { ...connectedView, members: threeMembers() };
  const trio = initializeArrangement(applySharingView(initialSharingState(), trioView));
  assert.ok(layoutForSave(trio));
  const pairView = { ...connectedView, members: threeMembers().slice(0, 2) };
  const pair = initializeArrangement(applySharingView(trio, pairView));
  assert.equal(pair.view.revision, trio.view.revision);
  assert.ok(layoutForSave(pair), "the pair can be saved and applied again");
  assert.equal(canApplySetup(pair), true);
});

// One member as Rust's view lists it.
const viewMember = (fingerprint, local, displays) => ({
  fingerprint,
  local,
  platform: local ? "macos" : "windows",
  displays,
  live: true,
  recordRevision: 4,
});

test("a pair's native view names the computer to save with, before and after a record is applied", () => {
  const [mac, pc] = ["a", "b"].map((c) => c.repeat(64));
  // Rust's view names this computer only through an applied record's members, never on its own.
  const before = {
    ...connectedView,
    peerFingerprint: pc,
    enabled: [pc],
    peers: [
      {
        fingerprint: pc,
        platform: "windows",
        phase: "connected",
        displays: connectedView.peerDisplays,
      },
    ],
    members: [],
  };
  assert.deepEqual(linkedMembers(before), [null, pc]);
  assert.deepEqual(shownPeers(before), [pc]);
  const after = {
    ...before,
    members: [
      viewMember(mac, true, connectedView.localDisplays),
      viewMember(pc, false, connectedView.peerDisplays),
    ],
  };
  assert.deepEqual(shownPeers(after), [pc]);
  assert.deepEqual(arrangedPeers({ ...after, enabled: [] }), [pc]);
});
