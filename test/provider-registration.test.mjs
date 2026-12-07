import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import plugin from "../dist/index.js";

test("runtime provider leaves native auth ownership to catalog discovery", () => {
  let provider;
  plugin.register({
    config: {},
    registerProvider: (candidate) => {
      provider = candidate;
    },
    registerAgentHarness: () => {},
    runtime: {
      state: {
        resolveStateDir: () => mkdtempSync(join(tmpdir(), "devin-provider-registration-test-")),
      },
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  });
  assert.equal(provider.id, "devin-cli");
  assert.equal(provider.authScope, "plugin");
  assert.equal(provider.resolveSyntheticAuth, undefined);
});
