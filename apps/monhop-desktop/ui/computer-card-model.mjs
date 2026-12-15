// Every decision a computer card makes about its arrangement viewport and its saved arrangements,
// kept apart from the DOM so the rules are checked without a browser. The card only draws what it returns.
import { joinNames } from "./arrangement-model.mjs";
import { displayName, findComputer } from "./computers-model.mjs";
import { isArrangement } from "./sharing-model.mjs";

// Focus and motion follow a row by key across a re-render, so the key is the row's whole identity:
// its computer, its name and its set of computers, since one name can be saved for several sets.
export function layoutRowKey(fingerprint, name, members = null) {
  return `${fingerprint}-${JSON.stringify([String(name ?? ""), members ?? null])}`;
}

// The library hands back its oldest entry first; every surface shows the newest first.
export function newestFirst(entries) {
  return Array.isArray(entries) ? entries.toReversed() : [];
}

// --- header and details -----------------------------------------------------

// The recorded address may carry the sharing port, which means nothing to a person: "[fe80::1]:24872"
// and "192.168.1.21:24872" lose it, and a bare IPv6 address, which has no port, stays whole.
export function hostAddress(address) {
  const value = typeof address === "string" ? address.trim() : "";
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 1 ? value.slice(1, end) : value;
  }
  const colon = value.indexOf(":");
  return colon > 0 && colon === value.lastIndexOf(":") ? value.slice(0, colon) : value;
}

// "Windows PC · 192.168.1.21": what it is and where it is, either one alone when the other is unknown.
export function computerMeta(platformName, address) {
  return [platformName, hostAddress(address)].filter(Boolean).join(" · ");
}

const FINGERPRINT_SHOWN = 16;
const FINGERPRINT_GROUP = 4;

// The first 16 hex digits in groups of four, the way two people read one aloud to compare.
export function groupedFingerprint(fingerprint) {
  const head = String(fingerprint ?? "")
    .slice(0, FINGERPRINT_SHOWN)
    .toUpperCase();
  if (!head) return "";
  const groups = [];
  for (let at = 0; at < head.length; at += FINGERPRINT_GROUP)
    groups.push(head.slice(at, at + FINGERPRINT_GROUP));
  return `${groups.join(" ")}…`;
}

// --- the share switch ---------------------------------------------------------

// A connection on its way somewhere shows a spinner beside its label, never a second word.
const IN_FLIGHT = new Set(["connecting", "reconnecting", "stopping"]);

export function isInFlight(statusKey) {
  return IN_FLIGHT.has(statusKey);
}

export function shareSwitchLabel(name) {
  return `Share with ${name}`;
}

// --- displays --------------------------------------------------------------

// The card draws the saved arrangement, so one word under it says whether the link is reporting
// those same displays right now. Both computers must be reporting before it reads as live.
export function displaysFreshness(setup) {
  const live = setup?.live;
  if (counted(live?.localDisplays) && counted(live?.peerDisplays)) return "Live";
  return counted(setup?.localDisplays) || counted(setup?.peerDisplays) ? "Last seen" : null;
}

function counted(value) {
  return Array.isArray(value) && value.length > 0;
}

// --- layout history --------------------------------------------------------

// A remembered layout needs no chip: everything in this list is remembered. Only a name the user
// typed is worth marking, and only an entry that says so is one: Rust always sends the boolean,
// so a missing or malformed one is a damaged entry, not a saved layout. "Fits now" comes and goes
// with the displays, so it is its own slot the card can animate in and out while the marks stay put.
export function layoutChips(entry) {
  return {
    marks: entry?.automatic === false ? [{ tone: "neutral", label: "Saved" }] : [],
    fits: entry?.fits === true ? { tone: "connected", label: "Fits now" } : null,
  };
}

// Every way into Arrange says so while a session runs, since arranging stops it.
export const ARRANGE_PAUSES = "Sharing pauses while you arrange.";

const LOAD_BLOCKED = {
  unavailable: "Arranging is not available right now.",
  misfit: "This arrangement does not fit the displays connected now.",
};

// Load is drawn on every row. Over a live link with this computer it loads at once when the entry
// fits; otherwise it opens Arrange with this computer and loads once that link is up, where the
// draft decides whether it still fits. A blocked row says why; `hint` is for one that works.
// `group` is the connected group's computers; an entry made for another set never loads into it.
export function loadGate({ linked, canArrange, sessionActive = false, entry, group = null }) {
  const blocked = (reason) => ({ enabled: false, arrange: !linked, reason, hint: "" });
  if (!entry?.layout) return blocked(LOAD_BLOCKED.misfit);
  if (linked)
    return entry.fits === true && madeFor(entry, group)
      ? { enabled: true, arrange: false, reason: "", hint: "" }
      : blocked(LOAD_BLOCKED.misfit);
  if (!canArrange) return blocked(LOAD_BLOCKED.unavailable);
  return { enabled: true, arrange: true, reason: "", hint: sessionActive ? ARRANGE_PAUSES : "" };
}

function madeFor(entry, group) {
  if (!Array.isArray(entry.members) || !Array.isArray(group) || !group.every(Boolean)) return true;
  return entry.members.join(",") === group.toSorted().join(",");
}

// The live link is with this computer: the view names its peer or the group holds it, else the
// computer in use.
export function isLinkedWith(
  fingerprint,
  { connected, peerFingerprint = null, active = null, members = null },
) {
  if (connected !== true || !fingerprint) return false;
  return (peerFingerprint ?? active) === fingerprint || Boolean(members?.includes(fingerprint));
}

// Delete takes two presses. One row across the whole app is armed at a time, named by its
// computer and its exact arrangement (name and set of computers), so the same name under another
// computer or another set is never armed with it.
export function isForgetArmed(armed, fingerprint, name, members = null) {
  return armed?.fingerprint === fingerprint && isArrangement(armed, name, members);
}

export function pressForget(armed, fingerprint, name, members = null) {
  return isForgetArmed(armed, fingerprint, name, members)
    ? { armed: null, forget: true }
    : { armed: { fingerprint, name, members }, forget: false };
}

// Reading a computer's list again replaces the entry the armed row named, so the confirm drops.
export function clearForgetFor(armed, fingerprint) {
  return armed?.fingerprint === fingerprint ? null : armed;
}

// A computer that is no longer paired has no rows left to confirm.
export function keepForgetArmed(armed, fingerprints) {
  return armed && [...fingerprints].includes(armed.fingerprint) ? armed : null;
}

// A list read again in the background keeps the confirm while the row it armed is still listed.
export function keepForgetListed(armed, fingerprint, entries) {
  if (armed?.fingerprint !== fingerprint) return armed;
  return entries.some((entry) => isArrangement(entry, armed.name, armed.members ?? null))
    ? armed
    : null;
}

// --- renaming ---------------------------------------------------------------

// A rename's reply closes only the edit it was made from; another computer's edit opened meanwhile stays.
export function renameEditAfter(edit, fingerprint) {
  return edit?.renaming === fingerprint ? { renaming: null, draft: null } : edit;
}

// --- control switches --------------------------------------------------

export const CONTROL_PAUSE_HINT = "Use Pause to stop sharing";

// A specific member's own "may control the others" toggle, read from the group's per-member list
// (`control.members`, one entry per computer other than this one). Legacy `control.peerToLocal` is
// the fallback: no member list, or no fingerprint to look one up by, so every existing single-peer
// caller reads exactly as it always has.
export function memberPeerToLocal(control, fingerprint) {
  if (fingerprint && Array.isArray(control?.members)) {
    const entry = control.members.find((member) => member.fingerprint === fingerprint);
    if (entry) return entry.allowed;
  }
  return control?.peerToLocal ?? true;
}

// A group of three or more sends every member's entry; a pair sends only its two directions.
function isGroupControl(control) {
  return Array.isArray(control?.members) && control.members.length > 0;
}

// Whether a member other than `fingerprint` may control the others, this computer's entry included.
function otherMemberAllowed(control, fingerprint) {
  return (
    isGroupControl(control) &&
    control.members.some((member) => member.fingerprint !== fingerprint && member.allowed)
  );
}

// Two switches, one per direction. With no active record yet, both read on, matching what a fresh
// setup turns on by default. Rust refuses only the change that leaves no member of the group allowed
// to control, so that switch alone is disabled (pausing is how sharing stops entirely), and both
// disable while a change to either is still syncing. `fingerprint` picks one member's own direction
// out of a group's `control.members`; in a group each switch is that computer's permission over every
// other computer, so its label says so. Omitted, this is today's single-peer pair.
export function controlSwitchRows(control, localName, peerName, syncing, fingerprint) {
  const localToPeer = control?.localToPeer ?? true;
  const peerToLocal = memberPeerToLocal(control, fingerprint);
  const anyPeerAllowed = control?.peerToLocal ?? true;
  const group = isGroupControl(control);
  const isSyncing = syncing === true || control?.syncing === true;
  const row = (direction, label, checked, isLast) => ({
    direction,
    label,
    checked,
    disabled: isSyncing || isLast,
    hint: isLast ? CONTROL_PAUSE_HINT : isSyncing ? "Updating both computers…" : "",
  });
  return [
    row(
      "localToPeer",
      group
        ? `${localName} can control the other computers`
        : `${localName} can control ${peerName}`,
      localToPeer,
      localToPeer && !anyPeerAllowed,
    ),
    row(
      "peerToLocal",
      group
        ? `${peerName} can control the other computers`
        : `${peerName} can control ${localName}`,
      peerToLocal,
      peerToLocal && !localToPeer && !otherMemberAllowed(control, fingerprint),
    ),
  ];
}

// One pass over a computer's history: order, row keys, the armed confirm, and whether Load works.
// `pending` is that computer's own read or forget still in flight, which locks its rows alone.
export function layoutRows({
  fingerprint,
  computers,
  entries,
  armed,
  linked,
  group = null,
  canArrange,
  sessionActive,
  busy,
  pending,
}) {
  const locked = busy === true || pending === true;
  return newestFirst(entries).map((entry) => ({
    entry,
    key: layoutRowKey(fingerprint, entry.name, entry.members),
    group: layoutGroupNote(entry, fingerprint, computers),
    armed: isForgetArmed(armed, fingerprint, entry.name, entry.members),
    disabled: locked,
    load: loadGate({ linked, canArrange, sessionActive, entry, group }),
  }));
}

// One name can be saved for several groups, so a row made with more computers than this one and
// the local computer names them. This computer always belongs to the set, so it is not counted.
export function layoutGroupNote(entry, fingerprint, computers) {
  const members = Array.isArray(entry?.members) ? entry.members : [];
  const extra = members.length - 2;
  if (extra < 1) return "";
  const items = computers?.items ?? [];
  // Two computers of one name read apart by the start of their fingerprints.
  const label = (computer) =>
    items.filter((item) => displayName(item) === displayName(computer)).length > 1
      ? `${displayName(computer)} (${computer.fingerprint.slice(0, 4).toUpperCase()})`
      : displayName(computer);
  const named = members
    .filter((member) => member !== fingerprint)
    .map((member) => (computers ? findComputer(computers, member) : null))
    .filter(Boolean)
    .map(label);
  const unnamed = extra - named.length;
  if (unnamed > 0) named.push(unnamed === 1 ? "another computer" : `${unnamed} other computers`);
  return `Also with ${joinNames(named)}`;
}

// --- switching computers in and out -----------------------------------------

// Which computers are switched in, in the group's own order: the live view's own list wins once the
// backend sends one, then the polled computers reply's own list, and a bare `active` fingerprint
// (today's only source) is always the fallback, so a reply from before the multi-computer backend
// lands reads exactly as it always has.
export function resolveEnabledList(sharingView, computers, active) {
  if (Array.isArray(sharingView?.enabled) && sharingView.enabled.length) return sharingView.enabled;
  if (Array.isArray(computers?.enabled) && computers.enabled.length) return computers.enabled;
  return active ? [active] : [];
}

export function isComputerEnabled(fingerprint, enabledList) {
  return Array.isArray(enabledList) && enabledList.includes(fingerprint);
}

// The color slot a card's icon and pill draw in, matching the group arrangement picture's own tones
// (arrangement-view-model.mjs's `defaultTone`, applied to the peers only: the local computer never
// gets its own Home card, so "local" never appears here): the first enabled computer is "peer", the
// rest are "peer-2".."peer-6" (a group tops out at 8 members, so an 8th enabled computer reuses
// "peer-6" rather than drawing in no color at all).
export function computerTone(fingerprint, enabledList) {
  const index = Array.isArray(enabledList) ? enabledList.indexOf(fingerprint) : -1;
  const position = index < 0 ? 0 : index;
  return position === 0 ? "peer" : `peer-${Math.min(position + 1, 6)}`;
}

// Switches one computer in or out: the new per-computer action once the app provides it, falling
// back to today's single-active-computer action so an app.js that has not wired the new one up yet
// keeps working exactly as before.
export function toggleComputerEnabled(actions, fingerprint, enabled) {
  if (typeof actions?.setComputerEnabled === "function")
    return actions.setComputerEnabled(fingerprint, !enabled);
  return actions.useComputer(enabled ? null : fingerprint);
}
