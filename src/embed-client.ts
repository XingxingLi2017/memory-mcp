import net from "node:net";

export type EmbedKind = "query" | "index";
const EMBED_DIM = 768;
const TIMEOUT_MS: Record<EmbedKind, number> = { query: 5_000, index: 120_000 };

let sock: net.Socket | null = null;
let sockPipe: string | null = null;
let nextId = 1;
const pending = new Map<unknown, { resolve: (v: number[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

const isValidVec = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length === EMBED_DIM && v.every((x) => typeof x === "number" && Number.isFinite(x));

function dropSocket(s: net.Socket, err: Error): void {
  if (sock !== s) return;
  sock = sockPipe = null;
  s.destroy();
  const items = [...pending.values()];
  pending.clear();
  for (const p of items) { clearTimeout(p.timer); p.reject(err); }
}

function handleReply(s: net.Socket, line: string): void {
  let msg: { id?: unknown; v?: unknown; error?: unknown };
  try { msg = Object(JSON.parse(line)); } catch { return dropSocket(s, new Error("invalid json from embed-host")); }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  clearTimeout(p.timer);
  if (pending.size === 0 && sock === s) s.unref();
  if (msg.error !== undefined) p.reject(new Error(String(msg.error) || "embed-host error"));
  else if (isValidVec(msg.v)) p.resolve(msg.v);
  else p.reject(new Error("invalid vector from embed-host"));
}

function getSocket(pipe: string): net.Socket {
  if (sock && !sock.destroyed && sock.writable && sockPipe === pipe) return sock;
  if (sock) dropSocket(sock, new Error("embed-host connection reset"));
  const s = net.createConnection(pipe).setEncoding("utf8");
  sock = s; sockPipe = pipe;
  let buf = "";
  s.on("data", (chunk) => {
    const lines = (buf + String(chunk)).split("\n");
    buf = lines.pop()!;
    for (const line of lines) if (line.trim()) handleReply(s, line);
  });
  return s.on("error", (err) => dropSocket(s, err)).on("close", () => dropSocket(s, new Error("embed-host connection closed")));
}

export function embedViaHost(kind: EmbedKind, text: string, model: string): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => { console.error(`[memory-mcp] embed-host ${kind} failed: ${err.message}`); reject(err); };
    const s = getSocket(process.env.MEMORY_MCP_EMBED_HOST!);
    const id = nextId++;
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      if (pending.size === 0 && sock === s) s.unref();
      fail(new Error(`embed-host ${kind} timed out after ${TIMEOUT_MS[kind]}ms`));
    }, TIMEOUT_MS[kind]).unref();
    pending.set(id, { resolve, reject: fail, timer });
    s.ref();
    s.write(JSON.stringify({ id, kind, model, text }) + "\n");
  });
}
