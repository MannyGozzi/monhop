import assert from "node:assert/strict";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { installFakeDom } from "./fake-dom.test-support.mjs";

const { document, event } = installFakeDom();
const { createCanvasMenu, createDisplaysPage, createSavedPage } =
  await import("./canvas-menus.mjs");
const { savedEntryKey } = await import("./canvas-menus-model.mjs");

// Every shell a test opened listens on the document, so each one is closed before the next test.
const shells = [];
test.afterEach(() => {
  for (const shell of shells.splice(0)) shell.hide();
});

function shellOn(pane, onDismiss = () => {}) {
  const shell = createCanvasMenu(pane, { onDismiss });
  shells.push(shell);
  return shell;
}

const PAIR = ["a".repeat(64), "b".repeat(64)];
const TRIO = [...PAIR, "c".repeat(64)];

function savedItem(name, members = PAIR) {
  const entry = { name, members, crossings: 1, layout: null, automatic: false, fits: false };
  return {
    key: savedEntryKey(entry),
    name,
    entry,
    crossings: 1,
    loadable: true,
    overwritable: true,
    tiles: [],
  };
}

// One pane with the menu shell and both pages, as the canvas builds them, and the deletes asked for.
function menuOnPane() {
  const pane = document.createElement("div");
  document.body.append(pane);
  const deleted = [];
  const actions = {
    deleteArrangement: (name, members) => deleted.push([name, members]),
    closeCanvasMenu() {},
    loadSavedArrangement() {},
    saveArrangement() {},
    useDisplay() {},
  };
  const shell = shellOn(pane);
  const saved = createSavedPage(() => actions);
  const displays = createDisplaysPage(() => actions);
  let items = [savedItem("Desk")];
  const common = { anchor: () => null, prefer: "above", align: "start", returnFocus: () => null };
  const showSaved = (next = items) => {
    items = next;
    shell.show({
      ...common,
      kind: "saved",
      page: saved,
      label: "Saved arrangements",
      openers: "[data-menu-opener]",
      update: () =>
        saved.update({
          items,
          busy: false,
          savable: true,
          canSave: true,
          tones: {},
          animate: false,
          members: PAIR,
        }),
    });
  };
  const showDisplays = () =>
    shell.show({
      ...common,
      kind: "displays",
      page: displays,
      label: "Displays in use",
      openers: "[data-menu-opener]",
      update: () => displays.update({ sections: [], scoped: false, busy: false, animate: false }),
    });
  const deleteButton = (key) => pane.querySelector(`[data-focus-key="${key}-delete"]`);
  return { pane, shell, deleted, showSaved, showDisplays, deleteButton };
}

test("a Delete armed before the menu showed other displays asks again when it comes back", () => {
  const menu = menuOnPane();
  const desk = savedItem("Desk");
  menu.showSaved();
  menu.deleteButton(desk.key).click();
  assert.deepEqual(menu.deleted, []);
  menu.showDisplays();
  menu.showSaved();
  menu.deleteButton(desk.key).click();
  assert.deepEqual(menu.deleted, [], "one press after coming back only asks again");
  menu.deleteButton(desk.key).click();
  assert.deepEqual(menu.deleted, [["Desk", PAIR]]);
});

test("a Delete armed for one set of computers is not armed for the same name in another", () => {
  const menu = menuOnPane();
  const pair = savedItem("Desk", PAIR);
  const trio = savedItem("Desk", TRIO);
  menu.showSaved([pair, trio]);
  assert.notEqual(menu.deleteButton(pair.key), menu.deleteButton(trio.key));
  menu.deleteButton(pair.key).click();
  assert.equal(menu.deleteButton(trio.key).getAttribute("aria-pressed"), "false");
  // The list moves on to another set of computers that also has a Desk: nothing stays armed.
  menu.showSaved([trio]);
  menu.deleteButton(trio.key).click();
  assert.deepEqual(menu.deleted, []);
  // Each Desk is deleted on its own, named by its set of computers.
  menu.deleteButton(trio.key).click();
  menu.showSaved([pair, trio]);
  menu.deleteButton(pair.key).click();
  menu.deleteButton(pair.key).click();
  assert.deepEqual(menu.deleted, [
    ["Desk", TRIO],
    ["Desk", PAIR],
  ]);
});

test("closing the menu takes back a Delete waiting for its second press", () => {
  const menu = menuOnPane();
  const desk = savedItem("Desk");
  menu.showSaved();
  menu.deleteButton(desk.key).click();
  menu.shell.hide();
  menu.showSaved();
  menu.deleteButton(desk.key).click();
  assert.deepEqual(menu.deleted, []);
});

test("Escape closes the menu only while it is open", () => {
  const pane = document.createElement("div");
  document.body.append(pane);
  let dismissed = 0;
  const shell = shellOn(pane, () => (dismissed += 1));
  const page = createDisplaysPage(() => ({}));
  const escape = () => {
    const key = event("keydown", { key: "Escape" });
    document.dispatchEvent(key);
    return key.defaultPrevented;
  };
  shell.show({
    kind: "displays",
    page,
    label: "Displays in use",
    anchor: () => null,
    openers: "[data-menu-opener]",
    returnFocus: () => null,
    update: () => page.update({ sections: [], scoped: false, busy: false, animate: false }),
  });
  assert.equal(escape(), true);
  assert.equal(dismissed, 1);
  shell.hide();
  assert.equal(escape(), false);
  assert.equal(dismissed, 1);
});

// A toggle in the Apply bar, as the canvas marks its menu openers.
function openerOn(pane) {
  const opener = document.createElement("button");
  opener.dataset.menuOpener = "true";
  pane.append(opener);
  return opener;
}

test("a menu opened from the keyboard takes focus once its render hands focus back", async () => {
  const menu = menuOnPane();
  const opener = openerOn(menu.pane);
  opener.focus();
  document.dispatchEvent(event("keydown", { key: "Enter" }));
  menu.showSaved();
  // The render that opened the menu restores focus to the opener after the menu is shown.
  opener.focus();
  await Promise.resolve();
  assert.equal(document.activeElement, menu.pane.querySelector("#arrangement-name"));
});

test("a menu switched to another page from the keyboard takes focus too", async () => {
  const menu = menuOnPane();
  const opener = openerOn(menu.pane);
  document.dispatchEvent(event("pointerdown"));
  menu.showDisplays();
  opener.focus();
  document.dispatchEvent(event("keydown", { key: "Enter" }));
  menu.showSaved();
  opener.focus();
  await Promise.resolve();
  assert.equal(document.activeElement, menu.pane.querySelector("#arrangement-name"));
});

test("a keyboard page switch leaves focus alone when it sits outside the menu and its openers", async () => {
  const menu = menuOnPane();
  const field = document.createElement("input");
  menu.pane.append(field);
  document.dispatchEvent(event("pointerdown"));
  menu.showDisplays();
  field.focus();
  document.dispatchEvent(event("keydown", { key: "Enter" }));
  menu.showSaved();
  await Promise.resolve();
  assert.equal(document.activeElement, field);
});

test("a menu opened by pointer leaves focus where the press put it", async () => {
  const menu = menuOnPane();
  const opener = document.createElement("button");
  menu.pane.append(opener);
  opener.focus();
  document.dispatchEvent(event("pointerdown"));
  menu.showSaved();
  await Promise.resolve();
  assert.equal(document.activeElement, opener);
});

function savedState(items, animate) {
  return { items, busy: false, savable: true, canSave: true, tones: {}, animate, members: PAIR };
}

test("the last saved row closes in view while the note for an empty list fades in over it", () => {
  const pane = document.createElement("div");
  document.body.append(pane);
  const page = createSavedPage(() => ({}));
  pane.append(page.element);
  const desk = savedItem("Desk");
  page.update(savedState([desk], false));
  const list = page.element.querySelector(".canvas-menu-list");
  const empty = page.element.querySelector(".canvas-menu-empty");
  const row = list.firstElementChild;
  row.laidOutHeight = 52;
  page.update(savedState([], true));
  assert.equal(row.parentNode, list, "the row stays drawn while it closes");
  assert.equal(list.style.overflow, "visible", "and the list does not clip it");
  assert.equal(empty.hidden, false);
  assert.equal(empty.getAnimations()[0]?.effect.getKeyframes()[0].opacity, 0, "the note fades in");
  for (const animation of row.getAnimations()) animation.finish();
  assert.equal(row.isConnected, false);
  assert.equal(list.style.overflow, "");
  assert.equal(list.style.marginBottom, "", "nothing moves once the row has gone");
  // The first row saved opens where the note stood while a copy of the note fades out there.
  for (const animation of empty.getAnimations()) animation.finish();
  page.update(savedState([desk], true));
  assert.equal(empty.hidden, true);
  const ghost = page.element.querySelector(".canvas-menu-empty[data-exit]");
  assert.deepEqual(
    ghost
      ?.getAnimations()[0]
      ?.effect.getKeyframes()
      .map((frame) => frame.opacity),
    [1, 0],
  );
  pane.remove();
});

test("saved rows removed for good are let go, the fades of their chips included", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc");
  const page = createSavedPage(() => ({}));
  page.update(
    savedState(
      ["One", "Two", "Three"].map((name) => savedItem(name)),
      false,
    ),
  );
  const rows = Array.from(page.element.querySelectorAll(".saved-row"), (row) => new WeakRef(row));
  assert.equal(rows.length, 3);
  page.update(savedState([], false));
  await new Promise((resolve) => setImmediate(resolve));
  collect();
  assert.equal(rows.filter((row) => row.deref()).length, 0);
});

test("a menu opened from the keyboard before it has a usable control takes focus once it has one", async () => {
  const pane = document.createElement("div");
  document.body.append(pane);
  const shell = shellOn(pane);
  const page = createSavedPage(() => ({}));
  const opener = openerOn(pane);
  let ready = false;
  const show = () =>
    shell.show({
      kind: "saved",
      page,
      label: "Saved arrangements",
      anchor: () => null,
      prefer: "above",
      align: "start",
      openers: "[data-menu-opener]",
      returnFocus: () => null,
      update: () =>
        page.update({ ...savedState([], false), savable: ready, canSave: ready, listed: ready }),
    });
  opener.focus();
  document.dispatchEvent(event("keydown", { key: "Enter" }));
  show();
  await Promise.resolve();
  assert.equal(document.activeElement, opener, "nothing in the menu can take focus yet");
  ready = true;
  show();
  await Promise.resolve();
  assert.equal(document.activeElement, pane.querySelector("#arrangement-name"));
  pane.remove();
});

test("a focus request still waiting is dropped once focus moves elsewhere", async () => {
  const pane = document.createElement("div");
  document.body.append(pane);
  const shell = shellOn(pane);
  const page = createSavedPage(() => ({}));
  const opener = openerOn(pane);
  const field = document.createElement("input");
  pane.append(field);
  let ready = false;
  const show = () =>
    shell.show({
      kind: "saved",
      page,
      label: "Saved arrangements",
      anchor: () => null,
      openers: "[data-menu-opener]",
      returnFocus: () => null,
      update: () => page.update({ ...savedState([], false), savable: ready, canSave: ready }),
    });
  opener.focus();
  document.dispatchEvent(event("keydown", { key: "Tab" }));
  show();
  await Promise.resolve();
  field.focus();
  ready = true;
  show();
  await Promise.resolve();
  assert.equal(document.activeElement, field);
  pane.remove();
});

test("saving is blocked by the list still loading, and the note says that instead of blaming the displays", () => {
  const page = createSavedPage(() => ({}));
  const note = page.element.querySelector(".canvas-menu-note");
  page.update({ ...savedState([], false), savable: false, canSave: false, listed: false });
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, "Saving turns on once the saved arrangements have loaded.");
  page.update({ ...savedState([], false), savable: false, canSave: false, listed: true });
  assert.match(note.textContent, /Arrange the displays so they touch/);
});

test("Save replaces a listed name only when it reads Replace, and a row's overwrite always replaces", () => {
  const saved = [];
  const page = createSavedPage(() => ({ saveArrangement: (...args) => saved.push(args) }));
  // The draft's set and the row's set differ here only to tell which one each control sends.
  const desk = savedItem("Desk", PAIR);
  page.update({ ...savedState([desk], false), members: TRIO });
  const input = page.element.querySelector("#arrangement-name");
  const save = page.element.querySelector('[data-focus-key="arrangement-save"]');
  const type = (value) => {
    input.value = value;
    input.dispatchEvent(event("input"));
  };
  type("Desk");
  assert.match(save.textContent, /Replace/);
  save.click();
  type("Couch");
  save.click();
  page.element.querySelector(`[data-focus-key="${desk.key}-overwrite"]`).click();
  assert.deepEqual(saved, [
    ["Desk", true, TRIO],
    ["Couch", false, TRIO],
    ["Desk", true, PAIR],
  ]);
});

test("Save, Replace and overwrite stay off and send nothing while the draft's computers are unknown", () => {
  const saved = [];
  const page = createSavedPage(() => ({ saveArrangement: (...args) => saved.push(args) }));
  const desk = savedItem("Desk");
  page.update({ ...savedState([desk], false), members: null });
  const input = page.element.querySelector("#arrangement-name");
  const save = page.element.querySelector('[data-focus-key="arrangement-save"]');
  const overwrite = page.element.querySelector(`[data-focus-key="${desk.key}-overwrite"]`);
  const note = page.element.querySelector(".canvas-menu-note");
  input.value = "Desk";
  input.dispatchEvent(event("input"));
  assert.equal(save.disabled, true);
  assert.equal(overwrite.disabled, true);
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, "Saving turns on once the saved arrangements have loaded.");
  save.click();
  input.dispatchEvent(event("keydown", { key: "Enter" }));
  overwrite.click();
  assert.deepEqual(saved, []);
});
