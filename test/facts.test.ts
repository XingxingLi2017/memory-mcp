import test from "node:test";
import assert from "node:assert/strict";
import {
  parseFactBlocks,
  parseFactLine,
  factIdOf,
  isGeneratedEvidencePath,
  normalizeEvidenceRef,
  computeHeatScore,
  extractEvidenceMentions,
} from "../src/facts.js";
import { chunkFile } from "../src/internal.js";

test("extractEvidenceMentions keeps file name case, dedups, trims trailing dots, skips traversal and self", () => {
  const text = "See Memory/Evidence/Design.md. and [ref:memory/evidence/sub/b.md], memory/evidence/sub/b.md again, " +
    "memory/evidence/../../outside.md and memory/evidence/self.md";
  assert.deepEqual(extractEvidenceMentions(text, "memory/evidence/self.md"), ["memory/evidence/Design.md", "memory/evidence/sub/b.md"]);
  assert.deepEqual(extractEvidenceMentions("no evidence paths here"), []);
});

const DOC = [
  "# Workflow",
  "",
  "- Use pnpm for builds [ref:memory/evidence/abcdef012345.md] [ref:memory/evidence/design.md] _(source: user said)_ — 2026-01-02 03:04:05 UTC",
  "  continuation detail line",
  "- Second fact without metadata",
  "Paragraph text",
  "",
].join("\n");

test("parseFactBlocks extracts fact, all refs, source, timestamp and continuation lines", () => {
  const blocks = parseFactBlocks(DOC);
  assert.equal(blocks.length, 2);
  const [a, b] = blocks;
  assert.equal(a!.startLine, 3);
  assert.equal(a!.endLine, 4);
  assert.equal(a!.fact, "Use pnpm for builds\n  continuation detail line");
  assert.deepEqual(a!.refs, ["memory/evidence/abcdef012345.md", "memory/evidence/design.md"]);
  assert.equal(a!.source, "user said");
  assert.equal(a!.createdAt, Date.parse("2026-01-02T03:04:05Z"));
  assert.equal(b!.startLine, 5);
  assert.equal(b!.fact, "Second fact without metadata");
  assert.deepEqual(b!.refs, []);
  assert.equal(b!.createdAt, undefined);
});

test("parseFactBlocks is CRLF/LF safe and factId is stable and normalized", () => {
  const lf = parseFactBlocks(DOC);
  const crlf = parseFactBlocks(DOC.replace(/\n/g, "\r\n"));
  assert.deepEqual(crlf.map((b) => [b.factId, b.raw, b.startLine, b.endLine]), lf.map((b) => [b.factId, b.raw, b.startLine, b.endLine]));
  assert.equal(lf[1]!.factId, factIdOf("second   FACT without metadata"));
  assert.match(lf[1]!.factId, /^[0-9a-f]{12}$/);
  // metadata does not change identity
  assert.equal(parseFactLine("- Second fact without metadata — 2026-01-01").factId, lf[1]!.factId);
});

test("evidence path helpers", () => {
  assert.ok(isGeneratedEvidencePath("memory/evidence/abcdef012345.md"));
  assert.ok(!isGeneratedEvidencePath("memory/evidence/design.md"));
  assert.ok(!isGeneratedEvidencePath("memory/evidence/abcdef0123456.md"));
  assert.equal(normalizeEvidenceRef("design-doc"), "memory/evidence/design-doc.md");
  assert.equal(normalizeEvidenceRef("memory/evidence/design-doc.md"), "memory/evidence/design-doc.md");
  assert.equal(normalizeEvidenceRef("memory\\evidence\\design-doc.md"), "memory/evidence/design-doc.md");
  for (const bad of ["../secret", "memory/evidence/../x", "a/b", "", "memory/evidence/.hidden"]) {
    assert.throws(() => normalizeEvidenceRef(bad), /invalid evidence_ref/, bad);
  }
});

test("computeHeatScore weights gets 3x and halves every 30 days", () => {
  const now = Date.parse("2026-03-01T00:00:00Z");
  assert.equal(computeHeatScore(0, 0, null, now), 0);
  assert.equal(computeHeatScore(2, 1, now, now), 5);
  assert.equal(computeHeatScore(2, 1, now - 30 * 86_400_000, now), 2.5);
});

test("chunkFile: one chunk per fact in workspace category files only", () => {
  const facts = chunkFile(DOC, "memory/workflow.md", 512);
  assert.deepEqual(facts.map((c) => [c.startLine, c.endLine]), [[1, 2], [3, 4], [5, 5], [6, 7]]);
  assert.ok(facts[1]!.text.startsWith("- Use pnpm"));
  assert.equal(chunkFile(DOC, "MEMORY.md", 512).length, 4);
  // evidence, nested dirs and extra dirs keep normal markdown chunking
  for (const p of ["memory/evidence/abcdef012345.md", "memory/sub/x.md", "extra:vault/notes.md"]) {
    assert.equal(chunkFile(DOC, p, 512).length, 1, p);
  }
});

test("chunkFile: oversized single fact falls back to character splitting", () => {
  const long = "- " + "word ".repeat(300);
  const chunks = chunkFile(long, "memory/big.md", 64);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.startLine === 1 && c.endLine === 1));
});
