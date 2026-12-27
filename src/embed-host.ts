import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { normalize, resolveModelPath } from "./embedding.js";
import type { EmbedKind } from "./embed-client.js";

export type EmbedCompute = (kind: EmbedKind, text: string) => Promise<number[]>;
export interface EmbedHost { server: net.Server; close(): Promise<void> }

export function startHost(pipe: string, modelPath: string, compute: EmbedCompute): Promise<EmbedHost> {
  const sockets = new Set<net.Socket>();
  const send = (s: net.Socket, msg: object) => { if (!s.destroyed && s.writable) s.write(JSON.stringify(msg) + "\n"); };
  const handle = async (sock: net.Socket, line: string): Promise<void> => {
    let req: { id?: unknown; kind?: unknown; model?: unknown; text?: unknown };
    try { req = JSON.parse(line); } catch { return send(sock, { id: null, error: "invalid json" }); }
    if (!req || typeof req !== "object" || Array.isArray(req)) return send(sock, { id: null, error: "invalid request" });
    const id = typeof req.id === "number" && Number.isFinite(req.id) ? req.id : null;
    if (id === null || (req.kind !== "query" && req.kind !== "index") || typeof req.text !== "string") return send(sock, { id, error: "invalid request" });
    if (!modelPath || req.model !== modelPath) return send(sock, { id, error: "model mismatch" });
    try { send(sock, { id, v: await compute(req.kind, req.text) }); }
    catch (err) { send(sock, { id, error: err instanceof Error ? err.message : String(err) }); }
  };

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let buf = "";
    sock.setEncoding("utf8").on("error", () => {}).on("close", () => sockets.delete(sock)).on("data", (chunk) => {
      const lines = (buf + String(chunk)).split("\n");
      buf = lines.pop()!;
      for (const line of lines) if (line.trim()) void handle(sock, line);
    });
  });
  const close = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(pipe, () => {
      server.off("error", reject).on("error", (err) => console.error("[embed-host] error:", err.message));
      resolve({ server, close });
    });
  });
}

async function main(): Promise<void> {
  const pipe = process.argv[2];
  const queryCount = process.argv[3] === undefined ? 1 : Number(process.argv[3]);
  if (!pipe || !Number.isInteger(queryCount) || queryCount < 1) {
    console.error("Usage: node dist/src/embed-host.js <pipe> [queryContexts=1]");
    process.exit(1);
  }
  const modelPath = path.resolve(await resolveModelPath(loadConfig().model));
  const { getLlama, LlamaLogLevel } = await import("node-llama-cpp");
  const llama = await getLlama({ logLevel: LlamaLogLevel.error });
  const model = await llama.loadModel({ modelPath });
  const queryCtxs = [await model.createEmbeddingContext({ threads: 4 })];
  for (let i = 1; i < queryCount; i++) queryCtxs.push(await model.createEmbeddingContext({ threads: 4 }));
  const indexCtx = await model.createEmbeddingContext({ threads: 4 });
  for (const ctx of [...queryCtxs, indexCtx]) await ctx.getEmbeddingFor("warmup");
  let qi = -1;
  const host = await startHost(pipe, modelPath, async (kind, text) => {
    const ctx = kind === "query" ? queryCtxs[(qi = (qi + 1) % queryCtxs.length)]! : indexCtx;
    return normalize(Array.from((await ctx.getEmbeddingFor(text)).vector));
  });
  console.error(`[embed-host] ready on ${pipe} (query=${queryCount}, model=${modelPath})`);
  const stop = () => { void host.close().finally(() => process.exit(0)); };
  process.once("SIGINT", stop).once("SIGTERM", stop);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (entry && (process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self)) {
  main().catch((err) => { console.error("[embed-host] fatal:", err); process.exit(1); });
}
