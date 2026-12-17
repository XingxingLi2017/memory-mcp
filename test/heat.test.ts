import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openDatabase, recordFactUsage } from "../src/db.js";
import { syncMemoryFiles } from "../src/sync.js";
import { searchMemory } from "../src/search.js";
import { factHeat, factIdOf, findEvidenceRefCycles, forgetFact, recordEvidenceGet, writeFact, type MemoryContext, type MemoryText } from "../src/facts.js";
import { tmpDir, tmpWorkspace, writeFile, cleanupDir } from "./test-utils.js";

type Usage = { fact_key: string; search_hits: number; get_hits: number };

function usage(db: Database.Database): Usage[] {
  return db.prepare(`SELECT fact_key, search_hits, get_hits FROM fact_usage ORDER BY fact_key`).all() as Usage[];
}

test("search hits are keyed by fact id and survive line shifts and schema rebuilds", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  writeFile(dir, "memory/g.md", "- quokka habitat fact\n");
  let db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  const key = `fact:${factIdOf("quokka habitat fact")}`;

  await searchMemory(db, "quokka", { trackUsage: true });
  writeFile(dir, "memory/g.md", "# Header\n\n- unrelated first fact\n- quokka habitat fact\n");
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  const after = await searchMemory(db, "quokka", { trackUsage: true });
  assert.equal(after.find((r) => r.factId)!.startLine, 4);
  assert.deepEqual(usage(db), [{ fact_key: key, search_hits: 2, get_hits: 0 }]);

  // force an atomic rebuild by downgrading the schema version
  db.prepare(`UPDATE meta SET value = '8' WHERE key = 'schema_version'`).run();
  db.close();
  db = await openDatabase(dbPath, { chunkSize: 512 });
  assert.deepEqual(usage(db), [{ fact_key: key, search_hits: 2, get_hits: 0 }]);
});

test("internal lookups do not record usage; evidence reads record get hits", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  writeFile(dir, "memory/g.md", "- wombat burrow fact\n");
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  const ctx: MemoryContext = { db, workspaceDir: dir };

  await searchMemory(db, "wombat");
  await writeFact(ctx, { fact: "wombat burrow depth is two meters" });
  assert.deepEqual(usage(db), []);

  recordEvidenceGet(db, "memory/evidence/abc.md");
  recordEvidenceGet(db, "memory/evidence/abc.md");
  recordEvidenceGet(db, "memory/g.md");
  assert.deepEqual(usage(db), [{ fact_key: "ev:memory/evidence/abc.md", search_hits: 0, get_hits: 2 }]);
});

test("factHeat cold, hot and summary reports", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const DOC = "memory/evidence/doc.md";
  writeFile(dir, "memory/g.md", [
    "- old never used — 2020-01-01",
    `- old but read [ref:${DOC}] — 2020-01-01`,
    "- old searched — 2020-06-01",
    "- brand new fact [ref:memory/evidence/missing.md] — 2999-01-01",
    "",
  ].join("\n"));
  writeFile(dir, DOC, "doc body\n");
  writeFile(dir, "memory/evidence/orphan.md", "nobody points here\n");
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  const ctx: MemoryContext = { db, workspaceDir: dir };
  const now = Date.now();
  recordFactUsage(db, `fact:${factIdOf("old searched")}`, "memory/g.md", "search", now);
  recordEvidenceGet(db, DOC);

  const cold = await factHeat(ctx, {}, now) as { facts: Array<{ fact: string; heatScore: number; getHits: number }> };
  assert.deepEqual(cold.facts.map((f) => f.fact), ["old never used", "old searched", "old but read"]);
  assert.equal(cold.facts[2]!.getHits, 1);
  assert.equal(cold.facts[2]!.heatScore, 3);

  const hot = await factHeat(ctx, { mode: "hot", limit: 2 }, now) as { facts: Array<{ fact: string }> };
  assert.deepEqual(hot.facts.map((f) => f.fact), ["old but read", "old searched"]);

  const summary = await factHeat(ctx, { mode: "summary" }, now);
  assert.equal(summary.totalFacts, 4);
  assert.equal(summary.categoryFiles, 1);
  assert.equal(summary.neverHitFacts, 2);
  assert.ok((summary.memoryBytes as number) > 0);
  assert.deepEqual(summary.orphanEvidence, ["memory/evidence/orphan.md"]);
  assert.deepEqual(summary.danglingRefs, [{ path: "memory/g.md", line: 4, ref: "memory/evidence/missing.md" }]);
});

test("MCP stdio end to end: write -> search -> get -> heat -> update -> forget", { timeout: 120_000 }, async (t) => {
  // Long path: memory_get compares realpaths, which expand 8.3 short temp dirs on Windows.
  const home = fs.realpathSync.native(tmpDir("memory-mcp-e2e-"));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("MEMORY_MCP_")) env[k] = v;
  Object.assign(env, { HOME: home, USERPROFILE: home, MEMORY_MCP_NO_WORKER: "1" });
  const serverPath = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env, stderr: "ignore" }));
  t.after(async () => { await client.close(); cleanupDir(home); });

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
  };

  const status = await call("memory_status", {});
  assert.ok(path.resolve(status.workspaceDir).startsWith(path.resolve(home)), "server must use the isolated workspace");

  const written = await call("memory_write", { fact: "Platypus enclosure needs warm water", evidence: "keeper notes", category: "zoo" });
  assert.equal(written.stored, true);
  const evidencePath = written.evidencePath as string;

  let hit: { factId?: string; refs?: string[] } | undefined;
  for (let i = 0; i < 50 && !hit; i++) {
    const s = await call("memory_search", { query: "platypus enclosure" });
    hit = s.results.find((r: { factId?: string }) => r.factId === written.factId);
    if (!hit) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(hit, "search must return the written fact");
  assert.deepEqual(hit!.refs, [evidencePath]);

  const got = await call("memory_get", { path: evidencePath });
  assert.match(got.text, /keeper notes/);

  const hot = await call("memory_heat", { mode: "hot" });
  assert.equal(hot.facts[0].factId, written.factId);
  assert.ok(hot.facts[0].searchHits >= 1);
  assert.equal(hot.facts[0].getHits, 1);

  const updated = await call("memory_update", { fact_id: written.factId, new_fact: "Platypus enclosure needs warm fresh water" });
  assert.equal(updated.updated, true);
  assert.deepEqual(updated.refs, [evidencePath]);
  const hotAfter = await call("memory_heat", { mode: "hot" });
  assert.equal(hotAfter.facts[0].factId, updated.factId);
  assert.ok(hotAfter.facts[0].searchHits >= 1, "heat carries over to the refined fact");

  const forgotten = await call("memory_forget", { fact_id: updated.factId });
  assert.equal(forgotten.removed, true);
  assert.deepEqual(forgotten.deletedEvidence, [evidencePath]);
  assert.equal(fs.existsSync(path.join(status.workspaceDir, evidencePath)), false);

  const summary = await call("memory_heat", { mode: "summary" });
  assert.equal(summary.totalFacts, 0);
  assert.deepEqual(summary.refCycles, []);

  const koalaA = await call("memory_write", { fact: "Koala diet notes", evidence_ref: "koala-a", evidence: "see memory/evidence/koala-b.md" });
  assert.equal(koalaA.stored, true);
  const koalaB = await call("memory_write", { fact: "Koala sleep notes", evidence_ref: "koala-b", evidence: "see memory/evidence/koala-a.md" });
  assert.match(koalaB.error, /evidence reference cycle detected: memory\/evidence\/koala-b\.md -> memory\/evidence\/koala-a\.md -> memory\/evidence\/koala-b\.md/);
  assert.equal(fs.existsSync(path.join(status.workspaceDir, "memory/evidence/koala-b.md")), false);

  // A cycle written outside the server (legacy data) is reported, not rejected
  fs.writeFileSync(path.join(status.workspaceDir, "memory/evidence/koala-b.md"), "see memory/evidence/koala-a.md\n");
  const cycles = await call("memory_heat", { mode: "summary" });
  assert.deepEqual(cycles.refCycles, [["memory/evidence/koala-a.md", "memory/evidence/koala-b.md"]]);
});

test("factHeat summary reports evidence mention cycles as sorted strongly connected groups", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const ev = (n: string) => `memory/evidence/${n}.md`;
  writeFile(dir, ev("clean"), `points to ${ev("leaf")}\n`);
  writeFile(dir, ev("leaf"), `no links, only itself ${ev("leaf")}\n`);
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  const ctx: MemoryContext = { db, workspaceDir: dir };
  assert.deepEqual((await factHeat(ctx, { mode: "summary" })).refCycles, []);

  writeFile(dir, ev("b"), `see ${ev("a")}\n`);
  writeFile(dir, ev("a"), `see ${ev("b")} and ${ev("leaf")}\n`);
  writeFile(dir, ev("c1"), `${ev("c2")}\n`);
  writeFile(dir, ev("c2"), `${ev("c3")}\n`);
  writeFile(dir, ev("c3"), `${ev("c1")} and ${ev("missing")}\n`);
  // two overlapping cycles p -> q -> r -> p and q -> r -> s -> q form one group
  writeFile(dir, ev("p"), `${ev("q")}\n`);
  writeFile(dir, ev("q"), `${ev("r")}\n`);
  writeFile(dir, ev("r"), `${ev("p")} ${ev("s")}\n`);
  writeFile(dir, ev("s"), `${ev("q")}\n`);
  writeFile(dir, "memory/evidence/sub/x.md", `${ev("y")}\n`);
  writeFile(dir, ev("y"), "memory/evidence/sub/x.md\n");
  // mixed-case file names keep their on-disk case
  writeFile(dir, ev("Design"), `${ev("z")}\n`);
  writeFile(dir, ev("z"), `${ev("Design")}\n`);
  assert.deepEqual((await factHeat(ctx, { mode: "summary" })).refCycles, [
    [ev("a"), ev("b")],
    [ev("c1"), ev("c2"), ev("c3")],
    [ev("Design"), ev("z")],
    [ev("p"), ev("q"), ev("r"), ev("s")],
    ["memory/evidence/sub/x.md", ev("y")],
  ]);
});

test("findEvidenceRefCycles matches paths case-insensitively only on Windows, like the write-time check", () => {
  const ws = path.resolve("ws");
  const entry = (rel: string, text: string): [string, MemoryText] => {
    const abs = path.join(ws, rel);
    return [abs, { abs, text, lower: text.toLowerCase() }];
  };
  const contents = new Map([
    entry("memory/evidence/Design.md", "see memory/evidence/z.md"),
    entry("memory/evidence/z.md", "see memory/evidence/design.md"),
  ]);
  assert.deepEqual(
    findEvidenceRefCycles(ws, contents),
    process.platform === "win32" ? [["memory/evidence/Design.md", "memory/evidence/z.md"]] : [],
  );
});

test("factHeat summary does not report orphans from an incomplete scan", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  writeFile(dir, "memory/evidence/orphan.md", "nobody points here\n");
  const extra = tmpDir("memory-mcp-extra-");
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); cleanupDir(extra); });
  const ctx: MemoryContext = { db, workspaceDir: dir, extraDirs: [extra] };
  assert.deepEqual((await factHeat(ctx, { mode: "summary" })).orphanEvidence, ["memory/evidence/orphan.md"]);

  const orig = fsp.readdir;
  const patchable = fsp as { readdir: unknown };
  patchable.readdir = (p: unknown, ...rest: unknown[]) =>
    p === extra
      ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
      : (orig as (...a: unknown[]) => unknown).call(fsp, p, ...rest);
  let summary: Record<string, unknown>;
  try {
    summary = await factHeat(ctx, { mode: "summary" });
  } finally {
    patchable.readdir = orig;
  }
  assert.equal(summary.orphanEvidence, null);
  assert.equal(summary.orphanEvidenceUnverified, true);
  assert.equal(summary.refCycles, null);
  assert.deepEqual(summary.unreadablePaths, [extra]);
});

test("evidence get hits and cleanup use case-insensitive keys on Windows", async (t) => {
  if (process.platform !== "win32") { t.skip("Windows case-insensitive path test"); return; }
  const { dir, dbPath } = tmpWorkspace();
  writeFile(dir, "memory/g.md", "- upper build fact [ref:memory/evidence/Build.md]\n- lower build fact [ref:memory/evidence/build.md]\n");
  writeFile(dir, "memory/evidence/Build.md", "build log\n");
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  const ctx: MemoryContext = { db, workspaceDir: dir };

  recordEvidenceGet(db, "memory/evidence/Build.md");
  const heat = await factHeat(ctx, { mode: "hot" }) as { facts: Array<{ fact: string; getHits: number }> };
  assert.deepEqual(heat.facts.map((f) => [f.fact, f.getHits]).sort(), [["lower build fact", 1], ["upper build fact", 1]]);

  for (const fact of ["upper build fact", "lower build fact"]) {
    await forgetFact(ctx, { fact_id: factIdOf(fact), delete_orphan_evidence: true });
  }
  assert.equal((db.prepare(`SELECT COUNT(*) as n FROM fact_usage WHERE fact_key LIKE 'ev:%'`).get() as { n: number }).n, 0);
});
