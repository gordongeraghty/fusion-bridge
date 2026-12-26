import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { callLlm } from "../src/providers/llm_client.mjs";
import { buildLocalInferenceGuardParams } from "../src/providers/local_manager.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";
import * as difficultyMod from "../src/router/difficulty.mjs";
import * as packMod from "../src/router/pack.mjs";
import * as routingPolicyMod from "../src/router/routing_policy.mjs";
import { loadGuardedFilePaths } from "../src/safety/path_guard.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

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

test("Fault 1: caller content order and patch messages stay verbatim while file_paths blocks sort deterministically", async (t) => {
  const capturedPrompts = [];
  const callerContent = [
    "FIRST diff is OLD, SECOND is NEW",
    "",
    "Patch note for z.js",
    "diff --git a/z.js b/z.js",
    "--- a/z.js",
    "+++ b/z.js",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
    "Patch note for a.js",
    "diff --git a/a.js b/a.js",
    "--- a/a.js",
    "+++ b/a.js",
    "@@ -1 +1 @@",
    "-old2",
    "+new2",
  ].join("\n");

  const config = {
    preset: "local_only",
    local_backends: [
      {
        id: "llama",
        backend: "llama-server",
        enabled: true,
        base_url: "http://127.0.0.1:8080/v1",
        fast_model: "gemma4-26b",
      },
    ],
  };

  await routeAndExecute(
    {
      toolName: "fusion_delegate",
      task: "Compare diffs",
      content: callerContent,
      requestedTier: "fast",
      targetLocality: "local",
    },
    {
      config,
      hardware: HW,
      discoveredEndpoints: [
        {
          id: "llama",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          reachable: true,
          models: [{ id: "gemma4-26b", vram_mib: 8000 }],
        },
      ],
      deps: {
        callLlm: async (req) => {
          capturedPrompts.push(req.userPrompt);
          return {
            model: req.model,
            text: "ok",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 2 },
          };
        },
      },
    }
  );

  assert.equal(capturedPrompts.length, 1);
  const prompt = capturedPrompts[0];
  const idxIntro = prompt.indexOf("FIRST diff is OLD, SECOND is NEW");
  const idxNoteZ = prompt.indexOf("Patch note for z.js");
  const idxDiffZ = prompt.indexOf("diff --git a/z.js b/z.js");
  const idxNoteA = prompt.indexOf("Patch note for a.js");
  const idxDiffA = prompt.indexOf("diff --git a/a.js b/a.js");

  assert.ok(idxIntro >= 0 && idxNoteZ >= 0 && idxDiffZ >= 0 && idxNoteA >= 0 && idxDiffA >= 0);
  assert.ok(idxIntro < idxNoteZ, "intro sentence must stay before z.js patch note");
  assert.ok(idxNoteZ < idxDiffZ, "z.js patch note must stay before z.js diff");
  assert.ok(idxDiffZ < idxNoteA, "z.js diff must stay before a.js patch note");
  assert.ok(idxNoteA < idxDiffA, "a.js patch note must stay before a.js diff");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-audit-f1-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const zPath = path.join(tmpDir, "z.js");
  const aPath = path.join(tmpDir, "a.js");
  fs.writeFileSync(zPath, "export const z = 1;\n", "utf8");
  fs.writeFileSync(aPath, "export const a = 2;\n", "utf8");

  const loaded = loadGuardedFilePaths([zPath, aPath], {
    allowedRoots: [tmpDir],
    baseDir: tmpDir,
  });
  const idxFileA = loaded.mergedText.indexOf("=== File: a.js ===");
  const idxFileZ = loaded.mergedText.indexOf("=== File: z.js ===");
  assert.ok(idxFileA >= 0 && idxFileZ >= 0);
  assert.ok(idxFileA < idxFileZ, "file_paths blocks created by Fusion Bridge must sort by displayPath");
  assert.deepEqual(
    loaded.loadedFiles.map((f) => f.displayPath),
    ["z.js", "a.js"],
    "loadedFiles keeps caller order"
  );
});

test("Fault 2: buildLocalInferenceGuardParams preserves high reasoningEffort for Qwen 3.8 and Qwen 4 ahead of fast tier", () => {
  const qwen38Deep = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "qwen3.8-27b",
    tier: "deep",
    reasoningEffort: "high",
  });
  assert.equal(qwen38Deep.reasoning_effort, "high");

  const qwen4Deep = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "qwen4-35b-a3b",
    tier: "deep",
    reasoningEffort: "high",
  });
  assert.equal(qwen4Deep.reasoning_effort, "high");

  const qwen4Fast = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "qwen4-35b-a3b",
    tier: "fast",
    reasoningEffort: "high",
  });
  assert.equal(qwen4Fast.reasoning_effort, "high");

  const qwen38Fast = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "qwen3.8-27b",
    tier: "fast",
    reasoningEffort: "high",
  });
  assert.equal(qwen38Fast.reasoning_effort, "high");

  const gemmaFast = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "gemma4-26b",
    tier: "fast",
    reasoningEffort: "high",
  });
  assert.equal(gemmaFast.enable_thinking, false);
  assert.equal(gemmaFast.reasoning_effort, undefined);
});

test("Fault 3: Anthropic models marked free always receive a positive max_tokens limit", async () => {
  const captured = [];
  await callLlm(
    {
      provider: "anthropic",
      backend: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "test-key",
      model: "claude-haiku-5-5",
      locality: "cloud",
      costTier: "free",
      systemPrompt: "sys",
      userPrompt: "hello",
    },
    {
      safeFetch: async (_url, opts) => {
        captured.push(JSON.parse(opts.body));
        return {
          ok: true,
          json: async () => ({
            model: "claude-haiku-5-5",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        };
      },
    }
  );

  assert.equal(captured.length, 1);
  assert.equal(typeof captured[0].max_tokens, "number");
  assert.ok(captured[0].max_tokens > 0, "Anthropic API requires max_tokens on every request");
  assert.equal(captured[0].max_tokens, 4096);
});

test("Fault 4: unused v2.5.0 exports, policy keys, and changelog claims are removed", () => {
  const diskPolicy = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "routing_policy.v1.json"), "utf8")
  );
  assert.equal("opus_5_6_default_effort" in diskPolicy, false);
  assert.equal("opus_5_6_max_effort" in diskPolicy, false);
  assert.equal("repo_model_policies" in diskPolicy, false);
  assert.equal("tier_cost_ratios" in diskPolicy.cascade_routing, false);
  assert.equal("cache_multipliers" in diskPolicy.cascade_routing, false);
  assert.equal("provider_cache_ttl_ms" in diskPolicy.cascade_routing, false);
  assert.equal("default_horizon_k" in diskPolicy.cascade_routing, false);
  assert.equal("estimator_defaults" in diskPolicy.cascade_routing, false);

  assert.equal("clampClaudeOpusEffort" in routingPolicyMod, false);
  assert.equal("computeCacheAdjustedThreshold" in difficultyMod, false);
  assert.equal("packTailRolePrefix" in packMod, false);
  assert.equal("orderStaticPrefixBlocks" in packMod, false);

  const changelog = fs.readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  const start = changelog.indexOf("## [2.5.0]");
  const end = changelog.indexOf("## [2.4.1]");
  assert.ok(start >= 0 && end > start);
  const section250 = changelog.slice(start, end);

  const forbiddenClaims = [
    "cacheWarm",
    "ttlRemainingMs",
    "horizonK",
    "provider_cache_ttl_ms",
    "stackTraceDepth",
    "trajectoryShift",
    "tsconfig",
    "repoKey",
    "repo_model_policies",
    "packTailRolePrefix",
    "clampClaudeOpusEffort",
    "computeCacheAdjustedThreshold",
    "createRepoDifficultyEstimator",
    "opus_5_6_default_effort",
    "opus_5_6_max_effort",
  ];
  for (const token of forbiddenClaims) {
    assert.equal(
      section250.includes(token),
      false,
      `CHANGELOG.md [2.5.0] must not claim unused item: ${token}`
    );
  }
});
