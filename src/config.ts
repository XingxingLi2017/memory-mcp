/**
 * Centralized configuration for memory-mcp.
 *
 * Priority: config file (~/memory-mcp.json) > built-in defaults.
 * Copilot CLI and Claude Code share the same config and database.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionDirConfig = {
  dir: string;
  /** 'copilot' scans {dir}/{uuid}/events.jsonl, 'claude' scans {dir}/{project}/*.jsonl */
  kind: "copilot" | "claude";
};

export interface MemoryConfig {
  workspace: string;
  dbPath: string;
  chunkSize: number;
  tokenMax: number;
  sessionDays: number;
  sessionMax: number;
  sessionDirs: SessionDirConfig[];
  extraDirs: string[];
  model: string;
  /** FTS weight in hybrid search (0–1). Vector weight = 1 - ftsWeight. Default: 0.5 */
  ftsWeight: number;
  /** Minimum relevance score threshold (0–1). Results below this are dropped. Default: 0.01 */
  minScore: number;
  /** Maximum number of search results returned. Default: 10 */
  maxResults: number;
  /** Enable local/shared-host vector embeddings and hybrid search. Default: true */
  vectorSearch: boolean;
  /** Query timeout in ms when using the shared embed host (100–3600000). */
  embedHostQueryTimeoutMs: number;
  /** Indexing timeout in ms when using the shared embed host (100–3600000). */
  embedHostIndexTimeoutMs: number;
}

type ConfigKeySpec =
  | { type: "string" }
  | { type: "boolean" }
  | { type: "number"; min: number; max: number; integer?: boolean; round?: boolean }
  | { type: "pathList" }
  | { type: "sessionDirs" };

/** Single source of truth for config key types, ranges, and CLI parsing/clamping. */
const CONFIG_SCHEMA: Readonly<Record<keyof MemoryConfig, ConfigKeySpec>> = {
  workspace: { type: "string" },
  dbPath: { type: "string" },
  chunkSize: { type: "number", min: 64, max: 4096, integer: true },
  tokenMax: { type: "number", min: 100, max: 16384, integer: true },
  sessionDays: { type: "number", min: 0, max: Infinity, integer: true },
  sessionMax: { type: "number", min: -1, max: Infinity, integer: true },
  sessionDirs: { type: "sessionDirs" },
  extraDirs: { type: "pathList" },
  model: { type: "string" },
  ftsWeight: { type: "number", min: 0, max: 1 },
  minScore: { type: "number", min: 0, max: 1 },
  maxResults: { type: "number", min: 1, max: 100, integer: true, round: true },
  vectorSearch: { type: "boolean" },
  embedHostQueryTimeoutMs: { type: "number", min: 100, max: 3_600_000, integer: true, round: true },
  embedHostIndexTimeoutMs: { type: "number", min: 100, max: 3_600_000, integer: true, round: true },
};

export const CONFIG_KEYS = Object.keys(CONFIG_SCHEMA) as (keyof MemoryConfig)[];

/** Parse and validate a CLI string value according to CONFIG_SCHEMA. */
export function parseConfigValue(key: keyof MemoryConfig, value: string): MemoryConfig[keyof MemoryConfig] {
  const spec = CONFIG_SCHEMA[key];
  if (spec.type === "string") return value;
  if (spec.type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error(`${key} must be "true" or "false", got "${value}"`);
  }
  if (spec.type === "pathList") {
    return value.split(",").map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d));
  }
  if (spec.type === "sessionDirs") {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) throw new Error("must be an array");
      for (const item of parsed) {
        if (!item?.dir || !["copilot", "claude"].includes(item.kind)) {
          throw new Error(`each entry needs {dir, kind: "copilot"|"claude"}`);
        }
      }
      return parsed as SessionDirConfig[];
    } catch (err) {
      throw new Error(
        `sessionDirs must be valid JSON array, e.g. '[{"dir":"/path","kind":"copilot"}]'\n` +
        `Error: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  const n = value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`${key} must be a number, got "${value}"`);
  }
  if (n < spec.min || n > spec.max) {
    throw new Error(`${key} must be between ${spec.min} and ${spec.max === Infinity ? "∞" : spec.max}, got ${n}`);
  }
  if (spec.integer && !Number.isInteger(n)) {
    throw new Error(`${key} must be an integer, got "${value}"`);
  }
  return n;
}

/** Partial config as stored in the JSON file (all fields optional). */
export type MemoryConfigFile = Partial<MemoryConfig>;

/** Config file structure with multi-profile support. */
export type ConfigFileData = MemoryConfigFile & {
  defaultProfile?: string;
  profiles?: Record<string, MemoryConfigFile>;
};

export const DEFAULT_PROFILE = "default";

/** Validate profile name: only [a-zA-Z0-9_-], no path traversal. */
const VALID_PROFILE_RE = /^[a-zA-Z0-9_-]+$/;
export function validateProfileName(name: string): void {
  if (!VALID_PROFILE_RE.test(name)) {
    throw new Error(`Invalid profile name "${name}". Only letters, numbers, hyphens and underscores allowed.`);
  }
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? "~";

export const DEFAULT_WORKDIR = path.join(HOME, ".memory-mcp-workdir");

export const DEFAULT_MODEL = "hf:ggml-org/embeddinggemma-300M-GGUF/embeddinggemma-300M-Q8_0.gguf";

export const DEFAULT_SESSION_DIRS: readonly SessionDirConfig[] = [
  { dir: path.join(HOME, ".copilot", "session-state"), kind: "copilot" },
  { dir: path.join(HOME, ".claude", "projects"), kind: "claude" },
];

const SHIPPED_DEFAULTS = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL("../../config.default.json", import.meta.url)), "utf-8"),
) as Pick<MemoryConfig, "vectorSearch" | "embedHostQueryTimeoutMs" | "embedHostIndexTimeoutMs">;

export const DEFAULTS: Readonly<MemoryConfig> = {
  workspace: DEFAULT_WORKDIR,
  dbPath: "", // derived from workspace if empty
  chunkSize: 512,
  tokenMax: 4096,
  sessionDays: 30,
  sessionMax: -1,
  sessionDirs: DEFAULT_SESSION_DIRS as SessionDirConfig[],
  extraDirs: [],
  model: DEFAULT_MODEL,
  ftsWeight: 0.5,
  minScore: 0.01,
  maxResults: 10,
  ...SHIPPED_DEFAULTS,
};

export const CONFIG_FILENAME = "memory-mcp.json";

// ---------------------------------------------------------------------------
// Config file I/O
// ---------------------------------------------------------------------------

/** Return the config file path (inside the workdir: ~/.memory-mcp-workdir/memory-mcp.json). */
export function configFilePath(): string {
  return path.join(DEFAULT_WORKDIR, CONFIG_FILENAME);
}

/** Read the config file strictly: returns {} only if missing; throws if invalid JSON or not an object. */
export function readConfigFileStrict(filePath?: string): ConfigFileData {
  const p = filePath ?? configFilePath();
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf-8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Config file ${p} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config file ${p} must contain a JSON object`);
  }
  return parsed as ConfigFileData;
}

/** Read the config file. Returns {} if missing or invalid. */
export function readConfigFile(filePath?: string): ConfigFileData {
  try {
    return readConfigFileStrict(filePath);
  } catch {
    // missing or invalid — fine
    return {};
  }
}

/** Save config data to the file. */
export function saveConfigFile(data: ConfigFileData, filePath?: string): void {
  const p = filePath ?? configFilePath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

/** Delete the config file (reset to defaults). Returns true if deleted. */
export function deleteConfigFile(filePath?: string): boolean {
  const p = filePath ?? configFilePath();
  try {
    fs.unlinkSync(p);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Load config (file > defaults)
// ---------------------------------------------------------------------------

/** Clamp a number within [min, max], falling back to fallback if invalid. */
function clamp(val: number | undefined, min: number, max: number, fallback: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function clampNumericKey(key: keyof MemoryConfig, val: unknown): number {
  const spec = CONFIG_SCHEMA[key];
  if (spec.type !== "number") throw new Error(`${key} is not a numeric config key`);
  const fallback = DEFAULTS[key] as number;
  const clamped = typeof val === "number" ? clamp(val, spec.min, spec.max, fallback) : fallback;
  return spec.round ? Math.round(clamped) : clamped;
}

/**
 * Load and merge configuration for a specific profile.
 * Priority: overrides > profile config > top-level config > defaults.
 * Numeric fields are clamped to valid ranges (guards against hand-edited JSON).
 *
 * If the config file uses the legacy flat format (no profiles section),
 * it's treated as a single "default" profile for backward compatibility.
 */
export function loadConfig(
  opts?: { profile?: string; overrides?: MemoryConfigFile; configPath?: string },
): MemoryConfig {
  const fileData = readConfigFile(opts?.configPath);

  // Determine which profile to use
  const profileName = opts?.profile ?? fileData.defaultProfile ?? DEFAULT_PROFILE;
  validateProfileName(profileName);

  // Merge: profile-specific fields over top-level fields
  const profileData = fileData.profiles?.[profileName] ?? {};
  const isLegacyFormat = !fileData.profiles;

  // Top-level fields (legacy flat format or shared defaults)
  // In legacy format (no profiles section): inherit top-level workspace for backward compat
  // In profile format: workspace only comes from profile or profileName to avoid cross-pollution
  const { profiles: _, defaultProfile: __, ...topLevel } = fileData;
  const file: MemoryConfigFile = { ...topLevel, ...profileData };

  const overrides = opts?.overrides;
  const vectorSearch = overrides?.vectorSearch ?? file.vectorSearch;
  const workspace = overrides?.workspace
    ?? profileData.workspace
    ?? (isLegacyFormat ? topLevel.workspace : undefined)
    ?? path.join(DEFAULT_WORKDIR, profileName);

  return {
    workspace,
    // dbPath: like workspace, not inherited from top-level in profile mode to maintain isolation
    dbPath: overrides?.dbPath
      ?? profileData.dbPath
      ?? (isLegacyFormat ? topLevel.dbPath : undefined)
      ?? path.join(workspace, "memory.db"),
    chunkSize: clampNumericKey("chunkSize", overrides?.chunkSize ?? file.chunkSize),
    tokenMax: clampNumericKey("tokenMax", overrides?.tokenMax ?? file.tokenMax),
    sessionDays: clampNumericKey("sessionDays", overrides?.sessionDays ?? file.sessionDays),
    sessionMax: clampNumericKey("sessionMax", overrides?.sessionMax ?? file.sessionMax),
    sessionDirs: overrides?.sessionDirs ?? file.sessionDirs ?? DEFAULTS.sessionDirs,
    extraDirs: overrides?.extraDirs ?? file.extraDirs ?? DEFAULTS.extraDirs,
    model: overrides?.model ?? file.model ?? DEFAULTS.model,
    ftsWeight: clampNumericKey("ftsWeight", overrides?.ftsWeight ?? file.ftsWeight),
    minScore: clampNumericKey("minScore", overrides?.minScore ?? file.minScore),
    maxResults: clampNumericKey("maxResults", overrides?.maxResults ?? file.maxResults),
    vectorSearch: typeof vectorSearch === "boolean" ? vectorSearch : DEFAULTS.vectorSearch,
    embedHostQueryTimeoutMs: clampNumericKey(
      "embedHostQueryTimeoutMs",
      overrides?.embedHostQueryTimeoutMs ?? file.embedHostQueryTimeoutMs,
    ),
    embedHostIndexTimeoutMs: clampNumericKey(
      "embedHostIndexTimeoutMs",
      overrides?.embedHostIndexTimeoutMs ?? file.embedHostIndexTimeoutMs,
    ),
  };
}

/** List all profile names from the config file. Always includes the default profile. */
export function listProfiles(configPath?: string): string[] {
  const fileData = readConfigFile(configPath);
  const defaultP = fileData.defaultProfile ?? DEFAULT_PROFILE;
  if (fileData.profiles) {
    const names = new Set(Object.keys(fileData.profiles));
    names.add(defaultP);
    return Array.from(names);
  }
  return [defaultP];
}

/** Get the default profile name. */
export function getDefaultProfile(configPath?: string): string {
  const fileData = readConfigFile(configPath);
  return fileData.defaultProfile ?? DEFAULT_PROFILE;
}

/** Ensure fileData has a profiles section. Migrates legacy flat fields if needed. */
function ensureProfilesSection(fileData: ConfigFileData): void {
  if (!fileData.profiles) {
    // Migrate all profile-scoped legacy fields into profiles.default
    const legacy: MemoryConfigFile = {};
    if (fileData.workspace) legacy.workspace = fileData.workspace;
    if (fileData.dbPath) legacy.dbPath = fileData.dbPath;
    fileData.profiles = Object.keys(legacy).length > 0
      ? { [DEFAULT_PROFILE]: legacy }
      : {};
  }
}

/** Save config for a specific profile. */
export function saveProfileConfig(
  profileName: string,
  partial: MemoryConfigFile,
  configPath?: string,
): void {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFileStrict(filePath);
  ensureProfilesSection(fileData);

  if (!fileData.profiles![profileName]) {
    console.error(`[memory-mcp] Note: Profile "${profileName}" created implicitly via config set.`);
  }

  fileData.profiles![profileName] = { ...(fileData.profiles![profileName] ?? {}), ...partial };
  saveConfigFile(fileData, filePath);
}

/**
 * Remove a single key override for a profile (or top-level key in the legacy flat format).
 * Returns true if the override was present and removed, false if nothing changed.
 */
export function unsetProfileConfigKey(
  profileName: string,
  key: keyof MemoryConfig,
  configPath?: string,
): boolean {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFileStrict(filePath);

  if (fileData.profiles) {
    const profileObj = fileData.profiles[profileName];
    if (!profileObj || !(key in profileObj)) return false;
    delete profileObj[key];
  } else {
    const defaultP = fileData.defaultProfile ?? DEFAULT_PROFILE;
    if (profileName !== defaultP || !(key in fileData)) return false;
    delete fileData[key];
  }
  saveConfigFile(fileData, filePath);
  return true;
}

/** Create a new profile (empty config). Returns false if already exists. */
export function createProfile(profileName: string, configPath?: string): boolean {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFile(filePath);
  ensureProfilesSection(fileData);

  if (fileData.profiles![profileName]) return false;
  fileData.profiles![profileName] = {};
  saveConfigFile(fileData, filePath);
  return true;
}

/** Delete a profile. Returns false if not found. */
export function deleteProfile(profileName: string, configPath?: string): boolean {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFile(filePath);
  if (!fileData.profiles?.[profileName]) return false;
  delete fileData.profiles[profileName];
  if (fileData.defaultProfile === profileName) {
    const remaining = Object.keys(fileData.profiles);
    if (remaining.length === 0) {
      console.error(`[memory-mcp] Warning: No profiles remaining. Default reset to "${DEFAULT_PROFILE}".`);
    }
    fileData.defaultProfile = remaining[0] ?? DEFAULT_PROFILE;
  }
  saveConfigFile(fileData, filePath);
  return true;
}

/** Reset a profile config to empty (keeps the profile entry). Returns false if not found. */
export function resetProfile(profileName: string, configPath?: string): boolean {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFile(filePath);
  if (!fileData.profiles?.[profileName]) return false;
  fileData.profiles[profileName] = {};
  saveConfigFile(fileData, filePath);
  return true;
}

/** Set the default profile. Returns false if the profile doesn't exist. */
export function setDefaultProfile(profileName: string, configPath?: string): boolean {
  validateProfileName(profileName);
  const filePath = configPath ?? configFilePath();
  const fileData = readConfigFile(filePath);
  if (!fileData.profiles?.[profileName]) return false;
  fileData.defaultProfile = profileName;
  saveConfigFile(fileData, filePath);
  return true;
}

/**
 * Resolve extraDirs to undefined if empty (for backward compat with callers
 * that check `if (extraDirs)` / pass to functions expecting `string[] | undefined`).
 */
export function resolvedExtraDirs(config: MemoryConfig): string[] | undefined {
  return config.extraDirs.length > 0 ? config.extraDirs : undefined;
}

// ---------------------------------------------------------------------------
// Migration from legacy directories (~/.copilot, ~/.claude)
// ---------------------------------------------------------------------------

const MEMORY_ROOT_FILES = ["MEMORY.md", "memory.md", "MEMORY.txt", "memory.txt"];

function copyIfMissing(src: string, dest: string): boolean {
  if (fs.existsSync(dest)) return false;
  const dir = path.dirname(dest);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

function copyDirMerge(srcDir: string, destDir: string): number {
  if (!fs.existsSync(srcDir)) return 0;
  let count = 0;
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      count += copyDirMerge(srcPath, destPath);
    } else if (entry.isFile()) {
      if (copyIfMissing(srcPath, destPath)) count++;
    }
  }
  return count;
}

/**
 * Migrate memory files from legacy directories (~/.copilot, ~/.claude) to the new workdir.
 * Only runs if the new workdir has no MEMORY.md and no memory/ directory.
 * Safe to call from both setup.ts and server.ts.
 */
export function migrateFromLegacyDirs(workspaceDir: string): void {
  const hasMemoryFile = MEMORY_ROOT_FILES.some((f) => fs.existsSync(path.join(workspaceDir, f)));
  const hasMemoryDir = fs.existsSync(path.join(workspaceDir, "memory"));
  if (hasMemoryFile || hasMemoryDir) return;

  // Legacy sources: ~/.copilot, ~/.claude
  // Also include workdir root (pre-profile layout) but ONLY for the default profile
  // to prevent old root data from bleeding into every new profile
  const isDefaultProfile = workspaceDir === path.join(DEFAULT_WORKDIR, DEFAULT_PROFILE);
  const legacyDirs = [
    path.join(HOME, ".copilot"),
    path.join(HOME, ".claude"),
    ...(isDefaultProfile ? [DEFAULT_WORKDIR] : []),
  ].filter((d) => d !== workspaceDir); // don't migrate from self

  let migrated = false;

  for (const legacyDir of legacyDirs) {
    if (!fs.existsSync(legacyDir)) continue;
    const label = path.basename(legacyDir);

    for (const file of MEMORY_ROOT_FILES) {
      const src = path.join(legacyDir, file);
      if (fs.existsSync(src) && copyIfMissing(src, path.join(workspaceDir, file))) {
        if (!migrated) {
          console.error(`[memory-mcp] Migrating memory files to ${workspaceDir}:`);
          migrated = true;
        }
        console.error(`[memory-mcp]   ✓ Copied ${file} from ~/${label}/`);
      }
    }

    const srcMemDir = path.join(legacyDir, "memory");
    if (fs.existsSync(srcMemDir)) {
      const count = copyDirMerge(srcMemDir, path.join(workspaceDir, "memory"));
      if (count > 0) {
        if (!migrated) {
          console.error(`[memory-mcp] Migrating memory files to ${workspaceDir}:`);
          migrated = true;
        }
        console.error(`[memory-mcp]   ✓ Copied memory/ (${count} files) from ~/${label}/`);
      }
    }
  }

  if (migrated) {
    console.error("[memory-mcp]   Note: Original files retained. Remove manually when ready.");
  }
}
