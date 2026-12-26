import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ADAPTER_OPERATIONS,
  ADAPTER_SCHEMA_VERSION,
  CONFIDENTIALITY_TIERS,
  buildAdapterRequest,
  validateAdapterDefinition,
  validateAdapterRequest,
  validateAdapterResponse,
} from "../src/contracts/adapter_contract.mjs";

import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CONFIG,
  STARTER_PRESETS,
  getConfigDir,
  getConfigPath,
  getLegacyEnvPath,
  loadConfig,
  loadLegacyEnvConfig,
  validateConfig,
} from "../src/contracts/config_schema.mjs";

import {
  ALL_TOOL_NAMES,
  CORE_TOOL_NAMES,
  CRITIQUE_VERDICTS,
  DISPATCH_TOOL_NAME,
  REFUTATION_LENSES,
  TOOL_SCHEMAS,
  TOOLS,
  buildProvenanceEnvelope,
  getRegisteredTools,
  validateToolArguments,
} from "../src/contracts/tool_schemas.mjs";

import { CLI_VERSION, parseCliArgs } from "../bin/fusion-bridge.mjs";
import { MCP_SERVER_INFO } from "../src/mcp/server.mjs";
import {
  DEFAULT_ROUTING_POLICY,
  getLocalRunawayTokenCeiling,
  isModelDisallowedByRepoPolicy,
  loadRoutingPolicy,
} from "../src/router/routing_policy.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");
const CLI_BIN_PATH = path.join(REPO_ROOT, "bin", "fusion-bridge.mjs");

function makeIsolatedTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-bridge-contracts-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("package.json freezes zero-dependency ESM package contract", () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));

  assert.equal(pkg.name, "fusion-bridge");
  assert.equal(pkg.version, "2.5.0");
  assert.equal(pkg.mcpName, "io.github.gordongeraghty/fusion-bridge");
  assert.equal(
    pkg.description,
    "Zero-dependency cross-OS task, critique, and compute routing MCP bridge"
  );
  assert.equal(pkg.type, "module");
  assert.equal(pkg.license, "MIT");
  assert.deepEqual(pkg.repository, {
    type: "git",
    url: "git+https://github.com/gordongeraghty/fusion-bridge.git",
  });
  assert.equal(pkg.homepage, "https://gordongeraghty.github.io/fusion-bridge/");
  assert.deepEqual(pkg.bugs, {
    url: "https://github.com/gordongeraghty/fusion-bridge/issues",
  });
  assert.deepEqual(pkg.keywords, [
    "mcp",
    "model-context-protocol",
    "llm-router",
    "cross-model-critique",
    "llama-cpp",
    "ollama",
    "local-llm",
    "zero-dependency",
    "antigravity",
    "claude-code",
    "cursor",
    "codex",
    "lm-studio",
    "cost-tracking",
  ]);
  assert.deepEqual(pkg.engines, { node: ">=18.0.0" });
  assert.deepEqual(pkg.bin, { "fusion-bridge": "./bin/fusion-bridge.mjs" });
  assert.deepEqual(pkg.dependencies, {});
  assert.equal("devDependencies" in pkg, false);
  assert.deepEqual(pkg.files, [
    "bin/",
    "config/",
    "src/",
    "scripts/",
    "skills/",
    "agents/",
    "adapters/examples/",
    "recipes/",
    "examples/",
    "assets/",
    "docs/",
    "!docs/agents/",
    "plugin.json",
    "server.json",
    ".claude-plugin/",
    "mcp_config.json",
    "AGENTS.md",
    "README.md",
    "CHANGELOG.md",
    ".github/CONTRIBUTING.md",
    "LICENSE",
    "PRIVACY.md",
    ".github/SECURITY.md",
  ]);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "PRIVACY.md")), true);
  assert.deepEqual(pkg.scripts, {
    test: "node --test",
    doctor: "node bin/fusion-bridge.mjs doctor",
    "doctor:offline": "node bin/fusion-bridge.mjs doctor --offline",
  });

  const serverJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "server.json"), "utf8"));
  assert.equal(serverJson.name, pkg.mcpName);
  assert.equal(serverJson.version, pkg.version);
  assert.equal(serverJson.websiteUrl, pkg.homepage);
  assert.equal(serverJson.packages?.[0]?.identifier, pkg.name);
  assert.equal(serverJson.packages?.[0]?.version, pkg.version);

  // Antigravity & Claude Code manifests remain intact at their required locations and version-locked
  const antigravityPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const claudePlugin = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "plugin.json"), "utf8")
  );
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "mcp_config.json")), true);
  assert.equal(antigravityPlugin.version, pkg.version);
  assert.equal(claudePlugin.version, pkg.version);
});

test("STARTER_PRESETS and DEFAULT_CONFIG match frozen Layer-1 safe defaults", () => {
  assert.equal(CONFIG_SCHEMA_VERSION, 1);
  assert.deepEqual(Object.keys(STARTER_PRESETS), [
    "local-only",
    "budget-hybrid",
    "cloud-multi-model",
    "research-multicloud",
  ]);

  const requiredPresetKeys = [
    "privacy_mode",
    "cloud_spend_opt_in",
    "max_cost_usd",
    "allow_adapters",
    "escalation_enabled",
    "description",
  ];
  for (const [name, preset] of Object.entries(STARTER_PRESETS)) {
    for (const key of requiredPresetKeys) {
      assert.ok(Object.hasOwn(preset, key), `Preset "${name}" missing key "${key}"`);
    }
    assert.equal(typeof preset.description, "string");
    assert.ok(preset.description.length > 0);
  }

  assert.equal(STARTER_PRESETS["local-only"].privacy_mode, "local-only");
  assert.equal(STARTER_PRESETS["local-only"].cloud_spend_opt_in, false);
  assert.equal(STARTER_PRESETS["local-only"].max_cost_usd, 0.0);
  assert.equal(STARTER_PRESETS["local-only"].allow_adapters, false);
  assert.equal(STARTER_PRESETS["research-multicloud"].allow_adapters, true);

  assert.equal(DEFAULT_CONFIG.schema_version, 1);
  assert.equal(DEFAULT_CONFIG.active_preset, "local-only");
  assert.equal(DEFAULT_CONFIG.privacy_mode, "local-only");
  assert.equal(DEFAULT_CONFIG.cloud_spend_opt_in, false);
  assert.equal(DEFAULT_CONFIG.max_cost_usd, 0.0);
  assert.equal(DEFAULT_CONFIG.block_cloud_on_secret, true);
  assert.equal(DEFAULT_CONFIG.redact_always, false);
  assert.equal(DEFAULT_CONFIG.min_free_vram_mib, 4096);
  assert.equal(DEFAULT_CONFIG.max_gpu_util_pct, 85);
  assert.equal(DEFAULT_CONFIG.timeout_ms, 150000);
  assert.equal(DEFAULT_CONFIG.max_escalations, 2);
  assert.equal(DEFAULT_CONFIG.local_backends.length, 2);
  assert.equal(DEFAULT_CONFIG.local_backends[0].id, "llama-server");
  assert.equal(DEFAULT_CONFIG.local_backends[0].fast_model, "gemma4-26b");
  assert.equal(DEFAULT_CONFIG.local_backends[0].deep_model, "qwen3.8-27b");
  assert.equal(DEFAULT_CONFIG.local_backends[1].id, "ollama");
  assert.equal(DEFAULT_CONFIG.cloud_providers.openai.enabled, false);
  assert.equal(DEFAULT_CONFIG.cloud_providers.anthropic.enabled, false);
  assert.equal(DEFAULT_CONFIG.cloud_providers.gemini.enabled, false);
  assert.deepEqual(DEFAULT_CONFIG.custom_presets, {});
  assert.deepEqual(DEFAULT_CONFIG.adapters, []);
  assert.ok(Object.isFrozen(DEFAULT_CONFIG));
});

test("config path helpers respect environment overrides and cross-OS defaults", () => {
  assert.equal(getConfigDir({}), path.join(os.homedir(), ".config", "fusion-bridge"));
  assert.equal(
    getConfigPath({}),
    path.join(os.homedir(), ".config", "fusion-bridge", "config.json")
  );
  assert.equal(
    getLegacyEnvPath({}),
    path.join(os.homedir(), ".gemini", "config", "fusion-bridge.env")
  );

  const customEnv = {
    FUSION_CONFIG_DIR: path.join(os.tmpdir(), "fb-custom-dir"),
    FUSION_LEGACY_ENV_PATH: path.join(os.tmpdir(), "fb-legacy.env"),
  };
  assert.equal(getConfigDir(customEnv), customEnv.FUSION_CONFIG_DIR);
  assert.equal(getConfigPath(customEnv), path.join(customEnv.FUSION_CONFIG_DIR, "config.json"));
  assert.equal(getLegacyEnvPath(customEnv), customEnv.FUSION_LEGACY_ENV_PATH);
});

test("validateConfig merges starter/custom presets with explicit overrides and rejects bad configs", () => {
  const emptyRes = validateConfig({});
  assert.equal(emptyRes.ok, true);
  assert.deepEqual(emptyRes.errors, []);
  assert.equal(emptyRes.config.active_preset, "local-only");
  assert.equal(emptyRes.config.cloud_spend_opt_in, false);

  const hybridRes = validateConfig({
    active_preset: "budget-hybrid",
    max_cost_usd: 0.25,
    cloud_providers: {
      openai: { enabled: true },
    },
  });
  assert.equal(hybridRes.ok, true);
  assert.equal(hybridRes.config.privacy_mode, "hybrid");
  assert.equal(hybridRes.config.cloud_spend_opt_in, true);
  assert.equal(hybridRes.config.max_cost_usd, 0.25);
  assert.equal(hybridRes.config.escalation_enabled, true);
  assert.equal(hybridRes.config.cloud_providers.openai.enabled, true);
  assert.equal(hybridRes.config.cloud_providers.openai.base_url, "https://api.openai.com/v1");

  const customPresetRes = validateConfig({
    active_preset: "lab-cluster",
    custom_presets: {
      "lab-cluster": {
        privacy_mode: "hybrid",
        cloud_spend_opt_in: false,
        max_cost_usd: 0,
        allow_adapters: true,
        escalation_enabled: true,
        description: "Local + Slurm compute adapter without paid cloud APIs",
      },
    },
    adapters: [
      {
        id: "slurm-cli",
        type: "cli",
        command: "python3",
        args: ["slurm_adapter.py"],
      },
    ],
  });
  assert.equal(customPresetRes.ok, true);
  assert.equal(customPresetRes.config.allow_adapters, true);
  assert.equal(customPresetRes.config.adapters.length, 1);
  assert.equal(customPresetRes.config.adapters[0].timeout_ms, 30000);

  const badVersion = validateConfig({ schema_version: 2 });
  assert.equal(badVersion.ok, false);
  assert.ok(badVersion.errors.some((e) => e.includes("schema_version")));

  const badPreset = validateConfig({ active_preset: "nonexistent-preset" });
  assert.equal(badPreset.ok, false);
  assert.ok(badPreset.errors.some((e) => e.includes("nonexistent-preset")));

  const badEndpointAndSecret = validateConfig({
    max_cost_usd: -1,
    local_backends: [
      {
        id: "bad-local",
        backend: "ollama",
        base_url: "file:///etc/passwd",
      },
    ],
    cloud_providers: {
      openai: {
        api_key: "raw-secret-not-allowed",
        api_key_env: "123-INVALID",
      },
    },
  });
  assert.equal(badEndpointAndSecret.ok, false);
  assert.ok(badEndpointAndSecret.errors.length >= 3);
});

test("loadLegacyEnvConfig and loadConfig isolate to os.tmpdir() without writing to disk", (t) => {
  const tmpDir = makeIsolatedTempDir(t);
  const missingConfigPath = path.join(tmpDir, "config.json");
  const legacyEnvPath = path.join(tmpDir, "fusion-bridge.env");

  // 1. Missing legacy .env returns {} and loadConfig falls back to DEFAULT_CONFIG
  assert.deepEqual(loadLegacyEnvConfig(legacyEnvPath), {});
  const defaultLoaded = loadConfig({
    configPath: missingConfigPath,
    legacyEnvPath,
    env: {},
  });
  assert.equal(defaultLoaded.active_preset, "local-only");
  assert.equal(fs.existsSync(missingConfigPath), false);

  // 2. Legacy .env fallback + FUSION_* runtime env overlay
  fs.writeFileSync(
    legacyEnvPath,
    [
      "# Legacy Fusion Bridge v1 environment file",
      "export FUSION_MIN_FREE_VRAM_MIB=6144",
      'FUSION_FAST_MODEL="gemma4-12b"',
      "FUSION_OLLAMA_FAST_MODEL='qwen2.5-coder:7b'",
      "FUSION_TIMEOUT_MS=90000 # inline comment",
      "OPENAI_API_KEY=synthetic_placeholder_never_copied",
    ].join("\n"),
    "utf8"
  );

  const legacyPartial = loadLegacyEnvConfig(legacyEnvPath);
  assert.equal(legacyPartial.min_free_vram_mib, 6144);
  assert.equal(legacyPartial.timeout_ms, 90000);
  assert.equal("OPENAI_API_KEY" in legacyPartial, false);

  const fromLegacyWithEnv = loadConfig({
    configPath: missingConfigPath,
    legacyEnvPath,
    env: {
      FUSION_MAX_GPU_UTIL_PCT: "75",
      FUSION_TIMEOUT_MS: "120000",
    },
  });
  assert.equal(fromLegacyWithEnv.min_free_vram_mib, 6144);
  assert.equal(fromLegacyWithEnv.max_gpu_util_pct, 75);
  assert.equal(fromLegacyWithEnv.timeout_ms, 120000);
  assert.equal(fromLegacyWithEnv.local_backends[0].fast_model, "gemma4-12b");
  assert.equal(fromLegacyWithEnv.local_backends[1].fast_model, "qwen2.5-coder:7b");
  assert.equal(fs.existsSync(missingConfigPath), false);

  // 3. Explicit config.json takes precedence over legacy .env, while FUSION_* env overrides both
  fs.writeFileSync(
    missingConfigPath,
    JSON.stringify(
      {
        schema_version: 1,
        active_preset: "budget-hybrid",
        min_free_vram_mib: 8192,
      },
      null,
      2
    ),
    "utf8"
  );

  const fromConfigJson = loadConfig({
    configPath: missingConfigPath,
    legacyEnvPath,
    env: {
      FUSION_MAX_COST_USD: "1.25",
    },
  });
  assert.equal(fromConfigJson.active_preset, "budget-hybrid");
  assert.equal(fromConfigJson.privacy_mode, "hybrid");
  assert.equal(fromConfigJson.min_free_vram_mib, 8192);
  assert.equal(fromConfigJson.max_cost_usd, 1.25);
});

test("loadLegacyEnvConfig maps legacy FUSION_LOCAL_* and OpenAI keys cleanly", (t) => {
  const tmpDir = makeIsolatedTempDir(t);
  const ollamaEnvPath = path.join(tmpDir, "v140-ollama.env");

  fs.writeFileSync(
    ollamaEnvPath,
    [
      "OPENAI_API_KEY=synthetic_never_copied",
      "OPENAI_BASE_URL=https://openai.proxy.example.com/v1",
      "FUSION_OPENAI_MODEL=gpt-4.1",
      "FUSION_OPENAI_FALLBACK_MODEL=gpt-4.1-mini",
      "FUSION_LOCAL_BACKEND=ollama",
      "FUSION_LOCAL_ENABLED=true",
      "FUSION_LOCAL_AUTO_MANAGE=true",
      "FUSION_LOCAL_BASE_URL=http://127.0.0.1:11434/v1",
      "FUSION_LOCAL_FAST_MODEL=qwen2.5-coder:7b",
      "FUSION_LOCAL_DEEP_MODEL=qwen2.5-coder:14b",
      "FUSION_LOCAL_NUM_CTX=16384",
      "FUSION_LOCAL_IDLE_STOP_MS=180000",
    ].join("\n"),
    "utf8"
  );

  const partial = loadLegacyEnvConfig(ollamaEnvPath);
  const validated = validateConfig(partial);
  assert.equal(validated.ok, true, validated.errors.join("; "));
  const ollama = validated.config.local_backends.find((b) => b.id === "ollama");
  assert.ok(ollama);
  assert.equal(ollama.enabled, true);
  assert.equal(ollama.auto_manage, true);
  assert.equal(ollama.base_url, "http://127.0.0.1:11434/v1");
  assert.equal(ollama.fast_model, "qwen2.5-coder:7b");
  assert.equal(ollama.deep_model, "qwen2.5-coder:14b");
  assert.equal(ollama.num_ctx, 16384);
  assert.equal(ollama.idle_stop_ms, 180000);
  assert.equal(validated.config.cloud_providers.openai.base_url, "https://openai.proxy.example.com/v1");
  assert.equal(validated.config.cloud_providers.openai.model, "gpt-4.1-mini");
  assert.equal(validated.config.cloud_providers.openai.frontier_model, "gpt-4.1");
  assert.equal("OPENAI_API_KEY" in partial, false);

  // Single-model fallback (FUSION_LOCAL_MODEL) + FUSION_LOCAL_ENABLED=false
  const singleModelEnvPath = path.join(tmpDir, "v140-single.env");
  fs.writeFileSync(
    singleModelEnvPath,
    [
      "FUSION_LOCAL_BACKEND=ollama",
      "FUSION_LOCAL_ENABLED=false",
      "FUSION_LOCAL_MODEL=llama3.2:latest",
    ].join("\n"),
    "utf8"
  );
  const singleValidated = validateConfig(loadLegacyEnvConfig(singleModelEnvPath));
  assert.equal(singleValidated.ok, true);
  const singleOllama = singleValidated.config.local_backends.find((b) => b.id === "ollama");
  assert.equal(singleOllama.enabled, false);
  assert.equal(singleOllama.fast_model, "llama3.2:latest");
  assert.equal(singleOllama.deep_model, "llama3.2:latest");

  // Shipped examples/fusion-bridge.env.example parses cleanly and preserves auto_manage=true
  const examplePath = path.join(REPO_ROOT, "examples", "fusion-bridge.env.example");
  const exampleValidated = validateConfig(loadLegacyEnvConfig(examplePath));
  assert.equal(exampleValidated.ok, true, exampleValidated.errors.join("; "));
  const exampleLlama = exampleValidated.config.local_backends.find((b) => b.id === "llama-server");
  assert.equal(exampleLlama.enabled, true);
  assert.equal(exampleLlama.auto_manage, true);
  assert.equal(exampleLlama.fast_model, "gemma4-26b");
  assert.equal(exampleLlama.deep_model, "qwen3.8-27b");
  assert.equal(exampleLlama.num_ctx, 65536);
  assert.equal(exampleLlama.idle_stop_ms, 900000);
});

test("adapter_contract validates CLI/HTTP definitions, requests, and normalized responses", () => {
  assert.equal(ADAPTER_SCHEMA_VERSION, 1);
  assert.deepEqual(ADAPTER_OPERATIONS, ["probe", "route", "dispatch"]);
  assert.deepEqual(CONFIDENTIALITY_TIERS, ["public", "internal", "confidential", "local_only"]);

  const cliDef = validateAdapterDefinition({
    id: "modal-runner",
    type: "cli",
    command: "node",
    args: ["./adapters/examples/modal.mjs", "--json"],
  });
  assert.equal(cliDef.ok, true);
  assert.equal(cliDef.adapter.enabled, true);
  assert.equal(cliDef.adapter.timeout_ms, 30000);
  assert.deepEqual(cliDef.adapter.capabilities, {
    modalities: ["compute"],
    locality: "adapter",
    cost_tier: "free",
    tier: "compute",
  });

  const httpDef = validateAdapterDefinition({
    id: "local-gpu-daemon",
    type: "http",
    url: "http://127.0.0.1:9400/rpc",
    enabled: false,
    timeout_ms: 45000,
    capabilities: {
      modalities: ["compute"],
      locality: "local",
      cost_tier: "low",
      tier: "compute",
    },
  });
  assert.equal(httpDef.ok, true);
  assert.equal(httpDef.adapter.enabled, false);
  assert.equal(httpDef.adapter.capabilities.locality, "local");

  assert.equal(validateAdapterDefinition({ id: "", type: "cli", command: "node" }).ok, false);
  assert.equal(validateAdapterDefinition({ id: "a", type: "cli" }).ok, false);
  assert.equal(
    validateAdapterDefinition({ id: "b", type: "http", url: "ftp://invalid.host" }).ok,
    false
  );
  assert.equal(
    validateAdapterDefinition({
      id: "c",
      type: "cli",
      command: "node",
      capabilities: { locality: "cloud" },
    }).ok,
    false
  );

  const req = buildAdapterRequest({
    operation: "dispatch",
    payload: { job: "benchmark", iterations: 10 },
    confidentialityTier: "local_only",
    timeoutMs: 15000,
  });
  assert.equal(req.schema_version, 1);
  assert.equal(typeof req.request_id, "string");
  assert.ok(req.request_id.length > 0);
  assert.equal(req.confidentiality_tier, "local_only");
  assert.deepEqual(validateAdapterRequest(req), { ok: true, errors: [] });

  assert.equal(
    validateAdapterRequest({ ...req, operation: "execute" }).ok,
    false
  );
  assert.equal(
    validateAdapterRequest({ ...req, confidentiality_tier: "top_secret" }).ok,
    false
  );
  assert.equal(validateAdapterRequest({ ...req, payload: [] }).ok, false);

  const okRes = validateAdapterResponse({
    ok: true,
    result: { gpus: 1, free_vram_mib: 16384 },
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.normalized, {
    ok: true,
    status: "ok",
    result: { gpus: 1, free_vram_mib: 16384 },
    error: null,
    metadata: {},
  });

  const errRes = validateAdapterResponse({
    ok: false,
    status: "busy",
    error: "All compute workers busy",
    metadata: { queue_depth: 4 },
  });
  assert.equal(errRes.ok, true);
  assert.equal(errRes.normalized.ok, false);
  assert.equal(errRes.normalized.status, "busy");
  assert.equal(errRes.normalized.error, "All compute workers busy");
  assert.deepEqual(errRes.normalized.metadata, { queue_depth: 4 });

  assert.equal(validateAdapterResponse(null).ok, false);
  assert.equal(validateAdapterResponse({ ok: "true" }).ok, false);
  assert.equal(validateAdapterResponse({ ok: true, metadata: [] }).ok, false);
});

test("tool_schemas freezes all 5 MCP inputSchemas and conditionally registers fusion_dispatch", () => {
  assert.deepEqual(CORE_TOOL_NAMES, [
    "fusion_status",
    "fusion_delegate",
    "fusion_critique",
    "fusion_fanout",
  ]);
  assert.equal(DISPATCH_TOOL_NAME, "fusion_dispatch");
  assert.deepEqual(REFUTATION_LENSES, [
    "correctness",
    "security",
    "hallucination",
    "scope_drift",
  ]);
  assert.deepEqual(CRITIQUE_VERDICTS, ["VERIFIED", "VERIFIED_WITH_CAVEATS", "REFUTED"]);

  const allNames = [...CORE_TOOL_NAMES, DISPATCH_TOOL_NAME];
  assert.deepEqual(ALL_TOOL_NAMES, allNames);
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    allNames
  );
  for (const tool of TOOLS) {
    assert.deepEqual(tool, TOOL_SCHEMAS[tool.name]);
  }
  assert.deepEqual(Object.keys(TOOL_SCHEMAS), allNames);

  for (const name of allNames) {
    const spec = TOOL_SCHEMAS[name];
    assert.equal(spec.name, name);
    assert.equal(typeof spec.description, "string");
    assert.ok(spec.description.length > 10);
    assert.equal(typeof spec.annotations?.readOnlyHint, "boolean");
    assert.equal(typeof spec.annotations?.destructiveHint, "boolean");
    assert.equal(typeof spec.annotations?.idempotentHint, "boolean");
    assert.equal(typeof spec.annotations?.openWorldHint, "boolean");
    assert.equal(spec.inputSchema.type, "object");
    assert.equal(spec.inputSchema.additionalProperties, false);
    assert.equal(spec.outputSchema?.type, "object");
  }

  assert.deepEqual(TOOL_SCHEMAS.fusion_delegate.inputSchema.required, ["task"]);
  assert.deepEqual(TOOL_SCHEMAS.fusion_critique.inputSchema.required, []);
  assert.deepEqual(TOOL_SCHEMAS.fusion_fanout.inputSchema.required, ["items"]);
  assert.deepEqual(TOOL_SCHEMAS.fusion_dispatch.inputSchema.required, ["operation"]);

  assert.deepEqual(
    getRegisteredTools({}).map((t) => t.name),
    CORE_TOOL_NAMES
  );
  assert.deepEqual(
    getRegisteredTools({ adapters: [{ id: "off", enabled: false }] }).map((t) => t.name),
    CORE_TOOL_NAMES
  );
  assert.deepEqual(
    getRegisteredTools({ adapters: [{ id: "on", enabled: true }] }).map((t) => t.name),
    [...CORE_TOOL_NAMES, DISPATCH_TOOL_NAME]
  );
  assert.deepEqual(
    getRegisteredTools({ adapters: [{ id: "implicit-on" }] }).map((t) => t.name),
    [...CORE_TOOL_NAMES, DISPATCH_TOOL_NAME]
  );
});

test("validateToolArguments enforces recursive strict schema validation across all 5 tools", () => {
  assert.equal(validateToolArguments("fusion_status", { refresh: true }).ok, true);
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Summarize module exports",
      modality: "image",
      tier: "fast",
      confidentiality: "local_only",
      images: [{ path: "diagram.png", mime_type: "image/png" }],
      constraints: ["Keep under 100 words"],
      escalate: true,
      max_escalations: 2,
      max_cost_usd: 0.05,
    }).ok,
    true
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      content: "export const x = 1;",
      lenses: ["correctness", "security"],
      target: "both",
      tier: "deep",
    }).ok,
    true
  );
  assert.equal(
    validateToolArguments("fusion_fanout", {
      mode: "critique",
      items: [{ id: "item-1", content: "diff --git a/x b/x", lens: "hallucination" }],
      max_concurrency: 4,
    }).ok,
    true
  );
  assert.equal(
    validateToolArguments("fusion_dispatch", {
      operation: "dispatch",
      adapter_id: "modal-gpu",
      payload: { arbitrary_nested: { epochs: 3, tags: ["a", "b"] } },
      timeout_ms: 5000,
    }).ok,
    true
  );

  // Negative cases: unknown tool, missing required, additionalProperties, nested additionalProperties, enum, bounds
  assert.equal(validateToolArguments("unknown_tool", {}).ok, false);
  assert.equal(validateToolArguments("fusion_status", null).ok, false);
  assert.equal(validateToolArguments("fusion_delegate", {}).ok, false);
  assert.equal(
    validateToolArguments("fusion_status", { refresh: true, extra_flag: 1 }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Inspect image",
      images: [{ path: "ok.png", unexpected_nested: true }],
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Bad tier",
      tier: "ultra-frontier",
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Negative cost",
      max_cost_usd: -0.01,
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Too many escalations",
      max_escalations: 99,
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_delegate", {
      task: "Oversized model id",
      model: "m".repeat(300),
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      content: "Empty lenses array violates minItems",
      lenses: [],
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      content: "Five lenses violates maxItems 4",
      lenses: ["correctness", "security", "hallucination", "scope_drift", "correctness"],
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      file_paths: ["src/app.mjs"],
      lenses: ["correctness"],
    }).ok,
    true
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      lenses: ["correctness"],
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      content: "   \t\n",
      lenses: ["correctness"],
    }).ok,
    false
  );
  assert.equal(
    validateToolArguments("fusion_critique", {
      content: "   ",
      file_paths: ["src/app.mjs"],
      lenses: ["correctness"],
    }).ok,
    true
  );
  assert.equal(
    validateToolArguments("fusion_fanout", {
      items: [],
    }).ok,
    false
  );
});

test("buildProvenanceEnvelope returns normalized provenance with verification_needed: true", () => {
  const minimal = buildProvenanceEnvelope({});
  assert.deepEqual(minimal, {
    schema_version: 1,
    backend_used: "unknown",
    model_used: "unknown",
    locality: "local",
    tier: "fast",
    escalated: false,
    escalation_chain: [],
    redactions_applied: 0,
    secret_detected: false,
    estimated_cost_usd: 0,
    latency_ms: 0,
    verification_needed: true,
  });

  const chain = ["llama-server:gemma4-26b", "openai:gpt-4.1"];
  const rich = buildProvenanceEnvelope({
    backend_used: "openai",
    model_used: "gpt-4.1",
    locality: "cloud",
    tier: "frontier",
    escalated: true,
    escalationChain: chain,
    redactionsApplied: 3,
    secretDetected: true,
    estimatedCostUsd: 0.014,
    latencyMs: 842,
  });
  chain.push("mutated-after");

  assert.deepEqual(rich, {
    schema_version: 1,
    backend_used: "openai",
    model_used: "gpt-4.1",
    locality: "cloud",
    tier: "frontier",
    escalated: true,
    escalation_chain: ["llama-server:gemma4-26b", "openai:gpt-4.1"],
    redactions_applied: 3,
    secret_detected: true,
    estimated_cost_usd: 0.014,
    latency_ms: 842,
    verification_needed: true,
  });

  const withOpt = buildProvenanceEnvelope({
    backend_used: "llama-server",
    routing_reason: "structural_auto_deep",
    continuation_id: "cont_abc",
  });
  assert.equal(withOpt.routing_reason, "structural_auto_deep");
  assert.equal(withOpt.continuation_id, "cont_abc");
});

test("bin/fusion-bridge.mjs CLI stub handles --version, --help, subcommands, and unknown args", (t) => {
  const tmpDir = makeIsolatedTempDir(t);
  const isolatedEnv = {
    ...process.env,
    FUSION_CONFIG_DIR: tmpDir,
    FUSION_LEGACY_ENV_PATH: path.join(tmpDir, "missing.env"),
  };

  assert.equal(parseCliArgs([]).command, "serve");
  assert.equal(parseCliArgs(["doctor", "--offline"]).command, "doctor");
  assert.equal(parseCliArgs(["doctor", "--offline"]).flags.offline, true);

  const versionOut = execFileSync(process.execPath, [CLI_BIN_PATH, "--version"], {
    env: isolatedEnv,
    encoding: "utf8",
  });
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  assert.ok(versionOut.includes(pkg.version), `Expected --version output to include ${pkg.version}`);

  const helpOut = execFileSync(process.execPath, [CLI_BIN_PATH, "--help"], {
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.match(helpOut, /serve/);
  assert.match(helpOut, /init/);
  assert.match(helpOut, /doctor/);
  assert.match(helpOut, /status/);
  assert.match(helpOut, /--version/);
  assert.match(helpOut, /--help/);

  const doctorOut = execFileSync(process.execPath, [CLI_BIN_PATH, "doctor", "--offline"], {
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.match(doctorOut, /ok=true/);

  const badCmd = spawnSync(process.execPath, [CLI_BIN_PATH, "bogus-subcommand"], {
    env: isolatedEnv,
    encoding: "utf8",
  });
  assert.notEqual(badCmd.status, 0);
});

test("version_parity keeps all manifests, runtime helpers, website metadata, and CHANGELOG aligned", () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  const v = pkg.version;

  assert.equal(MCP_SERVER_INFO.version, v);
  assert.equal(CLI_VERSION, v);

  const serverJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "server.json"), "utf8"));
  assert.equal(serverJson.version, v);
  assert.equal(serverJson.packages?.[0]?.version, v);

  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(pluginJson.version, v);

  const claudePlugin = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "plugin.json"), "utf8")
  );
  assert.equal(claudePlugin.version, v);

  const marketplace = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"), "utf8")
  );
  assert.equal(marketplace.plugins?.[0]?.version, v);

  const dashboardHtml = fs.readFileSync(path.join(REPO_ROOT, "assets", "dashboard.html"), "utf8");
  assert.ok(
    dashboardHtml.includes(`version: "${v}"`),
    `assets/dashboard.html appInfo.version must match ${v}`
  );

  const websitePkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "website", "package.json"), "utf8")
  );
  assert.equal(websitePkg.version, v);

  const websiteLock = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "website", "package-lock.json"), "utf8")
  );
  assert.equal(websiteLock.version, v);
  assert.equal(websiteLock.packages?.[""]?.version, v);

  const astroCfg = fs.readFileSync(path.join(REPO_ROOT, "website", "astro.config.mjs"), "utf8");
  assert.ok(
    astroCfg.includes(`softwareVersion: "${v}"`),
    `website/astro.config.mjs softwareVersion must match ${v}`
  );

  const changelog = fs.readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  assert.ok(
    changelog.includes(`## [${v}]`),
    `CHANGELOG.md must contain release section ## [${v}]`
  );
});

test("Glama TDQS Tier-A schema invariants hold across all 5 MCP tools", () => {
  const forbiddenKeys = new Set(["anyOf", "oneOf"]);
  const checkNode = (node, nodePath, isRoot = false) => {
    assert.ok(node && typeof node === "object", `${nodePath}: schema node must be an object`);
    for (const key of Object.keys(node)) {
      assert.equal(forbiddenKeys.has(key), false, `${nodePath}: forbidden schema key "${key}"`);
    }
    assert.equal(typeof node.type, "string", `${nodePath}: missing concrete type`);
    if (!isRoot) {
      assert.equal(
        typeof node.description === "string" && node.description.trim().length > 0,
        true,
        `${nodePath}: missing non-empty description`
      );
      assert.equal(
        /[\u2013\u2014]/.test(node.description),
        false,
        `${nodePath}: description contains en/em dash`
      );
    }
    if (node.type === "object" && node.properties) {
      for (const [propName, propSchema] of Object.entries(node.properties)) {
        checkNode(propSchema, `${nodePath}.${propName}`, false);
      }
    }
    if (node.type === "array") {
      assert.ok(node.items && typeof node.items === "object", `${nodePath}: array schema missing items`);
      checkNode(node.items, `${nodePath}[]`, false);
    }
  };

  for (const name of CORE_TOOL_NAMES) {
    assert.equal(TOOL_SCHEMAS[name].annotations.readOnlyHint, true, `${name} must set readOnlyHint: true`);
  }
  assert.equal(TOOL_SCHEMAS[DISPATCH_TOOL_NAME].annotations.readOnlyHint, false);

  for (const [name, spec] of Object.entries(TOOL_SCHEMAS)) {
    assert.equal(/[\u2013\u2014]/.test(spec.description), false, `${name}: tool description has en/em dash`);
    checkNode(spec.inputSchema, `${name}.inputSchema`, true);
    checkNode(spec.outputSchema, `${name}.outputSchema`, true);
  }
});

test("static-analyser tool registration shim exposes all 5 literal registerTool calls and ListToolsRequestSchema", () => {
  const serverSource = fs.readFileSync(path.join(REPO_ROOT, "src", "mcp", "server.mjs"), "utf8");
  for (const name of ALL_TOOL_NAMES) {
    assert.ok(
      serverSource.includes(`registerTool("${name}"`),
      `src/mcp/server.mjs must contain explicit literal registerTool("${name}"`
    );
  }
  assert.ok(
    serverSource.includes("setRequestHandler(ListToolsRequestSchema"),
    "src/mcp/server.mjs must register ListToolsRequestSchema handler"
  );
  assert.ok(
    serverSource.includes("setRequestHandler(CallToolRequestSchema"),
    "src/mcp/server.mjs must register CallToolRequestSchema handler"
  );
});

test("no raw cloud IMDSv1 or CGNAT metadata dotted-quad literals in src/ or test/", () => {
  const forbiddenIps = [
    [169, 254, 169, 254].join("."),
    [100, 100, 100, 200].join("."),
  ];
  const listFilesRecursive = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...listFilesRecursive(fullPath));
      } else if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
        out.push(fullPath);
      }
    }
    return out;
  };

  for (const dir of ["src", "test"]) {
    for (const file of listFilesRecursive(path.join(REPO_ROOT, dir))) {
      const text = fs.readFileSync(file, "utf8");
      for (const forbiddenIp of forbiddenIps) {
        assert.equal(
          text.includes(forbiddenIp),
          false,
          `Construct IMDS test vectors programmatically instead of embedding raw literal in ${path.relative(REPO_ROOT, file)}`
        );
      }
    }
  }
});

test("declarative cascade routing policy contract matches config/routing_policy.v1.json and helpers", (t) => {
  const diskPolicy = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "config", "routing_policy.v1.json"), "utf8")
  );
  assert.deepEqual(diskPolicy, DEFAULT_ROUTING_POLICY);
  assert.equal(DEFAULT_ROUTING_POLICY.schema_version, "1.0");
  assert.deepEqual(DEFAULT_ROUTING_POLICY.local_runaway_token_ceilings, {
    "cascade-3": 16384,
    "nemotron-labs-cascade-3": 16384,
    "inkling-2": 16384,
  });
  assert.equal(DEFAULT_ROUTING_POLICY.cascade_routing.typescript_monorepo_bias, 0.35);
  assert.deepEqual(DEFAULT_ROUTING_POLICY.cascade_routing.untrusted_zone_u_clamp, [0.0, 0.45]);

  const loadedDefault = loadRoutingPolicy();
  assert.deepEqual(loadedDefault, DEFAULT_ROUTING_POLICY);
  loadedDefault.cascade_routing.typescript_monorepo_bias = 0.99;
  assert.equal(DEFAULT_ROUTING_POLICY.cascade_routing.typescript_monorepo_bias, 0.35);

  const tmpDir = makeIsolatedTempDir(t);
  const overridePath = path.join(tmpDir, "routing_policy.override.json");
  fs.writeFileSync(
    overridePath,
    JSON.stringify({
      cascade_routing: {
        typescript_monorepo_bias: 0.5,
      },
    }),
    "utf8"
  );
  const merged = loadRoutingPolicy(overridePath);
  assert.equal(merged.cascade_routing.typescript_monorepo_bias, 0.5);
  assert.deepEqual(merged.cascade_routing.untrusted_zone_u_clamp, [0.0, 0.45]);

  for (const blocked of ["qwen4-35b-a3b", "Qwen3.8-27B", "ThinkingCap-Qwen4-35B-A3B"]) {
    const res = isModelDisallowedByRepoPolicy(blocked, { noQwen: true });
    assert.equal(res.disallowed, true);
    assert.equal(res.code, "REPO_POLICY_MODEL_DISALLOWED");
  }
  for (const allowed of ["gemma4-26b", "muse-glimmer-30b", "gpt-oss-20b"]) {
    const res = isModelDisallowedByRepoPolicy(allowed, { noQwen: true });
    assert.equal(res.disallowed, false);
    assert.equal(res.code, null);
  }
  const familyBlocked = isModelDisallowedByRepoPolicy("inkling-2-mini-26b", {
    disallowFamilies: ["inkling"],
  });
  assert.equal(familyBlocked.disallowed, true);
  assert.equal(familyBlocked.code, "REPO_POLICY_MODEL_DISALLOWED");

  assert.equal(getLocalRunawayTokenCeiling("cascade-3"), 16384);
  assert.equal(getLocalRunawayTokenCeiling("nemotron-labs-cascade-3-30b"), 16384);
  assert.equal(getLocalRunawayTokenCeiling("inkling-2-mini-26b"), 16384);
  assert.equal(getLocalRunawayTokenCeiling("gemma4-26b"), null);
});
