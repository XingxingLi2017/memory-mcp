/**
 * Local embedding provider using node-llama-cpp.
 * Model is configurable via config file (~/.memory-mcp-workdir/memory-mcp.json).
 * Defaults to embeddinggemma-300M. Lazy-loaded on first embedding request.
 * Gracefully unavailable if node-llama-cpp is not installed.
 */

import path from "node:path";
import { loadConfig, DEFAULT_MODEL } from "./config.js";
import { embedViaHost } from "./embed-client.js";

/** Check if spec is a HF URI (only hf: scheme supported by node-llama-cpp resolveModelFile). */
function isHfUri(s: string): boolean {
  return s.startsWith("hf:");
}

/** Cached model spec — set once by the caller (server/cli) or read from default config. */
let cachedModelSpec: string | null = null;

/** Set the model spec from the resolved config. Call before first embedding use. */
export function setModelSpec(model: string): void {
  cachedModelSpec = model;
}

function resolveModelSpec(): string {
  if (!cachedModelSpec) cachedModelSpec = loadConfig().model;
  return cachedModelSpec;
}

let hostModelCache: { spec: string; path: string } | null = null;
async function hostModelPath(): Promise<string> {
  const spec = resolveModelSpec();
  if (!hostModelCache || hostModelCache.spec !== spec) {
    hostModelCache = { spec, path: path.resolve(await resolveModelPath(spec)) };
  }
  return hostModelCache.path;
}

// Lazy-init state
let llamaInstance: unknown = null;
let embeddingModel: unknown = null;
let embeddingContext: unknown = null;
let dimensions: number | null = null;
let unavailable = false;
let initPromise: Promise<EmbeddingContext> | null = null;

interface EmbeddingContext {
  getEmbeddingFor(text: string): Promise<{ vector: Float32Array }>;
  dispose(): Promise<void>;
}

/**
 * Single-flight model initialization. Concurrent callers share the same
 * in-progress init promise, preventing duplicate getLlama/loadModel work.
 */
async function ensureContext(): Promise<EmbeddingContext> {
  if (process.env.MEMORY_MCP_EMBED_HOST) throw new Error("in-process model loading disabled");
  if (unavailable) throw new Error("node-llama-cpp not available");
  if (embeddingContext) return embeddingContext as EmbeddingContext;
  if (initPromise) return initPromise;

  initPromise = doInit();
  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

async function doInit(): Promise<EmbeddingContext> {
  let nodeLlamaCpp: typeof import("node-llama-cpp");
  try {
    nodeLlamaCpp = await import("node-llama-cpp");
  } catch {
    unavailable = true;
    throw new Error("node-llama-cpp not installed — vector search disabled");
  }

  if (!llamaInstance) {
    llamaInstance = await nodeLlamaCpp.getLlama({ logLevel: nodeLlamaCpp.LlamaLogLevel.error });
  }
  if (!embeddingModel) {
    const spec = resolveModelSpec();
    let modelPath: string;
    if (isHfUri(spec)) {
      modelPath = await nodeLlamaCpp.resolveModelFile(spec);
    } else {
      if (!spec.endsWith(".gguf")) {
        throw new Error(`MEMORY_MCP_MODEL does not point to a .gguf file: ${spec}`);
      }
      modelPath = spec;
    }
    embeddingModel = await (llamaInstance as { loadModel(o: { modelPath: string }): Promise<unknown> }).loadModel({ modelPath });
  }
  if (!embeddingContext) {
    // Fixed 4 threads: caps peak CPU below the default of 6-8 threads while
    // keeping search latency in budget when a query arrives mid-chunk, and
    // does not rely on cpuMathCores, which is 0 with the prebuilt Windows binaries.
    embeddingContext = await (embeddingModel as { createEmbeddingContext(o: { threads: number }): Promise<unknown> })
      .createEmbeddingContext({ threads: 4 });
  }
  return embeddingContext as EmbeddingContext;
}

/**
 * L2-normalize an embedding vector.
 */
export function normalize(vec: number[]): number[] {
  const magnitude = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  if (magnitude < 1e-10) return vec;
  return vec.map((v) => v / magnitude);
}

/**
 * Check whether the embedding model is already loaded (no lazy init).
 * Useful for callers that want to skip vector search when model isn't warm.
 */
export function isModelReady(): boolean {
  return Boolean(process.env.MEMORY_MCP_EMBED_HOST) || embeddingContext !== null;
}

/**
 * Start loading the embedding model without blocking.
 * Returns a promise that resolves when the model is ready.
 * Safe to call multiple times — subsequent calls share the same init.
 */
export function preloadModel(): Promise<void> {
  if (process.env.MEMORY_MCP_EMBED_HOST) return Promise.resolve();
  return ensureContext().then(() => {});
}

/**
 * Embed a single text string. Returns a normalized float32 vector.
 */
export async function embedText(text: string): Promise<number[]> {
  const vec = process.env.MEMORY_MCP_EMBED_HOST
    ? await embedViaHost("query", text, await hostModelPath())
    : normalize(Array.from((await (await ensureContext()).getEmbeddingFor(text)).vector));
  if (!dimensions) dimensions = vec.length;
  return vec;
}

/**
 * Embed multiple texts. Returns normalized float32 vectors.
 * When shouldStop returns true, returns only the vectors computed so far.
 */
export async function embedBatch(texts: string[], shouldStop?: () => boolean): Promise<number[][]> {
  const useHost = Boolean(process.env.MEMORY_MCP_EMBED_HOST);
  const model = useHost ? await hostModelPath() : "";
  const ctx = useHost ? null : await ensureContext();
  const results: number[][] = [];
  for (const text of texts) {
    if (shouldStop?.()) break;
    results.push(useHost
      ? await embedViaHost("index", text, model)
      : normalize(Array.from((await ctx!.getEmbeddingFor(text)).vector)));
  }
  if (!dimensions && results.length > 0) dimensions = results[0]!.length;
  return results;
}

/**
 * Get the embedding dimension (768 for embeddinggemma-300M).
 * Returns null if no embedding has been computed yet.
 */
export function getEmbeddingDimensions(): number | null {
  return dimensions;
}

/**
 * Check if the embedding provider is available (model downloaded).
 * Result is cached after first successful check.
 */
let embeddingAvailableCache: boolean | null = null;
export async function isEmbeddingAvailable(): Promise<boolean> {
  if (unavailable) return false;
  if (embeddingAvailableCache !== null) return embeddingAvailableCache;
  try {
    const spec = resolveModelSpec();
    if (isHfUri(spec)) {
      const { resolveModelFile } = await import("node-llama-cpp");
      await resolveModelFile(spec);
    } else {
      if (!spec.endsWith(".gguf")) {
        embeddingAvailableCache = false;
        return false;
      }
      const { access } = await import("fs/promises");
      await access(spec);
    }
    embeddingAvailableCache = true;
    return true;
  } catch {
    embeddingAvailableCache = false;
    return false;
  }
}

/**
 * Resolve model spec to a local file path.
 * For HF URIs, calls resolveModelFile to get the cached local path.
 * For local paths, returns as-is. Used to pre-resolve before passing to workers.
 */
export async function resolveModelPath(spec?: string): Promise<string> {
  const s = spec ?? resolveModelSpec();
  if (isHfUri(s)) {
    const { resolveModelFile } = await import("node-llama-cpp");
    return resolveModelFile(s);
  }
  return s;
}

/**
 * Convert a number[] to a Buffer for sqlite-vec storage.
 */
export function vectorToBuffer(vec: number[]): Buffer {
  return Buffer.from(new Float32Array(vec).buffer);
}

/**
 * Convert a Buffer from sqlite-vec back to number[].
 */
export function bufferToVector(buf: Buffer): number[] {
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
}
