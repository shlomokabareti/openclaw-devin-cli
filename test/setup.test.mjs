import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyDevinSetup } from "../dist/setup.js";

function writeStub(root, body) {
  const command = join(root, "devin-stub");
  writeFileSync(command, body);
  chmodSync(command, 0o755);
  return command;
}

function root() {
  return mkdtempSync(join(tmpdir(), "devin-setup-test-"));
}

test("verifySetup checks auth and exact catalog model without a turn", async () => {
  const dir = root();
  const calls = join(dir, "calls");
  const command = writeStub(dir, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
if [ "$1" = "auth" ]; then exit 0; fi
if [ "$1" = "models" ]; then
cat <<'JSON'
{"families":[{"family_uid":"test","variants":[{"model_uid":"test-medium"}]}]}
JSON
fi
`);
  let assertions = 0;
  await verifyDevinSetup({
    command,
    model: "test-medium",
    signal: new AbortController().signal,
    assertCurrent: () => {
      assertions += 1;
    },
  });
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
    "auth status --process-model in-process",
    "models list --format json --process-model in-process",
  ]);
  assert.equal(assertions, 3);
});

test("verifySetup rejects unusable credentials before catalog discovery", async () => {
  const dir = root();
  const calls = join(dir, "calls");
  const command = writeStub(dir, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
echo 'login expired' >&2
exit 1
`);
  await assert.rejects(
    verifyDevinSetup({
      command,
      model: "test-medium",
      signal: new AbortController().signal,
      assertCurrent: () => {},
    }),
    /not signed in.*login expired/s,
  );
  assert.equal(readFileSync(calls, "utf8").trim(), "auth status --process-model in-process");
});

test("verifySetup rejects a model absent from the account catalog", async () => {
  const dir = root();
  const command = writeStub(dir, `#!/bin/sh
if [ "$1" = "auth" ]; then exit 0; fi
cat <<'JSON'
{"families":[{"family_uid":"test","variants":[{"model_uid":"test-high"}]}]}
JSON
`);
  await assert.rejects(
    verifyDevinSetup({
      command,
      model: "test-medium",
      signal: new AbortController().signal,
      assertCurrent: () => {},
    }),
    /Devin model "test-medium" is not available/,
  );
});
