import assert from "node:assert/strict";
import test from "node:test";
import { ACP_MODES, normalizeDevinSessionMode } from "../dist/devin-acp.js";

test("legacy permission aliases map onto current Devin ACP modes", () => {
  assert.equal(ACP_MODES.auto, "ask");
  assert.equal(ACP_MODES.dangerous, "bypass");
  assert.equal(normalizeDevinSessionMode("auto"), "ask");
  assert.equal(normalizeDevinSessionMode("dangerous"), "bypass");
  assert.equal(normalizeDevinSessionMode("smart"), "smart");
  assert.equal(normalizeDevinSessionMode("normal"), "normal");
  assert.equal(normalizeDevinSessionMode("plan"), "plan");
});
