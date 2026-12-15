import assert from "node:assert/strict";
import test from "node:test";

import {
  canCheck,
  canInstall,
  checkHint,
  installHint,
  isNewerRead,
  normalizeUpdatesView,
  updatesStatusText,
  withSharingActive,
} from "./updates-model.mjs";

const base = {
  automatic: true,
  phase: "idle",
  currentVersion: "0.1.0",
  buildCommit: "03b045812",
  availableVersion: null,
  notes: null,
  progressPercent: null,
  message: "",
  checkedSecondsAgo: null,
  host: "github.com",
  sharingActive: false,
};

test("a full view normalizes to itself", () => {
  assert.deepEqual(normalizeUpdatesView(base), base);
});

const defaults = { ...base, automatic: false, currentVersion: "", buildCommit: "" };

test("missing or malformed fields fall back to safe defaults", () => {
  assert.deepEqual(normalizeUpdatesView(null), defaults);
  assert.deepEqual(normalizeUpdatesView({}), defaults);
  assert.equal(normalizeUpdatesView({ phase: "mid-flight" }).phase, "idle");
  assert.equal(normalizeUpdatesView({ automatic: "yes" }).automatic, false);
  assert.equal(normalizeUpdatesView({ currentVersion: 12 }).currentVersion, "");
  assert.equal(normalizeUpdatesView({ host: 12 }).host, "github.com");
});

test("automatic stays off unless the backend confirms consent", () => {
  assert.equal(normalizeUpdatesView({ automatic: false }).automatic, false);
  assert.equal(normalizeUpdatesView({}).automatic, false);
});

test("numbers are clamped and out-of-range strings become null", () => {
  assert.equal(normalizeUpdatesView({ progressPercent: 140 }).progressPercent, 100);
  assert.equal(normalizeUpdatesView({ progressPercent: -5 }).progressPercent, 0);
  assert.equal(normalizeUpdatesView({ progressPercent: 42.6 }).progressPercent, 43);
  assert.equal(normalizeUpdatesView({ progressPercent: "nope" }).progressPercent, null);
  assert.equal(normalizeUpdatesView({ checkedSecondsAgo: -30 }).checkedSecondsAgo, 0);
  assert.equal(normalizeUpdatesView({ checkedSecondsAgo: 90 }).checkedSecondsAgo, 90);
});

test("status text follows the phase", () => {
  assert.equal(updatesStatusText({ ...base, phase: "idle" }), "Not checked yet.");
  assert.equal(
    updatesStatusText({ ...base, phase: "idle", checkedSecondsAgo: 125 }),
    "Checked 2 minutes ago.",
  );
  assert.equal(
    updatesStatusText({ ...base, phase: "idle", checkedSecondsAgo: 5 }),
    "Checked 1 minutes ago.",
  );
  assert.equal(updatesStatusText({ ...base, phase: "checking" }), "Checking github.com…");
  assert.equal(updatesStatusText({ ...base, phase: "upToDate" }), "MonHop is up to date.");
  assert.equal(
    updatesStatusText({ ...base, phase: "available", availableVersion: "0.2.0", automatic: true }),
    "MonHop 0.2.0 is available. Downloading…",
  );
  assert.equal(
    updatesStatusText({
      ...base,
      phase: "available",
      availableVersion: "0.2.0",
      automatic: false,
    }),
    "MonHop 0.2.0 is available.",
  );
  assert.equal(
    updatesStatusText({
      ...base,
      phase: "downloading",
      availableVersion: "0.2.0",
      progressPercent: 42,
    }),
    "Downloading MonHop 0.2.0… 42%",
  );
  assert.equal(
    updatesStatusText({ ...base, phase: "downloading", availableVersion: "0.2.0" }),
    "Downloading MonHop 0.2.0… 0%",
  );
  assert.equal(
    updatesStatusText({ ...base, phase: "ready", availableVersion: "0.2.0" }),
    "MonHop 0.2.0 is ready to install.",
  );
  assert.equal(
    updatesStatusText({ ...base, phase: "failed", message: "No network." }),
    "No network.",
  );
  assert.equal(
    updatesStatusText({ ...base, phase: "failed", message: "" }),
    "The update check did not finish.",
  );
});

test("checking is allowed unless a check or download is already running", () => {
  assert.equal(canCheck({ ...base, phase: "idle" }), true);
  assert.equal(canCheck({ ...base, phase: "upToDate" }), true);
  assert.equal(canCheck({ ...base, phase: "available" }), true);
  assert.equal(canCheck({ ...base, phase: "ready" }), true);
  assert.equal(canCheck({ ...base, phase: "failed" }), true);
  assert.equal(canCheck({ ...base, phase: "checking" }), false);
  assert.equal(canCheck({ ...base, phase: "downloading" }), false);
});

test("installing needs a ready build and no active sharing session", () => {
  assert.equal(canInstall({ ...base, phase: "ready" }), true);
  assert.equal(canInstall({ ...base, phase: "ready", sharingActive: true }), false);
  assert.equal(canInstall({ ...base, phase: "downloading" }), false);
  assert.equal(canInstall({ ...base, phase: "idle" }), false);
});

test("the install hint only appears when sharing blocks a ready install", () => {
  assert.equal(
    installHint({ ...base, phase: "ready", sharingActive: true }),
    "Pause sharing to restart now, or it installs when you quit MonHop.",
  );
  assert.equal(installHint({ ...base, phase: "ready", sharingActive: false }), "");
  assert.equal(installHint({ ...base, phase: "downloading", sharingActive: true }), "");
});

test("the check hint only appears when sharing is all that blocks Check now", () => {
  for (const phase of ["idle", "upToDate", "available", "failed"])
    assert.equal(checkHint({ ...base, phase, sharingActive: true }), "Pause sharing to check now.");
  assert.equal(checkHint({ ...base, phase: "idle", sharingActive: false }), "");
  // A ready build shows Restart to update and its own hint; a running step is its own reason.
  for (const phase of ["ready", "checking", "downloading", "installing"])
    assert.equal(checkHint({ ...base, phase, sharingActive: true }), "", phase);
});

test("installing cannot start another check or install", () => {
  const view = { ...base, phase: "installing", availableVersion: "0.2.0" };
  assert.equal(normalizeUpdatesView(view).phase, "installing");
  assert.equal(updatesStatusText(view), "Installing MonHop 0.2.0…");
  assert.equal(canCheck(view), false);
  assert.equal(canInstall(view), false);
});

test("checking is disabled while sharing is active", () => {
  assert.equal(canCheck({ ...base, sharingActive: true }), false);
});

test("a failed install stays retryable and explains the failure", () => {
  const view = { ...base, phase: "ready", message: "The app could not be replaced." };
  assert.equal(updatesStatusText(view), "The app could not be replaced.");
  assert.equal(canInstall(view), true);
});

test("a refused check explains why no request started", () => {
  assert.equal(
    updatesStatusText({ ...base, message: "Pause sharing first." }),
    "Pause sharing first.",
  );
});

test("the update buttons follow the newest sharing view, not the one the updates view sampled", () => {
  const sampledWhileSharing = normalizeUpdatesView({ phase: "ready", sharingActive: true });
  const stopped = withSharingActive(sampledWhileSharing, false);
  assert.equal(canInstall(stopped), true);
  assert.equal(installHint(stopped), "");
  const sampledIdle = normalizeUpdatesView({ phase: "upToDate", sharingActive: false });
  const started = withSharingActive(sampledIdle, true);
  assert.equal(canCheck(started), false);
  assert.match(checkHint(started), /Pause sharing/);
  // No sharing view read yet: the updates view's own answer stands.
  assert.equal(withSharingActive(sampledWhileSharing, undefined), sampledWhileSharing);
  // A sharing view read before this updates view is older news.
  assert.equal(withSharingActive(sampledWhileSharing, false, false), sampledWhileSharing);
});

test("an updates reply asked before the newest event never replaces it", () => {
  let readSequence = 0;
  let held = { view: null, at: 0 };
  const accept = (view, askedAt = ++readSequence) => {
    if (isNewerRead(askedAt, held.at)) held = { view, at: askedAt };
  };
  const statusAsked = ++readSequence;
  accept({ phase: "ready", sharingActive: true });
  accept({ phase: "idle", sharingActive: false }, statusAsked);
  assert.deepEqual(held.view, { phase: "ready", sharingActive: true });
  accept({ phase: "idle", sharingActive: false });
  assert.equal(held.view.phase, "idle");
});
