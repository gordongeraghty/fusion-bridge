import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { parseCliArgs, runCli } from "../bin/fusion-bridge.mjs";
import { DEFAULT_CONFIG, ROUTING_ROLES, validateConfig } from "../src/contracts/config_schema.mjs";
import {
  SERVICE_BRICKS,
  applyServiceBrickToggle,
  getServiceBrick,
  listServiceBricks,
  resolveEnabledServices,
} from "../src/contracts/service_catalog.mjs";
import {
  buildEscalationPlan,
  resolveRolePreference,
  routeAndExecute,
} from "../src/router/capability_router.mjs";

function makeTempDir(prefix = "fusion-bridge-bricks-test-") {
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

test("SERVICE_BRICKS is frozen, secret-free, and exposes deterministic lookup helpers", () => {
  assert.ok(Object.isFrozen(SERVICE_BRICKS));
  assert.equal(listServiceBricks().length, 11);
  const magnitudeBrick = getServiceBrick("magnitude");
  assert.ok(magnitudeBrick);
  assert.equal(magnitudeBrick.base_url, "http://127.0.0.1:10100/inference/v1");
  assert.equal(magnitudeBrick.health_url, "http://127.0.0.1:10100/health");
  assert.equal(magnitudeBrick.billing_isolation, "airgapped");
  assert.equal(magnitudeBrick.cost_tier, "free");
  assert.equal(magnitudeBrick.enabled, false);
  assert.equal(magnitudeBrick.max_input_tokens, 30000);
  assert.deepEqual(ROUTING_ROLES, ["fast", "deep", "critique", "fallback"]);

  const freeOpenRouter = getServiceBrick("openrouter-free");
  assert.ok(freeOpenRouter);
  assert.equal(freeOpenRouter.public_only, true);
  assert.equal(freeOpenRouter.cost_tier, "free");
  assert.equal(freeOpenRouter.billing_isolation, "free_logged");
  assert.equal(getServiceBrick("nonexistent-brick"), null);

  for (const brick of SERVICE_BRICKS) {
    assert.equal("api_key" in brick, false, `Brick ${brick.id} must never embed api_key`);
    if (brick.kind === "cloud" && brick.cost_tier === "free") {
      assert.equal(brick.public_only, true, `Free brick ${brick.id} must enforce public_only: true`);
    }
  }
});

test("paid SERVICE_BRICKS use the same models as the config defaults", () => {
  for (const id of ["openai", "anthropic", "gemini"]) {
    const brick = getServiceBrick(id);
    const defaults = DEFAULT_CONFIG.cloud_providers[id];
    assert.ok(brick.model && brick.frontier_model, `Brick ${id} must name both models`);
    assert.equal(brick.model, defaults.model);
    assert.equal(brick.frontier_model, defaults.frontier_model);
  }
});

test("resolveEnabledServices reports boolean env presence without leaking values", () => {
  const secretVal = ["sk-or-v1", "syntheticDoNotLeak0123456789"].join("-");
  const services = resolveEnabledServices(DEFAULT_CONFIG, {
    endpoints: [{ id: "llama-server", reachable: true, model_ids: ["gemma4-26b", "qwen3.8-27b"] }],
    env: { OPENROUTER_API_KEY: secretVal, NVIDIA_API_KEY: "   " },
  });
  const llama = services.find((s) => s.id === "llama-server");
  const orFree = services.find((s) => s.id === "openrouter-free");
  const nv = services.find((s) => s.id === "nvidia-nim");

  assert.equal(llama.enabled, true);
  assert.equal(llama.reachable, true);
  assert.equal(llama.ready, true);
  assert.equal(orFree.key_present, true);
  assert.equal(orFree.ready, false);
  assert.equal(nv.key_present, false);
  assert.equal(JSON.stringify(services).includes(secretVal), false);
});

test("applyServiceBrickToggle enforces billing-tier isolation, public_only lock, and $0.00 spend cap", () => {
  const unknown = applyServiceBrickToggle(DEFAULT_CONFIG, ["does-not-exist"]);
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors[0], /Unknown service brick/);

  const empty = applyServiceBrickToggle(DEFAULT_CONFIG, []);
  assert.equal(empty.ok, false);

  // Enabling free cloud without --allow-cloud keeps local-only and emits warning
  const freeNoAllow = applyServiceBrickToggle(DEFAULT_CONFIG, ["openrouter-free"], {
    enable: true,
    allowCloud: false,
  });
  assert.equal(freeNoAllow.ok, true);
  assert.equal(freeNoAllow.config.privacy_mode, "local-only");
  assert.equal(freeNoAllow.config.cloud_providers.openrouter.public_only, true);
  assert.equal(freeNoAllow.config.cloud_providers.openrouter.cost_tier, "free");
  assert.equal(freeNoAllow.config.cloud_spend_opt_in, false);
  assert.equal(freeNoAllow.config.max_cost_usd, 0);
  assert.ok(freeNoAllow.warnings.some((w) => /--allow-cloud/.test(w)));

  // Enabling free cloud with --allow-cloud switches to hybrid while locking spend at $0.00
  const freeAllow = applyServiceBrickToggle(DEFAULT_CONFIG, ["groq-free", "nvidia-nim"], {
    enable: true,
    allowCloud: true,
  });
  assert.equal(freeAllow.ok, true);
  assert.equal(freeAllow.config.privacy_mode, "hybrid");
  assert.equal(freeAllow.config.cloud_providers.groq.public_only, true);
  assert.equal(freeAllow.config.cloud_providers.nvidia.public_only, true);
  assert.equal(freeAllow.config.cloud_spend_opt_in, false);
  assert.equal(freeAllow.config.max_cost_usd, 0);

  // Enabling paid cloud without --opt-in-spend keeps spend locked
  const paidNoSpend = applyServiceBrickToggle(DEFAULT_CONFIG, ["openai"], {
    enable: true,
    allowCloud: true,
    optInSpend: false,
  });
  assert.equal(paidNoSpend.ok, true);
  assert.equal(paidNoSpend.config.cloud_spend_opt_in, false);
  assert.equal(paidNoSpend.config.max_cost_usd, 0);
  assert.ok(paidNoSpend.warnings.some((w) => /--opt-in-spend/.test(w)));

  // Enabling paid cloud WITH --opt-in-spend unlocks opt-in and cap
  const paidOptIn = applyServiceBrickToggle(DEFAULT_CONFIG, ["openai"], {
    enable: true,
    allowCloud: true,
    optInSpend: true,
    maxCostUsd: 0.75,
  });
  assert.equal(paidOptIn.ok, true);
  assert.equal(paidOptIn.config.cloud_spend_opt_in, true);
  assert.equal(paidOptIn.config.max_cost_usd, 0.75);

  // Disabling the last paid cloud brick automatically re-locks spend to $0.00
  const afterDisablePaid = applyServiceBrickToggle(paidOptIn.config, ["openai"], {
    enable: false,
  });
  assert.equal(afterDisablePaid.ok, true);
  assert.equal(afterDisablePaid.config.cloud_spend_opt_in, false);
  assert.equal(afterDisablePaid.config.max_cost_usd, 0);
});

test("enabling or disabling a service keeps its data-retention settings", () => {
  const toggle = (id, key, entry, enable) => {
    const result = applyServiceBrickToggle({ cloud_providers: { [key]: entry } }, [id], {
      enable,
      allowCloud: true,
    });
    assert.deepEqual(result.errors, []);
    return result.config.cloud_providers[key];
  };

  const freeRouter = {
    base_url: "https://openrouter.ai/api/v1",
    api_key_env: "OPENROUTER_API_KEY",
    model: "openrouter/free",
    frontier_model: "",
    cost_tier: "free",
  };

  for (const enable of [true, false]) {
    // public_only is not set here, so it has to follow the data_retention mark.
    const logged = toggle("gemini", "gemini", { data_retention: "trains_or_logs" }, enable);
    assert.equal(logged.enabled, enable);
    assert.equal(logged.data_retention, "trains_or_logs");
    assert.equal(logged.public_only, true);

    const noTraining = toggle("openai", "openai", { data_retention: "no_training" }, enable);
    assert.equal(noTraining.data_retention, "no_training");
    assert.equal(noTraining.public_only, false);

    const locked = toggle(
      "openai",
      "openai",
      { data_retention: "zdr", public_only: true },
      enable
    );
    assert.equal(locked.data_retention, "zdr");
    assert.equal(locked.public_only, true);

    // Free services keep their marks but stay locked to public requests.
    const router = toggle(
      "openrouter-free",
      "openrouter",
      { ...freeRouter, data_retention: "zdr", enforce_zdr: true },
      enable
    );
    assert.equal(router.data_retention, "zdr");
    assert.equal(router.enforce_zdr, true);
    if (enable) assert.equal(router.public_only, true);

    // A free tier is public only until the user marks it, even on a paid service.
    const freeTier = toggle("gemini", "gemini", { cost_tier: "free" }, enable);
    assert.equal(freeTier.public_only, true);

    // The service's own rules win over old values, and other settings stay.
    const relocked = toggle(
      "openrouter-free",
      "openrouter",
      {
        ...freeRouter,
        enabled: !enable,
        public_only: false,
        context_window: 1000,
        frontier_context_window: 2000,
      },
      enable
    );
    assert.equal(relocked.enabled, enable);
    assert.equal(relocked.public_only, enable);
    assert.equal(relocked.context_window, 1000);
    assert.equal(relocked.frontier_context_window, 2000);
  }
});

test("a free service never relabels a paid entry as free", () => {
  const ids = { "openrouter-free": "openrouter", "groq-free": "groq", "nvidia-nim": "nvidia" };
  for (const [id, key] of Object.entries(ids)) {
    const paid = {
      enabled: false,
      base_url: getServiceBrick(id).base_url,
      api_key_env: getServiceBrick(id).api_key_env,
      model: "vendor/paid-model",
      frontier_model: "",
      cost_tier: "low",
    };
    const toggle = (entry, enable) =>
      applyServiceBrickToggle({ cloud_providers: { [key]: entry } }, [id], {
        enable,
        allowCloud: true,
      });

    const refused = toggle(paid, true);
    assert.equal(refused.ok, false);
    assert.equal(refused.config, null);
    assert.match(refused.errors.join(" "), new RegExp(`cloud_providers\\.${key}.*vendor/paid-model`));

    // No cost_tier means "low", and a free entry can still have a paid frontier model.
    const { cost_tier: _tier, ...unlabelled } = paid;
    assert.equal(toggle(unlabelled, true).ok, false);
    const paidFrontier = {
      ...paid,
      cost_tier: "free",
      frontier_model: "vendor/paid-frontier",
      frontier_cost_tier: "frontier",
    };
    assert.match(toggle(paidFrontier, true).errors.join(" "), /vendor\/paid-frontier/);
    assert.equal(toggle({ ...paidFrontier, frontier_cost_tier: "low" }, true).ok, false);
    assert.equal(toggle({ ...paid, cost_tier: "frontier" }, true).ok, false);
    assert.equal(toggle({ frontier_model: "vendor/paid-frontier" }, true).ok, false);

    // A free entry's unlabelled frontier model is free too, as in validateConfig.
    const { frontier_cost_tier: _frontierTier, ...freeFrontier } = paidFrontier;
    assert.equal(toggle(freeFrontier, true).ok, true);

    // Disabling changes nothing but enabled.
    for (const entry of [paid, paidFrontier]) {
      const before = validateConfig({ cloud_providers: { [key]: { ...entry, enabled: true } } });
      const after = toggle({ ...entry, enabled: true }, false);
      assert.deepEqual(after.config.cloud_providers[key], {
        ...before.config.cloud_providers[key],
        enabled: false,
      });
    }

    const free = toggle({ ...paid, cost_tier: " Free " }, true);
    assert.deepEqual(free.errors, []);
    assert.equal(free.config.cloud_providers[key].cost_tier, "free");
    assert.equal(free.config.cloud_providers[key].public_only, true);
  }
});

test("toggling several services handles each one, or changes nothing", () => {
  const on = applyServiceBrickToggle({}, ["groq-free", "nvidia-nim"], { allowCloud: true });
  const off = applyServiceBrickToggle(on.config, ["groq-free", "nvidia-nim"], { enable: false });
  assert.equal(off.config.cloud_providers.groq.enabled, false);
  assert.equal(off.config.cloud_providers.nvidia.enabled, false);
  assert.deepEqual(
    off.changed.map((c) => [c.id, c.enabled]),
    [
      ["groq-free", false],
      ["nvidia-nim", false],
    ]
  );

  // Disabling a service that was never set up does not add an entry for it.
  const never = applyServiceBrickToggle({}, ["groq-free"], { enable: false });
  assert.deepEqual(never.errors, []);
  assert.equal(never.config.cloud_providers.groq, undefined);

  const paidRouter = { openrouter: { model: "vendor/paid-model", cost_tier: "low" } };
  const refused = applyServiceBrickToggle(
    { cloud_providers: paidRouter },
    ["groq-free", "openrouter-free"],
    { allowCloud: true }
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.config, null);
  assert.deepEqual(refused.changed, []);
});

test("validateConfig supports optional roles on schema_version 1 with strict validation", () => {
  const withoutRoles = validateConfig({});
  assert.equal(withoutRoles.ok, true);
  assert.equal("roles" in withoutRoles.config, false);

  const valid = validateConfig({
    roles: {
      fast: { backend_id: "llama-server", model: "gemma4-26b" },
      critique: { backend_id: "llama-server", model: "qwen3.8-27b" },
      fallback: { backend_id: "ollama" },
    },
  });
  assert.equal(valid.ok, true, valid.errors.join("; "));
  assert.deepEqual(valid.config.roles, {
    fast: { backend_id: "llama-server", model: "gemma4-26b" },
    critique: { backend_id: "llama-server", model: "qwen3.8-27b" },
    fallback: { backend_id: "ollama" },
  });

  const invalid = validateConfig({
    roles: {
      unknown_role: { backend_id: "ollama" },
      fast: { extra: true },
      deep: {},
    },
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => /unknown_role/.test(e)));
  assert.ok(invalid.errors.some((e) => /extra/.test(e)));
  assert.ok(invalid.errors.some((e) => /roles\.deep/.test(e)));
});

test("capability_router honors roles strictly after Layer-1 gates and explicit pins win", async () => {
  const roleRes = resolveRolePreference({
    toolName: "fusion_critique",
    effectiveTier: "deep",
    roles: {
      fast: { backend_id: "ollama", model: "qwen2.5-coder:7b" },
      critique: { backend_id: "llama-server", model: "qwen3.8-27b" },
      fallback: { backend_id: "ollama" },
    },
  });
  assert.equal(roleRes.roleName, "critique");
  assert.deepEqual(roleRes.roleBinding, { backend_id: "llama-server", model: "qwen3.8-27b" });
  assert.deepEqual(roleRes.fallbackBinding, { backend_id: "ollama" });

  const candidates = [
    {
      candidate_id: "ollama:fast",
      backend_id: "ollama",
      provider: "ollama",
      base_url: "http://127.0.0.1:11434/v1",
      model: "qwen2.5-coder:7b",
      locality: "local",
      cost_tier: "free",
      tier: "fast",
      modalities: ["text"],
      context_window: 32768,
      reachable: true,
    },
    {
      candidate_id: "llama-server:fast",
      backend_id: "llama-server",
      provider: "llama-server",
      base_url: "http://127.0.0.1:8080/v1",
      model: "gemma4-26b",
      locality: "local",
      cost_tier: "free",
      tier: "fast",
      modalities: ["text"],
      context_window: 65536,
      reachable: true,
    },
    {
      candidate_id: "openrouter:deep",
      backend_id: "openrouter",
      provider: "openrouter",
      base_url: "https://openrouter.ai/api/v1",
      model: "openrouter/free",
      locality: "cloud",
      cost_tier: "free",
      public_only: true,
      tier: "deep",
      modalities: ["text"],
      context_window: 128000,
      reachable: true,
    },
  ];

  // Pure plan promotion
  const plan = buildEscalationPlan(candidates.slice(0, 2), "fast", {
    escalate: true,
    roleBinding: { backend_id: "llama-server", model: "gemma4-26b" },
    fallbackBinding: { backend_id: "ollama" },
  });
  assert.equal(plan[0].backend_id, "llama-server");
  assert.equal(plan[1].backend_id, "ollama");

  const hw = {
    platform: "linux",
    accelerator: "nvidia",
    gpu_count: 1,
    total_vram_mib: 12288,
    free_vram_mib: 10000,
    total_ram_mib: 32768,
    free_ram_mib: 20000,
    power_source: "ac",
  };

  // Pinning a public_only free cloud brick in roles MUST NOT bypass Layer-1 airlock for internal code
  let selectedBackend = null;
  const routedInternal = await routeAndExecute(
    {
      toolName: "fusion_critique",
      task: "review",
      content: "const x = 1;",
      tier: "deep",
      confidentiality: "internal",
    },
    {
      config: {
        ...DEFAULT_CONFIG,
        privacy_mode: "hybrid",
        roles: {
          critique: { backend_id: "openrouter", model: "openrouter/free" },
        },
      },
      candidates,
      hardware: hw,
      env: {},
      deps: {
        callLlm: async (req) => {
          selectedBackend = req.backend_id || req.provider;
          return {
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 10, completionTokens: 5 },
            estimatedCostUsd: 0,
            latencyMs: 5,
          };
        },
      },
    }
  );
  assert.notEqual(routedInternal.backend_used, "openrouter");
  assert.ok(selectedBackend);

  // Explicit backend_id overrides config.roles
  const routedExplicit = await routeAndExecute(
    {
      toolName: "fusion_delegate",
      task: "summarize",
      content: "hello",
      tier: "fast",
      backendId: "ollama",
      confidentiality: "local_only",
    },
    {
      config: {
        ...DEFAULT_CONFIG,
        roles: {
          fast: { backend_id: "llama-server", model: "gemma4-26b" },
        },
      },
      candidates,
      hardware: hw,
      env: {},
      deps: {
        callLlm: async (req) => ({
          ok: true,
          model: req.model,
          text: "ok",
          usage: { promptTokens: 5, completionTokens: 5 },
          estimatedCostUsd: 0,
          latencyMs: 5,
        }),
      },
    }
  );
  assert.equal(routedExplicit.backend_used, "ollama");
});

test("fusion-bridge services CLI supports list, enable, disable, --dry-run, and atomic backup", async () => {
  const parsed = parseCliArgs([
    "services",
    "enable",
    "ollama,openrouter-free",
    "--allow-cloud",
    "--max-cost-usd",
    "0.5",
    "--dry-run",
    "--json",
  ]);
  assert.equal(parsed.command, "services");
  assert.deepEqual(parsed.positionals, ["services", "enable", "ollama,openrouter-free"]);
  assert.equal(parsed.flags.allowCloud, true);
  assert.equal(parsed.flags.maxCostUsd, 0.5);
  assert.equal(parsed.flags.dryRun, true);
  assert.equal(parsed.flags.json, true);

  const tmpDir = makeTempDir();
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    const listOut = createCaptureStream();
    const listCode = await runCli(["services", "list", "--offline", "--json", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir, FUSION_OFFLINE: "1" },
      stdout: listOut.stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(listCode, 0);
    const listPayload = JSON.parse(listOut.getText());
    assert.equal(listPayload.ok, true);
    assert.equal(listPayload.services.length, 11);

    const dryOut = createCaptureStream();
    const dryCode = await runCli(
      ["services", "enable", "openrouter-free", "--allow-cloud", "--dry-run", "--json", "--config", cfgPath],
      {
        env: { FUSION_CONFIG_DIR: tmpDir },
        stdout: dryOut.stream,
        stderr: createCaptureStream().stream,
      }
    );
    assert.equal(dryCode, 0);
    const dryPayload = JSON.parse(dryOut.getText());
    assert.equal(dryPayload.dry_run, true);
    assert.equal(dryPayload.wrote, false);
    assert.equal(dryPayload.privacy_mode, "hybrid");
    assert.equal(dryPayload.max_cost_usd, 0);
    assert.equal(fs.existsSync(cfgPath), false);

    // Real write then disable -> creates .bak on second write
    const enCode = await runCli(["services", "enable", "ollama", "--json", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: createCaptureStream().stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(enCode, 0);
    assert.equal(fs.existsSync(cfgPath), true);
    assert.equal(fs.existsSync(`${cfgPath}.bak`), false);

    const disOut = createCaptureStream();
    const disCode = await runCli(["services", "disable", "ollama", "--json", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: disOut.stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(disCode, 0);
    assert.equal(fs.existsSync(`${cfgPath}.bak`), true);
    const disPayload = JSON.parse(disOut.getText());
    const ollamaEntry = disPayload.config.local_backends.find((b) => b.id === "ollama");
    assert.equal(ollamaEntry.enabled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
