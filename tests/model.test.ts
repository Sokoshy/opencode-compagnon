import test from "node:test";
import assert from "node:assert/strict";

import { formatModelRef, parseModelRef } from "../src/model.ts";

test("parseModelRef: provider/model, optional #variant, model IDs may contain /", () => {
  assert.deepEqual(parseModelRef("mistral/mistral-large-4"), {
    providerID: "mistral",
    id: "mistral-large-4",
  });
  assert.deepEqual(parseModelRef(" mistral/mistral-large-4#high "), {
    providerID: "mistral",
    id: "mistral-large-4",
    variant: "high",
  });
  assert.deepEqual(parseModelRef("openrouter/mistralai/mistral-large-4"), {
    providerID: "openrouter",
    id: "mistralai/mistral-large-4",
  });
});

test("parseModelRef: rejects unusable references instead of guessing", () => {
  for (const raw of ["", "   ", "mistral", "/model", "provider/", "provider/model#", 42, null, undefined]) {
    assert.equal(parseModelRef(raw), null, String(raw));
  }
});

test("formatModelRef: canonical form and empty fallbacks", () => {
  assert.equal(formatModelRef({ providerID: "mistral", id: "zai-glm-5-3", variant: "max" }), "mistral/zai-glm-5-3#max");
  assert.equal(formatModelRef({ providerID: "mistral", id: "mistral-large-4" }), "mistral/mistral-large-4");
  assert.equal(formatModelRef(null), "");
  assert.equal(formatModelRef({ providerID: "", id: "x" }), "");
});
