import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startHost, type EmbedHost } from "../src/embed-host.js";
import { autoPipeName, embedViaHost, setEmbedHostTimeouts, setHostSpawner, useEmbedHost } from "../src/embed-client.js";
import { embedBatch, embedText, isModelReady, preloadModel, setModelSpec } from "../src/embedding.js";
import { cleanupDir, fakeVector } from "./test-utils.js";

const MODEL = path.resolve(os.tmpdir(), "fake-embed-model.gguf");
let seq = 0;

function uniquePipe(): string {
  const name = `memory-mcp-embed-test-${process.pid}-${++seq}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}

function withHostEnv(t: test.TestContext, pipe: string): void {
  const prev = process.env.MEMORY_MCP_EMBED_HOST;
  process.env.MEMORY_MCP_EMBED_HOST = pipe;
  t.after(() => { if (prev === undefined) delete process.env.MEMORY_MCP_EMBED_HOST; else process.env.MEMORY_MCP_EMBED_HOST = prev; });
}

test("replies match by id and queries complete while index is blocked", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  withHostEnv(t, pipe);
  let releaseIndex!: () => void;
  const indexGate = new Promise<void>((r) => { releaseIndex = r; });
  const host = await startHost(pipe, MODEL, async (kind, text) => {
    if (kind === "index") { await indexGate; return fakeVector(99); }
    if (text === "slow") await new Promise((r) => setTimeout(r, 40));
    return fakeVector(text === "slow" ? 1 : 2);
  });
  t.after(async () => { releaseIndex(); await host.close(); });

  const indexP = embedViaHost("index", "doc", MODEL);
  const [slowV, fastV] = await Promise.all([embedViaHost("query", "slow", MODEL), embedViaHost("query", "fast", MODEL)]);
  assert.deepEqual(slowV, fakeVector(1));
  assert.deepEqual(fastV, fakeVector(2));
  releaseIndex();
  assert.deepEqual(await indexP, fakeVector(99));
});

test("host shutdown fails requests immediately and same client recovers after restart", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  withHostEnv(t, pipe);
  let gotHang!: () => void;
  const hangSeen = new Promise<void>((r) => { gotHang = r; });
  let activeHost: EmbedHost | null = await startHost(pipe, MODEL, async (_k, text) => {
    if (text === "hang") { gotHang(); return new Promise<number[]>(() => {}); }
    return fakeVector(3);
  });
  t.after(async () => { await activeHost?.close(); });

  assert.deepEqual(await embedViaHost("query", "ok", MODEL), fakeVector(3));
  const inflight = embedViaHost("query", "hang", MODEL);
  await hangSeen;
  const t0 = Date.now();
  await activeHost.close();
  activeHost = null;
  await assert.rejects(inflight);
  assert.ok(Date.now() - t0 < 2_000, "in-flight request should fail immediately on host close");

  activeHost = await startHost(pipe, MODEL, async () => fakeVector(4));
  assert.deepEqual(await embedViaHost("query", "again", MODEL), fakeVector(4));
});

test("rejects mismatched model path and invalid vector", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  withHostEnv(t, pipe);
  const host = await startHost(pipe, MODEL, async (_k, text) => (text === "bad" ? [1, 2, 3] : fakeVector(5)));
  t.after(() => host.close());

  await assert.rejects(embedViaHost("query", "hi", path.resolve(os.tmpdir(), "other.gguf")), /model mismatch/i);
  await assert.rejects(embedViaHost("query", "bad", MODEL), /invalid vector/i);
  assert.deepEqual(await embedViaHost("query", "ok", MODEL), fakeVector(5));
});

test("embedBatch uses host when switch is enabled and honors shouldStop", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  withHostEnv(t, pipe);
  const seen: Array<{ kind: string; text: string }> = [];
  const host = await startHost(pipe, MODEL, async (kind, text) => { seen.push({ kind, text }); return fakeVector(seen.length); });
  t.after(() => host.close());

  setModelSpec(MODEL);
  assert.equal(isModelReady(), true);
  await preloadModel();
  const vecs = await embedBatch(["a", "b", "c"], () => seen.length >= 2);
  assert.deepEqual(seen, [{ kind: "index", text: "a" }, { kind: "index", text: "b" }]);
  assert.deepEqual(vecs, [fakeVector(1), fakeVector(2)]);
});

test("autoPipeName is deterministic and varies with model", { timeout: 5_000 }, (t) => {
  const other = path.resolve(os.tmpdir(), "other-embed-model.gguf");
  const p1 = autoPipeName(MODEL);
  assert.match(p1, /^\\\\\.\\pipe\\memory-mcp-embed-[0-9a-f]{16}$/);
  assert.equal(p1, autoPipeName(MODEL));
  assert.notEqual(p1, autoPipeName(other));
  withHostEnv(t, "1");
  assert.equal(useEmbedHost(), process.platform === "win32");
});

test("auto mode spawns host once on missing pipe, reuses connection, and respawns after disconnect", { timeout: 5_000, skip: process.platform !== "win32" }, async (t) => {
  const model = path.resolve(os.tmpdir(), `fake-auto-${process.pid}-${++seq}.gguf`);
  withHostEnv(t, "1");
  let spawns = 0;
  let host: EmbedHost | null = null;
  let starting: Promise<void> = Promise.resolve();
  setHostSpawner((pipe, m) => {
    const n = ++spawns;
    starting = startHost(pipe, m, async () => fakeVector(6 + n)).then((h) => { host = h; });
  });
  t.after(async () => { setHostSpawner(); await starting; await host?.close(); });

  assert.deepEqual(await Promise.all([embedViaHost("query", "first", model), embedViaHost("query", "concurrent", model)]), [fakeVector(7), fakeVector(7)]);
  assert.deepEqual(await embedViaHost("query", "second", model), fakeVector(7));
  assert.equal(spawns, 1);

  await host!.close();
  host = null;
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await embedViaHost("query", "after-crash", model), fakeVector(8));
  assert.equal(spawns, 2);
});

test("host with idleMs stays alive while connected and closes after idle timeout", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  let idled = false;
  let markIdle!: () => void;
  const idleDone = new Promise<void>((r) => { markIdle = r; });
  const host = await startHost(pipe, MODEL, async () => fakeVector(9), {
    idleMs: 120,
    onIdle: () => { idled = true; markIdle(); },
  });
  let client: net.Socket | null = null;
  t.after(async () => { client?.destroy(); await host.close(); });

  client = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(pipe).once("connect", () => resolve(s)).once("error", reject);
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(idled, false, "host must not close while a client is connected");

  client.destroy();
  client = null;
  await idleDone;
  assert.equal(idled, true);
  await assert.rejects(new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(pipe).once("connect", () => { s.destroy(); resolve(s); }).once("error", reject);
  }));
});

test("host with idleMs closes when no client ever connects", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  let markIdle!: () => void;
  const idleDone = new Promise<void>((r) => { markIdle = r; });
  const host = await startHost(pipe, MODEL, async () => fakeVector(10), { idleMs: 80, onIdle: () => markIdle() });
  t.after(() => host.close());
  await idleDone;
  await assert.rejects(new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(pipe).once("connect", () => { s.destroy(); resolve(s); }).once("error", reject);
  }));
});

test("failing spawner rejects late-failing and cooldown follow-up requests without respawning", { timeout: 5_000, skip: process.platform !== "win32" }, async (t) => {
  const model = path.resolve(os.tmpdir(), `fake-fail-${process.pid}-${++seq}.gguf`);
  withHostEnv(t, "1");
  let spawns = 0;
  setHostSpawner(() => { spawns++; return new Promise((_, rej) => setTimeout(() => rej(new Error("wmi launch denied")), 150)); }, 60);
  t.after(() => setHostSpawner());
  const t0 = Date.now();
  await Promise.all([assert.rejects(embedViaHost("query", "a", model), /wmi launch denied/), assert.rejects(embedViaHost("index", "b", model), /wmi launch denied/)]);
  await assert.rejects(embedViaHost("query", "c", model), /wmi launch denied/);
  assert.ok(Date.now() - t0 < 2_000); assert.equal(spawns, 1);
  await new Promise((r) => setTimeout(r, 80));
  await assert.rejects(embedViaHost("query", "d", model), /wmi launch denied/);
  assert.equal(spawns, 2);
});

test("configured embed-host timeouts are honored for query and index", { timeout: 5_000 }, async (t) => {
  const pipe = uniquePipe();
  withHostEnv(t, pipe);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const host = await startHost(pipe, MODEL, async (_kind, text) => {
    if (text === "hang") { await gate; return fakeVector(11); }
    return fakeVector(12);
  });
  setModelSpec(MODEL);
  setEmbedHostTimeouts({ embedHostQueryTimeoutMs: 120, embedHostIndexTimeoutMs: 160 });
  t.after(async () => { setEmbedHostTimeouts(); release(); await host.close(); });

  const t0 = Date.now();
  await assert.rejects(embedText("hang"), /embed-host query timed out after 120ms/);
  assert.ok(Date.now() - t0 < 1_500, "query should time out using configured 120ms");

  const t1 = Date.now();
  await assert.rejects(embedBatch(["hang"]), /embed-host index timed out after 160ms/);
  assert.ok(Date.now() - t1 < 1_500, "index should time out using configured 160ms");

  release();
  assert.deepEqual(await embedViaHost("query", "fast", MODEL), fakeVector(12));
});

test("vectorSearch=false skips shared host and worker in CLI and MCP server", { timeout: 15_000 }, async (t) => {
  const pipe = uniquePipe();
  let hostCalls = 0;
  const host = await startHost(pipe, MODEL, async () => { hostCalls++; return fakeVector(13); });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mcp-novec-"));
  let client: Client | undefined;
  t.after(async () => { await client?.close(); await host.close(); cleanupDir(home); });

  const workdir = path.join(home, ".memory-mcp-workdir");
  const defaultDir = path.join(workdir, "default");
  const cfgPath = path.join(workdir, "memory-mcp.json");
  fs.mkdirSync(defaultDir, { recursive: true });
  const writeCfg = (vectorSearch: boolean) => fs.writeFileSync(
    cfgPath,
    JSON.stringify({ profiles: { default: { vectorSearch, model: MODEL, sessionDirs: [] } } }) + "\n",
  );
  writeCfg(true);
  fs.writeFileSync(path.join(defaultDir, "MEMORY.md"), "- uniqueKeywordAlpha lives here\n");

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("MEMORY_MCP_")) env[k] = v;
  Object.assign(env, { HOME: home, USERPROFILE: home, MEMORY_MCP_EMBED_HOST: pipe });

  const cliScript = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const runCli = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [cliScript, ...args], { env, encoding: "utf-8" }, (err, stdout, stderr) => {
      if (err) reject(new Error(`cli failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });

  // Populate live vectors while vectorSearch is enabled, then disable it.
  await runCli(["search", "uniqueKeywordAlpha"]);
  assert.ok(hostCalls > 0, "initial run with vectorSearch=true should populate vectors via shared host");
  const status = JSON.parse(await runCli(["status"])) as { embeddedChunks: number };
  assert.ok(status.embeddedChunks > 0, "index should contain live vectors before disabling vectorSearch");

  writeCfg(false);
  const callsBeforeOff = hostCalls;

  const cliJson = JSON.parse(await runCli(["search", "uniqueKeywordAlpha"])) as { results: Array<{ snippet: string }>; count: number };
  assert.equal(cliJson.count, 1);
  assert.match(cliJson.results[0]!.snippet, /uniqueKeywordAlpha/);
  assert.equal(hostCalls, callsBeforeOff, "CLI search must not call shared embed host when vectorSearch=false");

  const serverScript = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverScript], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr!.on("data", (d: unknown) => { stderr += String(d); });
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);

  const res = await client.callTool({ name: "memory_search", arguments: { query: "uniqueKeywordAlpha" } });
  const srvJson = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { results: Array<{ snippet: string }>; count: number };
  assert.equal(srvJson.count, 1);
  assert.match(srvJson.results[0]!.snippet, /uniqueKeywordAlpha/);
  await client.close();
  client = undefined;
  assert.match(stderr, /worker thread disabled \(vectorSearch=false\)/);
  assert.doesNotMatch(stderr, /embedding worker ready/);
  assert.equal(hostCalls, callsBeforeOff, "MCP server must not spawn worker or call shared embed host when vectorSearch=false");
});
