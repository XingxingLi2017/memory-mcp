/**
 * Fact pointers and their lifecycle.
 *
 * A fact is one top-level "- " bullet (plus any indented continuation lines)
 * in a workspace category file (MEMORY.md, memory.md, memory/*.md). Evidence
 * is the canonical detail body in memory/evidence/*.md, linked by
 * [ref:memory/evidence/<name>.md] tags.
 */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { hashText, isCategoryFile, listMemoryFiles } from "./internal.js";
import { recordFactUsage } from "./db.js";
import { searchMemory, type EmbedFn } from "./search.js";

export type FactBlock = {
  /** 1-based first line (the bullet). */
  startLine: number;
  /** 1-based last line (last continuation line). */
  endLine: number;
  /** Exact block text, lines joined with "\n" (no CR). */
  raw: string;
  /** Fact text without ref tags, source and timestamp. */
  fact: string;
  factId: string;
  refs: string[];
  source?: string;
  createdAt?: number;
};

const BULLET_RE = /^- /;
const CONTINUATION_RE = /^[ \t]+\S/;
const REF_TAG_RE = /\s*\[ref:([^\]\s]+)\]/g;
const SOURCE_RE = /\s*_\(source:\s*([\s\S]*?)\)_/;
const TIMESTAMP_RE = /\s+—\s+(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*UTC|Z)?)?)\s*$/;
const GENERATED_EVIDENCE_RE = /^memory\/evidence\/[0-9a-f]{12}\.md$/i;
const EVIDENCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function normalizeFact(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

export function factIdOf(fact: string): string {
  return hashText(normalizeFact(fact)).slice(0, 12);
}

/** Parse one fact block ("- " bullet text, optionally with continuation lines). */
export function parseFactLine(text: string): Omit<FactBlock, "startLine" | "endLine"> {
  const raw = text.replace(/\r/g, "");
  let body = raw.replace(BULLET_RE, "");
  let createdAt: number | undefined;
  // Only the timestamp appended at the end of the bullet line is metadata
  const head = body.split("\n", 1)[0]!;
  const ts = head.match(TIMESTAMP_RE);
  if (ts) {
    body = head.slice(0, ts.index) + body.slice(head.length);
    const ms = Date.parse(ts[1]!.trim().replace(/ UTC$/, "Z").replace(" ", "T"));
    if (!Number.isNaN(ms)) createdAt = ms;
  }
  let source: string | undefined;
  const src = body.match(SOURCE_RE);
  if (src) {
    source = src[1]!.trim();
    body = body.replace(SOURCE_RE, "");
  }
  const refs: string[] = [];
  for (const m of body.matchAll(REF_TAG_RE)) {
    if (m[1]!.startsWith("memory/evidence/") && !refs.includes(m[1]!)) refs.push(m[1]!);
  }
  const fact = body.replace(REF_TAG_RE, "").trim();
  return { raw, fact, factId: factIdOf(fact), refs, source, createdAt };
}

/** Split file content into fact blocks (CRLF/LF safe). */
export function parseFactBlocks(content: string): FactBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: FactBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!BULLET_RE.test(lines[i]!)) continue;
    let j = i + 1;
    while (j < lines.length && CONTINUATION_RE.test(lines[j]!)) j++;
    blocks.push({ startLine: i + 1, endLine: j, ...parseFactLine(lines.slice(i, j).join("\n")) });
    i = j - 1;
  }
  return blocks;
}

export function isGeneratedEvidencePath(relPath: string): boolean {
  return GENERATED_EVIDENCE_RE.test(relPath);
}

/** Accept "memory/evidence/<name>.md" or "<name>"; throw on anything else. */
export function normalizeEvidenceRef(input: string): string {
  let name = input.trim().replace(/\\/g, "/");
  if (name.startsWith("memory/evidence/")) name = name.slice("memory/evidence/".length);
  if (name.endsWith(".md")) name = name.slice(0, -3);
  if (!EVIDENCE_NAME_RE.test(name) || name.includes("..")) {
    throw new Error(`invalid evidence_ref: ${input}`);
  }
  return `memory/evidence/${name}.md`;
}

const EVIDENCE_MENTION_RE = /memory\/evidence\/[a-z0-9._\/-]+/gi;

/** Evidence paths mentioned in text, file name case kept; deduped by caseKey, without traversal or selfRel. */
export function extractEvidenceMentions(text: string, selfRel?: string): string[] {
  const self = selfRel === undefined ? undefined : caseKey(selfRel);
  const found = new Map<string, string>();
  for (const m of text.matchAll(EVIDENCE_MENTION_RE)) {
    const rel = `memory/evidence/${m[0].slice("memory/evidence/".length).replace(/\.+$/, "")}`;
    const key = caseKey(rel);
    if (!rel.includes("..") && key !== self && !found.has(key)) found.set(key, rel);
  }
  return [...found.values()];
}

/**
 * Evidence mentions form a DAG: throw (before any write) when the new text of
 * targetRel mentions an evidence file whose mention chain leads back to it.
 */
function assertNoEvidenceCycle(workspaceDir: string, targetRel: string, addedText: string): void {
  const target = caseKey(targetRel);
  const visited = new Set<string>();
  const visit = (rel: string, trail: string[]): void => {
    if (visited.has(caseKey(rel))) return;
    visited.add(caseKey(rel));
    let text: string;
    try {
      text = fs.readFileSync(path.join(workspaceDir, rel), "utf-8");
    } catch (err) {
      // A missing or non-file mention has no outgoing edges; any other read failure fails closed.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return;
      throw err;
    }
    for (const next of extractEvidenceMentions(text, rel)) {
      if (caseKey(next) === target) {
        throw new Error(`evidence reference cycle detected: ${[targetRel, ...trail, rel, targetRel].join(" -> ")}`);
      }
      visit(next, [...trail, rel]);
    }
  };
  for (const rel of extractEvidenceMentions(addedText, targetRel)) visit(rel, []);
}

/** Groups (size >= 2) of workspace evidence files that mention each other in a cycle (Tarjan SCC), sorted. */
export function findEvidenceRefCycles(workspaceDir: string, contents: Map<string, MemoryText>): string[][] {
  // Same path identity as the write-time check: caseKey of the on-disk path; groups report on-disk paths.
  const nodes = new Map<string, { rel: string; text: string }>();
  for (const { abs, text } of contents.values()) {
    const rel = relOf(workspaceDir, abs);
    if (rel.startsWith("memory/evidence/")) nodes.set(caseKey(rel), { rel, text });
  }
  const edges = new Map([...nodes].map(([key, { rel, text }]) =>
    [key, extractEvidenceMentions(text, rel).map(caseKey).filter((k) => nodes.has(k))]));
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  const byName = (a: string, b: string) => a.localeCompare(b);
  const connect = (v: string): void => {
    const i = index.size;
    index.set(v, i);
    low.set(v, i);
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v)!) {
      if (!index.has(w)) connect(w);
      if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, low.get(w)!));
    }
    if (low.get(v) !== i) return;
    const group: string[] = [];
    let w: string;
    do { w = stack.pop()!; onStack.delete(w); group.push(nodes.get(w)!.rel); } while (w !== v);
    if (group.length > 1) groups.push(group.sort(byName));
  };
  for (const v of edges.keys()) if (!index.has(v)) connect(v);
  return groups.sort((a, b) => byName(a[0]!, b[0]!));
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Path identity key: case-insensitive on Windows. */
function caseKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function evKey(relPath: string): string { return `ev:${caseKey(relPath)}`; }

/** A memory file's on-disk path, raw text, and lowercased text (for case-insensitive ref counting). */
export type MemoryText = { abs: string; text: string; lower: string };

/** Every memory file keyed by caseKey of its path, plus the files that could not be read. */
async function readAllMemoryFiles(
  workspaceDir: string,
  extraDirs?: string[],
): Promise<{ contents: Map<string, MemoryText>; unreadable: string[] }> {
  const contents = new Map<string, MemoryText>();
  const unreadable: string[] = [];
  const onError = (_err: unknown, p: string) => { unreadable.push(p); };
  for (const f of await listMemoryFiles(workspaceDir, extraDirs, { onError })) {
    try {
      const abs = path.resolve(f);
      const text = fs.readFileSync(f, "utf-8");
      contents.set(caseKey(abs), { abs, text, lower: text.toLowerCase() });
    } catch { unreadable.push(f); }
  }
  return { contents, unreadable };
}

function countRefsIn(contents: Map<string, MemoryText>, workspaceDir: string, relEvidencePath: string): number {
  const self = caseKey(path.resolve(workspaceDir, relEvidencePath));
  const needle = relEvidencePath.toLowerCase();
  let count = 0;
  for (const [key, { lower }] of contents) {
    if (key !== self) count += countOccurrences(lower, needle);
  }
  return count;
}

/** Count mentions of an evidence path in every memory file except the evidence file itself. */
export async function countEvidenceReferences(
  workspaceDir: string,
  extraDirs: string[] | undefined,
  relEvidencePath: string,
): Promise<number> {
  return countRefsIn((await readAllMemoryFiles(workspaceDir, extraDirs)).contents, workspaceDir, relEvidencePath);
}

export function computeHeatScore(searchHits: number, getHits: number, lastHitAt: number | null, now: number): number {
  if (searchHits === 0 && getHits === 0) return 0;
  const days = lastHitAt ? Math.max(0, now - lastHitAt) / 86_400_000 : 0;
  return (searchHits + 3 * getHits) * Math.pow(0.5, days / 30);
}

// ---------------------------------------------------------------------------
// Lifecycle (shared by the MCP server and tests)
// ---------------------------------------------------------------------------

export type MemoryContext = {
  db: Database.Database;
  workspaceDir: string;
  extraDirs?: string[];
  embedFn?: EmbedFn;
};

/**
 * Run mutations one at a time within this process, so an evidence reference
 * scan never races a write that attaches a new reference. A failed run does
 * not block later ones.
 */
export function createMutationQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

export type EvidenceMode = "create" | "append" | "replace";

type Candidate = { factId: string; path: string; line: number; fact: string; score?: number };
type Located = { abs: string; rel: string; block: FactBlock };
type Resolution = { target: Located } | { reason: string; candidates?: Candidate[] };

function categorySlug(category: string): string {
  return category.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
}

function relOf(workspaceDir: string, abs: string): string {
  return path.relative(workspaceDir, abs).replace(/\\/g, "/");
}

/** Category files in scope: explicit path, one category, or all workspace category files. */
function scopeFiles(workspaceDir: string, category?: string, relPath?: string): string[] {
  let rels: string[];
  if (relPath) rels = [relPath.replace(/\\/g, "/")];
  else if (category) rels = [`memory/${categorySlug(category)}.md`];
  else {
    rels = ["MEMORY.md", "memory.md"];
    try {
      for (const f of fs.readdirSync(path.join(workspaceDir, "memory"))) rels.push(`memory/${f}`);
    } catch {}
  }
  // Dedupe by real path (MEMORY.md and memory.md are one file on Windows)
  const seen = new Set<string>();
  return rels
    .filter((r) => isCategoryFile(r) && fs.existsSync(path.join(workspaceDir, r)))
    .map((r) => path.join(workspaceDir, r))
    .filter((abs) => {
      let key = abs;
      try { key = fs.realpathSync.native(abs); } catch {}
      key = caseKey(key);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** True when any workspace category file still holds a fact with this id (or cannot be checked). */
function factIdInWorkspace(workspaceDir: string, factId: string): boolean {
  return scopeFiles(workspaceDir).some((abs) => {
    try {
      return parseFactBlocks(fs.readFileSync(abs, "utf-8")).some((b) => b.factId === factId);
    } catch {
      return true; // keep usage rather than fail a mutation that already succeeded
    }
  });
}

function toCandidate(t: Located): Candidate {
  return { factId: t.block.factId, path: t.rel, line: t.block.startLine, fact: t.block.fact };
}

async function resolveTarget(
  ctx: MemoryContext,
  q: { fact_id?: string; fact?: string; category?: string; path?: string },
): Promise<Resolution> {
  if (q.category && q.path && caseKey(`memory/${categorySlug(q.category)}.md`) !== caseKey(q.path.replace(/\\/g, "/"))) {
    return { reason: "conflicting_scope" };
  }
  const files = scopeFiles(ctx.workspaceDir, q.category, q.path);
  const all: Located[] = files.flatMap((abs) =>
    parseFactBlocks(fs.readFileSync(abs, "utf-8")).map((block) => ({ abs, rel: relOf(ctx.workspaceDir, abs), block })),
  );
  let matches: Located[];
  if (q.fact_id) {
    matches = all.filter((t) => t.block.factId === q.fact_id);
    if (matches.length === 0) return { reason: "not_found" };
  } else {
    const query = normalizeFact(q.fact ?? "");
    matches = all.filter((t) => normalizeFact(t.block.fact) === query);
    if (matches.length === 0) {
      // Never mutate on a partial match: substring hits first, then semantic hits, as candidates only.
      const candidates = query.length >= 8 || query.split(" ").length >= 2
        ? all.filter((t) => normalizeFact(t.block.fact).includes(query)).map(toCandidate)
        : [];
      const seen = new Set(candidates.map((c) => `${c.path}:${c.factId}`));
      const scope = new Set(files.map((f) => relOf(ctx.workspaceDir, f)));
      const hits = await searchMemory(ctx.db, q.fact ?? "", { maxResults: 5, minScore: 0.3, embedFn: ctx.embedFn });
      for (const h of hits) {
        const key = `${h.path}:${h.factId}`;
        if (!h.factId || !scope.has(h.path) || seen.has(key)) continue;
        seen.add(key);
        candidates.push({ factId: h.factId, path: h.path, line: h.startLine, fact: h.snippet, score: h.score });
      }
      return { reason: "no_exact_match", candidates };
    }
  }
  if (matches.length > 1) return { reason: "ambiguous", candidates: matches.map(toCandidate) };
  return { target: matches[0]! };
}

function detectEol(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Re-read the file, require exactly one block identical to the resolved one,
 * then replace it (or delete it when replacement is null) preserving EOL.
 */
function spliceBlock(target: Located, replacement: string | null, beforeWrite?: () => void): number | null {
  const content = fs.readFileSync(target.abs, "utf-8");
  const fresh = parseFactBlocks(content).filter((b) => b.raw === target.block.raw);
  if (fresh.length !== 1) return null;
  const b = fresh[0]!;
  const lines = content.split(/\r?\n/);
  lines.splice(b.startLine - 1, b.endLine - b.startLine + 1, ...(replacement === null ? [] : replacement.split("\n")));
  beforeWrite?.();
  fs.writeFileSync(target.abs, lines.join(detectEol(content)), "utf-8");
  return b.startLine;
}

/**
 * Validate evidence args and return the ref to attach plus a deferred writer.
 * Throws (before any write) when the request must fail closed.
 */
function planEvidence(
  workspaceDir: string,
  fact: string,
  evidence?: string,
  evidenceRef?: string,
  mode?: EvidenceMode,
): { ref?: string; write: () => void } {
  const body = evidence?.trim() ? evidence : undefined;
  if (!body && !evidenceRef) return { write: () => {} };
  const rel = evidenceRef ? normalizeEvidenceRef(evidenceRef) : `memory/evidence/${factIdOf(fact)}.md`;
  const abs = path.join(workspaceDir, rel);
  const exists = fs.existsSync(abs);
  if (!body) {
    if (!exists) throw new Error(`evidence_ref not found: ${rel}`);
    return { ref: rel, write: () => {} };
  }
  const effective = mode ?? "create";
  if (effective === "create" && exists) throw new Error(`evidence already exists: ${rel} (use evidence_mode "append" or "replace")`);
  if (effective === "append" && !exists) throw new Error(`evidence not found for append: ${rel}`);
  const text = body.endsWith("\n") ? body : body + "\n";
  const content = effective === "append" || evidenceRef ? text : `# Evidence for: ${fact}\n\n${text}`;
  assertNoEvidenceCycle(workspaceDir, rel, content);
  if (effective === "append") {
    return {
      ref: rel,
      write: () => {
        const existing = fs.readFileSync(abs, "utf-8");
        const eol = detectEol(existing);
        const sep = existing.endsWith("\n") ? eol : eol + eol;
        fs.appendFileSync(abs, sep + text, "utf-8");
      },
    };
  }
  return {
    ref: rel,
    write: () => {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      try {
        // Only an explicit replace may overwrite; create is exclusive even under a race.
        fs.writeFileSync(abs, content, {
          encoding: "utf-8",
          flag: effective === "replace" ? "w" : "wx",
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        throw new Error(`evidence already exists: ${rel} (use evidence_mode "append" or "replace")`);
      }
    },
  };
}

/** Fact lines are single-line bullets: collapse embedded newlines so they round-trip. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function formatEntry(fact: string, refs: string[], source?: string): string {
  const timestamp = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  let entry = `- ${fact}${refs.map((r) => ` [ref:${r}]`).join("")}`;
  if (source) entry += ` _(source: ${source})_`;
  return `${entry} — ${timestamp}`;
}

type EvidenceCleanup = {
  deletedEvidence: string[];
  retainedEvidence: Array<{
    path: string;
    reason: "still_referenced" | "named_evidence_orphaned" | "unverified_unreadable" | "delete_failed";
    refCount: number;
    error?: string;
  }>;
};

/** Run after the category file is written: delete evidence no longer referenced anywhere. */
async function cleanupEvidence(
  ctx: MemoryContext,
  removedRefs: string[],
  deleteOrphanEvidence?: boolean,
): Promise<EvidenceCleanup> {
  const result: EvidenceCleanup = { deletedEvidence: [], retainedEvidence: [] };
  if (removedRefs.length === 0) return result;
  const { contents, unreadable } = await readAllMemoryFiles(ctx.workspaceDir, ctx.extraDirs);
  for (const ref of removedRefs) {
    const refCount = countRefsIn(contents, ctx.workspaceDir, ref);
    if (refCount > 0) {
      result.retainedEvidence.push({ path: ref, reason: "still_referenced", refCount });
    } else if (unreadable.length > 0) {
      // An unreadable file might still reference it: only delete when provably unreferenced.
      result.retainedEvidence.push({ path: ref, reason: "unverified_unreadable", refCount: 0 });
    } else if (isGeneratedEvidencePath(ref) || deleteOrphanEvidence) {
      try {
        fs.unlinkSync(path.join(ctx.workspaceDir, ref));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          result.retainedEvidence.push({ path: ref, reason: "delete_failed", refCount: 0, error: String((err as Error).message) });
          continue;
        }
      }
      ctx.db.prepare(`DELETE FROM fact_usage WHERE fact_key = ?`).run(evKey(ref));
      result.deletedEvidence.push(ref);
    } else {
      result.retainedEvidence.push({ path: ref, reason: "named_evidence_orphaned", refCount: 0 });
    }
  }
  return result;
}

export type WriteArgs = {
  fact: string;
  category?: string;
  source?: string;
  evidence?: string;
  evidence_ref?: string;
  evidence_mode?: EvidenceMode;
};

/** Extract content words for overlap comparison (strips punctuation). */
function contentWords(text: string): Set<string> {
  return new Set(
    text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff\s-]/g, " ").replace(/\s+/g, " ").trim()
      .split(" ").filter((w) => w.length > 1),
  );
}

export async function writeFact(ctx: MemoryContext, args: WriteArgs): Promise<Record<string, unknown>> {
  const fact = oneLine(args.fact);
  const cat = categorySlug(args.category ?? "general");
  const rel = `memory/${cat}.md`;
  const abs = path.join(ctx.workspaceDir, rel);
  const factId = factIdOf(fact);
  const isDuplicate = () =>
    fs.existsSync(abs) && parseFactBlocks(fs.readFileSync(abs, "utf-8")).some((b) => b.factId === factId);

  if (isDuplicate()) return { stored: false, reason: "duplicate", path: rel, factId };

  const similar = await searchMemory(ctx.db, fact, { maxResults: 3, minScore: 0.3, embedFn: ctx.embedFn });
  const queryWords = contentWords(fact);
  for (const hit of similar) {
    if (hit.source !== "memory" || hit.score <= 0.6) continue;
    for (const line of hit.snippet.split("\n")) {
      const lineWords = contentWords(line);
      if (lineWords.size < 2) continue;
      const overlap = [...queryWords].filter((w) => lineWords.has(w)).length;
      if (overlap / Math.min(queryWords.size, lineWords.size) > 0.5) {
        return { stored: false, reason: "semantic_duplicate", similarEntry: line.trim(), path: hit.path, factId: hit.factId };
      }
    }
  }

  // The file may have changed during the async search: re-check from disk.
  if (isDuplicate()) return { stored: false, reason: "duplicate", path: rel, factId };
  const ev = planEvidence(ctx.workspaceDir, fact, args.evidence, args.evidence_ref, args.evidence_mode);
  const refs = ev.ref ? [ev.ref] : [];
  const entry = formatEntry(fact, refs, args.source && oneLine(args.source));
  ev.write();

  let line = 3;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  try {
    // Exclusive create so a concurrent first write is appended to, never clobbered.
    fs.writeFileSync(abs, `# ${cat.charAt(0).toUpperCase() + cat.slice(1)}\n\n${entry}\n`, { encoding: "utf-8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existing = fs.readFileSync(abs, "utf-8");
    const eol = detectEol(existing);
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? eol : "";
    line = (existing + prefix).split(/\r?\n/).length;
    fs.appendFileSync(abs, prefix + entry + eol, "utf-8");
  }
  return { stored: true, path: rel, line, factId, fact, refs, ...(ev.ref && args.evidence?.trim() ? { evidencePath: ev.ref } : {}) };
}

export type ForgetArgs = { fact_id?: string; fact?: string; category?: string; path?: string; delete_orphan_evidence?: boolean };

export async function forgetFact(ctx: MemoryContext, args: ForgetArgs): Promise<Record<string, unknown>> {
  if (!args.fact_id && !args.fact?.trim()) return { removed: false, reason: "fact_id or fact is required" };
  const r = await resolveTarget(ctx, args);
  if (!("target" in r)) return { removed: false, ...r };
  const { target } = r;
  const line = spliceBlock(target, null);
  if (line === null) return { removed: false, reason: "concurrent_modification" };
  if (!factIdInWorkspace(ctx.workspaceDir, target.block.factId)) {
    ctx.db.prepare(`DELETE FROM fact_usage WHERE fact_key = ?`).run(`fact:${target.block.factId}`);
  }
  const cleanup = await cleanupEvidence(ctx, target.block.refs, args.delete_orphan_evidence);
  return { removed: true, path: target.rel, line, factId: target.block.factId, removedContent: target.block.raw, ...cleanup };
}

export type UpdateArgs = {
  fact_id?: string;
  old_fact?: string;
  new_fact: string;
  category?: string;
  path?: string;
  source?: string;
  evidence?: string;
  evidence_ref?: string;
  evidence_mode?: EvidenceMode;
  delete_orphan_evidence?: boolean;
};

export async function updateFact(ctx: MemoryContext, args: UpdateArgs): Promise<Record<string, unknown>> {
  if (!args.fact_id && !args.old_fact?.trim()) return { updated: false, reason: "fact_id or old_fact is required" };
  const r = await resolveTarget(ctx, { fact_id: args.fact_id, fact: args.old_fact, category: args.category, path: args.path });
  if (!("target" in r)) return { updated: false, ...r };
  const old = r.target.block;
  const newFact = oneLine(args.new_fact);
  const ev = planEvidence(ctx.workspaceDir, newFact, args.evidence, args.evidence_ref, args.evidence_mode);
  const refs = ev.ref ? [ev.ref] : old.refs;
  const entry = formatEntry(newFact, refs, args.source ? oneLine(args.source) : old.source);
  const line = spliceBlock(r.target, entry, ev.write);
  if (line === null) return { updated: false, reason: "concurrent_modification" };
  const factId = factIdOf(newFact);
  if (factId !== old.factId) {
    carryUsage(ctx.db, old.factId, factId, r.target.rel, factIdInWorkspace(ctx.workspaceDir, old.factId));
  }
  const cleanup = await cleanupEvidence(ctx, old.refs.filter((x) => !refs.includes(x)), args.delete_orphan_evidence);
  return {
    updated: true, path: r.target.rel, line, factId, old: old.raw, new: entry, refs,
    ...(ev.ref && args.evidence?.trim() ? { evidencePath: ev.ref } : {}),
    ...cleanup,
  };
}

/**
 * Carry the heat of a refined fact to its new id, merging with any existing row.
 * The old row is kept while another fact still has the old id.
 */
function carryUsage(db: Database.Database, oldId: string, newId: string, relPath: string, keepOld: boolean): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO fact_usage (fact_key, path, search_hits, get_hits, first_seen_at, last_hit_at)
       SELECT ?, ?, search_hits, get_hits, first_seen_at, last_hit_at FROM fact_usage WHERE fact_key = ?
       ON CONFLICT(fact_key) DO UPDATE SET
         path = excluded.path,
         search_hits = search_hits + excluded.search_hits,
         get_hits = get_hits + excluded.get_hits,
         first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
         last_hit_at = MAX(COALESCE(last_hit_at, excluded.last_hit_at), COALESCE(excluded.last_hit_at, last_hit_at))`,
    ).run(`fact:${newId}`, relPath, `fact:${oldId}`);
    if (!keepOld) db.prepare(`DELETE FROM fact_usage WHERE fact_key = ?`).run(`fact:${oldId}`);
  })();
}

/** Record a memory_get read of an evidence file. */
export function recordEvidenceGet(db: Database.Database, relPath: string): void {
  if (relPath.startsWith("memory/evidence/")) recordFactUsage(db, evKey(relPath), relPath, "get");
}

// ---------------------------------------------------------------------------
// Heat report (read-only)
// ---------------------------------------------------------------------------

export type HeatArgs = { mode?: "cold" | "hot" | "summary"; category?: string; minAgeDays?: number; limit?: number };

type UsageRow = { fact_key: string; search_hits: number; get_hits: number; first_seen_at: number; last_hit_at: number | null };

export async function factHeat(ctx: MemoryContext, args: HeatArgs, now = Date.now()): Promise<Record<string, unknown>> {
  const usage = new Map(
    (ctx.db.prepare(`SELECT fact_key, search_hits, get_hits, first_seen_at, last_hit_at FROM fact_usage`).all() as UsageRow[])
      .map((u) => [u.fact_key, u]),
  );
  const files = scopeFiles(ctx.workspaceDir, args.category);
  const facts = files.flatMap((abs) => {
    const mtime = fs.statSync(abs).mtimeMs;
    const rel = relOf(ctx.workspaceDir, abs);
    return parseFactBlocks(fs.readFileSync(abs, "utf-8")).map((b) => {
      const u = usage.get(`fact:${b.factId}`);
      const evRows = b.refs.map((ref) => usage.get(evKey(ref))).filter((x): x is UsageRow => !!x);
      const getHits = evRows.reduce((s, x) => s + x.get_hits, 0);
      const searchHits = u?.search_hits ?? 0;
      const lastHitAt = Math.max(u?.last_hit_at ?? 0, ...evRows.map((x) => x.last_hit_at ?? 0)) || null;
      const born = b.createdAt ?? u?.first_seen_at ?? mtime;
      return {
        factId: b.factId, path: rel, line: b.startLine, fact: b.fact, refs: b.refs,
        searchHits, getHits,
        lastHitAt: lastHitAt ? new Date(lastHitAt).toISOString() : null,
        ageDays: Math.round(((now - born) / 86_400_000) * 10) / 10,
        heatScore: Math.round(computeHeatScore(searchHits, getHits, lastHitAt, now) * 1e4) / 1e4,
      };
    });
  });

  const mode = args.mode ?? "cold";
  if (mode === "summary") {
    const evidenceDir = path.join(ctx.workspaceDir, "memory", "evidence");
    const evidenceFiles = fs.existsSync(evidenceDir)
      ? fs.readdirSync(evidenceDir).filter((f) => f.endsWith(".md")).map((f) => `memory/evidence/${f}`)
      : [];
    const { contents, unreadable } = await readAllMemoryFiles(ctx.workspaceDir, ctx.extraDirs);
    const size = (rel: string) => fs.statSync(path.join(ctx.workspaceDir, rel)).size;
    return {
      totalFacts: facts.length,
      categoryFiles: files.length,
      neverHitFacts: facts.filter((f) => f.searchHits + f.getHits === 0).length,
      memoryBytes: files.reduce((s, f) => s + fs.statSync(f).size, 0) + evidenceFiles.reduce((s, f) => s + size(f), 0),
      // Same rule as cleanup: orphans are only reported from a complete scan
      ...(unreadable.length > 0
        ? { orphanEvidence: null, orphanEvidenceUnverified: true, unreadablePaths: unreadable, refCycles: null }
        : {
          orphanEvidence: evidenceFiles.filter((f) => countRefsIn(contents, ctx.workspaceDir, f) === 0),
          refCycles: findEvidenceRefCycles(ctx.workspaceDir, contents),
        }),
      danglingRefs: facts.flatMap((f) =>
        f.refs.filter((ref) => !fs.existsSync(path.join(ctx.workspaceDir, ref))).map((ref) => ({ path: f.path, line: f.line, ref })),
      ),
    };
  }
  const limit = Math.min(100, Math.max(1, args.limit ?? 20));
  const ranked = mode === "hot"
    ? facts.sort((a, b) => b.heatScore - a.heatScore)
    : facts
      .filter((f) => f.ageDays >= (args.minAgeDays ?? 30))
      .sort((a, b) => a.heatScore - b.heatScore || b.ageDays - a.ageDays);
  return { mode, count: Math.min(limit, ranked.length), facts: ranked.slice(0, limit) };
}
