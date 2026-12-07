/**
 * openclaw-devin-cli — runs Cognition's Devin CLI as a native OpenClaw agent
 * harness. Model refs look like `devin-cli/claude-opus-5-5`.
 *
 * The `devin-cli` provider owns model refs, catalog and auth status; the
 * `devin-cli` harness claims those routes and drives `devin acp` directly,
 * mirroring each text run, tool call and tool result into the transcript.
 */
import {
  definePluginEntry,
  type OpenClawConfig,
  type OpenClawPluginApi,
  type ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveExecModePolicy } from "openclaw/plugin-sdk/exec-approvals-runtime";
import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import { createDevinHarness } from "./harness.js";
import type { DevinToolSurface } from "./harness-attempt.js";
import {
  devinCommand,
  reasoningFamiliesFor,
} from "./provider-discovery.js";
import {
  familyDefaultLevel,
  familyLevels,
  findReasoningFamily,
  loadDevinCatalogSync,
  resolveFamilyVariant,
  type ReasoningFamilyConfig,
} from "./reasoning-families.js";
import {
  DEVIN_USAGE_PROVIDER_ID,
  fetchDevinUsageForContext,
  readDevinCredentials,
} from "./devin-quota.js";

type ProviderPlugin = Parameters<OpenClawPluginApi["registerProvider"]>[0];

const PROVIDER_ID = "devin-cli";
// OpenClaw 2026.12's dynamic-model contract still requires a host transport
// shape. Keep that legacy shim confined to explicit dynamic resolution; catalog
// inventory is harness-native and carries no api/baseUrl.
const LEGACY_DYNAMIC_MODEL_TRANSPORT = {
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:9/",
} as const;

type DevinCliPluginConfig = {
  /** devin binary name or absolute path (default "devin" on PATH). */
  command?: string;
  /** Tools Devin gets: OpenClaw's over MCP (default), both, or Devin's own. */
  tools?: DevinToolSurface;
  /** Current Devin ACP session mode override. */
  sessionMode?: "normal" | "accept-edits" | "smart" | "ask" | "plan" | "bypass";
  /** Legacy alias for `sessionMode`; `auto` means `ask` and `dangerous` means `bypass`. */
  permissionMode?: "auto" | "accept-edits" | "smart" | "dangerous" | "normal" | "ask" | "plan" | "bypass";
  /** Extra/override OpenClaw model ids -> `devin --model` ids. */
  modelAliases?: Record<string, string>;
  /** Derive reasoning families from `devin models list` (default true). */
  autoReasoningFamilies?: boolean;
  /** OpenClaw model id -> thinking level -> `devin --model` id. */
  reasoningFamilies?: Record<string, ReasoningFamilyConfig>;
  /** Seconds a finished turn's `devin acp` stays up for the next turn (default 120, 0 = off). */
  keepAliveSeconds?: number;
};

function pluginConfig(config: OpenClawConfig | undefined): DevinCliPluginConfig {
  return (resolvePluginConfigObject(config, PROVIDER_ID) ?? {}) as DevinCliPluginConfig;
}

function keepAliveMs(config: OpenClawConfig | undefined): number | undefined {
  const seconds = pluginConfig(config).keepAliveSeconds;
  return typeof seconds === "number" && seconds >= 0 ? seconds * 1000 : undefined;
}

/** Full-exec OpenClaw runs get Devin's bypass mode; other runs default to
 * `smart`, which auto-runs actions a fast model judges safe. */
function resolveSessionMode(config: OpenClawConfig | undefined, agentId?: string): string {
  const agentExec = agentId ? resolveAgentConfig(config ?? {}, agentId)?.tools?.exec : undefined;
  const exec = agentExec ?? config?.tools?.exec;
  const execFull =
    resolveExecModePolicy({
      mode: exec?.mode,
      security: exec?.security ?? "full",
      ask: exec?.ask ?? "off",
    }).mode === "full";
  const plugin = pluginConfig(config);
  return plugin.sessionMode ?? plugin.permissionMode ?? (execFull ? "bypass" : "smart");
}

function findFamily(config: OpenClawConfig | undefined, modelId: string) {
  const catalog = loadDevinCatalogSync(devinCommand({ config }));
  return findReasoningFamily(reasoningFamiliesFor(config, catalog).families, modelId);
}

/** Exact `devin --model` variant id (e.g. `claude-opus-5-5-high-fast`) from Devin's catalog. */
function findVariant(config: OpenClawConfig | undefined, modelId: string) {
  const id = modelId.toLowerCase();
  return loadDevinCatalogSync(devinCommand({ config }))
    .flatMap((family) => family.variants ?? [])
    .find((variant) => variant.model_uid?.toLowerCase() === id);
}

/** OpenClaw model id + thinking level (and fast mode) -> `devin --model` id. */
function resolveDevinModel(
  input: Pick<AgentHarnessAttemptParamsV2, "config" | "modelId"> &
    Partial<Pick<AgentHarnessAttemptParamsV2, "thinkLevel" | "fastMode">>,
): string {
  const alias = pluginConfig(input.config).modelAliases?.[input.modelId];
  if (alias) return alias;
  const match = findFamily(input.config, input.modelId);
  const variant = match
    ? resolveFamilyVariant(match.family, input.thinkLevel, input.fastMode === true)
    : undefined;
  return variant ?? input.modelId;
}

/**
 * Runtime provider registration. The harness owns picker inventory through
 * native catalog rows; this thin provider owns plugin credential evidence,
 * usage, thinking metadata, and dynamic resolution for explicitly configured
 * model refs. Devin CLI owns id validation and accepts arbitrary `--model`
 * values, so resolution passes ids through.
 */
function buildDevinCliProvider(config: OpenClawConfig | undefined): ProviderPlugin {
  return {
    id: PROVIDER_ID,
    label: "Devin CLI",
    docsPath: "/providers/models",
    envVars: [],
    auth: [],
    authScope: "plugin",
    // Devin CLI owns its own login (devin auth login). Static provider discovery
    // declares that native credential evidence, but the runtime provider must not
    // duplicate it: OpenClaw treats a selected host auth mode as authoritative and
    // then skips native catalog-readiness evaluation, making every picker row
    // unavailable even though the harness owns the credentials.
    // `/usage`: the manifest's authEvidence gates on Devin's credentials file;
    // the key in it authenticates the same quota call Devin's own `/usage` makes.
    resolveUsageAuth: async ({ provider, env }) => {
      if (provider?.toLowerCase() !== DEVIN_USAGE_PROVIDER_ID) {
        return undefined;
      }
      const envKey = env.WINDSURF_API_KEY?.trim();
      if (envKey) return { token: envKey };
      const credentials = await readDevinCredentials(env);
      return credentials ? { token: credentials.apiKey } : { handled: true as const };
    },
    fetchUsageSnapshot: fetchDevinUsageForContext,
    resolveThinkingProfile: ({ modelId }) => {
      const match = findFamily(config, modelId);
      if (!match) {
        return undefined;
      }
      return {
        levels: familyLevels(match.family).map((id) => ({ id })),
        defaultLevel: familyDefaultLevel(match.family) ?? null,
        preserveWhenCatalogReasoningFalse: true,
      };
    },
    resolveFastModeSupport: ({ modelId }) => {
      const match = findFamily(config, modelId);
      return match ? Boolean(match.family.fastLevels) : undefined;
    },
    resolveDynamicModel: (ctx): ProviderRuntimeModel | undefined => {
      const modelId = ctx.modelId.trim();
      if (!modelId) {
        return undefined;
      }
      // A configured alias runs as its Devin target, so report that target's numbers.
      const devinId = pluginConfig(config).modelAliases?.[modelId] ?? modelId;
      const match = findFamily(config, devinId);
      const variant = findVariant(config, devinId);
      // Only Devin's own numbers go out; an invented window would cap OpenClaw's
      // context projection (it keeps the smallest discovered value per model).
      const contextWindow = match?.family.contextWindow ?? variant?.max_context_tokens;
      if (!contextWindow) return undefined;
      return {
        id: modelId,
        name: variant?.label ?? modelId,
        provider: PROVIDER_ID,
        // Inert host-transport shape required by the legacy dynamic-model contract;
        // the devin-cli harness executes these models natively through `devin acp`.
        api: LEGACY_DYNAMIC_MODEL_TRANSPORT.api,
        baseUrl: LEGACY_DYNAMIC_MODEL_TRANSPORT.baseUrl,
        reasoning: Boolean(match),
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow,
        maxTokens: match?.family.maxTokens ?? variant?.max_output_tokens ?? 128_000,
      };
    },
  };
}

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Devin CLI",
  description: "Run Cognition's Devin CLI as a native OpenClaw agent runtime",
  register(api) {
    api.registerProvider(buildDevinCliProvider(api.config));
    api.registerAgentHarness(
      createDevinHarness({
        providerId: PROVIDER_ID,
        stateDir: () => api.runtime.state.resolveStateDir(),
        command: () => devinCommand({ config: api.config }),
        resolveModel: resolveDevinModel,
        resolveSessionMode: (input) => resolveSessionMode(input.config, input.agentId),
        resolveToolSurface: (input) => pluginConfig(input.config).tools ?? "openclaw",
        resolveIsolatedModel: (input) =>
          resolveDevinModel({ config: input.config, modelId: input.modelId, thinkLevel: input.thinkLevel }),
        keepAliveMs: () => keepAliveMs(api.config),
        logger: api.logger,
      }),
    );
  },
});
