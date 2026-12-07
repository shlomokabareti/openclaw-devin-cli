import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDevinHarness } from "../dist/harness.js";
import { DevinSessionBindings } from "../dist/session-bindings.js";

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "devin-ownership-test-"));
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

const ownershipParams = (overrides = {}) => ({
  version: 2,
  sessionId: "openclaw-session",
  sessionKey: "agent:main:test",
  readPreviousSessionId: async () => undefined,
  assertCurrent: () => {},
  ...overrides,
});

test("bound Devin sessions report native model and auth ownership", async () => {
  const { bindings, harness } = fixture();
  bindings.set("openclaw-session", {
    devinSessionId: "devin-session",
    cwd: "/tmp/work",
    sessionKey: "agent:main:test",
    model: "swe-2-flash-medium",
    contextTokens: 1234,
    updatedAt: 1,
  });
  assert.deepEqual(await harness.resolveSessionRuntimeOwnershipAsync(ownershipParams()), {
    model: "native",
    auth: "native",
    modelRef: { provider: "devin-cli", model: "swe-2-flash-medium" },
  });
});

test("ownership follows the exact predecessor binding", async () => {
  const { bindings, harness } = fixture();
  bindings.set("previous-openclaw-session", {
    devinSessionId: "devin-session",
    cwd: "/tmp/work",
    sessionKey: "agent:main:test",
    model: "claude-opus-5-5-high",
    updatedAt: 1,
  });
  assert.deepEqual(
    await harness.resolveSessionRuntimeOwnershipAsync(
      ownershipParams({ readPreviousSessionId: async () => "previous-openclaw-session" }),
    ),
    {
      model: "native",
      auth: "native",
      modelRef: { provider: "devin-cli", model: "claude-opus-5-5-high" },
    },
  );
});

test("unbound or cross-key bindings do not report ownership", async () => {
  const { bindings, harness } = fixture();
  assert.equal(await harness.resolveSessionRuntimeOwnershipAsync(ownershipParams()), undefined);
  bindings.set("openclaw-session", {
    devinSessionId: "devin-session",
    cwd: "/tmp/work",
    sessionKey: "agent:main:other",
    model: "swe-2",
    updatedAt: 1,
  });
  assert.equal(await harness.resolveSessionRuntimeOwnershipAsync(ownershipParams()), undefined);
});

test("old bindings without a recorded model still report native ownership", async () => {
  const { bindings, harness } = fixture();
  bindings.set("openclaw-session", {
    devinSessionId: "devin-session",
    cwd: "/tmp/work",
    sessionKey: "agent:main:test",
    updatedAt: 1,
  });
  assert.deepEqual(await harness.resolveSessionRuntimeOwnershipAsync(ownershipParams()), {
    model: "native",
    auth: "native",
  });
});

test("disposed harnesses reject ownership reads", async () => {
  const { bindings, harness } = fixture();
  bindings.set("openclaw-session", {
    devinSessionId: "devin-session",
    cwd: "/tmp/work",
    sessionKey: "agent:main:test",
    model: "swe-2",
    updatedAt: 1,
  });
  await harness.dispose();
  await assert.rejects(
    harness.resolveSessionRuntimeOwnershipAsync(ownershipParams()),
    /disposed/,
  );
});
