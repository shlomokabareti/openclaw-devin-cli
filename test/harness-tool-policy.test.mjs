import assert from "node:assert/strict";
import test from "node:test";
import { assertToolPolicyEnforceable, createDevinHarness } from "../dist/harness.js";

const harness = (tools) =>
  createDevinHarness({
    providerId: "devin-cli",
    stateDir: () => "/tmp",
    command: () => "devin",
    resolveModel: () => "swe-2",
    resolvePermissionMode: () => "smart",
    resolveToolSurface: () => tools,
    resolveIsolatedModel: () => "swe-2",
  });

test("harness does not overclaim exact conversation tool policy", () => {
  assert.equal(harness("openclaw").conversationToolPolicySupport, undefined);
});

test("restricted runs fail closed in every tool mode", () => {
  for (const mode of ["openclaw", "both", "devin"]) {
    assert.throws(() => assertToolPolicyEnforceable({ pluginHarnessToolPolicyRestricted: true }, mode));
    assert.throws(() => assertToolPolicyEnforceable({ disableTools: true }, mode));
  }
});

test("unrestricted runs pass in every tool mode", () => {
  for (const mode of ["openclaw", "both", "devin"]) {
    assert.doesNotThrow(() => assertToolPolicyEnforceable({}, mode));
  }
});

test("preflight errors are harness-scoped", async () => {
  for (const mode of ["openclaw", "both", "devin"]) {
    assert.throws(
      () => assertToolPolicyEnforceable({ pluginHarnessToolPolicyRestricted: true }, mode),
      (error) => error.name === "AgentHarnessPreflightError" && error.message.includes(`"${mode}"`),
    );
    assert.throws(() => harness(mode).runAttempt({ disableTools: true }), { name: "AgentHarnessPreflightError" });
  }
});
