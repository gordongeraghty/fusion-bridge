import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { lintLlamaModelsPreset, runDoctor } from "../src/cli/doctor.mjs";
import { LLAMA_SPEC_TYPES, validateConfig } from "../src/contracts/config_schema.mjs";
import { validateToolArguments } from "../src/contracts/tool_schemas.mjs";
import { parseLlamaModelsPreset, probeLocalEndpoints } from "../src/discovery/endpoints.mjs";
import { callLlm } from "../src/providers/llm_client.mjs";
import {
  buildLlamaServerSpawnArgs,
  createLocalManager,
  isMagnitudeBackend,
} from "../src/providers/local_manager.mjs";
import {
  buildCandidateDescriptors,
  buildEscalationPlan,
  isMuseGlimmerModel,
  isNgramModOnlySpec,
  routeAndExecute,
} from "../src/router/capability_router.mjs";
import { capContextBudgetForBackend, MAGNITUDE_MAX_INPUT_TOKENS } from "../src/router/pack.mjs";
import { runStatusTool } from "../src/tools/status.mjs";

function makeTempDir(prefix = "fusion-v242-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on("data", (c) => chunks.push(Buffer.from(c)));
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

test("T1: parseLlamaModelsPreset parses speculative, checkpoint, KV, and model_draft_exists fields", () => {
  const dir = makeTempDir();
  try {
    const draftPath = path.join(dir, "draft.gguf");
    fs.writeFileSync(draftPath, "stub", "utf8");
    const presetPath = path.join(dir, "llama-models.ini");
    fs.writeFileSync(
      presetPath,
      [
        "[*]",
        "cache-type-k = q8_0",
        "cache-type-v = q8_0",
        "ctx-checkpoints = 32",
        "checkpoint-min-step = 1024",
        "cache-ram = 8192",
        "",
        "[qwen3.8-27b]",
        "model = C:/models/Qwen3.8-27B-UD-IQ4_XS.gguf",
        "spec-type = draft-mtp",
        "model-draft = draft.gguf",
        "spec-draft-n-max = 2",
        "spec-draft-p-min = 0.75",
        "moe-cache-fit = true",
        "swa-full = false",
      ].join("\n"),
      "utf8"
    );

    const parsed = parseLlamaModelsPreset(presetPath);
    const q = parsed.sections["qwen3.8-27b"];
    assert.equal(q.spec_type, "draft-mtp");
    assert.equal(q.model_draft, "draft.gguf");
    assert.equal(q.model_draft_exists, true);
    assert.equal(q.spec_draft_n_max, 2);
    assert.equal(q.spec_draft_p_min, 0.75);
    assert.equal(q.moe_cache_fit, true);
    assert.equal(q.ctx_checkpoints, 32);
    assert.equal(q.checkpoint_min_step, 1024);
    assert.equal(q.cache_ram, 8192);
    assert.equal(q.swa_full, false);
    assert.equal(q.cache_type_k, "q8_0");
    assert.equal(q.cache_type_v, "q8_0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T1: lintLlamaModelsPreset triggers all 5 guardrails and runDoctor fails on ERR_GEMMA4_MMPROJ_MTP", async () => {
  const preset = {
    sections: {
      "gemma4-26b": {
        model: "google_gemma-4-26B-A4B-it-Q4_K_M.gguf",
        mmproj: "mmproj.gguf",
        spec_type: "draft-mtp",
        swa_full: true,
        n_gpu_layers: "99",
        cache_type_k: "q8_0",
        cache_type_v: "q4_0",
      },
      "qwen3.8-27b": {
        model: "Qwen3.8-27B.gguf",
        spec_type: "draft-mtp,ngram-mod",
      },
      "muse-glimmer-30b": {
        model: "Muse-Glimmer-1.5-30B-IQ3_XXS.gguf",
        spec_type: "draft-dflash2",
        spec_draft_n_max: 7,
      },
    },
  };
  const lint = lintLlamaModelsPreset(preset, { platform: "win32" });
  assert.equal(lint.ok, false);
  const codes = new Set(lint.findings.map((f) => f.code));
  assert.ok(codes.has("ERR_GEMMA4_MMPROJ_MTP"));
  assert.ok(codes.has("WARN_SPEC_STACKING"));
  assert.ok(codes.has("WARN_GLIMMER_DFLASH2_TOOLS"));
  assert.ok(codes.has("WARN_ASYMMETRIC_CUDA_FA_KV"));
  assert.ok(codes.has("WARN_SWA_FULL_VRAM"));

  const linuxLint = lintLlamaModelsPreset(preset, { platform: "linux" });
  assert.equal(
    linuxLint.findings.some((f) => f.code === "WARN_ASYMMETRIC_CUDA_FA_KV"),
    false
  );

  const dir = makeTempDir();
  try {
    const presetPath = path.join(dir, "bad.ini");
    fs.writeFileSync(
      presetPath,
      [
        "[gemma4-26b]",
        "model = gemma-4-26b.gguf",
        "mmproj = mmproj.gguf",
        "spec-type = draft-mtp",
      ].join("\n"),
      "utf8"
    );
    const out = captureStream();
    const res = await runDoctor({
      offline: true,
      config: {
        ...validateConfig({}).config,
        local_backends: [
          {
            id: "llama-server",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            enabled: true,
            auto_manage: true,
            idle_stop_ms: 900000,
            num_ctx: 65536,
            llama_models_preset: presetPath,
          },
        ],
      },
      stdout: out.stream,
    });
    assert.equal(res.ok, false);
    const check = res.report.checks.find((c) => c.id === "llama-preset-lint");
    assert.equal(check.status, "fail");
    assert.match(check.details, /ERR_GEMMA4_MMPROJ_MTP/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T2: config_schema validates speculative fields and buildLlamaServerSpawnArgs emits flags", () => {
  assert.ok(LLAMA_SPEC_TYPES.includes("draft-mtp"));
  assert.ok(LLAMA_SPEC_TYPES.includes("ngram-mod"));

  const good = validateConfig({
    local_backends: [
      {
        id: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        auto_manage: true,
        llama_models_preset: "presets.ini",
        spec_type: "DRAFT-MTP",
        model_draft: "draft.gguf",
        spec_draft_n_max: 2,
        spec_draft_p_min: 0.75,
        moe_cache_fit: true,
        parallel: 1,
        cache_ram_mib: 8192,
      },
    ],
  });
  assert.equal(good.ok, true, good.errors.join("; "));
  const b = good.config.local_backends[0];
  assert.equal(b.spec_type, "draft-mtp");

  const args = buildLlamaServerSpawnArgs(b, { port: "8080", sleepSec: 600 });
  assert.equal(args[args.indexOf("--ctx-checkpoints") + 1], "16");
  assert.equal(args[args.indexOf("--checkpoint-min-step") + 1], "1024");
  assert.equal(args[args.indexOf("--parallel") + 1], "1");
  assert.equal(args[args.indexOf("--cache-ram") + 1], "8192");
  assert.equal(args.includes("--kv-unified"), false);
  assert.equal(args[args.indexOf("--spec-type") + 1], "draft-mtp");
  assert.equal(args[args.indexOf("--model-draft") + 1], "draft.gguf");
  assert.equal(args[args.indexOf("--spec-draft-n-max") + 1], "2");
  assert.equal(args[args.indexOf("--spec-draft-p-min") + 1], "0.75");
  assert.ok(args.includes("--moe-cache-fit"));

  const bad = validateConfig({
    local_backends: [
      {
        id: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        auto_manage: true,
        spec_type: "bogus",
        spec_draft_n_max: 99,
        spec_draft_p_min: 1.5,
        moe_cache_fit: "yes",
      },
    ],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("spec_type")));
  assert.ok(bad.errors.some((e) => e.includes("spec_draft_n_max")));
  assert.ok(bad.errors.some((e) => e.includes("spec_draft_p_min")));
  assert.ok(bad.errors.some((e) => e.includes("moe_cache_fit")));
});

test("T3: Muse Glimmer 30B deep tiering, JSON-tool vs Markdown drafter routing, and /chat/completions invariant", async () => {
  assert.equal(isMuseGlimmerModel("Muse-Glimmer-1.5-30B-IQ3_XXS"), true);
  assert.equal(isMuseGlimmerModel("qwen3.8-27b"), false);
  assert.equal(isNgramModOnlySpec("ngram-mod"), true);
  assert.equal(isNgramModOnlySpec("draft-mtp"), false);

  const candidates = buildCandidateDescriptors({
    config: {
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          enabled: true,
          num_ctx: 65536,
          fast_model: "gemma4-26b",
          deep_model: "qwen3.8-27b",
        },
      ],
    },
    discoveredEndpoints: [
      {
        id: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        reachable: true,
        models: [
          { id: "gemma4-26b", vision: true },
          { id: "qwen3.8-27b", spec_type: "ngram-mod" },
          { id: "muse-glimmer-1.5-30b", spec_type: "draft-mtp" },
        ],
      },
    ],
  });

  const glimmer = candidates.find((c) => c.model === "muse-glimmer-1.5-30b");
  assert.ok(glimmer);
  assert.equal(glimmer.tier, "deep");
  assert.equal(glimmer.single_tool_per_turn, true);
  assert.equal(glimmer.vram_mib, 10763);
  assert.equal(glimmer.spec_type, "draft-mtp");

  const deepOnly = candidates.filter((c) => c.tier === "deep");
  // JSON tools prefer draft-mtp over ngram-mod-only (#33299)
  const toolPlan = buildEscalationPlan(deepOnly, "deep", { escalate: true, hasJsonTools: true });
  assert.equal(toolPlan[0].model, "muse-glimmer-1.5-30b");
  assert.equal(toolPlan[1].model, "qwen3.8-27b");

  // Plain Markdown critique preserves natural order (no penalty on ngram-mod)
  const mdPlan = buildEscalationPlan(deepOnly, "deep", { escalate: true, hasJsonTools: false });
  assert.equal(mdPlan[0].model, "qwen3.8-27b");

  // Verify llama-server stays on OpenAI /chat/completions (never /v1/messages)
  const seenUrls = [];
  await callLlm(
    {
      provider: "llama-server",
      backend: "llama-server",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "qwen3.8-27b",
      systemPrompt: "sys",
      userPrompt: "hi",
      locality: "local",
      costTier: "free",
    },
    {
      safeFetch: async (url) => {
        seenUrls.push(String(url));
        return {
          ok: true,
          headers: new Headers(),
          json: async () => ({
            model: "qwen3.8-27b",
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
        };
      },
    }
  );
  assert.equal(seenUrls[0], "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(seenUrls.some((u) => u.includes("/messages")), false);
});

test("T4: magnitude opt-in probe, 30K pack cap, GPU lease drain, and compact fusion_status <= 3896 B", async () => {
  assert.equal(isMagnitudeBackend({ id: "magnitude" }), true);
  assert.equal(isMagnitudeBackend({ base_url: "http://127.0.0.1:10100/inference/v1" }), true);
  assert.equal(capContextBudgetForBackend("magnitude", 200_000), MAGNITUDE_MAX_INPUT_TOKENS * 3);
  assert.equal(capContextBudgetForBackend("llama-server", 200_000), 200_000);
  assert.equal(
    capContextBudgetForBackend({ base_url: "https://example.com:10100/inference/v1" }, 200_000),
    200_000
  );
  assert.equal(
    capContextBudgetForBackend({ base_url: "http://127.0.0.1:10100/inference/v1" }, 200_000),
    MAGNITUDE_MAX_INPUT_TOKENS * 3
  );

  const fetchedUrls = [];
  const probed = await probeLocalEndpoints(
    {
      local_backends: [
        {
          id: "magnitude",
          backend: "magnitude",
          base_url: "http://127.0.0.1:10100/inference/v1",
          enabled: true,
          num_ctx: 65536,
        },
      ],
    },
    {
      includeStandardDefaults: false,
      useNegativeCache: false,
      fetchImpl: async (url) => {
        fetchedUrls.push(String(url));
        if (String(url).endsWith("/health")) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "muse-glimmer-1.5-30b", context_window: 65536 }] }),
        };
      },
    }
  );
  assert.equal(fetchedUrls[0], "http://127.0.0.1:10100/health");
  assert.equal(fetchedUrls[1], "http://127.0.0.1:10100/inference/v1/models");
  assert.equal(probed[0].reachable, true);
  assert.equal(probed[0].models[0].context_window, 30000);

  // Lease drain check: invokes `magnitude models stop` via execFile and polls probeHardware until VRAM restores
  const dir = makeTempDir();
  try {
    const execCalls = [];
    const vramSamples = [200, 7500];
    let sampleIdx = 0;
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 500,
      execFileAsync: async (cmd, args) => {
        execCalls.push([cmd, ...args]);
        return { stdout: "" };
      },
      probeHardware: async () => {
        const free = vramSamples[Math.min(sampleIdx, vramSamples.length - 1)];
        sampleIdx += 1;
        return { accelerator: "nvidia", free_vram_mib: free };
      },
    });
    const out = await mgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => "ok",
      { minFreeVramMib: 6500 }
    );
    assert.equal(out, "ok");
    assert.deepEqual(execCalls, [["magnitude", "models", "stop"]]);
    assert.equal(sampleIdx, 2);
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Compact fusion_status stays <= 3,896 bytes with magnitude enabled alongside llama-server
  const statusRes = await runStatusTool(
    {},
    {
      config: {
        active_preset: "local-only",
        privacy_mode: "local-only",
        local_backends: [
          {
            id: "llama-server",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            enabled: true,
            fast_model: "gemma4-26b",
            deep_model: "qwen3.8-27b",
          },
          {
            id: "magnitude",
            backend: "magnitude",
            base_url: "http://127.0.0.1:10100/inference/v1",
            enabled: true,
            fast_model: "muse-glimmer-1.5-30b",
          },
        ],
      },
      deps: {
        probeHardware: async () => ({
          platform: "win32",
          accelerator: "nvidia",
          gpu_count: 1,
          total_vram_mib: 12231,
          free_vram_mib: 8500,
          total_ram_mib: 32189,
          free_ram_mib: 16000,
          power_source: "ac",
        }),
        probeLocalEndpoints: async () => [
          { id: "llama-server", reachable: true, cached: false, models: [] },
          { id: "magnitude", reachable: true, cached: false, models: [{ id: "muse-glimmer-1.5-30b" }] },
        ],
        detectCloudEnvKeys: () => ({}),
      },
    }
  );
  const statusBytes = Buffer.byteLength(JSON.stringify(statusRes), "utf8");
  assert.ok(statusBytes <= 3896, `Expected compact status <= 3896 bytes, got ${statusBytes}`);
});

test("magnitude config, lease TTL, abort-safe drain, parallel_tool_calls, and has_json_tools schema", async () => {
  // 1. validateConfig preserves magnitude_exe & lease_guard
  const magCfg = validateConfig({
    local_backends: [
      {
        id: "magnitude",
        backend: "magnitude",
        base_url: "http://127.0.0.1:10100/inference/v1",
        enabled: true,
        magnitude_exe: "C:/Tools/magnitude.exe",
        lease_guard: true,
      },
    ],
  });
  assert.equal(magCfg.ok, true, magCfg.errors.join("; "));
  assert.equal(magCfg.config.local_backends[0].magnitude_exe, "C:/Tools/magnitude.exe");
  assert.equal(magCfg.config.local_backends[0].lease_guard, true);

  // 2. fusion_delegate accepts has_json_tools
  assert.equal(validateToolArguments("fusion_delegate", { task: "x", has_json_tools: true }).ok, true);

  // 3. callLlm emits parallel_tool_calls: false for single-tool-per-turn models
  let capturedBody = null;
  await callLlm(
    {
      provider: "llama-server",
      backend: "llama-server",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "muse-glimmer-1.5-30b",
      systemPrompt: "sys",
      userPrompt: "hi",
      locality: "local",
      costTier: "free",
      parallelToolCalls: false,
    },
    {
      safeFetch: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return {
          ok: true,
          headers: new Headers(),
          json: async () => ({
            model: "muse-glimmer-1.5-30b",
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 1 },
          }),
        };
      },
    }
  );
  assert.equal(capturedBody.parallel_tool_calls, false);

  // 4. buildCandidateDescriptors picks up backend.spec_type from config
  const cands = buildCandidateDescriptors({
    config: {
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          enabled: true,
          fast_model: "qwen3.8-27b",
          spec_type: "draft-mtp",
        },
      ],
    },
  });
  assert.equal(cands[0].spec_type, "draft-mtp");

  // 5. withMagnitudeLease sets lease TTL > 150s and completes drain even if caller signal aborts mid-request
  const dir = makeTempDir();
  try {
    let observedExpiresAt = 0;
    const stopCalls = [];
    const ac = new AbortController();
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 500,
      execFileAsync: async (cmd, args) => {
        stopCalls.push([cmd, ...args]);
        return { stdout: "" };
      },
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 8000 }),
    });
    const before = Date.now();
    await mgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => {
        const lockJson = JSON.parse(fs.readFileSync(path.join(dir, "gpu0.lease.lock"), "utf8"));
        observedExpiresAt = lockJson.expiresAt;
        ac.abort();
        return "done";
      },
      { signal: ac.signal, requestTimeoutMs: 150000, minFreeVramMib: 6500 }
    );
    assert.ok(
      observedExpiresAt > before + 150000,
      `Expected lease expiresAt > ${before + 150000}, got ${observedExpiresAt}`
    );
    assert.deepEqual(stopCalls, [["magnitude", "models", "stop"]]);
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withMagnitudeLease aborts handoff with GPU_LEASE_BUSY if llama-server becomes busy during /slots probe", async () => {
  const dir = makeTempDir();
  let killed = false;
  let releaseConcurrent;
  const concurrentDone = new Promise((resolve) => {
    releaseConcurrent = resolve;
  });
  let concurrentPromise = null;
  try {
    const presetPath = path.join(dir, "presets.ini");
    fs.writeFileSync(presetPath, "[qwen3.8-27b]\nmodel = stub.gguf\n", "utf8");
    const llamaCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      enabled: true,
      auto_manage: true,
      idle_stop_ms: 900000,
      llama_server_exe: "llama-server",
      llama_models_preset: presetPath,
      llama_models_max: 1,
    };
    let spawned = false;
    let sawSlotsProbe = false;
    const fakeProc = {
      pid: 4242,
      killed: false,
      stderr: { on() {} },
      once() {},
      kill() {
        killed = true;
        this.killed = true;
      },
    };
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      pollIntervalMs: 1,
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 100,
      registerProcessHooks: false,
      spawn: () => {
        spawned = true;
        return fakeProc;
      },
      execFileSync: () => ({ stdout: "" }),
      execFileAsync: async () => ({ stdout: "" }),
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 8000 }),
      safeFetch: async (url) => {
        const u = String(url);
        if (u.endsWith("/models")) {
          if (!spawned) return { ok: false, status: 503, json: async () => ({}) };
          return {
            ok: true,
            json: async () => ({ data: [{ id: "qwen3.8-27b", status: { value: "loaded" } }] }),
          };
        }
        if (u.includes("/slots?")) {
          sawSlotsProbe = true;
          // Simulate a concurrent withManagedBackend call arriving during the /slots probe.
          if (!concurrentPromise) {
            concurrentPromise = mgr.withManagedBackend(llamaCfg, async () => {
              await concurrentDone;
              return "concurrent-ok";
            }, { idleStopMs: 900000 });
            await new Promise((r) => setTimeout(r, 10));
          }
          return { ok: true, json: async () => [{ is_processing: false, state: 0 }] };
        }
        return { ok: true, json: async () => ({}) };
      },
    });

    // Bring llama-server up and let it go idle.
    await mgr.withManagedBackend(llamaCfg, async () => "warmup", { idleStopMs: 900000 });
    assert.equal(spawned, true, "expected warmup to spawn managed llama-server");

    let magRan = false;
    await assert.rejects(
      () =>
        mgr.withMagnitudeLease(
          { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
          async () => {
            magRan = true;
          },
          { minFreeVramMib: 6500 }
        ),
      (err) => err?.code === "GPU_LEASE_BUSY"
    );

    assert.equal(sawSlotsProbe, true, "expected /slots probe to run during handoff");

    assert.equal(magRan, false, "magnitude callback must not run while llama-server became busy");
    assert.equal(killed, false, "llama-server must not be killed after becoming busy during /slots");
    releaseConcurrent();
    assert.equal(await concurrentPromise, "concurrent-ok");
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    releaseConcurrent();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GPU 0 lease waits at least leaseTtlMs for both Magnitude and llama-server starts", async () => {
  const dir = makeTempDir();
  try {
    const presetPath = path.join(dir, "presets.ini");
    fs.writeFileSync(presetPath, "[qwen3.8-27b]\nmodel = stub.gguf\n", "utf8");
    const llamaCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      enabled: true,
      auto_manage: true,
      idle_stop_ms: 900000,
      llama_server_exe: "llama-server",
      llama_models_preset: presetPath,
      llama_models_max: 1,
    };
    const fakeProc = {
      pid: 5151,
      killed: false,
      stderr: { on() {} },
      once() {},
      kill() {
        this.killed = true;
      },
    };
    let serverReady = false;
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      pollIntervalMs: 5,
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 20,
      registerProcessHooks: false,
      spawn: () => {
        serverReady = true;
        return fakeProc;
      },
      execFileSync: () => ({ stdout: "" }),
      execFileAsync: async () => ({ stdout: "" }),
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 8000 }),
      safeFetch: async (url) => {
        if (String(url).endsWith("/models") && serverReady) {
          return { ok: true, json: async () => ({ data: [{ id: "qwen3.8-27b" }] }) };
        }
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });

    // Holder keeps the lease for 140ms (> startupTimeoutMs=40ms, < leaseTtlMs>=250ms).
    const first = mgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => {
        await new Promise((r) => setTimeout(r, 140));
        return "first-ok";
      },
      { startupTimeoutMs: 40, requestTimeoutMs: 250, minFreeVramMib: 6500 }
    );
    await new Promise((r) => setTimeout(r, 15));
    const second = mgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => "second-ok",
      { startupTimeoutMs: 40, requestTimeoutMs: 250, minFreeVramMib: 6500 }
    );
    assert.deepEqual(await Promise.all([first, second]), ["first-ok", "second-ok"]);

    // Same wait before managed llama-server starts when Magnitude lease guard is active.
    const holder = mgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => {
        await new Promise((r) => setTimeout(r, 140));
        return "holder-ok";
      },
      { startupTimeoutMs: 40, requestTimeoutMs: 250, minFreeVramMib: 6500 }
    );
    await new Promise((r) => setTimeout(r, 15));
    const llamaStart = mgr.ensureRunning(llamaCfg, {
      startupTimeoutMs: 40,
      requestTimeoutMs: 250,
      useGpuLease: true,
    });
    const [holderOut, llamaOut] = await Promise.all([holder, llamaStart]);
    assert.equal(holderOut, "holder-ok");
    assert.equal(llamaOut.startedByUs, true);
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("managed llama-server start does not take gpu0.lease.lock when Magnitude is not enabled", async () => {
  const dir = makeTempDir();
  try {
    const presetPath = path.join(dir, "presets.ini");
    fs.writeFileSync(presetPath, "[qwen3.8-27b]\nmodel = stub.gguf\n", "utf8");
    const llamaCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      enabled: true,
      auto_manage: true,
      idle_stop_ms: 900000,
      llama_server_exe: "llama-server",
      llama_models_preset: presetPath,
      llama_models_max: 1,
    };
    const fakeProc = {
      pid: 6161,
      killed: false,
      stderr: { on() {} },
      once() {},
      kill() {
        this.killed = true;
      },
    };
    let serverReady = false;
    let sawGpuLeaseFile = false;
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      pollIntervalMs: 5,
      registerProcessHooks: false,
      spawn: () => {
        sawGpuLeaseFile = fs.existsSync(path.join(dir, "gpu0.lease.lock"));
        serverReady = true;
        return fakeProc;
      },
      execFileSync: () => ({ stdout: "" }),
      safeFetch: async (url) => {
        if (String(url).endsWith("/models") && serverReady) {
          return { ok: true, json: async () => ({ data: [{ id: "qwen3.8-27b" }] }) };
        }
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });

    const res = await mgr.ensureRunning(llamaCfg, { startupTimeoutMs: 500 });
    assert.equal(res.startedByUs, true);
    assert.equal(sawGpuLeaseFile, false, "gpu0.lease.lock must not be taken when Magnitude is off");
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureRunning gpu0 lease TTL covers startLock wait plus llama-server startup plus 30s grace", async () => {
  const dir = makeTempDir();
  try {
    const presetPath = path.join(dir, "presets.ini");
    fs.writeFileSync(presetPath, "[qwen3.8-27b]\nmodel = stub.gguf\n", "utf8");
    const llamaCfg = {
      id: "llama-server",
      backend: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      enabled: true,
      auto_manage: true,
      idle_stop_ms: 900000,
      llama_server_exe: "llama-server",
      llama_models_preset: presetPath,
      llama_models_max: 1,
    };
    const fakeProc = {
      pid: 7171,
      killed: false,
      stderr: { on() {} },
      once() {},
      kill() {
        this.killed = true;
      },
    };
    const startupTimeoutMs = 4000;
    let serverReady = false;
    let observedExpiresAt = 0;
    const mgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      pollIntervalMs: 5,
      registerProcessHooks: false,
      spawn: () => {
        const lockJson = JSON.parse(fs.readFileSync(path.join(dir, "gpu0.lease.lock"), "utf8"));
        observedExpiresAt = lockJson.expiresAt;
        serverReady = true;
        return fakeProc;
      },
      execFileSync: () => ({ stdout: "" }),
      safeFetch: async (url) => {
        if (String(url).endsWith("/models") && serverReady) {
          return { ok: true, json: async () => ({ data: [{ id: "qwen3.8-27b" }] }) };
        }
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });

    const before = Date.now();
    const res = await mgr.ensureRunning(llamaCfg, {
      startupTimeoutMs,
      requestTimeoutMs: 5000,
      useGpuLease: true,
    });
    assert.equal(res.startedByUs, true);
    const minExpected = before + startupTimeoutMs * 2 + 30_000;
    assert.ok(
      observedExpiresAt >= minExpected,
      `Expected gpu0 lease expiresAt >= ${minExpected} (2*startupTimeoutMs + 30s grace), got ${observedExpiresAt} (delta=${observedExpiresAt - before}ms)`
    );
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withMagnitudeLease adds stop/idle-stop margin to gpu0 lease TTL", async () => {
  const dir = makeTempDir();
  try {
    const errOut = captureStream();
    const vramDrainTimeoutMs = 15_000;
    const requestTimeoutMs = 150_000;
    const startupTimeoutMs = 45_000;
    let observedExpiresAt = 0;

    const ttlMgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      vramDrainPollMs: 1,
      vramDrainTimeoutMs,
      stderr: errOut.stream,
      execFileAsync: async () => ({ stdout: "" }),
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 8000 }),
    });
    const before = Date.now();
    await ttlMgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => {
        const lockJson = JSON.parse(fs.readFileSync(path.join(dir, "gpu0.lease.lock"), "utf8"));
        observedExpiresAt = lockJson.expiresAt;
        return "ok";
      },
      { startupTimeoutMs, requestTimeoutMs, minFreeVramMib: 6500 }
    );
    const minExpectedTtl =
      before +
      Math.max(startupTimeoutMs, requestTimeoutMs) +
      20_000 +
      10_000 +
      vramDrainTimeoutMs +
      30_000;
    assert.ok(
      observedExpiresAt >= minExpectedTtl,
      `Expected withMagnitudeLease expiresAt >= ${minExpectedTtl}, got ${observedExpiresAt} (delta=${observedExpiresAt - before}ms)`
    );
    assert.equal(errOut.text(), "");

    let nanExpiresAt;
    const nanBefore = Date.now();
    await ttlMgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => {
        const lockJson = JSON.parse(fs.readFileSync(path.join(dir, "gpu0.lease.lock"), "utf8"));
        nanExpiresAt = lockJson.expiresAt;
        return "ok";
      },
      { startupTimeoutMs: NaN, requestTimeoutMs: NaN, minFreeVramMib: 6500 }
    );
    assert.equal(typeof nanExpiresAt, "number");
    assert.ok(
      Number.isFinite(nanExpiresAt) &&
        nanExpiresAt >= nanBefore + 150_000 + 20_000 + 10_000 + vramDrainTimeoutMs + 30_000,
      `Expected finite positive fallback expiresAt for NaN timeouts, got ${nanExpiresAt}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withMagnitudeLease surfaces incomplete VRAM drain instead of silently ignoring it", async () => {
  const dir = makeTempDir();
  try {
    // 1. When drainMagnitudeVram returns { drained: false }, surface warning on stderr and object result.
    const drainErrOut = captureStream();
    const drainMgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 25,
      stderr: drainErrOut.stream,
      execFileAsync: async () => ({ stdout: "" }),
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 512 }),
    });
    const objRes = await drainMgr.withMagnitudeLease(
      { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
      async () => ({ text: "ok" }),
      { minFreeVramMib: 6500 }
    );
    assert.equal(objRes.text, "ok");
    assert.equal(objRes.vram_drain_warning?.code, "VRAM_DRAIN_FAILED");
    assert.equal(objRes.vram_drain_warning?.drained, false);
    assert.equal(objRes.vram_drain_warning?.free_vram_mib, 512);
    assert.equal(objRes.vram_drain_warning?.min_free_vram_mib, 6500);
    assert.ok(objRes.vram_drain_warning?.attempts >= 1);
    assert.match(drainErrOut.text(), /VRAM_DRAIN_FAILED/);
    assert.match(drainErrOut.text(), /512/);
    assert.match(drainErrOut.text(), /6500/);
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);

    // 2. When fn() throws and drain also fails, preserve original error and attach warning.
    const throwErrOut = captureStream();
    const throwMgr = createLocalManager({
      env: { FUSION_CONFIG_DIR: dir },
      vramDrainPollMs: 1,
      vramDrainTimeoutMs: 25,
      stderr: throwErrOut.stream,
      execFileAsync: async () => ({ stdout: "" }),
      probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 256 }),
    });
    await assert.rejects(
      () =>
        throwMgr.withMagnitudeLease(
          { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
          async () => {
            throw new Error("boom");
          },
          { minFreeVramMib: 6500 }
        ),
      (err) => {
        assert.equal(err.message, "boom");
        assert.equal(err.vram_drain_warning?.code, "VRAM_DRAIN_FAILED");
        assert.equal(err.vram_drain_warning?.free_vram_mib, 256);
        return true;
      }
    );
    assert.match(throwErrOut.text(), /VRAM_DRAIN_FAILED/);
    assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);

    // 3. Extensible object with non-writable own vram_drain_warning must not throw or leak the lock,
    //    and stderr: null must suppress process.stderr fallback writes.
    const processStderrChunks = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      processStderrChunks.push(String(chunk));
      return true;
    };
    try {
      const roMgr = createLocalManager({
        env: { FUSION_CONFIG_DIR: dir },
        vramDrainPollMs: 1,
        vramDrainTimeoutMs: 25,
        stderr: null,
        execFileAsync: async () => ({ stdout: "" }),
        probeHardware: async () => ({ accelerator: "nvidia", free_vram_mib: 128 }),
      });
      const roTarget = { text: "ok" };
      Object.defineProperty(roTarget, "vram_drain_warning", {
        value: null,
        writable: false,
        enumerable: true,
        configurable: false,
      });
      const roRes = await roMgr.withMagnitudeLease(
        { id: "magnitude", backend: "magnitude", magnitude_exe: "magnitude" },
        async () => roTarget,
        { minFreeVramMib: 6500 }
      );
      assert.equal(roRes.text, "ok");
      assert.equal(roRes.vram_drain_warning, null);
      assert.equal(fs.existsSync(path.join(dir, "gpu0.lease.lock")), false);
      assert.equal(processStderrChunks.join(""), "");
    } finally {
      process.stderr.write = origWrite;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("routeAndExecute forwards vram_drain_warning on direct success and lastResult fallback", async () => {
  const warning = {
    code: "VRAM_DRAIN_FAILED",
    message: "drain failed",
    drained: false,
    free_vram_mib: 512,
    min_free_vram_mib: 6500,
    attempts: 1,
  };
  const magCandidate = {
    candidate_id: "mag-1",
    backend_id: "magnitude",
    provider: "magnitude",
    backend: "magnitude",
    base_url: "http://127.0.0.1:10100/v1",
    model: "mag-model",
    locality: "local",
    cost_tier: "free",
    tier: "fast",
    context_window: 32768,
    enabled: true,
    backendConfig: { id: "magnitude", backend: "magnitude", base_url: "http://127.0.0.1:10100/v1" },
  };
  const config = validateConfig({ active_preset: "local-only" }).config;
  const directRes = await routeAndExecute(
    { task: "Check warning", tier: "fast" },
    {
      config,
      candidates: [magCandidate],
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
      localManager: {
        withMagnitudeLease: async (_cfg, fn) => ({ ...(await fn()), vram_drain_warning: warning }),
      },
      deps: {
        callLlm: async (req) => ({
          ok: true,
          model: req.model,
          text: "ok",
          usage: { promptTokens: 1, completionTokens: 1 },
          estimatedCostUsd: 0,
          latencyMs: 1,
        }),
      },
    }
  );
  assert.deepEqual(directRes.vram_drain_warning, warning);

  const fallbackCandidate = {
    ...magCandidate,
    candidate_id: "mag-2",
    backend_id: "backup",
    provider: "llama-server",
    backend: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    model: "backup-model",
    backendConfig: { id: "backup", backend: "llama-server", base_url: "http://127.0.0.1:8080/v1" },
  };
  const fallbackRes = await routeAndExecute(
    {
      task: "Check lastResult warning",
      tier: "fast",
      escalate: true,
      shouldEscalate: (_res, _cand, idx) => ({ escalate: idx === 0, reason: "retry" }),
    },
    {
      config,
      candidates: [magCandidate, fallbackCandidate],
      hardware: { gpuVendor: "cpu-only", gpuCount: 0, gpus: [] },
      localManager: {
        withMagnitudeLease: async (_cfg, fn) => ({ ...(await fn()), vram_drain_warning: warning }),
      },
      deps: {
        callLlm: async (req) => {
          if (req.model === "backup-model") throw new Error("backup down");
          return {
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 1, completionTokens: 1 },
            estimatedCostUsd: 0,
            latencyMs: 1,
          };
        },
      },
    }
  );
  assert.deepEqual(fallbackRes.vram_drain_warning, warning);
});
