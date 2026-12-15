import { memberPeerToLocal } from "./computer-card-model.mjs";
import { displayName, findComputer } from "./computers-model.mjs";

// The one place a connection becomes words. The header pill, Home, the Computers list and the
// Displays gate all read this, so a computer can never show two different states at once.
const TONES = {
  standby: "neutral",
  connecting: "checking",
  connected: "connected",
  editing: "connected",
  sharing: "active",
  reconnecting: "checking",
  stopping: "checking",
  paused: "neutral",
  attention: "checking",
  error: "error",
};

const PAUSED_DETAIL = "Input stays on this computer until you resume.";

// A pause keeps the group switched on, so its members read as paused rather than off.
function inPausedGroup(sharingView, fingerprint) {
  if (sharingView?.paused !== true || !fingerprint || !Array.isArray(sharingView.enabled))
    return false;
  return sharingView.enabled.includes(fingerprint.toLowerCase());
}

// The link or the session is up with this computer: the Displays section may be used.
const LIVE_KEYS = new Set(["connected", "editing", "sharing", "reconnecting"]);

// The session is up: sharing, or waiting out a silence without ending it.
const SESSION_KEYS = new Set(["sharing", "reconnecting"]);

// The view is null until the first status reply lands, and stays null if that call failed, so
// every read of it here is optional: a card must render before anything is known. `sharingView`
// may carry a `peers` list (one entry per computer with a live link or session, keyed by
// fingerprint); when it does, this computer's own entry there is authoritative and the legacy
// `peerFingerprint`/`active`/`held`/`editing` fields below it are ignored for it. A view with no
// `peers` at all, or none naming this computer, falls back to those legacy fields unchanged, so a
// reply from before the multi-computer backend lands reads exactly as it always has.
export function computerStatus(computer, sharingView, active, localName) {
  const fingerprint = computer?.fingerprint ?? null;
  const name = displayName(computer);
  const phase = sharingView?.phase ?? "off";
  const message = sharingView?.message ?? "";
  // An unrecognized reply may still hide a live worker: say what the backend said, without alarm.
  // This is about the reply as a whole, so it is checked before any per-computer lookup.
  if (phase === "unknown")
    return message ? status("attention", "Needs attention", message) : reaching(name);
  if (inPausedGroup(sharingView, fingerprint)) return status("paused", "Paused", PAUSED_DETAIL);
  const peer = findPeer(sharingView, fingerprint);
  const value = peer
    ? peerStatus(peer, sharingView, name, localName)
    : legacyStatus(fingerprint, name, phase, message, sharingView, active, localName);
  // A notice says why sharing has not started, so it is never read as starting.
  return peer?.notice ? value : startingAfterApply(value, peer?.phase ?? phase, sharingView);
}

// Apply closes the arranging link and the session opens after it, which is one step for the user:
// the link waiting to close, the stop, the closed link and the dial all read as sharing starting.
const AFTER_APPLY_PHASES = new Set(["connected", "stopping", "off", "connecting", "starting"]);

function startingAfterApply(value, phase, sharingView) {
  if (
    sharingView?.sync?.state !== "applied" ||
    sharingView.paused === true ||
    sharingView.editing === true ||
    !AFTER_APPLY_PHASES.has(phase) ||
    ["standby", "error"].includes(value.key)
  )
    return value;
  return status("connecting", "Starting sharing…", "Applied on both computers.");
}

// A computer's entry in `sharingView.peers`, or null.
export function findPeer(sharingView, fingerprint) {
  if (!fingerprint || !Array.isArray(sharingView?.peers)) return null;
  return sharingView.peers.find((entry) => entry?.fingerprint === fingerprint) ?? null;
}

// This computer's own entry in `sharingView.peers`: its phase, message and held flag replace the
// view's single legacy set, everything else (control, editing) still comes from the shared view
// since only one arrangement editor and one control record exist across the whole group.
function peerStatus(peer, sharingView, name, localName) {
  const notice = noticeStatus(peer.notice, name, localName);
  if (notice && !LIVE_PHASES.has(peer.phase)) return notice;
  if (peer.phase === "notPaired")
    return status(
      "attention",
      "Not paired",
      peer.message || `Pair with ${name} to share input with it.`,
    );
  switch (peer.phase) {
    case "sharing":
      return peer.held
        ? status(
            "reconnecting",
            "Reconnecting…",
            "Waiting for the network. Input stays on this computer.",
          )
        : status(
            "sharing",
            "Sharing",
            controlDetail(sharingView?.control, localName, name, peer.fingerprint),
          );
    case "connected":
      return sharingView?.editing
        ? status("editing", "Arranging displays", "Sharing resumes after you apply.")
        : status("connected", "Connected", "Arrange the displays to start sharing.");
    case "off":
      // The link cleared its peer the instant it closed, so this only fires on a stray poll.
      return peer.message ? offStatus(peer.message) : reaching(name);
    case "stopping":
      return status("stopping", "Stopping…", "Closing the connection.");
    case "error":
      // No message means nothing is confirmed wrong yet; that reads as still connecting, not failed.
      return peer.message ? status("error", "Can't connect", peer.message) : reaching(name);
    default:
      return reaching(name);
  }
}

// Phases in which a notice is stale: the computer is reached.
const LIVE_PHASES = new Set(["sharing", "connected", "stopping"]);

// Why a computer sharing keeps trying does not connect. Only a local problem the user can fix
// needs attention; a computer that does not answer reads like connecting, under its own title.
function noticeStatus(notice, name, localName) {
  switch (notice?.kind) {
    case "adapterMissing":
      return status(
        "attention",
        "Needs attention",
        `${localName}'s selected network adapter is off or not connected. Turn Wi-Fi or Ethernet back on to reach ${name}.`,
      );
    case "moved":
      return status("attention", "Needs attention", movedDetail(notice, name, localName));
    case "unanswered": {
      const minutes = notice.minutes === 1 ? "1 minute" : `${notice.minutes} minutes`;
      return status(
        "connecting",
        "Not answering",
        `${name} has not answered for ${minutes}. Check that MonHop is open on it and that both computers are on the same network.`,
      );
    }
    default:
      return null;
  }
}

function movedDetail({ from, to, why }, name, localName) {
  const again = `Pair ${name} again to share at the new address.`;
  if (why === "otherNetwork")
    return `${localName} joined another network: its address changed from ${from} to ${to}. ${again}`;
  if (why === "otherSubnet")
    return `${localName}'s address changed from ${from} to ${to}, outside the network ${name} was paired on. ${again}`;
  return `${localName}'s address changed from ${from} to ${to}. ${again}`;
}

// Today's single-peer reply: `sharingView` itself names the one computer it is live with.
function legacyStatus(fingerprint, name, phase, message, sharingView, active, localName) {
  const live = Boolean(fingerprint) && sharingView?.peerFingerprint === fingerprint;
  if (!live && active !== fingerprint) return status("standby", "Paired", "Not sharing with it.");
  if (!live) {
    if (phase === "error" && message) return status("error", "Can't connect", message);
    if (phase === "off" && message) return offStatus(message);
    return reaching(name);
  }
  switch (phase) {
    case "sharing":
      return sharingView?.held
        ? status(
            "reconnecting",
            "Reconnecting…",
            "Waiting for the network. Input stays on this computer.",
          )
        : status(
            "sharing",
            "Sharing",
            controlDetail(sharingView?.control, localName, name, fingerprint),
          );
    case "connected":
      return sharingView?.editing
        ? status("editing", "Arranging displays", "Sharing resumes after you apply.")
        : status("connected", "Connected", "Arrange the displays to start sharing.");
    case "off":
      // The link cleared its peer the instant it closed, so this only fires on a stray poll.
      return message ? offStatus(message) : reaching(name);
    case "stopping":
      return status("stopping", "Stopping…", "Closing the connection.");
    case "error":
      // No message means nothing is confirmed wrong yet; that reads as still connecting, not failed.
      return message ? status("error", "Can't connect", message) : reaching(name);
    default:
      return reaching(name);
  }
}

// Every message the backend sends with the link down, in its own words. A pause is the user's
// own doing; a message that names a reconnect, a connect, or sharing being on is a step on the
// way back and must never read as a failure; anything else is simply not connected.
const TRANSITIONS = ["Reconnecting", "Connecting", "Sharing is on", "Switching"];

function offStatus(message) {
  if (message.startsWith("Paused")) return status("paused", "Paused", PAUSED_DETAIL);
  if (TRANSITIONS.some((word) => message.includes(word)))
    return status("connecting", "Connecting…", message);
  return status("paused", "Not connected", message);
}

function reaching(name) {
  return status("connecting", "Connecting…", `Reaching ${name}.`);
}

// The header pill: the computer (or computers) in use, or why there is nothing to report. With
// zero or one computer enabled this reads exactly as it always has, naming that one computer's own
// status; `enabled` only changes anything once it names more than one, when the pill instead
// summarizes across all of them (sharing, still connecting, or paused).
export function activeStatus({
  computers,
  sharingView,
  active,
  enabled,
  nativeAvailable,
  localName,
}) {
  if (!nativeAvailable)
    return status("preview", "Preview only", "Open MonHop to use these computers.");
  const list = enabledFingerprints(sharingView, enabled, active);
  if (list.length > 1) return groupStatus(list, computers, sharingView, localName);
  const single = list[0] ?? active ?? null;
  const computer = findComputer(computers, single);
  if (!computer)
    return status(
      "none",
      "Not sharing",
      computers.items.length ? "Press Start sharing to begin." : "Pair a computer to get started.",
    );
  return computerStatus(computer, sharingView, single, localName);
}

// The live view's own `enabled` list wins once the backend sends one; the caller's own list (from
// the polled computers reply) is next; a bare `active` fingerprint is today's only source and is
// always the fallback, so an unmigrated caller sees exactly the single-computer behavior it always has.
function enabledFingerprints(sharingView, enabled, active) {
  if (Array.isArray(sharingView?.enabled) && sharingView.enabled.length) return sharingView.enabled;
  if (Array.isArray(enabled) && enabled.length) return enabled;
  return active ? [active] : [];
}

// Sharing with every one of them reads as one clean line; a pause is the user's own doing and says
// so; anything else names how many still need attention or are still on their way, the same
// "X of Y" shape wherever a count is short of the total.
function groupStatus(list, computers, sharingView, localName) {
  const total = list.length;
  if (sharingView?.paused === true)
    return status("paused", "Paused", `Paused for ${total} computers.`);
  let sharing = 0;
  let attention = 0;
  for (const fingerprint of list) {
    const computer = findComputer(computers, fingerprint) ?? { fingerprint, platform: null };
    const key = computerStatus(computer, sharingView, fingerprint, localName).key;
    if (key === "sharing") sharing += 1;
    else if (key === "error" || key === "attention") attention += 1;
  }
  if (attention > 0)
    return status("error", "Can't connect", `Can't connect to ${attention} of ${total} computers.`);
  if (sharing === total) return status("sharing", "Sharing", `Sharing with ${total} computers.`);
  const remaining = total - sharing;
  return status(
    "connecting",
    "Connecting…",
    sharing > 0
      ? `Connecting to ${remaining} of ${total} computers.`
      : `Connecting to ${total} computers.`,
  );
}

export function isLiveStatus(value) {
  return LIVE_KEYS.has(value?.key);
}

export function isSessionStatus(value) {
  return SESSION_KEYS.has(value?.key);
}

const BOTH_DIRECTIONS = "Either computer's keyboard and mouse can control the other";

// This computer and `fingerprint`'s own permissions, the same ones its switches show. No active
// record reads as both, the default a fresh setup turns on. In a group another member may hold the
// only permission, so neither of these two can be on.
function controlDetail(control, localName, peerName, fingerprint) {
  const localToPeer = control?.localToPeer ?? true;
  const peerToLocal = memberPeerToLocal(control, fingerprint);
  if (localToPeer && peerToLocal) return BOTH_DIRECTIONS;
  if (localToPeer) return `${localName}'s keyboard and mouse can control ${peerName}`;
  if (peerToLocal) return `${peerName}'s keyboard and mouse can control ${localName}`;
  return `Neither ${localName} nor ${peerName} can control the other`;
}

function status(key, label, detail) {
  return { key, label, detail, tone: TONES[key] ?? "neutral" };
}
