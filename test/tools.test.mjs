import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import vm from "node:vm";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { clearEndpointCache, probeLocalEndpoints } from "../src/discovery/endpoints.mjs";
import { createMcpServer, startMcpServer } from "../src/mcp/server.mjs";
import { TOOL_SCHEMAS, validateToolArguments, validateToolOutput } from "../src/contracts/tool_schemas.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { callLlm, normalizeImageAttachments } from "../src/providers/llm_client.mjs";
import { arbitrateCritiques, parseCritiqueVerdict, runCritiqueTool } from "../src/tools/critique.mjs";
import { runDispatchTool } from "../src/tools/dispatch.mjs";
import { runFanoutTool } from "../src/tools/fanout.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Fixed readings, so that fusion_status size tests do not depend on the PC they run on.
const COMPACT_STATUS_HARDWARE = {
  platform: "win32",
  accelerator: "nvidia",
  gpu_vendor: "nvidia",
  gpu_count: 1,
  total_vram_mib: 12231,
  free_vram_mib: 8192,
  total_ram_mib: 32768,
  free_ram_mib: 16384,
  power_source: "ac",
  battery_percent: 100,
  gpu_temp_c: 60,
  gpus: [{ index: 0, name: "RTX 5070", vendor: "nvidia", total_vram_mib: 12231, free_vram_mib: 8192 }],
};

function makeMockCandidates() {
  return [
    {
      candidate_id: "local:fast",
      backend_id: "llama-server",
      backend: "llama-server",
      provider: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      model: "gemma4-26b",
      modalities: ["text", "image"],
      locality: "local",
      cost_tier: "free",
      tier: "fast",
      context_window: 65536,
      reachable: true,
    },
    {
      candidate_id: "local:deep",
      backend_id: "llama-server",
      backend: "llama-server",
      provider: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      model: "qwen3.8-27b",
      modalities: ["text"],
      locality: "local",
      cost_tier: "free",
      tier: "deep",
      context_window: 65536,
      reachable: true,
    },
    {
      candidate_id: "openai:deep",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "mock-key",
      model: "gpt-4.1-mini",
      modalities: ["text", "image"],
      locality: "cloud",
      cost_tier: "low",
      tier: "deep",
      context_window: 128000,
      reachable: true,
    },
  ];
}

describe("MCP Server Registration & Validation (G11)", () => {
  it("registers only 4 core tools without adapters and activates fusion_dispatch only when >=1 adapter is enabled", async () => {
    const dir = makeTempDir("fusion-mcp-reg-");
    try {
      const noAdapterCfg = validateConfig({ active_preset: "local-only", adapters: [] }).config;
      const serverNoAdapter = createMcpServer({
        config: noAdapterCfg,
        configDir: dir,
        send: () => {},
      });

      const list1 = await serverNoAdapter.handleMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { emit: false }
      );
      const names1 = list1.result.tools.map((t) => t.name);
      assert.deepEqual(names1, [
        "fusion_status",
        "fusion_delegate",
        "fusion_critique",
        "fusion_fanout",
      ]);

      // Calling unregistered fusion_dispatch fails with -32601
      const unregCall = await serverNoAdapter.handleMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "fusion_dispatch", arguments: { operation: "probe" } },
        },
        { emit: false }
      );
      assert.equal(unregCall.error.code, -32601);

      // With >=1 enabled adapter, fusion_dispatch appears in tools/list
      const withAdapterCfg = validateConfig({
        active_preset: "research-multicloud",
        adapters: [
          {
            id: "mock-cli",
            type: "cli",
            command: process.execPath,
            args: [
              "-e",
              "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const r=JSON.parse(d);process.stdout.write(JSON.stringify({schema_version:1,ok:true,status:'ok',result:{op:r.operation,ok:true}}));});",
            ],
            enabled: true,
          },
        ],
      }).config;

      const serverWithAdapter = createMcpServer({
        config: withAdapterCfg,
        configDir: dir,
        send: () => {},
      });

      const list2 = await serverWithAdapter.handleMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
        { emit: false }
      );
      const names2 = list2.result.tools.map((t) => t.name);
      assert.ok(names2.includes("fusion_dispatch"));
      assert.equal(names2.length, 5);

      const dispatchRes = await serverWithAdapter.handleMessage(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "fusion_dispatch",
            arguments: { adapter_id: "mock-cli", operation: "probe", payload: {} },
          },
        },
        { emit: false }
      );
      assert.equal(dispatchRes.result.isError, false);
      assert.equal(dispatchRes.result.structuredContent.ok, true);
      assert.equal(dispatchRes.result.structuredContent.adapter_id, "mock-cli");
      assert.equal(dispatchRes.result.structuredContent.provenance.verification_needed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict inputSchema validation and propagates notifications/cancelled", async () => {
    const dir = makeTempDir("fusion-mcp-val-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      let abortedObserved = false;

      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: async (req) =>
            new Promise((resolve, reject) => {
              const onAbort = () => {
                abortedObserved = true;
                const err = new Error("Cancelled");
                err.name = "AbortError";
                err.aborted = true;
                reject(err);
              };
              if (req.signal?.aborted) return onAbort();
              req.signal?.addEventListener("abort", onAbort, { once: true });
              setTimeout(() => resolve({ ok: true, model: req.model, text: "late" }), 5000);
            }),
        },
      });

      // Invalid extra property rejected with -32602
      const badArgs = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: { task: "hi", unknown_field: 123 },
          },
        },
        { emit: false }
      );
      assert.equal(badArgs.error.code, -32602);

      // Start slow call, then send notifications/cancelled
      const inFlight = server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "fusion_delegate", arguments: { task: "wait" } },
        },
        { emit: false }
      );

      await new Promise((r) => setTimeout(r, 20));
      await server.handleMessage(
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 11, reason: "user abort" },
        },
        { emit: false }
      );

      const cancelledResult = await inFlight;
      assert.equal(cancelledResult, null);
      assert.equal(abortedObserved, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a duplicate in-flight request id without disturbing the original request", async () => {
    const dir = makeTempDir("fusion-mcp-dup-");
    try {
      const calls = [];
      const server = createMcpServer({
        config: validateConfig({ active_preset: "local-only" }).config,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: (req) =>
            new Promise((resolve, reject) => {
              const call = { finish: () => resolve({ ok: true, model: req.model, text: "done" }), aborted: false };
              calls.push(call);
              req.signal?.addEventListener(
                "abort",
                () => {
                  call.aborted = true;
                  // Unwind late so a reused id can be registered before the cancelled call settles.
                  setTimeout(() => {
                    const err = new Error("Cancelled");
                    err.name = "AbortError";
                    err.aborted = true;
                    reject(err);
                  }, 20);
                },
                { once: true }
              );
            }),
        },
      });
      const { activeControllers } = server.context;
      const delegate = (id) =>
        server.handleMessage(
          { jsonrpc: "2.0", id, method: "tools/call", params: { name: "fusion_delegate", arguments: { task: "wait" } } },
          { emit: false }
        );
      const cancel = (requestId) =>
        server.handleMessage(
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } },
          { emit: false }
        );
      const waitForCalls = async (n) => {
        const deadline = Date.now() + 5000;
        while (calls.length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
        assert.equal(calls.length, n);
      };

      // The duplicate is refused for any method, starts no work, and leaves the original controller alone.
      const first = delegate(21);
      await waitForCalls(1);
      const originalController = activeControllers.get(21);
      const ping = await server.handleMessage({ jsonrpc: "2.0", id: 21, method: "ping" }, { emit: false });
      for (const dup of [await Promise.race([delegate(21), new Promise((r) => setTimeout(r, 500))]), ping]) {
        assert.deepEqual(dup, {
          jsonrpc: "2.0",
          id: 21,
          error: { code: -32600, message: "Duplicate in-flight request id" },
        });
      }
      assert.equal(calls.length, 1);
      assert.equal(activeControllers.get(21), originalController);
      calls[0].finish();
      assert.equal((await first).result.isError, false);
      assert.equal(activeControllers.size, 0);

      // The id can be reused after completion, and the original stays cancellable after a duplicate.
      const second = delegate(21);
      await waitForCalls(2);
      assert.equal((await delegate(21)).error.code, -32600);
      await cancel(21);
      assert.equal(calls[1].aborted, true);

      // Reusing a cancelled id while the old call unwinds must not lose the new controller.
      const third = delegate(21);
      const reusedController = activeControllers.get(21);
      assert.equal(await second, null);
      assert.equal(activeControllers.get(21), reusedController);
      await waitForCalls(3);
      await cancel(21);
      assert.equal(calls[2].aborted, true);
      assert.equal(await third, null);
      assert.equal(activeControllers.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fusion_status & fusion_delegate", () => {
  it("returns scorecard, tuning hints, and provenance on fusion_status", async () => {
    const dir = makeTempDir("fusion-status-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const ledger = createLedger({ configDir: dir });
      ledger.recordEvent({
        tool: "fusion_delegate",
        backend_id: "llama-server",
        model: "gemma4-26b",
        locality: "local",
        ok: true,
        latency_ms: 85,
      });

      const server = createMcpServer({
        config: cfg,
        ledger,
        send: () => {},
        deps: {
          probeHardware: async () => ({
            platform: "linux",
            gpuVendor: "nvidia",
            gpuCount: 1,
            gpus: [{ name: "RTX" }],
            freeVramMib: 12000,
            gpuUtilPct: 10,
          }),
          probeLocalEndpoints: async () => [
            { id: "llama-server", backend: "llama-server", base_url: "http://127.0.0.1:8080/v1", reachable: true, models: ["gemma4-26b"] },
          ],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
        },
      });

      const res = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "fusion_status", arguments: { include_hints: true, verbose: true } },
        },
        { emit: false }
      );

      assert.equal(res.result.isError, false);
      const body = res.result.structuredContent;
      assert.equal(body.active_preset, "local-only");
      assert.equal(body.scorecard.total_calls, 1);
      assert.equal(body.update_check.skipped, true);
      assert.equal(body.provenance.verification_needed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bypasses endpoint negative cache when runStatusTool({ refresh: true }) is called and forwards parentSignal", async () => {
    clearEndpointCache();
    try {
      const cfg = validateConfig({
        active_preset: "local-only",
        local_backends: [
          {
            id: "llama-server",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            enabled: true,
          },
        ],
      }).config;

      let liveProbeCalls = 0;
      const seenSignals = [];
      const mockFetch = async () => {
        liveProbeCalls += 1;
        if (liveProbeCalls === 1) {
          return { ok: false, status: 503 };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "gemma4-26b" }] }),
        };
      };

      const runtimeDeps = {
        probeHardware: async () => ({
          platform: "linux",
          gpu_vendor: "cpu-only",
          gpu_count: 0,
          gpus: [],
        }),
        probeLocalEndpoints: (c, opts) => {
          seenSignals.push(opts?.parentSignal ?? null);
          return probeLocalEndpoints(c, {
            ...opts,
            includeStandardDefaults: false,
            fetchImpl: mockFetch,
          });
        },
        detectCloudEnvKeys: () => ({}),
      };

      const ac = new AbortController();

      // 1. Initial probe fails and enters negative cache
      const first = await runStatusTool({ refresh: false }, { config: cfg, signal: ac.signal, deps: runtimeDeps });
      assert.equal(liveProbeCalls, 1);
      assert.equal(first.local_endpoints[0].reachable, false);
      assert.equal(first.local_endpoints[0].cached, false);

      // 2. Non-refresh probe returns cached failure without hitting network
      const cached = await runStatusTool({ refresh: false }, { config: cfg, signal: ac.signal, deps: runtimeDeps });
      assert.equal(liveProbeCalls, 1);
      assert.equal(cached.local_endpoints[0].reachable, false);
      assert.equal(cached.local_endpoints[0].cached, true);

      // 3. Refresh probe bypasses negative cache and observes recovered live endpoint
      const refreshed = await runStatusTool({ refresh: true }, { config: cfg, signal: ac.signal, deps: runtimeDeps });
      assert.equal(liveProbeCalls, 2);
      assert.equal(refreshed.local_endpoints[0].reachable, true);
      assert.equal(refreshed.local_endpoints[0].cached, false);
      assert.deepEqual(seenSignals, [ac.signal, ac.signal, ac.signal]);
    } finally {
      clearEndpointCache();
    }
  });

  it("counts secret_blocked in ledger when fusion_dispatch is rejected with SECRET_EGRESS_BLOCKED", async () => {
    const dir = makeTempDir("fusion-dispatch-secret-");
    try {
      const ledger = createLedger({ configDir: dir });
      const cfg = validateConfig({
        active_preset: "research-multicloud",
        block_cloud_on_secret: true,
        adapters: [
          {
            id: "remote-http",
            type: "http",
            url: "https://compute.example.com/adapter",
            enabled: true,
          },
        ],
      }).config;

      await assert.rejects(
        () =>
          runDispatchTool(
            {
              adapter_id: "remote-http",
              operation: "dispatch",
              payload: { token: ["ghp_", "0123456789abcdef0123456789abcdef0123"].join("") },
            },
            { config: cfg, ledger }
          ),
        (err) => err?.code === "SECRET_EGRESS_BLOCKED"
      );

      const scorecard = ledger.getScorecard();
      assert.equal(scorecard.secrets_detected_total, 1);
      assert.equal(scorecard.secrets_blocked_total, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("escalates fusion_delegate when refuse_if_uncertain triggers on fast tier with escalate=true", async () => {
    const dir = makeTempDir("fusion-delegate-");
    try {
      const cfg = validateConfig({ active_preset: "budget-hybrid" }).config;
      const seenPrompts = [];

      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: async (req) => {
            seenPrompts.push({ model: req.model, system: req.systemPrompt });
            if (req.model === "gemma4-26b") {
              return {
                ok: true,
                model: req.model,
                text: "[UNCERTAIN_REFUSAL] Need deeper reasoning for invariants.",
                usage: { promptTokens: 40, completionTokens: 12 },
                estimatedCostUsd: 0,
                latencyMs: 20,
              };
            }
            return {
              ok: true,
              model: req.model,
              text: "Verified bounded solution matching all constraints.",
              usage: { promptTokens: 60, completionTokens: 30 },
              estimatedCostUsd: 0,
              latencyMs: 40,
            };
          },
        },
      });

      const res = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Summarize invariant risks",
              content: "function foo() { return 1; }",
              accept: "Must cite exact symbol name",
              constraints: ["No speculation", "Max 3 bullets"],
              refuse_if_uncertain: true,
              tier: "fast",
              escalate: true,
            },
          },
        },
        { emit: false }
      );

      assert.equal(res.result.isError, false);
      const body = res.result.structuredContent;
      assert.equal(body.refused, false);
      assert.equal(body.provenance.escalated, true);
      assert.equal(body.provenance.model_used, "qwen3.8-27b");
      assert.equal(body.provenance.verification_needed, true);
      assert.ok(seenPrompts[0].system.includes("Must cite exact symbol name"));
      assert.ok(seenPrompts[0].system.includes("[UNCERTAIN_REFUSAL]"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fusion_critique Structured Verdicts & Arbitration (G2)", () => {
  it("returns structuredContent that conforms to each tool outputSchema on success and error paths", async () => {
    const dir = makeTempDir("fusion-output-schema-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const critiqueJson = JSON.stringify({
        verdict: "VERIFIED_WITH_CAVEATS",
        summary: "Minor issue.",
        findings: [
          { severity: "P2", lens: "correctness", location: "a.js:1", claim: "c", evidence: "e", patch_guidance: "p" },
        ],
      });
      let failNext = false;
      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          probeHardware: async () => ({ platform: "linux", gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => {
            if (failNext) throw new Error("backend down");
            const isCritique = String(req.systemPrompt || "").includes("verdict");
            return {
              ok: true,
              model: req.model,
              text: isCritique ? critiqueJson : "done",
              usage: { promptTokens: 10, completionTokens: 5 },
              estimatedCostUsd: 0,
              latencyMs: 5,
            };
          },
        },
      });

      const calls = [
        ["fusion_status", {}],
        ["fusion_delegate", { task: "Summarize", content: "x" }],
        ["fusion_critique", { content: "const a = 1;" }],
        ["fusion_fanout", { mode: "critique", items: [{ content: "a", lens: "security" }, { content: "b" }] }],
        ["fusion_fanout", { mode: "delegate", items: [{ task: "t1" }, { task: "t2" }] }],
      ];
      let id = 900;
      for (const [name, args] of calls) {
        const res = await server.handleMessage(
          { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } },
          { emit: false }
        );
        assert.equal(res.result.isError, false, `${name} unexpectedly failed`);
        const check = validateToolOutput(name, res.result.structuredContent);
        assert.deepEqual(check.errors, [], `${name} output violates outputSchema`);
      }

      failNext = true;
      const errRes = await server.handleMessage(
        { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "fusion_delegate", arguments: { task: "x" } } },
        { emit: false }
      );
      assert.equal(errRes.result.isError, true);
      assert.equal(errRes.result.structuredContent, undefined);
      const errBody = JSON.parse(errRes.result.content[0].text);
      assert.equal(errBody.ok, false);
      assert.deepEqual(validateToolOutput("fusion_delegate", errBody).errors, []);

      // Also validate fusion_status verbose: true and fusion_dispatch outputSchemas
      const verboseStatusRes = await server.handleMessage(
        { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "fusion_status", arguments: { verbose: true, include_hints: true } } },
        { emit: false }
      );
      assert.equal(verboseStatusRes.result.isError, false);
      assert.equal(verboseStatusRes.result.structuredContent.compact, false);
      assert.deepEqual(validateToolOutput("fusion_status", verboseStatusRes.result.structuredContent).errors, []);
      assert.equal(verboseStatusRes.result.content[0].text.includes("\n"), false);

      const dispatchCfg = validateConfig({
        active_preset: "research-multicloud",
        adapters: [
          {
            id: "mock-cli",
            type: "cli",
            command: process.execPath,
            args: ["-e", "process.stdout.write(JSON.stringify({schema_version:1,ok:true,status:'ok',result:{v:1}}))"],
            enabled: true,
          },
        ],
      }).config;
      const dispatchServer = createMcpServer({ config: dispatchCfg, configDir: dir, send: () => {} });
      const dispatchOut = await dispatchServer.handleMessage(
        { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name: "fusion_dispatch", arguments: { adapter_id: "mock-cli", operation: "probe", payload: {} } } },
        { emit: false }
      );
      assert.equal(dispatchOut.result.isError, false);
      assert.deepEqual(validateToolOutput("fusion_dispatch", dispatchOut.result.structuredContent).errors, []);

      const list = await server.handleMessage({ jsonrpc: "2.0", id: id++, method: "tools/list" }, { emit: false });
      for (const tool of list.result.tools) {
        assert.equal(typeof tool.title, "string");
        assert.equal(tool.outputSchema.type, "object");
        assert.ok(!/[\u2013\u2014]/.test(tool.description), `${tool.name} description has an en or em dash`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses strict JSON verdicts, enforces P0->REFUTED invariant, and arbitrates cross-family critiques", async () => {
    const p0Check = parseCritiqueVerdict(
      JSON.stringify({
        verdict: "VERIFIED",
        summary: "Looks ok except critical bug",
        findings: [
          {
            severity: "P0",
            lens: "security",
            location: "auth.mjs:12",
            claim: "Unvalidated redirect allows SSRF",
            evidence: "fetch(userUrl)",
            patch_guidance: "Use safeFetch with redirect: error",
          },
        ],
      }),
      ["security"]
    );
    assert.equal(p0Check.valid, true);
    assert.equal(p0Check.parsed.verdict, "REFUTED");

    const arb = arbitrateCritiques([
      {
        ok: true,
        backend_used: "local",
        parsed: { verdict: "VERIFIED", summary: "Clean", findings: [] },
      },
      {
        ok: true,
        backend_used: "openai",
        parsed: p0Check.parsed,
      },
    ]);
    assert.equal(arb.verdict, "REFUTED");
    assert.equal(arb.agreement, "split");
    assert.equal(arb.findings.length, 1);

    const dir = makeTempDir("fusion-critique-");
    try {
      const cfg = validateConfig({ active_preset: "budget-hybrid" }).config;
      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: async (req) => {
            if (req.locality === "local") {
              return {
                ok: true,
                model: req.model,
                text: JSON.stringify({
                  verdict: "VERIFIED_WITH_CAVEATS",
                  summary: "Minor edge case found locally",
                  findings: [
                    {
                      severity: "P2",
                      lens: "correctness",
                      location: "parser.mjs:44",
                      claim: "Empty input not guarded",
                      evidence: "line 44",
                      patch_guidance: "Return early on empty string",
                    },
                  ],
                }),
                usage: { promptTokens: 80, completionTokens: 40 },
                estimatedCostUsd: 0,
                latencyMs: 30,
              };
            }
            return {
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "REFUTED",
                summary: "Critical SQL injection found by cloud critic",
                findings: [
                  {
                    severity: "P0",
                    lens: "security",
                    location: "db.mjs:18",
                    claim: "Unsanitized SQL interpolation",
                    evidence: "SELECT * FROM users WHERE id=" + "${id}",
                    patch_guidance: "Use parameterized queries",
                  },
                ],
              }),
              usage: { promptTokens: 80, completionTokens: 50 },
              estimatedCostUsd: 0.001,
              latencyMs: 60,
            };
          },
        },
      });

      const res = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 30,
          method: "tools/call",
          params: {
            name: "fusion_critique",
            arguments: {
              content: "const q = `SELECT * FROM users WHERE id=${id}`;",
              lenses: ["correctness", "security"],
              target: "both",
              tier: "deep",
            },
          },
        },
        { emit: false }
      );

      assert.equal(res.result.isError, false);
      const body = res.result.structuredContent;
      assert.equal(body.verdict, "REFUTED");
      assert.equal(body.agreement, "split");
      assert.equal(body.findings.length, 2);
      assert.equal(body.findings[0].severity, "P0");
      assert.equal(body.per_critic.length, 2);
      assert.equal(body.provenance.verification_needed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fusion_fanout Hardware-Safe Serialization & Progress Notifications", () => {
  it("serializes single-GPU local fanout (effective_concurrency=1) and emits progress notifications", async () => {
    const dir = makeTempDir("fusion-fanout-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const notifications = [];
      let inFlight = 0;
      let peakConcurrency = 0;

      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates().filter((c) => c.locality === "local"),
        hardware: {
          platform: "linux",
          gpuVendor: "nvidia",
          gpuCount: 1,
          gpus: [{ name: "RTX-4090" }],
          freeVramMib: 16000,
          gpuUtilPct: 5,
        },
        send: (msg) => {
          if (msg.method === "notifications/progress") {
            notifications.push(msg);
          }
        },
        deps: {
          callLlm: async (req) => {
            inFlight += 1;
            peakConcurrency = Math.max(peakConcurrency, inFlight);
            await new Promise((r) => setTimeout(r, 25));
            inFlight -= 1;
            return {
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "VERIFIED",
                summary: "Lens passed",
                findings: [],
              }),
              usage: { promptTokens: 20, completionTokens: 15 },
              estimatedCostUsd: 0,
              latencyMs: 25,
            };
          },
        },
      });

      const res = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 40,
          method: "tools/call",
          params: {
            name: "fusion_fanout",
            _meta: { progressToken: "tok-fanout-1" },
            arguments: {
              mode: "critique",
              max_concurrency: 4, // Must be clamped to 1 on single local GPU!
              items: [
                { id: "c-correctness", lens: "correctness", content: "const x = 1;" },
                { id: "c-security", lens: "security", content: "const x = 1;" },
                { id: "c-hallucination", lens: "hallucination", content: "const x = 1;" },
              ],
            },
          },
        },
        { emit: true }
      );

      assert.equal(res.result.isError, false);
      const body = res.result.structuredContent;
      assert.equal(body.effective_concurrency, 1);
      assert.equal(peakConcurrency, 1);
      assert.equal(body.succeeded, 3);
      assert.equal(body.arbitrated.verdict, "VERIFIED");
      assert.equal(notifications.length, 3);
      assert.equal(notifications[2].params.progressToken, "tok-fanout-1");
      assert.equal(notifications[2].params.progress, 3);
      assert.equal(notifications[2].params.total, 3);
      assert.equal(body.provenance.verification_needed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parallelizes cloud fanout and supports scripts/fusion_bridge_mcp.mjs entrypoint shim", async () => {
    const dir = makeTempDir("fusion-fanout-cloud-");
    try {
      const shim = await import("../scripts/fusion_bridge_mcp.mjs");
      assert.equal(typeof shim.createMcpServer, "function");
      assert.equal(typeof shim.startMcpServer, "function");

      const cfg = validateConfig({ active_preset: "cloud-multi-model" }).config;
      let inFlight = 0;
      let peakConcurrency = 0;

      const server = shim.createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates().filter((c) => c.locality === "cloud"),
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: async (req) => {
            inFlight += 1;
            peakConcurrency = Math.max(peakConcurrency, inFlight);
            await new Promise((r) => setTimeout(r, 35));
            inFlight -= 1;
            return {
              ok: true,
              model: req.model,
              text: "Cloud subtask done",
              usage: { promptTokens: 20, completionTokens: 10 },
              estimatedCostUsd: 0.0001,
              latencyMs: 35,
            };
          },
        },
      });

      const res = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "fusion_fanout",
            arguments: {
              mode: "delegate",
              max_concurrency: 3,
              items: [
                { id: "d1", task: "task 1" },
                { id: "d2", task: "task 2" },
                { id: "d3", task: "task 3" },
              ],
            },
          },
        },
        { emit: false }
      );

      assert.equal(res.result.isError, false);
      const body = res.result.structuredContent;
      assert.equal(body.effective_concurrency, 3);
      assert.ok(peakConcurrency >= 2);
      assert.equal(body.succeeded, 3);
      assert.equal(body.provenance.verification_needed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 3: fusion_critique with file_paths-only preserves P0 anchor verification", async () => {
    const dir = makeTempDir("fusion-critique-files-");
    try {
      const targetFile = path.join(dir, "auth.mjs");
      fs.writeFileSync(targetFile, "export function checkToken(t) { return t === 'admin'; }\n", "utf8");

      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const res = await runCritiqueTool(
        {
          file_paths: ["auth.mjs"],
          lenses: ["security"],
          tier: "deep",
        },
        {
          config: cfg,
          candidates: makeMockCandidates(),
          hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
          pathGuardOptions: { allowedRoots: [dir], baseDir: dir },
          deps: {
            callLlm: async (req) => ({
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "REFUTED",
                summary: "Hardcoded admin token check.",
                findings: [
                  {
                    severity: "P0",
                    lens: "security",
                    location: "auth.mjs:1",
                    claim: "Hardcoded admin token comparison.",
                    evidence: "return t === 'admin'",
                    patch_guidance: "Use constant-time secret verification.",
                  },
                ],
              }),
              usage: { promptTokens: 50, completionTokens: 40 },
              estimatedCostUsd: 0,
              latencyMs: 10,
            }),
          },
        }
      );

      assert.equal(res.verdict, "REFUTED");
      assert.equal(res.findings[0].severity, "P0");
      assert.equal(res.findings[0].anchored, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 4.2: continuation_id recalls redacted prior turns, ratchets confidentiality, rejects downgrades, and blocks Turn-2 cloud after Turn-1 secret", async () => {
    const dir = makeTempDir("fusion-cont-");
    try {
      const cfg = validateConfig({
        active_preset: "budget-hybrid",
        block_cloud_on_secret: true,
      }).config;

      const seenContexts = [];
      const seenLocalities = [];
      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        candidates: makeMockCandidates(),
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        send: () => {},
        deps: {
          callLlm: async (req) => {
            seenContexts.push(req.userPrompt);
            seenLocalities.push(req.locality);
            return {
              ok: true,
              model: req.model,
              text: `Reply for ${req.model}`,
              usage: { promptTokens: 30, completionTokens: 10 },
              estimatedCostUsd: 0,
              latencyMs: 5,
            };
          },
        },
      });

      // Turn 1: internal local call containing a secret
      const t1 = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 50,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Inspect local config",
              content: `API_KEY=${["sk-", "proj-TurnOneSecretKey1234567890"].join("")}`,
              tier: "fast",
              confidentiality: "internal",
            },
          },
        },
        { emit: false }
      );
      assert.equal(t1.result.isError, false);
      const contId = t1.result.structuredContent.continuation_id;
      assert.ok(contId && contId.startsWith("cont_"));
      assert.equal(seenLocalities[0], "local");

      // Turn 2: attempt to route same continuation_id to cloud (openai) -> MUST be blocked by inherited secret ratchet,
      // and prior context must be redacted
      const t2Blocked = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 51,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Follow up on cloud",
              continuation_id: contId,
              backend_id: "openai",
            },
          },
        },
        { emit: false }
      );
      assert.equal(t2Blocked.result.isError, true);
      assert.equal(t2Blocked.result.structuredContent, undefined);
      assert.equal(JSON.parse(t2Blocked.result.content[0].text).code, "AIRLOCK_SECRET_DETECTED");

      // Turn 2b: escalate confidentiality to local_only and run locally -> succeeds & includes prior turn
      const t2Local = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 52,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Follow up locally",
              continuation_id: contId,
              tier: "fast",
              confidentiality: "local_only",
            },
          },
        },
        { emit: false }
      );
      assert.equal(t2Local.result.isError, false);
      assert.ok(seenContexts[1].includes("[Turn 1 | fusion_delegate]"));
      assert.equal(seenContexts[1].includes("TurnOneSecretKey"), false);

      // Turn 3: attempting to downgrade from local_only -> public fails
      const t3Downgrade = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 53,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Downgrade attempt",
              continuation_id: contId,
              confidentiality: "public",
            },
          },
        },
        { emit: false }
      );
      assert.equal(t3Downgrade.result.isError, true);
      assert.equal(t3Downgrade.result.structuredContent, undefined);
      assert.equal(JSON.parse(t3Downgrade.result.content[0].text).code, "CONTINUATION_CONFIDENTIALITY_DOWNGRADE");

      // Unknown continuation_id fails explicitly
      const tUnknown = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 54,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Unknown handle",
              continuation_id: "cont_does_not_exist",
            },
          },
        },
        { emit: false }
      );
      assert.equal(tUnknown.result.isError, true);
      assert.equal(tUnknown.result.structuredContent, undefined);
      assert.equal(JSON.parse(tUnknown.result.content[0].text).code, "CONTINUATION_NOT_FOUND");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 4.4: exposes ui://fusion-bridge/dashboard.html MCP App resource and live session telemetry via fusion_status", async () => {
    const dir = makeTempDir("fusion-mcp-app-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const server = createMcpServer({
        config: cfg,
        configDir: dir,
        sessionId: "sess_ui_test",
        candidates: makeMockCandidates(),
        hardware: {
          platform: "win32",
          accelerator: "nvidia",
          gpu_count: 1,
          total_vram_mib: 8192,
          free_vram_mib: 6144,
          total_ram_mib: 32768,
          free_ram_mib: 20480,
          power_source: "ac",
        },
        send: () => {},
        deps: {
          probeLocalEndpoints: async () => [],
          detectCloudEnvKeys: () => ({}),
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: "Bounded result",
            usage: { promptTokens: 20_000, completionTokens: 2_000 },
            estimatedCostUsd: 0,
            latencyMs: 15,
          }),
        },
      });

      const initRes = await server.handleMessage(
        { jsonrpc: "2.0", id: 60, method: "initialize", params: {} },
        { emit: false }
      );
      assert.deepEqual(initRes.result.capabilities, { tools: {}, resources: {} });

      const listTools = await server.handleMessage(
        { jsonrpc: "2.0", id: 61, method: "tools/list", params: {} },
        { emit: false }
      );
      const statusTool = listTools.result.tools.find((t) => t.name === "fusion_status");
      assert.equal(statusTool._meta?.ui?.resourceUri, "ui://fusion-bridge/dashboard.html");
      assert.ok(Array.isArray(statusTool._meta?.["com.google.antigravity/ui"]?.entrypoints));

      const resList = await server.handleMessage(
        { jsonrpc: "2.0", id: 62, method: "resources/list", params: {} },
        { emit: false }
      );
      assert.equal(resList.result.resources[0].uri, "ui://fusion-bridge/dashboard.html");
      assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");

      const resRead = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 63,
          method: "resources/read",
          params: { uri: "ui://fusion-bridge/dashboard.html" },
        },
        { emit: false }
      );
      const html = resRead.result.contents[0].text;
      assert.match(html, /Fusion Bridge Telemetry/);
      assert.match(html, /ui\/initialize/);
      assert.match(html, /telemetry_7d/);
      assert.match(html, /update-banner/);
      assert.match(html, /update_available/);
      const pkgVersion = JSON.parse(
        fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")
      ).version;
      assert.ok(html.includes(`version: "${pkgVersion}"`), `dashboard.html must declare version: "${pkgVersion}"`);
      assert.match(html, /compact-note/);
      assert.match(html, /poll-select/);
      assert.match(html, /backend-strip/);
      assert.match(html, /prompt-drawer/);
      // Strict default-src 'none' CSP compliance: zero external script/stylesheet CDN URLs
      assert.equal(/https?:\/\/[^\s"'<>]+/i.test(html), false);
      // Zero HTML-parsing DOM XSS sinks
      assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(html), false);

      // Verify dashboard script renders untrusted telemetry via textContent without innerHTML
      const scriptOpen = "<script>";
      const scriptStart = html.indexOf(scriptOpen);
      const scriptEnd = html.indexOf("</script>", scriptStart + scriptOpen.length);
      assert.ok(scriptStart !== -1 && scriptEnd !== -1, "dashboard.html should contain an inline <script>");
      const scriptBody = html.slice(scriptStart + scriptOpen.length, scriptEnd);
      const makeMockNode = (tagName = "div") => {
        const node = {
          tagName: tagName.toUpperCase(),
          className: "",
          textContent: "",
          value: "",
          type: "",
          disabled: false,
          dataset: {},
          style: { setProperty() {} },
          children: [],
          setAttribute() {},
          addEventListener() {},
          append(...items) {
            for (const item of items) {
              if (typeof item === "string") {
                node.children.push({ textContent: item });
              } else if (item) {
                node.children.push(item);
              }
            }
          },
          replaceChildren(...items) {
            node.children = [];
            node.append(...items);
          },
          get innerHTML() {
            throw new Error("innerHTML getter should not be used");
          },
          set innerHTML(_v) {
            throw new Error("innerHTML setter must not be used");
          },
        };
        return node;
      };
      const collectText = (node) =>
        (node.textContent || "") +
        (Array.isArray(node.children) ? node.children.map(collectText).join("") : "");
      const byId = new Map([
        ["scope-select", Object.assign(makeMockNode("select"), { value: "session" })],
        ["rate-select", Object.assign(makeMockNode("select"), { value: "3,15" })],
        ["refresh-btn", makeMockNode("button")],
        ["filter-bar", makeMockNode("div")],
        ["task-list", makeMockNode("div")],
        ["update-banner", makeMockNode("div")],
        ["compact-note", makeMockNode("div")],
        ["live-status", makeMockNode("div")],
        ["preset-text", makeMockNode("span")],
        ["session-badge", makeMockNode("span")],
        ["hw-body", makeMockNode("div")],
        ["hw-status", makeMockNode("span")],
        ["hw-dot", makeMockNode("span")],
        ["kpi-saved", makeMockNode("div")],
        ["kpi-saved-sub", makeMockNode("div")],
        ["kpi-ctx", makeMockNode("div")],
        ["kpi-ctx-sub", makeMockNode("div")],
        ["kpi-local", makeMockNode("div")],
        ["kpi-local-sub", makeMockNode("div")],
        ["kpi-safety", makeMockNode("div")],
        ["kpi-safety-sub", makeMockNode("div")],
        ["model-count", makeMockNode("span")],
        ["model-list", makeMockNode("div")],
      ]);
      const listeners = new Map();
      const mockDocument = {
        documentElement: makeMockNode("html"),
        body: makeMockNode("body"),
        createElement: (tag) => makeMockNode(tag),
        getElementById: (id) => {
          if (!byId.has(id)) byId.set(id, makeMockNode("div"));
          return byId.get(id);
        },
      };
      const mockWindow = {
        parent: null,
        addEventListener: (ev, fn) => listeners.set(ev, fn),
      };
      mockWindow.parent = mockWindow;
      vm.runInNewContext(scriptBody, {
        document: mockDocument,
        window: mockWindow,
        setTimeout: () => 0,
        clearTimeout: () => {},
        navigator: {},
      });
      const onMessage = listeners.get("message");
      assert.equal(typeof onMessage, "function");
      onMessage({
        source: mockWindow,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            structuredContent: {
              active_preset: "local-only",
              privacy_mode: "local-only",
              session_id: "sess_xss",
              update_check: {
                update_available: true,
                current_version: "2.1.2",
                latest_version: "<img src=x onerror=alert(1)>",
              },
              hardware: {
                accelerator: "<svg onload=alert(1)>",
                total_vram_mib: 8192,
                free_vram_mib: 4096,
                total_ram_mib: 16384,
                free_ram_mib: 8192,
                power_source: "<script>alert(1)</script>",
                battery_percent: "<img src=x>",
                gpu_temp_c: "bad",
              },
              telemetry: {
                total_calls: 1,
                local_calls: 1,
                cloud_calls: 0,
                local_share_pct: 100,
                context_avoided_pct: 100,
                context_tokens_avoided: 1200,
                total_estimated_cost_usd: 0,
                total_frontier_baseline_usd: 0.05,
                total_estimated_savings_usd: 0.05,
                redactions_applied_total: 0,
                secrets_blocked_total: 0,
                rate_limit_hits_total: 0,
                by_model: [
                  {
                    backend_id: "ollama",
                    model: "qwen",
                    tier: "fast",
                    locality: "local",
                    calls: "<img src=x onerror=alert(1)>",
                    prompt_tokens: "<script>",
                    completion_tokens: 100,
                    avg_latency_ms: "bad",
                    estimated_savings_usd: 0.05,
                  },
                ],
                recent_tasks: [
                  {
                    tool: "fusion_delegate",
                    task_label: "<img src=x onerror=alert(1)>",
                    backend_id: "ollama",
                    model: "qwen",
                    tier: "fast",
                    locality: "local",
                    prompt_tokens: 50,
                    completion_tokens: 50,
                    offloaded_file_bytes: "<svg onload=alert(1)>",
                    latency_ms: "bad",
                    redactions_applied: "bad",
                    routing_reason: "<b onmouseover=alert(1)>",
                    estimated_savings_usd: 0.05,
                    ok: true,
                  },
                ],
              },
            },
          },
        },
      });
      assert.ok(collectText(byId.get("hw-body")).includes("<svg onload=alert(1)>"));
      assert.match(collectText(byId.get("hw-body")), /\(0%\)/);
      assert.match(collectText(byId.get("model-list")), /No calls/);
      assert.ok(collectText(byId.get("task-list")).includes("<img src=x onerror=alert(1)>"));
      assert.match(collectText(byId.get("task-list")), /0 ms/);
      assert.match(collectText(byId.get("task-list")), /0 bytes/);
      assert.doesNotMatch(collectText(byId.get("model-list")) + collectText(byId.get("task-list")), /NaN|undefined/);
      assert.ok(collectText(byId.get("update-banner")).includes("v<img src=x onerror=alert(1)>"));

      // Execute a delegated task, then check fusion_status telemetry without raw prompt leakage
      await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 64,
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "SECRET_RAW_PROMPT_SHOULD_NOT_BE_IN_LEDGER",
              tier: "fast",
            },
          },
        },
        { emit: false }
      );

      const statusRes = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: 65,
          method: "tools/call",
          params: { name: "fusion_status", arguments: {} },
        },
        { emit: false }
      );
      const sc = statusRes.result.structuredContent;
      assert.equal(sc.session_id, "sess_ui_test");
      assert.equal(sc.telemetry.total_calls, 1);
      assert.equal(sc.telemetry_7d.total_calls, 1);
      assert.equal(sc.telemetry.by_model[0].model, "gemma4-26b");
      assert.equal(sc.telemetry.total_estimated_savings_usd, 0.09);
      assert.equal(
        JSON.stringify(sc.telemetry).includes("SECRET_RAW_PROMPT_SHOULD_NOT_BE_IN_LEDGER"),
        false
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict CSP, zero remote/mutation surfaces, and postMessage source/shape guards in dashboard.html", () => {
    const html = fs.readFileSync(new URL("../assets/dashboard.html", import.meta.url), "utf8");
    const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/?>/i);
    assert.ok(cspMatch, "dashboard.html must declare a Content-Security-Policy meta tag");
    const csp = cspMatch[1];
    for (const directive of [
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      "img-src data:",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ]) {
      assert.ok(csp.includes(directive), `CSP must include "${directive}"`);
    }

    assert.equal(/https?:\/\/[^\s"'<>]+/i.test(html), false, "dashboard.html must have zero remote URLs");
    assert.equal(
      /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/.test(html),
      false,
      "dashboard.html must not use outbound network APIs"
    );
    const toolCallMatches = [
      ...html.matchAll(/sendRequest\(\s*["']tools\/call["']\s*,\s*\{([^}]*)\}/g),
    ];
    assert.equal(toolCallMatches.length, 1, "dashboard.html must contain exactly one tools/call request");
    assert.match(
      toolCallMatches[0][1],
      /\bname\s*:\s*["']fusion_status["']/,
      "dashboard.html tools/call must invoke only read-only fusion_status"
    );
    assert.equal(
      /["']tools\/call["']/.test(html.replace(toolCallMatches[0][0], "")),
      false,
      "dashboard.html must not construct any other tools/call request"
    );
    assert.equal(
      /["'](fusion_delegate|fusion_critique|fusion_fanout|fusion_dispatch)["']/.test(
        html.slice(html.indexOf("async function refreshStatus"))
      ),
      false,
      "dashboard.html RPC handlers must not reference mutating or offload tools"
    );

    const scriptOpen = "<script>";
    const scriptStart = html.indexOf(scriptOpen);
    const scriptEnd = html.indexOf("</script>", scriptStart + scriptOpen.length);
    assert.ok(scriptStart !== -1 && scriptEnd !== -1);
    const scriptBody = html.slice(scriptStart + scriptOpen.length, scriptEnd);

    const makeMockNode = (tagName = "div") => {
      const node = {
        tagName: tagName.toUpperCase(),
        className: "",
        textContent: "",
        value: "",
        type: "",
        disabled: false,
        dataset: {},
        style: { setProperty() {} },
        children: [],
        setAttribute() {},
        addEventListener() {},
        append(...items) {
          for (const item of items) {
            if (typeof item === "string") node.children.push({ textContent: item });
            else if (item) node.children.push(item);
          }
        },
        replaceChildren(...items) {
          node.children = [];
          node.append(...items);
        },
      };
      return node;
    };
    const byId = new Map([
      ["scope-select", Object.assign(makeMockNode("select"), { value: "session" })],
      ["rate-select", Object.assign(makeMockNode("select"), { value: "3,15" })],
    ]);
    const mockDocument = {
      documentElement: makeMockNode("html"),
      body: makeMockNode("body"),
      createElement: (tag) => makeMockNode(tag),
      getElementById: (id) => {
        if (!byId.has(id)) byId.set(id, makeMockNode("div"));
        return byId.get(id);
      },
    };
    const posted = [];
    const mockParent = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
    const listeners = new Map();
    const mockWindow = {
      parent: mockParent,
      addEventListener: (ev, fn) => listeners.set(ev, fn),
    };
    vm.runInNewContext(scriptBody, {
      document: mockDocument,
      window: mockWindow,
      setTimeout: () => 0,
      clearTimeout: () => {},
      navigator: {},
    });
    const onMessage = listeners.get("message");
    assert.equal(typeof onMessage, "function");
    posted.length = 0;

    // Reject spoofed/missing sources and malformed JSON-RPC envelopes
    const validPing = { jsonrpc: "2.0", id: "ping-1", method: "ping" };
    onMessage({ source: null, data: validPing });
    onMessage({ source: undefined, data: validPing });
    onMessage({ source: mockWindow, data: validPing });
    onMessage({ source: {}, data: validPing });
    onMessage({ source: mockParent, data: null });
    onMessage({ source: mockParent, data: [] });
    onMessage({ source: mockParent, data: { jsonrpc: "1.0", id: "ping-2", method: "ping" } });
    onMessage({ source: mockParent, data: { jsonrpc: "2.0", id: null, method: "ping" } });
    onMessage({ source: mockParent, data: { jsonrpc: "2.0", id: 123, method: 99 } });
    onMessage({
      source: mockParent,
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: ["not-an-object"],
      },
    });
    onMessage({
      source: mockParent,
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: null },
      },
    });
    assert.equal(posted.length, 0, "Invalid source or envelope must not trigger postMessage");
    assert.equal(
      byId.get("session-badge")?.textContent ?? "",
      "",
      "Invalid tool-result must not update DOM"
    );

    // Accept valid ping and tool-result strictly from window.parent
    onMessage({ source: mockParent, data: validPing });
    assert.equal(posted.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(posted[0].msg)), {
      jsonrpc: "2.0",
      id: "ping-1",
      result: {},
    });

    onMessage({
      source: mockParent,
      data: {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            active_preset: "local-only",
            privacy_mode: "local-only",
            session_id: "sess_parent_ok",
          },
        },
      },
    });
    assert.equal(byId.get("session-badge").textContent, "session: sess_parent_ok");
  });

  it("filters placeholder none · none rows from by_model and estimates tokens from offloaded_file_bytes when usage is zero", () => {
    const dir = makeTempDir("fusion-ledger-filter-");
    try {
      const ledger = createLedger({ configDir: dir });
      ledger.recordEvent({
        session_id: "sess_1",
        tool: "fusion_delegate",
        backend_id: "none",
        model: "none",
        locality: "local",
        tier: "fast",
        ok: false,
        error_code: "AIRLOCK_SECRET_DETECTED",
        secret_detected: true,
        secret_blocked: true,
      });
      ledger.recordEvent({
        session_id: "sess_1",
        tool: "fusion_delegate",
        backend_id: "llama-server",
        model: "gemma4-26b",
        locality: "local",
        tier: "fast",
        ok: true,
        prompt_tokens: 0,
        completion_tokens: 0,
        offloaded_file_bytes: 8000,
      });
      ledger.recordEvent({
        session_id: "sess_1",
        tool: "fusion_delegate",
        backend_id: "ollama",
        model: "gemma4:12b",
        locality: "local",
        tier: "fast",
        ok: true,
        prompt_tokens: 300,
        completion_tokens: 0,
        offloaded_file_bytes: 80000,
      });

      const stats = ledger.getSessionStats({ sessionId: "sess_1" });
      assert.equal(stats.total_calls, 3);
      assert.equal(stats.secrets_blocked_total, 1);
      assert.equal(stats.by_model.length, 2);
      assert.equal(stats.by_model[0].backend_id, "ollama");
      assert.equal(stats.by_model[0].model, "gemma4:12b");
      assert.equal(stats.by_model[0].prompt_tokens, 20000);
      assert.equal(stats.by_model[0].estimated_savings_usd, 0.06);
      assert.equal(stats.by_model[1].backend_id, "llama-server");
      assert.equal(stats.by_model[1].model, "gemma4-26b");
      assert.equal(stats.by_model[1].prompt_tokens, 2000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts llama-server timings.prompt_n and timings.predicted_n when usage is omitted", async () => {
    const res = await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "gemma4-26b",
        systemPrompt: "Return ok.",
        userPrompt: "Ping",
      },
      {
        safeFetch: async () =>
          new Response(
            JSON.stringify({
              model: "gemma4-26b",
              choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
              timings: { prompt_n: 312, predicted_n: 44 },
            }),
            { status: 200 }
          ),
      }
    );
    assert.equal(res.usage.promptTokens, 312);
    assert.equal(res.usage.completionTokens, 44);
  });

  it("skips adapter probes in runStatusTool when offline or FUSION_OFFLINE=1 (CWE-693 #18)", async () => {
    const cfg = validateConfig({
      active_preset: "research-multicloud",
      allow_adapters: true,
      adapters: [
        {
          id: "remote-http",
          type: "http",
          url: "https://compute.example.com/adapter",
          enabled: true,
        },
        {
          id: "local-cli",
          type: "cli",
          command: process.execPath,
          args: ["-e", "process.exit(1)"],
          enabled: true,
        },
      ],
    }).config;

    let adapterCalled = 0;
    const baseDeps = {
      probeHardware: async () => ({ gpuVendor: "cpu-only", gpuCount: 0, gpus: [] }),
      probeLocalEndpoints: async () => [],
      executeAdapter: async () => {
        adapterCalled += 1;
        return { ok: true, status: "ready", result: {} };
      },
    };

    const resFlag = await runStatusTool(
      { refresh: true, offline: true },
      { config: cfg, env: {}, deps: baseDeps }
    );
    assert.equal(adapterCalled, 0);
    assert.equal(resFlag.adapters.length, 2);
    for (const adapterSummary of resFlag.adapters) {
      assert.equal(adapterSummary.probed?.ok, false);
      assert.equal(adapterSummary.probed?.skipped, true);
    }

    const resEnv = await runStatusTool(
      { refresh: true },
      { config: cfg, env: { FUSION_OFFLINE: "1" }, deps: baseDeps }
    );
    assert.equal(adapterCalled, 0);
    assert.equal(resEnv.update_check?.skipped, true);
    for (const adapterSummary of resEnv.adapters) {
      assert.equal(adapterSummary.probed?.skipped, true);
    }
  });

  it("forwards env to executeAdapter and records adapter cost in runDispatchTool (CWE-863 #10, CWE-693 #13)", async () => {
    const dir = makeTempDir("fusion-dispatch-cost-");
    try {
      const ledger = createLedger({ configDir: dir });
      const cfg = validateConfig({
        active_preset: "research-multicloud",
        allow_adapters: true,
        cloud_spend_opt_in: true,
        max_cost_usd: 1.0,
        adapters: [
          {
            id: "remote-http",
            type: "http",
            url: "https://compute.example.com/adapter",
            enabled: true,
          },
        ],
      }).config;

      await assert.rejects(
        () =>
          runDispatchTool(
            { adapter_id: "remote-http", operation: "dispatch", payload: { task: "run" } },
            { config: cfg, ledger, env: { FUSION_OFFLINE: "1" } }
          ),
        (err) => err?.code === "OFFLINE_AIRLOCK_BLOCKED"
      );

      const res = await runDispatchTool(
        {
          adapter_id: "remote-http",
          operation: "dispatch",
          payload: { task: "run", max_cost_usd: 0.25 },
        },
        {
          config: cfg,
          ledger,
          env: {},
          deps: {
            safeFetch: async () => ({
              ok: true,
              json: async () => ({
                schema_version: 1,
                ok: true,
                status: "completed",
                result: { usage: { estimated_cost_usd: 0.4 } },
              }),
            }),
          },
        }
      );
      assert.equal(res.provenance.estimated_cost_usd, 0.4);
      assert.equal(ledger.getScorecard().total_estimated_cost_usd, 0.4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims the oldest compact fusion_status rows to fit, and keeps totals and verbose rows", async () => {
    const dir = makeTempDir("fusion-status-trim-");
    try {
      const ledger = createLedger({ configDir: dir });
      // Model 3 gets a second call, so it is the most used.
      for (const i of [3, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
        ledger.recordEvent({
          session_id: "sess_trim",
          tool: "fusion_critique",
          backend_id: "llama-server",
          model: `${"long-model-name-".repeat(14)}${i}`,
          locality: "local",
          tier: "deep",
          ok: true,
          prompt_tokens: 1500,
          completion_tokens: 120,
          latency_ms: 60340,
          routing_reason: "explicit_tier:deep",
          task_label: `task-${i} critique [correctness, security, hallucination, scope_drift]`,
        });
      }
      const status = (sessionId, args = {}) =>
        runStatusTool(args, {
          config: validateConfig({ active_preset: "local-only" }).config,
          ledger,
          sessionId,
          env: {},
          deps: {
            probeHardware: async () => ({ ...COMPACT_STATUS_HARDWARE, free_vram_mib: 1000, power_source: "battery" }),
            probeLocalEndpoints: async () => [],
          },
        });

      // A session with no calls of its own puts the rows in telemetry_all.
      for (const [sessionId, key] of [["sess_trim", "telemetry"], ["sess_empty", "telemetry_all"]]) {
        const res = await status(sessionId);
        const bytes = Buffer.byteLength(JSON.stringify(res), "utf8");
        assert.ok(bytes <= 3896, `${key}: expected <= 3896 bytes, got ${bytes}`);
        assert.equal(res[key].total_calls, 11);
        assert.equal(res[key].recent_tasks.length, 1);
        assert.ok(res[key].by_model.length < 5);
        assert.match(res[key].by_model[0].model, /-3$/);
        assert.match(res[key].recent_tasks[0].task_label, /^task-9 /);
      }

      const verbose = await status("sess_trim", { verbose: true });
      assert.equal(verbose.telemetry.by_model.length, 10);
      assert.equal(verbose.telemetry.recent_tasks.length, 11);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps compact fusion_status under 4 KB with many services, and drops the last rows only if it must", async () => {
    const dir = makeTempDir("fusion-status-services-");
    try {
      const ledger = createLedger({ configDir: dir });
      ledger.recordEvent({
        session_id: "sess_many",
        tool: "fusion_critique",
        backend_id: "llama-server",
        model: "qwen3.8-27b",
        locality: "local",
        tier: "deep",
        ok: true,
        prompt_tokens: 1500,
        completion_tokens: 120,
        latency_ms: 60340,
        routing_reason: "explicit_tier:deep",
        task_label: "critique [correctness, security, scope_drift]",
      });
      const names = ["openai", "anthropic", "gemini", "one", "two", "three"];
      const update = {
        update_available: true,
        current_version: "2.4.1",
        latest_version: "2.5.0",
        last_checked_at: "2026-12-25T00:00:00.000Z",
        message: "fusion-bridge 2.5.0 is available. Run npm install -g fusion-bridge@latest to update.",
      };
      const status = (count, notice = null) =>
        runStatusTool(
          {},
          {
            config: validateConfig({
              active_preset: "cloud-multi-model",
              privacy_mode: "cloud",
              cloud_providers: Object.fromEntries(
                names.slice(0, count).map((name) => [
                  name,
                  {
                    enabled: true,
                    base_url: "https://api.example.com/v1",
                    api_key_env: "TEST_KEY",
                    model: "vendor/some-fast-model-20b-instruct",
                    frontier_model: "vendor/some-large-model-120b-instruct-v2",
                    public_only: true,
                  },
                ])
              ),
            }).config,
            ledger,
            sessionId: "sess_many",
            env: { TEST_KEY: "x" },
            deps: {
              probeHardware: async () => ({ ...COMPACT_STATUS_HARDWARE, free_vram_mib: 1000, power_source: "battery" }),
              probeLocalEndpoints: async () => [
                { id: "llama-server", reachable: true, cached: false, models: [] },
                { id: "ollama", reachable: true, cached: false, models: [] },
              ],
              checkForUpdates: async () => notice,
              detectCloudEnvKeys: () => Object.fromEntries([...names, "TEST_KEY"].map((name) => [name, true])),
            },
          }
        );

      const few = await status(3);
      assert.equal(few.telemetry.recent_tasks.length, 1, "A reply that fits must keep its task");

      for (const [name, notice, modelRows] of [["no notice", null, 1], ["update notice", update, 0]]) {
        const many = await status(6, notice);
        const bytes = Buffer.byteLength(JSON.stringify(many), "utf8");
        assert.ok(many.capabilities.length >= 12, `Expected 12 cloud models, got ${many.capabilities.length}`);
        assert.ok(bytes <= 4096, `${name}: expected <= 4096 bytes, got ${bytes}`);
        assert.equal(many.telemetry.total_calls, 1);
        assert.equal(many.telemetry.by_model.length, modelRows, name);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("v2.1.5: negotiates protocolVersion, captures clientInfo, keeps compact fusion_status <= 4 KB, and prevents fanout/delegate bloat", async () => {
    const dir = makeTempDir("fusion-v215-");
    try {
      const cfg = validateConfig({ active_preset: "local-only" }).config;
      const ledger = createLedger({ configDir: dir });
      for (let i = 0; i < 10; i += 1) {
        ledger.recordEvent({
          session_id: "sess_compact_test",
          tool: i % 2 === 0 ? "fusion_delegate" : "fusion_critique",
          backend_id: i % 3 === 0 ? "ollama" : "llama-server",
          model: `model-${i}`,
          locality: "local",
          tier: i % 2 === 0 ? "fast" : "deep",
          ok: true,
          prompt_tokens: 1500 + i * 100,
          completion_tokens: 120 + i * 10,
          offloaded_file_bytes: 16000,
          latency_ms: 45 + i,
          task_label: `task-${i} summary`,
        });
      }

      let hardware = COMPACT_STATUS_HARDWARE;
      const server = createMcpServer({
        config: cfg,
        ledger,
        sessionId: "sess_compact_test",
        candidates: makeMockCandidates().filter((c) => c.locality === "local"),
        send: () => {},
        deps: {
          probeHardware: async () => hardware,
          probeLocalEndpoints: async () => [
            { id: "llama-server", backend: "llama-server", base_url: "http://127.0.0.1:8080/v1", reachable: true, models: [{ id: "gemma4-26b" }] },
          ],
          detectCloudEnvKeys: () => ({ openai: false, anthropic: false, gemini: false }),
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 10, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          }),
        },
      });

      // 1. Protocol negotiation across supported versions + fallback + clientInfo sanitization
      for (const ver of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) {
        const initRes = await server.handleMessage(
          {
            jsonrpc: "2.0",
            id: `init-${ver}`,
            method: "initialize",
            params: { protocolVersion: ver, clientInfo: { name: "cursor", version: "1.0", extraProp: 123 } },
          },
          { emit: false }
        );
        assert.equal(initRes.result.protocolVersion, ver);
      }
      assert.deepEqual(server.context.getClientInfo(), { name: "cursor", version: "1.0" });

      const initFallback = await server.handleMessage(
        { jsonrpc: "2.0", id: "init-fallback", method: "initialize", params: { protocolVersion: "2099-01-01" } },
        { emit: false }
      );
      assert.equal(initFallback.result.protocolVersion, "2025-11-25");

      // 2. Compact-by-default fusion_status <= 4096 bytes with 10 ledger events
      const compactRes = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: "status-compact",
          method: "tools/call",
          params: {
            name: "fusion_status",
            arguments: {},
            _meta: { "modelcontextprotocol/clientInfo": { name: "grok-build", version: "2.0" } },
          },
        },
        { emit: false }
      );
      assert.equal(compactRes.result.isError, false);
      // A failed headroom check adds its reason, so low memory on battery is the largest reply.
      const sizes = {};
      for (const [name, reading, reason] of [
        ["healthy", {}, undefined],
        ["hot", { gpu_temp_c: 90 }, "GPU temperature (90°C) exceeds max_gpu_temp_c (85°C)."],
        ["low VRAM", { free_vram_mib: 1000 }, "Insufficient free GPU/unified memory (1000 MiB free, need >= 4096 MiB)."],
        ["low RAM", { free_ram_mib: 300 }, "Insufficient free system RAM on GPU host (300 MiB free, need >= 2048 MiB)."],
      ]) {
        for (const power_source of ["ac", "battery"]) {
          hardware = { ...COMPACT_STATUS_HARDWARE, ...reading, power_source };
          const res = await server.handleMessage(
            { jsonrpc: "2.0", id: "status-size", method: "tools/call", params: { name: "fusion_status", arguments: {} } },
            { emit: false }
          );
          sizes[`${name}, ${power_source}`] = Buffer.byteLength(res.result.content[0].text, "utf8");
          assert.equal(res.result.structuredContent.headroom.reason, reason);
        }
      }
      assert.ok(Math.max(...Object.values(sizes)) <= 3896, `Expected every size <= 3896 bytes: ${JSON.stringify(sizes)}`);
      hardware = COMPACT_STATUS_HARDWARE;
      const scCompact = compactRes.result.structuredContent;
      assert.equal(scCompact.compact, true);
      assert.ok(scCompact.telemetry.by_model.length <= 5);
      assert.ok(scCompact.telemetry.recent_tasks.length <= 5);
      assert.equal("tuning_hints" in scCompact, false);

      // 3. Verbose fusion_status restores full history & hints
      const verboseRes = await server.handleMessage(
        { jsonrpc: "2.0", id: "status-verbose", method: "tools/call", params: { name: "fusion_status", arguments: { verbose: true } } },
        { emit: false }
      );
      assert.equal(verboseRes.result.isError, false);
      const scVerbose = verboseRes.result.structuredContent;
      assert.equal(scVerbose.compact, false);
      assert.equal(scVerbose.telemetry.by_model.length, 10);
      assert.equal(scVerbose.telemetry.recent_tasks.length, 10);
      assert.ok(Array.isArray(scVerbose.tuning_hints));

      // 4. fusion_delegate omits null refusal_reason/context_floor_reason and does not echo raw accept/constraints
      const delRes = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: "del-compact",
          method: "tools/call",
          params: {
            name: "fusion_delegate",
            arguments: {
              task: "Summarize",
              accept: "RAW_ACCEPT_SHOULD_NOT_ECHO",
              constraints: ["RAW_CONSTRAINT_SHOULD_NOT_ECHO"],
            },
          },
        },
        { emit: false }
      );
      assert.equal(delRes.result.isError, false);
      const delBody = delRes.result.structuredContent;
      assert.equal("refusal_reason" in delBody, false);
      assert.equal("context_floor_reason" in delBody, false);
      assert.deepEqual(delBody.contract, {
        has_accept: true,
        constraints_count: 1,
        refuse_if_uncertain: false,
      });
      assert.equal(delRes.result.content[0].text.includes("RAW_ACCEPT_SHOULD_NOT_ECHO"), false);
      assert.equal(delRes.result.content[0].text.includes("RAW_CONSTRAINT_SHOULD_NOT_ECHO"), false);

      // 5. fusion_fanout does not leak continuation handles
      const fanRes = await server.handleMessage(
        {
          jsonrpc: "2.0",
          id: "fan-no-leak",
          method: "tools/call",
          params: {
            name: "fusion_fanout",
            arguments: {
              mode: "delegate",
              items: [{ id: "a", task: "t1" }, { id: "b", task: "t2" }],
            },
          },
        },
        { emit: false }
      );
      assert.equal(fanRes.result.isError, false);
      for (const item of fanRes.result.structuredContent.items) {
        assert.equal("continuation_id" in item, false);
        assert.equal("continuation_id" in (item.provenance || {}), false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits -32700 parse errors for malformed JSON and invalid UTF-8 lines over stdio and handles the next valid message", async () => {
    const dir = makeTempDir("fusion-stdio-malformed-");
    const input = new PassThrough();
    const output = new PassThrough();
    const cfg = validateConfig({ active_preset: "local-only" }).config;
    const handle = startMcpServer({
      input,
      output,
      registerSignals: false,
      config: cfg,
      configDir: dir,
    });

    try {
      const messages = [];
      let rawOut = "";
      const initSeen = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for initialize response")), 5000);
        timer.unref?.();
        output.on("data", (chunk) => {
          rawOut += chunk.toString("utf8");
          const parts = rawOut.split("\n");
          rawOut = parts.pop() || "";
          for (const part of parts) {
            const line = part.trim();
            if (!line) continue;
            const parsed = JSON.parse(line);
            messages.push(parsed);
            if (parsed.id === 42) {
              clearTimeout(timer);
              resolve();
            }
          }
        });
      });

      input.write("{not-json\n");
      input.write(Buffer.from([0xff, 0xfe, 0x0a]));
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "initialize", params: {} })}\n`);
      await initSeen;

      const sendMalformedLine = async () => {
        const lineSeen = new Promise((resolve) => handle.rl.once("line", resolve));
        input.write("{not-json\n");
        await lineSeen;
        await new Promise((resolve) => setImmediate(resolve));
      };
      output.end();
      await sendMalformedLine();
      output.destroy();
      await sendMalformedLine();
      input.end();

      assert.equal(messages.length, 3, `Expected 2 parse errors plus initialize response, got ${messages.length}`);
      for (const parseErr of messages.slice(0, 2)) {
        assert.deepEqual(parseErr, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      const initMsg = messages[2];
      assert.equal(initMsg.jsonrpc, "2.0");
      assert.equal(initMsg.id, 42);
      assert.equal(initMsg.result.serverInfo.name, "fusion-bridge");
      assert.equal(rawOut.trim(), "");
    } finally {
      handle.close();
      input.destroy();
      output.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fusion_fanout image items", () => {
  const png = (tail) =>
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tail]).toString("base64");
  const image = (tail) => ({ data: png(tail), mime_type: "image/png" });
  const localCandidates = () => makeMockCandidates().filter((c) => c.locality === "local");

  // The fake checks images as the real callLlm does, so a bad image reaching it counts as a backend failure.
  function makeRuntime(dir, overrides = {}) {
    const calls = [];
    let inFlight = 0;
    const state = { calls, peak: 0 };
    state.runtime = {
      config: validateConfig({ active_preset: "local-only" }).config,
      candidates: localCandidates(),
      ledger: createLedger({ configDir: dir }),
      hardware: COMPACT_STATUS_HARDWARE,
      pathGuardOptions: { allowedRoots: [dir], baseDir: dir },
      deps: {
        callLlm: async (req, deps) => {
          normalizeImageAttachments(req.images, deps);
          calls.push(req);
          inFlight += 1;
          state.peak = Math.max(state.peak, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          return {
            ok: true,
            model: req.model,
            text: JSON.stringify({ verdict: "VERIFIED", summary: "ok", findings: [] }),
            usage: { promptTokens: 10, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 15,
          };
        },
      },
      ...overrides,
    };
    return state;
  }

  async function withDir(fn) {
    const dir = makeTempDir("fusion-fanout-img-");
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("accepts item images with the same shape as fusion_delegate and rejects unknown keys", () => {
    const ok = validateToolArguments("fusion_fanout", { items: [{ task: "t", images: [image(1)] }] });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
    const bad = validateToolArguments("fusion_fanout", {
      items: [{ task: "t", images: [{ path: "a.png", extra: true }] }],
    });
    assert.equal(bad.ok, false);
    assert.match(JSON.stringify(bad.errors), /extra/);

    const { description: fanoutDesc, ...fanoutShape } =
      TOOL_SCHEMAS.fusion_fanout.inputSchema.properties.items.items.properties.images;
    const { description: delegateDesc, ...delegateShape } =
      TOOL_SCHEMAS.fusion_delegate.inputSchema.properties.images;
    assert.deepEqual(fanoutShape, delegateShape);
    assert.match(fanoutDesc, /Delegate mode only/);
    assert.notEqual(fanoutDesc, delegateDesc);
  });

  it("gives each delegate item only its own images", () =>
    withDir(async (dir) => {
      const state = makeRuntime(dir);
      const res = await runFanoutTool(
        {
          items: [
            { id: "a", task: "task-a", images: [image(1)] },
            { id: "b", task: "task-b", images: [image(2)] },
            { id: "c", task: "task-c" },
          ],
        },
        state.runtime
      );
      assert.equal(res.succeeded, 3, JSON.stringify(res.items));
      const imagesFor = (task) => state.calls.find((c) => c.userPrompt.includes(task)).images;
      assert.deepEqual(imagesFor("task-a"), [image(1)]);
      assert.deepEqual(imagesFor("task-b"), [image(2)]);
      assert.deepEqual(imagesFor("task-c"), []);
    }));

  it("fails only the item whose image path is outside the workspace", () =>
    withDir((dir) =>
      withDir(async (outside) => {
        const outsidePng = path.join(outside, "x.png");
        fs.writeFileSync(outsidePng, Buffer.from(png(3), "base64"));
        fs.writeFileSync(path.join(dir, "ok.png"), Buffer.from(png(1), "base64"));
        const state = makeRuntime(dir);
        const res = await runFanoutTool(
          {
            items: [
              { id: "a", task: "task-a", images: [{ path: "ok.png" }] },
              { id: "out", task: "task-out", images: [{ path: outsidePng }] },
              { id: "c", task: "task-c" },
            ],
          },
          state.runtime
        );
        assert.deepEqual(res.items.map((i) => i.ok), [true, false, true]);
        assert.match(res.items[1].error, /Image path rejected/);
      })
    ));

  it("keeps rejected images from opening the circuit breaker for later items", () =>
    withDir(async (dir) => {
      const state = makeRuntime(dir);
      const bad = (id) => ({ id, task: id, images: [{ path: `${id}-missing.png` }] });
      const res = await runFanoutTool(
        { items: [bad("b1"), bad("b2"), bad("b3"), { id: "good", task: "good", images: [image(1)] }] },
        state.runtime
      );
      assert.deepEqual(res.items.map((i) => i.ok), [false, false, false, true], JSON.stringify(res.items));
      assert.equal(state.calls.length, 1);
    }));

  it("fails an image item in critique mode and still runs the others", () =>
    withDir(async (dir) => {
      const state = makeRuntime(dir);
      const res = await runFanoutTool(
        {
          items: [
            { id: "img", lens: "security", content: "const a = 1;", images: [image(1)] },
            { id: "txt", lens: "correctness", content: "const b = 2;" },
          ],
        },
        state.runtime
      );
      assert.equal(res.mode, "critique");
      assert.deepEqual(res.items.map((i) => i.ok), [false, true]);
      assert.match(res.items[0].error, /images need delegate mode/);
      assert.equal(state.calls.length, 1);
      assert.ok(state.calls[0].userPrompt.includes("const b = 2;"));
    }));

  it("applies confidentiality to every image item", () =>
    withDir(async (dir) => {
      const config = validateConfig({ active_preset: "budget-hybrid", allow_cloud_images: true }).config;
      const run = async (confidentiality, candidates = makeMockCandidates()) => {
        const state = makeRuntime(dir, { config, candidates });
        const res = await runFanoutTool(
          {
            confidentiality,
            items: [1, 2].map((n) => ({ id: `i${n}`, task: `t${n}`, tier: "deep", images: [image(n)] })),
          },
          state.runtime
        );
        return { res, localities: state.calls.map((c) => c.locality) };
      };
      for (const confidentiality of ["public", "internal"]) {
        assert.deepEqual((await run(confidentiality)).localities, ["cloud", "cloud"]);
      }
      assert.deepEqual((await run("local_only")).localities, ["local", "local"]);

      const cloudOnly = makeMockCandidates().filter((c) => c.locality === "cloud");
      const blocked = await run("local_only", cloudOnly);
      assert.equal(blocked.res.failed, 2);
      assert.deepEqual(blocked.localities, []);
    }));

  it("runs image calls at the local concurrency limit in cloud privacy mode", () =>
    withDir(async (dir) => {
      const config = validateConfig({ active_preset: "cloud-multi-model" }).config;
      const run = async (extra) => {
        const state = makeRuntime(dir, { config, candidates: makeMockCandidates() });
        const res = await runFanoutTool(
          { items: [1, 2, 3].map((n) => ({ id: `i${n}`, task: `t${n}`, ...extra })) },
          state.runtime
        );
        assert.equal(res.succeeded, 3, JSON.stringify(res.items));
        return { res, peak: state.peak };
      };
      const withImages = await run({ images: [image(1)] });
      assert.equal(withImages.res.effective_concurrency, 1);
      assert.equal(withImages.peak, 1);
      assert.equal(withImages.res.provenance.locality, "cloud");
      assert.equal((await run({})).res.effective_concurrency, 4);
    }));
});

describe("fusion_fanout reply size warning", () => {
  it("omits warning when combined reply is at or under 8,000 characters and adds a front warning when over 8,000 characters", async () => {
    const dir = makeTempDir("fusion-fanout-size-");
    try {
      const ledger = createLedger({ configDir: dir });
      const config = validateConfig({ active_preset: "local-only" }).config;
      const candidates = makeMockCandidates().filter((c) => c.locality === "local");
      const makeRuntime = (replyText) => ({
        config,
        ledger,
        candidates,
        hardware: COMPACT_STATUS_HARDWARE,
        deps: {
          probeHardware: async () => COMPACT_STATUS_HARDWARE,
          callLlm: async () => ({
            ok: true,
            model: candidates[0].model,
            text: replyText,
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 200 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          }),
        },
      });

      const smallRes = await runFanoutTool(
        { items: [{ id: "small-1", task: "summarize" }] },
        makeRuntime("short reply")
      );
      assert.equal(smallRes.ok, true);
      assert.equal("warning" in smallRes, false);
      assert.ok(JSON.stringify(smallRes).length <= 8000);

      const largeRes = await runFanoutTool(
        {
          items: [1, 2, 3, 4].map((n) => ({ id: `big-${n}`, task: `summarize ${n}` })),
        },
        makeRuntime("x".repeat(2200))
      );
      assert.equal(largeRes.ok, true);
      assert.equal(typeof largeRes.warning, "string");
      assert.match(largeRes.warning, /8,?000/);
      assert.match(largeRes.warning, /fewer items/i);
      const keys = Object.keys(largeRes);
      assert.ok(keys.indexOf("warning") <= 1, `expected warning near front of reply, got keys: ${keys.join(",")}`);
      assert.ok(JSON.stringify(largeRes).length > 8000);
      assert.equal(largeRes.items.length, 4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
