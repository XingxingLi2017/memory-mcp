import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openDatabase, isFtsAvailable } from "../src/db.js";
import { syncMemoryFiles, syncSessionFiles, type SyncResult } from "../src/sync.js";
import { hashText, buildSessionEntry, pruneSessionCache } from "../src/internal.js";
import { tmpWorkspace, writeFile, cleanupDir } from "./test-utils.js";

// ---------------------------------------------------------------------------
// syncMemoryFiles — basic indexing
// ---------------------------------------------------------------------------

test("syncMemoryFiles indexes MEMORY.md", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "MEMORY.md", "# Memory\n\nThis is a test memory file.\n\n## Section 2\n\nMore content here.");

  const result = await syncMemoryFiles(db, dir);
  assert.ok(result.indexed > 0, `Expected indexed > 0, got ${result.indexed}`);

  // Verify file is in DB
  const fileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'memory'`).get() as { c: number }).c;
  assert.ok(fileCount > 0);

  // Verify chunks were created
  const chunkCount = (db.prepare(`SELECT COUNT(*) as c FROM chunks`).get() as { c: number }).c;
  assert.ok(chunkCount > 0, "No chunks created");
});

test("syncMemoryFiles indexes memory/ directory", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "memory/decisions.md", "# Decisions\n\nUse worker threads.");
  writeFile(dir, "memory/preferences.md", "# Preferences\n\nPrefer TypeScript.");

  const result = await syncMemoryFiles(db, dir);
  assert.ok(result.indexed >= 2, `Expected >= 2 indexed, got ${result.indexed}`);

  const fileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'memory'`).get() as { c: number }).c;
  assert.ok(fileCount >= 2);
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — stat-based fast-path (skip unchanged)
// ---------------------------------------------------------------------------

test("syncMemoryFiles skips unchanged files on second sync", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "MEMORY.md", "# Memory\n\nContent.");

  // First sync — indexes
  const r1 = await syncMemoryFiles(db, dir);
  assert.ok(r1.indexed > 0);

  // Second sync — should skip (stat unchanged)
  const r2 = await syncMemoryFiles(db, dir);
  assert.equal(r2.indexed, 0, "Expected 0 indexed on second sync (stat unchanged)");
  assert.ok(r2.skipped > 0, "Expected skipped > 0 on second sync");
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — detects content changes
// ---------------------------------------------------------------------------

test("syncMemoryFiles re-indexes when file content changes", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "MEMORY.md", "# Version 1\n\nOriginal content.");

  const r1 = await syncMemoryFiles(db, dir);
  assert.ok(r1.indexed > 0);

  // Wait a bit to ensure mtime differs
  await new Promise((r) => setTimeout(r, 50));

  writeFile(dir, "MEMORY.md", "# Version 2\n\nUpdated content with new info.");

  const r2 = await syncMemoryFiles(db, dir);
  assert.ok(r2.indexed > 0, "Expected re-index after content change");
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — deleted files cleaned up
// ---------------------------------------------------------------------------

test("syncMemoryFiles removes deleted files from index", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "MEMORY.md", "# Memory\n\nContent.");
  writeFile(dir, "memory/extra.md", "# Extra\n\nExtra content.");

  // First sync — indexes both
  await syncMemoryFiles(db, dir);
  let fileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'memory'`).get() as { c: number }).c;
  assert.ok(fileCount >= 2);

  // Delete extra.md
  fs.unlinkSync(path.join(dir, "memory", "extra.md"));

  // Second sync — should delete extra.md from index
  const r2 = await syncMemoryFiles(db, dir);
  assert.ok(r2.deleted > 0, "Expected deleted > 0 after file removal");

  fileCount = (db.prepare(`SELECT COUNT(*) as c FROM files WHERE source = 'memory'`).get() as { c: number }).c;
  assert.equal(fileCount, 1, "Expected 1 file after deletion");
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — multi-format support
// ---------------------------------------------------------------------------

test("syncMemoryFiles indexes .txt, .json, .yaml files", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "memory/notes.txt", "Some plain text notes.");
  writeFile(dir, "memory/config.json", '{"key": "value"}');
  writeFile(dir, "memory/settings.yaml", "setting: true\nother: false");

  const result = await syncMemoryFiles(db, dir);
  assert.ok(result.indexed >= 3, `Expected >= 3 indexed, got ${result.indexed}`);
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — FTS index populated
// ---------------------------------------------------------------------------

test("syncMemoryFiles populates FTS index", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  writeFile(dir, "MEMORY.md", "# Test\n\nWorker threads improve performance.");

  await syncMemoryFiles(db, dir);

  if (isFtsAvailable(db)) {
    // FTS search should find the content
    const ftsResults = db
      .prepare(`SELECT * FROM chunks_fts WHERE chunks_fts MATCH 'worker'`)
      .all();
    assert.ok(ftsResults.length > 0, "FTS index not populated");
  }
});

// ---------------------------------------------------------------------------
// syncMemoryFiles — empty workspace
// ---------------------------------------------------------------------------

test("syncMemoryFiles handles empty workspace", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });

  const result = await syncMemoryFiles(db, dir);
  assert.equal(result.indexed, 0);
  assert.equal(result.deleted, 0);
});

// ---------------------------------------------------------------------------
// syncSessionFiles — incremental (byte-offset) re-parse of growing transcripts
// ---------------------------------------------------------------------------

const message = (content: string) => JSON.stringify({ type: "user.message", data: { content } });

/** One Copilot transcript written through append(); snapshot() reads its indexed state. */
async function sessionFixture(t: test.TestContext) {
  const { dir, dbPath } = tmpWorkspace();
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  const sessionDirs = [{ dir: path.join(dir, "sessions"), kind: "copilot" as const }];
  const file = path.join(dir, "sessions", "s1", "events.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = (text: string) => fs.appendFileSync(file, text);
  const sync = (force = false) => syncSessionFiles(db, { sessionDirs, force });
  const snapshot = () => {
    const row = db.prepare(`SELECT hash, size FROM files WHERE source = 'sessions'`).get() as { hash: string; size: number };
    const chunks = db.prepare(`SELECT id, text FROM chunks WHERE source = 'sessions' ORDER BY start_line`).all() as
      Array<{ id: string; text: string }>;
    return { ...row, chunks, text: chunks.map((c) => c.text).join("\n") };
  };
  /** Force a full re-parse and assert it matches the incremental result. */
  const assertMatchesFullParse = async () => {
    const incremental = snapshot();
    assert.equal((await sync(true)).indexed, 1);
    assert.deepEqual(snapshot(), incremental, "incremental parse equals a full re-parse");
    return incremental;
  };
  return { file, append, sync, snapshot, assertMatchesFullParse };
}

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

test("syncSessionFiles re-indexes appended messages immediately, matching a full re-parse", async (t) => {
  const { append, sync, assertMatchesFullParse } = await sessionFixture(t);
  append(message("first message") + "\n");
  assert.equal((await sync()).indexed, 1);

  append(message("second message") + "\n");
  assert.equal((await sync()).indexed, 1, "an active session is re-indexed without delay");
  const s = await assertMatchesFullParse();
  assert.equal(occurrences(s.text, "first message"), 1);
  assert.equal(occurrences(s.text, "second message"), 1);
});

test("syncSessionFiles skips re-indexing when only non-message events were appended", async (t) => {
  const { file, append, sync, snapshot } = await sessionFixture(t);
  append(message("only message") + "\n");
  assert.equal((await sync()).indexed, 1);
  const before = snapshot();

  append(JSON.stringify({ type: "tool.execution_complete", data: { result: "ok" } }) + "\n");
  const r = await sync();
  assert.equal(r.indexed, 0);
  assert.ok(r.skipped >= 1);
  const after = snapshot();
  assert.equal(after.hash, before.hash);
  assert.deepEqual(after.chunks, before.chunks);
  assert.equal(after.size, fs.statSync(file).size, "files.size tracks the grown file");
});

test("syncSessionFiles neither tears nor duplicates a line written without its newline", async (t) => {
  const { append, sync, snapshot, assertMatchesFullParse } = await sessionFixture(t);
  const third = message("third message");
  append(message("first message") + "\n" + message("second message"));
  assert.equal((await sync()).indexed, 1);
  assert.equal(occurrences(snapshot().text, "second message"), 1, "a complete unterminated line is indexed");

  append("\n" + third.slice(0, 20));
  await sync();
  let text = snapshot().text;
  assert.equal(occurrences(text, "second message"), 1, "completing the line does not duplicate it");
  assert.equal(occurrences(text, "third message"), 0, "a torn line is not indexed");

  append(third.slice(20) + "\n");
  assert.equal((await sync()).indexed, 1);
  text = (await assertMatchesFullParse()).text;
  assert.equal(occurrences(text, "second message"), 1);
  assert.equal(occurrences(text, "third message"), 1);
});

test("buildSessionEntry streams lines and multi-byte characters across read-chunk boundaries", async (t) => {
  const { file, append, sync, assertMatchesFullParse } = await sessionFixture(t);
  const CHUNK = 256 * 1024; // SESSION_READ_CHUNK_BYTES
  const euro = "\u20ac"; // 3 UTF-8 bytes
  const rocket = "\u{1f680}"; // 4 UTF-8 bytes
  const contentStart = Buffer.byteLength(message("")) - 3; // line bytes before the content (suffix is `"}}`)
  /** Distinct ASCII filler of `n` bytes (hex counter), so no two indexed sub-chunks collide. */
  const filler = (n: number) =>
    Array.from({ length: Math.ceil(n / 8) }, (_, i) => i.toString(16).padStart(8, "0")).join("").slice(0, n);
  /** Content placing `ch` at absolute byte `at` for a message line starting at byte `lineStart`. */
  const contentAt = (lineStart: number, at: number, ch: string) =>
    filler(at - lineStart - contentStart) + ch + " end";

  const first = contentAt(0, CHUNK - 1, euro);
  const noise = (JSON.stringify({ type: "tool.execution_complete", data: { result: "ok" } }) + "\n").repeat(3);
  let text = message(first) + "\n" + noise;
  const second = contentAt(Buffer.byteLength(text), 2 * CHUNK - 2, rocket);
  text += message(second) + "\n";
  append(text);
  const bytes = fs.readFileSync(file);
  assert.deepEqual(bytes.subarray(CHUNK - 1, CHUNK + 2), Buffer.from(euro), "euro spans the first chunk boundary");
  assert.deepEqual(bytes.subarray(2 * CHUNK - 2, 2 * CHUNK + 2), Buffer.from(rocket), "rocket spans the second");

  assert.equal((await sync()).indexed, 1);
  let expected = `User: ${first}\nUser: ${second}`;
  assert.equal((await buildSessionEntry(file))?.content, expected, "cold start indexes each message intact, once");

  const third = `after ${euro}${rocket}`;
  append(message(third) + "\n");
  assert.equal((await sync()).indexed, 1);
  expected += `\nUser: ${third}`;
  assert.equal((await buildSessionEntry(file))?.content, expected, "an incremental append is indexed cleanly");
  await assertMatchesFullParse();

  pruneSessionCache(new Set());
  assert.equal((await buildSessionEntry(file))?.content, expected, "a cache-miss cold start matches");
});

test("syncSessionFiles falls back to a full re-parse when the transcript shrinks", async (t) => {
  const { file, append, sync, assertMatchesFullParse } = await sessionFixture(t);
  append(message("old message one") + "\n" + message("old message two") + "\n");
  assert.equal((await sync()).indexed, 1);

  fs.writeFileSync(file, message("new") + "\n");
  assert.equal((await sync()).indexed, 1);
  const { text } = await assertMatchesFullParse();
  assert.equal(occurrences(text, "old message"), 0);
  assert.equal(occurrences(text, "User: new"), 1);
});
