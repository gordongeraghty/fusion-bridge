import assert from "node:assert/strict";
import test from "node:test";

import { DATA_RETENTION_POLICIES, validateConfig } from "../src/contracts/config_schema.mjs";
import { callLlm, isOpenRouterEndpoint } from "../src/providers/llm_client.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";
import { evaluateAirlock } from "../src/safety/airlock.mjs";

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("validateConfig: supports data_retention and enforce_zdr with fail-closed validation", () => {
  assert.deepEqual(DATA_RETENTION_POLICIES, ["zdr", "no_training", "trains_or_logs"]);

  // Free provider without data_retention still defaults to public_only: true
  const legacyFree = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      groq: {
        enabled: true,
        base_url: "https://api.groq.com/openai/v1",
        model: "openai/gpt-oss-20b",
        api_key_env: "GROQ_API_KEY",
        cost_tier: "free",
      },
    },
  });
  assert.equal(legacyFree.ok, true, legacyFree.errors.join("; "));
  assert.equal(legacyFree.config.cloud_providers.groq.public_only, true);
  assert.equal("data_retention" in legacyFree.config.cloud_providers.groq, false);

  // Explicit data_retention: "no_training" unlocks public_only: false by default
  const noTrain = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      groq: {
        enabled: true,
        base_url: "https://api.groq.com/openai/v1",
        model: "openai/gpt-oss-20b",
        api_key_env: "GROQ_API_KEY",
        cost_tier: "free",
        data_retention: "no_training",
      },
    },
  });
  assert.equal(noTrain.ok, true, noTrain.errors.join("; "));
  assert.equal(noTrain.config.cloud_providers.groq.data_retention, "no_training");
  assert.equal(noTrain.config.cloud_providers.groq.public_only, false);

  // OpenRouter with data_retention: "zdr" auto-enables enforce_zdr: true
  const orZdr = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      openrouter: {
        enabled: true,
        base_url: "https://openrouter.ai/api/v1",
        model: "openrouter/free",
        api_key_env: "OPENROUTER_API_KEY",
        cost_tier: "free",
        data_retention: "zdr",
      },
    },
  });
  assert.equal(orZdr.ok, true, orZdr.errors.join("; "));
  assert.equal(orZdr.config.cloud_providers.openrouter.enforce_zdr, true);
  assert.equal(orZdr.config.cloud_providers.openrouter.public_only, false);

  // Contradiction: trains_or_logs + public_only: false fails closed
  const badPublicOnly = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      gemini: {
        enabled: true,
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-3.5-flash-lite",
        api_key_env: "GEMINI_FREE_API_KEY",
        cost_tier: "free",
        data_retention: "trains_or_logs",
        public_only: false,
      },
    },
  });
  assert.equal(badPublicOnly.ok, false);
  assert.ok(badPublicOnly.errors.some((e) => e.includes("trains_or_logs")));

  // Contradiction: OpenRouter zdr + enforce_zdr: false fails closed
  const badOrZdr = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      openrouter: {
        enabled: true,
        base_url: "https://openrouter.ai/api/v1",
        model: "openrouter/free",
        api_key_env: "OPENROUTER_API_KEY",
        cost_tier: "free",
        data_retention: "zdr",
        enforce_zdr: false,
      },
    },
  });
  assert.equal(badOrZdr.ok, false);
  assert.ok(badOrZdr.errors.some((e) => e.includes("enforce_zdr")));

  // Invalid data_retention enum rejected
  const badEnum = validateConfig({
    privacy_mode: "hybrid",
    cloud_providers: {
      groq: {
        enabled: true,
        base_url: "https://api.groq.com/openai/v1",
        model: "openai/gpt-oss-20b",
        api_key_env: "GROQ_API_KEY",
        data_retention: "maybe_logs",
      },
    },
  });
  assert.equal(badEnum.ok, false);
  assert.ok(badEnum.errors.some((e) => e.includes("data_retention")));
});

test("evaluateAirlock: enforces data_retention while preserving confidential/local_only/secret/image blocks", () => {
  const hybridFreeCfg = {
    privacy_mode: "hybrid",
    cloud_spend_opt_in: false,
    max_cost_usd: 0,
    block_cloud_on_secret: true,
    allow_cloud_images: false,
  };

  // trains_or_logs blocks internal even if publicOnly is omitted
  const blockedTrain = evaluateAirlock({
    targetUrl: "https://generativelanguage.googleapis.com/v1beta",
    locality: "cloud",
    costTier: "free",
    estimatedCostUsd: 0,
    confidentialityTier: "internal",
    publicOnly: false,
    dataRetention: "trains_or_logs",
    config: hybridFreeCfg,
  });
  assert.equal(blockedTrain.allowed, false);
  assert.equal(blockedTrain.code, "PRIVACY_AIRLOCK_BLOCKED");

  // $0.00 no_training and zdr allow internal
  const allowedNoTrain = evaluateAirlock({
    targetUrl: "https://api.groq.com/openai/v1",
    locality: "cloud",
    costTier: "free",
    estimatedCostUsd: 0,
    confidentialityTier: "internal",
    publicOnly: false,
    dataRetention: "no_training",
    config: hybridFreeCfg,
  });
  assert.equal(allowedNoTrain.allowed, true);

  const allowedZdr = evaluateAirlock({
    targetUrl: "https://openrouter.ai/api/v1",
    locality: "cloud",
    costTier: "free",
    estimatedCostUsd: 0,
    confidentialityTier: "internal",
    publicOnly: false,
    dataRetention: "zdr",
    enforceZdr: true,
    config: hybridFreeCfg,
  });
  assert.equal(allowedZdr.allowed, true);

  // OpenRouter zdr without enforceZdr fails closed
  const blockedOrUnenforced = evaluateAirlock({
    targetUrl: "https://openrouter.ai/api/v1",
    locality: "cloud",
    costTier: "free",
    estimatedCostUsd: 0,
    confidentialityTier: "internal",
    publicOnly: false,
    dataRetention: "zdr",
    enforceZdr: false,
    config: hybridFreeCfg,
  });
  assert.equal(blockedOrUnenforced.allowed, false);
  assert.equal(blockedOrUnenforced.code, "PRIVACY_AIRLOCK_BLOCKED");

  // Confidential, local_only, secretDetected, and uninspected images STILL block zdr
  for (const overrides of [
    { confidentialityTier: "confidential" },
    { confidentialityTier: "local_only" },
    { confidentialityTier: "internal", secretDetected: true },
    { confidentialityTier: "internal", hasImages: true },
  ]) {
    const res = evaluateAirlock({
      targetUrl: "https://openrouter.ai/api/v1",
      locality: "cloud",
      costTier: "free",
      estimatedCostUsd: 0,
      publicOnly: false,
      dataRetention: "zdr",
      enforceZdr: true,
      config: hybridFreeCfg,
      ...overrides,
    });
    assert.equal(res.allowed, false, `Expected block for ${JSON.stringify(overrides)}`);
  }
});

test("callLlm: injects OpenRouter wire-level provider privacy controls only for openrouter.ai", async () => {
  assert.equal(isOpenRouterEndpoint("https://openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterEndpoint("https://sub.openrouter.ai/api/v1"), true);
  assert.equal(isOpenRouterEndpoint("https://api.groq.com/openai/v1"), false);
  assert.equal(isOpenRouterEndpoint("https://api.openai.com/v1"), false);

  const captured = [];
  const safeFetch = async (url, init) => {
    captured.push({ url, body: JSON.parse(init.body) });
    return makeJsonResponse({
      model: "test-model",
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    });
  };

  await callLlm(
    {
      provider: "openrouter",
      backend: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      model: "openrouter/free",
      userPrompt: "ping",
      locality: "cloud",
      costTier: "free",
      dataRetention: "zdr",
      enforceZdr: true,
    },
    { safeFetch }
  );
  assert.deepEqual(captured[0].body.provider, { zdr: true, data_collection: "deny" });

  await callLlm(
    {
      provider: "openrouter",
      backend: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      model: "openrouter/free",
      userPrompt: "ping",
      locality: "cloud",
      costTier: "free",
      dataRetention: "no_training",
      enforceZdr: false,
    },
    { safeFetch }
  );
  assert.deepEqual(captured[1].body.provider, { data_collection: "deny" });

  await callLlm(
    {
      provider: "groq",
      backend: "groq",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "test-key",
      model: "openai/gpt-oss-20b",
      userPrompt: "ping",
      locality: "cloud",
      costTier: "free",
      dataRetention: "no_training",
      enforceZdr: true,
    },
    { safeFetch }
  );
  assert.equal("provider" in captured[2].body, false);
});

test("routeAndExecute: routes internal cloud call to no_training provider while blocking trains_or_logs provider", async () => {
  const cfg = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: false,
    max_cost_usd: 0,
    local_backends: [],
    cloud_providers: {
      gemini: {
        enabled: true,
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-3.5-flash-lite",
        frontier_model: "",
        api_key_env: "GEMINI_FREE_API_KEY",
        cost_tier: "free",
        data_retention: "trains_or_logs",
      },
      groq: {
        enabled: true,
        base_url: "https://api.groq.com/openai/v1",
        model: "openai/gpt-oss-20b",
        frontier_model: "",
        api_key_env: "GROQ_API_KEY",
        cost_tier: "free",
        data_retention: "no_training",
      },
    },
  }).config;

  const calls = [];
  const res = await routeAndExecute(
    {
      task: "Summarize helper",
      confidentiality: "internal",
      targetLocality: "cloud",
      tier: "deep",
    },
    {
      config: cfg,
      env: { GEMINI_FREE_API_KEY: "g-key", GROQ_API_KEY: "q-key" },
      discoveredEndpoints: [],
      hardware: { platform: "linux", accelerator: "cpu-only" },
      deps: {
        callLlm: async (req) => {
          calls.push(req);
          return {
            ok: true,
            model: req.model,
            text: "Summary OK",
            usage: { promptTokens: 10, completionTokens: 2 },
            estimatedCostUsd: 0,
            latencyMs: 12,
          };
        },
      },
    }
  );

  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].backend, "groq");
  assert.equal(calls[0].dataRetention, "no_training");
  assert.equal(res.estimated_cost_usd, 0);
});
