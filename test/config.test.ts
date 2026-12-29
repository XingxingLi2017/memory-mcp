import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadConfig,
  validateProfileName,
  readConfigFile,
  saveConfigFile,
  deleteConfigFile,
  listProfiles,
  getDefaultProfile,
  createProfile,
  deleteProfile,
  resetProfile,
  setDefaultProfile,
  saveProfileConfig,
  CONFIG_KEYS,
  DEFAULTS,
  DEFAULT_PROFILE,
  type ConfigFileData,
  type MemoryConfig,
} from "../src/config.js";
import { tmpConfigDir, cleanupDir } from "./test-utils.js";

const SETUP_SCRIPT = fileURLToPath(new URL("../src/setup.js", import.meta.url));

function runSetup(home: string, args: string[]) {
  return spawnSync(process.execPath, [SETUP_SCRIPT, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: "utf-8",
  });
}

// ---------------------------------------------------------------------------
// validateProfileName
// ---------------------------------------------------------------------------

test("validateProfileName accepts valid names", () => {
  validateProfileName("default");
  validateProfileName("my-profile");
  validateProfileName("coding_123");
  validateProfileName("A");
});

test("validateProfileName rejects invalid names", () => {
  assert.throws(() => validateProfileName(""), /Invalid profile name/);
  assert.throws(() => validateProfileName("has space"), /Invalid profile name/);
  assert.throws(() => validateProfileName("../traversal"), /Invalid profile name/);
  assert.throws(() => validateProfileName("a/b"), /Invalid profile name/);
});

// ---------------------------------------------------------------------------
// loadConfig defaults
// ---------------------------------------------------------------------------

test("loadConfig returns sensible defaults with no config file", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));
  const cfg = loadConfig({ configPath });

  assert.equal(cfg.chunkSize, DEFAULTS.chunkSize);
  assert.equal(cfg.tokenMax, DEFAULTS.tokenMax);
  assert.equal(cfg.sessionDays, DEFAULTS.sessionDays);
  assert.equal(cfg.sessionMax, DEFAULTS.sessionMax);
  assert.equal(cfg.ftsWeight, DEFAULTS.ftsWeight);
  assert.equal(cfg.minScore, DEFAULTS.minScore);
  assert.equal(cfg.maxResults, DEFAULTS.maxResults);
  assert.equal(cfg.model, DEFAULTS.model);
});

// ---------------------------------------------------------------------------
// loadConfig — ftsWeight / minScore / maxResults clamping
// ---------------------------------------------------------------------------

test("loadConfig clamps ftsWeight to [0, 1]", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ profiles: { default: { ftsWeight: -0.5 } } }, configPath);
  assert.equal(loadConfig({ configPath }).ftsWeight, 0);

  saveConfigFile({ profiles: { default: { ftsWeight: 1.5 } } }, configPath);
  assert.equal(loadConfig({ configPath }).ftsWeight, 1);

  saveConfigFile({ profiles: { default: { ftsWeight: 0.7 } } }, configPath);
  assert.equal(loadConfig({ configPath }).ftsWeight, 0.7);
});

test("loadConfig clamps minScore to [0, 1]", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ profiles: { default: { minScore: -1 } } }, configPath);
  assert.equal(loadConfig({ configPath }).minScore, 0);

  saveConfigFile({ profiles: { default: { minScore: 5 } } }, configPath);
  assert.equal(loadConfig({ configPath }).minScore, 1);
});

test("loadConfig clamps maxResults to [1, 100] and rounds to integer", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ profiles: { default: { maxResults: 0 } } }, configPath);
  assert.equal(loadConfig({ configPath }).maxResults, 1);

  saveConfigFile({ profiles: { default: { maxResults: 200 } } }, configPath);
  assert.equal(loadConfig({ configPath }).maxResults, 100);

  saveConfigFile({ profiles: { default: { maxResults: 5.7 } } }, configPath);
  assert.equal(loadConfig({ configPath }).maxResults, 6); // Math.round
});

test("loadConfig falls back to defaults for non-finite values", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  fs.writeFileSync(configPath, JSON.stringify({
    profiles: { default: { ftsWeight: "not-a-number", maxResults: null } },
  }));
  const cfg = loadConfig({ configPath });
  assert.equal(cfg.ftsWeight, DEFAULTS.ftsWeight);
  assert.equal(cfg.maxResults, DEFAULTS.maxResults);
});

// ---------------------------------------------------------------------------
// loadConfig — overrides take priority
// ---------------------------------------------------------------------------

test("loadConfig overrides beat config file values", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ profiles: { default: { ftsWeight: 0.3, maxResults: 20 } } }, configPath);
  const cfg = loadConfig({
    configPath,
    overrides: { ftsWeight: 0.8, maxResults: 5 },
  });
  assert.equal(cfg.ftsWeight, 0.8);
  assert.equal(cfg.maxResults, 5);
});

test("loadConfig overrides are also clamped", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  const cfg = loadConfig({
    configPath,
    overrides: { ftsWeight: 2, maxResults: -10, minScore: 5 },
  });
  assert.equal(cfg.ftsWeight, 1);
  assert.equal(cfg.maxResults, 1);
  assert.equal(cfg.minScore, 1);
});

// ---------------------------------------------------------------------------
// loadConfig — chunkSize / tokenMax clamping
// ---------------------------------------------------------------------------

test("loadConfig clamps chunkSize and tokenMax", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ profiles: { default: { chunkSize: 10, tokenMax: 50 } } }, configPath);
  const cfg = loadConfig({ configPath });
  assert.equal(cfg.chunkSize, 64);   // min 64
  assert.equal(cfg.tokenMax, 100);   // min 100

  saveConfigFile({ profiles: { default: { chunkSize: 99999, tokenMax: 99999 } } }, configPath);
  const cfg2 = loadConfig({ configPath });
  assert.equal(cfg2.chunkSize, 4096);  // max 4096
  assert.equal(cfg2.tokenMax, 16384);  // max 16384
});

test("loadConfig preserves fractional sessionDays without rounding to 0", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  assert.equal(loadConfig({ configPath, overrides: { sessionDays: 0.25 } }).sessionDays, 0.25);

  saveConfigFile({ profiles: { default: { sessionDays: 0.25 } } }, configPath);
  assert.equal(loadConfig({ configPath }).sessionDays, 0.25);
});

// ---------------------------------------------------------------------------
// Profile management
// ---------------------------------------------------------------------------

test("profile CRUD operations", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  let profiles = listProfiles(configPath);
  assert.ok(profiles.includes(DEFAULT_PROFILE));

  assert.equal(createProfile("test-profile", configPath), true);
  profiles = listProfiles(configPath);
  assert.ok(profiles.includes("test-profile"));

  assert.equal(createProfile("test-profile", configPath), false);

  saveProfileConfig("test-profile", { ftsWeight: 0.8 }, configPath);
  const cfg = loadConfig({ profile: "test-profile", configPath });
  assert.equal(cfg.ftsWeight, 0.8);

  assert.equal(setDefaultProfile("test-profile", configPath), true);
  assert.equal(getDefaultProfile(configPath), "test-profile");

  assert.equal(resetProfile("test-profile", configPath), true);
  const cfgAfterReset = loadConfig({ profile: "test-profile", configPath });
  assert.equal(cfgAfterReset.ftsWeight, DEFAULTS.ftsWeight);

  assert.equal(deleteProfile("test-profile", configPath), true);
  profiles = listProfiles(configPath);
  assert.ok(!profiles.includes("test-profile"));
});

// ---------------------------------------------------------------------------
// Config file I/O
// ---------------------------------------------------------------------------

test("readConfigFile returns empty object for missing file", () => {
  const data = readConfigFile("/nonexistent/path/config.json");
  assert.deepEqual(data, {});
});

test("saveConfigFile + readConfigFile roundtrip", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  const data: ConfigFileData = {
    defaultProfile: "coding",
    profiles: {
      coding: { ftsWeight: 0.7, maxResults: 20 },
    },
  };
  saveConfigFile(data, configPath);
  const loaded = readConfigFile(configPath);
  assert.equal(loaded.defaultProfile, "coding");
  assert.equal(loaded.profiles?.coding?.ftsWeight, 0.7);
  assert.equal(loaded.profiles?.coding?.maxResults, 20);
});

test("deleteConfigFile removes file", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  saveConfigFile({ defaultProfile: "test" }, configPath);
  assert.ok(fs.existsSync(configPath));

  assert.equal(deleteConfigFile(configPath), true);
  assert.ok(!fs.existsSync(configPath));

  assert.equal(deleteConfigFile(configPath), false);
});

// ---------------------------------------------------------------------------
// Shipped defaults, embed-host timeout overrides and clamping
// ---------------------------------------------------------------------------

test("loadConfig loads shipped embed-host timeout defaults, supports per-profile override, clamps and rounds", (t) => {
  const { dir, configPath } = tmpConfigDir();
  t.after(() => cleanupDir(dir));

  const defCfg = loadConfig({ configPath });
  assert.equal(defCfg.embedHostQueryTimeoutMs, 10_000);
  assert.equal(defCfg.embedHostIndexTimeoutMs, 120_000);

  saveConfigFile({
    profiles: {
      default: { embedHostQueryTimeoutMs: 15_000, embedHostIndexTimeoutMs: 240_000 },
      fast: { embedHostQueryTimeoutMs: 500 },
    },
  }, configPath);
  assert.equal(loadConfig({ configPath }).embedHostQueryTimeoutMs, 15_000);
  assert.equal(loadConfig({ configPath }).embedHostIndexTimeoutMs, 240_000);
  assert.equal(loadConfig({ configPath, profile: "fast" }).embedHostQueryTimeoutMs, 500);
  assert.equal(loadConfig({ configPath, profile: "fast" }).embedHostIndexTimeoutMs, 120_000);

  saveConfigFile({
    profiles: { default: { embedHostQueryTimeoutMs: 50, embedHostIndexTimeoutMs: 9_000_000 } },
  }, configPath);
  assert.equal(loadConfig({ configPath }).embedHostQueryTimeoutMs, 100);
  assert.equal(loadConfig({ configPath }).embedHostIndexTimeoutMs, 3_600_000);

  saveConfigFile({
    profiles: { default: { embedHostQueryTimeoutMs: 1234.6, embedHostIndexTimeoutMs: 5000.4 } },
  }, configPath);
  assert.equal(loadConfig({ configPath }).embedHostQueryTimeoutMs, 1235);
  assert.equal(loadConfig({ configPath }).embedHostIndexTimeoutMs, 5000);

  fs.writeFileSync(configPath, JSON.stringify({
    profiles: { default: { embedHostQueryTimeoutMs: "bad", embedHostIndexTimeoutMs: null } },
  }));
  assert.equal(loadConfig({ configPath }).embedHostQueryTimeoutMs, 10_000);
  assert.equal(loadConfig({ configPath }).embedHostIndexTimeoutMs, 120_000);
});

// ---------------------------------------------------------------------------
// CLI config get/set/unset via setup.js
// ---------------------------------------------------------------------------

test("setup.js config set then unset updates and reverts overrides (profile and legacy flat)", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-cli-"));
  t.after(() => cleanupDir(home));
  const cfgPath = path.join(home, ".memory-mcp-workdir", "memory-mcp.json");

  const setRes = runSetup(home, ["config", "set", "embedHostQueryTimeoutMs", "15000"]);
  assert.equal(setRes.status, 0, setRes.stderr);

  const getRes = runSetup(home, ["config", "get", "embedHostQueryTimeoutMs"]);
  assert.equal(getRes.status, 0, getRes.stderr);
  assert.equal(JSON.parse(getRes.stdout), 15_000);

  const unsetRes = runSetup(home, ["config", "unset", "embedHostQueryTimeoutMs"]);
  assert.equal(unsetRes.status, 0, unsetRes.stderr);
  assert.match(unsetRes.stdout, /10000/);

  const afterUnset = runSetup(home, ["config", "get", "embedHostQueryTimeoutMs"]);
  assert.equal(afterUnset.status, 0, afterUnset.stderr);
  assert.equal(JSON.parse(afterUnset.stdout), 10_000);
  const rawAfter = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as ConfigFileData;
  assert.equal("embedHostQueryTimeoutMs" in (rawAfter.profiles?.default ?? {}), false);

  // Legacy flat format: unset removes the top-level key and prints effective default
  fs.writeFileSync(cfgPath, JSON.stringify({ embedHostQueryTimeoutMs: 2500, chunkSize: 1024 }, null, 2) + "\n");
  const flatUnset = runSetup(home, ["config", "unset", "embedHostQueryTimeoutMs"]);
  assert.equal(flatUnset.status, 0, flatUnset.stderr);
  assert.match(flatUnset.stdout, /10000/);
  const rawFlat = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
  assert.equal("embedHostQueryTimeoutMs" in rawFlat, false);
  assert.equal(rawFlat.chunkSize, 1024);
  assert.equal("profiles" in rawFlat, false);

  // Unknown key fails non-zero and lists valid keys
  for (const args of [
    ["config", "get", "noSuchKey"],
    ["config", "set", "noSuchKey", "1"],
    ["config", "unset", "noSuchKey"],
  ]) {
    const res = runSetup(home, args);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Unknown config key: noSuchKey/);
    assert.match(res.stderr, /embedHostQueryTimeoutMs/);
  }
});

test("setup.js config set and unset refuse broken config files and keep them byte-identical", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-broken-"));
  t.after(() => cleanupDir(home));
  const cfgDir = path.join(home, ".memory-mcp-workdir");
  const cfgPath = path.join(cfgDir, "memory-mcp.json");
  fs.mkdirSync(cfgDir, { recursive: true });

  for (const broken of ["{not-valid-json", "[1, 2, 3]\n"]) {
    const rawBytes = Buffer.from(broken, "utf-8");
    fs.writeFileSync(cfgPath, rawBytes);

    const setRes = runSetup(home, ["config", "set", "embedHostQueryTimeoutMs", "15000"]);
    assert.notEqual(setRes.status, 0, `set should fail for ${broken}`);
    assert.deepEqual(fs.readFileSync(cfgPath), rawBytes, `set must leave ${broken} byte-identical`);

    const unsetRes = runSetup(home, ["config", "unset", "embedHostQueryTimeoutMs"]);
    assert.notEqual(unsetRes.status, 0, `unset should fail for ${broken}`);
    assert.deepEqual(fs.readFileSync(cfgPath), rawBytes, `unset must leave ${broken} byte-identical`);
  }
});

test("setup.js config get/set/unset works generically for every key in CONFIG_KEYS", { timeout: 30_000 }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-allkeys-"));
  t.after(() => cleanupDir(home));
  const profile = "all-keys";
  const cfgPath = path.join(home, ".memory-mcp-workdir", "memory-mcp.json");
  const initial = loadConfig({ profile, configPath: cfgPath });
  const dirA = path.join(home, "dir-a");
  const dirB = path.join(home, "dir-b");

  const samples: Record<keyof MemoryConfig, { cli: string; expected: unknown }> = {
    workspace: { cli: path.join(home, "custom-ws"), expected: path.join(home, "custom-ws") },
    dbPath: { cli: path.join(home, "custom.db"), expected: path.join(home, "custom.db") },
    chunkSize: { cli: "1024", expected: 1024 },
    tokenMax: { cli: "8192", expected: 8192 },
    sessionDays: { cli: "14", expected: 14 },
    sessionMax: { cli: "50", expected: 50 },
    sessionDirs: {
      cli: JSON.stringify([{ dir: dirA, kind: "copilot" }]),
      expected: [{ dir: dirA, kind: "copilot" }],
    },
    extraDirs: { cli: `${dirA},${dirB}`, expected: [path.resolve(dirA), path.resolve(dirB)] },
    model: { cli: path.join(home, "custom-model.gguf"), expected: path.join(home, "custom-model.gguf") },
    ftsWeight: { cli: "0.75", expected: 0.75 },
    minScore: { cli: "0.2", expected: 0.2 },
    maxResults: { cli: "25", expected: 25 },
    vectorSearch: { cli: "false", expected: false },
    embedHostQueryTimeoutMs: { cli: "15000", expected: 15_000 },
    embedHostIndexTimeoutMs: { cli: "240000", expected: 240_000 },
  };

  for (const key of CONFIG_KEYS) {
    const sample = samples[key];
    assert.notDeepEqual(sample.expected, initial[key], `${key} sample should differ from default`);

    const setRes = runSetup(home, ["config", "--profile", profile, "set", key, sample.cli]);
    assert.equal(setRes.status, 0, `${key} set failed: ${setRes.stderr}`);

    const getRes = runSetup(home, ["config", "--profile", profile, "get", key]);
    assert.equal(getRes.status, 0, `${key} get failed: ${getRes.stderr}`);
    assert.deepEqual(JSON.parse(getRes.stdout), sample.expected, `${key} get should return set value`);

    const unsetRes = runSetup(home, ["config", "--profile", profile, "unset", key]);
    assert.equal(unsetRes.status, 0, `${key} unset failed: ${unsetRes.stderr}`);

    assert.deepEqual(loadConfig({ profile, configPath: cfgPath })[key], initial[key], `${key} should revert to initial value`);
  }
});

test("vectorSearch defaults from config.default.json, overrides per profile, ignores non-booleans, and validates CLI true|false", (t) => {
  const { dir, configPath } = tmpConfigDir();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-vec-"));
  t.after(() => { cleanupDir(dir); cleanupDir(home); });

  assert.equal(loadConfig({ configPath }).vectorSearch, true);

  saveConfigFile({ profiles: { default: { vectorSearch: false }, keep: { vectorSearch: true } } }, configPath);
  assert.equal(loadConfig({ configPath }).vectorSearch, false);
  assert.equal(loadConfig({ configPath, profile: "keep" }).vectorSearch, true);

  fs.writeFileSync(configPath, JSON.stringify({ profiles: { default: { vectorSearch: "false" } } }));
  assert.equal(loadConfig({ configPath }).vectorSearch, true);

  const res = runSetup(home, ["config", "set", "vectorSearch", "yes"]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /must be "true" or "false"/);
});
