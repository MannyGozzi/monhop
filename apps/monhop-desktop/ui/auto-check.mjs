const INCOMPLETE_CHECK_MESSAGE = "Some checks did not finish. Use refresh to try again.";

export function shouldStartAutomaticSnapshot({
  uiCheck,
  nativeAvailable,
  busy,
  checking,
  automaticFailed,
  trigger,
} = {}) {
  if (uiCheck || !nativeAvailable || busy || checking || automaticFailed) return false;
  if (trigger === "startup" || trigger === "focus") return true;
  return trigger === "entry";
}

export function snapshotCheckResult(snapshot, freshness) {
  if (Array.isArray(snapshot?.errors) && snapshot.errors.length > 0) {
    return { automaticFailed: true, freshness: INCOMPLETE_CHECK_MESSAGE };
  }
  return { automaticFailed: false, freshness };
}

// Pairing opens once for each network the user moves to. Only the network it is open on now
// counts, so returning to an earlier network opens it there again.
export function canOpenPairingOnEntry({
  uiCheck,
  nativeAvailable,
  busy,
  eligible,
  contextKey,
  openedKey,
} = {}) {
  return (
    !uiCheck &&
    nativeAvailable === true &&
    busy !== true &&
    eligible === true &&
    typeof contextKey === "string" &&
    contextKey.length > 0 &&
    contextKey !== openedKey
  );
}

export function recordPairingOpenContext(openedKey, contextKey) {
  return typeof contextKey === "string" && contextKey.length > 0 ? contextKey : openedKey;
}

export function selectedNetworkContextKey(selected) {
  if (!selected) return "";
  return JSON.stringify([
    selected.id,
    selected.address,
    selected.prefixLength,
    selected.networkName,
    selected.attachmentKnown,
    selected.up,
    selected.physical,
  ]);
}
