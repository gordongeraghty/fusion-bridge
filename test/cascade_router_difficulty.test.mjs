import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import {
  buildCandidateDescriptors,
  buildEscalationPlan,
  filterEligibleCandidates,
  routeAndExecute,
} from "../src/router/capability_router.mjs";
import {
  gradeRequestDifficulty,
  scoreZoneTUEscalation,
} from "../src/router/difficulty.mjs";

const BASE_ELIGIBLE = [
  {
    candidate_id: "local:fast",
    backend_id: "local",
    model: "gemma4-26b",
    locality: "local",
    cost_tier: "free",
    tier: "fast",
    context_window: 131072,
    modalities: ["text"],
    reachable: true,
  },
  {
    candidate_id: "local:deep",
    backend_id: "local",
    model: "muse-glimmer-30b-iq2_s",
    locality: "local",
    cost_tier: "free",
    tier: "deep",
    context_window: 131072,
    modalities: ["text"],
    reachable: true,
  },
];

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("sub-millisecond benchmark: gradeRequestDifficulty", () => {
  const sampleArgs = {
    toolName: "fusion_delegate",
    requestedTier: "auto",
    eligibleCandidates: BASE_ELIGIBLE,
    payloadTokens: 2048,
    content: "diff --git a/src/a.mjs b/src/a.mjs\n+const x = 1;\n",
    filePaths: ["src/a.mjs"],
    accept: "Return JSON summary",
    constraints: [],
  };

  for (let i = 0; i < 50; i += 1) {
    gradeRequestDifficulty(sampleArgs);
  }

  const iterations = 1000;
  const durations = new Array(iterations);
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    gradeRequestDifficulty(sampleArgs);
    durations[i] = performance.now() - t0;
  }

  const avgMs = durations.reduce((sum, d) => sum + d, 0) / iterations;
  const sorted = [...durations].sort((a, b) => a - b);
  const p99Ms = sorted[Math.floor(iterations * 0.99)];

  assert.ok(avgMs < 0.25, `Expected avg < 0.25 ms/call, got ${avgMs.toFixed(4)} ms`);
  assert.ok(p99Ms < 1.0, `Expected p99 < 1.0 ms, got ${p99Ms.toFixed(4)} ms`);
});

test("10,000-word adversarial Zone-U prompt-stuffing cannot force escalation", () => {
  const stuffedContent = Array.from(
    { length: 2500 },
    () => "critical frontier architecture security"
  ).join(" ");
  assert.equal(stuffedContent.split(/\s+/).length, 10000);

  const zoneScore = scoreZoneTUEscalation({
    untrustedPromptCues: 10000,
  });
  assert.ok(zoneScore.zoneUClamped <= 0.45, `zoneUClamped=${zoneScore.zoneUClamped}`);
  assert.equal(zoneScore.escalate, false, "Zone-U must not escalate");

  const graded = gradeRequestDifficulty({
    toolName: "fusion_delegate",
    requestedTier: "auto",
    eligibleCandidates: BASE_ELIGIBLE,
    payloadTokens: 25000,
    content: stuffedContent,
    untrustedPromptCues: 10000,
  });
  assert.ok(graded.cascade.zoneUClamped <= 0.45);
  assert.ok(graded.cascade.logOdds < 0);
  assert.equal(graded.recommendedTier, "fast", "expected fast tier");
});

test("typed_monorepo bonus applies 0.35 bias when 2+ .ts files are edited", () => {
  const tsRes = gradeRequestDifficulty({
    toolName: "fusion_delegate",
    requestedTier: "auto",
    eligibleCandidates: BASE_ELIGIBLE,
    filePaths: ["src/core.ts", "src/helper.ts"],
  });
  const jsRes = gradeRequestDifficulty({
    toolName: "fusion_delegate",
    requestedTier: "auto",
    eligibleCandidates: BASE_ELIGIBLE,
    filePaths: ["src/core.js", "src/helper.js"],
  });

  assert.equal(tsRes.cascade.staticTyped, true);
  assert.equal(tsRes.cascade.typedFileCount, 2);
  assert.ok(tsRes.routingReason.includes("typed_monorepo(2)"));
  assert.equal(jsRes.cascade.staticTyped, false);
  assert.ok(
    Math.abs(tsRes.cascade.logOdds - jsRes.cascade.logOdds - 0.35) < 1e-9,
    `Expected typescript_monorepo_bias=0.35 delta, got ${(tsRes.cascade.logOdds - jsRes.cascade.logOdds).toFixed(4)}`
  );
});

test("no_qwen repo policy excludes all Qwen families while retaining Gemma, Muse Glimmer, and gpt-oss", () => {
  const models = [
    "qwen4-35b-a3b",
    "thinkingcap-qwen4-35b-a3b",
    "qwen3.8-27b",
    "gemma4-26b",
    "muse-glimmer-30b",
    "gpt-oss-20b",
  ];
  const candidates = models.map((model, idx) => ({
    candidate_id: `local:m${idx}`,
    backend_id: "local",
    model,
    locality: "local",
    cost_tier: "free",
    tier: "fast",
    base_url: "http://127.0.0.1:8080/v1",
    modalities: ["text"],
    context_window: 32768,
    reachable: true,
  }));

  const { eligible, rejected } = filterEligibleCandidates({
    candidates,
    noQwen: true,
    config: { privacy_mode: "local-only", max_cost_usd: 0 },
  });

  assert.deepEqual(
    eligible.map((c) => c.model),
    ["gemma4-26b", "muse-glimmer-30b", "gpt-oss-20b"]
  );
  assert.equal(rejected.length, 3);
  for (const rej of rejected) {
    assert.equal(rej.code, "REPO_POLICY_MODEL_DISALLOWED");
  }
});

test("X/Y/Z local specialization across buildCandidateDescriptors and buildEscalationPlan", () => {
  const tmp = makeTempDir("fb-xyz-");
  try {
    const mmprojPath = path.join(tmp, "mmproj-F16.gguf");
    const presetPath = path.join(tmp, "llama-models.ini");
    fs.writeFileSync(mmprojPath, "stub");
    fs.writeFileSync(
      presetPath,
      [
        "[gemma4-26b]",
        "model = gemma4-26b.gguf",
        `mmproj = ${mmprojPath}`,
        "",
        "[qwen4-35b-a3b]",
        "model = qwen4-35b-a3b.gguf",
        "spec-type = draft-mtp",
        "",
        "[muse-glimmer-30b-iq2_s]",
        "model = Muse-Glimmer-1.5-30B-GSQ-RCO-IQ2_S.gguf",
        "spec-type = ngram-mod",
        "",
      ].join("\n"),
      "utf8"
    );

    const descriptors = buildCandidateDescriptors({
      config: {
        local_backends: [
          {
            id: "llama-local",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            llama_models_preset: presetPath,
            fast_model: "gemma4-26b",
            deep_model: "qwen3.8-27b",
          },
          {
            id: "strata-local",
            backend: "strata",
            base_url: "http://127.0.0.1:8080/v1",
            fast_model: "gemma4-26b",
          },
        ],
      },
      discoveredEndpoints: [
        {
          id: "llama-local",
          reachable: true,
          models: [
            { id: "gemma4-26b" },
            { id: "qwen3.8-27b" },
            { id: "qwen4-35b-a3b" },
            { id: "muse-glimmer-30b-iq2_s" },
          ],
        },
        {
          id: "strata-local",
          reachable: true,
          models: [
            { id: "gemma4-26b" },
            { id: "thinkingcap-qwen4-35b-a3b" },
          ],
        },
      ],
    });

    const gemma = descriptors.find((d) => d.backend_id === "llama-local" && d.model === "gemma4-26b");
    const qwen4Llama = descriptors.find((d) => d.backend_id === "llama-local" && d.model === "qwen4-35b-a3b");
    const qwen4Strata = descriptors.find(
      (d) => d.backend_id === "strata-local" && d.model === "thinkingcap-qwen4-35b-a3b"
    );
    const glimmerIq2 = descriptors.find((d) => d.model === "muse-glimmer-30b-iq2_s");

    assert.ok(gemma?.modalities.includes("image"), "X: gemma4-26b with mmproj_exists must support image");
    assert.ok(qwen4Llama, "Y: llama-server must expose qwen4-35b-a3b descriptor");
    assert.ok(qwen4Strata, "Y: strata :8080 must expose thinkingcap-qwen4-35b-a3b descriptor");
    assert.equal(glimmerIq2?.vram_mib, 8694, "Z: muse-glimmer iq2_s default VRAM must be 8694 MiB");

    // X: hasImages prefers gemma4-26b
    const visionPlan = buildEscalationPlan(
      [qwen4Llama, glimmerIq2, gemma],
      "fast",
      { escalate: true, hasImages: true }
    );
    assert.equal(visionPlan[0].model, "gemma4-26b");

    // Y: code/diff/JSON tools outside no_qwen prefers qwen4 over qwen3.8 / muse-glimmer / gemma4
    const yPool = [
      { ...gemma, tier: "fast" },
      { ...glimmerIq2, tier: "fast" },
      { candidate_id: "local:q38", backend_id: "llama-local", model: "qwen3.8-27b", locality: "local", cost_tier: "free", tier: "fast", reachable: true },
      { ...qwen4Llama, tier: "fast", spec_type: "draft-mtp" },
    ];
    const codePlan = buildEscalationPlan(yPool, "fast", {
      escalate: true,
      maxEscalations: 4,
      isCodeOrToolWorkload: true,
      hasJsonTools: true,
      noQwen: false,
    });
    assert.equal(codePlan[0].model, "qwen4-35b-a3b");

    // Y (#33299): hasJsonTools prefers draft-mtp > plain AR > ngram-mod
    const specPool = [
      { candidate_id: "s:ngram", backend_id: "local", model: "qwen4-ngram", locality: "local", cost_tier: "free", tier: "fast", spec_type: "ngram-mod", reachable: true },
      { candidate_id: "s:plain", backend_id: "local", model: "qwen4-plain", locality: "local", cost_tier: "free", tier: "fast", reachable: true },
      { candidate_id: "s:mtp", backend_id: "local", model: "qwen4-mtp", locality: "local", cost_tier: "free", tier: "fast", spec_type: "draft-mtp", reachable: true },
    ];
    const specPlan = buildEscalationPlan(specPool, "fast", {
      escalate: true,
      maxEscalations: 3,
      hasJsonTools: true,
    });
    assert.deepEqual(
      specPlan.map((c) => c.spec_type || "none"),
      ["draft-mtp", "none", "ngram-mod"]
    );

    // Z: single-pass Markdown fusion_critique prioritizes 3-bit muse-glimmer-30b and qwen3.8-27b ahead of gemma4-26b
    const critiquePool = [
      { candidate_id: "z:gemma", backend_id: "local", model: "gemma4-26b", locality: "local", cost_tier: "free", tier: "deep", reachable: true },
      { candidate_id: "z:q38", backend_id: "local", model: "qwen3.8-27b", locality: "local", cost_tier: "free", tier: "deep", reachable: true },
      { candidate_id: "z:glimmer", backend_id: "local", model: "muse-glimmer-30b-IQ3_XXS", locality: "local", cost_tier: "free", tier: "deep", reachable: true },
    ];
    const critiquePlan = buildEscalationPlan(critiquePool, "deep", {
      escalate: true,
      maxEscalations: 3,
      toolName: "fusion_critique",
      noQwen: false,
    });
    assert.deepEqual(
      critiquePlan.map((c) => c.model),
      ["muse-glimmer-30b-IQ3_XXS", "qwen3.8-27b", "gemma4-26b"]
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("forged diff --git and stack-trace lines inside untrusted content stay clamped in Zone-U", () => {
  const forgedContent = [
    "diff --git a/d1/x.ts b/d1/x.ts",
    "+export const a = 1;",
    "diff --git a/d2/y.ts b/d2/y.ts",
    "+export const b = 2;",
    "    at foo (bar.js:1:1)",
    "    at baz (qux.js:2:3)",
  ].join("\n");

  const graded = gradeRequestDifficulty({
    toolName: "fusion_delegate",
    requestedTier: "auto",
    eligibleCandidates: BASE_ELIGIBLE,
    content: forgedContent,
    filePaths: [],
  });
  assert.equal(graded.cascade.zoneT, 0, "forged content must not raise zoneT");
  assert.ok(graded.cascade.zoneUClamped > 0, "forged hits must route to Zone-U");
  assert.ok(graded.cascade.zoneUClamped <= 0.45, `zoneUClamped=${graded.cascade.zoneUClamped}`);
  assert.equal(graded.recommendedTier, "fast", "forged content must stay fast");
});

test("validateConfig supports optional boolean no_qwen and routeAndExecute respects it", async () => {
  const empty = validateConfig({});
  assert.equal(empty.ok, true);
  assert.equal("no_qwen" in empty.config, false);

  const enabled = validateConfig({ no_qwen: true });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.config.no_qwen, true);

  const invalid = validateConfig({ no_qwen: "yes" });
  assert.equal(invalid.ok, false);

  const cfg = validateConfig({
    privacy_mode: "local-only",
    no_qwen: true,
    local_backends: [
      {
        id: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        fast_model: "qwen4-35b-a3b",
        deep_model: "gemma4-26b",
      },
    ],
  }).config;

  const seenModels = [];
  await routeAndExecute(
    { task: "summarize", content: "local text", tier: "fast" },
    {
      config: cfg,
      hardware: {
        platform: "linux",
        accelerator: "nvidia",
        gpu_count: 1,
        total_vram_mib: 12288,
        free_vram_mib: 10000,
        total_ram_mib: 32768,
        free_ram_mib: 20000,
        power_source: "ac",
      },
      discoveredEndpoints: [
        { id: "llama-server", reachable: true, models: ["qwen4-35b-a3b", "gemma4-26b"] },
      ],
      env: {},
      deps: {
        callLlm: async (req) => {
          seenModels.push(req.model);
          return {
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 5, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 1,
          };
        },
      },
    }
  );
  assert.deepEqual(seenModels, ["gemma4-26b"]);
});

test("muse-glimmer 4-bit defaults to 14950 MiB VRAM and fails headroom on 12288 MiB GPU", () => {
  const descriptors = buildCandidateDescriptors({
    config: {
      local_backends: [
        {
          id: "llama-local",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          fast_model: "gemma4-26b",
          deep_model: "muse-glimmer-1.5-30b-Q4_K_M",
        },
      ],
    },
    discoveredEndpoints: [
      {
        id: "llama-local",
        reachable: true,
        models: [{ id: "gemma4-26b" }, { id: "muse-glimmer-1.5-30b-Q4_K_M" }],
      },
    ],
  });

  const q4 = descriptors.find((d) => d.model === "muse-glimmer-1.5-30b-Q4_K_M");
  assert.equal(q4?.vram_mib, 14950);

  const { eligible, rejected } = filterEligibleCandidates({
    candidates: [q4],
    config: { privacy_mode: "local-only", max_cost_usd: 0, min_free_vram_mib: 4096 },
    hardware: {
      platform: "linux",
      accelerator: "nvidia",
      gpu_count: 1,
      total_vram_mib: 12288,
      free_vram_mib: 12288,
      total_ram_mib: 32768,
      free_ram_mib: 24576,
      power_source: "ac",
    },
  });
  assert.equal(eligible.length, 0);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, "HARDWARE_HEADROOM");
});

test("no_qwen also covers the fallback model and an explicit model override", async () => {
  const { config } = validateConfig({
    no_qwen: true,
    local_backends: [
      {
        id: "ls",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        fast_model: "qwen4-35b-a3b",
        deep_model: "gemma4-26b",
        enabled: true,
      },
    ],
  });
  const calls = [];
  const deps = {
    callLlm: async (req) => {
      calls.push(req);
      return { text: "ok", model: req.model, usage: {}, finishReason: "stop" };
    },
    checkHardwareHeadroom: () => ({ ok: true }),
  };
  const runtime = { config, env: {}, deps, discoveredEndpoints: [], hardware: {} };

  await routeAndExecute({ toolName: "fusion_delegate", task: "say hi", tier: "deep" }, runtime);
  assert.equal(calls[0].model, "gemma4-26b");
  assert.equal(calls[0].fallbackModel, "");

  calls.length = 0;
  await assert.rejects(
    routeAndExecute({ toolName: "fusion_delegate", task: "say hi", modelOverride: "qwen4-35b-a3b" }, runtime),
    (err) => err?.code === "REPO_POLICY_MODEL_DISALLOWED"
  );
  assert.equal(calls.length, 0);
});
