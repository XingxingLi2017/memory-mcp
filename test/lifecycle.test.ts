import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isVecAvailable, openDatabase, recordFactUsage } from "../src/db.js";
import { vectorToBuffer } from "../src/embedding.js";
import { syncMemoryFiles } from "../src/sync.js";
import { searchMemory } from "../src/search.js";
import { createMutationQueue, factIdOf, forgetFact, parseFactBlocks, updateFact, writeFact, type MemoryContext } from "../src/facts.js";
import { fakeVector, tmpDir, tmpWorkspace, writeFile, cleanupDir } from "./test-utils.js";

async function setup(t: TestContext, files: Record<string, string> = {}) {
  const { dir, dbPath } = tmpWorkspace();
  for (const [p, c] of Object.entries(files)) writeFile(dir, p, c);
  const db = await openDatabase(dbPath, { chunkSize: 512 });
  await syncMemoryFiles(db, dir, { chunkSize: 512 });
  t.after(() => { db.close(); cleanupDir(dir); });
  const ctx: MemoryContext = { db, workspaceDir: dir };
  return {
    ctx,
    read: (p: string) => fs.readFileSync(path.join(dir, p), "utf-8"),
    exists: (p: string) => fs.existsSync(path.join(dir, p)),
    abs: (p: string) => path.join(dir, p),
  };
}

const GEN = "memory/evidence/aaaaaaaaaaaa.md";

// ---------------------------------------------------------------------------
// memory_write
// ---------------------------------------------------------------------------

test("writeFact stores a fact pointer and reports factId, line and refs", async (t) => {
  const w = await setup(t);
  const r = await writeFact(w.ctx, { fact: "Prefers tabs over spaces", category: "preferences", source: "user said" });
  assert.equal(r.stored, true);
  assert.equal(r.path, "memory/preferences.md");
  assert.equal(r.line, 3);
  assert.equal(r.factId, factIdOf("Prefers tabs over spaces"));
  assert.deepEqual(r.refs, []);
  assert.match(w.read("memory/preferences.md"), /^# Preferences\n\n- Prefers tabs over spaces _\(source: user said\)_ — \d{4}-/);
  const dup = await writeFact(w.ctx, { fact: "prefers  TABS over spaces", category: "preferences" });
  assert.equal(dup.stored, false);
  assert.equal(dup.reason, "duplicate");
});

test("writeFact with evidence writes generated evidence named by factId", async (t) => {
  const w = await setup(t);
  const r = await writeFact(w.ctx, { fact: "Build uses tsc only", evidence: "raw build log" });
  const ref = `memory/evidence/${r.factId}.md`;
  assert.equal(r.evidencePath, ref);
  assert.deepEqual(r.refs, [ref]);
  assert.match(w.read(ref), /raw build log/);
  assert.ok(w.read("memory/general.md").includes(`[ref:${ref}]`));
});

test("writeFact evidence_ref: create, share, append, replace and fail-closed cases", async (t) => {
  const w = await setup(t);
  const a = await writeFact(w.ctx, { fact: "Deploy pipeline has three stages", evidence_ref: "deploy-doc", evidence: "stage list" });
  assert.deepEqual(a.refs, ["memory/evidence/deploy-doc.md"]);
  assert.equal(w.read("memory/evidence/deploy-doc.md"), "stage list\n");

  const b = await writeFact(w.ctx, { fact: "Rollback requires manual approval", evidence_ref: "memory/evidence/deploy-doc.md" });
  assert.deepEqual(b.refs, ["memory/evidence/deploy-doc.md"]);

  await assert.rejects(writeFact(w.ctx, { fact: "Missing doc pointer fact", evidence_ref: "nope" }), /not found/);
  await assert.rejects(writeFact(w.ctx, { fact: "Create twice fails closed", evidence_ref: "deploy-doc", evidence: "x" }), /already exists/);
  await assert.rejects(
    writeFact(w.ctx, { fact: "Append to missing fails", evidence_ref: "other", evidence: "x", evidence_mode: "append" }),
    /not found for append/,
  );
  assert.ok(!w.read("memory/general.md").includes("Create twice"), "failed writes must not add fact lines");

  await writeFact(w.ctx, { fact: "Canary stage runs one hour", evidence_ref: "deploy-doc", evidence: "canary notes", evidence_mode: "append" });
  assert.equal(w.read("memory/evidence/deploy-doc.md"), "stage list\n\ncanary notes\n");
  await writeFact(w.ctx, { fact: "Stage names were renamed", evidence_ref: "deploy-doc", evidence: "fresh", evidence_mode: "replace" });
  assert.equal(w.read("memory/evidence/deploy-doc.md"), "fresh\n");
});

test("writeFact adds a missing trailing newline and keeps CRLF files CRLF", async (t) => {
  const w = await setup(t, {
    "memory/general.md": "# General\n\n- existing first fact",
    "memory/crlf.md": "# Crlf\r\n\r\n- existing crlf fact\r\n",
  });
  const r = await writeFact(w.ctx, { fact: "Appended after unterminated line" });
  assert.equal(r.line, 4);
  assert.match(w.read("memory/general.md"), /- existing first fact\n- Appended after unterminated line .*\n$/);
  await writeFact(w.ctx, { fact: "Second line in crlf file", category: "crlf" });
  const crlf = w.read("memory/crlf.md");
  assert.ok(crlf.endsWith("\r\n"));
  assert.equal(crlf.replace(/\r\n/g, "").includes("\n"), false);
});

// ---------------------------------------------------------------------------
// memory_search (O3)
// ---------------------------------------------------------------------------

test("searchMemory derives factId and refs from the full fact text, not the snippet", async (t) => {
  const longFact = "Zebrafish protocol " + "detail ".repeat(150) + "end";
  const w = await setup(t, { "memory/lab.md": `# Lab\n\n- ${longFact} [ref:${GEN}] — 2026-01-01\n` });
  const results = await searchMemory(w.ctx.db, "zebrafish protocol", { maxResults: 5 });
  const hit = results.find((r) => r.path === "memory/lab.md");
  assert.ok(hit);
  assert.ok(longFact.length > 700);
  assert.ok(hit!.snippet.length <= 700);
  assert.equal(hit!.factId, factIdOf(longFact));
  assert.deepEqual(hit!.refs, [GEN]);
});

// ---------------------------------------------------------------------------
// memory_forget / memory_update targeting
// ---------------------------------------------------------------------------

test("forgetFact by fact_id removes exactly that block and deletes last-pointer generated evidence", async (t) => {
  const w = await setup(t, {
    "memory/general.md": `# General\n\n- keep me\n- remove me [ref:${GEN}]\n  continuation of remove me\n- keep me too\n`,
    [GEN]: "evidence body",
  });
  const r = await forgetFact(w.ctx, { fact_id: factIdOf("remove me\n  continuation of remove me") });
  assert.equal(r.removed, true);
  assert.equal(r.line, 4);
  assert.equal(w.read("memory/general.md"), "# General\n\n- keep me\n- keep me too\n");
  assert.deepEqual(r.deletedEvidence, [GEN]);
  assert.equal(w.exists(GEN), false);
});

test("duplicate fact_id across files is ambiguous unless scoped", async (t) => {
  const w = await setup(t, { "memory/a.md": "- same fact text\n", "memory/b.md": "- same fact text\n" });
  const id = factIdOf("same fact text");
  const r = await forgetFact(w.ctx, { fact_id: id });
  assert.equal(r.removed, false);
  assert.equal(r.reason, "ambiguous");
  assert.equal((r.candidates as unknown[]).length, 2);
  const scoped = await forgetFact(w.ctx, { fact_id: id, category: "b" });
  assert.equal(scoped.removed, true);
  assert.equal(w.read("memory/a.md"), "- same fact text\n");
  assert.equal(w.read("memory/b.md"), "");
  assert.equal((await forgetFact(w.ctx, { fact_id: "000000000000" })).reason, "not_found");
});

test("text targeting: exact, forward substring only, ambiguity, and no fuzzy deletion", async (t) => {
  const original = "# G\n\n- alpha unique phrase here\n- short fact\n- beta shared words\n- gamma shared words\n";
  const w = await setup(t, { "memory/g.md": original, "memory/other.md": "- short fact\n" });

  // reverse substring (query contains the line) must not match
  const rev = await forgetFact(w.ctx, { fact: "short fact plus many more words", category: "g" });
  assert.equal(rev.removed, false);
  assert.equal(rev.reason, "no_exact_match");

  // no fuzzy auto-delete
  const fuzzy = await forgetFact(w.ctx, { fact: "alpha unique phrasing", category: "g" });
  assert.equal(fuzzy.removed, false);
  assert.equal(fuzzy.reason, "no_exact_match");
  assert.ok(Array.isArray(fuzzy.candidates));
  assert.equal(w.read("memory/g.md"), original);

  const amb = await forgetFact(w.ctx, { fact: "shared words", category: "g" });
  assert.equal(amb.reason, "no_exact_match");
  assert.deepEqual((amb.candidates as Array<{ fact: string }>).slice(0, 2).map((c) => c.fact), ["beta shared words", "gamma shared words"]);

  // exact text in one category, ignoring the identical fact in another file
  assert.equal((await forgetFact(w.ctx, { fact: "short fact", path: "memory/g.md" })).removed, true);
  assert.equal(w.read("memory/other.md"), "- short fact\n");

  // a unique substring is only a candidate, never an automatic mutation
  const partial = await forgetFact(w.ctx, { fact: "unique phrase", category: "g" });
  assert.equal(partial.removed, false);
  assert.equal(partial.reason, "no_exact_match");
  assert.equal((partial.candidates as Array<{ fact: string }>)[0]!.fact, "alpha unique phrase here");
  const upd = await updateFact(w.ctx, { old_fact: "unique phrase", new_fact: "changed", category: "g" });
  assert.equal(upd.updated, false);
  assert.equal(w.read("memory/g.md"), "# G\n\n- alpha unique phrase here\n- beta shared words\n- gamma shared words\n");
});

test("a concurrent edit between lookup and write fails closed without writing", async (t) => {
  const w = await setup(t, { "memory/g.md": "- target fact\n- neighbour\n" });
  const abs = w.abs("memory/g.md");
  const orig = fs.readFileSync;
  const patchable = fs as { readFileSync: unknown };
  let reads = 0;
  patchable.readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === abs && ++reads === 2) fs.writeFileSync(abs, "- target fact edited elsewhere\n- neighbour\n");
    return (orig as (...a: unknown[]) => unknown).call(fs, p, ...rest);
  };
  try {
    const r = await forgetFact(w.ctx, { fact: "target fact" });
    assert.equal(r.removed, false);
    assert.equal(r.reason, "concurrent_modification");
  } finally {
    patchable.readFileSync = orig;
  }
  assert.equal(w.read("memory/g.md"), "- target fact edited elsewhere\n- neighbour\n");
});

test("forget and update preserve CRLF line endings", async (t) => {
  const w = await setup(t, { "memory/g.md": "# G\r\n\r\n- one\r\n- two\r\n- three\r\n" });
  await forgetFact(w.ctx, { fact: "two" });
  await updateFact(w.ctx, { old_fact: "three", new_fact: "three refined" });
  const text = w.read("memory/g.md");
  assert.match(text, /^# G\r\n\r\n- one\r\n- three refined — .*\r\n$/);
  assert.equal(text.replace(/\r\n/g, "").includes("\n"), false);
});

test("updateFact keeps refs, source and evidence when no new evidence is given, and carries heat", async (t) => {
  const w = await setup(t, {
    "memory/g.md": `- old wording [ref:${GEN}] _(source: user said)_ — 2026-01-01\n`,
    [GEN]: "body",
  });
  const oldId = factIdOf("old wording");
  recordFactUsage(w.ctx.db, `fact:${oldId}`, "memory/g.md", "search");
  recordFactUsage(w.ctx.db, `fact:${oldId}`, "memory/g.md", "search");
  const r = await updateFact(w.ctx, { fact_id: oldId, new_fact: "new wording" });
  assert.equal(r.updated, true);
  assert.deepEqual(r.refs, [GEN]);
  assert.match(w.read("memory/g.md"), new RegExp(`^- new wording \\[ref:${GEN}\\] _\\(source: user said\\)_ — `));
  assert.equal(w.exists(GEN), true);
  assert.deepEqual(r.deletedEvidence, []);
  const rows = w.ctx.db.prepare(`SELECT fact_key, search_hits FROM fact_usage`).all();
  assert.deepEqual(rows, [{ fact_key: `fact:${factIdOf("new wording")}`, search_hits: 2 }]);
});

test("updateFact with new evidence writes the fact first, then deletes the unreferenced old evidence", async (t) => {
  const w = await setup(t, { "memory/g.md": `- old wording [ref:${GEN}]\n`, [GEN]: "old body" });
  const r = await updateFact(w.ctx, { old_fact: "old wording", new_fact: "new wording", evidence: "new body" });
  const newRef = `memory/evidence/${factIdOf("new wording")}.md`;
  assert.deepEqual(r.refs, [newRef]);
  assert.deepEqual(r.deletedEvidence, [GEN]);
  assert.equal(w.exists(GEN), false);
  assert.match(w.read(newRef), /new body/);
});

// ---------------------------------------------------------------------------
// Evidence refcount cleanup (O2 + N6)
// ---------------------------------------------------------------------------

test("shared generated evidence survives until its last pointer is forgotten", async (t) => {
  const w = await setup(t, { "memory/g.md": `- first pointer [ref:${GEN}]\n- second pointer [ref:${GEN}]\n`, [GEN]: "body" });
  const one = await forgetFact(w.ctx, { fact: "first pointer" });
  assert.deepEqual(one.retainedEvidence, [{ path: GEN, reason: "still_referenced", refCount: 1 }]);
  assert.equal(w.exists(GEN), true);
  const two = await forgetFact(w.ctx, { fact: "second pointer" });
  assert.deepEqual(two.deletedEvidence, [GEN]);
  assert.equal(w.exists(GEN), false);
});

test("generated evidence referenced from another evidence doc or a bare path is kept", async (t) => {
  const w = await setup(t, {
    "memory/g.md": `- pointer one [ref:${GEN}]\n`,
    "memory/notes.md": `See ${GEN} for the trace.\n`,
    [GEN]: "body",
    "memory/evidence/summary.md": `Builds on ${GEN}\n`,
  });
  const r = await forgetFact(w.ctx, { fact: "pointer one" });
  assert.deepEqual(r.retainedEvidence, [{ path: GEN, reason: "still_referenced", refCount: 2 }]);
  assert.equal(w.exists(GEN), true);
});

test("evidence mentions stay acyclic: a cycle-closing create, append or replace fails before any write", async (t) => {
  const A = "memory/evidence/a.md", B = "memory/evidence/b.md", C = "memory/evidence/c.md";
  const genFact = `digest of ${A}`;
  const GENREL = `memory/evidence/${factIdOf(genFact)}.md`;
  const files = { [A]: `see ${B}\n`, [B]: `see ${C}.\n`, [C]: `see ${GENREL}\n`, "memory/general.md": "- keep this fact\n" };
  const w = await setup(t, files);
  const snapshot = () => Object.keys(files).map((p) => w.read(p)).join("|") + w.exists(GENREL);
  const before = snapshot();
  const cycle = (...nodes: string[]) => new RegExp(`evidence reference cycle detected: ${nodes.join(" -> ")}`.replace(/\./g, "\\."));

  // create, generated evidence: the "# Evidence for:" header mentions A, closing GEN -> A -> B -> C -> GEN
  await assert.rejects(writeFact(w.ctx, { fact: genFact, evidence: "body" }), cycle(GENREL, A, B, C, GENREL));
  // create, named evidence
  await assert.rejects(writeFact(w.ctx, { fact: "named gen", evidence_ref: GENREL, evidence: `to ${B}` }), cycle(GENREL, B, C, GENREL));
  // append: B -> A -> B
  await assert.rejects(writeFact(w.ctx, { fact: "b append", evidence_ref: "b", evidence: `and ${A}`, evidence_mode: "append" }), cycle(B, A, B));
  // replace through updateFact
  await assert.rejects(
    updateFact(w.ctx, { fact_id: factIdOf("keep this fact"), new_fact: "keep this fact v2", evidence_ref: "b", evidence: `only ${A}`, evidence_mode: "replace" }),
    cycle(B, A, B),
  );
  assert.equal(snapshot(), before, "no evidence or category file is touched");

  // a self-mention is not a cycle
  const self = await writeFact(w.ctx, { fact: "a self note", evidence_ref: "a", evidence: `this is ${A}`, evidence_mode: "append" });
  assert.equal(self.stored, true);
});

test("legacy evidence cycles do not block unrelated writes, terminate, and can be broken by replace", async (t) => {
  const A = "memory/evidence/a.md", B = "memory/evidence/b.md", C = "memory/evidence/c.md";
  const w = await setup(t, { [A]: `see ${B}\n`, [B]: `see ${A}\n`, [C]: "c body\n" });
  const ok = async (args: Parameters<typeof writeFact>[1]) => assert.equal((await writeFact(w.ctx, args)).stored, true);

  await ok({ fact: "a extra", evidence_ref: "a", evidence: "plain notes", evidence_mode: "append" });
  await ok({ fact: "c into legacy", evidence_ref: "c", evidence: `points at ${A}`, evidence_mode: "append" });
  await ok({ fact: "c traversal", evidence_ref: "c", evidence: "memory/evidence/../evidence/c.md", evidence_mode: "append" });
  await ok({ fact: "b broken", evidence_ref: "b", evidence: "no links any more", evidence_mode: "replace" });
  assert.match(w.read(C), /points at memory\/evidence\/a\.md/);
  await assert.rejects(
    writeFact(w.ctx, { fact: "a back", evidence_ref: "a", evidence: `and ${C}`, evidence_mode: "append" }),
    /evidence reference cycle detected/,
  );
});

test("the cycle check reads mixed-case evidence by its exact name and fails closed on unreadable evidence", async (t) => {
  const A = "memory/evidence/a.md", DESIGN = "memory/evidence/Design.md", LOCKED = "memory/evidence/locked.md";
  const w = await setup(t, { [A]: "a body\n", [DESIGN]: `see ${A}\n`, [LOCKED]: "unrelated\n" });
  const orig = fs.readFileSync;
  const patchable = fs as { readFileSync: unknown };
  const reads: string[] = [];
  patchable.readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    reads.push(String(p));
    if (p === w.abs(LOCKED)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return (orig as (...a: unknown[]) => unknown).call(fs, p, ...rest);
  };
  try {
    await assert.rejects(
      writeFact(w.ctx, { fact: "a to design", evidence_ref: "a", evidence: `see ${DESIGN}`, evidence_mode: "replace" }),
      /evidence reference cycle detected: memory\/evidence\/a\.md -> memory\/evidence\/Design\.md -> memory\/evidence\/a\.md/,
    );
    assert.ok(reads.includes(w.abs(DESIGN)), "Design.md is read with its exact case");
    await assert.rejects(
      writeFact(w.ctx, { fact: "a to locked", evidence_ref: "a", evidence: `see ${LOCKED}`, evidence_mode: "replace" }),
      /EACCES/,
    );
  } finally {
    patchable.readFileSync = orig;
  }
  assert.equal(w.read(A), "a body\n");
  assert.equal(w.exists("memory/general.md"), false);
});

test("hand-named evidence is retained when orphaned unless delete_orphan_evidence is set", async (t) => {
  const named = "memory/evidence/design.md";
  const w = await setup(t, { "memory/g.md": `- design pointer [ref:${named}]\n- other pointer [ref:${named}]\n`, [named]: "doc" });
  const r = await forgetFact(w.ctx, { fact: "design pointer" });
  assert.equal(r.retainedEvidence && (r.retainedEvidence as Array<{ reason: string }>)[0]!.reason, "still_referenced");
  const r2 = await forgetFact(w.ctx, { fact: "other pointer" });
  assert.deepEqual(r2.retainedEvidence, [{ path: named, reason: "named_evidence_orphaned", refCount: 0 }]);
  assert.equal(w.exists(named), true);

  fs.appendFileSync(w.abs("memory/g.md"), `- third pointer [ref:${named}]\n`);
  const r3 = await forgetFact(w.ctx, { fact: "third pointer", delete_orphan_evidence: true });
  assert.deepEqual(r3.deletedEvidence, [named]);
  assert.equal(w.exists(named), false);
});

// ---------------------------------------------------------------------------
// Review round 1 boundaries
// ---------------------------------------------------------------------------

test("existing generated evidence is never overwritten implicitly", async (t) => {
  const fact = "Gateway timeout is ninety seconds";
  const ref = `memory/evidence/${factIdOf(fact)}.md`;
  const w = await setup(t, { [ref]: "keep me\n" });
  await assert.rejects(writeFact(w.ctx, { fact, evidence: "new body" }), /already exists/);
  assert.equal(w.read(ref), "keep me\n");
  assert.equal(w.exists("memory/general.md"), false);
  const r = await writeFact(w.ctx, { fact, evidence: "new body", evidence_mode: "replace" });
  assert.equal(r.stored, true);
  assert.match(w.read(ref), /new body/);
});

test("reference counting is case-insensitive and fails closed on unreadable files", async (t) => {
  const w = await setup(t, {
    "memory/g.md": `- pointer one [ref:${GEN}]\n- pointer two\n`,
    "memory/other.md": `- upper pointer [ref:${GEN.toUpperCase()}]\n`,
    [GEN]: "body",
    "memory/evidence/locked.md": "unrelated",
  });
  const r = await forgetFact(w.ctx, { fact: "pointer one" });
  assert.deepEqual(r.retainedEvidence, [{ path: GEN, reason: "still_referenced", refCount: 1 }]);

  fs.writeFileSync(w.abs("memory/g.md"), `- pointer three [ref:${GEN}]\n`);
  fs.writeFileSync(w.abs("memory/other.md"), "");
  const locked = w.abs("memory/evidence/locked.md");
  const orig = fs.readFileSync;
  const patchable = fs as { readFileSync: unknown };
  patchable.readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === locked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return (orig as (...a: unknown[]) => unknown).call(fs, p, ...rest);
  };
  try {
    const r2 = await forgetFact(w.ctx, { fact: "pointer three" });
    assert.equal(r2.removed, true);
    assert.deepEqual(r2.retainedEvidence, [{ path: GEN, reason: "unverified_unreadable", refCount: 0 }]);
  } finally {
    patchable.readFileSync = orig;
  }
  assert.equal(w.exists(GEN), true);
});

test("a category file created during the dedup search is appended to, not clobbered", async (t) => {
  const w = await setup(t);
  let created = false;
  const db = w.ctx.db;
  const racing = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare" && !created) {
        created = true;
        writeFile(w.abs(""), "memory/general.md", "# General\n\n- written by another process\n");
      }
      const v = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const r = await writeFact({ ...w.ctx, db: racing }, { fact: "Raced first write" });
  assert.equal(r.stored, true);
  assert.equal(r.line, 4);
  assert.match(w.read("memory/general.md"), /^# General\n\n- written by another process\n- Raced first write — .*\n$/);
});

test("an oversized fact split across chunks keeps its full factId and trailing refs", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const fact = "Kestrel migration notes. " + "The flock rests at the northern ridge before crossing. ".repeat(12) + "Final leg ends at the estuary.";
  writeFile(dir, "memory/birds.md", `- ${fact} [ref:${GEN}] — 2026-01-01\n`);
  writeFile(dir, GEN, "body");
  const db = await openDatabase(dbPath, { chunkSize: 64 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 64 });
  assert.ok((db.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE path = 'memory/birds.md'`).get() as { c: number }).c > 1);
  const ctx: MemoryContext = { db, workspaceDir: dir };

  for (const query of ["kestrel migration", "estuary"]) {
    const hit = (await searchMemory(db, query, { maxResults: 5 })).find((r) => r.path === "memory/birds.md");
    assert.ok(hit, query);
    assert.equal(hit!.factId, factIdOf(fact), query);
    assert.deepEqual(hit!.refs, [GEN], query);
  }
  const u = await updateFact(ctx, { fact_id: factIdOf(fact), new_fact: "Kestrel migration ends at the estuary" });
  assert.equal(u.updated, true);
  assert.equal((await forgetFact(ctx, { fact_id: u.factId as string })).removed, true);
});

test("multiline fact input is written as one line and round-trips with the same factId and ref", async (t) => {
  const w = await setup(t);
  const r = await writeFact(w.ctx, { fact: "First line of the fact\r\n\nsecond line", evidence: "body", source: "two\nlines" });
  assert.equal(r.fact, "First line of the fact second line");
  const blocks = parseFactBlocks(w.read("memory/general.md"));
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.factId, r.factId);
  assert.deepEqual(blocks[0]!.refs, r.refs);
  assert.equal(blocks[0]!.source, "two lines");
});

test("MEMORY.md is enumerated once even where memory.md is the same file", async (t) => {
  const w = await setup(t, { "MEMORY.md": "- root level fact\n" });
  const r = await forgetFact(w.ctx, { fact: "root level fact" });
  assert.equal(r.removed, true);
  assert.equal(w.read("MEMORY.md"), "");
});

test("conflicting category and path fail closed", async (t) => {
  const w = await setup(t, { "memory/a.md": "- fact in a\n", "memory/b.md": "- fact in b\n" });
  const f = await forgetFact(w.ctx, { fact: "fact in b", category: "a", path: "memory/b.md" });
  assert.equal(f.reason, "conflicting_scope");
  const u = await updateFact(w.ctx, { old_fact: "fact in b", new_fact: "x", category: "a", path: "memory/b.md" });
  assert.equal(u.reason, "conflicting_scope");
  assert.equal(w.read("memory/b.md"), "- fact in b\n");
  assert.equal((await forgetFact(w.ctx, { fact: "fact in a", category: "a", path: "memory/a.md" })).removed, true);
});

test("heat shared by duplicate facts survives until the last copy is gone", async (t) => {
  const w = await setup(t, { "memory/a.md": "- duplicated fact\n", "memory/b.md": "- duplicated fact\n", "memory/c.md": "- duplicated fact\n" });
  const id = factIdOf("duplicated fact");
  const hits = (key: string) =>
    (w.ctx.db.prepare(`SELECT search_hits FROM fact_usage WHERE fact_key = ?`).get(key) as { search_hits: number } | undefined)?.search_hits;
  recordFactUsage(w.ctx.db, `fact:${id}`, "memory/a.md", "search");

  await forgetFact(w.ctx, { fact_id: id, category: "a" });
  assert.equal(hits(`fact:${id}`), 1);

  const u = await updateFact(w.ctx, { fact_id: id, category: "b", new_fact: "refined fact" });
  assert.equal(hits(`fact:${id}`), 1, "copy in c keeps the old heat");
  assert.equal(hits(`fact:${u.factId}`), 1, "refined fact inherits the heat");

  await forgetFact(w.ctx, { fact_id: id, category: "c" });
  assert.equal(hits(`fact:${id}`), undefined);
});

test("a failed evidence delete is reported and keeps the file and its heat", async (t) => {
  const w = await setup(t, { "memory/g.md": `- only pointer [ref:${GEN}]\n`, [GEN]: "body" });
  recordFactUsage(w.ctx.db, `ev:${GEN}`, GEN, "get");
  const orig = fs.unlinkSync;
  const patchable = fs as { unlinkSync: unknown };
  patchable.unlinkSync = () => { throw Object.assign(new Error("EPERM: busy"), { code: "EPERM" }); };
  let r: Record<string, unknown>;
  try {
    r = await forgetFact(w.ctx, { fact: "only pointer" });
  } finally {
    patchable.unlinkSync = orig;
  }
  assert.equal(r.removed, true);
  assert.deepEqual(r.deletedEvidence, []);
  assert.deepEqual(r.retainedEvidence, [{ path: GEN, reason: "delete_failed", refCount: 0, error: "EPERM: busy" }]);
  assert.equal(w.exists(GEN), true);
  assert.ok(w.ctx.db.prepare(`SELECT 1 FROM fact_usage WHERE fact_key = ?`).get(`ev:${GEN}`));
});
// ---------------------------------------------------------------------------
// Review round 2 boundaries
// ---------------------------------------------------------------------------

test("evidence is kept when an extra dir or memory subdir cannot be enumerated", async (t) => {
  for (const which of ["extra", "subdir"]) {
    const w = await setup(t, { "memory/g.md": `- only pointer [ref:${GEN}]\n`, [GEN]: "body", "memory/sub/note.md": "x" });
    const extra = tmpDir("memory-mcp-extra-");
    t.after(() => cleanupDir(extra));
    const failing = which === "extra" ? extra : w.abs("memory/sub");
    const orig = fsp.readdir;
    const patchable = fsp as { readdir: unknown };
    patchable.readdir = (p: unknown, ...rest: unknown[]) =>
      p === failing
        ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
        : (orig as (...a: unknown[]) => unknown).call(fsp, p, ...rest);
    let r: Record<string, unknown>;
    try {
      r = await forgetFact({ ...w.ctx, extraDirs: [extra] }, { fact: "only pointer" });
    } finally {
      patchable.readdir = orig;
    }
    assert.equal(r.removed, true, which);
    assert.deepEqual(r.retainedEvidence, [{ path: GEN, reason: "unverified_unreadable", refCount: 0 }], which);
    assert.equal(w.exists(GEN), true, which);
  }
});

test("evidence create stays exclusive when the file appears after planning", async (t) => {
  const named = "memory/evidence/race-doc.md";
  const w = await setup(t, { "memory/g.md": "- racing fact\n" });
  fs.mkdirSync(path.dirname(w.abs(named)), { recursive: true });
  const abs = w.abs("memory/g.md");
  const orig = fs.readFileSync;
  const patchable = fs as { readFileSync: unknown };
  let reads = 0;
  patchable.readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === abs && ++reads === 2) fs.writeFileSync(w.abs(named), "theirs\n");
    return (orig as (...a: unknown[]) => unknown).call(fs, p, ...rest);
  };
  try {
    await assert.rejects(
      updateFact(w.ctx, { old_fact: "racing fact", new_fact: "racing fact v2", evidence_ref: "race-doc", evidence: "mine" }),
      /already exists/,
    );
  } finally {
    patchable.readFileSync = orig;
  }
  assert.equal(w.read(named), "theirs\n");
  assert.equal(w.read("memory/g.md"), "- racing fact\n");
});

test("a ref change on a split fact refreshes refs of kept chunks and keeps their rows", async (t) => {
  const { dir, dbPath } = tmpWorkspace();
  const GEN2 = "memory/evidence/bbbbbbbbbbbb.md";
  const fact = "Kestrel migration notes. " + "The flock rests at the northern ridge before crossing. ".repeat(12) + "Final leg ends at the estuary.";
  writeFile(dir, "memory/birds.md", `- ${fact} [ref:${GEN}] — 2026-01-01\n`);
  const db = await openDatabase(dbPath, { chunkSize: 64 });
  t.after(() => { db.close(); cleanupDir(dir); });
  await syncMemoryFiles(db, dir, { chunkSize: 64 });
  const firstId = (db.prepare(`SELECT id FROM chunks WHERE text LIKE '- Kestrel%'`).get() as { id: string }).id;
  const vecRowid = () => (db.prepare(`SELECT rowid FROM chunks_vec_rowids WHERE id = ?`).get(firstId) as { rowid: number } | undefined)?.rowid;
  const vecOk = isVecAvailable(db);
  if (vecOk) db.prepare(`INSERT INTO chunks_vec (id, embedding) VALUES (?, ?)`).run(firstId, vectorToBuffer(fakeVector(1)));
  const rowidBefore = vecOk ? vecRowid() : undefined;

  writeFile(dir, "memory/birds.md", `- ${fact} [ref:${GEN2}] — 2026-01-01\n`);
  await syncMemoryFiles(db, dir, { chunkSize: 64 });

  assert.ok(db.prepare(`SELECT 1 FROM chunks WHERE id = ?`).get(firstId), "unchanged sub-chunk row is kept");
  if (vecOk) assert.equal(vecRowid(), rowidBefore, "vector row is reused");
  const hit = (await searchMemory(db, "kestrel migration", { maxResults: 5 })).find((r) => r.path === "memory/birds.md");
  assert.equal(hit!.factId, factIdOf(fact));
  assert.deepEqual(hit!.refs, [GEN2]);
});

test("a fact containing a mid-sentence dash and date round-trips intact", async (t) => {
  const w = await setup(t);
  const fact = "Release freeze — 2027-01-15, no deploys";
  const r = await writeFact(w.ctx, { fact, evidence: "freeze calendar" });
  const [block] = parseFactBlocks(w.read("memory/general.md"));
  assert.equal(block!.fact, fact);
  assert.equal(block!.factId, r.factId);
  assert.deepEqual(block!.refs, r.refs);
  assert.ok(block!.createdAt! > Date.parse("2026-01-01"));
  assert.equal((await forgetFact(w.ctx, { fact })).removed, true);
});

test("an unreadable unrelated category file does not fail a completed forget/update and keeps heat", async (t) => {
  const w = await setup(t, { "memory/g.md": "- hot fact\n- other hot fact\n", "memory/other.md": "- something\n" });
  const hot = factIdOf("hot fact");
  const otherHot = factIdOf("other hot fact");
  recordFactUsage(w.ctx.db, `fact:${hot}`, "memory/g.md", "search");
  recordFactUsage(w.ctx.db, `fact:${otherHot}`, "memory/g.md", "search");
  const locked = w.abs("memory/other.md");
  const orig = fs.readFileSync;
  const patchable = fs as { readFileSync: unknown };
  patchable.readFileSync = (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === locked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return (orig as (...a: unknown[]) => unknown).call(fs, p, ...rest);
  };
  let f: Record<string, unknown>;
  let u: Record<string, unknown>;
  try {
    f = await forgetFact(w.ctx, { fact: "hot fact", category: "g" });
    u = await updateFact(w.ctx, { old_fact: "other hot fact", new_fact: "other hot fact v2", category: "g" });
  } finally {
    patchable.readFileSync = orig;
  }
  assert.equal(f.removed, true);
  assert.equal(u.updated, true);
  const keys = (w.ctx.db.prepare(`SELECT fact_key FROM fact_usage ORDER BY fact_key`).all() as Array<{ fact_key: string }>).map((x) => x.fact_key);
  assert.deepEqual(keys.sort(), [`fact:${hot}`, `fact:${otherHot}`, `fact:${u.factId}`].sort());
});
// ---------------------------------------------------------------------------
// Review round 3: mutation serialization
// ---------------------------------------------------------------------------

test("queued forget and write sharing a generated evidence file never both succeed with the file gone", async (t) => {
  const w = await setup(t, { "memory/g.md": `- last pointer [ref:${GEN}]\n`, [GEN]: "body" });
  const enqueue = createMutationQueue();
  const [forgot, wrote] = await Promise.allSettled([
    enqueue(() => forgetFact(w.ctx, { fact: "last pointer" })),
    enqueue(() => writeFact(w.ctx, { fact: "Another pointer to the shared doc", evidence_ref: GEN })),
  ]);
  assert.equal(forgot.status, "fulfilled");
  assert.deepEqual((forgot as PromiseFulfilledResult<Record<string, unknown>>).value.deletedEvidence, [GEN]);
  assert.equal(wrote.status, "rejected");
  assert.match(String((wrote as PromiseRejectedResult).reason), /evidence_ref not found/);
  assert.equal(w.exists(GEN), false);
  assert.ok(!w.read("memory/g.md").includes(GEN), "no fact points at missing evidence");

  // a rejected mutation does not block the queue
  const next = await enqueue(() => writeFact(w.ctx, { fact: "Queue keeps running after a failure" }));
  assert.equal(next.stored, true);
});

// ---------------------------------------------------------------------------
// hybrid scoring regressions (need sqlite-vec)
// ---------------------------------------------------------------------------

const DIMS = fakeVector(1).length;

/** Unit vector whose cosine similarity to the query vector vec(1) is `sim`. */
function vec(sim: number): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[0] = sim;
  v[1] = Math.sqrt(1 - sim * sim);
  return v;
}

/** Workspace with enough filler docs for real BM25 IDF; every chunk gets a vector (full coverage). */
async function hybridSetup(t: TestContext, files: Record<string, string>, sims: Record<string, number>) {
  const fillers: Record<string, string> = {};
  for (let i = 0; i < 30; i++) fillers[`memory/filler${i}.md`] = `- filler note ${i} about zebras\n`;
  const w = await setup(t, { ...fillers, ...files });
  if (!isVecAvailable(w.ctx.db)) return null;
  const insert = w.ctx.db.prepare(`INSERT INTO chunks_vec (id, embedding) VALUES (?, ?)`);
  for (const r of w.ctx.db.prepare(`SELECT id, path FROM chunks`).all() as Array<{ id: string; path: string }>) {
    insert.run(r.id, vectorToBuffer(vec(sims[r.path] ?? 0)));
  }
  w.ctx.embedFn = async () => vec(1);
  return w;
}

test("hybrid search applies minScore after the MEMORY.md boost", async (t) => {
  const w = await hybridSetup(t, {
    "MEMORY.md": "- quokka habitat note\n",
    "memory/target.md": "- vector neighbor note\n",
  }, { "memory/target.md": 1 });
  if (!w) { t.skip("sqlite-vec not available"); return; }
  // FTS-only MEMORY.md hit merges to 0.50, boosted to 0.65; the vector-only hit stays at 0.50.
  const results = await searchMemory(w.ctx.db, "quokka", { ftsWeight: 0.5, minScore: 0.55, embedFn: w.ctx.embedFn });
  assert.ok(results.some((r) => r.path === "MEMORY.md"), "boosted MEMORY.md hit must survive minScore");
});

test("hybrid dedup keeps min-max normalization: a related but distinct fact is stored", async (t) => {
  const w = await hybridSetup(t, {
    "memory/ops.md": "- Staging deployments require manual approval\n",
    "memory/near.md": "- Vector neighbor candidate\n",
  }, { "memory/ops.md": 0.6, "memory/near.md": 1 });
  if (!w) { t.skip("sqlite-vec not available"); return; }
  const r = await writeFact(w.ctx, { fact: "Production deployments require manual approval", category: "ops" });
  assert.equal(r.stored, true);
});
