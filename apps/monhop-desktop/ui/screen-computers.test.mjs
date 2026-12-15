import assert from "node:assert/strict";
import test from "node:test";

import { installFakeDom } from "./fake-dom.test-support.mjs";

installFakeDom();
const { followCodeTyping } = await import("./screen-computers.mjs");

// A field the browser edits: each step sets its text and caret, then fires input.
function codeField() {
  const handlers = [];
  const field = {
    value: "",
    selectionStart: 0,
    addEventListener: (type, handler) => handlers.push(handler),
    setSelectionRange(start) {
      field.selectionStart = start;
    },
    type(value, caret = value.length, inputType = "insertText") {
      field.value = value;
      field.selectionStart = caret;
      for (const handler of handlers) handler({ inputType });
    },
  };
  return field;
}

test("Backspace right after a dash removes the symbol before it, with no redraw in between", () => {
  const field = codeField();
  const edits = [];
  followCodeTyping(field, (value) => edits.push(value));
  field.type("12345");
  assert.equal(field.value, "1234-5");
  // The browser deletes the dash; the field puts it back and drops the 4 instead.
  field.type("12345", 4, "deleteContentBackward");
  assert.equal(field.value, "1235");
  assert.deepEqual(edits, ["1234-5", "1235"]);
});
