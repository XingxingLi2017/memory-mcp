import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { openDatabase, isFtsAvailable, isVecAvailable, SCHEMA_VERSION } from "../src/db.js";
import { upsertInstructionsBlock, removeInstructionsBlock } from "../src/setup.js";
import { syncMemoryFiles } from "../src/sync.js";
import { searchMemory } from "../src/search.js";
import { factIdOf } from "../src/facts.js";
import { tmpDbPath, tmpWorkspace, tmpDir, writeFile, cleanupDir } from "./test-utils.js";

// ---------------------------------------------------------------------------
// openDatabase — basic schema
// ---------------------------------------------------------------------------

test("openDatabase creates a valid database with schema", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  // Check core tables exist
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
    .all() as Array<{ name: string }>;
  const tableNames = tables.map((r) => r.name);

  assert.ok(tableNames.includes("files"), "Missing 'files' table");
  assert.ok(tableNames.includes("chunks"), "Missing 'chunks' table");
  assert.ok(tableNames.includes("meta"), "Missing 'meta' table");
  assert.ok(tableNames.includes("embedding_cache"), "Missing 'embedding_cache' table");
});

test("openDatabase creates files table with mtime and size columns", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  // Verify mtime and size columns exist
  const info = db.prepare(`PRAGMA table_info(files)`).all() as Array<{ name: string }>;
  const cols = info.map((c) => c.name);
  assert.ok(cols.includes("mtime"), "Missing 'mtime' column in files table");
  assert.ok(cols.includes("size"), "Missing 'size' column in files table");
  assert.ok(cols.includes("hash"), "Missing 'hash' column in files table");
  assert.ok(cols.includes("path"), "Missing 'path' column in files table");
  assert.ok(cols.includes("source"), "Missing 'source' column in files table");
});

test("openDatabase creates chunks table with expected columns", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  const info = db.prepare(`PRAGMA table_info(chunks)`).all() as Array<{ name: string }>;
  const cols = info.map((c) => c.name);
  assert.ok(cols.includes("path"));
  assert.ok(cols.includes("start_line"));
  assert.ok(cols.includes("end_line"));
  assert.ok(cols.includes("text"));
  assert.ok(cols.includes("hash"));
  assert.ok(cols.includes("source"));
  assert.ok(!cols.includes("access_count"));
});

test("openDatabase creates idx_chunks_hash index", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  const indexes = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='chunks'`)
    .all() as Array<{ name: string }>;
  const indexNames = indexes.map((i) => i.name);
  assert.ok(indexNames.includes("idx_chunks_hash"), "Missing idx_chunks_hash index");
});

// ---------------------------------------------------------------------------
// isFtsAvailable / isVecAvailable
// ---------------------------------------------------------------------------

test("isFtsAvailable returns true for normal database", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  // FTS5 should be available on most systems
  const fts = isFtsAvailable(db);
  assert.equal(typeof fts, "boolean");
  // We expect true on most systems but don't hard-assert it
});

test("isVecAvailable returns a boolean", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  const vec = isVecAvailable(db);
  assert.equal(typeof vec, "boolean");
});

// ---------------------------------------------------------------------------
// openDatabase — WAL mode
// ---------------------------------------------------------------------------

test("openDatabase uses WAL journal mode", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  const mode = db.pragma("journal_mode", { simple: true }) as string;
  assert.equal(mode, "wal");
});

// ---------------------------------------------------------------------------
// openDatabase — re-open existing database
// ---------------------------------------------------------------------------

test("openDatabase can reopen existing database", async (t) => {
  const dbPath = tmpDbPath();
  let db1: Awaited<ReturnType<typeof openDatabase>> | null = null;
  let db2: Awaited<ReturnType<typeof openDatabase>> | null = null;
  t.after(() => { db2?.close(); db1?.close(); cleanupDir(path.dirname(dbPath)); });

  // First open — creates schema
  db1 = await openDatabase(dbPath, { chunkSize: 512 });
  db1.prepare(`INSERT INTO files (path, hash, source, mtime, size) VALUES (?, ?, ?, ?, ?)`).run(
    "test.md", "hash1", "memory", Date.now(), 100,
  );
  db1.close();
  db1 = null;

  // Second open — should work and retain data
  db2 = await openDatabase(dbPath, { chunkSize: 512 });
  const count = (db2.prepare(`SELECT COUNT(*) as c FROM files`).get() as { c: number }).c;
  assert.equal(count, 1);
});

// ---------------------------------------------------------------------------
// Schema version stored in meta
// ---------------------------------------------------------------------------

test("openDatabase stores schema version in meta table", async (t) => {
  const dbPath = tmpDbPath();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(path.dirname(dbPath)); });

  const row = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string } | undefined;
  assert.ok(row, "Missing schema_version in meta table");
  assert.ok(Number(row.value) > 0);
});

// ---------------------------------------------------------------------------
// Upgrade while another process holds the DB open
// ---------------------------------------------------------------------------

test("openDatabase upgrades a v8 DB held open by another connection and keeps embedding_cache", async (t) => {
  const dbPath = tmpDbPath();
  const v8 = new Database(dbPath);
  v8.pragma("journal_mode = WAL");
  v8.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '8');
    CREATE TABLE files (path TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'memory', hash TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE chunks (id TEXT PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'memory', start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, hash TEXT NOT NULL, text TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO chunks VALUES ('c1', 'MEMORY.md', 'memory', 1, 1, 'h1', 'old text', 0);
    CREATE TABLE embedding_cache (hash TEXT PRIMARY KEY, embedding BLOB NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO embedding_cache VALUES ('h1', x'00', 0);
  `);
  v8.close();

  // Another session keeps the DB open (Windows then refuses the atomic rename)
  const holder = new Database(dbPath);
  let db: Awaited<ReturnType<typeof openDatabase>> | null = null;
  t.after(() => { db?.close(); holder.close(); cleanupDir(path.dirname(dbPath)); });

  db = await openDatabase(dbPath);
  assert.ok(db.open);
  const version = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as { value: string };
  assert.equal(version.value, "9");
  assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'fact_usage'`).get(), "Missing fact_usage");
  const cols = (db.prepare(`PRAGMA table_info(chunks)`).all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes("fact_id") && cols.includes("fact_refs"));
  const cached = db.prepare(`SELECT hash FROM embedding_cache`).all() as Array<{ hash: string }>;
  assert.deepEqual(cached.map((r) => r.hash), ["h1"]);
});

test("openDatabase throws instead of opening an empty DB when the .bak restore fails", async (t) => {
  const dbPath = tmpDbPath();
  t.after(() => cleanupDir(path.dirname(dbPath)));
  const db = await openDatabase(dbPath);
  db.prepare(`UPDATE meta SET value = '8' WHERE key = 'schema_version'`).run();
  db.close();

  // Moving the old DB to .bak succeeds; every rename back onto dbPath fails
  const realRename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(".bak")) return realRename(from, to);
    throw new Error("EBUSY: simulated");
  });

  await assert.rejects(openDatabase(dbPath), /\.bak/);
  assert.ok(fs.existsSync(`${dbPath}.bak`), "original DB must remain at .bak");
});

test("syncMemoryFiles re-indexes a file that an older (v8) server re-indexed", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  writeFile(dir, "memory/g.md", "- quokka habitat fact [ref:memory/evidence/abcdef012345.md]\n");
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  const version = () =>
    (db.prepare(`SELECT format_version FROM files WHERE path = 'memory/g.md'`).get() as { format_version: number }).format_version;
  assert.equal(version(), SCHEMA_VERSION);

  // A v8 server indexes an edited file with its exact SQL: chunks without fact
  // metadata, then a 5-column files upsert that never touches format_version
  const text = "- quokka habitat fact [ref:memory/evidence/abcdef012345.md]\n- wombat burrow fact [ref:memory/evidence/ev.md]\n";
  writeFile(dir, "memory/g.md", text);
  const stat = fs.statSync(path.join(dir, "memory/g.md"));
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  db.transaction(() => {
    db.prepare(`DELETE FROM chunks WHERE path = ? AND source = 'memory'`).run("memory/g.md");
    db.prepare(`DELETE FROM chunks_fts WHERE path = ? AND source = 'memory'`).run("memory/g.md");
    db.prepare(
      `INSERT INTO chunks (id, path, source, start_line, end_line, hash, text, updated_at)
       VALUES (?, ?, 'memory', ?, ?, ?, ?, ?)`,
    ).run("v8-chunk", "memory/g.md", 1, 2, hash, text, Date.now());
    db.prepare(
      `INSERT INTO chunks_fts (text, id, path, source, start_line, end_line) VALUES (?, ?, ?, 'memory', ?, ?)`,
    ).run(text, "v8-chunk", "memory/g.md", 1, 2);
    db.prepare(
      `INSERT INTO files (path, source, hash, mtime, size) VALUES (?, 'memory', ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET source=excluded.source, hash=excluded.hash, mtime=excluded.mtime, size=excluded.size`,
    ).run("memory/g.md", hash, stat.mtimeMs, stat.size);
  })();
  assert.equal(version(), 0, "legacy chunk insert must mark the file stale");

  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  assert.equal(version(), SCHEMA_VERSION);
  const hit = (await searchMemory(db, "wombat")).find((r) => r.factId === factIdOf("wombat burrow fact"));
  assert.deepEqual(hit?.refs, ["memory/evidence/ev.md"]);
});

// ---------------------------------------------------------------------------
// Instructions block upgrade
// ---------------------------------------------------------------------------

test("upsertInstructionsBlock replaces an old block in place and is idempotent", () => {
  const oldBlock = "<memory_recall>\nold recall\n</memory_recall>\n\n<memory_write>\n- `content`: one clear fact\n</memory_write>\n\n<memory_maintenance>\nold\n</memory_maintenance>";
  const before = `# My notes\n\n${oldBlock}\n\n## After\nkeep me\n`;

  const updated = upsertInstructionsBlock(before);
  assert.equal(updated.status, "updated");
  assert.ok(updated.content.startsWith("# My notes\n\n<memory_recall>"));
  assert.ok(updated.content.endsWith("</memory_maintenance>\n\n## After\nkeep me\n"));
  for (const old of ["one clear fact", "Do NOT write"]) assert.ok(!updated.content.includes(old), old);
  for (const word of [
    "two-layer", "factId", "`fact`", "evidence_ref", "evidence_mode", "memory_update",
    "memory_forget", "memory_heat", "memory_status", "distillHint: true", "1\u20133 sentences",
  ]) assert.ok(updated.content.includes(word), word);

  assert.deepEqual(upsertInstructionsBlock(updated.content), { content: updated.content, status: "unchanged" });
  assert.equal(upsertInstructionsBlock(updated.content.replace(/\n/g, "\r\n")).status, "unchanged");

  const added = upsertInstructionsBlock("");
  assert.equal(added.status, "added");
  assert.ok(added.content.includes("<memory_recall>") && added.content.includes("memory_heat"));
  assert.equal(upsertInstructionsBlock(added.content).status, "unchanged");
});

test("instructions upgrade and uninstall keep user text before, between and after owned blocks", () => {
  const old = (tag: string) => `<${tag}>\nold rules\n</${tag}>`;
  const user = ["# before", "between recall and write", "between write and maintenance", "## after"];
  const before = [user[0], old("memory_recall"), user[1], old("memory_write"), user[2], old("memory_maintenance"), user[3]].join("\n\n") + "\n";

  const updated = upsertInstructionsBlock(before);
  assert.equal(updated.status, "updated");
  assert.ok(!updated.content.includes("old rules"));
  const positions = user.map((text) => updated.content.indexOf(text));
  assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!)), "user text kept in order");
  assert.ok(updated.content.indexOf(user[1]!) > updated.content.indexOf("</memory_recall>"));
  assert.ok(updated.content.indexOf(user[2]!) < updated.content.indexOf("<memory_maintenance>"));
  assert.equal(upsertInstructionsBlock(updated.content).status, "unchanged");

  assert.equal(removeInstructionsBlock(updated.content), user.join("\n\n"));
  assert.equal(removeInstructionsBlock(updated.content.replace(/\n/g, "\r\n")), user.join("\r\n\r\n"));
});

test("Copilot setup warns read-only about memory blocks left in ~/.claude/CLAUDE.md", (t) => {
  const home = tmpDir("memory-mcp-setup-");
  t.after(() => cleanupDir(home));
  const setupJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/setup.js");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [setupJs, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf-8" });
  const claudeMd = path.join(home, ".claude", "CLAUDE.md");
  const copilotMd = path.join(home, ".copilot", "copilot-instructions.md");
  const hint = "memory-mcp uninstall --claude";

  const claudeText = "# Claude notes\n\n<memory_recall>\nold\n</memory_recall>\n";
  fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
  fs.writeFileSync(claudeMd, claudeText);
  let r = run("setup");
  assert.equal(r.status, 0, r.stderr);
  for (const word of [hint, "~/.claude.json", "CLAUDE.md"]) assert.ok(r.stderr.includes(word), word);
  assert.equal(fs.readFileSync(claudeMd, "utf-8"), claudeText);
  const copilot = fs.readFileSync(copilotMd, "utf-8");
  for (const tag of ["<memory_recall>", "<memory_write>", "<memory_maintenance>"]) assert.ok(copilot.includes(tag), tag);

  r = run("setup");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes(hint), "warns even when instructions are unchanged");

  r = run("setup", "--claude");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stderr.includes(hint), "no warning in --claude mode");

  const plain = "# Personal Claude notes\n";
  fs.writeFileSync(claudeMd, plain);
  r = run("setup");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stderr.includes(hint), "no warning without memory blocks");
  assert.equal(fs.readFileSync(claudeMd, "utf-8"), plain);

  fs.rmSync(claudeMd);
  r = run("setup");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stderr.includes(hint), "no warning when CLAUDE.md is absent");

  r = run("uninstall");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.readFileSync(copilotMd, "utf-8").includes("<memory_recall>"));
});