import test from "node:test";
import assert from "node:assert/strict";

import { validateConfig } from "../src/contracts/config_schema.mjs";
import { callLlm } from "../src/providers/llm_client.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";

const HW = Object.freeze({
  platform: "linux",
  accelerator: "nvidia",
  gpu_count: 1,
  total_vram_mib: 12288,
  free_vram_mib: 10000,
  total_ram_mib: 32768,
  free_ram_mib: 20000,
  power_source: "ac",
});

function makeJsonFetch(capture, responseFactory) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    capture.push({ url, body, signal: opts.signal });
    return {
      ok: true,
      json: async () => responseFactory(body),
    };
  };
}

test("Point 14: local models (ollama, llama-server, openai-compatible) send no default output token limit", async () => {
  // 1. Ollama local
  {
    const calls = [];
    await callLlm(
      {
        provider: "ollama",
        backend: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen3.8:8b",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "qwen3.8:8b",
          message: { content: "ok" },
          done_reason: "stop",
          prompt_eval_count: 10,
          eval_count: 20,
        })),
      }
    );
    assert.equal(calls.length, 1);
    assert.equal("num_predict" in calls[0].body.options, false, "ollama must omit num_predict when no caller limit is set");
  }

  // 2. llama-server local
  {
    const calls = [];
    await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "gemma4-26b",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "gemma4-26b",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        })),
      }
    );
    assert.equal(calls.length, 1);
    assert.equal("max_tokens" in calls[0].body, false, "llama-server must omit max_tokens when no caller limit is set");
    assert.equal("max_completion_tokens" in calls[0].body, false);
  }

  // 3. Local OpenAI-compatible (LM Studio)
  {
    const calls = [];
    await callLlm(
      {
        provider: "lmstudio",
        backend: "openai-compatible",
        baseUrl: "http://127.0.0.1:1234/v1",
        model: "local-model",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "local-model",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        })),
      }
    );
    assert.equal(calls.length, 1);
    assert.equal("max_tokens" in calls[0].body, false);
    assert.equal("max_completion_tokens" in calls[0].body, false);
  }
});

test("Point 14: free cloud models omit default output limits except Anthropic (4096 required)", async () => {
  // 1. Free OpenRouter
  {
    const calls = [];
    await callLlm(
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "test-key",
        model: "openrouter/free",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "openrouter/free",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        })),
      }
    );
    assert.equal("max_tokens" in calls[0].body, false, "free OpenRouter must omit max_tokens");
    assert.equal("max_completion_tokens" in calls[0].body, false);
  }

  // 2. Free Gemini
  {
    const calls = [];
    await callLlm(
      {
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-key",
        model: "gemini-free",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
        })),
      }
    );
    assert.equal(
      "maxOutputTokens" in calls[0].body.generationConfig,
      false,
      "free Gemini must omit maxOutputTokens"
    );
  }

  // 3. Free Anthropic-compatible
  {
    const calls = [];
    await callLlm(
      {
        provider: "anthropic",
        baseUrl: "https://api.example.com/v1",
        apiKey: "test-key",
        model: "free-claude-compat",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "free",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "free-claude-compat",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.max_tokens, 4096, "Anthropic API requires max_tokens even when cost_tier is free");
  }

  // 4. Free OpenAI-compatible / routed free entry
  {
    const calls = [];
    const cfg = validateConfig({
      privacy_mode: "hybrid",
      cloud_spend_opt_in: false,
      max_cost_usd: 0,
      timeout_ms: 42000,
      local_backends: [],
      cloud_providers: {
        openai: {
          enabled: true,
          cost_tier: "free",
          model: "gpt-6-luna",
          frontier_model: "",
        },
      },
    }).config;

    await routeAndExecute(
      { task: "summarize", content: "public text", tier: "deep", confidentiality: "public" },
      {
        config: cfg,
        hardware: HW,
        discoveredEndpoints: [],
        env: { OPENAI_API_KEY: "test-key" },
        deps: {
          safeFetch: makeJsonFetch(calls, () => ({
            model: "gpt-6-luna",
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 20 },
          })),
        },
      }
    );
    assert.equal(calls.length, 1);
    assert.equal("max_completion_tokens" in calls[0].body, false, "free OpenAI route must omit max_completion_tokens");
    assert.equal("max_tokens" in calls[0].body, false);
  }
});

test("Point 14: explicit caller maxTokens is still honored on local and free models", async () => {
  // Local Ollama with explicit maxTokens
  {
    const calls = [];
    await callLlm(
      {
        provider: "ollama",
        backend: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen3.8:8b",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
        maxTokens: 777,
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "qwen3.8:8b",
          message: { content: "ok" },
          done_reason: "stop",
          prompt_eval_count: 10,
          eval_count: 20,
        })),
      }
    );
    assert.equal(calls[0].body.options.num_predict, 777);
  }

  // Free cloud Gemini with explicit maxTokens
  {
    const calls = [];
    await callLlm(
      {
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-key",
        model: "gemini-free",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "free",
        maxTokens: 650,
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, 650);
  }

  // Local llama-server via routeAndExecute with explicit maxTokens
  {
    const calls = [];
    const cfg = validateConfig({
      privacy_mode: "local-only",
      timeout_ms: 42000,
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          enabled: true,
          fast_model: "gemma4-26b",
          deep_model: "gemma4-26b",
        },
      ],
    }).config;

    await routeAndExecute(
      { task: "summarize", content: "local text", tier: "fast", maxTokens: 512 },
      {
        config: cfg,
        hardware: HW,
        discoveredEndpoints: [{ id: "llama-server", reachable: true, models: ["gemma4-26b"] }],
        env: {},
        deps: {
          safeFetch: makeJsonFetch(calls, () => ({
            model: "gemma4-26b",
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 20 },
          })),
        },
      }
    );
    assert.equal(calls[0].body.max_tokens, 512);
  }
});

test("Point 14: paid models keep default output token limits and time limits stay enforced everywhere", async () => {
  // 1. Paid OpenAI keeps 4096 default (and 16000 for deep reasoning)
  {
    const calls = [];
    await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "gpt-4.1",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "gpt-4.1",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.max_completion_tokens, 4096);
  }

  // 2. Paid Anthropic keeps 4096 default
  {
    const calls = [];
    await callLlm(
      {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "test-key",
        model: "claude-haiku-5-5",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.max_tokens, 4096);
  }

  // 3. Paid Gemini keeps 4096 default
  {
    const calls = [];
    await callLlm(
      {
        provider: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "test-key",
        model: "gemini-3.5-flash-lite",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "low",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, 4096);
  }

  // 4. Paid OpenRouter keeps 4096 default
  {
    const calls = [];
    await callLlm(
      {
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "test-key",
        model: "vendor/paid-model",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "cloud",
        costTier: "frontier",
      },
      {
        safeFetch: makeJsonFetch(calls, () => ({
          model: "vendor/paid-model",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        })),
      }
    );
    assert.equal(calls[0].body.max_tokens, 4096);
  }

  // 5. Time limits stay enforced on local and free models
  const stalledFetch = async (_url, opts) =>
    new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason || new Error("aborted")), {
        once: true,
      });
    });

  await assert.rejects(
    () =>
      callLlm(
        {
          provider: "ollama",
          backend: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          model: "qwen3.8:8b",
          systemPrompt: "sys",
          userPrompt: "hello",
          locality: "local",
          costTier: "free",
          timeoutMs: 30,
        },
        { safeFetch: stalledFetch }
      ),
    (err) => err?.code === "LLM_TIMEOUT"
  );

  await assert.rejects(
    () =>
      callLlm(
        {
          provider: "openrouter",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "test-key",
          model: "openrouter/free",
          systemPrompt: "sys",
          userPrompt: "hello",
          locality: "cloud",
          costTier: "free",
          timeoutMs: 30,
        },
        { safeFetch: stalledFetch }
      ),
    (err) => err?.code === "LLM_TIMEOUT"
  );

  // 6. routeAndExecute forwards config.timeout_ms unchanged on local and free routes while omitting maxTokens
  const seenLocalReqs = [];
  const localCfg = validateConfig({
    privacy_mode: "local-only",
    timeout_ms: 42000,
    local_backends: [
      {
        id: "ollama",
        backend: "ollama",
        base_url: "http://127.0.0.1:11434",
        enabled: true,
        fast_model: "qwen3.8:8b",
        deep_model: "qwen3.8:8b",
      },
    ],
  }).config;
  await routeAndExecute(
    { task: "summarize", content: "local text", tier: "fast" },
    {
      config: localCfg,
      hardware: HW,
      discoveredEndpoints: [{ id: "ollama", reachable: true, models: ["qwen3.8:8b"] }],
      env: {},
      deps: {
        callLlm: async (req) => {
          seenLocalReqs.push(req);
          return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
        },
      },
    }
  );
  assert.equal(seenLocalReqs.length, 1);
  assert.equal("maxTokens" in seenLocalReqs[0], false);
  assert.equal(seenLocalReqs[0].timeoutMs, 42000);
});

test("fallbackModel and reasoning-exhaustion retry recompute per-model local runaway ceilings", async () => {
  // (a) Uncapped local gemma4-26b -> HTTP 404 fallback to cascade-3-IQ4_NL sends max_tokens: 16384
  {
    const calls = [];
    const res = await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "gemma4-26b",
        fallbackModel: "cascade-3-IQ4_NL",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: async (url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push({ url, body });
          if (body.model === "gemma4-26b") {
            return { ok: false, status: 404, text: async () => "not found", headers: {} };
          }
          return {
            ok: true,
            json: async () => ({
              model: "cascade-3-IQ4_NL",
              choices: [{ message: { content: "fallback ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          };
        },
      }
    );
    assert.equal(res.fallbackUsed, true);
    assert.equal(calls.length, 2);
    assert.equal("max_tokens" in calls[0].body, false);
    assert.equal(calls[1].body.model, "cascade-3-IQ4_NL");
    assert.equal(calls[1].body.max_tokens, 16384);
  }

  // (b) Capped local cascade-3-IQ4_NL -> HTTP 404 fallback to gemma4-26b omits max_tokens
  {
    const calls = [];
    const res = await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "cascade-3-IQ4_NL",
        fallbackModel: "gemma4-26b",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: async (url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push({ url, body });
          if (body.model === "cascade-3-IQ4_NL") {
            return { ok: false, status: 404, text: async () => "not found", headers: {} };
          }
          return {
            ok: true,
            json: async () => ({
              model: "gemma4-26b",
              choices: [{ message: { content: "fallback ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          };
        },
      }
    );
    assert.equal(res.fallbackUsed, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.max_tokens, 16384);
    assert.equal(calls[1].body.model, "gemma4-26b");
    assert.equal("max_tokens" in calls[1].body, false);
  }

  // (c) Reasoning exhaustion retry after fallback keeps cascade-3 at 16384 and gemma4-26b uncapped
  {
    const calls = [];
    await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "gemma4-26b",
        fallbackModel: "cascade-3-IQ4_NL",
        systemPrompt: "sys",
        userPrompt: "hello",
        locality: "local",
        costTier: "free",
      },
      {
        safeFetch: async (url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push({ url, body });
          if (body.model === "gemma4-26b") {
            return { ok: false, status: 404, text: async () => "not found", headers: {} };
          }
          if (calls.length === 2) {
            return {
              ok: true,
              json: async () => ({
                model: "cascade-3-IQ4_NL",
                choices: [{ message: { content: "" }, finish_reason: "length" }],
                usage: { prompt_tokens: 10, completion_tokens: 16384 },
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              model: "cascade-3-IQ4_NL",
              choices: [{ message: { content: "retry ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          };
        },
      }
    );
    assert.equal(calls.length, 3);
    assert.equal(calls[1].body.max_tokens, 16384);
    assert.equal(calls[2].body.max_tokens, 16384);
  }
});

test("backend='llamacpp' is recognized as llama router", async () => {
  const calls = [];
  await callLlm(
    {
      provider: "openai-compatible",
      backend: "llamacpp",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "gemma4-26b",
      systemPrompt: "sys",
      userPrompt: "hello",
      locality: "local",
      costTier: "free",
      responseFormat: "json",
    },
    {
      safeFetch: makeJsonFetch(calls, () => ({
        model: "gemma4-26b",
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })),
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.cache_prompt, false);
});
