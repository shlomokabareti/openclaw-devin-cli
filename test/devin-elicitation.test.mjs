import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DevinAcpProcess } from "../dist/devin-acp.js";
import { compileDevinElicitation } from "../dist/devin-elicitation.js";

test("compiles a standard ACP form", () => {
  const compiled = compileDevinElicitation({
    sessionId: "d1",
    mode: "form",
    message: "Choose a strategy",
    requestedSchema: {
      type: "object",
      properties: {
        strategy: { type: "string", enum: ["conservative", "balanced"] },
      },
      required: ["strategy"],
    },
  });
  assert.equal(compiled.sessionId, "d1");
  assert.equal(compiled.input.kind, "ready");
});

test("compiles a standard ACP URL request", () => {
  const compiled = compileDevinElicitation({
    requestId: 12,
    mode: "url",
    elicitationId: "oauth-1",
    url: "https://example.com/connect",
    message: "Authorize access",
  });
  assert.equal(compiled.requestId, 12);
  assert.equal(compiled.input.kind, "ready");
});

test("rejects malformed scope as invalid params", () => {
  assert.throws(
    () => compileDevinElicitation({ mode: "form", message: "x", requestedSchema: { type: "object", properties: {} } }),
    (error) => error.code === -32602,
  );
});

test("marks an unrenderable form unsupported before execution", () => {
  const compiled = compileDevinElicitation({
    sessionId: "d1",
    mode: "form",
    message: "x",
    requestedSchema: { type: "object", properties: { bad: { type: "stream" } }, required: ["bad"] },
  });
  assert.equal(compiled.input.kind, "unsupported");
});

test("advertises elicitation and routes elicitation/create to its handler", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "devin-elicitation-test-"));
  const file = path.join(dir, "devin");
  const log = path.join(dir, "log.json");
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
const record = (entry) => fs.writeFileSync(log, JSON.stringify({ ...(fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : {}), ...entry }));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") {
      record({ elicitation: m.params.clientCapabilities.elicitation });
      send({ id: m.id, result: { protocolVersion: 1, agentInfo: { version: "3000.16.16" } } });
      setTimeout(() => send({ id: 77, method: "elicitation/create", params: { sessionId: "d1", mode: "form", message: "Pick", requestedSchema: { type: "object", properties: {}, required: [] } } }), 10);
    } else if (m.id === 77 && !m.method) {
      record({ response: m.result });
    } else if (m.id != null) {
      send({ id: m.id, result: {} });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  chmodSync(file, 0o755);
  let seen;
  const acp = new DevinAcpProcess(
    file,
    { cwd: dir },
    {
      onUpdate: () => undefined,
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      onElicitation: async (request) => {
        seen = request;
        return { action: "accept", content: { ok: true } };
      },
    },
  );
  await acp.initialize();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (!seen || !existsSync(log) || !JSON.parse(readFileSync(log, "utf8")).response)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await acp.close();
  assert.equal(seen?.sessionId, "d1");
  const recorded = JSON.parse(readFileSync(log, "utf8"));
  assert.deepEqual(recorded.elicitation, { form: {}, url: {} });
  assert.deepEqual(recorded.response, { action: "accept", content: { ok: true } });
});

test("accepts the minimum process-model version and rejects older versions", async () => {
  const { isDevinCliVersionSupported } = await import("../dist/devin-acp.js");
  assert.equal(isDevinCliVersionSupported("3000.13.4"), true);
  assert.equal(isDevinCliVersionSupported("3000.13.5"), true);
  assert.equal(isDevinCliVersionSupported("3000.12.99"), false);
  assert.equal(isDevinCliVersionSupported("3000.13"), false);
  assert.equal(isDevinCliVersionSupported("next"), false);
});
