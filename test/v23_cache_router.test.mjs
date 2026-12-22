import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { callLlm } from "../src/providers/llm_client.mjs";
import { buildLlamaServerSpawnArgs, resolveLlamaSlotParams } from "../src/providers/local_manager.mjs";
import { buildCandidateDescriptors, filterEligibleCandidates } from "../src/router/capability_router.mjs";
import { createRepoDifficultyEstimator, scoreZoneTUEscalation } from "../src/router/difficulty.mjs";
import {
  applyModelPolicyRedirects,
  isModelDisqualifiedByPolicy,
  loadRoutingPolicy,
} from "../src/router/routing_policy.mjs";
import { arbitrateCritiques, enforceCritiqueHunkCeiling } from "../src/tools/critique.mjs";
import { runFanoutTool } from "../src/tools/fanout.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("FB-01: routing_policy.v1.json redirects gemini-4-argon to gemini-4-neon (not carbon) and disqualifies claude-haiku-5-5 > 100K", () => {
  const policy = loadRoutingPolicy(path.join(REPO_ROOT, "config", "routing_policy.v1.json"));
  const redirect = applyModelPolicyRedirects("gemini-4-argon", policy);
  assert.equal(redirect.model, "gemini-4-neon");
  assert.notEqual(redirect.model, "gemini-4-carbon");
  assert.equal(redirect.redirectedFrom, "gemini-4-argon");

  const under = isModelDisqualifiedByPolicy("claude-haiku-5-5", 100_000, policy);
  assert.equal(under.disqualified, false);
  const over = isModelDisqualifiedByPolicy("claude-haiku-5-5", 100_001, policy);
  assert.equal(over.disqualified, true);
  assert.equal(over.code, "MODEL_PRICE_CLIFF_DISQUALIFIED");

  const candidates = buildCandidateDescriptors({
    config: {
      routing_policy: policy,
      cloud_providers: {
        gemini: {
          enabled: true,
          base_url: "https://generativelanguage.googleapis.com/v1beta",
          model: "gemini-4-argon",
          frontier_model: "gemini-4-argon",
          api_key_env: "GEMINI_API_KEY",
        },
        anthropic: {
          enabled: true,
          base_url: "https://api.anthropic.com/v1",
          model: "claude-haiku-5-5",
          api_key_env: "ANTHROPIC_API_KEY",
        },
      },
    },
    env: { GEMINI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key" },
  });
  assert.ok(candidates.filter((c) => c.backend === "gemini").every((c) => c.model === "gemini-4-neon"));

  const filtered = filterEligibleCandidates({
    candidates,
    estimatedInputChars: 105_000 * 4,
    config: { privacy_mode: "cloud", cloud_spend_opt_in: true, max_cost_usd: 5.0, routing_policy: policy },
    env: { GEMINI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key" },
  });
  assert.equal(filtered.eligible.some((c) => c.model === "claude-haiku-5-5"), false);
  assert.ok(filtered.rejected.some((r) => r.code === "MODEL_PRICE_CLIFF_DISQUALIFIED"));
});

test("FB-02: Zone T/U scorer clamps untrusted prompt stuffing and Beta-UCB unlatches after recovery", () => {
  const spoofed = scoreZoneTUEscalation({ untrustedPromptCues: 10_000 });
  assert.equal(spoofed.zoneUClamped, 0.45);
  assert.ok(spoofed.logOdds < 0);
  assert.equal(spoofed.escalate, false);

  const hard = scoreZoneTUEscalation({ dirHunkScatter: 3, trajectoryShift: 2, stackTraceDepth: 1 });
  assert.equal(hard.escalate, true);
  assert.ok(hard.probability > 0.5);

  const est = createRepoDifficultyEstimator({ probeBase: 5 });
  for (let i = 0; i < 4; i += 1) est.recordObservation("repo-a", true);
  let sawProbe = false;
  for (let i = 0; i < 15; i += 1) {
    const decision = est.shouldRouteDirect("repo-a");
    if (decision.probe) {
      sawProbe = true;
      break;
    }
  }
  assert.equal(sawProbe, true);
  for (let i = 0; i < 10; i += 1) est.recordObservation("repo-a", false);
  assert.equal(est.shouldRouteDirect("repo-a").direct, false);
});

test("FB-03: llama-server enforces symmetric q8_0/q8_0 on GPU and supports CPU-only exception + slot routing", () => {
  const gpuArgs = buildLlamaServerSpawnArgs(
    {
      llama_models_preset: "presets.ini",
      llama_models_max: 1,
      hybrid_checkpoints: true,
      parallel: 2,
      cache_ram_mib: 2048,
    },
    { port: "8080", sleepSec: 600 }
  );
  assert.ok(gpuArgs.includes("-ctk") && gpuArgs.includes("q8_0") && gpuArgs.includes("-ctv"));
  assert.ok(gpuArgs.includes("-fa") && gpuArgs.includes("on"));
  assert.ok(gpuArgs.includes("--ctx-checkpoints") && gpuArgs.includes("--checkpoint-min-step"));
  assert.ok(gpuArgs.includes("--kv-unified") && gpuArgs.includes("--cache-idle-slots"));
  assert.equal(gpuArgs.includes("--swa-full"), false);

  assert.throws(
    () =>
      buildLlamaServerSpawnArgs({
        llama_models_preset: "presets.ini",
        kv_quant_k: "q8_0",
        kv_quant_v: "q4_0",
      }),
    /Asymmetric llama-server KV quantization/
  );

  const cpuArgs = buildLlamaServerSpawnArgs({
    llama_models_preset: "presets.ini",
    cpu_only: true,
    kv_quant_k: "q8_0",
    kv_quant_v: "q4_0",
  });
  assert.ok(cpuArgs.includes("-ngl") && cpuArgs.includes("0") && cpuArgs.includes("q4_0"));

  assert.deepEqual(resolveLlamaSlotParams({ parallel: 1, cacheRamMib: 0 }), { cache_prompt: true, id_slot: 0 });
  assert.deepEqual(resolveLlamaSlotParams({ parallel: 2, cacheRamMib: 2048 }), { cache_prompt: true, id_slot: -1 });
});

test("FB-04: hunk ceiling, UNVERIFIED_ANCHOR quarantine, Gemini 4 cacheControl OFF, and Hydrogen thinking clamp", async () => {
  const bigDiff = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    ...Array.from({ length: 165 }, (_, i) => `+const x${i} = ${i};`),
  ].join("\n");
  const capped = enforceCritiqueHunkCeiling(bigDiff, { maxChangedLines: 150 });
  assert.equal(capped.exceeded, true);
  assert.equal(capped.changedLines, 165);
  assert.ok(capped.text.includes("HUNK_CEILING_150_LOC_EXCEEDED: truncated_changed_lines=15"));

  const arb = arbitrateCritiques(
    [
      {
        ok: true,
        backend_used: "mock",
        model_used: "mock-model",
        parsed: {
          verdict: "REFUTED",
          summary: "bad",
          findings: [
            {
              severity: "P0",
              lens: "correctness",
              location: "nonexistent_file_xyz.js:99",
              claim: "phantom bug",
              evidence: "totallyFabricatedSymbol987",
            },
          ],
        },
      },
    ],
    { content: "export function realFn() { return 1; }" }
  );
  assert.equal(arb.verdict, "VERIFIED_WITH_CAVEATS");
  assert.equal(arb.verification_needed, true);
  assert.equal(arb.findings[0].severity, "P1");
  assert.equal(arb.findings[0].quarantine_tag, "UNVERIFIED_ANCHOR");

  const seenBodies = [];
  const mockFetch = async (_url, opts) => {
    seenBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      headers: new Headers(),
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"verdict":"VERIFIED","summary":"ok","findings":[]}' }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      }),
    };
  };

  await callLlm(
    {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "k",
      model: "gemini-4-hydrogen",
      systemPrompt: "sys",
      userPrompt: "usr",
      locality: "cloud",
      costTier: "low",
      geminiCacheControlMode: "OFF",
      thinkingLevel: "HIGH",
    },
    { safeFetch: mockFetch }
  );
  assert.deepEqual(seenBodies[0].cacheControl, { mode: "OFF" });
  assert.deepEqual(seenBodies[0].generationConfig.thinkingConfig, { thinkingLevel: "MEDIUM" });

  const fanoutBodies = [];
  await runFanoutTool(
    {
      mode: "critique",
      items: [
        { id: "l1", lens: "correctness", content: "const a = 1;" },
        { id: "l2", lens: "security", content: "const a = 1;" },
      ],
    },
    {
      config: { privacy_mode: "cloud", cloud_spend_opt_in: true, max_cost_usd: 2.0 },
      hardware: { gpu_count: 0 },
      candidates: [
        {
          candidate_id: "gemini:deep",
          backend_id: "gemini",
          backend: "gemini",
          provider: "gemini",
          base_url: "https://generativelanguage.googleapis.com/v1beta",
          api_key: "k",
          model: "gemini-4-hydrogen",
          modalities: ["text"],
          locality: "cloud",
          cost_tier: "low",
          tier: "deep",
          context_window: 200000,
          reachable: true,
        },
      ],
      deps: {
        safeFetch: async (_url, opts) => {
          fanoutBodies.push(JSON.parse(opts.body));
          return {
            ok: true,
            headers: new Headers(),
            json: async () => ({
              candidates: [{ content: { parts: [{ text: '{"verdict":"VERIFIED","summary":"ok","findings":[]}' }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
            }),
          };
        },
      },
    }
  );
  assert.equal(fanoutBodies.length, 2);
  assert.equal(fanoutBodies[0].cacheControl, undefined);
  assert.deepEqual(fanoutBodies[1].cacheControl, { mode: "OFF" });
});
