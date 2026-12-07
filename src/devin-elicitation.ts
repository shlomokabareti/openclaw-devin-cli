/**
 * Standard ACP elicitation bridge. Devin owns the protocol envelope; OpenClaw
 * owns presentation, batching, answer validation, cancellation, and question
 * authority through `agentHarnessStructuredInput`.
 */
import {
  agentHarnessStructuredInput,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createHash } from "node:crypto";
import {
  AcpRequestError,
  type AcpElicitationRequest,
  type AcpElicitationResponse,
} from "./devin-acp.js";

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_SCOPE_TEXT = 128;

type CompiledDevinElicitation = {
  input: ReturnType<typeof agentHarnessStructuredInput.compileForm>;
  sessionId?: string;
  requestId?: string | number | null;
};

function invalid(message: string): never {
  throw new AcpRequestError(message, -32602);
}

function scopeText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SCOPE_TEXT) return undefined;
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return undefined;
  }
  return value;
}

function readScope(record: Record<string, unknown>): Pick<CompiledDevinElicitation, "sessionId" | "requestId"> {
  const hasSession = Object.hasOwn(record, "sessionId");
  const hasRequest = Object.hasOwn(record, "requestId");
  if (hasSession === hasRequest) {
    invalid("Devin ACP elicitation must carry exactly one sessionId or requestId scope.");
  }
  if (hasSession) {
    const sessionId = scopeText(record.sessionId);
    if (!sessionId) invalid("Devin ACP elicitation carries an invalid sessionId.");
    const toolCallId = record.toolCallId;
    if (toolCallId !== undefined && toolCallId !== null && !scopeText(toolCallId)) {
      invalid("Devin ACP elicitation carries an invalid toolCallId.");
    }
    return { sessionId };
  }
  const requestId = record.requestId;
  if (requestId === null || typeof requestId === "number" || scopeText(requestId)) {
    return { requestId: requestId as string | number | null };
  }
  invalid("Devin ACP elicitation carries an invalid requestId scope.");
}

/** Validates the ACP envelope and compiles its form/URL into OpenClaw's bounded question plan. */
export function compileDevinElicitation(request: AcpElicitationRequest): CompiledDevinElicitation {
  const snapshot = agentHarnessStructuredInput.snapshot(request);
  if (!agentHarnessStructuredInput.isRecord(snapshot)) {
    invalid("Devin ACP elicitation is malformed or over-limit.");
  }
  const scope = readScope(snapshot);
  const mode = snapshot.mode;
  const message = snapshot.message;
  if (mode !== "form" && mode !== "url") {
    invalid(`Devin ACP elicitation mode ${JSON.stringify(mode)} is not supported.`);
  }
  if (typeof message !== "string" || message.length === 0) {
    invalid("Devin ACP elicitation must carry a message.");
  }
  if (mode === "url") {
    if (Object.hasOwn(snapshot, "toolCallId") && !scope.sessionId) {
      invalid("Devin ACP request-scoped elicitation must not carry a toolCallId.");
    }
    return {
      ...scope,
      input: agentHarnessStructuredInput.compileUrl({
        url: snapshot.url,
        elicitationId: snapshot.elicitationId,
        message,
        fallbackMessage: "Devin needs input",
        protocolName: "Devin",
      }),
    };
  }
  return {
    ...scope,
    input: agentHarnessStructuredInput.compileForm({
      schema: snapshot.requestedSchema,
      message,
      fallbackMessage: "Devin needs input",
      options: {
        protocolName: "Devin",
        allowEmptyForm: true,
        minimumChoiceCount: 1,
        booleanLabels: ["True", "False"],
      },
    }),
  };
}

function questionId(params: {
  request: AcpElicitationRequest;
  sessionKey: string;
  runId: string;
  batch: number;
}): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        request: params.request,
        sessionKey: params.sessionKey,
        runId: params.runId,
        batch: params.batch,
      }),
    )
    .digest("hex")
    .slice(0, 24);
  return `devin_acp_${digest}_${params.batch}`;
}

/** Runs one elicitation under the exact admitted OpenClaw turn authority. */
export async function runDevinElicitation(params: {
  request: AcpElicitationRequest;
  attempt: AgentHarnessAttemptParamsV2;
  sessionKey: string;
  agentId: string;
  signal: AbortSignal;
  assertActive: () => void;
  devinSessionId?: string;
}): Promise<AcpElicitationResponse> {
  const compiled = compileDevinElicitation(params.request);
  if (compiled.sessionId && params.devinSessionId && compiled.sessionId !== params.devinSessionId) {
    invalid("Devin ACP elicitation targets a different session.");
  }
  if (compiled.input.kind === "unsupported") {
    invalid(compiled.input.message);
  }
  const isActive = () => {
    try {
      params.assertActive();
      return true;
    } catch {
      return false;
    }
  };
  const result = await agentHarnessStructuredInput.run({
    input: compiled.input,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    runId: params.attempt.runId,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    delivery: params.attempt,
    signal: params.signal,
    isActive,
    questionId: (batch) =>
      questionId({ request: params.request, sessionKey: params.sessionKey, runId: params.attempt.runId, batch }),
    promptOptions: {
      unsupportedIntro: "Devin input request could not be shown:",
      urlIntro: "Devin needs a browser step:",
    },
  });
  if (result.status === "answered") {
    return {
      action: "accept",
      ...(Object.keys(result.content).length > 0 ? { content: result.content } : {}),
    };
  }
  if (result.status === "declined" || result.status === "unsupported") {
    return {
      action: "decline",
      ...(result.message ? { _meta: { message: result.message } } : {}),
    };
  }
  return {
    action: "cancel",
    ...(result.message ? { _meta: { message: result.message } } : {}),
  };
}
