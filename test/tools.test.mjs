import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { clearEndpointCache, probeLocalEndpoints } from "../src/discovery/endpoints.mjs";
import { createMcpServer } from "../src/mcp/server.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { arbitrateCritiques, parseCritiqueVerdict } from "../src/tools/critique.mjs";
import { runDispatchTool } from "../src/tools/dispatch.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
          params: { name: "fusion_status", arguments: { include_hints: true } },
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
});
