import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTROL_PAUSE_HINT,
  clearForgetFor,
  computerMeta,
  computerTone,
  controlSwitchRows,
  displaysFreshness,
  groupedFingerprint,
  hostAddress,
  isComputerEnabled,
  isForgetArmed,
  isInFlight,
  isLinkedWith,
  keepForgetArmed,
  keepForgetListed,
  layoutChips,
  layoutGroupNote,
  layoutRowKey,
  layoutRows,
  loadGate,
  newestFirst,
  pressForget,
  renameEditAfter,
  resolveEnabledList,
  shareSwitchLabel,
  toggleComputerEnabled,
} from "./computer-card-model.mjs";

const WINDOWS = "b".repeat(64);
const MAC = "c".repeat(64);

function entry(name, patch = {}) {
  return {
    name,
    crossings: 1,
    layout: { links: [] },
    automatic: true,
    fits: true,
    ...patch,
  };
}

function display(name, patch = {}) {
  return { id: "1", name, origin: [0, 0], size: [1512, 982], primary: true, ...patch };
}

test("every row of one computer gets its own focus key, whatever the names are", () => {
  const keys = ["Desk", "Desk 2", "Couch", "x".repeat(64), "Ｄesk"].map((name) =>
    layoutRowKey(WINDOWS, name),
  );
  assert.equal(new Set(keys).size, keys.length);
  // Names whose short hashes once matched, for one set of computers.
  const pair = ["a".repeat(64), "b".repeat(64)];
  for (const [first, second] of [
    ["liquid", "costarring"],
    ["Desk 1p2cbgd", "Desk 5p0uyx"],
  ])
    assert.notEqual(layoutRowKey(WINDOWS, first, pair), layoutRowKey(WINDOWS, second, pair));
  assert.notEqual(layoutRowKey(WINDOWS, "Desk", pair), layoutRowKey(WINDOWS, "Desk"));
  // The same name under another computer is a different row.
  assert.notEqual(layoutRowKey(WINDOWS, "Desk"), layoutRowKey(MAC, "Desk"));
  // The key is stable, so focus survives a re-render.
  assert.equal(layoutRowKey(WINDOWS, "Desk"), layoutRowKey(WINDOWS, "Desk"));
});

test("the newest layout leads, and a malformed list is simply empty", () => {
  assert.deepEqual(
    newestFirst([entry("first"), entry("second"), entry("third")]).map((item) => item.name),
    ["third", "second", "first"],
  );
  assert.deepEqual(newestFirst(null), []);
  const original = [entry("first"), entry("second")];
  newestFirst(original);
  assert.deepEqual(
    original.map((item) => item.name),
    ["first", "second"],
  );
});

test("one word under the picture says whether both computers are reporting their displays now", () => {
  const live = {
    localDisplays: [display("Built-in live")],
    peerDisplays: [display("LG live", { id: "2" })],
  };
  const setup = {
    localDisplays: [display("Built-in saved")],
    peerDisplays: [display("LG saved", { id: "2" })],
    live,
  };
  assert.equal(displaysFreshness(setup), "Live");
  // The link is up but has not reported the other computer's displays, so the picture is stale.
  assert.equal(displaysFreshness({ ...setup, live: { ...live, peerDisplays: [] } }), "Last seen");
  assert.equal(displaysFreshness({ ...setup, live: null }), "Last seen");
  // Nothing known is not "last seen": there is nothing to have seen.
  assert.equal(displaysFreshness(null), null);
  assert.equal(displaysFreshness({ localDisplays: [], peerDisplays: [], live: null }), null);
});

test("only an entry that says it was named by the user is marked Saved", () => {
  const fits = { tone: "connected", label: "Fits now" };
  assert.deepEqual(layoutChips(entry("Desk")), { marks: [], fits });
  assert.deepEqual(layoutChips(entry("Desk", { automatic: false })), {
    marks: [{ tone: "neutral", label: "Saved" }],
    fits,
  });
  // Rust always serializes the boolean, so an entry without it is damaged and claims nothing.
  assert.deepEqual(layoutChips(entry("Desk", { automatic: undefined })), { marks: [], fits });
  assert.deepEqual(layoutChips({}), { marks: [], fits: null });
  assert.deepEqual(layoutChips(entry("Desk", { fits: false })), { marks: [], fits: null });
});

test("no list draws a Remembered chip: every entry in a Layouts list is remembered", async () => {
  const { readFile } = await import("node:fs/promises");
  const files = ["computer-card-model.mjs", "computer-card.mjs", "screen-displays.mjs"];
  const sources = await Promise.all(
    files.map((file) => readFile(new URL(file, import.meta.url), "utf8")),
  );
  for (const [index, source] of sources.entries())
    assert.doesNotMatch(source, /"Remembered"/, files[index]);
});

test("Load loads at once over this computer's link, and otherwise opens Arrange to load there", () => {
  const linked = { linked: true, canArrange: true, entry: entry("Desk") };
  assert.deepEqual(loadGate(linked), { enabled: true, arrange: false, reason: "", hint: "" });
  for (const patch of [{ fits: false }, { layout: null }]) {
    const misfit = loadGate({ ...linked, entry: entry("Desk", patch) });
    assert.equal(misfit.enabled, false, JSON.stringify(patch));
    assert.match(misfit.reason, /arrangement does not fit/i);
  }

  // Without the link the listed fit is unknown, so Load arranges first and the draft decides.
  const offline = loadGate({ ...linked, linked: false, entry: entry("Desk", { fits: false }) });
  assert.deepEqual(offline, { enabled: true, arrange: true, reason: "", hint: "" });
  assert.equal(
    loadGate({ ...linked, linked: false, sessionActive: true }).hint,
    "Sharing pauses while you arrange.",
  );
  const stuck = loadGate({ ...linked, linked: false, canArrange: false });
  assert.equal(stuck.enabled, false);
  assert.match(stuck.reason, /not available/i);
  assert.equal(
    loadGate({ ...linked, linked: false, entry: entry("Desk", { layout: null }) }).enabled,
    false,
  );

  // An entry the list no longer holds is never loadable.
  assert.equal(loadGate({ linked: true, canArrange: true, entry: null }).enabled, false);
  assert.equal(loadGate({ linked: false, canArrange: true, entry: null }).enabled, false);
});

test("the link is with a computer when the connected view names it, else when it is the one in use", () => {
  assert.equal(isLinkedWith(WINDOWS, { connected: true, peerFingerprint: WINDOWS }), true);
  assert.equal(isLinkedWith(WINDOWS, { connected: true, active: WINDOWS }), true);
  assert.equal(
    isLinkedWith(WINDOWS, { connected: true, peerFingerprint: MAC, active: WINDOWS }),
    false,
  );
  assert.equal(isLinkedWith(WINDOWS, { connected: false, peerFingerprint: WINDOWS }), false);
  assert.equal(isLinkedWith(null, { connected: true, active: null }), false);
});

test("Forget takes two presses, on one row across the whole app", () => {
  let armed = null;
  const first = pressForget(armed, WINDOWS, "Desk");
  assert.equal(first.forget, false);
  armed = first.armed;
  assert.equal(isForgetArmed(armed, WINDOWS, "Desk"), true);
  // The same name under another computer, and another name here, are both still unarmed.
  assert.equal(isForgetArmed(armed, MAC, "Desk"), false);
  assert.equal(isForgetArmed(armed, WINDOWS, "Couch"), false);

  const other = pressForget(armed, WINDOWS, "Couch");
  assert.equal(other.forget, false);
  assert.equal(isForgetArmed(other.armed, WINDOWS, "Couch"), true);
  assert.equal(isForgetArmed(other.armed, WINDOWS, "Desk"), false);

  const second = pressForget(armed, WINDOWS, "Desk");
  assert.equal(second.forget, true);
  assert.equal(second.armed, null);
});

test("an armed row is dropped when its list is read again or its computer is unpaired", () => {
  const armed = { fingerprint: WINDOWS, name: "Desk" };
  assert.equal(clearForgetFor(armed, WINDOWS), null);
  assert.deepEqual(clearForgetFor(armed, MAC), armed);
  assert.deepEqual(keepForgetArmed(armed, [WINDOWS, MAC]), armed);
  assert.equal(keepForgetArmed(armed, [MAC]), null);
  assert.equal(keepForgetArmed(null, [WINDOWS]), null);
});

test("a list read again in the background keeps the confirm only while its row is listed", () => {
  const armed = { fingerprint: WINDOWS, name: "Desk" };
  assert.deepEqual(keepForgetListed(armed, WINDOWS, [{ name: "Sofa" }, { name: "Desk" }]), armed);
  assert.equal(keepForgetListed(armed, WINDOWS, [{ name: "Sofa" }]), null);
  // Another computer's list says nothing about this row.
  assert.deepEqual(keepForgetListed(armed, MAC, []), armed);
  assert.equal(keepForgetListed(null, WINDOWS, []), null);
});

test("renders_both_switches_on_by_default", () => {
  const rows = controlSwitchRows(null, "This Mac", "Office Windows PC", false);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => [row.direction, row.checked, row.disabled, row.hint]),
    [
      ["localToPeer", true, false, ""],
      ["peerToLocal", true, false, ""],
    ],
  );
  assert.equal(rows[0].label, "This Mac can control Office Windows PC");
  assert.equal(rows[1].label, "Office Windows PC can control This Mac");
  // A record with both directions on reads exactly like no record at all.
  assert.deepEqual(
    controlSwitchRows(
      { localToPeer: true, peerToLocal: true },
      "This Mac",
      "Office Windows PC",
      false,
    ),
    rows,
  );
});

test("last_enabled_switch_is_disabled_with_pause_hint", () => {
  const onlyLocalToPeer = controlSwitchRows(
    { localToPeer: true, peerToLocal: false },
    "This Mac",
    "Office Windows PC",
    false,
  );
  assert.equal(onlyLocalToPeer[0].checked, true);
  assert.equal(onlyLocalToPeer[0].disabled, true);
  assert.equal(onlyLocalToPeer[0].hint, CONTROL_PAUSE_HINT);
  // The other direction is off, so turning it back on is never blocked.
  assert.equal(onlyLocalToPeer[1].checked, false);
  assert.equal(onlyLocalToPeer[1].disabled, false);
  assert.equal(onlyLocalToPeer[1].hint, "");

  const onlyPeerToLocal = controlSwitchRows(
    { localToPeer: false, peerToLocal: true },
    "This Mac",
    "Office Windows PC",
    false,
  );
  assert.equal(onlyPeerToLocal[1].disabled, true);
  assert.equal(onlyPeerToLocal[1].hint, CONTROL_PAUSE_HINT);
  assert.equal(onlyPeerToLocal[0].disabled, false);
});

test("switches disable while the command is in flight or both computers are syncing", () => {
  const rows = controlSwitchRows(
    { localToPeer: true, peerToLocal: false },
    "This Mac",
    "Office Windows PC",
    true,
  );
  assert.deepEqual(
    rows.map((row) => row.disabled),
    [true, true],
  );
  const bothOn = controlSwitchRows(null, "This Mac", "Office Windows PC", true);
  assert.deepEqual(
    bothOn.map((row) => row.disabled),
    [true, true],
  );
  const backendSyncing = controlSwitchRows(
    { localToPeer: false, peerToLocal: true, syncing: true },
    "This Mac",
    "Office Windows PC",
    false,
  );
  assert.deepEqual(
    backendSyncing.map((row) => [row.disabled, row.hint]),
    [
      [true, "Updating both computers…"],
      [true, CONTROL_PAUSE_HINT],
    ],
  );
});

test("a computer's rows are ordered, keyed, gated and locked in one pass", () => {
  const entries = [entry("Desk"), entry("Couch", { automatic: false, fits: false, layout: null })];
  const built = layoutRows({
    fingerprint: WINDOWS,
    entries,
    armed: { fingerprint: WINDOWS, name: "Desk" },
    linked: true,
    canArrange: true,
    busy: false,
    pending: false,
  });
  assert.deepEqual(
    built.map((item) => item.entry.name),
    ["Couch", "Desk"],
  );
  assert.equal(built[1].armed, true);
  assert.equal(built[0].armed, false);
  assert.equal(built[1].load.enabled, true);
  assert.equal(built[0].load.enabled, false);
  assert.equal(new Set(built.map((item) => item.key)).size, 2);
  assert.deepEqual(
    built.map((item) => item.disabled),
    [false, false],
  );

  // This computer's own read or forget in flight locks its rows, and so does an app-wide command.
  for (const patch of [{ pending: true }, { busy: true }])
    assert.deepEqual(
      layoutRows({
        fingerprint: WINDOWS,
        entries,
        armed: null,
        linked: true,
        canArrange: true,
        busy: false,
        pending: false,
        ...patch,
      }).map((item) => item.disabled),
      [true, true],
      JSON.stringify(patch),
    );
});

test("a group's control record gives each member its own direction, keyed by fingerprint", () => {
  const control = {
    localToPeer: true,
    peerToLocal: true,
    members: [
      { fingerprint: WINDOWS, allowed: true },
      { fingerprint: MAC, allowed: false },
    ],
  };
  const windowsRows = controlSwitchRows(control, "This Mac", "Office Windows PC", false, WINDOWS);
  assert.equal(windowsRows[1].checked, true);
  const macRows = controlSwitchRows(control, "This Mac", "Studio Mac", false, MAC);
  assert.equal(macRows[1].checked, false);
  // Local's own direction is one toggle for the whole group, not per member.
  assert.equal(windowsRows[0].checked, true);
  assert.equal(macRows[0].checked, true);
  // No fingerprint, or no members list: the legacy single-peer field, unchanged.
  assert.deepEqual(
    controlSwitchRows(control, "This Mac", "Office Windows PC", false).map((r) => r.checked),
    controlSwitchRows(control, "This Mac", "Office Windows PC", false, undefined).map(
      (r) => r.checked,
    ),
  );
  assert.equal(
    controlSwitchRows({ localToPeer: true, peerToLocal: false }, "This Mac", "X", false, WINDOWS)[1]
      .checked,
    false,
  );
});

test("which computers are switched in follows the live view first, then the polled list, then a bare active fingerprint", () => {
  assert.deepEqual(resolveEnabledList({ enabled: [MAC] }, { enabled: [WINDOWS] }, WINDOWS), [MAC]);
  assert.deepEqual(resolveEnabledList(null, { enabled: [WINDOWS] }, MAC), [WINDOWS]);
  assert.deepEqual(resolveEnabledList(null, { enabled: [] }, WINDOWS), [WINDOWS]);
  assert.deepEqual(resolveEnabledList(null, null, null), []);
  assert.equal(isComputerEnabled(WINDOWS, [WINDOWS, MAC]), true);
  assert.equal(isComputerEnabled(WINDOWS, [MAC]), false);
  assert.equal(isComputerEnabled(WINDOWS, null), false);
});

test("a card's tone follows its position among the computers switched in", () => {
  const c3 = "d".repeat(64);
  assert.equal(computerTone(WINDOWS, [WINDOWS, MAC, c3]), "peer");
  assert.equal(computerTone(MAC, [WINDOWS, MAC, c3]), "peer-2");
  assert.equal(computerTone(c3, [WINDOWS, MAC, c3]), "peer-3");
  // Not in the list at all: the same tone the first position draws in, never uncolored.
  assert.equal(computerTone(WINDOWS, []), "peer");
  assert.equal(computerTone(WINDOWS, null), "peer");
});

test("toggling a computer calls the new per-computer action, falling back to today's when the app has not wired it up yet", () => {
  const calls = [];
  const withNewAction = { setComputerEnabled: (fp, next) => calls.push(["new", fp, next]) };
  toggleComputerEnabled(withNewAction, WINDOWS, false);
  assert.deepEqual(calls, [["new", WINDOWS, true]]);
  calls.length = 0;
  toggleComputerEnabled(withNewAction, WINDOWS, true);
  assert.deepEqual(calls, [["new", WINDOWS, false]]);

  calls.length = 0;
  const legacyOnly = { useComputer: (fp) => calls.push(["legacy", fp]) };
  toggleComputerEnabled(legacyOnly, WINDOWS, false);
  assert.deepEqual(calls, [["legacy", WINDOWS]]);
  calls.length = 0;
  toggleComputerEnabled(legacyOnly, WINDOWS, true);
  assert.deepEqual(calls, [["legacy", null]]);
});

test("the header shows where a computer is without the sharing port", () => {
  assert.equal(hostAddress("192.168.1.21:24872"), "192.168.1.21");
  assert.equal(hostAddress("192.168.1.21"), "192.168.1.21");
  assert.equal(hostAddress("[fe80::1c2a:3bff]:24872"), "fe80::1c2a:3bff");
  assert.equal(hostAddress("[fe80::1]"), "fe80::1");
  // A bare IPv6 address has no port to strip, so it stays whole.
  assert.equal(hostAddress("fe80::1c2a:3bff:fe4e:9a10"), "fe80::1c2a:3bff:fe4e:9a10");
  for (const missing of [null, undefined, "", 42]) assert.equal(hostAddress(missing), "");
  assert.equal(computerMeta("Windows PC", "192.168.1.21:24872"), "Windows PC · 192.168.1.21");
  assert.equal(computerMeta("Mac", null), "Mac");
  assert.equal(computerMeta("", "10.0.0.4"), "10.0.0.4");
});

test("the fingerprint reads as four groups of four, and says it goes on", () => {
  assert.equal(groupedFingerprint(`9f3a61c20b7ed4a8${"0".repeat(48)}`), "9F3A 61C2 0B7E D4A8…");
  assert.equal(groupedFingerprint("abc"), "ABC…");
  assert.equal(groupedFingerprint(null), "");
});

test("only a connection on its way somewhere spins, and the switch names its computer", () => {
  for (const key of ["connecting", "reconnecting", "stopping"]) assert.ok(isInFlight(key), key);
  for (const key of ["standby", "connected", "editing", "sharing", "paused", "attention", "error"])
    assert.ok(!isInFlight(key), key);
  assert.equal(shareSwitchLabel("Noctua Windows PC"), "Share with Noctua Windows PC");
});

const PAIR = ["a".repeat(64), "b".repeat(64)];
const GROUP = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];

test("a name saved for two sets of computers is two rows, armed and forgotten one at a time", () => {
  const entries = [entry("Desk", { members: PAIR }), entry("Desk", { members: GROUP })];
  const first = pressForget(null, WINDOWS, "Desk", GROUP);
  assert.equal(first.forget, false);
  const built = layoutRows({
    fingerprint: WINDOWS,
    entries,
    armed: first.armed,
    linked: false,
    canArrange: true,
    busy: false,
    pending: false,
  });
  assert.deepEqual(
    built.map((item) => [item.entry.members.length, item.armed]),
    [
      [3, true],
      [2, false],
    ],
  );
  assert.equal(new Set(built.map((item) => item.key)).size, 2);
  // The second press confirms only the row the first one armed.
  assert.equal(pressForget(first.armed, WINDOWS, "Desk", PAIR).forget, false);
  assert.equal(pressForget(first.armed, WINDOWS, "Desk", GROUP).forget, true);
  // A list read again keeps the confirm only while that exact entry is still listed.
  assert.deepEqual(keepForgetListed(first.armed, WINDOWS, entries), first.armed);
  assert.equal(keepForgetListed(first.armed, WINDOWS, [entries[0]]), null);
});

test("in a group each switch is that computer's own permission, and only the group's last one is locked", () => {
  // This Mac and Windows are off; Studio Mac alone may control the others.
  const control = {
    localToPeer: false,
    peerToLocal: true,
    members: [
      { fingerprint: WINDOWS, allowed: false },
      { fingerprint: MAC, allowed: true },
    ],
  };
  const windows = controlSwitchRows(control, "This Mac", "Office Windows PC", false, WINDOWS);
  assert.deepEqual(
    windows.map((row) => [row.label, row.checked, row.disabled]),
    [
      ["This Mac can control the other computers", false, false],
      ["Office Windows PC can control the other computers", false, false],
    ],
  );
  // Studio Mac's own switch is the last permission left in the group.
  assert.equal(controlSwitchRows(control, "This Mac", "Studio Mac", false, MAC)[1].disabled, true);
  // This Mac's switch stays free while any other member may still control.
  const localOnly = {
    localToPeer: true,
    peerToLocal: true,
    members: [
      { fingerprint: WINDOWS, allowed: false },
      { fingerprint: MAC, allowed: true },
    ],
  };
  const rows = controlSwitchRows(localOnly, "This Mac", "Office Windows PC", false, WINDOWS);
  assert.equal(rows[0].disabled, false);
  // Windows is off, so turning This Mac off too still leaves Studio Mac: Rust allows it.
  assert.equal(rows[1].disabled, false);
});

test("a rename's reply closes only the edit it came from", () => {
  const editingMac = { renaming: MAC, draft: "Studio" };
  assert.deepEqual(renameEditAfter(editingMac, WINDOWS), editingMac);
  assert.deepEqual(renameEditAfter({ renaming: WINDOWS, draft: "Desk" }, WINDOWS), {
    renaming: null,
    draft: null,
  });
});

test("a row saved with more computers names them, so two of one name read apart", () => {
  const [mac, pc, laptop, nas] = ["a", "b", "c", "d"].map((c) => c.repeat(64));
  const computers = {
    items: [
      { fingerprint: pc, name: "PC" },
      { fingerprint: laptop, name: "Laptop" },
    ],
  };
  const note = (members) => layoutGroupNote({ name: "Desk", members }, pc, computers);
  assert.equal(note([mac, pc]), "");
  assert.equal(note(null), "");
  assert.equal(note([mac, pc, laptop]), "Also with Laptop");
  assert.equal(note([mac, pc, laptop, nas]), "Also with Laptop and another computer");
  const twins = { items: [...computers.items, { fingerprint: nas, name: "Laptop" }] };
  assert.equal(
    layoutGroupNote({ name: "Desk", members: [mac, pc, laptop] }, pc, twins),
    "Also with Laptop (CCCC)",
  );
});

const desk = (members) => ({ name: "Desk", crossings: 2, fits: true, layout: {}, members });

test("a connected group links every member, and loads only what was made for that group", () => {
  const [mac, pc, laptop] = ["a", "b", "c"].map((c) => c.repeat(64));
  const group = [mac, pc, laptop];
  assert.equal(isLinkedWith(laptop, { connected: true, members: group }), true);
  assert.equal(isLinkedWith(laptop, { connected: false, members: group }), false);
  const gate = (members) =>
    loadGate({ linked: true, canArrange: true, entry: desk(members), group });
  assert.equal(gate([mac, pc, laptop]).enabled, true);
  assert.equal(gate([mac, pc]).enabled, false);
  assert.equal(gate(null).enabled, true);
});
