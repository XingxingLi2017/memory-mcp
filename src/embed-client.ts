import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS, DEFAULT_WORKDIR, type MemoryConfig } from "./config.js";

export type EmbedKind = "query" | "index";
const EMBED_DIM = 768;
let timeouts: Record<EmbedKind, number> = {
  query: DEFAULTS.embedHostQueryTimeoutMs,
  index: DEFAULTS.embedHostIndexTimeoutMs,
};
export function setEmbedHostTimeouts(
  config: Pick<MemoryConfig, "embedHostQueryTimeoutMs" | "embedHostIndexTimeoutMs"> = DEFAULTS,
): void {
  timeouts = { query: config.embedHostQueryTimeoutMs, index: config.embedHostIndexTimeoutMs };
}
const HOST_SCRIPT = fileURLToPath(new URL("./embed-host.js", import.meta.url));
const WMI_SCRIPT = "$ErrorActionPreference='Stop';$c=$env:MEMORY_MCP_HOST_CMD;Remove-Item Env:MEMORY_MCP_HOST_CMD;$e=[string[]]([Environment]::GetEnvironmentVariables().GetEnumerator()|ForEach-Object{\"$($_.Key)=$($_.Value)\"});$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{CreateFlags=[uint32]8;EnvironmentVariables=$e};(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$c;CurrentDirectory=[Environment]::CurrentDirectory;ProcessStartupInformation=$s}).ReturnValue";

let sock: net.Socket | null = null;
let sockPipe: string | null = null;
let connecting: { pipe: string; promise: Promise<net.Socket> } | null = null, lastSpawnAt = 0, spawnCooldownMs = 10_000, spawnFail: Promise<never> | null = null;
let nextId = 1;
const pending = new Map<unknown, { resolve: (v: number[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

export const isAutoEmbedHost = (): boolean => process.env.MEMORY_MCP_EMBED_HOST === "1" && process.platform === "win32";
export const useEmbedHost = (): boolean => Boolean(process.env.MEMORY_MCP_EMBED_HOST) && (process.env.MEMORY_MCP_EMBED_HOST !== "1" || process.platform === "win32");
export const autoPipeName = (model: string): string => `\\\\.\\pipe\\memory-mcp-embed-${crypto.createHash("sha256").update([os.userInfo().username, path.resolve(model), process.env.NODE_LLAMA_CPP_GPU ?? "", HOST_SCRIPT, String(fs.statSync(HOST_SCRIPT).mtimeMs)].join("\0")).digest("hex").slice(0, 16)}`;
const defaultSpawnHost = (pipe: string, model: string): Promise<void> => new Promise((resolve, reject) => {
  fs.mkdirSync(DEFAULT_WORKDIR, { recursive: true });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "psmodulepath")), MEMORY_MCP_HOST_CMD: [process.execPath, HOST_SCRIPT, pipe, "1", path.resolve(model), "--idle-exit", "--log", path.join(DEFAULT_WORKDIR, "embed-host.log")].map((a) => `"${a}"`).join(" ") };
  execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WMI_SCRIPT], { cwd: DEFAULT_WORKDIR, windowsHide: true, timeout: 20_000, encoding: "utf8", env }, (err, out, serr) => {
    const m = err ? (err.killed ? "timed out" : serr.trim().split(/\r?\n/, 1)[0] || `code ${err.code ?? "unknown"}`) : out.trim() !== "0" ? `ReturnValue ${out.trim().split(/\r?\n/, 1)[0] || "empty"}` : "";
    m ? reject(new Error(`WMI launch failed: ${m}`)) : resolve();
  });
});
let hostSpawner: (pipe: string, model: string) => Promise<void> | void = defaultSpawnHost;
export function setHostSpawner(fn: typeof hostSpawner = defaultSpawnHost, cooldownMs = 10_000): void { hostSpawner = fn; spawnCooldownMs = cooldownMs; lastSpawnAt = 0; spawnFail = null; }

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
  sock = s; sockPipe = pipe; lastSpawnAt = 0; spawnFail = null;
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
    if (code !== "EBUSY" && Date.now() - lastSpawnAt >= spawnCooldownMs) {
      lastSpawnAt = Infinity;
      const f: Promise<never> = Promise.resolve().then(() => hostSpawner(pipe, model)).finally(() => { if (spawnFail === f) lastSpawnAt = Date.now(); }).then(() => new Promise<never>(() => {}));
      (spawnFail = f).catch(() => {});
    }
    let t: NodeJS.Timeout | undefined;
    try { await Promise.race([new Promise<void>((r) => { t = setTimeout(r, Math.min(100, left)); }), ...(spawnFail ? [spawnFail] : [])]); } finally { clearTimeout(t); }
  }
}
export const connectEmbedHost = async (model: string): Promise<void> => { await ensureSocket(path.resolve(model), Date.now() + timeouts.query); };

export async function embedViaHost(kind: EmbedKind, text: string, model: string): Promise<number[]> {
  const deadline = Date.now() + timeouts[kind];
  const log = (err: unknown) => { const e = err instanceof Error ? err : new Error(String(err)); console.error(`[memory-mcp] embed-host ${kind} failed: ${e.message}`); return e; };
  const s = await ensureSocket(model, deadline).catch((err) => { throw log(err); });
  if (sock !== s) throw log("embed-host connection closed");
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => reject(log(err));
    const id = nextId++;
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      if (pending.size === 0 && sock === s) s.unref();
      fail(new Error(`embed-host ${kind} timed out after ${timeouts[kind]}ms`));
    }, Math.max(0, deadline - Date.now())).unref();
    pending.set(id, { resolve, reject: fail, timer });
    s.ref();
    s.write(JSON.stringify({ id, kind, model, text }) + "\n");
  });
}
