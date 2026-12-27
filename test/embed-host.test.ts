import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { startHost, type EmbedHost } from "../src/embed-host.js";
import { embedViaHost } from "../src/embed-client.js";
import { embedBatch, isModelReady, preloadModel, setModelSpec } from "../src/embedding.js";
import { fakeVector } from "./test-utils.js";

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
