import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";

let sqliteVec: typeof import("sqlite-vec") | null = null;
let sqliteVecLoaded = false;

async function ensureSqliteVec(): Promise<typeof import("sqlite-vec") | null> {
  if (sqliteVecLoaded) return sqliteVec;
  sqliteVecLoaded = true;
  try {
    sqliteVec = await import("sqlite-vec");
  } catch {
    // sqlite-vec not installed — vector search will be disabled
  }
  return sqliteVec;
}

export const SCHEMA_VERSION = 9;
const EMBEDDING_DIMS = 768;
const CREATE_VEC_TABLE_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
    id TEXT PRIMARY KEY,
    embedding float[${EMBEDDING_DIMS}] distance_metric=cosine
  );
`;

export async function openDatabase(dbPath: string, opts?: { chunkSize?: number }): Promise<Database.Database> {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const vec = await ensureSqliteVec();
  let db = openConnection(dbPath, vec);

  // Check for schema version or config mismatch — atomic rebuild if outdated
  if (checkNeedsRebuild(db, opts?.chunkSize)) {
    console.error("[memory-mcp] Schema or config changed, rebuilding index (memory files are not affected)");
    const rebuilt = await atomicRebuild(dbPath, db, vec, opts?.chunkSize);
    if (rebuilt) return rebuilt;
    // Fallback: in-place rebuild (e.g. Windows cannot rename a DB another process holds open).
    // Keeps embedding_cache and fact_usage. Re-checked under the write lock so concurrent
    // upgraders rebuild once, and readers never observe missing tables.
    if (!db.open) db = openConnection(dbPath, vec);
    db.transaction(() => {
      if (!checkNeedsRebuild(db, opts?.chunkSize)) return;
      for (const table of ["chunks_fts", "chunks_vec", "chunks", "files", "meta"]) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      ensureSchema(db, vec, opts?.chunkSize);
    }).immediate();
  }

  ensureSchema(db, vec, opts?.chunkSize);
  return db;
}

function openConnection(dbPath: string, vec: typeof import("sqlite-vec") | null): Database.Database {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  if (vec) {
    try {
      vec.load(db);
    } catch (err) {
      console.error("[memory-mcp] sqlite-vec load failed:", err);
    }
  }
  return db;
}

/**
 * Atomic rebuild: create temp DB, set up schema, swap via rename.
 * If anything fails, old DB is untouched.
 */
async function atomicRebuild(
  dbPath: string,
  oldDb: Database.Database,
  vec: typeof import("sqlite-vec") | null,
  chunkSize?: number,
): Promise<Database.Database | null> {
  const tempPath = `${dbPath}.tmp-${crypto.randomUUID()}`;
  const bakPath = `${dbPath}.bak`;
  let movedToBak = false;
  try {
    const tempDb = openConnection(tempPath, vec);
    ensureSchema(tempDb, vec, chunkSize);

    // Seed embedding cache from old DB
    try {
      const rows = oldDb.prepare(`SELECT hash, embedding, updated_at FROM embedding_cache`).all() as Array<{
        hash: string; embedding: Buffer; updated_at: number;
      }>;
      const insert = tempDb.prepare(
        `INSERT OR IGNORE INTO embedding_cache (hash, embedding, updated_at) VALUES (?, ?, ?)`,
      );
      const tx = tempDb.transaction(() => {
        for (const row of rows) insert.run(row.hash, row.embedding, row.updated_at);
      });
      tx();
    } catch {}

    // Preserve fact heat (absent before schema v9)
    try {
      const rows = oldDb.prepare(
        `SELECT fact_key, path, search_hits, get_hits, first_seen_at, last_hit_at FROM fact_usage`,
      ).all() as Array<Record<string, unknown>>;
      const insert = tempDb.prepare(
        `INSERT OR IGNORE INTO fact_usage (fact_key, path, search_hits, get_hits, first_seen_at, last_hit_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      tempDb.transaction(() => {
        for (const row of rows) insert.run(...Object.values(row));
      })();
    } catch {}

    // Close both DBs for swap
    oldDb.close();
    tempDb.close();

    // Swap: old → .bak, temp → main, delete .bak (safer on Windows)
    try { fs.unlinkSync(bakPath); } catch {}
    fs.renameSync(dbPath, bakPath);
    movedToBak = true;
    // Clean WAL/SHM files from old DB
    for (const suffix of ["-wal", "-shm"]) {
      try { fs.unlinkSync(dbPath + suffix); } catch {}
    }
    fs.renameSync(tempPath, dbPath);
    movedToBak = false;
    // Clean backup and temp WAL/SHM
    try { fs.unlinkSync(bakPath); } catch {}
    for (const suffix of ["-wal", "-shm"]) {
      try { fs.unlinkSync(bakPath + suffix); } catch {}
      try { fs.unlinkSync(tempPath + suffix); } catch {}
    }

    // Reopen the swapped DB
    return openConnection(dbPath, vec);
  } catch (err) {
    console.error("[memory-mcp] atomic rebuild failed, falling back to in-place rebuild:", err);
    // Clean up temp files
    for (const f of [tempPath, tempPath + "-wal", tempPath + "-shm"]) {
      try { fs.unlinkSync(f); } catch {}
    }
    // Put the old DB back so the in-place fallback never opens an empty file
    if (movedToBak) {
      try {
        fs.renameSync(bakPath, dbPath);
      } catch (restoreErr) {
        throw new Error(
          `[memory-mcp] DB swap failed and restoring ${bakPath} failed; the original DB remains at ${bakPath}: ${String(restoreErr)}`,
          { cause: err },
        );
      }
    }
    return null;
  }
}

function checkNeedsRebuild(db: Database.Database, chunkSize?: number): boolean {
  try {
    const row = db.prepare("SELECT key, value FROM meta").all() as Array<{ key: string; value: string }>;
    const meta = Object.fromEntries(row.map((r) => [r.key, r.value]));
    if (Number(meta.schema_version) !== SCHEMA_VERSION) return true;
    if (chunkSize && Number(meta.chunk_size) !== chunkSize) return true;
    return false;
  } catch {
    return false;
  }
}

function ensureSchema(db: Database.Database, vec: typeof import("sqlite-vec") | null, chunkSize?: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'memory',
      hash TEXT NOT NULL,
      mtime REAL NOT NULL,
      size INTEGER NOT NULL,
      format_version INTEGER NOT NULL DEFAULT 0
    );
  `);
  // Older v9 DBs lack the column; rows written by an older server keep 0 and get re-indexed
  try { db.exec(`ALTER TABLE files ADD COLUMN format_version INTEGER NOT NULL DEFAULT 0`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'memory',
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      hash TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      fact_id TEXT,
      fact_refs TEXT
    );
  `);

  // An older server inserts memory chunks without fact_id and upserts files without
  // format_version; mark the file stale so the next sync re-indexes it. Our own indexFile
  // writes the files row last, so it always commits format_version = SCHEMA_VERSION.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_files_stale_on_legacy_chunk
    AFTER INSERT ON chunks
    WHEN NEW.source = 'memory' AND NEW.fact_id IS NULL
    BEGIN
      UPDATE files SET format_version = 0 WHERE path = NEW.path;
    END;
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(hash);`);

  // FTS5 full-text search index
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        id UNINDEXED,
        path UNINDEXED,
        source UNINDEXED,
        start_line UNINDEXED,
        end_line UNINDEXED
      );
    `);
  } catch (err) {
    console.error("FTS5 not available:", err);
  }

  // Store schema version and config
  db.prepare(
    `INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`,
  ).run(String(SCHEMA_VERSION));
  if (chunkSize) {
    db.prepare(
      `INSERT OR REPLACE INTO meta (key, value) VALUES ('chunk_size', ?)`,
    ).run(String(chunkSize));
  }

  // Vector search table (sqlite-vec) — only if extension loaded
  if (vec) {
    try {
      db.exec(CREATE_VEC_TABLE_SQL);
    } catch (err) {
      console.error("sqlite-vec table creation failed:", err);
    }
  }

  // Embedding cache (avoid re-embedding unchanged content)
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_cache (
      hash TEXT PRIMARY KEY,
      embedding BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  // Fact pointer heat: "fact:<factId>" (search hits) and "ev:<relPath>" (evidence reads).
  // Keyed by content identity, so it survives line shifts and index rebuilds.
  db.exec(`
    CREATE TABLE IF NOT EXISTS fact_usage (
      fact_key TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      search_hits INTEGER NOT NULL DEFAULT 0,
      get_hits INTEGER NOT NULL DEFAULT 0,
      first_seen_at INTEGER NOT NULL,
      last_hit_at INTEGER
    );
  `);
}

/** Increment search or get hits for a fact_usage key. */
export function recordFactUsage(db: Database.Database, key: string, relPath: string, kind: "search" | "get", now = Date.now()): void {
  db.prepare(
    `INSERT INTO fact_usage (fact_key, path, search_hits, get_hits, first_seen_at, last_hit_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(fact_key) DO UPDATE SET
       path = excluded.path,
       search_hits = search_hits + excluded.search_hits,
       get_hits = get_hits + excluded.get_hits,
       last_hit_at = excluded.last_hit_at`,
  ).run(key, relPath, kind === "search" ? 1 : 0, kind === "get" ? 1 : 0, now, now);
}

export function isFtsAvailable(db: Database.Database): boolean {
  try {
    db.prepare(`SELECT COUNT(*) FROM chunks_fts`).get();
    return true;
  } catch {
    return false;
  }
}

export function isVecAvailable(db: Database.Database): boolean {
  try {
    db.prepare(`SELECT 1 FROM chunks_vec LIMIT 0`).get();
    return true;
  } catch {
    return false;
  }
}

export type VecHealth = {
  /** Storage blocks allocated by vec0 (chunks_vec_chunks rows). */
  blocks: number;
  /** Total vector slots across all blocks. */
  slots: number;
  /** Live vectors (chunks_vec_rowids rows). */
  live: number;
  /** live / slots, or 1 when no slots are allocated. */
  utilization: number;
};

/**
 * Read vec0 storage health from its shadow tables. Cheap: never touches the
 * vector blobs. Returns null when the vector table is unavailable.
 *
 * sqlite-vec only reuses deleted slots in the newest block, so delete+insert
 * churn leaves dead blocks behind that every KNN query still scans.
 */
export function getVecHealth(db: Database.Database): VecHealth | null {
  try {
    const { blocks, slots } = db.prepare(
      `SELECT COUNT(*) AS blocks, COALESCE(SUM(size), 0) AS slots FROM chunks_vec_chunks`,
    ).get() as { blocks: number; slots: number };
    const { live } = db.prepare(`SELECT COUNT(*) AS live FROM chunks_vec_rowids`).get() as { live: number };
    return { blocks, slots, live, utilization: slots > 0 ? live / slots : 1 };
  } catch {
    return null;
  }
}

/** Status fields shared by memory_status and the CLI status command. */
export function vecHealthStatus(db: Database.Database): {
  vecBlocks: number; vecSlots: number; vecLive: number; vecUtilization: number;
} {
  const h = getVecHealth(db);
  return {
    vecBlocks: h?.blocks ?? 0,
    vecSlots: h?.slots ?? 0,
    vecLive: h?.live ?? 0,
    vecUtilization: Number((h?.utilization ?? 1).toFixed(4)),
  };
}

export const COMPACT_MAX_UTILIZATION = 0.25;
export const COMPACT_MIN_DEAD_SLOTS = 20000;

export type CompactResult = {
  compacted: boolean;
  before: VecHealth | null;
  after: VecHealth | null;
};

/**
 * Rebuild chunks_vec from its live vectors when utilization is low and enough
 * slots are dead (or always with force). VACUUM alone cannot reclaim vec0
 * blocks. Vectors whose chunk no longer exists are dropped.
 */
export type CompactOptions = { force?: boolean; maxUtilization?: number; minDeadSlots?: number };

export function compactVectorIndex(db: Database.Database, opts?: CompactOptions): CompactResult {
  const before = getVecHealth(db);
  if (!before) return { compacted: false, before, after: before };
  const maxUtilization = opts?.maxUtilization ?? COMPACT_MAX_UTILIZATION;
  const minDeadSlots = opts?.minDeadSlots ?? COMPACT_MIN_DEAD_SLOTS;
  const dead = before.slots - before.live;
  if (!opts?.force && !(before.utilization < maxUtilization && dead > minDeadSlots)) {
    return { compacted: false, before, after: before };
  }

  const rebuild = db.transaction(() => {
    const rows = db.prepare(
      `SELECT v.id, v.embedding FROM chunks_vec v JOIN chunks c ON c.id = v.id`,
    ).all() as Array<{ id: string; embedding: Buffer }>;
    db.exec(`DROP TABLE chunks_vec`);
    db.exec(CREATE_VEC_TABLE_SQL);
    const insert = db.prepare(`INSERT INTO chunks_vec (id, embedding) VALUES (?, ?)`);
    for (const row of rows) insert.run(row.id, row.embedding);
  });
  rebuild.immediate();

  const after = getVecHealth(db);
  console.error(
    `[memory-mcp] compacted vector index: blocks ${before.blocks} -> ${after?.blocks ?? 0}, ` +
      `live ${before.live} -> ${after?.live ?? 0}`,
  );
  return { compacted: true, before, after };
}

export function countValidEmbeddings(db: Database.Database): number {
  try {
    return (db.prepare(
      `SELECT COUNT(*) as c FROM chunks_vec v WHERE EXISTS (SELECT 1 FROM chunks c WHERE c.id = v.id)`,
    ).get() as { c: number }).c;
  } catch {
    return 0;
  }
}
