import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_WORKDIR } from "./config.js";

export type EmbedKind = "query" | "index";
const EMBED_DIM = 768;
const TIMEOUT_MS: Record<EmbedKind, number> = { query: 5_000, index: 120_000 };
const HOST_SCRIPT = fileURLToPath(new URL("./embed-host.js", import.meta.url));

let sock: net.Socket | null = null;
let sockPipe: string | null = null;
let connecting: { pipe: string; promise: Promise<net.Socket> } | null = null, lastSpawnAt = 0;
let nextId = 1;
const pending = new Map<unknown, { resolve: (v: number[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

export const isAutoEmbedHost = (): boolean => process.env.MEMORY_MCP_EMBED_HOST === "1" && process.platform === "win32";
export const useEmbedHost = (): boolean => Boolean(process.env.MEMORY_MCP_EMBED_HOST) && (process.env.MEMORY_MCP_EMBED_HOST !== "1" || process.platform === "win32");
export function autoPipeName(model: string): string {
  const key = [os.userInfo().username, path.resolve(model), process.env.NODE_LLAMA_CPP_GPU ?? "", HOST_SCRIPT, String(fs.statSync(HOST_SCRIPT).mtimeMs)].join("\0");
  return `\\\\.\\pipe\\memory-mcp-embed-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}
function defaultSpawnHost(pipe: string, model: string): void {
  let fd: number | "ignore" = "ignore";
  try { fs.mkdirSync(DEFAULT_WORKDIR, { recursive: true }); fd = fs.openSync(path.join(DEFAULT_WORKDIR, "embed-host.log"), "a"); } catch {}
  try { spawn(process.execPath, [HOST_SCRIPT, pipe, "1", path.resolve(model), "--idle-exit"], { cwd: DEFAULT_WORKDIR, detached: true, windowsHide: true, stdio: ["ignore", "ignore", fd] }).on("error", () => {}).unref(); }
  finally { if (typeof fd === "number") fs.closeSync(fd); }
}
let hostSpawner = defaultSpawnHost;
export function setHostSpawner(fn = defaultSpawnHost): void { hostSpawner = fn; lastSpawnAt = 0; }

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

function attachSocket(s: net.Socket, pipe: string): net.Socket {
  if (sock) dropSocket(sock, new Error("embed-host connection reset"));
  sock = s; sockPipe = pipe; lastSpawnAt = 0;
  let buf = "";
  s.on("data", (chunk) => {
    const lines = (buf + String(chunk)).split("\n");
    buf = lines.pop()!;
    for (const line of lines) if (line.trim()) handleReply(s, line);
  });
  s.unref();
  return s.on("error", (err) => dropSocket(s, err)).on("close", () => dropSocket(s, new Error("embed-host connection closed")));
}

function connectOnce(pipe: string): Promise<net.Socket> {
  if (sock && !sock.destroyed && sock.writable && sockPipe === pipe) return Promise.resolve(sock);
  if (connecting?.pipe === pipe) return connecting.promise;
  const promise = new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(pipe).setEncoding("utf8");
    const onErr = (err: Error) => { connecting = null; s.destroy(); reject(err); };
    s.once("error", onErr).once("connect", () => { s.off("error", onErr); connecting = null; resolve(attachSocket(s, pipe)); });
  });
  return (connecting = { pipe, promise }).promise;
}
async function ensureSocket(model: string, deadline: number): Promise<net.Socket> {
  const auto = isAutoEmbedHost(), pipe = auto ? autoPipeName(model) : process.env.MEMORY_MCP_EMBED_HOST!;
  for (;;) try { return await connectOnce(pipe); } catch (err) {
    const code = (err as NodeJS.ErrnoException).code, left = deadline - Date.now();
    if (!auto || (code !== "ENOENT" && code !== "ECONNREFUSED" && code !== "EBUSY") || left <= 0) throw err;
    if (code !== "EBUSY" && Date.now() - lastSpawnAt >= 10_000) { lastSpawnAt = Date.now(); hostSpawner(pipe, model); }
    await new Promise((r) => setTimeout(r, Math.min(100, left)));
  }
}
export const connectEmbedHost = async (model: string): Promise<void> => { await ensureSocket(path.resolve(model), Date.now() + TIMEOUT_MS.query); };

export async function embedViaHost(kind: EmbedKind, text: string, model: string): Promise<number[]> {
  const deadline = Date.now() + TIMEOUT_MS[kind];
  const log = (err: unknown) => { const e = err instanceof Error ? err : new Error(String(err)); console.error(`[memory-mcp] embed-host ${kind} failed: ${e.message}`); return e; };
  const s = await ensureSocket(model, deadline).catch((err) => { throw log(err); });
  if (sock !== s) throw log("embed-host connection closed");
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => reject(log(err));
    const id = nextId++;
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      if (pending.size === 0 && sock === s) s.unref();
      fail(new Error(`embed-host ${kind} timed out after ${TIMEOUT_MS[kind]}ms`));
    }, Math.max(0, deadline - Date.now())).unref();
    pending.set(id, { resolve, reject: fail, timer });
    s.ref();
    s.write(JSON.stringify({ id, kind, model, text }) + "\n");
  });
}
