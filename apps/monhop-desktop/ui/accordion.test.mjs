import assert from "node:assert/strict";
import test from "node:test";

import { installFakeDom } from "./fake-dom.test-support.mjs";

const { document } = installFakeDom();
const { createAccordion, forgetPanels, presence } = await import("./accordion.mjs");

test("forgetting a computer lets go of every disclosure and block keyed by it, and no other", () => {
  const ours = "a".repeat(64);
  const theirs = "b".repeat(64);
  const host = document.createElement("div");
  document.body.append(host);
  host.append(
    presence(`canvas-attention-${ours}`, document.createElement("p")),
    presence(`canvas-attention-${theirs}`, document.createElement("p")),
    createAccordion(`layouts-${ours}`, "computer-layouts", "Layouts"),
  );
  assert.equal(forgetPanels(ours), 2);
  assert.equal(forgetPanels(ours), 0, "nothing of the forgotten computer stays behind");
  assert.equal(forgetPanels(theirs), 1);
  assert.equal(forgetPanels(""), 0);
});
