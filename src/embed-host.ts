import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { loadConfig } from "./config.js";
import { normalize, resolveModelPath } from "./embedding.js";
import type { EmbedKind } from "./embed-client.js";

type EmbedCompute = (kind: EmbedKind, text: string) => Promise<number[]>;
export interface EmbedHost { close(): Promise<void> }

export function startHost(pipe: string, modelPath: string, compute: EmbedCompute, opts?: { idleMs?: number; onIdle?: () => void }): Promise<EmbedHost> {
  const sockets = new Set<net.Socket>();
  let idle: NodeJS.Timeout | undefined, closed = false;
  const armIdle = () => { clearTimeout(idle); if (opts?.idleMs && !closed && sockets.size === 0) idle = setTimeout(() => { void close().then(() => opts.onIdle?.()); }, opts.idleMs); };
  const send = (s: net.Socket, msg: object) => { if (s.writable) s.write(JSON.stringify(msg) + "\n"); };
  const handle = async (sock: net.Socket, line: string): Promise<void> => {
    let req: { id?: unknown; kind?: unknown; model?: unknown; text?: unknown };
    try { req = Object(JSON.parse(line)); } catch { return send(sock, { id: null, error: "invalid json" }); }
    if ((req.kind !== "query" && req.kind !== "index") || typeof req.text !== "string") return send(sock, { id: req.id, error: "invalid request" });
    if (req.model !== modelPath) return send(sock, { id: req.id, error: "model mismatch" });
    try { send(sock, { id: req.id, v: await compute(req.kind, req.text) }); }
    catch (err) { send(sock, { id: req.id, error: err instanceof Error ? err.message : String(err) }); }
  };

  const server = net.createServer((sock) => {
    sockets.add(sock); clearTimeout(idle);
    let buf = "";
    sock.setEncoding("utf8").on("error", () => {}).on("close", () => { sockets.delete(sock); armIdle(); }).on("data", (chunk) => {
      const lines = (buf + String(chunk)).split("\n");
      buf = lines.pop()!;
      for (const line of lines) if (line.trim()) void handle(sock, line);
    });
  });
  const close = () => new Promise<void>((r) => { closed = true; clearTimeout(idle); for (const s of sockets) s.destroy(); server.close(() => r()); });
  return new Promise((resolve, reject) => {
    server.on("error", reject).listen(pipe, () => { armIdle(); resolve({ close }); });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2), logIdx = args.indexOf("--log"), logFile = logIdx >= 0 ? args[logIdx + 1] : undefined;
  if (logFile) {
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch {}
    console.error = console.warn = (...a: unknown[]) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${format(...a)}\n`); } catch {} };
  }
  const [pipe, qArg, modelArg] = args.filter((a, i) => a !== "--idle-exit" && (logIdx < 0 || (i !== logIdx && i !== logIdx + 1)));
  const queryCount = qArg === undefined ? 1 : Number(qArg);
  if (!pipe || !Number.isInteger(queryCount) || queryCount < 1) {
    console.error("Usage: node dist/src/embed-host.js <pipe> [queryContexts=1] [modelPath] [--idle-exit] [--log <file>]");
    process.exit(1);
  }
  const modelPath = path.resolve(await resolveModelPath(modelArg ?? loadConfig().model));
  let setReady!: (fn: EmbedCompute) => void, ready = new Promise<EmbedCompute>((r) => { setReady = r; });
  await startHost(pipe, modelPath, async (kind, text) => (await ready)(kind, text), args.includes("--idle-exit") ? { idleMs: 60_000, onIdle: () => { console.error("[embed-host] idle exit"); process.exit(0); } } : undefined);
  const { getLlama, LlamaLogLevel } = await import("node-llama-cpp");
  const llama = await getLlama({ logLevel: LlamaLogLevel.error });
  const model = await llama.loadModel({ modelPath });
  const ctxs: Awaited<ReturnType<typeof model.createEmbeddingContext>>[] = [];
  for (let i = 0; i < queryCount + 1; i++) ctxs.push(await model.createEmbeddingContext({ threads: 4 }));
  for (const ctx of ctxs) await ctx.getEmbeddingFor("warmup");
  const indexCtx = ctxs.pop()!;
  let qi = -1;
  setReady(async (kind, text) => {
    const ctx = kind === "query" ? ctxs[(qi = (qi + 1) % ctxs.length)]! : indexCtx;
    return normalize(Array.from((await ctx.getEmbeddingFor(text)).vector));
  });
  console.error(`[embed-host] ready on ${pipe} (query=${queryCount}, model=${modelPath})`);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (entry && (process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self)) {
  main().catch((err) => { console.error("[embed-host] fatal:", err); process.exit(1); });
}
