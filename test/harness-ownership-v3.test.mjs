import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDevinHarness } from "../dist/harness.js";
import { assertExpectedDevinOwnership } from "../dist/harness-attempt.js";
import { DevinSessionBindings } from "../dist/session-bindings.js";

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "devin-v3-ownership-test-"));
  const bindings = new DevinSessionBindings(stateDir);
  const harness = createDevinHarness({
    providerId: "devin-cli",
    stateDir: () => stateDir,
    command: () => "devin",
    resolveModel: ({ modelId }) => modelId,
    resolveSessionMode: () => "smart",
    resolveToolSurface: () => "openclaw",
    resolveIsolatedModel: ({ modelId }) => modelId,
  });
  return { bindings, harness };
}

const mutationParams = (overrides = {}) => ({
  agentId: "main",
  sessionKey: "agent:main:test",
  sessionId: "current",
  assertCurrent: () => {},
  ...overrides,
});

const binding = (devinSessionId, model = "swe-2-flash") => ({
  devinSessionId,
  cwd: "/tmp/work",
  sessionKey: "agent:main:test",
  model,
  updatedAt: 1,
});

test("harness exposes forward-compatible V3 ownership metadata without overclaiming exact model policy", () => {
  const { harness } = fixture();
  assert.equal(harness.attemptContractVersion, 3);
  assert.equal(harness.resolveIsolatedCompletionRuntime({ authorizationOwner: "host" }), "self");
  assert.equal(harness.nativeModelPolicySupport, undefined);
  assert.equal(typeof harness.withSessionContextReset, "function");
});

test("context reset commit invalidates current and predecessor native bindings", async () => {
  const { bindings, harness } = fixture();
  bindings.set("current", binding("devin-current"));
  bindings.set("previous", binding("devin-previous"));
  const result = await harness.withSessionContextReset(
    mutationParams({ previousSessionId: "previous" }),
    async (mutation) => {
      assert.equal(bindings.get("current")?.devinSessionId, "devin-current");
      assert.equal(bindings.get("previous")?.devinSessionId, "devin-previous");
      mutation.commit();
      return "committed";
    },
  );
  assert.equal(result, "committed");
  assert.equal(bindings.get("current"), undefined);
  assert.equal(bindings.get("previous"), undefined);
});

test("context reset rollback restores prepared native bindings", async () => {
  const { bindings, harness } = fixture();
  bindings.set("current", binding("devin-current"));
  await harness.withSessionContextReset(mutationParams(), async (mutation) => {
    mutation.commit();
    assert.equal(bindings.get("current"), undefined);
    mutation.rollback();
    return "rolled-back";
  });
  assert.equal(bindings.get("current")?.devinSessionId, "devin-current");
});

test("expected native ownership accepts the binding's exact logical model", () => {
  assert.doesNotThrow(() =>
    assertExpectedDevinOwnership(
      {
        provider: "devin-cli",
        expectedSessionRuntimeOwnership: {
          model: "native",
          auth: "native",
          modelRef: { provider: "devin-cli", model: "swe-2-flash" },
        },
      },
      { model: "swe-2-flash" },
    ),
  );
});

test("expected native ownership rejects missing, host-auth, or stale-model bindings", () => {
  const input = (ownership) => ({ provider: "devin-cli", expectedSessionRuntimeOwnership: ownership });
  assert.throws(
    () => assertExpectedDevinOwnership(input({ model: "native", auth: "native" }), undefined),
    /binding is unavailable/,
  );
  assert.throws(
    () => assertExpectedDevinOwnership(input({ model: "native", auth: "host" }), { model: "swe-2-flash" }),
    /owns authentication/,
  );
  assert.throws(
    () =>
      assertExpectedDevinOwnership(
        input({
          model: "native",
          auth: "native",
          modelRef: { provider: "devin-cli", model: "swe-2-flash" },
        }),
        { model: "claude-opus-5-5" },
      ),
    /no longer matches/,
  );
});
