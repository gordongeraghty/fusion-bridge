import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CLI_VERSION, parseCliArgs, runCli } from "../bin/fusion-bridge.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { writeFileAtomicWithBackup } from "../src/cli/atomic_write.mjs";
import { runInit } from "../src/cli/init.mjs";
import { loadConfig, validateConfig } from "../src/contracts/config_schema.mjs";
import {
  UPDATE_CACHE_FILENAME,
  UPDATE_FAILURE_BACKOFF_MS,
  checkForUpdates,
  compareSemver,
  isUpdateCheckDisabled,
} from "../src/observability/update_check.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "fusion-bridge.mjs");

function makeTempDir(prefix = "fusion-bridge-cli-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCaptureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  return {
    stream,
    getText() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

function mockDiscoveryDeps() {
  return {
    probeHardware: async () => ({
      platform: "linux",
      arch: "x64",
      cpu_model: "Test CPU",
      cpu_cores: 8,
      total_ram_mib: 32768,
      free_ram_mib: 16384,
      accelerator: "nvidia",
      gpu_vendor: "nvidia",
      gpu_count: 1,
      gpus: [
        {
          index: 0,
          vendor: "nvidia",
          name: "Test GPU",
          total_vram_mib: 16384,
          free_vram_mib: 12288,
          utilization_pct: 5,
          unified_memory: false,
        },
      ],
      unified_memory: false,
      total_vram_mib: 16384,
      free_vram_mib: 12288,
      gpu_utilization_pct: 5,
    }),
    probeLocalEndpoints: async () => [
      {
        id: "ollama",
        backend: "ollama",
        base_url: "http://127.0.0.1:11434/v1",
        reachable: true,
        online: true,
        model_ids: ["qwen2.5-coder:7b"],
        models: [{ id: "qwen2.5-coder:7b", context_window: 32768 }],
        capabilities: { max_context_window: 32768 },
      },
    ],
  };
}

test("init --non-interactive --preset budget-hybrid writes valid schema_version 1 config without leaking secrets", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "nested", "config.json");
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();
    const fakeSecret = "sk-neverLeakThisSecretValue1234567890";

    const res = await runInit({
      nonInteractive: true,
      preset: "budget-hybrid",
      configPath,
      env: {
        FUSION_CONFIG_DIR: tmpDir,
        OPENAI_API_KEY: fakeSecret,
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
      deps: mockDiscoveryDeps(),
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(fs.existsSync(configPath), true);

    const rawText = fs.readFileSync(configPath, "utf8");
    const outText = stdout.getText();
    assert.equal(rawText.includes(fakeSecret), false, "Secret value must never be saved to config");
    assert.equal(outText.includes(fakeSecret), false, "Secret value must never be printed to stdout");
    assert.match(outText, /OPENAI_API_KEY/);

    const saved = JSON.parse(rawText);
    assert.equal(saved.schema_version, 1);
    assert.equal(saved.active_preset, "budget-hybrid");
    assert.equal(saved.privacy_mode, "hybrid");
    assert.equal(saved.cloud_spend_opt_in, true);
    assert.equal(saved.max_cost_usd, 0.5);
    assert.equal(saved.cloud_providers.openai.enabled, true);

    const ollamaBackend = saved.local_backends.find((b) => b.id === "ollama");
    assert.equal(ollamaBackend.fast_model, "qwen2.5-coder:7b");

    const validation = validateConfig(saved);
    assert.equal(validation.ok, true, validation.errors.join("; "));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("init preserves existing custom fields unless --overwrite is explicitly set", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "config.json");
    const initialConfig = {
      schema_version: 1,
      active_preset: "local-only",
      privacy_mode: "local-only",
      cloud_spend_opt_in: false,
      max_cost_usd: 0,
      min_free_vram_mib: 6144,
      custom_note: "keep-my-custom-field",
      custom_presets: {
        "team-custom": {
          privacy_mode: "hybrid",
          cloud_spend_opt_in: true,
          max_cost_usd: 1.25,
          allow_adapters: true,
          escalation_enabled: true,
          description: "Team preset",
        },
      },
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8088/v1",
          enabled: true,
          auto_manage: true,
          idle_stop_ms: 600000,
          num_ctx: 65536,
          fast_model: "my-pinned-fast-model",
          deep_model: "my-pinned-deep-model",
          llama_server_exe: "llama-server",
          llama_models_preset: "/custom/models.ini",
          llama_models_max: 2,
        },
      ],
      adapters: [
        {
          id: "my-gpu-cluster",
          type: "cli",
          command: "node",
          args: ["adapter.mjs"],
          enabled: true,
          timeout_ms: 30000,
          capabilities: {
            modalities: ["compute"],
            locality: "adapter",
            cost_tier: "low",
            tier: "compute",
          },
        },
      ],
    };
    fs.writeFileSync(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, "utf8");

    // Re-run init without --overwrite: custom fields MUST be preserved
    const preservedRes = await runInit({
      nonInteractive: true,
      preset: "budget-hybrid",
      configPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(preservedRes.ok, true);
    assert.equal(preservedRes.preservedCustomFields, true);

    const afterPreserve = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(afterPreserve.active_preset, "budget-hybrid");
    assert.equal(afterPreserve.min_free_vram_mib, 6144);
    assert.equal(afterPreserve.custom_note, "keep-my-custom-field");
    assert.ok(afterPreserve.custom_presets["team-custom"]);
    assert.equal(afterPreserve.adapters.length, 1);
    assert.equal(afterPreserve.adapters[0].id, "my-gpu-cluster");
    const llama = afterPreserve.local_backends.find((b) => b.id === "llama-server");
    assert.equal(llama.fast_model, "my-pinned-fast-model");
    assert.equal(llama.base_url, "http://127.0.0.1:8088/v1");

    // Verify loadConfig() accepts the merged config cleanly
    const loaded = loadConfig({ configPath, env: {} });
    assert.equal(loaded.active_preset, "budget-hybrid");
    assert.equal(loaded.adapters.length, 1);

    // Now re-run with --overwrite: custom fields are reset to preset defaults
    const overwriteRes = await runInit({
      nonInteractive: true,
      preset: "local-only",
      overwrite: true,
      configPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(overwriteRes.ok, true);
    assert.equal(overwriteRes.preservedCustomFields, false);

    const afterOverwrite = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(afterOverwrite.active_preset, "local-only");
    assert.equal(afterOverwrite.custom_note, undefined);
    assert.deepEqual(afterOverwrite.custom_presets, {});
    assert.deepEqual(afterOverwrite.adapters, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("interactive init prompts for preset, cloud opt-in, and optional custom adapter", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "interactive-config.json");
    const stdin = new PassThrough();
    const stdout = createCaptureStream();
    const stderr = createCaptureStream();

    // Answers: 1) preset=budget-hybrid, 2) cloud opt-in=y, 3) CLI adapter command
    stdin.end("budget-hybrid\ny\nnode custom-adapter.mjs --mode probe\n");

    const res = await runInit({
      nonInteractive: false,
      configPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      deps: mockDiscoveryDeps(),
    });

    assert.equal(res.ok, true, stderr.getText());
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(saved.active_preset, "budget-hybrid");
    assert.equal(saved.cloud_spend_opt_in, true);
    assert.equal(saved.allow_adapters, true);
    assert.equal(saved.adapters.length, 1);
    assert.equal(saved.adapters[0].type, "cli");
    assert.equal(saved.adapters[0].command, "node");
    assert.deepEqual(saved.adapters[0].args, ["custom-adapter.mjs", "--mode", "probe"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("doctor --offline exits 0 and verifies redaction, airlock, SSRF, critique parser, and skips live probes", async () => {
  const tmpDir = makeTempDir();
  try {
    const stdout = createCaptureStream();
    const res = await runDoctor({
      offline: true,
      json: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: stdout.stream,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);

    const report = JSON.parse(stdout.getText());
    assert.equal(report.ok, true);
    assert.equal(report.mode, "offline");
    assert.deepEqual(report.remediations, []);

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId["config-schema"].status, "pass");
    assert.equal(byId["secret-redaction"].status, "pass");
    assert.equal(byId["privacy-airlock"].status, "pass");
    assert.equal(byId["ssrf-redirect-guard"].status, "pass");
    assert.equal(byId["critique-json-parser"].status, "pass");
    assert.equal(byId["endpoints-and-adapters"].status, "skipped");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("doctor reports non-zero exit code and actionable remediation when safety checks or adapter probes fail", async () => {
  const tmpDir = makeTempDir();
  try {
    // 1. Simulated Layer-1 redaction + critique parser failure
    const failOut = createCaptureStream();
    const failRes = await runDoctor({
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: failOut.stream,
      deps: {
        redactSensitiveContent: (text) => ({
          text,
          redactionsApplied: 0,
          redactionTypes: [],
          secretDetected: false,
        }),
        parseCritiqueVerdict: () => ({ valid: true, parsed: { verdict: "VERIFIED", findings: [] } }),
      },
    });

    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);
    assert.ok(failRes.report.remediations.length >= 2);
    const text = failOut.getText();
    assert.match(text, /\[FAIL\] Layer-1 Synthetic Secret Redaction Trap/);
    assert.match(text, /\[FAIL\] Structured JSON Critique Parser/);
    assert.match(text, /Remediation:/);

    // 2. Online mode with failing adapter probe returns exit 1 with remediation
    const adapterOut = createCaptureStream();
    const adapterRes = await runDoctor({
      offline: false,
      json: true,
      config: {
        ...loadConfig({ env: { FUSION_CONFIG_DIR: tmpDir } }),
        active_preset: "research-multicloud",
        privacy_mode: "hybrid",
        allow_adapters: true,
        adapters: [
          {
            id: "broken-adapter",
            type: "cli",
            command: "node",
            args: ["missing.mjs"],
            enabled: true,
            timeout_ms: 2000,
            capabilities: { modalities: ["compute"], locality: "adapter", cost_tier: "low", tier: "compute" },
          },
        ],
      },
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: adapterOut.stream,
      deps: {
        ...mockDiscoveryDeps(),
        executeAdapter: async () => {
          throw new Error("Adapter process exited with code 1");
        },
      },
    });

    assert.equal(adapterRes.ok, false);
    assert.equal(adapterRes.exitCode, 1);
    const adapterReport = JSON.parse(adapterOut.getText());
    const epCheck = adapterReport.checks.find((c) => c.id === "endpoints-and-adapters");
    assert.equal(epCheck.status, "fail");
    assert.match(epCheck.details, /broken-adapter/);
    assert.ok(epCheck.remediation);

    // 3. Online mode with reachable local endpoint and passing adapter exits 0
    const onlineOk = await runDoctor({
      offline: false,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      deps: {
        ...mockDiscoveryDeps(),
        executeAdapter: async () => ({ ok: true, status: "ok", result: {} }),
      },
    });
    assert.equal(onlineOk.ok, true);
    assert.equal(onlineOk.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("doctor counts a cloud provider whose api_key_env has a non-standard name", async () => {
  const tmpDir = makeTempDir();
  try {
    const provider = (api_key_env) => ({ enabled: true, base_url: "https://cloud.example/v1", model: "m", api_key_env, cost_tier: "free" });
    const config = {
      ...loadConfig({ env: { FUSION_CONFIG_DIR: tmpDir } }),
      cloud_providers: { gemini: provider("GEMINI_FREE_API_KEY"), groq: provider("GROQ_API_KEY"), nvidia: provider("NVIDIA_API_KEY") },
    };
    const res = await runDoctor({
      config,
      env: { FUSION_CONFIG_DIR: tmpDir, GEMINI_FREE_API_KEY: "test-value", GROQ_API_KEY: "test-value", NVIDIA_API_KEY: "  " },
      stdout: createCaptureStream().stream,
      deps: { ...mockDiscoveryDeps(), executeAdapter: async () => ({ ok: true, status: "ok", result: {} }) },
    });
    const check = res.report.checks.find((c) => c.id === "endpoints-and-adapters");
    assert.match(check.details, /2 cloud provider\(s\) ready/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live doctor passes when enabled auto_manage llama-server backend has existing llama_models_preset on disk", async () => {
  const tmpDir = makeTempDir("fusion-doctor-automanage-");
  try {
    const presetPath = path.join(tmpDir, "models.ini");
    fs.writeFileSync(presetPath, "[gemma4-26b]\nmodel = /models/gemma4.gguf\n", "utf8");

    const baseConfig = loadConfig({ env: { FUSION_CONFIG_DIR: tmpDir } });
    const autoManagedConfig = {
      ...baseConfig,
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          enabled: true,
          auto_manage: true,
          idle_stop_ms: 900000,
          num_ctx: 65536,
          llama_server_exe: "llama-server",
          llama_models_preset: presetPath,
          llama_models_max: 1,
          fast_model: "gemma4-26b",
          deep_model: "qwen3.8-27b",
        },
      ],
    };

    const passOut = createCaptureStream();
    const passRes = await runDoctor({
      offline: false,
      json: true,
      config: autoManagedConfig,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: passOut.stream,
      deps: {
        probeHardware: mockDiscoveryDeps().probeHardware,
        probeLocalEndpoints: async () => [],
        detectCloudEnvKeys: () => ({}),
      },
    });

    assert.equal(passRes.ok, true);
    assert.equal(passRes.exitCode, 0);
    const passReport = JSON.parse(passOut.getText());
    const epPass = passReport.checks.find((c) => c.id === "endpoints-and-adapters");
    assert.equal(epPass.status, "pass");
    assert.equal(epPass.ok, true);
    assert.match(epPass.details, /1 auto-managed on-demand local backend\(s\) ready/);

    // Verify auto_manage: false with nothing reachable still fails
    const disabledAutoConfig = {
      ...autoManagedConfig,
      local_backends: [
        {
          ...autoManagedConfig.local_backends[0],
          auto_manage: false,
        },
      ],
    };
    const failRes = await runDoctor({
      offline: false,
      json: true,
      config: disabledAutoConfig,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      deps: {
        probeHardware: mockDiscoveryDeps().probeHardware,
        probeLocalEndpoints: async () => [],
        detectCloudEnvKeys: () => ({}),
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);
    const epFail = failRes.report.checks.find((c) => c.id === "endpoints-and-adapters");
    assert.equal(epFail.status, "fail");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("update_check strictly disables remote checks in local-only/offline modes and caches daily results", async () => {
  const tmpDir = makeTempDir();
  try {
    assert.equal(compareSemver("2.1.0", "2.0.0"), 1);
    assert.equal(compareSemver("2.0.0", "2.0.0"), 0);
    assert.equal(compareSemver("1.9.9", "2.0.0"), -1);
    assert.equal(compareSemver("2.0.0", "2.0.0-rc.1"), 1);

    let fetchCalls = 0;
    let lastRedirectMode = null;
    const mockFetch = async (_url, init) => {
      fetchCalls += 1;
      lastRedirectMode = init?.redirect;
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "2.3.0" }),
      };
    };

    // Suppressed when privacy_mode is local-only
    const rLocalPrivacy = await checkForUpdates({
      config: { privacy_mode: "local-only", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      env: {},
      fetchImpl: mockFetch,
    });
    assert.equal(rLocalPrivacy.skipped, true);
    assert.equal(rLocalPrivacy.checked, false);
    assert.equal(fetchCalls, 0);

    // Suppressed when active_preset is local-only
    const rLocalPreset = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "local-only" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      env: {},
      fetchImpl: mockFetch,
    });
    assert.equal(rLocalPreset.skipped, true);
    assert.equal(fetchCalls, 0);

    // Suppressed when offline=true
    const rOfflineFlag = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      offline: true,
      env: {},
      fetchImpl: mockFetch,
    });
    assert.equal(rOfflineFlag.skipped, true);
    assert.equal(fetchCalls, 0);

    // Suppressed when FUSION_OFFLINE=1
    assert.equal(
      isUpdateCheckDisabled({
        config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
        env: { FUSION_OFFLINE: "1" },
      }).disabled,
      true
    );
    const rEnvOffline = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      env: { FUSION_OFFLINE: "1" },
      fetchImpl: mockFetch,
    });
    assert.equal(rEnvOffline.skipped, true);
    assert.equal(fetchCalls, 0);

    // Enabled in hybrid mode: fetches once and caches for 24h
    const baseTime = 1_700_000_000_000;
    const firstCheck = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      env: {},
      now: baseTime,
      fetchImpl: mockFetch,
    });
    assert.equal(firstCheck.checked, true);
    assert.equal(firstCheck.cached, false);
    assert.equal(firstCheck.latest_version, "2.3.0");
    assert.equal(firstCheck.update_available, true);
    assert.match(firstCheck.notice, /2\.3\.0/);
    assert.match(firstCheck.notice, /@latest/);
    assert.equal(fetchCalls, 1);
    assert.equal(lastRedirectMode, "error");
    assert.equal(fs.existsSync(path.join(tmpDir, UPDATE_CACHE_FILENAME)), true);

    // Second call within 24h uses cache with zero network requests
    const cachedCheck = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: tmpDir,
      env: {},
      now: baseTime + 60 * 60 * 1000,
      fetchImpl: mockFetch,
    });
    assert.equal(cachedCheck.checked, true);
    assert.equal(cachedCheck.cached, true);
    assert.equal(cachedCheck.update_available, true);
    assert.equal(fetchCalls, 1);

    // After 24h TTL expires, fetches again
    const refreshedCheck = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.3.0",
      cacheDir: tmpDir,
      env: {},
      now: baseTime + 25 * 60 * 60 * 1000,
      fetchImpl: mockFetch,
    });
    assert.equal(refreshedCheck.checked, true);
    assert.equal(refreshedCheck.cached, false);
    assert.equal(refreshedCheck.update_available, false);
    assert.equal(refreshedCheck.notice, null);
    assert.equal(fetchCalls, 2);

    // Graceful failure on network error (never throws)
    const errorCheck = await checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir: path.join(tmpDir, "err-cache"),
      env: {},
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    assert.equal(errorCheck.checked, false);
    assert.equal(errorCheck.update_available, false);
    assert.match(errorCheck.reason, /ECONNREFUSED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const UPDATE_FAILURES = [
  ["an HTTP error", async () => ({ ok: false, status: 503, json: async () => ({}) }), /HTTP 503/],
  ["a reply with no version", async () => ({ ok: true, status: 200, json: async () => ({}) }), /valid version/],
  [
    "a thrown error",
    async () => {
      throw new Error("ECONNREFUSED");
    },
    /ECONNREFUSED/,
  ],
];

// Runs checks against one cache folder and counts the registry requests they make.
function makeUpdateChecker(cacheDir) {
  const checker = { requests: 0, reply: null };
  checker.check = (now, extra = {}) =>
    checkForUpdates({
      config: { privacy_mode: "hybrid", active_preset: "budget-hybrid" },
      currentVersion: "2.0.0",
      cacheDir,
      env: {},
      now,
      fetchImpl: async () => {
        checker.requests += 1;
        return checker.reply();
      },
      ...extra,
    });
  return checker;
}

const UPDATE_SUCCESS = async () => ({ ok: true, status: 200, json: async () => ({ version: "2.3.0" }) });

for (const [label, fail, reason] of UPDATE_FAILURES) {
  test(`update_check waits before it retries after ${label}`, async () => {
    const tmpDir = makeTempDir();
    try {
      const start = 1_700_000_000_000;
      const checker = makeUpdateChecker(tmpDir);
      checker.reply = fail;

      // Yesterday's success has expired, so the first check asks npm
      fs.writeFileSync(
        path.join(tmpDir, UPDATE_CACHE_FILENAME),
        JSON.stringify({
          package_name: "fusion-bridge",
          latest_version: "2.3.0",
          checked_at: start - 24 * 60 * 60 * 1000,
        })
      );
      const first = await checker.check(start);
      assert.equal(first.checked, false);
      assert.equal(first.cached, false);
      assert.match(first.reason, reason);

      // The docs promise 1 hour. A dashboard refresh in that time sends nothing more
      assert.equal(UPDATE_FAILURE_BACKOFF_MS, 60 * 60 * 1000);
      for (const wait of [10_000, UPDATE_FAILURE_BACKOFF_MS / 2, UPDATE_FAILURE_BACKOFF_MS - 1]) {
        const waiting = await checker.check(start + wait);
        assert.equal(waiting.checked, false);
        assert.equal(waiting.cached, true);
        assert.equal(waiting.skipped, false);
        assert.equal(waiting.update_available, false);
        assert.match(waiting.reason, /last update check failed/);
      }
      assert.equal(checker.requests, 1);

      // The next period allows one more request, and a second failure starts a new wait
      const second = start + UPDATE_FAILURE_BACKOFF_MS;
      await checker.check(second);
      await checker.check(second + UPDATE_FAILURE_BACKOFF_MS - 1);
      assert.equal(checker.requests, 2);

      // A later success is reported and kept for 24 hours
      checker.reply = UPDATE_SUCCESS;
      const third = second + UPDATE_FAILURE_BACKOFF_MS;
      const recovered = await checker.check(third);
      assert.equal(recovered.checked, true);
      assert.equal(recovered.cached, false);
      assert.equal(recovered.latest_version, "2.3.0");
      assert.equal(recovered.update_available, true);
      const kept = await checker.check(third + 24 * 60 * 60 * 1000 - 1);
      assert.equal(kept.cached, true);
      assert.equal(kept.update_available, true);
      assert.equal(checker.requests, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

test("update_check still waits between checks when the cache cannot be written", async () => {
  const tmpDir = makeTempDir();
  try {
    // A file where the cache folder should be makes every write fail
    const blocker = path.join(tmpDir, "not-a-folder");
    fs.writeFileSync(blocker, "");
    const start = 1_700_000_000_000;
    const checker = makeUpdateChecker(path.join(blocker, "cache"));

    checker.reply = UPDATE_FAILURES[0][1];
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await checker.check(start + i * 10_000)).checked, false);
    }
    assert.equal(checker.requests, 1);

    checker.reply = UPDATE_SUCCESS;
    const later = start + UPDATE_FAILURE_BACKOFF_MS;
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await checker.check(later + i * 10_000)).latest_version, "2.3.0");
    }
    assert.equal(checker.requests, 2);

    // Once the folder can be written again, the saved file takes over from memory
    fs.rmSync(blocker);
    const nextDay = later + 24 * 60 * 60 * 1000;
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await checker.check(nextDay + i * 10_000)).latest_version, "2.3.0");
    }
    assert.equal(checker.requests, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("update_check keeps a success that another check saved while this one was failing", async () => {
  const tmpDir = makeTempDir();
  try {
    const start = 1_700_000_000_000;
    const other = makeUpdateChecker(tmpDir);
    other.reply = UPDATE_SUCCESS;
    const checker = makeUpdateChecker(tmpDir);
    checker.reply = async () => {
      await other.check(start + 10);
      return { ok: false, status: 503, json: async () => ({}) };
    };

    // An older success has expired, so both checks ask npm
    await other.check(start - 24 * 60 * 60 * 1000);
    assert.equal((await checker.check(start)).checked, false);

    const next = await checker.check(start + 10_000);
    assert.equal(next.checked, true);
    assert.equal(next.latest_version, "2.3.0");
    assert.equal(checker.requests, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("update_check sends nothing in local-only or offline mode after a failure", async () => {
  const tmpDir = makeTempDir();
  try {
    const start = 1_700_000_000_000;
    const checker = makeUpdateChecker(tmpDir);
    checker.reply = UPDATE_FAILURES[0][1];
    await checker.check(start);

    const later = start + UPDATE_FAILURE_BACKOFF_MS;
    for (const blocked of [
      { config: { privacy_mode: "local-only", active_preset: "budget-hybrid" } },
      { offline: true },
      { env: { FUSION_OFFLINE: "1" } },
    ]) {
      assert.equal((await checker.check(later, blocked)).skipped, true);
    }
    assert.equal(checker.requests, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bin/fusion-bridge.mjs CLI handles --version, --help, status, doctor, init, unknown args, and stdio serve", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "config.json");
    const env = {
      ...process.env,
      FUSION_CONFIG_DIR: tmpDir,
      FUSION_CONFIG_PATH: configPath,
      FUSION_OFFLINE: "1",
    };

    // parseCliArgs unit assertions
    const parsed = parseCliArgs([
      "init",
      "--non-interactive",
      "--preset",
      "budget-hybrid",
      "--config=/tmp/c.json",
    ]);
    assert.equal(parsed.command, "init");
    assert.equal(parsed.flags.nonInteractive, true);
    assert.equal(parsed.flags.preset, "budget-hybrid");
    assert.equal(parsed.flags.configPath, "/tmp/c.json");

    // --version
    const ver = spawnSync(process.execPath, [CLI_BIN, "--version"], { encoding: "utf8", env });
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), `fusion-bridge ${CLI_VERSION}`);

    // --help
    const help = spawnSync(process.execPath, [CLI_BIN, "--help"], { encoding: "utf8", env });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Commands:/);
    assert.match(help.stdout, /--non-interactive/);

    // init --non-interactive --preset budget-hybrid --offline --config <tmp>
    const initRun = spawnSync(
      process.execPath,
      [CLI_BIN, "init", "--non-interactive", "--preset", "budget-hybrid", "--offline", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(initRun.status, 0, initRun.stderr);
    assert.equal(fs.existsSync(configPath), true);

    // status --offline --json
    const statusJson = spawnSync(
      process.execPath,
      [CLI_BIN, "status", "--offline", "--json", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(statusJson.status, 0, statusJson.stderr);
    const parsedStatus = JSON.parse(statusJson.stdout);
    assert.equal(parsedStatus.active_preset, "budget-hybrid");
    assert.equal(parsedStatus.version, CLI_VERSION);
    assert.equal(parsedStatus.update_check.skipped, true);

    // status --offline (text)
    const statusText = spawnSync(
      process.execPath,
      [CLI_BIN, "status", "--offline", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(statusText.status, 0, statusText.stderr);
    assert.match(statusText.stdout, /preset=budget-hybrid/);

    // doctor --offline & doctor --offline --json
    const docText = spawnSync(
      process.execPath,
      [CLI_BIN, "doctor", "--offline", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(docText.status, 0, docText.stderr);
    assert.match(docText.stdout, /ok=true/);

    const docJson = spawnSync(
      process.execPath,
      [CLI_BIN, "doctor", "--offline", "--json", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(docJson.status, 0, docJson.stderr);
    assert.equal(JSON.parse(docJson.stdout).ok, true);

    // Unknown command and unknown flag return exit 1
    const badCmd = spawnSync(process.execPath, [CLI_BIN, "bogus-cmd"], { encoding: "utf8", env });
    assert.equal(badCmd.status, 1);
    assert.match(badCmd.stderr, /Unknown command/);

    const badFlag = spawnSync(process.execPath, [CLI_BIN, "--not-a-flag"], { encoding: "utf8", env });
    assert.equal(badFlag.status, 1);
    assert.match(badFlag.stderr, /Unknown option/);

    // serve (default) speaks clean JSON-RPC over stdio with zero stdout noise
    const serveRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, "serve", "--config", configPath], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => {
        out += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        err += d.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, out, err }));

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`
      );
      child.stdin.end();
    });

    assert.equal(serveRes.code, 0, serveRes.err);
    const lines = serveRes.out
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[0].result.serverInfo.name, "fusion-bridge");
    assert.equal(lines[1].id, 2);
    assert.ok(Array.isArray(lines[1].result.tools));
    assert.equal(lines[1].result.tools.length, 4);

    // In-process runCli missing value check
    const errStream = createCaptureStream();
    const missingCode = await runCli(["init", "--preset"], {
      stderr: errStream.stream,
      env,
    });
    assert.equal(missingCode, 1);
    assert.match(errStream.getText(), /Missing value for option/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GitHub Actions CI and release workflows enforce cross-OS matrix, offline doctor, provenance publish, and trigger discipline", () => {
  const ciPath = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
  const releasePath = path.join(REPO_ROOT, ".github", "workflows", "release.yml");

  assert.equal(fs.existsSync(ciPath), true);
  assert.equal(fs.existsSync(releasePath), true);

  const ciYml = fs.readFileSync(ciPath, "utf8");
  assert.match(ciYml, /ubuntu-latest/);
  assert.match(ciYml, /macos-26-intel/);
  assert.match(ciYml, /windows-latest/);
  assert.match(ciYml, /18/);
  assert.match(ciYml, /22/);
  assert.match(ciYml, /node --test test\/\*\.test\.mjs/);
  assert.match(ciYml, /node bin\/fusion-bridge\.mjs doctor --offline/);
  assert.match(ciYml, /concurrency:/);

  const releaseYml = fs.readFileSync(releasePath, "utf8");
  assert.match(releaseYml, /tags:/);
  assert.match(releaseYml, /v\*/);
  assert.match(releaseYml, /id-token:\s*write/);
  assert.match(releaseYml, /node --test test\/\*\.test\.mjs/);
  assert.match(releaseYml, /node bin\/fusion-bridge\.mjs doctor --offline/);
  assert.match(releaseYml, /npm publish --provenance --access public/);
  assert.match(releaseYml, /mcp-publisher"?\s+login github-oidc/);
  assert.match(releaseYml, /mcp-publisher"?\s+publish/);
});

test("fusion-bridge stats CLI reports --session, --days, and --json savings and model usage", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-cli-stats-"));
  try {
    const env = {
      ...process.env,
      FUSION_CONFIG_DIR: tmpDir,
      FUSION_LEGACY_ENV_PATH: path.join(tmpDir, "missing.env"),
    };
    const ledgerPath = path.join(tmpDir, "ledger.jsonl");
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 20 * 86_400_000).toISOString();
    fs.writeFileSync(
      ledgerPath,
      [
        JSON.stringify({
          ts: oldIso,
          session_id: "sess_old",
          tool: "fusion_delegate",
          backend_id: "ollama",
          model: "qwen2.5-coder:14b",
          locality: "local",
          tier: "fast",
          ok: true,
          prompt_tokens: 10_000,
          completion_tokens: 1_000,
          estimated_cost_usd: 0,
          estimated_savings_usd: 0.045,
        }),
        JSON.stringify({
          ts: nowIso,
          session_id: "sess_latest",
          tool: "fusion_critique",
          backend_id: "llama-server",
          model: "qwen3.8-27b",
          locality: "local",
          tier: "deep",
          ok: true,
          prompt_tokens: 100_000,
          completion_tokens: 10_000,
          offloaded_file_bytes: 40_000,
          estimated_cost_usd: 0,
          estimated_savings_usd: 0.45,
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const helpRes = spawnSync(process.execPath, [CLI_BIN, "--help"], { encoding: "utf8", env });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /\bstats\b/);

    const sessJson = spawnSync(
      process.execPath,
      [CLI_BIN, "stats", "--session", "--json"],
      { encoding: "utf8", env }
    );
    assert.equal(sessJson.status, 0, sessJson.stderr);
    const parsedSess = JSON.parse(sessJson.stdout);
    assert.equal(parsedSess.scope, "session");
    assert.equal(parsedSess.total_calls, 1);
    assert.equal(parsedSess.total_estimated_savings_usd, 0.45);
    assert.equal(parsedSess.by_model[0].model, "qwen3.8-27b");

    const daysText = spawnSync(
      process.execPath,
      [CLI_BIN, "stats", "--days", "7"],
      { encoding: "utf8", env }
    );
    assert.equal(daysText.status, 0, daysText.stderr);
    assert.match(daysText.stdout, /Estimated Saved:\s+\$0\.45/);
    assert.match(daysText.stdout, /qwen3\.8-27b/);
    assert.equal(daysText.stdout.includes("qwen2.5-coder"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fusion-bridge status --offline --refresh skips both HTTP and CLI adapter probes (CWE-693 #18)", () => {
  const tmpDir = makeTempDir("fusion-cli-status-offline-");
  try {
    const configPath = path.join(tmpDir, "config.json");
    const sentinelPath = path.join(tmpDir, "cli-adapter-ran.txt");
    const cfg = validateConfig({
      active_preset: "research-multicloud",
      allow_adapters: true,
      adapters: [
        {
          id: "remote-http",
          type: "http",
          url: "https://compute.example.com/adapter",
          enabled: true,
        },
        {
          id: "local-cli",
          type: "cli",
          command: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "ran");`,
          ],
          enabled: true,
        },
      ],
    }).config;
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");

    const env = { ...process.env, FUSION_CONFIG_DIR: tmpDir, FUSION_CONFIG_PATH: configPath };
    const statusRes = spawnSync(
      process.execPath,
      [CLI_BIN, "status", "--offline", "--refresh", "--json", "--config", configPath],
      { encoding: "utf8", env }
    );
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const parsed = JSON.parse(statusRes.stdout);
    assert.equal(parsed.update_check.skipped, true);
    assert.equal(parsed.adapters.length, 2);
    for (const adapter of parsed.adapters) {
      assert.equal(adapter.probed?.ok, false);
      assert.equal(adapter.probed?.skipped, true);
    }
    assert.equal(fs.existsSync(sentinelPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("init honors dryRun without --host, creates .bak only on overwrite via atomic write, and guards non-TTY stdin", async () => {
  const tmpDir = makeTempDir("fusion-cli-atomic-dryrun-");
  try {
    // (a) dryRun without --host writes no file, no parent directory, and no .bak
    const dryConfigPath = path.join(tmpDir, "uncreated", "config.json");
    const dryOut = createCaptureStream();
    const dryRes = await runInit({
      nonInteractive: true,
      dryRun: true,
      preset: "budget-hybrid",
      json: true,
      configPath: dryConfigPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: dryOut.stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.wrote, false);
    assert.equal(fs.existsSync(dryConfigPath), false);
    assert.equal(fs.existsSync(path.dirname(dryConfigPath)), false);
    assert.equal(fs.existsSync(`${dryConfigPath}.bak`), false);
    const dryJson = JSON.parse(dryOut.getText());
    assert.equal(dryJson.dry_run, true);
    assert.equal(dryJson.wrote, false);
    assert.equal(dryJson.config.active_preset, "budget-hybrid");

    // (b) writeFileAtomicWithBackup creates .bak only when target already exists and cleans temp files on failure
    const atomicPath = path.join(tmpDir, "atomic.json");
    const firstWrite = writeFileAtomicWithBackup(atomicPath, '{"v":1}\n');
    assert.equal(firstWrite.backupPath, null);
    assert.equal(fs.readFileSync(atomicPath, "utf8"), '{"v":1}\n');
    assert.equal(fs.existsSync(`${atomicPath}.bak`), false);

    if (process.platform !== "win32") {
      fs.chmodSync(atomicPath, 0o600);
    }
    const secondWrite = writeFileAtomicWithBackup(atomicPath, '{"v":2}\n');
    assert.equal(secondWrite.backupPath, `${atomicPath}.bak`);
    assert.equal(fs.readFileSync(atomicPath, "utf8"), '{"v":2}\n');
    assert.equal(fs.readFileSync(`${atomicPath}.bak`, "utf8"), '{"v":1}\n');
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(atomicPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(`${atomicPath}.bak`).mode & 0o777, 0o600);
    }

    const failingFs = {
      mkdirSync: fs.mkdirSync.bind(fs),
      lstatSync: fs.lstatSync.bind(fs),
      readFileSync: fs.readFileSync.bind(fs),
      writeFileSync: fs.writeFileSync.bind(fs),
      chmodSync: fs.chmodSync.bind(fs),
      unlinkSync: fs.unlinkSync.bind(fs),
      renameSync: () => {
        throw new Error("simulated rename failure");
      },
    };
    assert.throws(
      () => writeFileAtomicWithBackup(atomicPath, '{"v":3}\n', { fsImpl: failingFs }),
      /simulated rename failure/
    );
    assert.equal(fs.readFileSync(atomicPath, "utf8"), '{"v":2}\n');
    assert.equal(fs.readFileSync(`${atomicPath}.bak`, "utf8"), '{"v":1}\n');
    const leftovers = fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);

    // runInit creates .bak on update, not on fresh create, and does not create .bak on dryRun update
    const initCfgPath = path.join(tmpDir, "init-cfg.json");
    const initFirst = await runInit({
      yes: true,
      preset: "local-only",
      configPath: initCfgPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(initFirst.ok, true);
    assert.equal(fs.existsSync(`${initCfgPath}.bak`), false);
    const firstCfgText = fs.readFileSync(initCfgPath, "utf8");

    const initDryUpdate = await runInit({
      yes: true,
      dryRun: true,
      preset: "budget-hybrid",
      configPath: initCfgPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(initDryUpdate.ok, true);
    assert.equal(fs.readFileSync(initCfgPath, "utf8"), firstCfgText);
    assert.equal(fs.existsSync(`${initCfgPath}.bak`), false);

    const initSecond = await runInit({
      yes: true,
      preset: "budget-hybrid",
      configPath: initCfgPath,
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(initSecond.ok, true);
    assert.equal(fs.existsSync(`${initCfgPath}.bak`), true);
    assert.equal(fs.readFileSync(`${initCfgPath}.bak`, "utf8"), firstCfgText);

    // (c) Non-TTY guard fails fast without blocking when neither nonInteractive nor yes is set
    const openNonTty = new PassThrough();
    const nonTtyErr = createCaptureStream();
    const guardRes = await runInit({
      nonInteractive: false,
      configPath: path.join(tmpDir, "never-created.json"),
      offline: true,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdin: openNonTty,
      stdout: createCaptureStream().stream,
      stderr: nonTtyErr.stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(guardRes.ok, false);
    assert.equal(guardRes.exitCode, 1);
    assert.match(nonTtyErr.getText(), /--non-interactive|--yes/);
    assert.equal(fs.existsSync(path.join(tmpDir, "never-created.json")), false);

    const cliNonTty = spawnSync(
      process.execPath,
      [CLI_BIN, "init", "--offline", "--config", path.join(tmpDir, "cli-non-tty.json")],
      {
        encoding: "utf8",
        input: "",
        timeout: 5000,
        env: { ...process.env, FUSION_CONFIG_DIR: tmpDir, FUSION_OFFLINE: "1" },
      }
    );
    assert.equal(cliNonTty.status, 1);
    assert.match(cliNonTty.stderr, /--non-interactive|--yes/);
    assert.equal(fs.existsSync(path.join(tmpDir, "cli-non-tty.json")), false);

    const cliDryRun = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "init",
        "--non-interactive",
        "--dry-run",
        "--preset",
        "budget-hybrid",
        "--offline",
        "--config",
        path.join(tmpDir, "cli-dry-run.json"),
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: { ...process.env, FUSION_CONFIG_DIR: tmpDir, FUSION_OFFLINE: "1" },
      }
    );
    assert.equal(cliDryRun.status, 0, cliDryRun.stderr);
    assert.match(cliDryRun.stdout, /Dry run/);
    assert.equal(fs.existsSync(path.join(tmpDir, "cli-dry-run.json")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("writeFileAtomicWithBackup rolls back backup state and leaves zero .tmp files on failed target rename", () => {
  const tmpDir = makeTempDir("fusion-cli-atomic-rollback-");
  try {
    const makeTargetFailFs = () => ({
      mkdirSync: fs.mkdirSync.bind(fs),
      lstatSync: fs.lstatSync.bind(fs),
      readFileSync: fs.readFileSync.bind(fs),
      writeFileSync: fs.writeFileSync.bind(fs),
      chmodSync: fs.chmodSync.bind(fs),
      unlinkSync: fs.unlinkSync.bind(fs),
      renameSync: (src, dst) => {
        if (path.resolve(dst) === targetPath) {
          throw new Error("simulated target rename failure");
        }
        return fs.renameSync(src, dst);
      },
    });

    // Case 1: no prior .bak existed -> newly created .bak is removed on target rename failure
    const targetPath = path.join(tmpDir, "target.json");
    const backupPath = `${targetPath}.bak`;
    fs.writeFileSync(targetPath, '{"v":1}\n', "utf8");
    assert.equal(fs.existsSync(backupPath), false);

    assert.throws(
      () => writeFileAtomicWithBackup(targetPath, '{"v":2}\n', { fsImpl: makeTargetFailFs() }),
      /simulated target rename failure/
    );
    assert.equal(fs.readFileSync(targetPath, "utf8"), '{"v":1}\n');
    assert.equal(fs.existsSync(backupPath), false);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );

    // Case 2: prior .bak existed -> prior .bak content (and mode on POSIX) is restored on target rename failure
    fs.writeFileSync(backupPath, '{"v":0}\n', "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(targetPath, 0o640);
      fs.chmodSync(backupPath, 0o600);
    }

    assert.throws(
      () => writeFileAtomicWithBackup(targetPath, '{"v":3}\n', { fsImpl: makeTargetFailFs() }),
      /simulated target rename failure/
    );
    assert.equal(fs.readFileSync(targetPath, "utf8"), '{"v":1}\n');
    assert.equal(fs.readFileSync(backupPath, "utf8"), '{"v":0}\n');
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );

    // Case 3: write failure after creating temp file cleans up temp files without altering target or .bak
    let writeCalls = 0;
    const writeFailFs = {
      mkdirSync: fs.mkdirSync.bind(fs),
      lstatSync: fs.lstatSync.bind(fs),
      readFileSync: fs.readFileSync.bind(fs),
      chmodSync: fs.chmodSync.bind(fs),
      unlinkSync: fs.unlinkSync.bind(fs),
      renameSync: fs.renameSync.bind(fs),
      writeFileSync: (filePath, data, opts) => {
        writeCalls += 1;
        fs.writeFileSync(filePath, data, opts);
        if (writeCalls === 2) {
          throw new Error("simulated backup temp write failure");
        }
      },
    };
    assert.throws(
      () => writeFileAtomicWithBackup(targetPath, '{"v":4}\n', { fsImpl: writeFailFs }),
      /simulated backup temp write failure/
    );
    assert.equal(fs.readFileSync(targetPath, "utf8"), '{"v":1}\n');
    assert.equal(fs.readFileSync(backupPath, "utf8"), '{"v":0}\n');
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("writeFileAtomicWithBackup rejects symlink target and symlink .bak without following links", (t) => {
  const tmpDir = makeTempDir("fusion-cli-atomic-symlink-");
  try {
    const sentinel = path.join(tmpDir, "sentinel.json");
    const linkTarget = path.join(tmpDir, "link-target.json");
    fs.writeFileSync(sentinel, '{"secret":true}\n', "utf8");

    try {
      fs.symlinkSync(sentinel, linkTarget, "file");
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EACCES")) {
        t.skip(`symlink creation not permitted on this host (${err.code})`);
        return;
      }
      throw err;
    }

    assert.throws(
      () => writeFileAtomicWithBackup(linkTarget, '{"overwrite":true}\n'),
      /symbolic link/i
    );
    assert.equal(fs.readFileSync(sentinel, "utf8"), '{"secret":true}\n');
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );

    const missingTarget = path.join(tmpDir, "missing-dest.json");
    const danglingLink = path.join(tmpDir, "dangling-link.json");
    fs.symlinkSync(missingTarget, danglingLink, "file");
    assert.throws(
      () => writeFileAtomicWithBackup(danglingLink, '{"overwrite":true}\n'),
      /symbolic link/i
    );
    assert.equal(fs.existsSync(missingTarget), false);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );

    const realTarget = path.join(tmpDir, "real-config.json");
    const symlinkBackup = `${realTarget}.bak`;
    fs.writeFileSync(realTarget, '{"v":1}\n', "utf8");
    fs.symlinkSync(sentinel, symlinkBackup, "file");

    assert.throws(
      () => writeFileAtomicWithBackup(realTarget, '{"v":2}\n'),
      /symbolic link/i
    );
    assert.equal(fs.readFileSync(realTarget, "utf8"), '{"v":1}\n');
    assert.equal(fs.readFileSync(sentinel, "utf8"), '{"secret":true}\n');
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((name) => name.endsWith(".tmp")),
      []
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("init --json emits structured { ok: false, error } envelopes on early failures", async () => {
  const tmpDir = makeTempDir("fusion-init-json-errors-");
  try {
    const configPath = path.join(tmpDir, "config.json");

    // 1. Non-TTY stdin without --yes / --non-interactive
    const nonTtyIn = new PassThrough();
    nonTtyIn.isTTY = false;
    const nonTtyOut = createCaptureStream();
    const nonTtyErr = createCaptureStream();
    const nonTtyCode = await runCli(["init", "--json", "--config", configPath], {
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdin: nonTtyIn,
      stdout: nonTtyOut.stream,
      stderr: nonTtyErr.stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(nonTtyCode, 1);
    assert.equal(nonTtyErr.getText(), "");
    const nonTtyPayload = JSON.parse(nonTtyOut.getText());
    assert.equal(nonTtyPayload.ok, false);
    assert.match(nonTtyPayload.error, /--non-interactive|--yes/);

    // 2. Unknown flag with --json
    const badFlagOut = createCaptureStream();
    const badFlagErr = createCaptureStream();
    const badFlagCode = await runCli(["init", "--not-a-flag", "--json"], {
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: badFlagOut.stream,
      stderr: badFlagErr.stream,
    });
    assert.equal(badFlagCode, 1);
    assert.equal(badFlagErr.getText(), "");
    const badFlagPayload = JSON.parse(badFlagOut.getText());
    assert.equal(badFlagPayload.ok, false);
    assert.match(badFlagPayload.error, /Unknown option/);

    // 3. Unknown preset with --json
    const badPresetOut = createCaptureStream();
    const badPresetErr = createCaptureStream();
    const badPresetRes = await runInit({
      nonInteractive: true,
      preset: "no-such-preset",
      json: true,
      offline: true,
      configPath,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: badPresetOut.stream,
      stderr: badPresetErr.stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(badPresetRes.ok, false);
    assert.equal(badPresetRes.exitCode, 1);
    assert.equal(badPresetErr.getText(), "");
    const badPresetPayload = JSON.parse(badPresetOut.getText());
    assert.equal(badPresetPayload.ok, false);
    assert.match(badPresetPayload.error, /Unknown preset/);

    // 4. Invalid existing config without --overwrite with --json
    fs.writeFileSync(configPath, "{broken json", "utf8");
    const badCfgOut = createCaptureStream();
    const badCfgErr = createCaptureStream();
    const badCfgRes = await runInit({
      nonInteractive: true,
      json: true,
      offline: true,
      configPath,
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: badCfgOut.stream,
      stderr: badCfgErr.stream,
      deps: mockDiscoveryDeps(),
    });
    assert.equal(badCfgRes.ok, false);
    assert.equal(badCfgRes.exitCode, 1);
    assert.equal(badCfgErr.getText(), "");
    const badCfgPayload = JSON.parse(badCfgOut.getText());
    assert.equal(badCfgPayload.ok, false);
    assert.match(badCfgPayload.error, /Failed to parse existing config/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
