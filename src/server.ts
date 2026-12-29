#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import path from "node:path";
import fs from "node:fs";
import { countValidEmbeddings, openDatabase, vecHealthStatus } from "./db.js";
import { hasPendingEmbeddings, syncMemoryFiles, syncSessionFiles } from "./sync.js";
import { searchMemory } from "./search.js";
import type { EmbedFn } from "./search.js";
import { MEMORY_EXTENSIONS, buildExtraDirAliases } from "./internal.js";
import { createMutationQueue, factHeat, forgetFact, recordEvidenceGet, updateFact, writeFact, type MemoryContext } from "./facts.js";
import { loadConfig, resolvedExtraDirs, migrateFromLegacyDirs, listProfiles } from "./config.js";
import { setModelSpec, resolveModelPath } from "./embedding.js";
import { initEmbeddingWorker, isWorkerReady, embedTextViaWorker, triggerWorkerSync, shutdownWorker } from "./embedding-bridge.js";

// Parse --profile from process.argv or MEMORY_MCP_PROFILE env var
const serverProfile = (() => {
  const idx = process.argv.indexOf("--profile");
  return (idx >= 0 && process.argv[idx + 1])
    ? process.argv[idx + 1]
    : (process.env.MEMORY_MCP_PROFILE || undefined);
})();

if (serverProfile) {
  const known = listProfiles();
  if (!known.includes(serverProfile)) {
    console.error(`[memory-mcp] Warning: profile "${serverProfile}" not found in config. Using defaults.`);
  }
}

const config = loadConfig({ profile: serverProfile });
// Feature flag: set MEMORY_MCP_NO_WORKER=1 (or config vectorSearch=false) to
// disable worker thread embedding and fall back to FTS-only search in server mode.
const NO_WORKER = process.env.MEMORY_MCP_NO_WORKER === "1" || !config.vectorSearch;
setModelSpec(config.model);

// Auto-migrate from legacy dirs on first server start (non-fatal)
try {
  migrateFromLegacyDirs(config.workspace);
} catch (err) {
  console.error("[memory-mcp] migration failed (non-fatal):", err);
}

const server = new McpServer({
  name: "memory",
  version: "0.1.0",
});

const dbPath = config.dbPath;
let db: import("better-sqlite3").Database;
let lastSyncAt = 0;
let lastSessionSyncAt = 0;
let fileSyncInProgress = false;
let syncPromise: Promise<void> | null = null;
const SYNC_COOLDOWN_MS = 5_000;
const SESSION_SYNC_COOLDOWN_MS = 60_000;

/**
 * Run a file + session sync cycle. Embedding runs in the worker thread
 * (see embedding-bridge.ts) because native model loading blocks the Node.js
 * event loop; it is triggered only when files were deleted (orphan sweep) or
 * eligible chunks lack vectors (an active session's open tail is deferred).
 */
async function runSyncCycle(): Promise<void> {
  const now = Date.now();
  const memoryDue = now - lastSyncAt >= SYNC_COOLDOWN_MS;
  const sessionDue = now - lastSessionSyncAt >= SESSION_SYNC_COOLDOWN_MS;
  if (!memoryDue && !sessionDue) return;
  const workspaceDir = config.workspace;
  let deleted = 0;
  try {
    if (memoryDue) {
      const res = await syncMemoryFiles(db, workspaceDir, { chunkSize: config.chunkSize, extraDirs: resolvedExtraDirs(config) });
      deleted += res.deleted;
      lastSyncAt = Date.now();
    }
    if (sessionDue) {
      const res = await syncSessionFiles(db, {
        chunkSize: config.chunkSize,
        maxDays: config.sessionDays,
        maxCount: config.sessionMax,
        sessionDirs: config.sessionDirs,
      });
      deleted += res.deleted;
      lastSessionSyncAt = Date.now();
    }
  } finally {
    if (deleted > 0 || hasPendingEmbeddings(db)) triggerWorkerSync(); // embed eligible chunks in background
  }
}

/**
 * Non-blocking sync: fires off file sync in background if not already running.
 * Used for READ-ONLY tools (memory_search, memory_status).
 */
function ensureSynced(): void {
  if (fileSyncInProgress) return;
  const now = Date.now();
  if (now - lastSyncAt < SYNC_COOLDOWN_MS && now - lastSessionSyncAt < SESSION_SYNC_COOLDOWN_MS) return;
  fileSyncInProgress = true;
  syncPromise = runSyncCycle()
    .finally(() => { fileSyncInProgress = false; syncPromise = null; });
  // Fire-and-forget: catch to prevent unhandled rejection
  syncPromise.catch((err) => console.error("[memory-mcp] background sync error:", err));
}

/**
 * Blocking sync: awaits file sync completion before returning.
 * Used for WRITE/MUTATION tools — errors propagate so callers can warn users.
 * runSyncCycle() may fire background worker embedding; this awaits only the
 * file index, not embeddings.
 */
async function awaitSynced(): Promise<void> {
  const now = Date.now();
  if (now - lastSyncAt < SYNC_COOLDOWN_MS && now - lastSessionSyncAt < SESSION_SYNC_COOLDOWN_MS) return;
  if (syncPromise) {
    await syncPromise;
    return;
  }
  fileSyncInProgress = true;
  syncPromise = runSyncCycle()
    .finally(() => { fileSyncInProgress = false; syncPromise = null; });
  await syncPromise;
}

/**
 * Await sync with error capture — for mutation tools.
 * Returns a warning string if sync failed, null on success.
 */
async function trySyncForMutation(): Promise<string | null> {
  try {
    await awaitSynced();
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[memory-mcp] sync failed for mutation path:", msg);
    return `⚠️ Memory sync failed — results may be stale. Error: ${msg}`;
  }
}

// --- Tools ---

/** Embed function for search — uses worker thread if ready, otherwise skips vector search. */
const workerEmbedFn: EmbedFn = NO_WORKER
  ? async () => null   // killswitch: always FTS-only
  : async (text) => {
      if (!isWorkerReady()) return null;
      try { return await embedTextViaWorker(text); } catch { return null; }
    };

server.tool(
  "memory_search",
  "Semantically search MEMORY.md and memory/*.md files (also .txt, .json, .jsonl, .yaml). " +
    "Fact results include factId (for memory_update/memory_forget) and evidence refs (read with memory_get). " +
    "Use before answering questions about prior work, decisions, preferences, or project context.",
  {
    query: z.string().describe("Search query"),
    maxResults: z.number().int().min(1).max(100).optional().describe("Max results to return, 1-100 (default: from config, typically 10)"),
    minScore: z.number().min(0).max(1).optional().describe("Minimum relevance score 0-1 (default: 0.01)"),
    tokenMax: z.number().optional().describe("Maximum total tokens to return (default: 4096). Controls snippet length and result count."),
    after: z.string().optional().describe("Only include files modified after this ISO 8601 timestamp (filters by file mtime, not individual chunk age)"),
    before: z.string().optional().describe("Only include files modified before this ISO 8601 timestamp (filters by file mtime, not individual chunk age)"),
  },
  async ({ query, maxResults, minScore, tokenMax, after, before }) => {
    ensureSynced();
    const effectiveTokenMax = tokenMax ?? config.tokenMax;
    const results = await searchMemory(db, query, {
      maxResults: maxResults ?? config.maxResults,
      minScore: minScore ?? config.minScore,
      tokenMax: effectiveTokenMax,
      after, before,
      embedFn: workerEmbedFn,
      ftsWeight: config.ftsWeight,
      trackUsage: true,
    });
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ results, count: results.length }, null, 2),
        },
      ],
    };
  },
);

server.tool(
  "memory_get",
  "Read a specific section from a memory file. Use after memory_search to pull only the needed lines and keep context small.",
  {
    path: z.string().describe("Relative path to the memory file (e.g. memory/decisions.md)"),
    from: z.number().optional().describe("Starting line number (1-based)"),
    lines: z.number().optional().describe("Number of lines to read (omit to read entire file)"),
  },
  async ({ path: relPath, from, lines }) => {
    const workspaceDir = config.workspace;
    const extraDirs = resolvedExtraDirs(config);

    // Resolve extra: prefix paths using alias → directory mapping
    let absPath: string;
    if (relPath.startsWith("extra:") && extraDirs) {
      const rest = relPath.slice("extra:".length); // e.g. a-vault/notes/foo.md
      const aliases = buildExtraDirAliases(extraDirs);
      // Find alias match: try longest alias prefix first
      let matched: string | undefined;
      let subPath = "";
      for (const [dir, alias] of aliases) {
        if (rest.startsWith(alias + "/")) {
          matched = dir;
          subPath = rest.slice(alias.length + 1);
          break;
        }
      }
      if (matched) {
        absPath = path.resolve(matched, subPath);
      } else {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: "path not allowed" }) }],
          isError: true,
        };
      }
    } else {
      absPath = path.isAbsolute(relPath)
        ? path.resolve(relPath)
        : path.resolve(workspaceDir, relPath);
    }

    // Security: resolve symlinks before checking path containment
    let realPath: string;
    try {
      realPath = fs.realpathSync(absPath);
    } catch {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: "file not found" }) }],
        isError: true,
      };
    }

    let allowed = false;
    const rel = path.relative(workspaceDir, realPath).replace(/\\/g, "/");
    if (
      rel === "MEMORY.md" ||
      rel === "memory.md" ||
      rel === "MEMORY.txt" ||
      rel === "memory.txt" ||
      rel.startsWith("memory/")
    ) {
      // Ensure it doesn't escape via ../ after the prefix
      if (!rel.includes("..")) allowed = true;
    }
    if (!allowed && extraDirs) {
      for (const dir of extraDirs) {
        let realDir: string;
        try { realDir = fs.realpathSync(dir); } catch { continue; }
        const extraRel = path.relative(realDir, realPath).replace(/\\/g, "/");
        if (!extraRel.startsWith("..") && !path.isAbsolute(extraRel)) {
          allowed = true;
          break;
        }
      }
    }
    if (!allowed || !MEMORY_EXTENSIONS.has(path.extname(realPath).toLowerCase())) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: "path not allowed" }) }],
        isError: true,
      };
    }

    try {
      const content = fs.readFileSync(realPath, "utf-8");
      try { recordEvidenceGet(db, rel); } catch (err) { console.error("[memory-mcp] usage tracking error:", err); }
      if (!from && !lines) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ path: rel, text: content }) }],
        };
      }
      const allLines = content.split("\n");
      const start = Math.max(1, from ?? 1);
      const count = Math.max(1, lines ?? allLines.length);
      const slice = allLines.slice(start - 1, start - 1 + count);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify({ path: rel, text: slice.join("\n") }) },
        ],
      };
    } catch {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: "file not found" }) }],
        isError: true,
      };
    }
  },
);

server.tool(
  "memory_status",
  "Show the current status of the memory index (file count, chunk count, last sync time). Includes health checks.",
  {},
  async () => {
    ensureSynced();
    const workspaceDir = config.workspace;
    const fileCount = (db.prepare(`SELECT COUNT(*) as c FROM files`).get() as { c: number }).c;
    const memoryFileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'memory'`).get() as { c: number }).c;
    const sessionFileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'sessions'`).get() as { c: number }).c;
    const chunkCount = (db.prepare(`SELECT COUNT(*) as c FROM chunks`).get() as { c: number }).c;
    const vecCount = countValidEmbeddings(db);
    let cacheCount = 0;
    try {
      cacheCount = (db.prepare(`SELECT COUNT(*) as c FROM embedding_cache`).get() as { c: number }).c;
    } catch {}
    const warnings: string[] = [];

    // Health check: too many files
    if (fileCount > 50) {
      warnings.push(`High file count (${fileCount}). Consider consolidating related memories.`);
    }

    // Health check: duplicate chunk content across files
    const dupes = db
      .prepare(
        `SELECT hash, COUNT(DISTINCT path) as file_count, GROUP_CONCAT(DISTINCT path) as paths
         FROM chunks GROUP BY hash HAVING file_count > 1 LIMIT 5`,
      )
      .all() as Array<{ hash: string; file_count: number; paths: string }>;
    if (dupes.length > 0) {
      const pairs = dupes.map((d) => d.paths).join("; ");
      warnings.push(`Found ${dupes.length} chunk(s) with duplicate content across files: ${pairs}`);
    }

    // Health check: large files (>500 chunks)
    const largeFiles = db
      .prepare(
        `SELECT path, COUNT(*) as cnt FROM chunks GROUP BY path HAVING cnt > 500`,
      )
      .all() as Array<{ path: string; cnt: number }>;
    if (largeFiles.length > 0) {
      const names = largeFiles.map((f) => `${f.path} (${f.cnt} chunks)`).join(", ");
      warnings.push(`Large files: ${names}. Consider splitting.`);
    }

    const status = {
      workspaceDir,
      dbPath,
      files: fileCount,
      memoryFiles: memoryFileCount,
      sessionFiles: sessionFileCount,
      chunks: chunkCount,
      embeddedChunks: vecCount,
      embeddingCache: cacheCount,
      ...vecHealthStatus(db),
      config: {
        chunkSize: config.chunkSize,
        tokenMax: config.tokenMax,
        sessionDays: config.sessionDays,
        sessionMax: config.sessionMax,
        ftsWeight: config.ftsWeight,
        minScore: config.minScore,
        maxResults: config.maxResults,
      },
      lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
    };
  },
);

const memoryCtx = (): MemoryContext => ({
  db, workspaceDir: config.workspace, extraDirs: resolvedExtraDirs(config), embedFn: workerEmbedFn,
});

function jsonResult(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}

const enqueueMutation = createMutationQueue();

/** Run a mutation (serialized) after a blocking sync; re-index after any successful write. Reads are not queued. */
function mutate(fn: (ctx: MemoryContext) => Promise<Record<string, unknown>>) {
  return enqueueMutation(async () => {
    const syncWarning = await trySyncForMutation();
    const warn = syncWarning ? { syncWarning } : {};
    try {
      const result = await fn(memoryCtx());
      if (result.stored || result.removed || result.updated) {
        lastSyncAt = 0;
        ensureSynced();
      }
      return jsonResult({ ...result, ...warn });
    } catch (err) {
      return jsonResult({ error: err instanceof Error ? err.message : String(err), ...warn }, true);
    }
  });
}

const categoryArg = z.string().optional();
const evidenceArgs = {
  evidence: z.string().optional().describe(
    "Canonical detail body (excerpt, code, observation) stored in memory/evidence/*.md and linked to the fact by a [ref:] tag. " +
      "Evidence mentions must stay acyclic: text that mentions an evidence doc whose mention chain leads back to this doc is rejected.",
  ),
  evidence_ref: z.string().optional().describe(
    "Shared evidence doc ('memory/evidence/<name>.md' or '<name>'). Without evidence: must already exist and is linked as-is. With evidence: written per evidence_mode.",
  ),
  evidence_mode: z.enum(["create", "append", "replace"]).optional().describe(
    "With evidence_ref + evidence: create (default, fails if the file exists), append (fails if missing), or replace.",
  ),
};
const deleteOrphanArg = z.boolean().optional().describe(
  "Also delete hand-named evidence docs left with zero references (generated 12-hex evidence is always deleted at zero references).",
);

server.tool(
  "memory_write",
  "Save user-specific knowledge to persistent memory as a fact pointer plus optional evidence. " +
    "Goal: as memories accumulate, the agent understands the user better and needs less prompting. " +
    "Write proactively whenever you learn something about the user, their projects, or their way of working.",
  {
    fact: z.string().describe(
      "Short, keyword-rich, searchable pointer (1-3 sentences, under 400 tokens). No raw logs or large code; put those in evidence.",
    ),
    category: categoryArg.describe(
      "Category filename (e.g. 'preferences', 'decisions', 'project', 'people', 'workflow', 'gotchas'). Defaults to 'general'.",
    ),
    source: z.string().optional().describe("Origin of this knowledge (e.g. 'user said', 'observed from code', 'corrected by user')"),
    ...evidenceArgs,
  },
  async (args) => mutate((ctx) => writeFact(ctx, args)),
);

server.tool(
  "memory_forget",
  "Remove a fact that is outdated, incorrect, or no longer relevant. Targets by fact_id (from memory_search) or exact fact text; " +
    "ambiguous or non-exact matches change nothing and return candidates. Evidence is deleted only when no other memory file references it.",
  {
    fact_id: z.string().optional().describe("factId from memory_search results (preferred)"),
    fact: z.string().optional().describe("Exact fact text (non-exact matches return candidates and change nothing)"),
    category: categoryArg.describe("Restrict the lookup to this category file (e.g. 'preferences')"),
    path: z.string().optional().describe("Restrict the lookup to this category file path (e.g. 'memory/preferences.md')"),
    delete_orphan_evidence: deleteOrphanArg,
  },
  async (args) => mutate((ctx) => forgetFact(ctx, args)),
);

server.tool(
  "memory_update",
  "Replace a fact with refined or corrected text. Targets by fact_id (from memory_search) or exact old_fact text; " +
    "ambiguous or non-exact matches change nothing and return candidates. Existing evidence refs are kept unless new evidence is given; heat carries over.",
  {
    fact_id: z.string().optional().describe("factId from memory_search results (preferred)"),
    old_fact: z.string().optional().describe("Exact current fact text (non-exact matches return candidates and change nothing)"),
    new_fact: z.string().describe("The replacement fact pointer"),
    category: categoryArg.describe("Restrict the lookup to this category file (e.g. 'preferences')"),
    path: z.string().optional().describe("Restrict the lookup to this category file path (e.g. 'memory/preferences.md')"),
    source: z.string().optional().describe("Origin of the updated knowledge (defaults to the old source)"),
    ...evidenceArgs,
    delete_orphan_evidence: deleteOrphanArg,
  },
  async (args) => mutate((ctx) => updateFact(ctx, args)),
);

server.tool(
  "memory_heat",
  "Read-only report of fact usage. cold: least-recalled facts older than minAgeDays (pruning candidates); " +
    "hot: most-recalled facts; summary: totals, never-hit facts, bytes, orphan evidence, dangling refs and refCycles (evidence docs that mention each other in a cycle).",
  {
    mode: z.enum(["cold", "hot", "summary"]).optional().describe("Report type (default: cold)"),
    category: categoryArg.describe("Restrict to one category file"),
    minAgeDays: z.number().min(0).optional().describe("cold mode: only facts at least this old (default: 30)"),
    limit: z.number().int().min(1).max(100).optional().describe("Max facts to return (default: 20)"),
  },
  async (args) => jsonResult(await factHeat(memoryCtx(), args)),
);

// --- Start ---

async function main() {
  db = await openDatabase(dbPath, { chunkSize: config.chunkSize });
  const transport = new StdioServerTransport();
  // Closing stdin is how an MCP client ends a stdio server; without this the
  // embedding worker keeps the process, and its model memory, alive.
  process.stdin.once("end", () => { gracefulShutdown(); });
  process.stdin.once("close", () => { gracefulShutdown(); });
  await server.connect(transport);
  // Fire-and-forget initial file sync — doesn't block MCP tool registration
  ensureSynced();
  // Spawn embedding worker thread — model loads in background (~80s), doesn't
  // block the main event loop. Once ready, search uses hybrid FTS+vector and
  // new chunks get embedded progressively.
  if (!NO_WORKER) {
    // Resolve HF URI to local path in main thread (avoids 401 in worker).
    // Non-blocking: MCP tools are already registered and responsive while
    // this resolves. Worker is spawned once the path is available.
    resolveModelPath(config.model)
      .catch(() => config.model)
      .then((localModelPath) => {
        initEmbeddingWorker(dbPath, localModelPath, config.chunkSize, config);
      });
  } else {
    console.error(`[memory-mcp] worker thread disabled (${config.vectorSearch ? "MEMORY_MCP_NO_WORKER=1" : "vectorSearch=false"}), FTS-only mode`);
  }
}

main().catch((err) => {
  console.error("memory-mcp fatal:", err);
  process.exit(1);
});

let shuttingDown = false;
async function gracefulShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (syncPromise) await syncPromise.catch(() => {});
  // Let an in-flight memory write finish, but never wait on it forever
  await Promise.race([enqueueMutation(async () => {}), new Promise((r) => setTimeout(r, 10_000).unref())]);
  if (!NO_WORKER) await shutdownWorker();
  try { db.close(); } catch {}
  process.exit(0);
}

process.on("SIGTERM", () => { gracefulShutdown(); });
process.on("SIGINT", () => { gracefulShutdown(); });
