import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("harness exposes native catalog rows without fake HTTP transport", () => {
  const stub = new URL("./fixtures/devin-stub.sh", import.meta.url).pathname;
  const child = `
    const stub = ${JSON.stringify(stub)};
    const config = { plugins: { entries: { "devin-cli": { config: { command: stub } } } } };
    const { createDevinHarness } = await import(${JSON.stringify(new URL("../dist/harness.js", import.meta.url).href)});
    const harness = createDevinHarness({
      providerId: "devin-cli",
      stateDir: () => process.env.TEST_STATE_DIR,
      command: () => stub,
      resolveModel: ({ modelId }) => modelId,
      resolveSessionMode: () => "smart",
      resolveToolSurface: () => "openclaw",
      resolveIsolatedModel: ({ modelId }) => modelId,
    });
    assert.equal(JSON.stringify(harness.modelCatalogProviderIds), JSON.stringify(["devin-cli"]));
    const rows = await harness.loadModelCatalog({
      config,
      agentId: "main",
      agentDir: process.env.TEST_STATE_DIR,
      workspaceDir: process.env.TEST_STATE_DIR,
    });
    const entries = Array.isArray(rows) ? rows : rows.entries;
    const scope = {
      config,
      agentId: "main",
      agentDir: process.env.TEST_STATE_DIR,
      workspaceDir: process.env.TEST_STATE_DIR,
    };
    console.log(JSON.stringify({
      entries,
      ready: harness.readModelCatalogReadiness({ ...scope, provider: "devin-cli", modelId: "claude-opus-5-5" }),
      missing: harness.readModelCatalogReadiness({ ...scope, provider: "devin-cli", modelId: "missing" }),
    }));
  `;
  const root = mkdtempSync(join(tmpdir(), "devin-native-catalog-test-"));
  mkdirSync(join(root, "data", "devin"), { recursive: true });
  writeFileSync(join(root, "data", "devin", "credentials.toml"), 'windsurf_api_key = "test-token"\n');
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", child], {
    encoding: "utf8",
    env: {
      ...process.env,
      TEST_STATE_DIR: root,
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      WINDSURF_API_KEY: "",
    },
  });
  const { entries: rows, ready, missing } = JSON.parse(out);
  assert.deepEqual(ready, { accountType: "devin-cli", authMode: "oauth" });
  assert.equal(missing, undefined);
  const opus = rows.find((row) => row.id === "claude-opus-5-5");
  const mystery = rows.find((row) => row.id === "mystery");
  assert.ok(opus);
  assert.equal(opus.provider, "devin-cli");
  assert.equal(opus.nativeRuntime, "devin-cli");
  assert.equal(opus.api, undefined);
  assert.equal(opus.baseUrl, undefined);
  assert.equal(opus.inference.chat, true);
  assert.equal(opus.reasoning, true);
  assert.equal(opus.contextWindow, 1_000_000);
  assert.deepEqual(opus.compat, {
    thinkingLevels: ["medium", "high"],
    defaultThinkingLevel: "medium",
  });
  assert.ok(mystery);
  assert.equal(mystery.nativeRuntime, "devin-cli");
  assert.equal(mystery.reasoning, false);
  assert.equal(mystery.contextWindow, undefined);
});
