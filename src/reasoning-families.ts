/**
 * Collapses Devin's per-effort model variants (`claude-opus-5-5-medium`,
 * `-high`, `-max`, ...) into one OpenClaw model per family, so OpenClaw's
 * thinking-level control picks the variant instead of the model list.
 *
 * Families come from `devin models list --format json` (auto-derived from
 * variant suffixes) and/or the plugin's `reasoningFamilies` config.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { readDevinCredentialsSync } from "./devin-quota.js";

export const REASONING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

const LEVEL_RANK: Record<ReasoningLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** Devin variant suffix -> OpenClaw thinking level. */
const SUFFIX_LEVEL: Record<string, ReasoningLevel> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const VARIANT_SUFFIX = /^(none|minimal|low|medium|high|xhigh|max)(?:-(fast|priority|lightning))?$/;

export type LevelMap = Partial<Record<ReasoningLevel, string>>;

export type ReasoningFamily = {
  label?: string;
  /** thinking level -> `devin --model` id */
  levels: LevelMap;
  /** thinking level -> `devin --model` id used when OpenClaw fast mode is on */
  fastLevels?: LevelMap;
  /** used when no thinking level is set, or the level has no variant */
  base?: string;
  defaultLevel?: ReasoningLevel;
  aliases?: string[];
  contextWindow?: number;
  maxTokens?: number;
};

export type ReasoningFamilies = Record<string, ReasoningFamily>;

export type DevinModelVariant = {
  model_uid?: string;
  label?: string;
  max_context_tokens?: number;
  max_output_tokens?: number;
};

export type DevinModelFamily = {
  family_label?: string;
  family_uid?: string;
  slug?: string;
  aliases?: string[];
  variants?: DevinModelVariant[];
};

export type ReasoningFamilyConfig = {
  levels?: Record<string, string>;
  fastLevels?: Record<string, string>;
  base?: string;
  defaultLevel?: string;
  label?: string;
  aliases?: string[];
};

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === "string" && (REASONING_LEVELS as readonly string[]).includes(value);
}

function familyKey(family: DevinModelFamily): string | undefined {
  const raw = family.family_uid ?? family.slug;
  return raw ? raw.toLowerCase().replace(/\./g, "-") : undefined;
}

/** Split Devin's catalog into reasoning families plus variants that don't fit
 * the `<family>-<effort>[-fast|-priority|-lightning]` naming (listed individually). */
export function deriveReasoningFamilies(families: DevinModelFamily[]): {
  families: ReasoningFamilies;
  standalone: DevinModelVariant[];
} {
  const derived: ReasoningFamilies = {};
  const standalone: DevinModelVariant[] = [];
  for (const family of families) {
    const key = familyKey(family);
    const variants = (family.variants ?? []).filter((v) => v.model_uid);
    if (!key) {
      standalone.push(...variants);
      continue;
    }
    const entry: ReasoningFamily = { label: family.family_label, levels: {}, fastLevels: {} };
    const rest: DevinModelVariant[] = [];
    for (const variant of variants) {
      const uid = variant.model_uid as string;
      const lower = uid.toLowerCase();
      const match = lower.startsWith(`${key}-`)
        ? VARIANT_SUFFIX.exec(lower.slice(key.length + 1))
        : null;
      if (lower === key) {
        entry.base = uid;
      } else if (match) {
        const level = SUFFIX_LEVEL[match[1]];
        const target = match[2] ? entry.fastLevels! : entry.levels;
        target[level] ??= uid;
      } else {
        rest.push(variant);
        continue;
      }
      entry.contextWindow ??= variant.max_context_tokens;
      entry.maxTokens ??= variant.max_output_tokens;
    }
    if (Object.keys(entry.levels).length === 0) {
      standalone.push(...variants);
      continue;
    }
    if (Object.keys(entry.fastLevels!).length === 0) delete entry.fastLevels;
    const aliases = new Set(
      [family.family_uid, family.slug, ...(family.aliases ?? [])]
        .filter((a): a is string => Boolean(a))
        .map((a) => a.toLowerCase())
        .filter((a) => a !== key),
    );
    if (aliases.size > 0) entry.aliases = [...aliases];
    derived[key] = entry;
    standalone.push(...rest);
  }
  return { families: derived, standalone };
}

function levelMapFromConfig(raw: Record<string, string> | undefined): LevelMap {
  const map: LevelMap = {};
  for (const [level, uid] of Object.entries(raw ?? {})) {
    const normalized = level.toLowerCase() === "none" ? "off" : level.toLowerCase();
    if (isReasoningLevel(normalized) && typeof uid === "string" && uid.trim()) {
      map[normalized] = uid.trim();
    }
  }
  return map;
}

/** Configured families replace auto-derived ones with the same id. */
export function mergeConfiguredFamilies(
  auto: ReasoningFamilies,
  configured: Record<string, ReasoningFamilyConfig> | undefined,
): ReasoningFamilies {
  const merged: ReasoningFamilies = { ...auto };
  for (const [id, raw] of Object.entries(configured ?? {})) {
    const levels = levelMapFromConfig(raw.levels);
    const base = raw.base?.trim();
    if (Object.keys(levels).length === 0 && !base) continue;
    const fastLevels = levelMapFromConfig(raw.fastLevels);
    const key = id.toLowerCase().replace(/\./g, "-");
    merged[key] = {
      label: raw.label ?? auto[key]?.label ?? id,
      levels,
      ...(Object.keys(fastLevels).length > 0 ? { fastLevels } : {}),
      ...(base ? { base } : {}),
      ...(isReasoningLevel(raw.defaultLevel) ? { defaultLevel: raw.defaultLevel } : {}),
      ...(raw.aliases ? { aliases: raw.aliases.map((a) => a.toLowerCase()) } : {}),
      contextWindow: auto[key]?.contextWindow,
      maxTokens: auto[key]?.maxTokens,
    };
  }
  return merged;
}

export function findReasoningFamily(
  families: ReasoningFamilies,
  modelId: string,
): { id: string; family: ReasoningFamily } | undefined {
  const key = modelId.trim().toLowerCase();
  if (families[key]) return { id: key, family: families[key] };
  for (const [id, family] of Object.entries(families)) {
    if (family.aliases?.includes(key)) return { id, family };
  }
  return undefined;
}

export function familyLevels(family: ReasoningFamily): ReasoningLevel[] {
  return REASONING_LEVELS.filter((level) => family.levels[level]);
}

export function familyDefaultLevel(family: ReasoningFamily): ReasoningLevel | undefined {
  const levels = familyLevels(family);
  if (family.defaultLevel && levels.includes(family.defaultLevel)) return family.defaultLevel;
  return (["medium", "high"] as const).find((l) => levels.includes(l)) ?? levels[0];
}

/** Pick the `devin --model` id for a family at a thinking level. Unmapped
 * levels use the family's base model, else the nearest lower tier, else the
 * nearest higher one. Fast mode only swaps in an exact-level fast variant. */
export function resolveFamilyVariant(
  family: ReasoningFamily,
  level: string | undefined,
  fast = false,
): string | undefined {
  const requested = isReasoningLevel(level) ? level : familyDefaultLevel(family);
  if (!isReasoningLevel(level) && family.base) return family.base;
  if (!requested) return family.base;
  const pick = (map: LevelMap): string | undefined => {
    if (map[requested]) return map[requested];
    if (family.base) return undefined;
    const available = REASONING_LEVELS.filter((l) => map[l]);
    const lower = available.filter((l) => LEVEL_RANK[l] <= LEVEL_RANK[requested]).at(-1);
    return map[lower ?? available[0]];
  };
  return (fast ? family.fastLevels?.[requested] : undefined) ?? pick(family.levels) ?? family.base;
}

function cachePath(env: NodeJS.ProcessEnv): string {
  return join(
    env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"),
    "openclaw-devin-cli",
    "models.json",
  );
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}


function stableJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item) ?? "null").join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key]) ?? "null"}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function devinConfigFingerprint(env: NodeJS.ProcessEnv): string {
  const file = join(
    env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config"),
    "devin",
    "config.json",
  );
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { devin?: unknown };
    // Organization selection can change account-visible models. Hashing the
    // whole `devin` object keeps the cache correct without writing org ids.
    const stable = stableJson(parsed.devin);
    return stable ? hash(stable) : "absent";
  } catch {
    return "absent";
  }
}

function resolveExecutable(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (command.includes("/") || isAbsolute(command)) return command;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep searching PATH
    }
  }
  return undefined;
}

function executableIdentity(command: string, env: NodeJS.ProcessEnv): string {
  const resolved = resolveExecutable(command, env);
  if (!resolved) return `unresolved:${command}`;
  try {
    const stat = statSync(resolved);
    return `${resolved}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return `unresolved:${command}`;
  }
}

const versionByExecutable = new Map<string, string>();

function devinCliVersion(command: string, env: NodeJS.ProcessEnv): string {
  const identity = executableIdentity(command, env);
  const cached = versionByExecutable.get(identity);
  if (cached) return cached;
  let version = "unknown";
  try {
    const output = execFileSync(command, ["--version"], {
      timeout: 5_000,
      env: { ...env, CI: "1", NO_COLOR: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    version = output.split(/\r?\n/, 1)[0] || "unknown";
  } catch {
    // Keep the executable identity in the cache fingerprint as a fallback signal.
  }
  versionByExecutable.set(identity, version);
  return version;
}

/** Fingerprint every input that can change the raw Devin model catalog. Plugin
 * family config is deliberately excluded because it is applied after the raw
 * catalog is loaded. Credentials are hashed; secrets are never written. */
export function devinCatalogCacheFingerprint(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envKey = env.WINDSURF_API_KEY?.trim();
  const credentials = readDevinCredentialsSync(env);
  const apiKey = envKey || credentials?.apiKey;
  return hash(
    JSON.stringify({
      command,
      executable: executableIdentity(command, env),
      version: devinCliVersion(command, env),
      account: apiKey ? hash(apiKey) : "anonymous",
      apiServerUrl: credentials?.apiServerUrl ?? "default",
      devinConfig: devinConfigFingerprint(env),
    }),
  );
}

let memoryCatalog: { fingerprint: string; families: DevinModelFamily[] } | undefined;

export function rememberDevinCatalog(
  families: DevinModelFamily[],
  fingerprint: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  memoryCatalog = { fingerprint, families };
  try {
    const file = cachePath(env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ fingerprint, families }));
  } catch {
    // cache is best-effort
  }
}

export function parseDevinCatalog(output: string): DevinModelFamily[] {
  const parsed = JSON.parse(output) as { families?: DevinModelFamily[] };
  return parsed.families ?? [];
}

/** Synchronous catalog lookup for per-run hooks: memory, fingerprint-matched
 * disk cache, then a one-off `devin models list`. */
export function loadDevinCatalogSync(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): DevinModelFamily[] {
  const fingerprint = devinCatalogCacheFingerprint(command, env);
  if (memoryCatalog?.fingerprint === fingerprint) return memoryCatalog.families;
  try {
    const cached = JSON.parse(readFileSync(cachePath(env), "utf8")) as {
      fingerprint?: string;
      families?: DevinModelFamily[];
    };
    if (cached.fingerprint === fingerprint && Array.isArray(cached.families)) {
      memoryCatalog = { fingerprint, families: cached.families };
      return memoryCatalog.families;
    }
  } catch {
    // fall through to a live lookup
  }
  try {
    const output = execFileSync(command, ["models", "list", "--format", "json"], {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...env, CI: "1", NO_COLOR: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const families = parseDevinCatalog(output);
    rememberDevinCatalog(families, fingerprint, env);
    return families;
  } catch {
    memoryCatalog = { fingerprint, families: [] };
    return memoryCatalog.families;
  }
}
