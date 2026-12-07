/**
 * Shared model-catalog helpers for `devin-cli`.
 *
 * Used by the manifest `providerCatalogEntry` module, the runtime provider,
 * and the harness-owned native inventory. Model rows are discovered through
 * the harness; this module owns shared Devin catalog parsing and auth evidence.
 */
import { execFile } from "node:child_process";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import { deriveReasoningFamilies, mergeConfiguredFamilies, devinCatalogCacheFingerprint, parseDevinCatalog, rememberDevinCatalog, } from "./reasoning-families.js";
import { readDevinCredentialsSync } from "./devin-quota.js";
const BACKEND_ID = "devin-cli";
export const INERT_TRANSPORT = { api: "openai-responses", baseUrl: "http://127.0.0.1:9/" };
function rawPluginConfig(config) {
    return (resolvePluginConfigObject(config, BACKEND_ID) ?? {});
}
export function devinCommand(ctx) {
    const command = rawPluginConfig(ctx.config).command;
    if (typeof command === "string" && command.trim())
        return command.trim();
    return (ctx.env ?? process.env).DEVIN_OPENCLAW_COMMAND?.trim() || "devin";
}
/** Reasoning families in effect: auto-derived from Devin's catalog (unless
 * `autoReasoningFamilies: false`) with configured `reasoningFamilies` on top. */
export function reasoningFamiliesFor(config, catalog) {
    const raw = rawPluginConfig(config);
    const derived = deriveReasoningFamilies(catalog);
    const auto = raw.autoReasoningFamilies === false ? {} : derived.families;
    const families = mergeConfiguredFamilies(auto, raw.reasoningFamilies);
    const claimed = new Set();
    for (const family of Object.values(families)) {
        for (const uid of [
            ...Object.values(family.levels),
            ...Object.values(family.fastLevels ?? {}),
            family.base,
        ]) {
            if (uid)
                claimed.add(uid.toLowerCase());
        }
    }
    const standalone = catalog
        .flatMap((f) => f.variants ?? [])
        .map((v) => v.model_uid)
        .filter((uid) => Boolean(uid) && !claimed.has(uid.toLowerCase()));
    return { families, standalone };
}
/** Live raw Devin catalog, with the persistent cache fingerprinted before it is written. */
export async function loadDevinModelCatalog(ctx) {
    const env = ctx.env ?? process.env;
    const command = devinCommand(ctx);
    const fingerprint = devinCatalogCacheFingerprint(command, env);
    const output = await new Promise((resolve, reject) => {
        execFile(command, ["models", "list", "--format", "json"], {
            timeout: 20_000,
            maxBuffer: 8 * 1024 * 1024,
            env: { ...env, CI: "1", NO_COLOR: "1" },
            signal: ctx.signal,
        }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    const catalog = parseDevinCatalog(output);
    rememberDevinCatalog(catalog, fingerprint, env);
    return catalog;
}
export function resolveDevinCliSyntheticAuth({ provider, env = process.env, }) {
    if (provider?.toLowerCase() !== BACKEND_ID) {
        return undefined;
    }
    if (!env.WINDSURF_API_KEY?.trim() && !readDevinCredentialsSync(env)) {
        return undefined;
    }
    return {
        apiKey: "openclaw:devin-cli-native-auth",
        source: "Devin CLI native auth",
        mode: "oauth",
        nativeAuth: {
            runtime: BACKEND_ID,
            mode: "oauth",
            display: { kind: "subscription" },
        },
    };
}
const devinCliProviderDiscovery = {
    id: BACKEND_ID,
    label: "Devin CLI",
    docsPath: "https://github.com/shlomokabareti/openclaw-devin-cli",
    auth: [],
    authScope: "plugin",
    resolveSyntheticAuth: resolveDevinCliSyntheticAuth,
};
export default devinCliProviderDiscovery;
