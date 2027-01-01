import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { validateToolOutput } from "../src/contracts/tool_schemas.mjs";
import { enforceInlinePayloadBudget } from "../src/mcp/payload_budget.mjs";
import { createMcpServer } from "../src/mcp/server.mjs";
import { executeAdapter, normalizeTurnUsage } from "../src/providers/adapter_client.mjs";
import {
  DAEMON_LEDGER_SCHEMA,
  canSafelyTerminateLedgerPid,
  createDaemonLedger,
  isLoopbackHost,
  readDaemonLedger,
  reconcileDaemonEntry,
  writeDaemonLedger,
} from "../src/providers/daemon_ledger.mjs";
import { createLocalManager } from "../src/providers/local_manager.mjs";
import {
  CLIENT_REQUEST_ID_RE,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  MAX_IDEMPOTENCY_ENTRIES,
  canonicalJson,
  computePayloadHash,
  createRequestIdempotencyStore,
} from "../src/router/request_idempotency.mjs";
import { redactSensitiveContent } from "../src/safety/redact.mjs";
import { fastestOfFive } from "./helpers/steady_time.mjs";

function makeTempDir(t, prefix = "fusion-resilience-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeMockCandidates() {
  return [
    {
      id: "llama-server:fast",
      backend_id: "llama-server",
      backend: "llama-server",
      locality: "local",
      tier: "fast",
      cost_tier: "free",
      base_url: "http://127.0.0.1:8080/v1",
      model: "gemma4-26b",
      context_window: 65536,
      reachable: true,
      supports_images: true,
    },
  ];
}

function backendFor(dir, port = 8080) {
  const preset = path.join(dir, "models.ini");
  if (!fs.existsSync(preset)) {
    fs.writeFileSync(preset, "");
  }
  return {
    id: "llama-server",
    backend: "llama-server",
    base_url: `http://127.0.0.1:${port}/v1`,
    auto_manage: true,
    llama_models_preset: preset,
    fast_model: "gemma4-26b",
  };
}

describe("request_idempotency ring buffer and cancel lane", () => {
  it("exports constants, canonicalizes keys deterministically, and strips client_request_id from hash", () => {
    assert.equal(MAX_IDEMPOTENCY_ENTRIES, 1000);
    assert.equal(DEFAULT_IDEMPOTENCY_TTL_MS, 15 * 60 * 1000);
    assert.equal(CLIENT_REQUEST_ID_RE.test("req_01.ab:cd-9"), true);
    assert.equal(CLIENT_REQUEST_ID_RE.test("bad id with spaces"), false);
    assert.equal(CLIENT_REQUEST_ID_RE.test(""), false);
    assert.equal(CLIENT_REQUEST_ID_RE.test("a".repeat(129)), false);

    assert.equal(
      canonicalJson({ b: 2, a: { d: 4, c: 3 }, skip: undefined }),
      canonicalJson({ a: { c: 3, d: 4 }, b: 2 })
    );
    assert.equal(
      computePayloadHash("fusion_delegate", { task: "hi", client_request_id: "id-1" }),
      computePayloadHash("fusion_delegate", { client_request_id: "id-2", task: "hi" })
    );
    assert.notEqual(
      computePayloadHash("fusion_delegate", { task: "hi" }),
      computePayloadHash("fusion_delegate", { task: "bye" })
    );
  });

  it("bounds capacity at 1000 by evicting oldest settled entries while never evicting in-flight entries", async () => {
    const store = createRequestIdempotencyStore({ maxEntries: 1000 });
    let releaseInFlight;
    const gate = new Promise((resolve) => {
      releaseInFlight = resolve;
    });

    const inflightPromise = store.run({
      clientRequestId: "inflight-pin",
      toolName: "fusion_delegate",
      args: { task: "pinned" },
      executeFn: async () => {
        await gate;
        return { ok: true, output: "pinned" };
      },
    });

    for (let i = 0; i < 1050; i += 1) {
      await store.run({
        clientRequestId: `settled-${i}`,
        toolName: "fusion_delegate",
        args: { task: `t-${i}` },
        executeFn: async () => ({ ok: true, output: `r-${i}` }),
      });
    }

    assert.equal(store.size(), 1000);
    assert.ok(store.getEntry("inflight-pin"), "in-flight entry must never be evicted");
    assert.equal(store.getEntry("settled-0"), null, "oldest settled entry should be evicted");
    assert.ok(store.getEntry("settled-1049"), "newest settled entry should remain");

    releaseInFlight();
    const res = await inflightPromise;
    assert.equal(res.status, "executed");
    assert.equal(store.size(), 1000);
  });

  it("coalesces concurrent in-flight requests, replays settled results, respects TTL, and rejects payload mismatch", async () => {
    let now = 1_000_000;
    let executions = 0;
    let releaseFirst;
    const gate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const store = createRequestIdempotencyStore({
      maxEntries: 10,
      ttlMs: 5000,
      nowFn: () => now,
    });

    const first = store.run({
      clientRequestId: "req-coal-1",
      toolName: "fusion_delegate",
      args: { task: "same" },
      executeFn: async () => {
        executions += 1;
        await gate;
        return { ok: true, output: "answer" };
      },
    });
    const second = store.run({
      clientRequestId: "req-coal-1",
      toolName: "fusion_delegate",
      args: { task: "same" },
      executeFn: async () => {
        executions += 1;
        return { ok: true, output: "should-not-run" };
      },
    });
    const mismatch = await store.run({
      clientRequestId: "req-coal-1",
      toolName: "fusion_delegate",
      args: { task: "different" },
      executeFn: async () => {
        executions += 1;
        return { ok: true, output: "should-not-run" };
      },
    });

    assert.deepEqual(mismatch, {
      status: "mismatch",
      isError: true,
      error_code: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
    });

    releaseFirst();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(executions, 1);
    assert.equal(r1.status, "executed");
    assert.equal("idempotent_replay" in r1.result, false, "must not mutate original caller result");
    assert.equal(r2.status, "coalesced_in_flight");
    assert.equal(r2.result.idempotent_replay, "coalesced_in_flight");

    const r3 = await store.run({
      clientRequestId: "req-coal-1",
      toolName: "fusion_delegate",
      args: { task: "same" },
      executeFn: async () => {
        executions += 1;
        return { ok: true, output: "new" };
      },
    });
    assert.equal(executions, 1);
    assert.equal(r3.status, "cached_settled");
    assert.equal(r3.result.idempotent_replay, "cached_settled");

    now += 6000;
    const r4 = await store.run({
      clientRequestId: "req-coal-1",
      toolName: "fusion_delegate",
      args: { task: "same" },
      executeFn: async () => {
        executions += 1;
        return { ok: true, output: "refreshed" };
      },
    });
    assert.equal(executions, 2);
    assert.equal(r4.status, "executed");
    assert.equal(r4.result.output, "refreshed");
  });

  it("cancels synchronously via cancelRequest and supports retry after cancellation", async () => {
    const store = createRequestIdempotencyStore();
    let seenAborted = false;
    const running = store.run({
      clientRequestId: "cancel-me",
      toolName: "fusion_delegate",
      args: { task: "slow" },
      executeFn: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              seenAborted = true;
              reject(signal.reason);
            },
            { once: true }
          );
        }),
    });

    // Allow microtask launch so executeFn attaches its abort listener.
    await Promise.resolve();
    // No await in between: the abort was seen before the call returned, so it is synchronous.
    const cancelled = store.cancelRequest("cancel-me", "user aborted");
    assert.equal(cancelled, true);
    assert.equal(seenAborted, true);
    const others = Array.from({ length: 5 }, (_, i) =>
      store.run({
        clientRequestId: `other-${i}`,
        toolName: "fusion_delegate",
        args: { task: "slow" },
        executeFn: (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      }).catch(() => {})
    );
    await Promise.resolve();
    let next = 0;
    const elapsedMs = fastestOfFive(() => assert.equal(store.cancelRequest(`other-${next++}`, "user aborted"), true));
    assert.ok(elapsedMs < 50, `expected a quick cancel, took ${elapsedMs}ms`);
    await Promise.all(others);
    await assert.rejects(running, (err) => err?.aborted === true && err?.clientRequestCancelled === true);
    assert.equal(store.size(), 0);

    // Pre-start cancel before microtask executes must skip executeFn completely.
    let preStartRan = false;
    const preStart = store.run({
      clientRequestId: "cancel-pre-start",
      toolName: "fusion_delegate",
      args: { task: "skip" },
      executeFn: async () => {
        preStartRan = true;
        return { ok: true };
      },
    });
    assert.equal(store.cancelRequest("cancel-pre-start", "too late"), true);
    await assert.rejects(preStart, (err) => err?.aborted === true && err?.clientRequestCancelled === true);
    assert.equal(preStartRan, false);
    assert.equal(store.size(), 0);

    const retry = await store.run({
      clientRequestId: "cancel-me",
      toolName: "fusion_delegate",
      args: { task: "slow" },
      executeFn: async () => ({ ok: true, output: "recovered" }),
    });
    assert.equal(retry.status, "executed");
    assert.equal(retry.result.output, "recovered");
  });

  it("integrates idempotency, mismatch rejection, invalid key -32602, and fast cancel lane in createMcpServer", async (t) => {
    const dir = makeTempDir(t);
    const cfg = validateConfig({ active_preset: "local-only" }).config;
    let llmCalls = 0;
    let releaseBlocked;
    let blockNext = false;

    const server = createMcpServer({
      config: cfg,
      configDir: dir,
      spillDir: path.join(dir, "spill"),
      maxConcurrency: 1,
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
      send: () => {},
      deps: {
        probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
        probeLocalEndpoints: async () => [],
        detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
        callLlm: async (req) => {
          llmCalls += 1;
          if (blockNext) {
            blockNext = false;
            await new Promise((resolve, reject) => {
              releaseBlocked = resolve;
              req.signal?.addEventListener("abort", () => reject(req.signal.reason || new Error("aborted")), {
                once: true,
              });
            });
          }
          return {
            ok: true,
            model: req.model,
            text: `reply-${llmCalls}`,
            usage: { promptTokens: 5, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 2,
          };
        },
      },
    });

    const badKey = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "hi", client_request_id: "invalid id!" },
        },
      },
      { emit: false }
    );
    assert.equal(badKey.error?.code, -32602);

    const first = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "hi", client_request_id: "mcp-key-1" },
        },
      },
      { emit: false }
    );
    assert.equal(first.result.isError, false);
    assert.equal(llmCalls, 1);
    assert.deepEqual(validateToolOutput("fusion_delegate", first.result.structuredContent).errors, []);

    const replay = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "hi", client_request_id: "mcp-key-1" },
        },
      },
      { emit: false }
    );
    assert.equal(replay.result.isError, false);
    assert.equal(llmCalls, 1);
    assert.equal(replay.result.structuredContent.idempotent_replay, "cached_settled");
    assert.deepEqual(validateToolOutput("fusion_delegate", replay.result.structuredContent).errors, []);

    const mismatch = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "changed", client_request_id: "mcp-key-1" },
        },
      },
      { emit: false }
    );
    assert.equal(mismatch.result.isError, true);
    assert.equal(llmCalls, 1);
    const mismatchBody = JSON.parse(mismatch.result.content[0].text);
    assert.equal(mismatchBody.error_code, "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");

    blockNext = true;
    const inflight = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "slow-job", client_request_id: "mcp-cancel-1" },
        },
      },
      { emit: false }
    );
    await new Promise((r) => setTimeout(r, 20));
    await server.handleMessage(
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { clientRequestId: "mcp-cancel-1", reason: "fast cancel" },
      },
      { emit: false }
    );
    const cancelledRes = await inflight;
    assert.equal(cancelledRes, null);
    if (releaseBlocked) releaseBlocked();
  });
});

describe("daemon_ledger and local_manager integration", () => {
  it("enforces loopback-only hosts, prunes dead PIDs, reuses healthy entries, and guards PID reuse", async (t) => {
    const dir = makeTempDir(t);
    const ledgerPath = path.join(dir, "daemon-ledger.json");

    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("localhost"), false);
    assert.equal(isLoopbackHost("192.0.2.10"), false);

    assert.throws(
      () =>
        writeDaemonLedger(ledgerPath, {
          schema: DAEMON_LEDGER_SCHEMA,
          entries: { "8080": { pid: 1234, host: "192.0.2.10", port: 8080, started_at_ms: 1, model_alias: "x" } },
        }),
      /non-loopback/i
    );

    writeDaemonLedger(ledgerPath, {
      schema: DAEMON_LEDGER_SCHEMA,
      entries: { "8080": { pid: 999999, host: "127.0.0.1", port: 8080, started_at_ms: 10, model_alias: "gemma4-26b" } },
    });

    const pruned = await reconcileDaemonEntry({
      ledgerPath,
      port: 8080,
      pidAliveFn: () => false,
      fetchFn: async () => {
        throw new Error("should not probe dead PID");
      },
    });
    assert.deepEqual(pruned, { alive: false, pruned: true, entry: null });
    assert.deepEqual(readDaemonLedger(ledgerPath).entries, {});

    writeDaemonLedger(ledgerPath, {
      schema: DAEMON_LEDGER_SCHEMA,
      entries: { "8080": { pid: 4242, host: "127.0.0.1", port: 8080, started_at_ms: 20, model_alias: "gemma4-26b" } },
    });

    const alive = await reconcileDaemonEntry({
      ledgerPath,
      port: 8080,
      pidAliveFn: () => true,
      fetchFn: async (url) => ({ ok: url.endsWith("/health"), status: 200 }),
    });
    assert.equal(alive.alive, true);
    assert.equal(alive.pruned, false);
    assert.equal(alive.entry.pid, 4242);

    const unhealthy = await reconcileDaemonEntry({
      ledgerPath,
      port: 8080,
      pidAliveFn: () => true,
      fetchFn: async () => ({ ok: false, status: 500 }),
    });
    assert.deepEqual(unhealthy, {
      alive: false,
      pruned: true,
      entry: null,
      reason: "unhealthy_or_recycled_pid",
    });
    assert.deepEqual(readDaemonLedger(ledgerPath).entries, {});

    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async (url) => ({ ok: url.endsWith("/health"), status: url.endsWith("/health") ? 200 : 404 }),
      }),
      true
    );
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async (url) => ({ ok: url.endsWith("/props"), status: url.endsWith("/props") ? 200 : 404 }),
      }),
      true
    );
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async () => ({ ok: false, status: 404 }),
      }),
      false
    );
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "192.0.2.10",
        port: 8080,
        fetchFn: async () => ({ ok: true, status: 200 }),
      }),
      false
    );
  });

  it("wires daemon ledger into local_manager for record, healthy reuse, dead-PID prune, and stop cleanup", async (t) => {
    const dir = makeTempDir(t);
    const ledgerPath = path.join(dir, "custom-ledger.json");
    const ledger = createDaemonLedger({ ledgerPath, pidAliveFn: () => true });

    // 1. Healthy ledger entry reuses existing server without spawning even when /models is down
    ledger.record({ pid: 5151, host: "127.0.0.1", port: 8080, model_alias: "gemma4-26b" });
    let spawns = 0;
    const reuseManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      pollIntervalMs: 5,
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: (pid) => pid === 5151,
      spawn: () => {
        spawns += 1;
        throw new Error("should not spawn when ledger entry is alive");
      },
      safeFetch: async (url) => ({ ok: url.endsWith("/health"), status: url.endsWith("/health") ? 200 : 503 }),
    });
    assert.deepEqual(await reuseManager.ensureRunning(backendFor(dir)), { startedByUs: false });
    assert.equal(spawns, 0);

    // 2. Dead PID is pruned, fresh server is spawned, recorded, and removed on stopAllAsync
    ledger.record({ pid: 999998, host: "127.0.0.1", port: 8080, model_alias: "stale" });
    let serverUp = false;
    const spawnManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      pollIntervalMs: 5,
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: () => false,
      spawn: () => {
        spawns += 1;
        serverUp = true;
        const proc = new EventEmitter();
        proc.pid = 7777;
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        return proc;
      },
      safeFetch: async () => ({ ok: serverUp, status: serverUp ? 200 : 503 }),
    });
    assert.deepEqual(await spawnManager.ensureRunning(backendFor(dir)), { startedByUs: true });
    assert.equal(spawns, 1);
    const saved = readDaemonLedger(ledgerPath);
    assert.equal(saved.entries["8080"].pid, 7777);
    assert.equal(saved.entries["8080"].host, "127.0.0.1");

    await spawnManager.stopAllAsync();
    assert.equal("8080" in readDaemonLedger(ledgerPath).entries, false);
  });
});

describe("normalizeTurnUsage and adapter_client integration", () => {
  it("handles delta mode, cumulative monotonic deltas, and session reset/compaction clamp", () => {
    assert.deepEqual(
      normalizeTurnUsage(null, { prompt_tokens: 120.7, completion_tokens: -5 }, "delta"),
      {
        prompt_tokens: 120,
        completion_tokens: 0,
        total_tokens: 120,
        baseline: { prompt_tokens: 120, completion_tokens: 0 },
      }
    );

    const t1 = normalizeTurnUsage(null, { input_tokens: 100, output_tokens: 20 }, "cumulative");
    assert.deepEqual(t1, {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      baseline: { prompt_tokens: 100, completion_tokens: 20 },
    });

    const t2 = normalizeTurnUsage(t1.baseline, { input_tokens: 260, output_tokens: 55 }, "cumulative");
    assert.deepEqual(t2, {
      prompt_tokens: 160,
      completion_tokens: 35,
      total_tokens: 195,
      baseline: { prompt_tokens: 260, completion_tokens: 55 },
    });

    const t3Reset = normalizeTurnUsage(t2.baseline, { input_tokens: 80, output_tokens: 15 }, "cumulative");
    assert.deepEqual(t3Reset, {
      prompt_tokens: 80,
      completion_tokens: 15,
      total_tokens: 95,
      baseline: { prompt_tokens: 80, completion_tokens: 15 },
    });
  });

  it("normalizes cumulative usage inside executeAdapter when usage_accounting_mode is cumulative", async () => {
    const adapter = {
      id: "cum-http",
      type: "http",
      url: "http://127.0.0.1:9455/rpc",
      capabilities: {
        modalities: ["compute"],
        locality: "local",
        cost_tier: "free",
        tier: "compute",
        usage_accounting_mode: "cumulative",
      },
    };
    const res = await executeAdapter(
      {
        adapter,
        operation: "dispatch",
        payload: {},
        previousUsageTotals: { prompt_tokens: 100, completion_tokens: 25 },
      },
      {
        safeFetch: async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            status: "ok",
            result: { usage: { prompt_tokens: 140, completion_tokens: 45 } },
          }),
        }),
      }
    );
    assert.deepEqual(res.result.usage, {
      prompt_tokens: 40,
      completion_tokens: 20,
      total_tokens: 60,
    });
    assert.deepEqual(res.usageBaseline, { prompt_tokens: 140, completion_tokens: 45 });
  });
});

describe("Cycle-2 EGM audit regressions", () => {
  it("redacts string control fields, and gives the whole answer when the limit has no room for the path", (t) => {
    const dir = makeTempDir(t);
    const fakeKey = ["sk", "TEST", "AbCdEfGhIjKlMnOpQrSt1234"].join("-");
    const hugePath = path.join(dir, "d".repeat(1200), "spill.json");

    const res = enforceInlinePayloadBudget(
      {
        ok: true,
        error_code: `ERR_${fakeKey}`,
        verdict: { nested: "should-be-dropped" },
        receipt_id: `rcpt_${"r".repeat(150)}`,
        provider: `prov_${"p".repeat(150)}`,
        model: `mod_${"m".repeat(150)}`,
        route_tier: "deep",
        output: "z".repeat(4000),
      },
      {
        maxBytes: 1024,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => redactSensitiveContent(s).text,
        writeSpillFileFn: () => ({ path: hugePath, error: `fail ${fakeKey}` }),
      }
    );

    assert.equal(res.text.includes(fakeKey), false);
    assert.equal(JSON.parse(res.text).output, "z".repeat(4000));
    assert.equal(res.truncated, false);
    assert.equal(res.spillPath, null);

    const errRes = enforceInlinePayloadBudget(
      {
        ok: false,
        error_code: `CODE ${fakeKey}`,
        output: "x".repeat(9000),
      },
      {
        maxBytes: 8000,
        spillDir: dir,
        toolName: "fusion_delegate",
        redactFn: (s) => redactSensitiveContent(s).text,
        writeSpillFileFn: () => ({ path: null, error: `disk error ${fakeKey}` }),
      }
    );
    const errParsed = JSON.parse(errRes.text);
    assert.equal(errRes.text.includes(fakeKey), false);
    assert.ok(errParsed.error_code.includes("[REDACTED_TOKEN]"));
    assert.ok(errParsed.spillover_write_error.includes("[REDACTED_TOKEN]"));
  });

  it("redacts structuredContent on fast path and handles snake_case client_request_id cancel", async (t) => {
    const dir = makeTempDir(t);
    const fakeKey = ["sk", "TEST", "ZzYyXxWwVvUuTtSsRrQq9876"].join("-");
    const cfg = validateConfig({ active_preset: "local-only" }).config;
    let releaseSlow;
    let slowNext = false;

    const server = createMcpServer({
      config: cfg,
      configDir: dir,
      spillDir: path.join(dir, "spill"),
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
      send: () => {},
      deps: {
        probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
        probeLocalEndpoints: async () => [],
        detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
        callLlm: async (req) => {
          if (slowNext) {
            slowNext = false;
            await new Promise((resolve, reject) => {
              releaseSlow = resolve;
              req.signal?.addEventListener("abort", () => reject(req.signal.reason || new Error("aborted")), {
                once: true,
              });
            });
          }
          return {
            ok: true,
            model: req.model,
            text: `small reply ${fakeKey}`,
            usage: { promptTokens: 5, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 1,
          };
        },
      },
    });

    const fastRes = await server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "fusion_delegate", arguments: { task: "echo" } },
      },
      { emit: false }
    );
    assert.equal(fastRes.result.isError, false);
    assert.equal(fastRes.result.content[0].text.includes(fakeKey), false);
    assert.equal(JSON.stringify(fastRes.result.structuredContent).includes(fakeKey), false);
    assert.ok(fastRes.result.structuredContent.output.includes("[REDACTED_TOKEN]"));

    slowNext = true;
    const inflight = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "slow", client_request_id: "snake-cancel-1" },
        },
      },
      { emit: false }
    );
    await new Promise((r) => setTimeout(r, 20));
    await server.handleMessage(
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { client_request_id: "snake-cancel-1", reason: "snake_case cancel" },
      },
      { emit: false }
    );
    assert.equal(await inflight, null);
    if (releaseSlow) releaseSlow();
  });

  it("cleans up sync throws, isolates coalesced waiter abort, and enforces IDEMPOTENCY_STORE_FULL", async () => {
    const store = createRequestIdempotencyStore({ maxEntries: 2 });

    await assert.rejects(
      store.run({
        clientRequestId: "sync-boom",
        toolName: "fusion_delegate",
        args: { task: "boom" },
        executeFn: () => {
          throw new Error("sync boom");
        },
      }),
      /sync boom/
    );
    assert.equal(store.size(), 0);

    let releaseShared;
    const sharedGate = new Promise((resolve) => {
      releaseShared = resolve;
    });
    let sharedAborted = false;
    const controllerA = new AbortController();
    const controllerB = new AbortController();

    const pA = store.run({
      clientRequestId: "shared-1",
      toolName: "fusion_delegate",
      args: { task: "work" },
      callerSignal: controllerA.signal,
      executeFn: async (sig) => {
        sig.addEventListener("abort", () => {
          sharedAborted = true;
        });
        await sharedGate;
        return { ok: true, output: "shared-ok" };
      },
    });
    const pB = store.run({
      clientRequestId: "shared-1",
      toolName: "fusion_delegate",
      args: { task: "work" },
      callerSignal: controllerB.signal,
      executeFn: async () => ({ ok: true, output: "should-not-run" }),
    });

    const p2 = store.run({
      clientRequestId: "fill-2",
      toolName: "fusion_delegate",
      args: { task: "fill" },
      executeFn: async () => {
        await sharedGate;
        return { ok: true, output: "fill-ok" };
      },
    });

    await assert.rejects(
      store.run({
        clientRequestId: "overflow-3",
        toolName: "fusion_delegate",
        args: { task: "overflow" },
        executeFn: async () => ({ ok: true }),
      }),
      (err) => err?.code === "IDEMPOTENCY_STORE_FULL"
    );

    controllerA.abort(new Error("waiter A left"));
    await assert.rejects(pA, (err) => err?.aborted === true);
    assert.equal(sharedAborted, false, "aborting one waiter must not cancel shared execution");

    releaseShared();
    const [resB, res2] = await Promise.all([pB, p2]);
    assert.equal(resB.status, "coalesced_in_flight");
    assert.equal(resB.result.output, "shared-ok");
    assert.equal(res2.status, "executed");
    assert.equal(store.size(), 2);
  });

  it("rejects non-llama JSON bodies in canSafelyTerminateLedgerPid and normalizes cumulative input/output tokens", async () => {
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async (url) => ({
          ok: true,
          status: 200,
          json: async () => (url.endsWith("/health") ? { ok: true, service: "nginx" } : { hello: "world" }),
        }),
      }),
      false
    );
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async (url) => ({
          ok: true,
          status: 200,
          json: async () => (url.endsWith("/health") ? { status: "ok" } : {}),
        }),
      }),
      true
    );
    assert.equal(
      await canSafelyTerminateLedgerPid({
        host: "127.0.0.1",
        port: 8080,
        fetchFn: async (url) => ({
          ok: url.endsWith("/props"),
          status: url.endsWith("/props") ? 200 : 404,
          json: async () => ({ default_generation_settings: { n_ctx: 8192 } }),
        }),
      }),
      true
    );

    const adapter = {
      id: "cum-io-http",
      type: "http",
      url: "http://127.0.0.1:9456/rpc",
      capabilities: {
        modalities: ["compute"],
        locality: "local",
        cost_tier: "free",
        tier: "compute",
        usage_accounting_mode: "cumulative",
      },
    };
    const res = await executeAdapter(
      {
        adapter,
        operation: "dispatch",
        payload: {},
        previousUsageTotals: { input_tokens: 100, output_tokens: 25 },
      },
      {
        safeFetch: async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            status: "ok",
            result: { usage: { input_tokens: 140, output_tokens: 45 } },
          }),
        }),
      }
    );
    assert.deepEqual(res.result.usage, {
      input_tokens: 40,
      output_tokens: 20,
      prompt_tokens: 40,
      completion_tokens: 20,
      total_tokens: 60,
    });
    assert.deepEqual(res.usageBaseline, { prompt_tokens: 140, completion_tokens: 45 });
  });

  it("preserves oldest valid settled replay at full capacity and tags custom AbortError on cancelRequest", async () => {
    const store = createRequestIdempotencyStore({ maxEntries: 2 });
    let k1Calls = 0;

    await store.run({
      clientRequestId: "k1",
      toolName: "fusion_delegate",
      args: { task: "first" },
      executeFn: async () => {
        k1Calls += 1;
        return { ok: true, output: "v1" };
      },
    });
    await store.run({
      clientRequestId: "k2",
      toolName: "fusion_delegate",
      args: { task: "second" },
      executeFn: async () => ({ ok: true, output: "v2" }),
    });

    const replayK1 = await store.run({
      clientRequestId: "k1",
      toolName: "fusion_delegate",
      args: { task: "first" },
      executeFn: async () => {
        k1Calls += 1;
        return { ok: true, output: "should-not-rerun" };
      },
    });
    assert.equal(k1Calls, 1);
    assert.equal(replayK1.status, "cached_settled");
    assert.equal(replayK1.result.output, "v1");
    assert.equal(replayK1.result.idempotent_replay, "cached_settled");

    const customAbortRun = store.run({
      clientRequestId: "custom-abort-1",
      toolName: "fusion_delegate",
      args: { task: "wait" },
      executeFn: (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const plainAbort = new Error("custom abort");
              plainAbort.name = "AbortError";
              reject(plainAbort);
            },
            { once: true }
          );
        }),
    });
    await Promise.resolve();
    assert.equal(store.cancelRequest("custom-abort-1", "client cancel"), true);
    await assert.rejects(
      customAbortRun,
      (err) => err?.name === "AbortError" && err?.clientRequestCancelled === true
    );
  });

  it("guards orphaned ledger server termination via canSafelyTerminate and integrates with withMagnitudeLease", async (t) => {
    const dir = makeTempDir(t);
    const ledgerPath = path.join(dir, "orphan-ledger.json");
    const ledger = createDaemonLedger({ ledgerPath, pidAliveFn: () => true });

    // 1. No entry -> no_entry
    const killed = [];
    const emptyManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: () => true,
      killPid: (pid) => killed.push(pid),
      safeFetch: async () => ({ ok: false, status: 404 }),
    });
    assert.deepEqual(await emptyManager.stopOrphanedLedgerServer(8080), {
      stopped: false,
      pruned: false,
      reason: "no_entry",
    });
    assert.deepEqual(killed, []);

    // 2. Dead PID -> pruned without killPid
    ledger.record({ pid: 999111, host: "127.0.0.1", port: 8080, model_alias: "stale" });
    const deadManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: () => false,
      killPid: (pid) => killed.push(pid),
      safeFetch: async () => {
        throw new Error("should not probe dead PID");
      },
    });
    assert.deepEqual(await deadManager.stopOrphanedLedgerServer(8080), {
      stopped: false,
      pruned: true,
      reason: "dead_pid",
    });
    assert.equal("8080" in readDaemonLedger(ledgerPath).entries, false);
    assert.deepEqual(killed, []);

    // 3. Alive PID but /health and /props fail -> pid_reuse_guard_blocked, no kill
    ledger.record({ pid: 6060, host: "127.0.0.1", port: 8080, model_alias: "recycled" });
    const blockedManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: (pid) => pid === 6060,
      killPid: (pid) => killed.push(pid),
      safeFetch: async () => ({ ok: false, status: 404 }),
    });
    assert.deepEqual(await blockedManager.stopOrphanedLedgerServer(8080), {
      stopped: false,
      pruned: false,
      reason: "pid_reuse_guard_blocked",
    });
    assert.deepEqual(killed, []);
    assert.equal(readDaemonLedger(ledgerPath).entries["8080"].pid, 6060);

    // 4. Alive PID and /health confirms llama-server -> kills exact PID and removes entry
    const safeManager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: (pid) => pid === 6060,
      killPid: (pid) => killed.push(pid),
      safeFetch: async (url) => ({
        ok: url.endsWith("/health"),
        status: url.endsWith("/health") ? 200 : 404,
        json: async () => (url.endsWith("/health") ? { status: "ok" } : {}),
      }),
    });
    assert.deepEqual(await safeManager.stopOrphanedLedgerServer(8080), {
      stopped: true,
      pruned: true,
      pid: 6060,
    });
    assert.deepEqual(killed, [6060]);
    assert.equal("8080" in readDaemonLedger(ledgerPath).entries, false);

    // 5. withMagnitudeLease stops idle orphaned server when guard passes, blocks when guard fails
    ledger.record({ pid: 7070, host: "127.0.0.1", port: 8080, model_alias: "gemma4-26b" });
    const backend = backendFor(dir, 8080);
    const leaseKilledBlocked = [];
    let healthPhase = "reuse";
    const orphanLeaseMgr = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      pollIntervalMs: 5,
      vramDrainPollMs: 5,
      env: { FUSION_CONFIG_DIR: dir },
      ledgerPath,
      pidAliveFn: (pid) => pid === 7070,
      killPid: (pid) => leaseKilledBlocked.push(pid),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      probeHardware: async () => ({ accelerator: "cpu-only" }),
      safeFetch: async (url) => {
        if (url.endsWith("/models")) {
          return healthPhase === "reuse"
            ? { ok: false, status: 503 }
            : { ok: true, status: 200, json: async () => ({ data: [] }) };
        }
        if (url.endsWith("/health")) {
          return healthPhase === "reuse" || healthPhase === "stop_ok"
            ? { ok: true, status: 200, json: async () => ({ status: "ok" }) }
            : { ok: false, status: 404 };
        }
        return { ok: false, status: 404 };
      },
    });
    assert.deepEqual(await orphanLeaseMgr.ensureRunning(backend), { startedByUs: false });
    healthPhase = "stop_blocked";
    await orphanLeaseMgr.withMagnitudeLease({ magnitude_exe: "magnitude" }, async () => "ok");
    assert.deepEqual(leaseKilledBlocked, []);
    assert.equal(readDaemonLedger(ledgerPath).entries["8080"].pid, 7070);

    healthPhase = "stop_ok";
    await orphanLeaseMgr.withMagnitudeLease({ magnitude_exe: "magnitude" }, async () => "ok");
    assert.deepEqual(leaseKilledBlocked, [7070]);
    assert.equal("8080" in readDaemonLedger(ledgerPath).entries, false);
  });
});

describe("inFlightLedger, single-GPU FIFO cancellation, and static manifest hash", () => {
  it("coalesces concurrent client_request_id calls without double-reserving inFlightLedger and preserves tools manifest hash", async (t) => {
    const cfg = validateConfig({ active_preset: "local-only" }).config;
    const spillDir = makeTempDir(t, "fb-idem-lattice-");
    let llmCalls = 0;
    let peakInFlightLocal = 0;
    let releaseLlm;
    const llmStarted = new Promise((resolve) => {
      releaseLlm = resolve;
    });
    let allowFinish;
    const finishGate = new Promise((resolve) => {
      allowFinish = resolve;
    });

    const server = createMcpServer({
      config: cfg,
      spillDir,
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "nvidia", gpu_count: 1, gpus: [{ index: 0 }] },
      send: () => {},
      deps: {
        callLlm: async (req) => {
          llmCalls += 1;
          peakInFlightLocal = Math.max(
            peakInFlightLocal,
            server.context.inFlightLedger.snapshot().inFlightLocal
          );
          releaseLlm();
          await finishGate;
          return {
            ok: true,
            model: req.model,
            text: "single execution result",
            usage: { promptTokens: 5, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          };
        },
      },
    });

    const hashBefore = server.context.getToolsManifestHash();
    const p1 = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "same-task", client_request_id: "coalesce-lattice-1" },
        },
      },
      { emit: false }
    );
    const p2 = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "same-task", client_request_id: "coalesce-lattice-1" },
        },
      },
      { emit: false }
    );

    await llmStarted;
    assert.equal(server.context.getToolsManifestHash(), hashBefore);
    assert.equal(server.context.inFlightLedger.snapshot().inFlightLocal, 1);
    allowFinish();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(llmCalls, 1);
    assert.equal(peakInFlightLocal, 1);
    assert.equal(r1.result.isError, false);
    assert.equal(r2.result.isError, false);
    assert.deepEqual(server.context.inFlightLedger.snapshot(), {
      inFlightTotal: 0,
      inFlightLocal: 0,
      reservedUsd: 0,
    });
    assert.equal(server.context.getToolsManifestHash(), hashBefore);
  });

  it("notifications/cancelled aborts active local call, releases inFlightLedger, and advances single-GPU FIFO queue", async (t) => {
    const cfg = validateConfig({ active_preset: "local-only" }).config;
    const spillDir = makeTempDir(t, "fb-cancel-fifo-");
    let firstStarted;
    const firstStartedP = new Promise((resolve) => {
      firstStarted = resolve;
    });
    let callIdx = 0;

    const server = createMcpServer({
      config: cfg,
      spillDir,
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "nvidia", gpu_count: 1, gpus: [{ index: 0 }] },
      send: () => {},
      deps: {
        callLlm: async (req) => {
          callIdx += 1;
          if (callIdx === 1) {
            firstStarted();
            return new Promise((_resolve, reject) => {
              req.signal.addEventListener(
                "abort",
                () => {
                  const err = new Error("aborted by cancel lane");
                  err.name = "AbortError";
                  err.aborted = true;
                  reject(err);
                },
                { once: true }
              );
            });
          }
          return {
            ok: true,
            model: req.model,
            text: "second queued turn completed",
            usage: { promptTokens: 4, completionTokens: 4 },
            estimatedCostUsd: 0,
            latencyMs: 2,
          };
        },
      },
    });

    const hashBefore = server.context.getToolsManifestHash();
    const firstP = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 201,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "hang-me", client_request_id: "cancel-fifo-1" },
        },
      },
      { emit: false }
    );
    await firstStartedP;

    const secondP = server.handleMessage(
      {
        jsonrpc: "2.0",
        id: 202,
        method: "tools/call",
        params: {
          name: "fusion_delegate",
          arguments: { task: "after-cancel", client_request_id: "cancel-fifo-2" },
        },
      },
      { emit: false }
    );
    await new Promise((r) => setTimeout(r, 20));

    // Cancel via client_request_id cancel lane
    await server.handleMessage(
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { client_request_id: "cancel-fifo-1", reason: "user aborted" },
      },
      { emit: false }
    );

    const [r1, r2] = await Promise.all([firstP, secondP]);
    assert.equal(r1, null);
    assert.equal(r2.result.isError, false);
    assert.equal(r2.result.structuredContent.output, "second queued turn completed");
    assert.deepEqual(server.context.inFlightLedger.snapshot(), {
      inFlightTotal: 0,
      inFlightLocal: 0,
      reservedUsd: 0,
    });
    assert.equal(server.context.getToolsManifestHash(), hashBefore);

    // Also verify cancellation via JSON-RPC requestId releases inFlightLedger cleanly
    let thirdStarted;
    const thirdStartedP = new Promise((resolve) => {
      thirdStarted = resolve;
    });
    const server2 = createMcpServer({
      config: cfg,
      spillDir,
      candidates: makeMockCandidates(),
      hardware: { gpuVendor: "nvidia", gpu_count: 1, gpus: [{ index: 0 }] },
      send: () => {},
      deps: {
        callLlm: async (req) => {
          thirdStarted();
          return new Promise((_resolve, reject) => {
            req.signal.addEventListener(
              "abort",
              () => {
                const err = new Error("aborted by requestId");
                err.name = "AbortError";
                err.aborted = true;
                reject(err);
              },
              { once: true }
            );
          });
        },
      },
    });
    const thirdP = server2.handleMessage(
      {
        jsonrpc: "2.0",
        id: 301,
        method: "tools/call",
        params: { name: "fusion_delegate", arguments: { task: "hang-rpc-id" } },
      },
      { emit: false }
    );
    await thirdStartedP;
    await server2.handleMessage(
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 301, reason: "rpc cancel" },
      },
      { emit: false }
    );
    assert.equal(await thirdP, null);
    assert.deepEqual(server2.context.inFlightLedger.snapshot(), {
      inFlightTotal: 0,
      inFlightLocal: 0,
      reservedUsd: 0,
    });
  });

  it("reconcileDaemonEntry preserves live llama-server entry when /health returns 503 loading", async (t) => {
    const dir = makeTempDir(t, "fb-daemon-503-");
    const ledgerPath = path.join(dir, "daemon-ledger.json");
    writeDaemonLedger(ledgerPath, {
      entries: {
        8080: {
          pid: 4242,
          host: "127.0.0.1",
          port: 8080,
          started_at_ms: Date.now(),
          model_alias: "gemma4-26b",
        },
      },
    });
    const res = await reconcileDaemonEntry({
      ledgerPath,
      port: 8080,
      pidAliveFn: () => true,
      fetchFn: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(res.alive, false);
    assert.equal(res.pruned, false);
    assert.equal(res.reason, "loading");
    assert.equal(readDaemonLedger(ledgerPath).entries["8080"]?.pid, 4242);
  });
});
