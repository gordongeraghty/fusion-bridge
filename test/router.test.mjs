import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { executeAdapter } from "../src/providers/adapter_client.mjs";
import { callLlm, normalizeImageAttachments } from "../src/providers/llm_client.mjs";
import {
  buildLocalInferenceGuardParams,
  createLocalManager,
} from "../src/providers/local_manager.mjs";
import {
  applyContextFloorGuard,
  filterEligibleCandidates,
  routeAndExecute,
} from "../src/router/capability_router.mjs";
import { classifyFilePriority, packContent } from "../src/router/pack.mjs";
import {
  computeSafeFanoutConcurrency,
  createRequestQueue,
} from "../src/router/queue.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Smart Context Packing (G4)", () => {
  it("prioritizes security and source hunks over lockfiles and minified bundles", () => {
    const lockDiff = [
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,5 +1,50 @@",
      "+".repeat(1) + "x".repeat(4000),
      "",
    ].join("\n");

    const minDiff = [
      "diff --git a/dist/bundle.min.js b/dist/bundle.min.js",
      "--- a/dist/bundle.min.js",
      "+++ b/dist/bundle.min.js",
      "@@ -1,1 +1,1 @@",
      "+" + "m".repeat(3000),
      "",
    ].join("\n");

    const securityDiff = [
      "diff --git a/src/auth/verify_token.mjs b/src/auth/verify_token.mjs",
      "--- a/src/auth/verify_token.mjs",
      "+++ b/src/auth/verify_token.mjs",
      "@@ -10,3 +10,5 @@",
      "+export function verifyJwt(token) { return token.startsWith('valid'); }",
      "",
    ].join("\n");

    const sourceDiff = [
      "diff --git a/src/router/core.mjs b/src/router/core.mjs",
      "--- a/src/router/core.mjs",
      "+++ b/src/router/core.mjs",
      "@@ -1,2 +1,4 @@",
      "+export const ROUTER_READY = true;",
      "",
    ].join("\n");

    const combined = `${lockDiff}${minDiff}${securityDiff}${sourceDiff}`;
    const packed = packContent(combined, { maxChars: 1200 });

    assert.equal(packed.truncated, true);
    assert.ok(packed.text.includes("src/auth/verify_token.mjs"));
    assert.ok(packed.text.includes("src/router/core.mjs"));
    assert.ok(packed.droppedFiles.includes("package-lock.json"));
    assert.ok(packed.droppedFiles.includes("dist/bundle.min.js"));
    assert.equal(classifyFilePriority("src/auth/policy.mjs").priority, 4);
    assert.equal(classifyFilePriority("package-lock.json").priority, 1);
  });
});

describe("Bounded Queue & Hardware-Safe Concurrency (G9)", () => {
  it("enforces maxQueueSize and cancels queued jobs immediately on AbortSignal", async () => {
    const queue = createRequestQueue({ maxConcurrency: 1, maxQueueSize: 1 });
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });

    const p1 = queue.enqueue(() => firstGate);
    const ac = new AbortController();
    const p2 = queue.enqueue(() => "second", { signal: ac.signal });

    // Third job overflows queue (1 active + 1 queued)
    await assert.rejects(() => queue.enqueue(() => "third"), (err) => err.code === "QUEUE_FULL");

    // Abort p2 while still queued
    ac.abort(new Error("user cancelled"));
    await assert.rejects(() => p2, (err) => err.aborted === true);

    releaseFirst("first-done");
    assert.equal(await p1, "first-done");
  });

  it("serializes single-GPU local fanout and parallelizes multi-GPU and cloud", () => {
    assert.equal(
      computeSafeFanoutConcurrency({
        requestedConcurrency: 4,
        locality: "local",
        hardware: { gpuCount: 1, gpus: [{ name: "RTX" }] },
      }),
      1
    );
    assert.equal(
      computeSafeFanoutConcurrency({
        requestedConcurrency: 4,
        locality: "local",
        hardware: { gpuCount: 2, gpus: [{ name: "GPU0" }, { name: "GPU1" }] },
      }),
      2
    );
    assert.equal(
      computeSafeFanoutConcurrency({
        requestedConcurrency: 6,
        locality: "cloud",
        hardware: { gpuCount: 0, gpus: [] },
      }),
      6
    );
    assert.equal(
      computeSafeFanoutConcurrency({
        requestedConcurrency: 4,
        locality: "local",
        hardware: { gpu_count: 2 },
      }),
      2
    );
  });
});

describe("Savings & Health Ledger", () => {
  it("writes append-only JSONL, trips circuit breaker after 3 failures, and ignores aborts", () => {
    const dir = makeTempDir("fusion-ledger-");
    try {
      const ledger = createLedger({ configDir: dir, cooldownMs: 30_000 });
      const t0 = 1_700_000_000_000;

      // Aborted calls must NEVER trip circuit breaker (G9)
      for (let i = 0; i < 4; i += 1) {
        ledger.recordEvent({
          tool: "fusion_delegate",
          backend_id: "local-a",
          locality: "local",
          ok: false,
          aborted: true,
          timestampMs: t0 + i * 100,
        });
      }
      assert.equal(ledger.isCircuitOpen("local-a", t0 + 500).open, false);

      // 3 consecutive real failures open the circuit
      for (let i = 0; i < 3; i += 1) {
        ledger.recordEvent({
          tool: "fusion_delegate",
          backend_id: "local-a",
          locality: "local",
          ok: false,
          aborted: false,
          error_code: "HTTP_500",
          timestampMs: t0 + 1000 + i * 100,
        });
      }
      const openState = ledger.isCircuitOpen("local-a", t0 + 2000);
      assert.equal(openState.open, true);
      assert.equal(openState.consecutiveFailures, 3);

      // Success on another backend records savings
      ledger.recordEvent({
        tool: "fusion_delegate",
        backend_id: "local-b",
        locality: "local",
        ok: true,
        latency_ms: 120,
        estimated_cost_usd: 0,
        secret_detected: true,
        secret_blocked: true,
        timestampMs: t0 + 2500,
      });

      const scorecard = ledger.getScorecard({ now: t0 + 2600 });
      assert.equal(scorecard.total_calls, 8);
      assert.ok(scorecard.total_estimated_savings_usd > 0);
      assert.equal(scorecard.secrets_blocked_total, 1);
      assert.equal(scorecard.circuit_breakers["local-a"].open, true);

      const hints = ledger.getTuningHints({ now: t0 + 2600 });
      assert.ok(hints.some((h) => h.includes("circuit breaker")));
      assert.equal(fs.existsSync(path.join(dir, "config.json")), false);

      // Verify snake_case free_vram_mib triggers GPU hint when only cloud calls occurred
      const cloudDir = makeTempDir("fusion-ledger-vram-");
      try {
        const cloudLedger = createLedger({ configDir: cloudDir });
        cloudLedger.recordEvent({
          tool: "fusion_delegate",
          backend_id: "openai",
          locality: "cloud",
          ok: true,
          timestampMs: t0 + 3000,
        });
        const vramHints = cloudLedger.getTuningHints({
          config: { min_free_vram_mib: 4096 },
          hardware: { free_vram_mib: 12288 },
          now: t0 + 3100,
        });
        assert.ok(vramHints.some((h) => h.includes("12288 MiB free VRAM")));
      } finally {
        fs.rmSync(cloudDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Local Manager, LLM Client & Adapter Client (G5, G9, G10)", () => {
  it("applies preserve_thinking=false and enable_thinking=false guards for llama-server Router Mode", () => {
    const qwenGuard = buildLocalInferenceGuardParams({
      backend: "llama-server",
      model: "qwen3.8-27b",
      tier: "deep",
      isLlamaRouter: true,
    });
    assert.equal(qwenGuard.chat_template_kwargs.preserve_thinking, false);
    assert.equal(qwenGuard.chat_template_kwargs.enable_thinking, false);

    const gemmaGuard = buildLocalInferenceGuardParams({
      backend: "llama-server",
      model: "gemma4-26b",
      tier: "fast",
      isLlamaRouter: true,
    });
    assert.equal(gemmaGuard.enable_thinking, false);
    assert.equal(gemmaGuard.chat_template_kwargs.enable_thinking, false);
  });

  it("does not poison negative cache on AbortError and tears down managed process cleanly", async () => {
    let killed = false;
    const fakeProc = new EventEmitter();
    fakeProc.pid = 99999;
    fakeProc.stderr = new EventEmitter();
    fakeProc.kill = () => {
      killed = true;
    };

    let healthChecks = 0;
    const manager = createLocalManager({
      registerProcessHooks: false,
      platform: "linux",
      pollIntervalMs: 5,
      fs: { existsSync: () => true },
      spawn: () => fakeProc,
      safeFetch: async (url, opts) => {
        if (opts?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        healthChecks += 1;
        // First health check fails (triggers spawn), second succeeds
        return {
          ok: healthChecks >= 2,
          json: async () => ({ data: [{ id: "gemma4-26b" }] }),
        };
      },
    });

    // Aborted probe must not poison negative cache
    const ac = new AbortController();
    ac.abort();
    const abortedModels = await manager.probeReachableModels("http://127.0.0.1:8080/v1", {
      signal: ac.signal,
    });
    assert.deepEqual(abortedModels, []);
    assert.equal(manager.isNegativeCached("http://127.0.0.1:8080/v1"), false);

    const backendCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      auto_manage: true,
      idle_stop_ms: 5000,
      llama_server_exe: "llama-server",
      llama_models_preset: "/tmp/models.ini",
      llama_models_max: 1,
    };

    await manager.withManagedBackend(backendCfg, async () => "ok");
    assert.equal(manager.getManagedState()["llama-server"].running, true);
    manager.stopAllSync();
    assert.equal(killed, true);
    assert.equal(manager.getManagedState()["llama-server"].running, false);
  });

  it("spares pre-existing llama-server.exe PIDs while killing detached child PIDs on win32 stopAllSync", async () => {
    const fakeProc = new EventEmitter();
    fakeProc.pid = 4000;
    fakeProc.stderr = new EventEmitter();
    fakeProc.kill = () => {};

    let healthChecks = 0;
    let tasklistCalls = 0;
    const killedPids = [];

    const manager = createLocalManager({
      registerProcessHooks: false,
      platform: "win32",
      pollIntervalMs: 5,
      fs: { existsSync: () => true },
      spawn: () => fakeProc,
      execFileSync: (cmd, args) => {
        if (cmd === "tasklist") {
          tasklistCalls += 1;
          if (tasklistCalls === 1) {
            return '"llama-server.exe","1111","Console","1","500,000 K"\r\n';
          }
          return [
            '"llama-server.exe","1111","Console","1","500,000 K"',
            '"llama-server.exe","4000","Console","1","120,000 K"',
            '"llama-server.exe","5001","Console","1","900,000 K"',
            '"llama-server.exe","5002","Console","1","900,000 K"',
          ].join("\r\n");
        }
        if (cmd === "taskkill") {
          assert.equal(args[0], "/PID");
          assert.equal(args[2], "/T");
          assert.equal(args[3], "/F");
          killedPids.push(args[1]);
          return "";
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      safeFetch: async () => {
        healthChecks += 1;
        return {
          ok: healthChecks >= 2,
          json: async () => ({ data: [{ id: "gemma4-26b" }] }),
        };
      },
    });

    const backendCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      auto_manage: true,
      idle_stop_ms: 5000,
      llama_server_exe: "llama-server.exe",
      llama_models_preset: "C:\\models\\models.ini",
      llama_models_max: 1,
    };

    await manager.withManagedBackend(backendCfg, async () => "ok");
    assert.equal(manager.getManagedState()["llama-server"].running, true);

    manager.stopAllSync();
    assert.equal(tasklistCalls, 2);
    assert.deepEqual(killedPids, ["4000", "5001", "5002"]);
    assert.equal(killedPids.includes("1111"), false);
    assert.equal(manager.getManagedState()["llama-server"].running, false);
  });

  it("polls tasklist during win32 stopAllSync until dying llama-server.exe child is reaped", async () => {
    const fakeProc = new EventEmitter();
    fakeProc.pid = 4000;
    fakeProc.stderr = new EventEmitter();
    fakeProc.kill = () => {};

    let healthChecks = 0;
    let tasklistCalls = 0;
    const killedPids = [];
    const sleepCalls = [];

    const manager = createLocalManager({
      registerProcessHooks: false,
      platform: "win32",
      pollIntervalMs: 5,
      reapTimeoutMs: 300,
      sleepSync: (ms) => {
        sleepCalls.push(ms);
      },
      fs: { existsSync: () => true },
      spawn: () => fakeProc,
      execFileSync: (cmd, args) => {
        if (cmd === "tasklist") {
          tasklistCalls += 1;
          if (tasklistCalls === 1) {
            return "";
          }
          if (tasklistCalls === 2 || tasklistCalls === 3) {
            return '"llama-server.exe","5001","Console","1","900,000 K"\r\n';
          }
          return "";
        }
        if (cmd === "taskkill") {
          assert.equal(args[0], "/PID");
          assert.equal(args[2], "/T");
          assert.equal(args[3], "/F");
          killedPids.push(args[1]);
          return "";
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      safeFetch: async () => {
        healthChecks += 1;
        return {
          ok: healthChecks >= 2,
          json: async () => ({ data: [{ id: "gemma4-26b" }] }),
        };
      },
    });

    const backendCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      auto_manage: true,
      idle_stop_ms: 5000,
      llama_server_exe: "llama-server.exe",
      llama_models_preset: "C:\\models\\models.ini",
      llama_models_max: 1,
    };

    await manager.withManagedBackend(backendCfg, async () => "ok");
    assert.equal(manager.getManagedState()["llama-server"].running, true);

    manager.stopAllSync();
    assert.equal(tasklistCalls, 4);
    assert.deepEqual(killedPids, ["4000", "5001", "5001"]);
    assert.deepEqual(sleepCalls, [100]);
    assert.equal(manager.getManagedState()["llama-server"].running, false);
  });

  it("handles reasoning-token exhaustion retry, 404 fallback, Anthropic/Gemini/Ollama, and image payloads", async () => {
    // 1. Reasoning-token exhaustion recovery (G5)
    let openaiCalls = 0;
    const reasoningRes = await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3.8-27b",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
        tier: "deep",
      },
      {
        safeFetch: async (_url, opts) => {
          openaiCalls += 1;
          const body = JSON.parse(opts.body);
          if (openaiCalls === 1) {
            assert.equal(body.chat_template_kwargs.preserve_thinking, false);
            return {
              ok: true,
              json: async () => ({
                choices: [{ message: { content: "" }, finish_reason: "length" }],
              }),
            };
          }
          assert.ok(body.max_tokens >= 4096);
          return {
            ok: true,
            json: async () => ({
              model: "qwen3.8-27b",
              choices: [{ message: { content: "Recovered answer" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          };
        },
      }
    );
    assert.equal(reasoningRes.text, "Recovered answer");
    assert.equal(reasoningRes.reasoningRetryUsed, true);
    assert.equal(openaiCalls, 2);

    // 2. HTTP 404 model fallback (G5)
    let seenModels = [];
    const fallbackRes = await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "gpt-missing",
        fallbackModel: "gpt-4.1-mini",
        systemPrompt: "sys",
        userPrompt: "hi",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          seenModels.push(body.model);
          if (body.model === "gpt-missing") {
            return { ok: false, status: 404, text: async () => "model not found" };
          }
          return {
            ok: true,
            json: async () => ({
              model: "gpt-4.1-mini",
              choices: [{ message: { content: "Fallback worked" }, finish_reason: "stop" }],
            }),
          };
        },
      }
    );
    assert.deepEqual(seenModels, ["gpt-missing", "gpt-4.1-mini"]);
    assert.equal(fallbackRes.fallbackUsed, true);
    assert.equal(fallbackRes.text, "Fallback worked");

    // 3. Gemini with image payload & API key in header (never URL)
    const geminiRes = await callLlm(
      {
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "gem-key",
        model: "gemini-2.5-flash",
        systemPrompt: "sys",
        userPrompt: "describe image",
        images: [{ data: Buffer.from("pngbytes").toString("base64"), mime_type: "image/png" }],
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: async (url, opts) => {
          assert.ok(!url.includes("gem-key"));
          assert.equal(opts.headers["x-goog-api-key"], "gem-key");
          const body = JSON.parse(opts.body);
          assert.equal(body.contents[0].parts[1].inline_data.mime_type, "image/png");
          return {
            ok: true,
            json: async () => ({
              candidates: [{ content: { parts: [{ text: "A test image" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
            }),
          };
        },
      }
    );
    assert.equal(geminiRes.text, "A test image");

    // 4. Anthropic API
    const anthropicRes = await callLlm(
      {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "ant-key",
        model: "claude-3-5-haiku-latest",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: async (_url, opts) => {
          assert.equal(opts.headers["x-api-key"], "ant-key");
          return {
            ok: true,
            json: async () => ({
              model: "claude-3-5-haiku-latest",
              content: [{ type: "text", text: "Anthropic ok" }],
              usage: { input_tokens: 12, output_tokens: 8 },
            }),
          };
        },
      }
    );
    assert.equal(anthropicRes.text, "Anthropic ok");

    // 5. Ollama native /api/chat with path-guarded local PNG image
    const imgDir = makeTempDir("fusion-img-");
    try {
      const pngPath = path.join(imgDir, "sample.png");
      fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const ollamaRes = await callLlm(
        {
          provider: "ollama",
          backend: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "gemma4-26b",
          systemPrompt: "sys",
          userPrompt: "inspect screenshot",
          images: [{ path: pngPath }],
          locality: "local",
          costTier: "free",
        },
        {
          pathGuardOptions: { allowedRoots: [imgDir] },
          safeFetch: async (url, opts) => {
            assert.equal(url, "http://127.0.0.1:11434/api/chat");
            const body = JSON.parse(opts.body);
            assert.equal(body.messages[1].images.length, 1);
            assert.equal(body.messages[1].images[0], Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
            return {
              ok: true,
              json: async () => ({
                model: "gemma4-26b",
                message: { content: "Ollama image ok" },
                prompt_eval_count: 100,
                eval_count: 15,
              }),
            };
          },
        }
      );
      assert.equal(ollamaRes.text, "Ollama image ok");
    } finally {
      fs.rmSync(imgDir, { recursive: true, force: true });
    }
  });

  it("rejects non-image files and MIME mismatches in normalizeImageAttachments (P0 Path Guard)", () => {
    // Non-image workspace file must be rejected even when caller spoofs mime_type
    assert.throws(
      () => normalizeImageAttachments([{ path: "package.json", mime_type: "image/png" }]),
      /Image path rejected|not an allowed image format/i
    );

    const imgDir = makeTempDir("fusion-img-guard-");
    try {
      const pngPath = path.join(imgDir, "sample.png");
      const svgPath = path.join(imgDir, "vector.svg");
      fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(svgPath, "<svg></svg>", "utf8");

      // Caller mime_type contradicting detected file MIME type must be rejected
      assert.throws(
        () =>
          normalizeImageAttachments(
            [{ path: pngPath, mime_type: "image/jpeg" }],
            { pathGuardOptions: { allowedRoots: [imgDir] } }
          ),
        /MIME type mismatch/i
      );

      // Unsupported image MIME type (.svg -> image/svg+xml) must be rejected
      assert.throws(
        () =>
          normalizeImageAttachments(
            [{ path: svgPath, mime_type: "image/png" }],
            { pathGuardOptions: { allowedRoots: [imgDir] } }
          ),
        /Unsupported image MIME type/i
      );

      // Missing image file must be rejected (mustExist: true)
      assert.throws(
        () =>
          normalizeImageAttachments(
            [{ path: path.join(imgDir, "missing.png"), mime_type: "image/png" }],
            { pathGuardOptions: { allowedRoots: [imgDir] } }
          ),
        /Image path rejected|does not exist/i
      );

      // Valid existing PNG with matching mime_type succeeds
      const ok = normalizeImageAttachments(
        [{ path: pngPath, mime_type: "image/png" }],
        { pathGuardOptions: { allowedRoots: [imgDir] } }
      );
      assert.equal(ok.length, 1);
      assert.equal(ok[0].mimeType, "image/png");
      assert.equal(ok[0].source, "path");
    } finally {
      fs.rmSync(imgDir, { recursive: true, force: true });
    }
  });

  it("executes CLI and HTTP compute adapters via adapter_contract", async () => {
    const cliAdapter = {
      id: "echo-cli",
      type: "cli",
      command: process.execPath,
      args: [
        "-e",
        "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const req=JSON.parse(d);process.stdout.write(JSON.stringify({schema_version:1,ok:true,status:'completed',result:{echo:req.payload.job,op:req.operation}}));});",
      ],
      enabled: true,
      timeout_ms: 5000,
      capabilities: { modalities: ["compute"], locality: "local", cost_tier: "free", tier: "compute" },
    };

    const cliRes = await executeAdapter({
      adapter: cliAdapter,
      operation: "dispatch",
      payload: { job: "train-lora" },
      config: { privacy_mode: "hybrid", allow_adapters: true },
    });
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.result.echo, "train-lora");
    assert.equal(cliRes.result.op, "dispatch");

    const httpAdapter = {
      id: "remote-gpu",
      type: "http",
      url: "https://compute.example.com/adapter",
      enabled: true,
      timeout_ms: 5000,
      capabilities: { modalities: ["compute"], locality: "adapter", cost_tier: "free", tier: "compute" },
    };
    const httpRes = await executeAdapter(
      {
        adapter: httpAdapter,
        operation: "probe",
        payload: {},
        config: { privacy_mode: "hybrid", allow_adapters: true, max_cost_usd: 1 },
      },
      {
        safeFetch: async () => ({
          ok: true,
          json: async () => ({ schema_version: 1, ok: true, status: "ready", result: { gpus: 4 } }),
        }),
      }
    );
    assert.equal(httpRes.ok, true);
    assert.equal(httpRes.result.gpus, 4);
  });
});

describe("Capability Router: Context-Floor Guard & Escalation Cap (G1, G12)", () => {
  it("auto-bumps fast tier to deep BEFORE dispatch when payload exceeds fast safe window", async () => {
    const config = validateConfig({ active_preset: "budget-hybrid" }).config;
    const candidates = [
      {
        candidate_id: "local:fast",
        backend_id: "local",
        backend: "llama-server",
        provider: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        model: "small-4b",
        modalities: ["text"],
        locality: "local",
        cost_tier: "free",
        tier: "fast",
        context_window: 2048, // safe window = 1536 tokens (~6144 chars)
        reachable: true,
      },
      {
        candidate_id: "local:deep",
        backend_id: "local",
        backend: "llama-server",
        provider: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        model: "deep-27b",
        modalities: ["text"],
        locality: "local",
        cost_tier: "free",
        tier: "deep",
        context_window: 65536,
        reachable: true,
      },
    ];

    const floor = applyContextFloorGuard({
      requestedTier: "fast",
      eligibleCandidates: candidates,
      payloadTokens: 4000,
    });
    assert.equal(floor.contextFloorBumped, true);
    assert.equal(floor.effectiveTier, "deep");

    const calledModels = [];
    const res = await routeAndExecute(
      {
        task: "Analyze large file",
        content: "a".repeat(16000), // ~4000 tokens -> exceeds fast window (1536)
        tier: "fast",
      },
      {
        config,
        candidates,
        hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
        deps: {
          callLlm: async (req) => {
            calledModels.push(req.model);
            return {
              ok: true,
              model: req.model,
              text: "Deep analysis complete",
              usage: { promptTokens: 4000, completionTokens: 50 },
              estimatedCostUsd: 0,
              latencyMs: 25,
            };
          },
        },
      }
    );

    assert.deepEqual(calledModels, ["deep-27b"]);
    assert.equal(res.context_floor_bumped, true);
    assert.equal(res.tier, "deep");
    assert.equal(res.model_used, "deep-27b");
  });

  it("enforces cheap-first escalation ladder with hard max_escalations=2 cap", async () => {
    const dir = makeTempDir("fusion-router-");
    try {
      const config = validateConfig({
        active_preset: "budget-hybrid",
        max_escalations: 2,
      }).config;
      const ledger = createLedger({ configDir: dir });

      const candidates = [
        {
          candidate_id: "c1",
          backend_id: "b1",
          provider: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          model: "tier1-fast",
          modalities: ["text"],
          locality: "local",
          cost_tier: "free",
          tier: "fast",
          context_window: 32768,
          reachable: true,
        },
        {
          candidate_id: "c2",
          backend_id: "b2",
          provider: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          model: "tier2-deep-local",
          modalities: ["text"],
          locality: "local",
          cost_tier: "free",
          tier: "deep",
          context_window: 32768,
          reachable: true,
        },
        {
          candidate_id: "c3",
          backend_id: "b3",
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          model: "tier3-cloud-low",
          modalities: ["text"],
          locality: "cloud",
          cost_tier: "low",
          tier: "deep",
          context_window: 128000,
          reachable: true,
        },
        {
          candidate_id: "c4",
          backend_id: "b4",
          provider: "openai",
          base_url: "https://api.openai.com/v1",
          model: "tier4-frontier",
          modalities: ["text"],
          locality: "cloud",
          cost_tier: "frontier",
          tier: "frontier",
          context_window: 200000,
          reachable: true,
        },
      ];

      const attempted = [];
      await assert.rejects(
        () =>
          routeAndExecute(
            {
              task: "Solve hard task",
              tier: "fast",
              escalate: true,
              maxEscalations: 5, // Must be clamped by config.max_escalations = 2!
            },
            {
              config,
              ledger,
              candidates,
              hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
              deps: {
                callLlm: async (req) => {
                  attempted.push(req.model);
                  throw new Error(`simulated failure on ${req.model}`);
                },
              },
            }
          ),
        /All 3 routed attempt\(s\) failed/
      );

      // 1 initial + 2 escalations = 3 total attempts; 4th candidate MUST NOT be attempted
      assert.deepEqual(attempted, ["tier1-fast", "tier2-deep-local", "tier3-cloud-low"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks cloud forwarding when secrets are detected (G12) while still allowing local", () => {
    const config = validateConfig({
      active_preset: "budget-hybrid",
      block_cloud_on_secret: true,
    }).config;

    const candidates = [
      {
        candidate_id: "local:fast",
        backend_id: "local",
        base_url: "http://127.0.0.1:8080/v1",
        modalities: ["text"],
        locality: "local",
        cost_tier: "free",
        tier: "fast",
        context_window: 32768,
      },
      {
        candidate_id: "openai:deep",
        backend_id: "openai",
        base_url: "https://api.openai.com/v1",
        modalities: ["text"],
        locality: "cloud",
        cost_tier: "low",
        tier: "deep",
        context_window: 128000,
      },
    ];

    const filtered = filterEligibleCandidates({
      candidates,
      secretDetected: true,
      config,
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
    });

    assert.equal(filtered.eligible.length, 1);
    assert.equal(filtered.eligible[0].candidate_id, "local:fast");
    assert.equal(filtered.secretBlocked, true);
  });

  it("forwards parentSignal to probeLocalEndpoints during routeAndExecute discovery", async () => {
    const config = validateConfig({ active_preset: "local-only" }).config;
    const ac = new AbortController();
    let seenOptions = null;

    const res = await routeAndExecute(
      {
        task: "Ping local model",
        signal: ac.signal,
      },
      {
        config,
        hardware: { gpuVendor: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          probeLocalEndpoints: async (_cfg, opts) => {
            seenOptions = opts;
            return [
              {
                id: "llama-server",
                backend: "llama-server",
                base_url: "http://127.0.0.1:8080/v1",
                reachable: true,
                models: [{ id: "gemma4-26b", context_window: 32768 }],
              },
            ];
          },
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: "pong",
            usage: { promptTokens: 5, completionTokens: 2 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          }),
        },
      }
    );

    assert.equal(res.text, "pong");
    assert.equal(seenOptions?.parentSignal, ac.signal);
  });
});
