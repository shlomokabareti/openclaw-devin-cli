import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("catalog cache is invalidated by CLI version, account, and org config", () => {
  const root = mkdtempSync(join(tmpdir(), "devin-catalog-cache-test-"));
  const command = join(root, "devin-stub");
  const countFile = join(root, "model-list-count");
  const modelScript = (version, model, padding) => `#!/bin/sh
# ${padding}
if [ "$1" = "--version" ]; then
  echo "devin ${version}"
  exit 0
fi
echo run >> ${JSON.stringify(countFile)}
cat <<'JSON'
{"families":[{"family_uid":"${model}","variants":[{"model_uid":"${model}-medium"}]}]}
JSON
`;
  writeFileSync(command, modelScript("3000.0.0", "model-a", "one"));
  chmodSync(command, 0o755);

  const child = `
    import assert from "node:assert/strict";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const root = process.env.TEST_ROOT;
    const command = join(root, "devin-stub");
    const dataDir = join(process.env.XDG_DATA_HOME, "devin");
    const configDir = join(process.env.XDG_CONFIG_HOME, "devin");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(dataDir, "credentials.toml"), "windsurf_api_key = \\"secret-one\\"\\napi_server_url = \\"https://server.codeium.com\\"\\n");
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ devin: { org_id: "org-one" } }));
    const { loadDevinCatalogSync } = await import(${JSON.stringify(new URL("../dist/reasoning-families.js", import.meta.url).href)});
    const count = () => {
      try { return readFileSync(join(root, "model-list-count"), "utf8").trim().split(/\\n/).length; } catch { return 0; }
    };
    const writeStub = (version, model, padding) => {
      writeFileSync(command, \`#!/bin/sh\\n# \${padding}\\nif [ "\\$1" = "--version" ]; then\\n  echo "devin \${version}"\\n  exit 0\\nfi\\necho run >> \${JSON.stringify(join(root, "model-list-count"))}\\ncat <<'JSON'\\n{"families":[{"family_uid":"\${model}","variants":[{"model_uid":"\${model}-medium"}]}]}\\nJSON\\n\`);
    };
    assert.equal(loadDevinCatalogSync(command)[0].family_uid, "model-a");
    assert.equal(count(), 1);
    assert.equal(loadDevinCatalogSync(command)[0].family_uid, "model-a");
    assert.equal(count(), 1, "memory hit should not invoke devin again");

    writeStub("3000.0.1", "model-b", "new binary payload with different size");
    assert.equal(loadDevinCatalogSync(command)[0].family_uid, "model-b");
    assert.equal(count(), 2, "CLI version/executable change should invalidate cache");

    writeFileSync(join(dataDir, "credentials.toml"), "windsurf_api_key = \\"secret-two\\"\\napi_server_url = \\"https://server.codeium.com\\"\\n");
    assert.equal(loadDevinCatalogSync(command)[0].family_uid, "model-b");
    assert.equal(count(), 3, "credential account change should invalidate cache");

    writeFileSync(join(configDir, "config.json"), JSON.stringify({ devin: { org_id: "org-two" } }));
    assert.equal(loadDevinCatalogSync(command)[0].family_uid, "model-b");
    assert.equal(count(), 4, "Devin org config change should invalidate cache");

    const cache = readFileSync(join(process.env.XDG_CACHE_HOME, "openclaw-devin-cli", "models.json"), "utf8");
    assert.equal(cache.includes("secret-two"), false);
    assert.equal(cache.includes("org-two"), false);
    console.log(JSON.stringify({ ok: true, count: count() }));
  `;

  const out = execFileSync(process.execPath, ["--input-type=module", "-e", child], {
    encoding: "utf8",
    env: {
      ...process.env,
      TEST_ROOT: root,
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      WINDSURF_API_KEY: "",
    },
  });
  assert.deepEqual(JSON.parse(out), { ok: true, count: 4 });
});
