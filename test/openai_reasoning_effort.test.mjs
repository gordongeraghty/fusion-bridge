import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { callLlm } from "../src/providers/llm_client.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";
import { runCritiqueTool } from "../src/tools/critique.mjs";
import { runDelegateTool } from "../src/tools/delegate.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenAICandidates() {
  return [
    {
      candidate_id: "openai-deep",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-test-fake",
      model: "gpt-6-luna",
      locality: "cloud",
      cost_tier: "low",
      tier: "deep",
      context_window: 200000,
      modalities: ["text"],
      data_retention: "no_training",
      backendConfig: { id: "openai", provider: "openai", model: "gpt-6-luna" },
    },
    {
      candidate_id: "openai-frontier",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-test-fake",
      model: "gpt-6.2-sol",
      locality: "cloud",
      cost_tier: "frontier",
      tier: "frontier",
      context_window: 200000,
      modalities: ["text"],
      data_retention: "no_training",
      backendConfig: { id: "openai", provider: "openai", frontier_model: "gpt-6.2-sol" },
    },
  ];
}

function makeJsonResponse(content, { model = "gpt-6-luna", finishReason = "stop", promptTokens = 10, completionTokens = 10 } = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      model,
      choices: [{ message: { content }, finish_reason: finishReason }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    }),
  };
}

function makeRuntime(dir, { maxCostUsd = 0.5, safeFetch, candidates = makeOpenAICandidates(), timeoutMs = 150000 } = {}) {
  const ledger = createLedger({ configDir: dir });
  const config = validateConfig({
    active_preset: "budget-hybrid",
    max_cost_usd: maxCostUsd,
    timeout_ms: timeoutMs,
  }).config;
  return {
    config,
    ledger,
    candidates,
    hardware: { gpu_count: 0, power_source: "ac" },
    deps: {
      probeHardware: async () => ({ gpu_count: 0, power_source: "ac" }),
      safeFetch,
    },
  };
}

describe("Ticket 13: OpenAI reasoning_effort routing and safeguards", () => {
  it("applies exact effort, max_completion_tokens, and timeout for every table row", async () => {
    const dir = makeTempDir("fb-t13-rows-");
    const calls = [];
    const safeFetch = async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return makeJsonResponse("ok");
    };

    const callLlmDirectCalls = [];
    const makeCaptureRuntime = (replyText = "ok", finishReason = "stop") => {
      const ledger = createLedger({ configDir: dir });
      const config = validateConfig({
        active_preset: "budget-hybrid",
        max_cost_usd: 0.5,
        timeout_ms: 150000,
      }).config;
      return {
        config,
        ledger,
        candidates: makeOpenAICandidates(),
        hardware: { gpu_count: 0, power_source: "ac" },
        deps: {
          probeHardware: async () => ({ gpu_count: 0, power_source: "ac" }),
          callLlm: async (req) => {
            callLlmDirectCalls.push(req);
            return callLlm(req, {
              safeFetch: async (url, opts) => {
                calls.push({ url, body: JSON.parse(opts.body) });
                return makeJsonResponse(replyText, { model: req.model, finishReason });
              },
            });
          },
        },
      };
    };

    // 1. fast -> gpt-6-luna, low, 4096, 150s
    await runDelegateTool({ task: "quick summary", tier: "fast" }, makeCaptureRuntime());
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal(calls.at(-1).body.reasoning_effort, "low");
    assert.equal(calls.at(-1).body.max_completion_tokens, 4096);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 150000);

    // 2. auto graded easy -> gpt-6-luna, omit reasoning_effort, 4096, 150s
    await runDelegateTool({ task: "quick summary", tier: "auto" }, makeCaptureRuntime());
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal("reasoning_effort" in calls.at(-1).body, false);
    assert.equal(calls.at(-1).body.max_completion_tokens, 4096);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 150000);

    // 3a. explicit deep -> gpt-6-luna, high, 16000, 300s
    await runDelegateTool({ task: "complex analysis", tier: "deep" }, makeCaptureRuntime());
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal(calls.at(-1).body.reasoning_effort, "high");
    assert.equal(calls.at(-1).body.max_completion_tokens, 16000);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 300000);

    // 3b. auto graded hard (4+ diff files) -> gpt-6-luna, high, 16000, 300s
    const hardDiff = [
      "diff --git a/a.js b/a.js",
      "diff --git a/b.js b/b.js",
      "diff --git a/c.js b/c.js",
      "diff --git a/d.js b/d.js",
    ].join("\n");
    await runDelegateTool({ task: "review diff", content: hardDiff, tier: "auto" }, makeCaptureRuntime());
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal(calls.at(-1).body.reasoning_effort, "high");
    assert.equal(calls.at(-1).body.max_completion_tokens, 16000);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 300000);

    // 4a. code critique at deep -> gpt-6-luna, medium, 4096, 150s
    await runCritiqueTool(
      { content: "diff --git a/a.js b/a.js\n+const x = 1;", lenses: ["correctness"], tier: "deep" },
      makeCaptureRuntime('{"verdict":"VERIFIED","summary":"ok","findings":[]}')
    );
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal(calls.at(-1).body.reasoning_effort, "medium");
    assert.equal(calls.at(-1).body.max_completion_tokens, 4096);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 150000);

    // 4b. prose critique at deep -> gpt-6-luna, medium, 4096, 150s
    await runCritiqueTool(
      { content: "Proposal: adopt option A for our rollout.", lenses: ["hallucination"], tier: "deep" },
      makeCaptureRuntime('{"verdict":"VERIFIED","summary":"ok","findings":[]}')
    );
    assert.equal(calls.at(-1).body.model, "gpt-6-luna");
    assert.equal(calls.at(-1).body.reasoning_effort, "medium");
    assert.equal(calls.at(-1).body.max_completion_tokens, 4096);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 150000);

    // 5a. explicit frontier -> gpt-6.2-sol, high, 16000, 300s
    await runDelegateTool({ task: "hard task", tier: "frontier" }, makeCaptureRuntime());
    assert.equal(calls.at(-1).body.model, "gpt-6.2-sol");
    assert.equal(calls.at(-1).body.reasoning_effort, "high");
    assert.equal(calls.at(-1).body.max_completion_tokens, 16000);
    assert.equal(callLlmDirectCalls.at(-1).timeoutMs, 300000);

    // 5b. escalation after empty answer -> luna then sol (high, 16000, 300s)
    let hop = 0;
    const escRuntime = makeRuntime(dir, {
      safeFetch: async (url, opts) => {
        hop += 1;
        calls.push({ url, body: JSON.parse(opts.body) });
        if (hop === 1) return makeJsonResponse("", { model: "gpt-6-luna", finishReason: "stop" });
        return makeJsonResponse("recovered on sol", { model: "gpt-6.2-sol", finishReason: "stop" });
      },
    });
    const escRes = await runDelegateTool({ task: "needs help", tier: "fast", escalate: true }, escRuntime);
    assert.equal(escRes.provenance.escalated, true);
    assert.equal(calls.at(-2).body.model, "gpt-6-luna");
    assert.equal(calls.at(-2).body.reasoning_effort, "low");
    assert.equal(calls.at(-1).body.model, "gpt-6.2-sol");
    assert.equal(calls.at(-1).body.reasoning_effort, "high");
    assert.equal(calls.at(-1).body.max_completion_tokens, 16000);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("falls back from 16000/high to 4096/medium when budget gate refuses 16000, and still fails when 4096 is refused", async () => {
    const dir = makeTempDir("fb-t13-budget-");
    const bodies = [];
    const safeFetch = async (_url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return makeJsonResponse("ok", { model: "gpt-6.2-sol" });
    };

    // For frontier (costTier=frontier, rates $3/$15):
    // 16000 output tokens ~= $0.24, 4096 output tokens ~= $0.06144
    // Cap of $0.10 refuses 16000 but allows 4096!
    const fallbackRes = await runDelegateTool(
      { task: "frontier task", tier: "frontier" },
      makeRuntime(dir, { maxCostUsd: 0.1, safeFetch })
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].model, "gpt-6.2-sol");
    assert.equal(bodies[0].reasoning_effort, "medium");
    assert.equal(bodies[0].max_completion_tokens, 4096);

    // Cap of $0.01 refuses even 4096 on frontier-only candidate -> fails at Layer-1 gate as today
    await assert.rejects(
      () =>
        runDelegateTool(
          { task: "frontier task", tier: "frontier" },
          makeRuntime(dir, {
            maxCostUsd: 0.01,
            safeFetch,
            candidates: makeOpenAICandidates().filter((c) => c.model === "gpt-6.2-sol"),
          })
        ),
      (err) => err.code === "NO_ELIGIBLE_CANDIDATE" && /exceeds max_cost_usd/i.test(err.message)
    );

    // Budget cap exhausted after primary hop -> even 4096 fallback on sol throws BUDGET_CAP_EXCEEDED
    let hop = 0;
    const escBudgetRuntime = makeRuntime(dir, {
      maxCostUsd: 0.065,
      safeFetch: async () => {
        hop += 1;
        return makeJsonResponse("", { model: "gpt-6-luna", finishReason: "stop", promptTokens: 5000, completionTokens: 2000 });
      },
    });
    await assert.rejects(
      () => runDelegateTool({ task: "needs escalation", tier: "fast", escalate: true }, escBudgetRuntime),
      (err) => err.code === "BUDGET_CAP_EXCEEDED"
    );

    // Luna deep (costTier=low, rates $0.4/$1.6):
    // 16000 output tokens ~= $0.0256, 4096 output tokens ~= $0.00655
    bodies.length = 0;
    await runDelegateTool(
      { task: "deep luna task", tier: "deep" },
      makeRuntime(dir, { maxCostUsd: 0.015, safeFetch })
    );
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].model, "gpt-6-luna");
    assert.equal(bodies[0].reasoning_effort, "medium");
    assert.equal(bodies[0].max_completion_tokens, 4096);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("retries empty length-exhausted answers without shrinking below first limit and steps down effort", async () => {
    const runRetryCase = async ({ model, maxTokens, effort }) => {
      const sent = [];
      const res = await callLlm(
        {
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test-fake",
          model,
          systemPrompt: "sys",
          userPrompt: "usr",
          locality: "cloud",
          costTier: model === "gpt-6.2-sol" ? "frontier" : "low",
          maxTokens,
          openaiReasoningEffort: effort,
        },
        {
          safeFetch: async (_url, opts) => {
            sent.push(JSON.parse(opts.body));
            if (sent.length === 1) {
              return makeJsonResponse("", { model, finishReason: "length" });
            }
            return makeJsonResponse("done", { model, finishReason: "stop" });
          },
        }
      );
      assert.equal(res.reasoningRetryUsed, true);
      return sent;
    };

    const highSent = await runRetryCase({ model: "gpt-6-luna", maxTokens: 16000, effort: "high" });
    assert.equal(highSent[0].reasoning_effort, "high");
    assert.equal(highSent[0].max_completion_tokens, 16000);
    assert.equal(highSent[1].reasoning_effort, "medium");
    assert.equal(highSent[1].max_completion_tokens, 16000);

    const medSent = await runRetryCase({ model: "gpt-6-luna", maxTokens: 4096, effort: "medium" });
    assert.equal(medSent[1].reasoning_effort, "low");
    assert.equal(medSent[1].max_completion_tokens, 8192);

    const noneSent = await runRetryCase({ model: "gpt-6-luna", maxTokens: 4096, effort: null });
    assert.equal("reasoning_effort" in noneSent[0], false);
    assert.equal(noneSent[1].reasoning_effort, "low");
    assert.equal(noneSent[1].max_completion_tokens, 8192);

    const lowSent = await runRetryCase({ model: "gpt-6-luna", maxTokens: 4096, effort: "low" });
    assert.equal(lowSent[0].reasoning_effort, "low");
    assert.equal(lowSent[1].reasoning_effort, "low");
    assert.equal(lowSent[1].max_completion_tokens, 8192);
  });

  it("returns truncated: true on finish_reason=length and escalates truncated answers when escalate=true", async () => {
    const dir = makeTempDir("fb-t13-trunc-");

    // Delegate without escalate -> truncated: true
    const delTrunc = await runDelegateTool(
      { task: "write essay", tier: "fast", escalate: false },
      makeRuntime(dir, {
        safeFetch: async () => makeJsonResponse("partial output", { finishReason: "length" }),
      })
    );
    assert.equal(delTrunc.truncated, true);

    // Delegate with escalate -> escalates to sol
    const delBodies = [];
    const delEsc = await runDelegateTool(
      { task: "write essay", tier: "fast", escalate: true },
      makeRuntime(dir, {
        safeFetch: async (_url, opts) => {
          const b = JSON.parse(opts.body);
          delBodies.push(b);
          if (delBodies.length === 1) {
            return makeJsonResponse("partial", { model: "gpt-6-luna", finishReason: "length" });
          }
          return makeJsonResponse("complete", { model: "gpt-6.2-sol", finishReason: "stop" });
        },
      })
    );
    assert.equal(delEsc.provenance.escalated, true);
    assert.equal(delEsc.truncated, undefined);
    assert.equal(delEsc.output, "complete");

    // Critique without escalate -> truncated: true
    const critTrunc = await runCritiqueTool(
      { content: "const a = 1;", lenses: ["correctness"], tier: "deep", escalate: false },
      makeRuntime(dir, {
        safeFetch: async () =>
          makeJsonResponse('{"verdict":"VERIFIED","summary":"ok","findings":[]}', { finishReason: "length" }),
      })
    );
    assert.equal(critTrunc.truncated, true);

    // Critique with escalate -> escalates even when partial JSON parsed validly
    let critHop = 0;
    const critEsc = await runCritiqueTool(
      { content: "const a = 1;", lenses: ["correctness"], tier: "deep", escalate: true },
      makeRuntime(dir, {
        safeFetch: async (_url, opts) => {
          critHop += 1;
          const b = JSON.parse(opts.body);
          if (critHop === 1) {
            return makeJsonResponse('{"verdict":"VERIFIED","summary":"cut","findings":[]}', {
              model: b.model,
              finishReason: "length",
            });
          }
          return makeJsonResponse('{"verdict":"VERIFIED_WITH_CAVEATS","summary":"full","findings":[]}', {
            model: b.model,
            finishReason: "stop",
          });
        },
      })
    );
    assert.equal(critEsc.provenance.escalated, true);
    assert.equal(critEsc.truncated, undefined);
    assert.equal(critEsc.verdict, "VERIFIED_WITH_CAVEATS");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("drops only reasoning_effort on HTTP 400 naming reasoning_effort before dropping response_format or changing model", async () => {
    const payloads = [];
    const res = await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-fake",
        model: "gpt-6-luna",
        fallbackModel: "gpt-4.1-mini",
        fallbackCostTier: "low",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
        maxTokens: 16000,
        responseFormat: "json",
        openaiReasoningEffort: "high",
      },
      {
        safeFetch: async (_url, opts) => {
          payloads.push(JSON.parse(opts.body));
          if (payloads.length === 1) {
            return {
              ok: false,
              status: 400,
              text: async () => "Unsupported parameter: reasoning_effort",
            };
          }
          if (payloads.length === 2) {
            return {
              ok: false,
              status: 400,
              text: async () => "Unsupported parameter: response_format",
            };
          }
          return makeJsonResponse('{"ok":true}', { model: "gpt-6-luna" });
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.fallbackUsed, false);
    assert.equal(payloads.length, 3);
    assert.equal(payloads[0].reasoning_effort, "high");
    assert.deepEqual(payloads[0].response_format, { type: "json_object" });
    // Retry 1 drops ONLY reasoning_effort, keeps response_format and model
    assert.equal("reasoning_effort" in payloads[1], false);
    assert.deepEqual(payloads[1].response_format, { type: "json_object" });
    assert.equal(payloads[1].model, "gpt-6-luna");
    // Retry 2 then drops response_format as well, still keeping reasoning_effort omitted and same model
    assert.equal("reasoning_effort" in payloads[2], false);
    assert.equal("response_format" in payloads[2], false);
    assert.equal(payloads[2].model, "gpt-6-luna");
  });

  it("sends no reasoning_effort field to other providers or other OpenAI models and leaves llama-server untouched", async () => {
    const seen = [];
    const safeFetch = async (url, opts) => {
      seen.push({ url, body: JSON.parse(opts.body) });
      return makeJsonResponse("ok");
    };

    // Other OpenAI model (gpt-4.1)
    await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-fake",
        model: "gpt-4.1",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
        openaiReasoningEffort: "high",
      },
      { safeFetch }
    );
    assert.equal("reasoning_effort" in seen.at(-1).body, false);

    // OpenRouter with gpt-6-luna model name
    await callLlm(
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-test-fake",
        model: "gpt-6-luna",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
        openaiReasoningEffort: "high",
      },
      { safeFetch }
    );
    assert.equal("reasoning_effort" in seen.at(-1).body, false);

    // Ollama native
    await callLlm(
      {
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen2.5",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "local",
        costTier: "free",
        openaiReasoningEffort: "high",
      },
      {
        safeFetch: async (url, opts) => {
          seen.push({ url, body: JSON.parse(opts.body) });
          return {
            ok: true,
            status: 200,
            json: async () => ({
              model: "qwen2.5",
              message: { content: "ok" },
              done_reason: "stop",
              prompt_eval_count: 10,
              eval_count: 5,
            }),
          };
        },
      }
    );
    assert.equal("reasoning_effort" in seen.at(-1).body, false);

    // llama-server uses its existing reasoningEffort path, unaffected by openaiReasoningEffort
    await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3.8-27b",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "local",
        costTier: "free",
        tier: "deep",
        reasoningEffort: "medium",
        openaiReasoningEffort: "high",
      },
      { safeFetch }
    );
    assert.equal(seen.at(-1).body.reasoning_effort, "medium");

    // routeAndExecute preserves finish_reason / truncated
    const dir = makeTempDir("fb-t13-router-trunc-");
    const routed = await routeAndExecute(
      { toolName: "fusion_delegate", task: "test", tier: "fast" },
      makeRuntime(dir, {
        safeFetch: async () => makeJsonResponse("cut", { finishReason: "length" }),
      })
    );
    assert.equal(routed.finish_reason, "length");
    assert.equal(routed.truncated, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("preserves user-configured shorter timeout_ms on deep/frontier OpenAI calls", async () => {
    const dir = makeTempDir("fb-t13-timeout-");
    try {
      const seenTimeouts = [];
      const ledger = createLedger({ configDir: dir });
      const config = validateConfig({
        active_preset: "budget-hybrid",
        max_cost_usd: 0.5,
        timeout_ms: 30000,
      }).config;
      const runtime = {
        config,
        ledger,
        candidates: makeOpenAICandidates(),
        hardware: { gpu_count: 0, power_source: "ac" },
        deps: {
          probeHardware: async () => ({ gpu_count: 0, power_source: "ac" }),
          callLlm: async (req) => {
            seenTimeouts.push(req.timeoutMs);
            return {
              ok: true,
              model: req.model,
              text: "ok",
              finishReason: "stop",
              usage: { promptTokens: 5, completionTokens: 5 },
              estimatedCostUsd: 0.001,
              latencyMs: 1,
            };
          },
        },
      };

      await runDelegateTool({ task: "deep analysis", tier: "deep" }, runtime);
      assert.equal(seenTimeouts.at(-1), 30000, "explicit timeout_ms: 30000 must not be raised to 300000");

      await runDelegateTool({ task: "frontier analysis", tier: "frontier" }, runtime);
      assert.equal(seenTimeouts.at(-1), 30000, "explicit timeout_ms: 30000 must not be raised on frontier");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes Claude max_tokens and Gemini MAX_TOKENS finish reasons to length", async () => {
    const claudeRes = await callLlm(
      {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "sk-ant-test",
        model: "claude-sonnet-5-6",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            model: "claude-sonnet-5-6",
            content: [{ type: "text", text: "partial claude output" }],
            stop_reason: "max_tokens",
            usage: { input_tokens: 10, output_tokens: 50 },
          }),
        }),
      }
    );
    assert.equal(claudeRes.finishReason, "length");

    const geminiRes = await callLlm(
      {
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "gem-test",
        model: "gemini-3.8-flash",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: { parts: [{ text: "partial gemini output" }] },
                finishReason: "MAX_TOKENS",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 50 },
          }),
        }),
      }
    );
    assert.equal(geminiRes.finishReason, "length");

    const dir = makeTempDir("fb-t13-vendor-trunc-");
    try {
      const ledger = createLedger({ configDir: dir });
      const config = validateConfig({ active_preset: "budget-hybrid", max_cost_usd: 0.5 }).config;
      const routed = await routeAndExecute(
        { toolName: "fusion_delegate", task: "test", tier: "fast" },
        {
          config,
          ledger,
          candidates: [
            {
              candidate_id: "anthropic-fast",
              backend_id: "anthropic",
              backend: "anthropic",
              provider: "anthropic",
              base_url: "https://api.anthropic.com/v1",
              api_key: "sk-ant-test",
              model: "claude-haiku-5-5",
              locality: "cloud",
              cost_tier: "low",
              tier: "fast",
              context_window: 200000,
              modalities: ["text"],
              data_retention: "no_training",
            },
          ],
          hardware: { gpu_count: 0, power_source: "ac" },
          deps: {
            probeHardware: async () => ({ gpu_count: 0, power_source: "ac" }),
            safeFetch: async () => ({
              ok: true,
              status: 200,
              json: async () => ({
                model: "claude-haiku-5-5",
                content: [{ type: "text", text: "partial" }],
                stop_reason: "max_tokens",
                usage: { input_tokens: 5, output_tokens: 10 },
              }),
            }),
          },
        }
      );
      assert.equal(routed.finish_reason, "length");
      assert.equal(routed.truncated, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
