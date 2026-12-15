import assert from "node:assert/strict";
import test from "node:test";

import { installFakeDom } from "./fake-dom.test-support.mjs";

const { document } = installFakeDom();
const { createAccordion, forgetPanels, presence } = await import("./accordion.mjs");
const { changedAgo } = await import("./dom.mjs");
const { forgetComputerMotion, forgetLayoutRows, nameButton } = await import("./computer-card.mjs");
const { layoutRowKey } = await import("./computer-card-model.mjs");

test("forgetting a computer releases its inspector's disclosures and keeps the others", () => {
  const ours = "c".repeat(64);
  const theirs = "d".repeat(64);
  const host = document.createElement("div");
  document.body.append(host);
  host.append(
    presence(`inspector-${ours}-notice`, document.createElement("p")),
    createAccordion(`layouts-${ours}`, "computer-layouts", "Layouts"),
    createAccordion(`layouts-${theirs}`, "computer-layouts", "Layouts"),
  );
  forgetComputerMotion(ours);
  assert.equal(forgetPanels(ours), 0);
  assert.equal(forgetPanels(theirs), 1);
});

const ctx = (renamePending) => ({ renamePending, actions: { startRename() {} } });

test("another computer's name cannot be edited while a rename is saving", () => {
  const computer = { fingerprint: "e".repeat(64), name: "Studio" };
  assert.equal(nameButton(ctx(null), computer, "Studio").disabled, false);
  assert.equal(nameButton(ctx("f".repeat(64)), computer, "Studio").disabled, true);
});

const keys = (fingerprint) => [
  `switch-share-${fingerprint}`,
  `switch-control-${fingerprint}-in`,
  `hint-control-${fingerprint}-out`,
  `inspector-${fingerprint}-name`,
];

test("forgetting a computer drops every motion record its card keyed by it", () => {
  const ours = "1".repeat(64);
  const theirs = "2".repeat(64);
  for (const key of [...keys(ours), ...keys(theirs)]) {
    changedAgo(key, false);
    changedAgo(key, true);
  }
  forgetComputerMotion(ours);
  for (const key of keys(ours)) assert.equal(changedAgo(key, true), Infinity, key);
  for (const key of keys(theirs)) assert.ok(changedAgo(key, true) < Infinity, key);
});

test("a deleted arrangement lets go of its row's motion and keeps the rest", () => {
  const pc = "3".repeat(64);
  const desk = { name: "Desk", members: null };
  const desk2 = { name: "Desk 2", members: null };
  const rowKeys = (entry) => {
    const key = layoutRowKey(pc, entry.name, entry.members);
    return [`layout-${key}-fits`, `layout-forget-${key}`, `label-layout-forget-${key}`];
  };
  for (const key of [...rowKeys(desk), ...rowKeys(desk2)]) {
    changedAgo(key, false);
    changedAgo(key, true);
  }
  forgetLayoutRows(pc, [desk, desk2], [desk2]);
  for (const key of rowKeys(desk)) assert.equal(changedAgo(key, true), Infinity, key);
  for (const key of rowKeys(desk2)) assert.ok(changedAgo(key, true) < Infinity, key);
});
