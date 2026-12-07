import assert from "node:assert/strict";
import test from "node:test";

import discovery, { resolveDevinCliSyntheticAuth } from "../dist/provider-discovery.js";

test("provider discovery declares plugin-owned native auth without transport catalog hooks", () => {
  assert.equal(discovery.authScope, "plugin");
  assert.equal(discovery.staticCatalog, undefined);
  assert.equal(discovery.catalog, undefined);
});

test("synthetic auth identifies the owning native runtime", () => {
  const auth = resolveDevinCliSyntheticAuth({
    provider: "devin-cli",
    env: { WINDSURF_API_KEY: "test-token" },
  });
  assert.equal(auth.mode, "oauth");
  assert.deepEqual(auth.nativeAuth, {
    runtime: "devin-cli",
    mode: "oauth",
    display: { kind: "subscription" },
  });
});

test("synthetic auth stays absent without Devin credentials", () => {
  assert.equal(
    resolveDevinCliSyntheticAuth({
      provider: "devin-cli",
      env: { WINDSURF_API_KEY: "", XDG_DATA_HOME: "/nonexistent/devin-cli-test" },
    }),
    undefined,
  );
});
