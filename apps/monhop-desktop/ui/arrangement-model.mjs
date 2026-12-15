// Geometry is in each OS's reported desktop units, not physical screen dimensions.
// A placement puts every display on one shared canvas: each computer keeps its own layout and moves
// as one block. Links between computers come from the edges that touch. The model supports any number
// of computers ("groups"), keyed by whatever the caller names them; `displayGroups(local, peer)` is
// the two-computer case every existing screen still uses, kept as a thin wrapper over the same engine.
const EPSILON = 1e-7;
const MAX_COORDINATE = 20_000_000;
const MIN_CONTACT = 1;
const LABEL_GAP = 5;
const MAX_SEAMS = 32;
const MAX_GROUPS = 32;
const OPPOSITE = { left: "right", right: "left", top: "bottom", bottom: "top" };
const SIDES = ["local", "peer"];
// vendor-product-serial of the physical monitor, as the native side formats it.
const MONITOR_KEY = /^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{8}$/;
// localeCompare's order. Built at load: the first locale comparison loads collation data, which
// costs milliseconds wherever it lands, such as the frame the editor opens in.
const byLocale = new Intl.Collator().compare;

// Top and bottom insets reserve the band a group label needs, so a label never lands off the canvas.
export const VIEW_INSETS = Object.freeze({ top: 24, right: 16, bottom: 24, left: 16 });

// One entry per computer: `order` is the sequence they were given in, `byKey` looks one up by key.
// Every key is also a property on the object itself, so code written for the two-computer shape
// (`groups.local`, `groups[side]`) keeps working unchanged on a group set of any size.
export function computerGroups(members) {
  if (!Array.isArray(members) || !members.length || members.length > MAX_GROUPS) return null;
  const order = [];
  const byKey = {};
  for (const member of members) {
    const key = groupKey(member?.key);
    if (!key || Object.hasOwn(byKey, key)) return null;
    const g = group(member?.displays);
    if (!g) return null;
    order.push(key);
    byKey[key] = g;
  }
  const groups = { order, byKey };
  for (const key of order) groups[key] = byKey[key];
  return groups;
}

function groupKey(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== "order" &&
    value !== "byKey"
    ? value
    : null;
}

export function displayGroups(local, peer) {
  return computerGroups([
    { key: "local", displays: local },
    { key: "peer", displays: peer },
  ]);
}

function group(displays) {
  if (!Array.isArray(displays) || !displays.length || displays.length > 16) return null;
  if (
    displays.some(
      (d) =>
        !d ||
        typeof d.id !== "string" ||
        !point(d.origin) ||
        !point(d.size) ||
        d.size.some((n) => n <= 1),
    )
  )
    return null;
  const minX = Math.min(...displays.map((d) => d.origin[0]));
  const minY = Math.min(...displays.map((d) => d.origin[1]));
  const rectangles = displays.map((d) => ({
    id: d.id,
    name: d.name,
    primary: d.primary,
    shared: d.shared === true,
    monitor: typeof d.monitor === "string" ? d.monitor : null,
    x: d.origin[0] - minX,
    y: d.origin[1] - minY,
    width: d.size[0],
    height: d.size[1],
  }));
  return {
    width: Math.max(...rectangles.map(right)),
    height: Math.max(...rectangles.map(bottom)),
    displays: rectangles,
  };
}

// --- shared monitors -----------------------------------------------------

export function monitorKey(value) {
  return typeof value === "string" && MONITOR_KEY.test(value) ? value : null;
}

// One physical monitor cabled to both computers appears on each side; only an identity unique on its
// side identifies it.
export function sharedMonitors(local, peer) {
  return sharedMonitorsAcross([
    { key: "local", displays: local },
    { key: "peer", displays: peer },
  ]).map(({ monitor, copies }) => ({ monitor, local: copies[0].display, peer: copies[1].display }));
}

// The N-computer generalization of `sharedMonitors`: every copy of a monitor cabled to more than one
// member, in member order. `members` is the same `{key, displays}` list `computerGroups` takes. Copies
// pair by their exact key. A monitor can report another product code on each input it is cabled
// through (a Dell's DisplayPort and HDMI ports), so copies left unpaired match by vendor, real serial
// and name: they join the one exact group whose every copy matches so, or else pair among themselves,
// named by the lowest of their keys. A display whose exact key repeats on its own member matches
// neither way, which keeps every monitor id unique.
export function sharedMonitorsAcross(members) {
  const list = (Array.isArray(members) ? members : []).filter(
    (member) => typeof member?.key === "string" && member.key,
  );
  const rank = new Map(list.map((member, index) => [member.key, index]));
  const exact = copiesBy(list, exactIdentity);
  const pairs = exact.groups
    .filter(({ copies }) => copies.length > 1)
    .map(({ identity, copies }) => ({ monitor: identity, copies }));
  const paired = new Set(pairs.flatMap(({ copies }) => copies.map((copy) => copy.display)));
  const loose = copiesBy(
    list,
    looseIdentity,
    (display) => !paired.has(display) && !exact.repeated.has(display),
  );
  const loosePairs = [];
  for (const { identity, copies } of loose.groups) {
    const matching = pairs.filter((pair) =>
      pair.copies.every((copy) => looseIdentity(copy.display) === identity),
    );
    // Only a pair whose members each show this identity once takes more copies: a second display
    // with it leaves which one matches unclear, and no member can then contribute twice.
    if (
      matching.length === 1 &&
      matching[0].copies.every((copy) => !loose.repeated.has(copy.display))
    )
      matching[0].copies = [...matching[0].copies, ...copies].toSorted(
        (a, b) => rank.get(a.key) - rank.get(b.key),
      );
    else if (copies.length > 1)
      loosePairs.push({
        monitor: copies.map((copy) => copy.display.monitor).toSorted()[0],
        copies,
      });
  }
  return [...pairs, ...loosePairs];
}

// Each member's displays grouped across members by `identity`, a group per value. A value repeated
// within one member identifies none of its displays (`repeated`), and only displays `eligible`
// accepts join a group.
function copiesBy(members, identity, eligible = () => true) {
  const byIdentity = new Map();
  const repeated = new Set();
  for (const member of members) {
    const displays = Array.isArray(member.displays) ? member.displays : [];
    const counts = new Map();
    for (const display of displays) {
      const value = identity(display);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    for (const display of displays) {
      const value = identity(display);
      if (!value) continue;
      if (counts.get(value) !== 1) repeated.add(display);
      else if (eligible(display)) {
        if (!byIdentity.has(value)) byIdentity.set(value, []);
        byIdentity.get(value).push({ key: member.key, display });
      }
    }
  }
  return {
    groups: [...byIdentity].map(([value, copies]) => ({ identity: value, copies })),
    repeated,
  };
}

function exactIdentity(display) {
  return typeof display?.monitor === "string" && display.monitor ? display.monitor : null;
}

// Serials a monitor without a real one reports, which identify the model at best.
const PLACEHOLDER_SERIALS = new Set(["00000000", "01010101"]);

function looseIdentity(display) {
  const key = monitorKey(display?.monitor);
  const name = typeof display?.name === "string" ? display.name.trim() : "";
  if (!key || !name) return null;
  const [vendor, , serial] = key.split("-");
  return PLACEHOLDER_SERIALS.has(serial) ? null : `${vendor}-${serial}-${name}`;
}

// The displays left out of the picture: the ones `chosen` marks not in use, or by default the peer's
// copy of each monitor cabled to both. A computer always keeps at least one display.
export function hiddenDisplays(local, peer, chosen = null) {
  if (Array.isArray(chosen)) {
    const wanted = new Set(chosen);
    const keep = keeper(local, peer);
    for (const side of SIDES)
      for (const display of side === "local" ? local : peer)
        if (wanted.has(display.id)) keep.hide(side, display.id);
    return keep.hidden;
  }
  return oneCopyEach(local, peer, () => "peer");
}

// One copy of every shared monitor leaves, trying `first(pair)`'s side before the other; none leaves
// where it names no side.
function oneCopyEach(local, peer, first) {
  const keep = keeper(local, peer);
  for (const pair of sharedMonitors(local, peer)) {
    const side = first(pair);
    if (!side) continue;
    const other = side === "local" ? "peer" : "local";
    if (!keep.hide(side, pair[side].id)) keep.hide(other, pair[other].id);
  }
  return keep.hidden;
}

function keeper(local, peer) {
  const remaining = { local: local.length, peer: peer.length };
  const hidden = [];
  return {
    hidden,
    hide(side, id) {
      if (remaining[side] <= 1 || hidden.includes(id)) return false;
      remaining[side] -= 1;
      hidden.push(id);
      return true;
    },
  };
}

// The N-computer generalization of `hiddenDisplays`: `chosen` names the displays explicitly marked
// not in use, or by default every copy of a shared monitor except the local one, or lacking a local
// copy, the first member (in `members` order) that has one. A member always keeps at least one display.
export function hiddenDisplaysAcross(members, chosen = null) {
  const list = (Array.isArray(members) ? members : []).filter(
    (m) => typeof m?.key === "string" && Array.isArray(m.displays),
  );
  const keep = keeperAcross(list);
  if (Array.isArray(chosen)) {
    const wanted = new Set(chosen);
    for (const member of list)
      for (const display of member.displays)
        if (wanted.has(display.id)) keep.hide(member.key, display.id);
    return keep.hidden;
  }
  for (const { copies } of sharedMonitorsAcross(list)) {
    const winner = copies.find((c) => c.key === "local") ?? copies[0];
    for (const copy of copies) if (copy !== winner) keep.hide(copy.key, copy.display.id);
  }
  return keep.hidden;
}

function keeperAcross(members) {
  const remaining = new Map(members.map((m) => [m.key, m.displays.length]));
  const hidden = [];
  return {
    hidden,
    hide(key, id) {
      if ((remaining.get(key) ?? 0) <= 1 || hidden.includes(id)) return false;
      remaining.set(key, remaining.get(key) - 1);
      hidden.push(id);
      return true;
    },
  };
}

// A stored layout lists the displays it left out. One saved before displays could be marked not in
// use only shows which copy of a shared monitor its links touch. Links on both copies predate knowing
// they are one monitor, so both stay and which computer shows it is left to choose.
export function hiddenFromLayout(layout, local, peer) {
  const chosen = layout?.arrangement?.hidden;
  if (Array.isArray(chosen)) return hiddenDisplays(local, peer, chosen);
  const used = new Set((layout?.links ?? []).flatMap((link) => [link.fromDisplay, link.toDisplay]));
  return oneCopyEach(local, peer, (pair) => {
    const linked = SIDES.filter((side) => used.has(pair[side].id));
    if (linked.length === SIDES.length) return null;
    return linked[0] === "peer" ? "local" : "peer";
  });
}

// What one side draws: its hidden copies gone, the displays standing for a shared monitor marked.
export function drawnDisplays(displays, hidden, shared) {
  const gone = new Set(hidden);
  const marked = new Set(shared.flatMap((pair) => [pair.local.id, pair.peer.id]));
  return displays
    .filter((d) => !gone.has(d.id))
    .map((d) => (marked.has(d.id) ? { ...d, shared: true } : d));
}

// The N-computer generalization of `drawnDisplays`, paired with `sharedMonitorsAcross`.
export function drawnDisplaysAcross(displays, hidden, shared) {
  const gone = new Set(hidden);
  const marked = new Set(shared.flatMap((pair) => pair.copies.map((c) => c.display.id)));
  return (Array.isArray(displays) ? displays : [])
    .filter((d) => !gone.has(d.id))
    .map((d) => (marked.has(d.id) ? { ...d, shared: true } : d));
}

// The seams a computer's own desktop already has between its visible displays, derived the way the
// native side does: a crossing to another computer cannot share such an edge span.
export function ownSeams(displays, hidden = []) {
  const gone = new Set(hidden);
  const visible = (Array.isArray(displays) ? displays : []).filter(
    (d) => d && !gone.has(d.id) && point(d.origin) && point(d.size),
  );
  const seams = [];
  for (const [index, a] of visible.entries())
    for (const b of visible.slice(index + 1)) {
      const x = [
        Math.max(a.origin[0], b.origin[0]),
        Math.min(a.origin[0] + a.size[0], b.origin[0] + b.size[0]),
      ];
      const y = [
        Math.max(a.origin[1], b.origin[1]),
        Math.min(a.origin[1] + a.size[1], b.origin[1] + b.size[1]),
      ];
      if (y[0] < y[1]) {
        if (a.origin[0] + a.size[0] === b.origin[0])
          seams.push(...ownSeamPair(a, b, "right", "left", y));
        else if (b.origin[0] + b.size[0] === a.origin[0])
          seams.push(...ownSeamPair(a, b, "left", "right", y));
      }
      if (x[0] < x[1]) {
        if (a.origin[1] + a.size[1] === b.origin[1])
          seams.push(...ownSeamPair(a, b, "bottom", "top", x));
        else if (b.origin[1] + b.size[1] === a.origin[1])
          seams.push(...ownSeamPair(a, b, "top", "bottom", x));
      }
    }
  return seams;
}

function ownSeamPair(a, b, fromEdge, toEdge, overlap) {
  const vertical = fromEdge === "left" || fromEdge === "right";
  const span = (d) => {
    const origin = vertical ? d.origin[1] : d.origin[0];
    const size = vertical ? d.size[1] : d.size[0];
    return [(overlap[0] - origin) / size, (overlap[1] - origin) / size];
  };
  const fromSpan = span(a);
  const toSpan = span(b);
  return [
    { fromDisplay: a.id, fromEdge, fromSpan, toDisplay: b.id, toEdge, toSpan },
    {
      fromDisplay: b.id,
      fromEdge: toEdge,
      fromSpan: toSpan,
      toDisplay: a.id,
      toEdge: fromEdge,
      toSpan: fromSpan,
    },
  ];
}

// --- placements ------------------------------------------------------------
// A placement is always grouped: `{ positions }`, one finite [x, y] per connected display. The first
// group in `groups.order` is the anchor and always sits at its own native coordinates; every other
// group is offset from there.

// `offset` is either a single [x, y] (only valid when there is exactly one other group, the shape
// every two-computer caller already passes) or an object keyed by group, one offset per non-anchor group.
export function groupedPlacement(groups, offset) {
  if (!groups || !Array.isArray(groups.order) || !groups.order.length) return null;
  const [anchor, ...rest] = groups.order;
  const positions = {};
  for (const d of groups.byKey[anchor].displays) positions[d.id] = [d.x, d.y];
  if (!rest.length) return { positions };
  let offsets;
  if (Array.isArray(offset)) {
    if (rest.length !== 1 || !point(offset)) return null;
    offsets = { [rest[0]]: offset };
  } else if (offset && typeof offset === "object") {
    offsets = offset;
  } else {
    return null;
  }
  for (const key of rest) {
    const off = offsets[key];
    if (!point(off)) return null;
    for (const d of groups.byKey[key].displays) positions[d.id] = [d.x + off[0], d.y + off[1]];
  }
  return { positions };
}

// The offset of every group relative to the anchor, when `placement` really is each group's own
// layout translated as one rigid block (never stretched or reshuffled). The anchor's own entry is
// always [0, 0]. Returns null when the placement is not one clean translation per group.
export function placementOffsets(groups, placement) {
  if (!groups || !isPlacement(groups, placement)) return null;
  const anchor = groups.order[0];
  const anchorRef = groups.byKey[anchor].displays[0];
  const anchorBase = placement.positions[anchorRef.id];
  const shift = [anchorBase[0] - anchorRef.x, anchorBase[1] - anchorRef.y];
  const offsets = {};
  for (const key of groups.order) {
    const ref = groups.byKey[key].displays[0];
    const base = placement.positions[ref.id];
    offsets[key] = [base[0] - ref.x - shift[0], base[1] - ref.y - shift[1]];
  }
  const { [anchor]: _anchorOffset, ...rest } = offsets;
  const expected = groupedPlacement(groups, rest);
  if (!expected) return null;
  for (const key of groups.order)
    for (const d of groups.byKey[key].displays) {
      const [x, y] = placement.positions[d.id];
      if (
        !near(x - shift[0], expected.positions[d.id][0]) ||
        !near(y - shift[1], expected.positions[d.id][1])
      )
        return null;
    }
  return offsets;
}

// The two-computer case of `placementOffsets`: just the peer's offset, or null if `groups` does not
// have exactly two members.
export function placementOffset(groups, placement) {
  if (!groups || !Array.isArray(groups.order) || groups.order.length !== 2) return null;
  const offsets = placementOffsets(groups, placement);
  return offsets ? offsets[groups.order[1]] : null;
}

// Exactly one finite position per connected display, and none for anything else.
export function isPlacement(groups, placement) {
  if (
    !groups ||
    !Array.isArray(groups.order) ||
    !placement ||
    !placement.positions ||
    typeof placement.positions !== "object"
  )
    return false;
  const ids = groups.order.flatMap((key) => groups.byKey[key].displays.map((d) => d.id));
  return (
    ids.every((id) => point(placement.positions[id])) &&
    Object.keys(placement.positions).length === ids.length
  );
}

export function samePlacement(a, b) {
  if (!a || !b) return false;
  const ids = Object.keys(a.positions);
  return (
    ids.length === Object.keys(b.positions).length &&
    ids.every(
      (id) => b.positions[id] && a.positions[id].every((v, i) => near(v, b.positions[id][i])),
    )
  );
}

// Every display, positioned, tagged with the group (and, for backward compatibility, the "side") it
// belongs to. For a two-computer `groups` the key is literally "local" or "peer", so `.side` and
// `.group` carry the same value.
export function tiles(groups, placement) {
  return groups.order.flatMap((key) =>
    groups.byKey[key].displays.map((d) => ({
      ...d,
      group: key,
      side: key,
      x: placement.positions[d.id][0],
      y: placement.positions[d.id][1],
    })),
  );
}

function withPositions(placement, update) {
  const positions = { ...placement.positions };
  for (const [id, value] of Object.entries(update)) positions[id] = [...value];
  return { positions };
}

// `moving` names the group being dragged, as `{ group: key }` or, for the two-computer callers that
// still use it, `{ side: "local" | "peer" }`.
function movingKey(groups, moving) {
  const key = moving?.group ?? moving?.side;
  return groups && typeof key === "string" && Object.hasOwn(groups.byKey, key) ? key : null;
}

// A move is always one whole computer's block; `moving` names which one.
export function movingIds(groups, moving) {
  const key = groups && movingKey(groups, moving);
  return key ? groups.byKey[key].displays.map((d) => d.id) : [];
}

export function movePlacement(groups, placement, moving, delta) {
  if (!isPlacement(groups, placement) || !point(delta)) return placement;
  const update = {};
  for (const id of movingIds(groups, moving))
    update[id] = [placement.positions[id][0] + delta[0], placement.positions[id][1] + delta[1]];
  return withPositions(placement, update);
}

// --- geometry ------------------------------------------------------------

export function arrangementGeometry(groups, placement) {
  const empty = { groups, placement, tiles: [], seams: [], connected: false };
  if (!groups || !isPlacement(groups, placement))
    return { ...empty, valid: false, message: "Check the displays before arranging them." };
  const all = tiles(groups, placement);
  for (const key of groups.order) {
    const displays = groups.byKey[key].displays;
    if (displays.some((a, i) => displays.slice(i + 1).some((b) => overlaps(a, b)))) {
      return {
        ...empty,
        tiles: all,
        valid: false,
        message: "Mirrored or overlapping displays need to be arranged in system settings first.",
      };
    }
  }
  if (all.some((a, i) => all.slice(i + 1).some((b) => overlaps(a, b)))) {
    return {
      ...empty,
      tiles: all,
      valid: false,
      message: "Move the computer groups beside each other, without overlap.",
    };
  }
  const seams = [];
  for (let i = 0; i < groups.order.length; i += 1)
    for (let j = i + 1; j < groups.order.length; j += 1) {
      const fromGroup = groups.order[i];
      const toGroup = groups.order[j];
      const from = all.filter((t) => t.group === fromGroup);
      const to = all.filter((t) => t.group === toGroup);
      for (const a of from)
        for (const b of to)
          for (const c of contacts(a, b)) seams.push({ ...c, fromGroup, toGroup });
    }
  if (seams.length > MAX_SEAMS)
    return {
      ...empty,
      tiles: all,
      valid: false,
      message: "This arrangement has too many separate crossings.",
    };
  const { connected, unreachable } = groupConnectivity(groups.order, seams);
  return {
    ...empty,
    tiles: all,
    valid: true,
    seams,
    connected,
    message: connected
      ? "Highlighted edges let the pointer cross in both directions."
      : disconnectedMessage(groups.order, unreachable),
  };
}

// Whether every group is reachable from the others through the seams that were actually found, and
// which ones are not, named for the message.
function groupConnectivity(order, seams) {
  const adjacency = new Map(order.map((key) => [key, new Set()]));
  for (const s of seams) {
    adjacency.get(s.fromGroup)?.add(s.toGroup);
    adjacency.get(s.toGroup)?.add(s.fromGroup);
  }
  const reached = new Set([order[0]]);
  const queue = [order[0]];
  while (queue.length) {
    const key = queue.pop();
    for (const next of adjacency.get(key) ?? [])
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
  }
  return {
    connected: reached.size === order.length,
    unreachable: order.filter((k) => !reached.has(k)),
  };
}

function disconnectedMessage(order, unreachable) {
  if (order.length === 2) return "Drag a computer group until its displays touch the other group.";
  const names = joinNames(unreachable);
  return unreachable.length === 1
    ? `${names} is not connected to the rest.`
    : `${names} are not connected to the rest.`;
}

export function joinNames(list) {
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

function contacts(a, b) {
  const found = [];
  const y0 = Math.max(a.y, b.y),
    y1 = Math.min(bottom(a), bottom(b));
  const x0 = Math.max(a.x, b.x),
    x1 = Math.min(right(a), right(b));
  if (y1 - y0 > EPSILON) {
    if (near(right(a), b.x)) found.push(seam(a, b, "right", "left", y0, y1, right(a), true));
    if (near(a.x, right(b))) found.push(seam(a, b, "left", "right", y0, y1, a.x, true));
  }
  if (x1 - x0 > EPSILON) {
    if (near(bottom(a), b.y)) found.push(seam(a, b, "bottom", "top", x0, x1, bottom(a), false));
    if (near(a.y, bottom(b))) found.push(seam(a, b, "top", "bottom", x0, x1, a.y, false));
  }
  return found;
}
function seam(a, b, fromEdge, toEdge, begin, end, fixed, vertical) {
  const span = (r) =>
    [begin, end].map((p) =>
      Math.max(0, Math.min(1, (p - (vertical ? r.y : r.x)) / (vertical ? r.height : r.width))),
    );
  return {
    fromDisplay: a.id,
    toDisplay: b.id,
    fromEdge,
    toEdge,
    fromSpan: span(a),
    toSpan: span(b),
    start: vertical ? [fixed, begin] : [begin, fixed],
    end: vertical ? [fixed, end] : [end, fixed],
  };
}
function sameSeam(a, b) {
  return (
    ["fromDisplay", "toDisplay", "fromEdge", "toEdge"].every((k) => a[k] === b[k]) &&
    ["fromSpan", "toSpan"].every((k) => (a[k] ?? [0, 1]).every((v, i) => near(v, b[k][i])))
  );
}

export function seamCrossings(seams) {
  return seams.map((s, i) => ({
    id: `seam-${i + 1}`,
    fromDisplay: s.fromDisplay,
    fromEdge: s.fromEdge,
    fromSpan: [...s.fromSpan],
    toDisplay: s.toDisplay,
    toEdge: s.toEdge,
    toSpan: [...s.toSpan],
  }));
}

// --- snapping and drop resolution ----------------------------------------

// Nudges the moving computer's block onto a nearby edge of another one.
export function snapPlacement(groups, placement, moving, distance = 0) {
  if (!isPlacement(groups, placement) || !Number.isFinite(distance) || distance <= 0)
    return placement;
  const ids = new Set(movingIds(groups, moving));
  if (!ids.size) return placement;
  const all = tiles(groups, placement);
  const carried = all.filter((t) => ids.has(t.id));
  const fixed = all.filter((t) => !ids.has(t.id));
  // Each axis snaps on its own, so a block can line up sideways and vertically in one drop.
  const best = { x: null, y: null };
  for (const a of fixed)
    for (const b of carried) {
      for (const [axis, shift] of [
        ["x", right(a) - b.x],
        ["x", a.x - right(b)],
        ["y", bottom(a) - b.y],
        ["y", a.y - bottom(b)],
      ]) {
        if (
          Math.abs(shift) > distance ||
          (best[axis] !== null && Math.abs(shift) >= Math.abs(best[axis]))
        )
          continue;
        if (touchesAcross(axis, a, b, shift)) best[axis] = shift;
      }
    }
  for (const delta of [
    [best.x ?? 0, best.y ?? 0],
    [best.x ?? 0, 0],
    [0, best.y ?? 0],
  ]) {
    if (delta[0] === 0 && delta[1] === 0) continue;
    const snapped = movePlacement(groups, placement, moving, delta);
    if (arrangementGeometry(groups, snapped).valid) return snapped;
  }
  return placement;
}

function touchesAcross(axis, a, b, shift) {
  const moved = axis === "x" ? { ...b, x: b.x + shift } : { ...b, y: b.y + shift };
  return axis === "x"
    ? Math.min(bottom(a), bottom(moved)) - Math.max(a.y, moved.y) > EPSILON
    : Math.min(right(a), right(moved)) - Math.max(a.x, moved.x) > EPSILON;
}

// A drop is legal wherever it does not overlap anything and the moved block touches at least one
// other block; it does not need to reach every group; that is Apply's job (see sharing-model.mjs's
// validateLayout), and for exactly two groups the two requirements are the same thing.
function movingTouchesOther(groups, moving, geometry) {
  const key = movingKey(groups, moving);
  return Boolean(key) && geometry.seams.some((s) => s.fromGroup === key || s.toGroup === key);
}

// A drop only commits where it is legal: the moved block must actually touch another one.
export function resolvePlacement(groups, placement, moving) {
  if (!isPlacement(groups, placement)) return null;
  const geometry = arrangementGeometry(groups, placement);
  if (geometry.valid && movingTouchesOther(groups, moving, geometry)) return placement;
  const ids = new Set(movingIds(groups, moving));
  if (!ids.size) return null;
  const all = tiles(groups, placement);
  const carried = all.filter((t) => ids.has(t.id));
  const fixed = all.filter((t) => !ids.has(t.id));
  const seen = new Set();
  const candidates = [];
  const add = (dx, dy) => {
    const key = `${dx}|${dy}`;
    if (seen.has(key) || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    seen.add(key);
    candidates.push([dx, dy]);
  };
  for (const a of fixed)
    for (const b of carried) {
      const slideY = slides(0, a.y, a.height, b.y, b.height);
      const slideX = slides(0, a.x, a.width, b.x, b.width);
      for (const dx of [right(a) - b.x, a.x - right(b)]) for (const dy of slideY) add(dx, dy);
      for (const dy of [bottom(a) - b.y, a.y - bottom(b)]) for (const dx of slideX) add(dx, dy);
    }
  const eligible = candidates
    .map((delta) => ({ delta, placement: movePlacement(groups, placement, moving, delta) }))
    .filter((c) => {
      if (!isPlacement(groups, c.placement)) return false;
      const g = arrangementGeometry(groups, c.placement);
      return g.valid && movingTouchesOther(groups, moving, g);
    });
  if (!eligible.length) return null;
  eligible.sort((a, b) => Math.hypot(...a.delta) - Math.hypot(...b.delta));
  return eligible[0].placement;
}

// Deltas along a seam: keep the current slide where it still overlaps, else align or centre the edges.
function slides(requested, aStart, aSpan, bStart, bSpan) {
  const margin = Math.min(MIN_CONTACT, aSpan / 2, bSpan / 2);
  return [
    clamp(requested, aStart - bStart - bSpan + margin, aStart + aSpan - bStart - margin),
    aStart - bStart,
    aStart + aSpan - bStart - bSpan,
    aStart + aSpan / 2 - bStart - bSpan / 2,
  ];
}

// Places the peer computer's whole block beside the local one. Two-computer only; for more computers
// see `chainPlacement` and `placeNewGroup`.
export function placeGroup(groups, side = "right") {
  if (!groups || !Object.hasOwn(OPPOSITE, side)) return null;
  const horizontal = side === "left" || side === "right";
  const reference = horizontal
    ? [
        side === "right" ? groups.local.width : -groups.peer.width,
        (groups.local.height - groups.peer.height) / 2,
      ]
    : [
        (groups.local.width - groups.peer.width) / 2,
        side === "bottom" ? groups.local.height : -groups.peer.height,
      ];
  const candidates = [reference];
  for (const a of groups.local.displays)
    for (const b of groups.peer.displays) {
      candidates.push(
        horizontal
          ? [
              side === "right" ? right(a) - b.x : a.x - right(b),
              a.y + a.height / 2 - b.y - b.height / 2,
            ]
          : [
              a.x + a.width / 2 - b.x - b.width / 2,
              side === "bottom" ? bottom(a) - b.y : a.y - bottom(b),
            ],
      );
    }
  const eligible = candidates.filter(
    (candidate) => arrangementGeometry(groups, groupedPlacement(groups, candidate)).connected,
  );
  eligible.sort((a, b) => separation(a, reference) - separation(b, reference));
  return groupedPlacement(groups, eligible[0] ?? reference);
}

// Adds one more group to a placement that already covers some of `groups`' members, beside whatever
// is already placed: no overlap, and touching at least one already-placed display. Used both to build
// the very first layout one group at a time (see `chainPlacement`) and to seat a computer that joins
// an arrangement already in progress.
export function placeNewGroup(groups, placement, key, side = "right") {
  if (!groups?.byKey?.[key] || !placement?.positions || !Object.hasOwn(OPPOSITE, side)) return null;
  const incoming = groups.byKey[key];
  if (incoming.displays.some((d) => Object.hasOwn(placement.positions, d.id))) return null;
  const placedTiles = placedTilesOf(groups, placement);
  if (!placedTiles.length) return null;
  const bounds = arrangementBounds(placedTiles);
  const horizontal = side === "left" || side === "right";
  const reference = horizontal
    ? [
        side === "right" ? bounds.x + bounds.width : bounds.x - incoming.width,
        bounds.y + (bounds.height - incoming.height) / 2,
      ]
    : [
        bounds.x + (bounds.width - incoming.width) / 2,
        side === "bottom" ? bounds.y + bounds.height : bounds.y - incoming.height,
      ];
  const candidates = [reference];
  for (const a of placedTiles)
    for (const b of incoming.displays)
      candidates.push(
        horizontal
          ? [
              side === "right" ? right(a) - b.x : a.x - right(b),
              a.y + a.height / 2 - b.y - b.height / 2,
            ]
          : [
              a.x + a.width / 2 - b.x - b.width / 2,
              side === "bottom" ? bottom(a) - b.y : a.y - bottom(b),
            ],
      );
  const place = (candidate) => {
    const positions = { ...placement.positions };
    for (const d of incoming.displays) positions[d.id] = [d.x + candidate[0], d.y + candidate[1]];
    return { positions };
  };
  const eligible = candidates.filter((candidate) => {
    const attempt = place(candidate);
    const newTiles = incoming.displays.map((d) => ({
      ...d,
      x: attempt.positions[d.id][0],
      y: attempt.positions[d.id][1],
    }));
    if (newTiles.some((a, i) => newTiles.slice(i + 1).some((b) => overlaps(a, b)))) return false;
    if (placedTiles.some((a) => newTiles.some((b) => overlaps(a, b)))) return false;
    return placedTiles.some((a) => newTiles.some((b) => contacts(a, b).length > 0));
  });
  eligible.sort((a, b) => separation(a, reference) - separation(b, reference));
  return place(eligible[0] ?? reference);
}

function placedTilesOf(groups, placement) {
  const placed = [];
  for (const key of groups.order)
    for (const d of groups.byKey[key].displays)
      if (Object.hasOwn(placement.positions, d.id))
        placed.push({ ...d, x: placement.positions[d.id][0], y: placement.positions[d.id][1] });
  return placed;
}

// The first layout for a fresh group of any size: places each group in turn, beside whatever came
// before it, so the result is one connected chain from the first group to the last.
export function chainPlacement(groups, side = "right") {
  if (!groups || !Array.isArray(groups.order) || !groups.order.length) return null;
  const first = groups.byKey[groups.order[0]];
  const positions = {};
  for (const d of first.displays) positions[d.id] = [d.x, d.y];
  let placement = { positions };
  for (const key of groups.order.slice(1)) {
    placement = placeNewGroup(groups, placement, key, side);
    if (!placement) return null;
  }
  return isPlacement(groups, placement) ? placement : null;
}

// --- saved layouts -------------------------------------------------------

// Recover a saved translation from a list of crossings, even when they connect different pairs of
// groups: each crossing implies the offset between the two groups it touches, and a breadth-first
// walk from the anchor chains those offsets together. Every group must be reachable this way, and
// the whole placement must reproduce exactly the given crossings, or nothing is returned.
export function placementFromCrossings(groups, crossings) {
  if (!groups || !Array.isArray(groups.order) || !groups.order.length) return null;
  if (!Array.isArray(crossings) || !crossings.length) return null;
  const anchor = groups.order[0];
  const edges = new Map(groups.order.map((key) => [key, []]));
  for (const crossing of crossings) {
    const rel = relativeGroupOffset(groups, crossing);
    if (!rel) return null;
    const { fromGroup, toGroup, offset } = rel;
    edges.get(fromGroup).push({ other: toGroup, offset });
    edges.get(toGroup).push({ other: fromGroup, offset: [-offset[0], -offset[1]] });
  }
  const offsets = { [anchor]: [0, 0] };
  const queue = [anchor];
  while (queue.length) {
    const key = queue.shift();
    for (const edge of edges.get(key) ?? []) {
      if (Object.hasOwn(offsets, edge.other)) continue;
      offsets[edge.other] = [offsets[key][0] + edge.offset[0], offsets[key][1] + edge.offset[1]];
      queue.push(edge.other);
    }
  }
  if (groups.order.some((key) => !Object.hasOwn(offsets, key))) return null;
  const { [anchor]: _anchorOffset, ...rest } = offsets;
  const placement = groupedPlacement(groups, rest);
  return placement && matchesCrossings(groups, placement, crossings) ? placement : null;
}

// The offset that must be added to `fromGroup`'s offset to get `toGroup`'s, computed from the two
// groups' own native (unshifted) coordinates, given one crossing between a display in each.
function relativeGroupOffset(groups, crossing) {
  const fromGroup = groupOfDisplay(groups, crossing?.fromDisplay);
  const toGroup = groupOfDisplay(groups, crossing?.toDisplay);
  if (!fromGroup || !toGroup || fromGroup === toGroup) return null;
  if (OPPOSITE[crossing.fromEdge] !== crossing.toEdge) return null;
  const a = groups.byKey[fromGroup].displays.find((d) => d.id === crossing.fromDisplay);
  const b = groups.byKey[toGroup].displays.find((d) => d.id === crossing.toDisplay);
  if (!a || !b) return null;
  const fromSpan = crossing.fromSpan ?? [0, 1];
  const toSpan = crossing.toSpan ?? [0, 1];
  const vertical = crossing.fromEdge === "left" || crossing.fromEdge === "right";
  const offset = vertical
    ? [
        (crossing.fromEdge === "right" ? right(a) : a.x) -
          (crossing.toEdge === "right" ? right(b) : b.x),
        a.y + a.height * fromSpan[0] - b.y - b.height * toSpan[0],
      ]
    : [
        a.x + a.width * fromSpan[0] - b.x - b.width * toSpan[0],
        (crossing.fromEdge === "bottom" ? bottom(a) : a.y) -
          (crossing.toEdge === "bottom" ? bottom(b) : b.y),
      ];
  return { fromGroup, toGroup, offset };
}

function groupOfDisplay(groups, id) {
  if (typeof id !== "string") return null;
  for (const key of groups.order)
    if (groups.byKey[key].displays.some((d) => d.id === id)) return key;
  return null;
}

export function matchesCrossings(groups, placement, crossings) {
  const geometry = arrangementGeometry(groups, placement);
  if (!geometry.connected || geometry.seams.length !== crossings.length) return false;
  return crossings.every((c) => geometry.seams.some((s) => sameSeam(c, s)));
}

// Saved positions win over crossings; a save may omit positions and still reconstruct from them.
export function placementFromLayout(groups, arrangement, crossings) {
  if (!groups) return null;
  const saved =
    arrangement && typeof arrangement === "object" && Array.isArray(arrangement.positions)
      ? arrangement
      : null;
  if (saved) {
    const positions = {};
    for (const entry of saved.positions) {
      if (
        !entry ||
        typeof entry.display !== "string" ||
        !point([entry.x, entry.y]) ||
        positions[entry.display]
      )
        return null;
      positions[entry.display] = [entry.x, entry.y];
    }
    const placement = { positions };
    if (isPlacement(groups, placement)) {
      if (!placementOffsets(groups, placement)) return null;
      return !crossings || matchesCrossings(groups, placement, crossings) ? placement : null;
    }
    // Positions that do not cover every display (a save from before positions existed) fall back
    // to reconstructing the translation from the crossings alone.
  }
  return placementFromCrossings(groups, crossings);
}

export function layoutArrangement(placement, hidden = []) {
  if (!placement) return null;
  const positions = Object.entries(placement.positions)
    .toSorted(([a], [b]) => byLocale(a, b))
    .map(([display, [x, y]]) => ({ display, x, y }));
  // Always listed, even empty: a layout that shows every display must restore that way.
  return { positions, hidden: hidden.toSorted(byLocale) };
}

// --- plain-language description -----------------------------------------

export function describeArrangement(arrangement) {
  if (!arrangement?.connected || !arrangement.seams?.length) return arrangement?.message ?? "";
  const [first] = arrangement.seams;
  const from = displayName(arrangement.groups, first.fromGroup, first.fromDisplay);
  const to = displayName(arrangement.groups, first.toGroup, first.toDisplay);
  return arrangement.seams.length === 1
    ? `The pointer crosses on the ${first.fromEdge} edge of ${from}, into ${to}.`
    : `The pointer crosses on ${arrangement.seams.length} edges, starting at the ${first.fromEdge} edge of ${from}.`;
}

function displayName(groups, groupKeyValue, id) {
  return groups?.byKey?.[groupKeyValue]?.displays.find((d) => d.id === id)?.name || "that display";
}

export function formatSize(width, height) {
  return `${Math.round(width)} × ${Math.round(height)}`;
}

export function spokenSize(width, height) {
  return `${Math.round(width)} by ${Math.round(height)}`;
}

// --- canvas fitting ------------------------------------------------------

export function arrangementBounds(all) {
  const x = Math.min(...all.map((t) => t.x));
  const y = Math.min(...all.map((t) => t.y));
  return {
    x,
    y,
    width: Math.max(1, Math.max(...all.map(right)) - x),
    height: Math.max(1, Math.max(...all.map(bottom)) - y),
  };
}

// Insets keep a label band above and below the displays, so no label is drawn off the canvas.
export function innerBox(stage, insets = VIEW_INSETS) {
  return {
    x: insets.left,
    y: insets.top,
    width: Math.max(1, stage.width - insets.left - insets.right),
    height: Math.max(1, stage.height - insets.top - insets.bottom),
  };
}

export function fitTransform(all, stage, insets = VIEW_INSETS) {
  const bounds = arrangementBounds(all);
  const box = innerBox(stage, insets);
  const scale = Math.min(box.width / bounds.width, box.height / bounds.height);
  return {
    scale,
    originX: box.x + (box.width - bounds.width * scale) / 2 - bounds.x * scale,
    originY: box.y + (box.height - bounds.height * scale) / 2 - bounds.y * scale,
  };
}

export function tileRects(all, transform) {
  const rects = {};
  for (const t of all)
    rects[t.id] = {
      x: transform.originX + t.x * transform.scale,
      y: transform.originY + t.y * transform.scale,
      width: t.width * transform.scale,
      height: t.height * transform.scale,
    };
  return rects;
}

// The box around each group's displays, where its label and its group drag live. Keyed by whatever
// `tiles()` tagged each one with (`.group`, which for a two-computer arrangement is "local"/"peer").
export function groupRects(all, transform) {
  const rects = {};
  for (const key of new Set(all.map((t) => t.group ?? t.side))) {
    const own = all.filter((t) => (t.group ?? t.side) === key);
    if (!own.length) continue;
    const bounds = arrangementBounds(own);
    rects[key] = {
      x: transform.originX + bounds.x * transform.scale,
      y: transform.originY + bounds.y * transform.scale,
      width: bounds.width * transform.scale,
      height: bounds.height * transform.scale,
    };
  }
  return rects;
}

// The two-computer name for `groupRects`, kept for the callers that still spell it that way.
export function sideRects(all, transform) {
  return groupRects(all, transform);
}

// Keep the scale a nudge was made at and only slide the view, so the canvas never rescales under an edit.
export function constrainTransform(all, transform, stage, insets = VIEW_INSETS) {
  if (!transform || !Number.isFinite(transform.scale) || transform.scale <= 0) return null;
  const box = innerBox(stage, insets);
  const bounds = arrangementBounds(all);
  const width = bounds.width * transform.scale;
  const height = bounds.height * transform.scale;
  if (width > box.width + 1 || height > box.height + 1) return null;
  return {
    scale: transform.scale,
    originX: clamp(
      transform.originX,
      box.x - bounds.x * transform.scale,
      box.x + box.width - width - bounds.x * transform.scale,
    ),
    originY: clamp(
      transform.originY,
      box.y - bounds.y * transform.scale,
      box.y + box.height - height - bounds.y * transform.scale,
    ),
  };
}

export function transformFits(all, transform, stage, insets = VIEW_INSETS) {
  if (!transform || !Number.isFinite(transform.scale) || transform.scale <= 0) return false;
  const box = innerBox(stage, insets);
  return Object.values(tileRects(all, transform)).every(
    (rect) =>
      rect.x >= box.x - 1 &&
      rect.y >= box.y - 1 &&
      rect.x + rect.width <= box.x + box.width + 1 &&
      rect.y + rect.height <= box.y + box.height + 1,
  );
}

export function sameTransform(a, b) {
  return (
    Boolean(a && b) &&
    Math.abs(a.scale - b.scale) <= Math.max(a.scale, b.scale) * 1e-3 &&
    Math.abs(a.originX - b.originX) <= 0.5 &&
    Math.abs(a.originY - b.originY) <= 0.5
  );
}

// --- labels --------------------------------------------------------------

// Above the group when that band is free, otherwise below it, otherwise tucked inside on a plate.
export function labelPlacement(self, other, stage, size, insets = VIEW_INSETS, avoid = []) {
  const x = clamp(
    self.x,
    insets.left,
    Math.max(insets.left, stage.width - insets.right - size.width),
  );
  const blocked = [other, ...avoid].filter(Boolean);
  const candidates = [
    { x, y: self.y - LABEL_GAP - size.height, placement: "above" },
    { x, y: self.y + self.height + LABEL_GAP, placement: "below" },
  ];
  for (const candidate of candidates) {
    const box = { ...candidate, width: size.width, height: size.height };
    if (box.y < 0 || box.y + box.height > stage.height) continue;
    if (blocked.some((rect) => intersects(box, rect))) continue;
    return candidate;
  }
  return { x: self.x + LABEL_GAP, y: self.y + LABEL_GAP, placement: "inside" };
}

export function truncateToWidth(value, maxWidth, measure) {
  const steps = truncationSteps(value, maxWidth);
  let step = steps.next();
  while (!step.done) step = steps.next(measure(step.value));
  return step.value;
}

// truncateToWidth one measurement at a time: yields each text to measure, takes its width back and
// returns the shortened text, so many texts' candidates can share one layout per round.
export function* truncationSteps(value, maxWidth) {
  const characters = Array.from(String(value ?? ""));
  if (!characters.length || !Number.isFinite(maxWidth) || maxWidth <= 0) return "";
  if ((yield characters.join("")) <= maxWidth) return characters.join("");
  let low = 0;
  let high = characters.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((yield `${characters.slice(0, middle).join("")}…`) <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return low > 0 ? `${characters.slice(0, low).join("")}…` : "";
}

function intersects(a, b) {
  return (
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 0 &&
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 0
  );
}

function right(d) {
  return d.x + d.width;
}
function bottom(d) {
  return d.y + d.height;
}
function overlaps(a, b) {
  return (
    Math.min(right(a), right(b)) - Math.max(a.x, b.x) > EPSILON &&
    Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y) > EPSILON
  );
}
function near(a, b) {
  return Math.abs(a - b) <= EPSILON;
}
function point(value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n) => Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE)
  );
}
function separation(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}
function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}
