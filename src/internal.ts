import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { SessionDirConfig } from "./config.js";
import { parseFactLine } from "./facts.js";

/**
 * Build unique aliases for extra directories.
 * Uses basename when unique; appends parent segments to disambiguate collisions.
 * E.g. ["/a/vault", "/b/vault"] → { "/a/vault": "a-vault", "/b/vault": "b-vault" }
 */
export function buildExtraDirAliases(dirs: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (dirs.length === 0) return result;

  // Start with basenames
  const aliases = dirs.map((d) => ({ dir: d, segments: [path.basename(d)] }));

  // Resolve collisions by prepending parent segments
  for (let depth = 0; depth < 10; depth++) {
    const seen = new Map<string, number[]>();
    for (let i = 0; i < aliases.length; i++) {
      const key = aliases[i]!.segments.join("-");
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key)!.push(i);
    }
    let hasCollision = false;
    for (const [, indices] of seen) {
      if (indices.length <= 1) continue;
      hasCollision = true;
      for (const idx of indices) {
        const entry = aliases[idx]!;
        const parts = entry.dir.split(path.sep).filter(Boolean);
        const currentDepth = entry.segments.length;
        if (currentDepth < parts.length) {
          entry.segments.unshift(parts[parts.length - currentDepth - 1]!);
        }
      }
    }
    if (!hasCollision) break;
  }

  // Disambiguate any remaining collisions with numeric suffixes
  const finalSeen = new Map<string, number>();
  for (const entry of aliases) {
    const base = entry.segments.join("-");
    const count = finalSeen.get(base) ?? 0;
    finalSeen.set(base, count + 1);
    result.set(entry.dir, count === 0 ? base : `${base}-${count}`);
  }
  return result;
}

/** File extensions indexed by the memory system. */
export const MEMORY_EXTENSIONS = new Set([".md", ".txt", ".json", ".jsonl", ".yaml", ".yml"]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i === -1 ? "" : name.slice(i).toLowerCase();
}

/** Lightweight stat-only file info for fast change detection. */
export type FileStatEntry = {
  /** Relative path from workspace root */
  path: string;
  absPath: string;
  mtimeMs: number;
  size: number;
};

export type MemoryFileEntry = FileStatEntry & {
  hash: string;
  /** File content (cached from initial read) */
  content: string;
};

export type MemoryChunk = {
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
  /** Set on every chunk of a fact, parsed from the full fact text (survives oversized splits). */
  factId?: string;
  factRefs?: string[];
};

export function hashText(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/**
 * Discover all .md files in MEMORY.md, memory.md, and memory/ directory.
 * Missing paths are normal; any other stat/readdir failure is passed to onError
 * so callers that need a complete scan can tell "empty" from "not scanned".
 */
export async function listMemoryFiles(
  workspaceDir: string,
  extraDirs?: string[],
  opts?: { onError?: (err: unknown, path: string) => void },
): Promise<string[]> {
  const result: string[] = [];
  const skippedSymlinks: string[] = [];
  const report = (err: unknown, p: string) => {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") opts?.onError?.(err, p);
  };

  // Check top-level memory files
  for (const name of ["MEMORY.md", "memory.md", "MEMORY.txt", "memory.txt"]) {
    const p = path.join(workspaceDir, name);
    try {
      const stat = await fs.lstat(p);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        result.push(p);
      } else if (stat.isSymbolicLink()) {
        skippedSymlinks.push(p);
      }
    } catch (err) { report(err, p); }
  }

  // Walk memory/ directory
  const memoryDir = path.join(workspaceDir, "memory");
  try {
    const stat = await fs.lstat(memoryDir);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      await walkDir(memoryDir, result, skippedSymlinks);
    }
  } catch (err) { report(err, memoryDir); }

  // Walk extra directories (e.g. Obsidian vault)
  if (extraDirs) {
    for (const dir of extraDirs) {
      try {
        const stat = await fs.lstat(dir);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          await walkDir(dir, result, skippedSymlinks);
        }
      } catch (err) { report(err, dir); }
    }
  }

  if (skippedSymlinks.length > 0) {
    console.error(`[memory-mcp] Skipped ${skippedSymlinks.length} symlink(s): ${skippedSymlinks.join(", ")}`);
  }

  // Dedupe by realpath
  if (result.length <= 1) return result;
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const entry of result) {
    let key = entry;
    try { key = await fs.realpath(entry); } catch {}
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(entry);
    }
  }
  return deduped;
}

async function walkDir(dir: string, files: string[], skippedSymlinks?: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      skippedSymlinks?.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      await walkDir(full, files, skippedSymlinks);
    } else if (entry.isFile() && MEMORY_EXTENSIONS.has(extOf(entry.name))) {
      files.push(full);
    }
  }
}

/**
 * Lightweight stat-only entry — no file read, no hash.
 * Used for fast mtime+size change detection against the DB.
 */
export async function statFileEntry(
  absPath: string,
  workspaceDir: string,
  extraDirAliases?: Map<string, string>,
): Promise<FileStatEntry> {
  const stat = await fs.stat(absPath);
  let relPath = path.relative(workspaceDir, absPath).replace(/\\/g, "/");
  if (extraDirAliases && relPath.startsWith("..")) {
    for (const [dir, alias] of extraDirAliases) {
      const rel = path.relative(dir, absPath).replace(/\\/g, "/");
      if (!rel.startsWith("..")) {
        relPath = `extra:${alias}/${rel}`;
        break;
      }
    }
  }
  return { path: relPath, absPath, mtimeMs: stat.mtimeMs, size: stat.size };
}

export async function buildFileEntry(
  absPath: string,
  workspaceDir: string,
  extraDirAliases?: Map<string, string>,
): Promise<MemoryFileEntry> {
  const stat = await fs.stat(absPath);
  const content = await fs.readFile(absPath, "utf-8");
  // For files under extraDirs, compute path relative to their own root with alias prefix
  let relPath = path.relative(workspaceDir, absPath).replace(/\\/g, "/");
  if (extraDirAliases && relPath.startsWith("..")) {
    for (const [dir, alias] of extraDirAliases) {
      const rel = path.relative(dir, absPath).replace(/\\/g, "/");
      if (!rel.startsWith("..")) {
        relPath = `extra:${alias}/${rel}`;
        break;
      }
    }
  }
  return {
    path: relPath,
    absPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    hash: hashText(content),
    content,
  };
}

const DEFAULT_MAX_CHUNK_CHARS = 512 * 4; // Same as markdown default

/** Workspace category files hold one fact per top-level "- " bullet. */
export function isCategoryFile(relPath: string): boolean {
  return relPath === "MEMORY.md" || relPath === "memory.md" || /^memory\/[^/]+\.md$/.test(relPath);
}

/**
 * Chunk a category file so each fact (bullet + indented continuation lines)
 * is its own chunk. Non-bullet runs and oversized facts use chunkMarkdown.
 */
function chunkFacts(content: string, opts?: { tokens: number; overlap: number }): MemoryChunk[] {
  const lines = content.split("\n");
  const maxChars = (opts?.tokens ?? 512) * 4;
  const out: MemoryChunk[] = [];
  const emit = (from: number, to: number, isFact: boolean) => {
    const text = lines.slice(from, to).join("\n");
    if (!text.trim()) return;
    const sub = isFact && text.length <= maxChars
      ? [{ startLine: 1, endLine: to - from, text, hash: hashText(text) }]
      : chunkMarkdown(text, opts);
    const fact = isFact ? parseFactLine(text) : undefined;
    for (const c of sub) {
      out.push({
        ...c,
        startLine: c.startLine + from,
        endLine: c.endLine + from,
        ...(fact ? { factId: fact.factId, factRefs: fact.refs } : {}),
      });
    }
  };
  let i = 0;
  while (i < lines.length) {
    let j = i + 1;
    const isFact = lines[i]!.startsWith("- ");
    if (isFact) while (j < lines.length && /^[ \t]+\S/.test(lines[j]!)) j++;
    else while (j < lines.length && !lines[j]!.startsWith("- ")) j++;
    emit(i, j, isFact);
    i = j;
  }
  return out;
}

/**
 * Route to the appropriate chunker based on file extension.
 */
export function chunkFile(content: string, filePath: string, chunkSize?: number): MemoryChunk[] {
  const maxChars = (chunkSize ?? 512) * 4;
  const ext = extOf(filePath);
  let chunks: MemoryChunk[];
  switch (ext) {
    case ".json":
      chunks = chunkJson(content);
      break;
    case ".jsonl":
      chunks = chunkJsonl(content);
      break;
    case ".yaml":
    case ".yml":
      chunks = chunkYaml(content);
      break;
    default: {
      const opts = chunkSize ? { tokens: chunkSize, overlap: Math.floor(chunkSize / 8) } : undefined;
      return isCategoryFile(filePath) ? chunkFacts(content, opts) : chunkMarkdown(content, opts);
    }
  }
  // Split oversized chunks (JSON/YAML may produce very large chunks)
  return splitOversized(chunks, maxChars);
}

/**
 * Split chunks that exceed maxChars into smaller line-based sub-chunks.
 */
function splitOversized(chunks: MemoryChunk[], maxChars: number): MemoryChunk[] {
  const result: MemoryChunk[] = [];
  for (const chunk of chunks) {
    if (chunk.text.length <= maxChars) {
      result.push(chunk);
      continue;
    }
    const lines = chunk.text.split("\n");
    let buf: string[] = [];
    let bufStart = chunk.startLine;
    let bufChars = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      // Single line exceeds maxChars — split by character boundary
      if (line.length > maxChars) {
        // Flush buffer first
        if (buf.length > 0) {
          const text = buf.join("\n");
          result.push({ startLine: bufStart, endLine: bufStart + buf.length - 1, text, hash: hashText(text) });
          buf = [];
          bufChars = 0;
        }
        const overlap = Math.max(64, maxChars >> 3);
        let pos = 0;
        while (pos < line.length) {
          const slice = line.slice(pos, pos + maxChars);
          result.push({ startLine: chunk.startLine + i, endLine: chunk.startLine + i, text: slice, hash: hashText(slice) });
          pos += maxChars - overlap;
        }
        bufStart = chunk.startLine + i + 1;
        continue;
      }
      if (bufChars + line.length + 1 > maxChars && buf.length > 0) {
        const text = buf.join("\n");
        result.push({
          startLine: bufStart,
          endLine: bufStart + buf.length - 1,
          text,
          hash: hashText(text),
        });
        buf = [];
        bufStart = chunk.startLine + i;
        bufChars = 0;
      }
      buf.push(line);
      bufChars += line.length + 1;
    }
    if (buf.length > 0) {
      const text = buf.join("\n");
      result.push({
        startLine: bufStart,
        endLine: bufStart + buf.length - 1,
        text,
        hash: hashText(text),
      });
    }
  }
  return result;
}

/**
 * Chunk JSON content by top-level keys.
 * Each top-level key becomes a separate chunk.
 * Falls back to single-chunk if parsing fails or content is not an object/array.
 */
export function chunkJson(content: string): MemoryChunk[] {
  const lines = content.split("\n");

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return singleChunk(content, lines);
  }

  if (Array.isArray(parsed)) {
    return chunkJsonArray(parsed, lines, content);
  }

  if (typeof parsed !== "object" || parsed === null) {
    return singleChunk(content, lines);
  }

  const keys = Object.keys(parsed);
  if (keys.length === 0) return singleChunk(content, lines);

  // Find each top-level key's line position using brace depth tracking (single pass)
  const chunks: MemoryChunk[] = [];
  const keyPositions: Array<{ key: string; startLine: number }> = [];
  const keySet = new Set(keys);
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // At depth 1 (inside root object), check if this line starts a top-level key
    if (depth === 1) {
      const m = line.match(/^\s*"([^"]+)"\s*:/);
      if (m && keySet.has(m[1]!)) {
        keyPositions.push({ key: m[1]!, startLine: i });
        keySet.delete(m[1]!);
      }
    }
    for (const ch of line) {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
    }
  }

  if (keyPositions.length === 0) return singleChunk(content, lines);

  // Sort by line number (usually already in order)
  keyPositions.sort((a, b) => a.startLine - b.startLine);

  for (let i = 0; i < keyPositions.length; i++) {
    const start = keyPositions[i]!.startLine;
    const end = i + 1 < keyPositions.length
      ? keyPositions[i + 1]!.startLine - 1
      : lines.length - 1;
    const text = lines.slice(start, end + 1).join("\n").replace(/,\s*$/, "");
    if (text.trim().length === 0) continue;
    chunks.push({
      startLine: start + 1,
      endLine: end + 1,
      text,
      hash: hashText(text),
    });
  }

  return chunks.length > 0 ? chunks : singleChunk(content, lines);
}

/**
 * Chunk a JSON array by element — each element becomes a chunk.
 * Uses brace/bracket depth tracking to find element boundaries.
 */
function chunkJsonArray(arr: unknown[], lines: string[], content: string): MemoryChunk[] {
  if (arr.length <= 1) return singleChunk(content, lines);

  const chunks: MemoryChunk[] = [];
  let depth = 0;
  let elemStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const ch of line) {
      if (ch === "{" || ch === "[") {
        depth++;
        // depth 2 = start of array element (depth 1 is the outer array)
        if (depth === 2 && elemStart === -1) {
          elemStart = i;
        }
      }
      if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 1 && elemStart !== -1) {
          const text = lines.slice(elemStart, i + 1).join("\n").replace(/,\s*$/, "");
          if (text.trim().length > 0) {
            chunks.push({
              startLine: elemStart + 1,
              endLine: i + 1,
              text,
              hash: hashText(text),
            });
          }
          elemStart = -1;
        }
      }
    }
  }

  return chunks.length > 0 ? chunks : singleChunk(content, lines);
}

/**
 * Chunk JSONL content — each non-empty line becomes a chunk.
 */
export function chunkJsonl(content: string): MemoryChunk[] {
  const lines = content.split("\n");
  const chunks: MemoryChunk[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    chunks.push({
      startLine: i + 1,
      endLine: i + 1,
      text: line,
      hash: hashText(line),
    });
  }
  return chunks;
}

/**
 * Chunk YAML content by top-level keys or `---` document separators.
 * Each top-level key (non-indented) becomes a separate chunk.
 */
export function chunkYaml(content: string): MemoryChunk[] {
  const lines = content.split("\n");
  if (lines.length === 0) return [];

  // Check for multi-document YAML (--- separators)
  const docStarts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i]!)) {
      docStarts.push(i);
    }
  }

  // Multi-document: split by ---
  if (docStarts.length >= 2) {
    return chunkYamlDocs(lines, docStarts);
  }

  // Single document: split by top-level keys
  const keyStarts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Top-level key: valid YAML key name followed by colon
    if (/^[A-Za-z_][A-Za-z0-9_.\-]*\s*:/.test(line)) {
      keyStarts.push(i);
    }
  }

  if (keyStarts.length <= 1) return singleChunk(content, lines);

  const chunks: MemoryChunk[] = [];
  for (let i = 0; i < keyStarts.length; i++) {
    const start = keyStarts[i]!;
    const end = i + 1 < keyStarts.length
      ? keyStarts[i + 1]! - 1
      : lines.length - 1;
    const text = lines.slice(start, end + 1).join("\n");
    if (text.trim().length === 0) continue;
    chunks.push({
      startLine: start + 1,
      endLine: end + 1,
      text,
      hash: hashText(text),
    });
  }

  return chunks.length > 0 ? chunks : singleChunk(content, lines);
}

function chunkYamlDocs(lines: string[], docStarts: number[]): MemoryChunk[] {
  const chunks: MemoryChunk[] = [];
  for (let i = 0; i < docStarts.length; i++) {
    const start = docStarts[i]!;
    const end = i + 1 < docStarts.length
      ? docStarts[i + 1]! - 1
      : lines.length - 1;
    const text = lines.slice(start, end + 1).join("\n");
    if (text.replace(/^---\s*$/gm, "").trim().length === 0) continue;
    chunks.push({
      startLine: start + 1,
      endLine: end + 1,
      text,
      hash: hashText(text),
    });
  }
  return chunks;
}

function singleChunk(content: string, lines: string[]): MemoryChunk[] {
  if (content.trim().length === 0) return [];
  return [{
    startLine: 1,
    endLine: lines.length,
    text: content,
    hash: hashText(content),
  }];
}

/**
 * Chunk markdown content using a sliding window with line-aware boundaries.
 * maxChars ≈ tokens * 4, overlap in chars.
 */
export function chunkMarkdown(
  content: string,
  opts: { tokens: number; overlap: number } = { tokens: 512, overlap: 64 },
): MemoryChunk[] {
  const lines = content.split("\n");
  if (lines.length === 0) return [];

  const maxChars = Math.max(32, opts.tokens * 4);
  const overlapChars = Math.max(0, opts.overlap * 4);
  const chunks: MemoryChunk[] = [];
  let current: Array<{ line: string; lineNo: number }> = [];
  let currentChars = 0;

  const flush = () => {
    if (current.length === 0) return;
    const text = current.map((e) => e.line).join("\n");
    chunks.push({
      startLine: current[0]!.lineNo,
      endLine: current[current.length - 1]!.lineNo,
      text,
      hash: hashText(text),
    });
  };

  const carryOverlap = () => {
    if (overlapChars <= 0 || current.length === 0) {
      current = [];
      currentChars = 0;
      return;
    }
    let acc = 0;
    const kept: typeof current = [];
    for (let i = current.length - 1; i >= 0; i--) {
      acc += current[i]!.line.length + 1;
      kept.unshift(current[i]!);
      if (acc >= overlapChars) break;
    }
    current = kept;
    currentChars = kept.reduce((s, e) => s + e.line.length + 1, 0);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const lineNo = i + 1;
    const lineSize = line.length + 1;
    const isHeading = /^#{1,6}\s/.test(line);

    // Single line exceeds maxChars — flush current, then split by character
    if (lineSize > maxChars) {
      flush();
      current = [];
      currentChars = 0;
      const charOverlap = Math.max(64, maxChars >> 3);
      let pos = 0;
      while (pos < line.length) {
        const slice = line.slice(pos, pos + maxChars);
        chunks.push({ startLine: lineNo, endLine: lineNo, text: slice, hash: hashText(slice) });
        pos += maxChars - charOverlap;
      }
      continue;
    }

    // Break before headings to keep them with their content
    if (isHeading && current.length > 0) {
      flush();
      current = [];
      currentChars = 0;
    } else if (currentChars + lineSize > maxChars && current.length > 0) {
      flush();
      carryOverlap();
    }
    current.push({ line, lineNo });
    currentChars += lineSize;
  }
  flush();
  return chunks;
}

// ---------------------------------------------------------------------------
// Session transcript discovery & parsing
// ---------------------------------------------------------------------------

export type SessionFileEntry = MemoryFileEntry;

type SessionSource = SessionDirConfig;

/**
 * Resolve session directories for supported host CLIs.
 * Copilot CLI: ~/.copilot/session-state/{uuid}/events.jsonl
 * Claude Code: ~/.claude/projects/{project}/*.jsonl
 */
function defaultSessionSources(): SessionSource[] {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  if (!home) return [];
  return [
    { dir: path.join(home, ".copilot", "session-state"), kind: "copilot" },
    { dir: path.join(home, ".claude", "projects"), kind: "claude" },
  ];
}

/**
 * Discover session JSONL files from all supported CLIs,
 * filtered by maxDays and maxCount.
 * maxCount=0 disables session indexing. maxCount=-1 means no count limit.
 * If sessionDirs is provided, it overrides the default sources entirely.
 */
export async function listSessionFiles(
  opts?: { maxDays?: number; maxCount?: number; sessionDirs?: SessionDirConfig[] },
): Promise<string[]> {
  const maxCount = opts?.maxCount ?? -1;
  if (maxCount === 0) return [];

  const maxDays = opts?.maxDays ?? 30;
  const cutoff = maxDays > 0 ? Date.now() - maxDays * 24 * 60 * 60 * 1000 : 0;

  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const src of (opts?.sessionDirs ?? defaultSessionSources())) {
    try {
      const entries = await fs.readdir(src.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (src.kind === "copilot") {
          // Copilot: {dir}/{uuid}/events.jsonl
          const eventsFile = path.join(src.dir, entry.name, "events.jsonl");
          try {
            const stat = await fs.stat(eventsFile);
            if (stat.isFile() && stat.size > 0 && stat.mtimeMs >= cutoff) {
              candidates.push({ path: eventsFile, mtimeMs: stat.mtimeMs });
            }
          } catch {}
        } else if (src.kind === "claude") {
          // Claude: {dir}/{project}/*.jsonl — each jsonl is a session
          const projDir = path.join(src.dir, entry.name);
          try {
            const projEntries = await fs.readdir(projDir, { withFileTypes: true });
            for (const pe of projEntries) {
              if (!pe.isFile() || !pe.name.endsWith(".jsonl")) continue;
              const filePath = path.join(projDir, pe.name);
              try {
                const stat = await fs.stat(filePath);
                if (stat.size > 0 && stat.mtimeMs >= cutoff) {
                  candidates.push({ path: filePath, mtimeMs: stat.mtimeMs });
                }
              } catch {}
            }
          } catch {}
        }
      }
    } catch {}
  }

  // Sort by mtime descending (newest first), then apply count limit
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limited = maxCount > 0 ? candidates.slice(0, maxCount) : candidates;
  return limited.map((c) => c.path);
}

/** Extract text from Claude Code message content (string or content-block array). */
function extractClaudeText(content: unknown): string | null {
  if (typeof content === "string") {
    const t = content.trim();
    return t || null;
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
        const t = (block as { text?: string }).text;
        if (t && typeof t === "string") texts.push(t);
      }
    }
    const joined = texts.join("\n").trim();
    return joined || null;
  }
  return null;
}

const CLAUDE_CMD_RE = /^<(?:command-|local-command-)/;
/** Returns true if text is a Claude Code internal command (not real user input). */
function isClaudeCommand(text: string): boolean {
  return text.startsWith("/") || CLAUDE_CMD_RE.test(text);
}

/**
 * Parse a session JSONL file (Copilot CLI or Claude Code) and extract
 * user/assistant messages. Auto-detects format from JSON structure.
 * Returns a MemoryFileEntry with the extracted text as content.
 */
/**
 * Derive the canonical session-relative path from an absolute .jsonl path.
 * Copilot: dirname is the UUID  (session-state/{uuid}/events.jsonl)
 * Claude:  filename is the UUID ({project}/{uuid}.jsonl)
 */
export function deriveSessionRelPath(absPath: string): string {
  const basename = path.basename(absPath, ".jsonl");
  const sessionId = basename === "events" ? path.basename(path.dirname(absPath)) : basename;
  return `sessions/${sessionId}.jsonl`;
}

type SessionParseState = { collected: string[]; firstTimestamp?: string; project?: string };

/** Parse JSONL lines (Copilot CLI or Claude Code) into `state`, collecting user/assistant messages. */
function parseSessionLines(raw: string, state: SessionParseState): void {
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const recType = record.type as string | undefined;
    if (!recType) continue;

    // Capture metadata from first record for header
    if (!state.firstTimestamp) {
      const ts = record.timestamp as string | undefined;
      if (ts) state.firstTimestamp = ts;
    }
    if (!state.project) {
      const cwd = record.cwd as string | undefined;
      if (cwd) state.project = path.basename(cwd);
    }

    // --- Copilot CLI format ---
    // {type:"user.message", data:{content:"..."}}
    if (recType === "user.message") {
      const data = record.data as { content?: string } | undefined;
      const text = data?.content;
      if (text && typeof text === "string" && text.trim() && !text.startsWith("/")) {
        state.collected.push(`User: ${text.trim()}`);
      }
      continue;
    }
    if (recType === "assistant.message") {
      const data = record.data as { content?: string } | undefined;
      const text = data?.content;
      if (text && typeof text === "string" && text.trim()) {
        state.collected.push(`Assistant: ${text.trim()}`);
      }
      continue;
    }

    // --- Claude Code format ---
    // {type:"user", message:{role:"user", content:"..." | [{type:"text",text:"..."}]}}
    if (recType === "user") {
      const msg = record.message as { content?: unknown } | undefined;
      const text = extractClaudeText(msg?.content);
      if (text && !isClaudeCommand(text)) state.collected.push(`User: ${text}`);
      continue;
    }
    // {type:"assistant", message:{role:"assistant", content:[{type:"text",text:"..."}]}}
    if (recType === "assistant") {
      const msg = record.message as { content?: unknown } | undefined;
      const text = extractClaudeText(msg?.content);
      if (text) state.collected.push(`Assistant: ${text}`);
      continue;
    }
  }
}

/**
 * Process-local parse state of recently written transcripts, so an append
 * only parses the new bytes. byteOffset always ends right after a newline.
 */
const SESSION_CACHE_RECENCY_MS = 60 * 60 * 1000;
type SessionCacheEntry = SessionParseState & { byteOffset: number; mtimeMs: number };
const sessionCache = new Map<string, SessionCacheEntry>();

/** Drop cached transcripts that are no longer listed or have been quiet for an hour. */
export function pruneSessionCache(activeAbsPaths: Set<string>, now = Date.now()): void {
  for (const [absPath, entry] of sessionCache) {
    if (!activeAbsPaths.has(absPath) || now - entry.mtimeMs >= SESSION_CACHE_RECENCY_MS) {
      sessionCache.delete(absPath);
    }
  }
}

const SESSION_READ_CHUNK_BYTES = 256 * 1024;

/**
 * Stream bytes [state.byteOffset, limit) in bounded chunks, parsing complete
 * lines into `state`; return the unterminated trailing text.
 */
async function consumeSessionChunks(absPath: string, state: SessionCacheEntry, limit: number): Promise<string> {
  const fh = await fs.open(absPath, "r");
  const chunk = Buffer.allocUnsafe(SESSION_READ_CHUNK_BYTES);
  const carryParts: Buffer[] = [];
  let pos = state.byteOffset;
  try {
    while (pos < limit) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, limit - pos), pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      const completeEnd = slice.lastIndexOf(0x0a) + 1;
      if (completeEnd === 0) {
        carryParts.push(Buffer.from(slice)); // copy: `chunk` is reused
        continue;
      }
      let complete = slice.subarray(0, completeEnd);
      if (carryParts.length > 0) {
        carryParts.push(complete);
        complete = Buffer.concat(carryParts);
        carryParts.length = 0;
      }
      parseSessionLines(complete.toString("utf-8"), state);
      state.byteOffset += complete.length;
      if (completeEnd < bytesRead) carryParts.push(Buffer.from(slice.subarray(completeEnd)));
    }
  } finally {
    await fh.close();
  }
  return carryParts.length === 0 ? "" : Buffer.concat(carryParts).toString("utf-8");
}

export async function buildSessionEntry(
  absPath: string,
  opts?: { force?: boolean },
): Promise<SessionFileEntry | null> {
  try {
    const stat = await fs.stat(absPath);
    // Cache miss, forced, or the file shrank: full re-parse; otherwise parse
    // only the bytes appended since the last call.
    let state = opts?.force ? undefined : sessionCache.get(absPath);
    if (!state || stat.size < state.byteOffset) {
      state = { collected: [], byteOffset: 0, mtimeMs: stat.mtimeMs };
    }
    const tail = stat.size > state.byteOffset ? await consumeSessionChunks(absPath, state, stat.size) : "";
    state.mtimeMs = stat.mtimeMs;
    if (Date.now() - stat.mtimeMs < SESSION_CACHE_RECENCY_MS) sessionCache.set(absPath, state);
    else sessionCache.delete(absPath);

    // An unterminated last line is parsed into a copy only, so it is parsed
    // again (not duplicated) once its newline arrives.
    let view: SessionParseState = state;
    if (tail.trim()) {
      view = { ...state, collected: [...state.collected] };
      parseSessionLines(tail, view);
    }
    const { collected, firstTimestamp, project } = view;

    if (collected.length === 0) return null;

    // Prepend metadata header for better retrieval context
    const headerParts: string[] = [];
    if (project) headerParts.push(`Project: ${project}`);
    if (firstTimestamp) {
      const date = firstTimestamp.slice(0, 10); // YYYY-MM-DD
      headerParts.push(`Date: ${date}`);
    }
    const header = headerParts.length > 0 ? headerParts.join(" | ") + "\n" : "";
    const content = header + collected.join("\n");
    const relPath = deriveSessionRelPath(absPath);

    return {
      path: relPath,
      absPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: hashText(content),
      content,
    };
  } catch {
    return null;
  }
}
