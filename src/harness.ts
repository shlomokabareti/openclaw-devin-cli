/**
 * Devin CLI agent harness: claims `devin-cli/<model>` routes and runs each
 * turn natively through `devin acp`, owning the OpenClaw transcript mirror.
 */
import {
  AgentHarnessPreflightError,
  type AgentHarnessAttemptParamsV2,
  type AgentHarnessModelCatalogParams,
  type AgentHarnessResetParams,
  type AgentHarnessSessionDeletionParams,
  type AgentHarnessSessionDeletionMutation,
  type AgentHarnessV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionCommitFinalizer } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { compactDevinSession } from "./compaction.js";
import { fetchDevinUsageForContext, readDevinCredentialsSync } from "./devin-quota.js";
import { runDevinAttempt, type DevinAttemptDeps, type DevinToolSurface } from "./harness-attempt.js";
import { runDevinIsolatedCompletion, type IsolatedCompletionParams } from "./isolated-completion.js";
import { loadDevinNativeModelCatalog } from "./native-catalog.js";
import { verifyDevinSetup } from "./setup.js";
import { DevinSessionBindings } from "./session-bindings.js";
import { WarmDevinSessions } from "./warm-sessions.js";

export const HARNESS_ID = "devin-cli";
const DEFAULT_KEEP_ALIVE_MS = 120_000;

/** Catalog ownership is forward-compatible metadata: OpenClaw 2026.12.3
 * already invokes loadModelCatalog but does not type this declaration yet. */
type HarnessWithCatalogOwnership = AgentHarnessV2 & {
  attemptContractVersion?: 3;
  modelCatalogProviderIds?: readonly string[];
};

/**
 * Devin currently has no way to isolate user/project MCP configuration from an
 * ACP-supplied session, so even `openclaw` tool mode cannot honestly certify
 * exact OpenClaw tool policy. Fail restricted turns closed until Devin exposes
 * that isolation boundary.
 */
export function assertToolPolicyEnforceable(input: AgentHarnessAttemptParamsV2, toolSurface: DevinToolSurface): void {
  if (!input.pluginHarnessToolPolicyRestricted && !input.disableTools) return;
  const message =
    `Devin CLI cannot enforce this chat's tool restrictions because its user/project MCP configuration remains active ` +
    `in tools: "${toolSurface}" mode. Remove the tool restrictions or use a runtime with exact policy enforcement.`;
  throw new AgentHarnessPreflightError(message, { scope: "harness", userMessage: message });
}

export function createDevinHarness(params: {
  providerId: string;
  stateDir: () => string;
  command: () => string;
  resolveModel: (
    input: Pick<AgentHarnessAttemptParamsV2, "config" | "modelId"> &
      Partial<Pick<AgentHarnessAttemptParamsV2, "thinkLevel" | "fastMode">>,
  ) => string;
  resolveSessionMode: DevinAttemptDeps["resolveSessionMode"];
  resolveToolSurface: (input: Parameters<DevinAttemptDeps["resolveModel"]>[0]) => DevinToolSurface;
  resolveIsolatedModel: (input: IsolatedCompletionParams) => string;
  /** How long a finished turn's `devin acp` stays up for the next turn (ms, 0 = off). */
  keepAliveMs?: () => number | undefined;
  logger?: DevinAttemptDeps["logger"];
}): AgentHarnessV2 {
  const generation = new AbortController();
  let disposed = false;
  let bindings: DevinSessionBindings | undefined;
  const store = () => (bindings ??= new DevinSessionBindings(params.stateDir()));
  const warm = new WarmDevinSessions(() => params.keepAliveMs?.() ?? DEFAULT_KEEP_ALIVE_MS);
  const catalogReadiness = new Map<
    string,
    { authMode: "api-key" | "oauth"; models: ReadonlySet<string> }
  >();
  const catalogScopeKey = (input: {
    config: AgentHarnessModelCatalogParams["config"];
    agentId?: string;
    agentDir?: string;
    workspaceDir?: string;
  }) => {
    const pluginConfig = (
      input.config as {
        plugins?: { entries?: Record<string, { config?: unknown } | undefined> };
      }
    ).plugins?.entries?.[params.providerId]?.config;
    let configKey = "";
    try {
      configKey = JSON.stringify(pluginConfig ?? null);
    } catch {
      configKey = "[unserializable]";
    }
    return JSON.stringify([input.agentId, input.agentDir, input.workspaceDir, configKey]);
  };
  const catalogAuthMode = (): "api-key" | "oauth" | undefined => {
    if (process.env.WINDSURF_API_KEY?.trim()) return "api-key";
    return readDevinCredentialsSync(process.env) ? "oauth" : undefined;
  };

  const harness: HarnessWithCatalogOwnership = {
    id: HARNESS_ID,
    label: "Devin CLI",
    attemptContractVersion: 3,
    autoSelection: { providerIds: [params.providerId] },
    authBootstrap: "harness",
    executionEnvironment: "host-only",
    resolveIsolatedCompletionRuntime: () => "self",
    modelCatalogProviderIds: [params.providerId],
    supports: ({ provider, requestedRuntime, modelProvider }) => {
      if (requestedRuntime !== HARNESS_ID && requestedRuntime !== "auto") {
        return { supported: false, reason: "Devin CLI runs only on its own runtime" };
      }
      if (provider.toLowerCase() !== params.providerId) {
        return { supported: false, reason: "Devin CLI only serves devin-cli models" };
      }
      if (modelProvider?.runtimePolicy && !modelProvider.runtimePolicy.compatibleIds.includes(HARNESS_ID)) {
        return { supported: false, reason: "provider route is not compatible with Devin CLI" };
      }
      if (modelProvider?.requestTransportOverrides === "present") {
        return {
          supported: false,
          reason: "devin acp cannot apply authored provider headers, params or transport overrides",
        };
      }
      return { supported: true, priority: 100 };
    },
    loadModelCatalog: async (input) => {
      const key = catalogScopeKey(input);
      catalogReadiness.delete(key);
      const entries = await loadDevinNativeModelCatalog({
        providerId: params.providerId,
        runtimeId: HARNESS_ID,
        input,
      });
      const authMode = catalogAuthMode();
      if (!disposed && authMode) {
        catalogReadiness.set(key, { authMode, models: new Set(entries.map((entry) => entry.id)) });
      }
      return entries;
    },
    readModelCatalogReadiness: (input) => {
      if (disposed || input.provider.toLowerCase() !== params.providerId) return undefined;
      const observation = catalogReadiness.get(catalogScopeKey(input));
      return observation?.models.has(input.modelId)
        ? { accountType: "devin-cli", authMode: observation.authMode }
        : undefined;
    },
    resolveSessionRuntimeOwnershipAsync: async (input) => {
      input.assertCurrent();
      if (disposed) throw new Error("Devin agent harness is disposed");
      const bindings = store();
      let binding = bindings.get(input.sessionId);
      if (!binding) {
        const previousSessionId = await input.readPreviousSessionId();
        input.assertCurrent();
        if (previousSessionId) binding = bindings.get(previousSessionId);
      }
      input.assertCurrent();
      if (disposed) throw new Error("Devin agent harness is disposed");
      if (!binding) return undefined;
      if (input.sessionKey && binding.sessionKey && binding.sessionKey !== input.sessionKey) return undefined;
      return {
        model: "native",
        auth: "native",
        ...(binding.model
          ? { modelRef: { provider: params.providerId, model: binding.model } }
          : {}),
      };
    },
    verifySetup: async (input) => {
      if (input.provider.toLowerCase() !== params.providerId) {
        throw new Error(`Devin CLI cannot verify ${input.provider} setup`);
      }
      await verifyDevinSetup({
        command: params.command(),
        model: params.resolveModel({
          config: input.config,
          modelId: input.modelId,
        }),
        signal: input.signal,
        assertCurrent: input.assertCurrent,
      });
    },
    runAttempt: (input) => {
      const toolSurface = params.resolveToolSurface(input);
      assertToolPolicyEnforceable(input, toolSurface);
      return runDevinAttempt(input, {
        harnessId: HARNESS_ID,
        command: params.command(),
        stateDir: params.stateDir(),
        toolSurface,
        bindings: store(),
        warm,
        generationSignal: generation.signal,
        resolveModel: params.resolveModel,
        resolveSessionMode: params.resolveSessionMode,
        logger: params.logger,
      });
    },
    runIsolatedCompletionV2: (input) =>
      runDevinIsolatedCompletion(input, {
        command: params.command(),
        stateDir: params.stateDir(),
        model: params.resolveIsolatedModel(input),
      }),
    compact: async (input) => {
      await warm.evict(input.sessionId);
      return await compactDevinSession(input, {
        command: params.command(),
        stateDir: params.stateDir(),
        bindings: store(),
      });
    },
    reset: async (input: AgentHarnessResetParams) => {
      if (!input.sessionId) return;
      store().delete(input.sessionId);
      await warm.evict(input.sessionId);
    },
    withSessionContextReset: async <T>(
      input: Parameters<NonNullable<AgentHarnessV2["withSessionContextReset"]>>[0],
      run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
    ): Promise<T> => {
      input.assertCurrent();
      const ids = [...new Set([input.sessionId, ...(input.previousSessionId ? [input.previousSessionId] : [])])];
      const previous = new Map(ids.map((id) => [id, store().get(id)] as const));
      input.assertCurrent();
      return await run(createNativeSessionCommitFinalizer({
        commit: () => {
          input.assertCurrent();
          for (const id of ids) {
            store().delete(id);
            void warm.evict(id);
          }
        },
        rollback: () => {
          input.assertCurrent();
          for (const [id, binding] of previous) {
            if (binding) store().set(id, binding);
          }
        },
      }));
    },
    withSessionDeletion: async <T>(
      input: AgentHarnessSessionDeletionParams,
      run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
    ): Promise<T> => {
      input.assertCurrent();
      const previous = store().get(input.sessionId);
      return await run(createNativeSessionCommitFinalizer({
        commit: () => {
          store().delete(input.sessionId);
          void warm.evict(input.sessionId);
        },
        rollback: () => {
          if (previous) store().set(input.sessionId, previous);
        },
      }));
    },
    // Same quota as the provider hook (which stays authoritative), for usage
    // lookups that resolve through the runtime instead of the provider.
    fetchUsageSnapshot: fetchDevinUsageForContext,
    dispose: async () => {
      disposed = true;
      generation.abort();
      await warm.closeAll();
    },
  };
  return harness;
}
