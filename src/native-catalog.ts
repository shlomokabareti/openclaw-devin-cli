/**
 * Harness-owned native model inventory. These rows intentionally omit the
 * provider registry's inert HTTP transport: execution is owned by `devin acp`.
 */
import type { AgentHarnessModelCatalogParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ModelCatalogEntry } from "openclaw/plugin-sdk/agent-runtime";
import {
  loadDevinModelCatalog,
  reasoningFamiliesFor,
} from "./provider-discovery.js";
import {
  familyDefaultLevel,
  familyLevels,
  type DevinModelFamily,
} from "./reasoning-families.js";

/** Load account-visible Devin models as native runtime rows for OpenClaw's picker. */
export async function loadDevinNativeModelCatalog(params: {
  providerId: string;
  runtimeId: string;
  input: AgentHarnessModelCatalogParams;
}): Promise<ModelCatalogEntry[]> {
  const config = params.input.config;
  const catalog = await loadDevinModelCatalog({ config });
  const { families, standalone } = reasoningFamiliesFor(config, catalog);
  const variants = new Map(
    catalog
      .flatMap((family) => family.variants ?? [])
      .map((variant) => [variant.model_uid, variant] as const),
  );

  const rows: ModelCatalogEntry[] = Object.entries(families).map(([id, family]) => {
    const levels = familyLevels(family);
    const defaultLevel = familyDefaultLevel(family);
    return {
      provider: params.providerId,
      id,
      name: family.label ?? id,
      nativeRuntime: params.runtimeId,
      inference: { chat: true },
      reasoning: true,
      input: ["text", "image"],
      ...(family.contextWindow ? { contextWindow: family.contextWindow } : {}),
      ...(levels.length > 0
        ? {
            compat: {
              thinkingLevels: levels,
              ...(defaultLevel ? { defaultThinkingLevel: defaultLevel } : {}),
            },
          }
        : {}),
    };
  });

  const seen = new Set(rows.map((row) => row.id));
  for (const id of standalone) {
    if (seen.has(id)) continue;
    seen.add(id);
    const variant = variants.get(id);
    if (!variant) continue;
    rows.push({
      provider: params.providerId,
      id,
      name: variant.label ?? id,
      nativeRuntime: params.runtimeId,
      inference: { chat: true },
      reasoning: false,
      input: ["text", "image"],
      ...(variant.max_context_tokens ? { contextWindow: variant.max_context_tokens } : {}),
    });
  }
  return rows;
}
