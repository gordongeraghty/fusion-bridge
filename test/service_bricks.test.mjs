import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { parseCliArgs, runCli } from "../bin/fusion-bridge.mjs";
import {
  DEFAULT_CONFIG,
  ROUTING_ROLES,
  finalizePartialEnvConfig,
  loadConfig,
  mapFusionEnvToPartialConfig,
  validateConfig,
} from "../src/contracts/config_schema.mjs";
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
    const freeTier = toggle(
      "gemini",
      "gemini",
      enable ? { cost_tier: "free", model: "gemini-free-custom", frontier_model: "" } : { cost_tier: "free" },
      enable
    );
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

test("a free mark skips omitted paid default models with a warning instead of filling them in", () => {
  const load = (entry, name = "openai") => {
    const first = validateConfig({ cloud_providers: { [name]: { enabled: true, ...entry } } });
    assert.deepEqual(first.errors, []);
    // Saving and loading again changes nothing.
    assert.deepEqual(validateConfig(first.config).config, first.config);
    return { entry: first.config.cloud_providers[name], warnings: first.warnings };
  };
  const summary = (entry, name) => {
    const { entry: cfg, warnings } = load(entry, name);
    const { model, frontier_model, cost_tier = "low", frontier_cost_tier = "frontier", public_only = false } = cfg;
    return { model, frontier_model, cost_tier, frontier_cost_tier, public_only, warnings };
  };

  for (const name of ["openai", "anthropic", "gemini"]) {
    // An entry marked free skips omitted paid defaults with a warning and still takes public work only.
    for (const omitted of [
      { cost_tier: " Free " },
      { cost_tier: "free", model: null },
      { cost_tier: "free", frontier_cost_tier: "free" },
    ]) {
      const s = summary(omitted, name);
      assert.equal(s.model, "");
      assert.equal(s.frontier_model, "");
      assert.equal(s.cost_tier, "free");
      assert.equal(s.frontier_cost_tier, "free");
      assert.equal(s.public_only, true);
      assert.ok(s.warnings.some((w) => w.includes(`cloud_providers.${name}.model`) && /skip/i.test(w)));
      assert.ok(s.warnings.some((w) => w.includes(`cloud_providers.${name}.frontier_model`) && /skip/i.test(w)));
    }

    const namedDeep = summary({ cost_tier: "free", model: "my/free" }, name);
    assert.equal(namedDeep.model, "my/free");
    assert.equal(namedDeep.frontier_model, "");
    assert.equal(namedDeep.cost_tier, "free");
    assert.equal(namedDeep.frontier_cost_tier, "free");
    assert.equal(namedDeep.public_only, true);
    assert.ok(namedDeep.warnings.some((w) => w.includes(`cloud_providers.${name}.frontier_model`) && /skip/i.test(w)));

    const namedFrontier = summary({ cost_tier: "free", frontier_model: "my/free" }, name);
    assert.equal(namedFrontier.model, "");
    assert.equal(namedFrontier.frontier_model, "my/free");
    assert.equal(namedFrontier.cost_tier, "free");
    assert.equal(namedFrontier.frontier_cost_tier, "free");
    assert.equal(namedFrontier.public_only, true);
    assert.ok(namedFrontier.warnings.some((w) => w.includes(`cloud_providers.${name}.model`) && /skip/i.test(w)));

    const frontierOnly = summary({ frontier_cost_tier: "free", frontier_model: null }, name);
    assert.notEqual(frontierOnly.model, "");
    assert.equal(frontierOnly.frontier_model, "");
    assert.equal(frontierOnly.cost_tier, "low");
    assert.equal(frontierOnly.frontier_cost_tier, "free");
    assert.equal(frontierOnly.public_only, false);
    assert.ok(frontierOnly.warnings.some((w) => w.includes(`cloud_providers.${name}.frontier_model`) && /skip/i.test(w)));

    const noTrain = summary({ cost_tier: "free", data_retention: "no_training" }, name);
    assert.equal(noTrain.model, "");
    assert.equal(noTrain.frontier_model, "");
    assert.equal(noTrain.cost_tier, "free");
    assert.equal(noTrain.frontier_cost_tier, "free");
    assert.equal(noTrain.public_only, false);
  }

  // Named models, turned-off frontier models, other marks and custom providers keep the user's marks.
  const bothNamed = summary({ cost_tier: "free", model: "a", frontier_model: "b" });
  assert.deepEqual([bothNamed.model, bothNamed.frontier_model, bothNamed.cost_tier, bothNamed.frontier_cost_tier, bothNamed.public_only], ["a", "b", "free", "free", true]);
  assert.deepEqual(bothNamed.warnings, []);

  const frontierOff = summary({ cost_tier: "free", model: "a", frontier_model: "" });
  assert.deepEqual([frontierOff.model, frontierOff.frontier_model, frontierOff.cost_tier, frontierOff.frontier_cost_tier, frontierOff.public_only], ["a", "", "free", "free", true]);
  assert.deepEqual(frontierOff.warnings, []);

  const paidFrontier = summary({ cost_tier: "frontier" });
  assert.deepEqual([paidFrontier.cost_tier, paidFrontier.frontier_cost_tier, paidFrontier.public_only], ["frontier", "frontier", false]);

  const custom = { cost_tier: "free", model: "a", base_url: "https://api.example.com/v1" };
  const customRes = summary(custom, "my-provider");
  assert.deepEqual([customRes.model, customRes.cost_tier, customRes.frontier_cost_tier, customRes.public_only], ["a", "free", "free", true]);
  const unnamed = { ...custom, enabled: false, model: undefined };
  const unnamedRes = summary(unnamed, "my-provider");
  assert.deepEqual([unnamedRes.cost_tier, unnamedRes.frontier_cost_tier, unnamedRes.public_only], ["free", "free", true]);
});

test("env overrides that change model or frontier_model on a free entry skip the slot with warning and keep public_only", () => {
  const loadWithTempConfig = (cloudProviders, env) => {
    const tmpDir = makeTempDir("fusion-bridge-env-free-");
    const cfgPath = path.join(tmpDir, "config.json");
    const stderr = createCaptureStream();
    try {
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          schema_version: 1,
          privacy_mode: "hybrid",
          cloud_spend_opt_in: false,
          max_cost_usd: 0,
          cloud_providers: cloudProviders,
        }),
        "utf8"
      );
      return { config: loadConfig({ configPath: cfgPath, env, stderr: stderr.stream }), stderr: stderr.getText() };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  for (const provider of ["openai", "anthropic", "gemini"]) {
    const upper = provider.toUpperCase();
    const modelEnv = `FUSION_${upper}_MODEL`;
    const frontierEnv = `FUSION_${upper}_FRONTIER_MODEL`;

    // Changing model on a free-marked entry (named or blank) skips the model slot with warning and keeps public_only.
    const changedModel = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free", model: `${provider}-free`, frontier_model: `${provider}-free-big` } },
      { [modelEnv]: "gpt-6-luna" }
    );
    assert.equal(changedModel.config.cloud_providers[provider].model, "", `${provider}: changed model must be skipped`);
    assert.equal(changedModel.config.cloud_providers[provider].cost_tier, "free");
    assert.equal(changedModel.config.cloud_providers[provider].frontier_model, `${provider}-free-big`);
    assert.equal(changedModel.config.cloud_providers[provider].frontier_cost_tier, "free", `${provider}: unchanged frontier_model stays free`);
    assert.equal(changedModel.config.cloud_providers[provider].public_only, true, `${provider}: public_only must stay true`);
    assert.match(changedModel.stderr, /Warning:.*skip/i);

    const changedModelFromOmitted = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free" } },
      { [modelEnv]: "gpt-6-luna" }
    );
    assert.equal(changedModelFromOmitted.config.cloud_providers[provider].model, "");
    assert.equal(changedModelFromOmitted.config.cloud_providers[provider].frontier_model, "");
    assert.equal(changedModelFromOmitted.config.cloud_providers[provider].cost_tier, "free");
    assert.equal(changedModelFromOmitted.config.cloud_providers[provider].frontier_cost_tier, "free");
    assert.equal(changedModelFromOmitted.config.cloud_providers[provider].public_only, true);
    assert.match(changedModelFromOmitted.stderr, /Warning:.*skip/i);

    // Changing frontier_model on a free-marked entry skips frontier_model with warning and keeps public_only.
    const changedFrontier = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free", model: `${provider}-free`, frontier_model: `${provider}-free-big` } },
      { [frontierEnv]: "gpt-6.2-sol" }
    );
    assert.equal(changedFrontier.config.cloud_providers[provider].model, `${provider}-free`);
    assert.equal(changedFrontier.config.cloud_providers[provider].cost_tier, "free", `${provider}: unchanged model stays free`);
    assert.equal(changedFrontier.config.cloud_providers[provider].frontier_model, "", `${provider}: changed frontier_model must be skipped`);
    assert.equal(changedFrontier.config.cloud_providers[provider].frontier_cost_tier, "free");
    assert.equal(changedFrontier.config.cloud_providers[provider].public_only, true, `${provider}: public_only must stay true`);
    assert.match(changedFrontier.stderr, /Warning:.*skip/i);

    // Case-insensitive " Free " mark is also handled.
    const changedCaseMark = finalizePartialEnvConfig(
      mapFusionEnvToPartialConfig({ [modelEnv]: "paid-model", [frontierEnv]: "paid-frontier" }),
      { cloud_providers: { [provider]: { enabled: true, cost_tier: " Free ", model: "free-a", frontier_model: "free-b" } } }
    );
    assert.equal(changedCaseMark.cloud_providers[provider].model, "");
    assert.equal(changedCaseMark.cloud_providers[provider].frontier_model, "");
    assert.equal(changedCaseMark.cloud_providers[provider].cost_tier, "free");
    assert.equal(changedCaseMark.cloud_providers[provider].frontier_cost_tier, "free");
    assert.equal(changedCaseMark.cloud_providers[provider].public_only, true);

    // Setting env to the SAME model name leaves the free mark untouched with no warning.
    const unchanged = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free", model: `${provider}-free`, frontier_model: `${provider}-free-big` } },
      { [modelEnv]: `${provider}-free`, [frontierEnv]: `${provider}-free-big` }
    );
    assert.equal(unchanged.config.cloud_providers[provider].model, `${provider}-free`);
    assert.equal(unchanged.config.cloud_providers[provider].frontier_model, `${provider}-free-big`);
    assert.equal(unchanged.config.cloud_providers[provider].cost_tier, "free");
    assert.equal(unchanged.config.cloud_providers[provider].frontier_cost_tier, "free");
    assert.equal(unchanged.config.cloud_providers[provider].public_only, true);
    assert.equal(unchanged.stderr, "");
  }

  // FUSION_OPENAI_FALLBACK_MODEL also skips openai.model when it differs on a free entry.
  const fallbackOverride = loadWithTempConfig(
    { openai: { enabled: true, cost_tier: "free", model: "my-free", frontier_model: "my-free-big" } },
    { FUSION_OPENAI_FALLBACK_MODEL: "gpt-6-luna" }
  );
  assert.equal(fallbackOverride.config.cloud_providers.openai.model, "");
  assert.equal(fallbackOverride.config.cloud_providers.openai.cost_tier, "free");
  assert.equal(fallbackOverride.config.cloud_providers.openai.frontier_model, "my-free-big");
  assert.equal(fallbackOverride.config.cloud_providers.openai.frontier_cost_tier, "free");
  assert.equal(fallbackOverride.config.cloud_providers.openai.public_only, true);
  assert.match(fallbackOverride.stderr, /Warning:.*skip/i);

  // Explicit public_only: false and data_retention: "zdr" remain preserved.
  const explicitPublicOnly = loadWithTempConfig(
    { openai: { enabled: true, cost_tier: "free", model: "my-free", public_only: false } },
    { FUSION_OPENAI_MODEL: "gpt-6-luna" }
  );
  assert.equal(explicitPublicOnly.config.cloud_providers.openai.model, "");
  assert.equal(explicitPublicOnly.config.cloud_providers.openai.cost_tier, "free");
  assert.equal(explicitPublicOnly.config.cloud_providers.openai.public_only, false);

  const explicitZdr = loadWithTempConfig(
    { openai: { enabled: true, cost_tier: "free", model: "my-free", data_retention: "zdr" } },
    { FUSION_OPENAI_MODEL: "gpt-6-luna" }
  );
  assert.equal(explicitZdr.config.cloud_providers.openai.model, "");
  assert.equal(explicitZdr.config.cloud_providers.openai.cost_tier, "free");
  assert.equal(explicitZdr.config.cloud_providers.openai.public_only, false);
});

test("enabling a paid service never keeps a free mark on a model it fills in", () => {
  for (const id of ["openai", "anthropic", "gemini"]) {
    const brick = getServiceBrick(id);
    const enable = (entry) => {
      const result = applyServiceBrickToggle({ cloud_providers: { [id]: entry } }, [id], {
        enable: true,
        allowCloud: true,
      });
      assert.deepEqual(result.errors, []);
      const { ok, config } = validateConfig(result.config);
      assert.equal(ok, true);
      return { entry: config.cloud_providers[id], saved: result.config.cloud_providers[id], result };
    };

    for (const blank of [{}, { model: "" }, { model: null, frontier_model: null }]) {
      const { entry, saved, result } = enable({ enabled: false, cost_tier: " Free ", ...blank });
      assert.equal(entry.model, brick.model);
      assert.equal(saved.cost_tier, brick.cost_tier);
      assert.equal(saved.frontier_cost_tier, brick.frontier_cost_tier);
      // A free entry takes public work only. Correcting its price must not open it to private work.
      assert.equal(entry.public_only, true);
      assert.ok(result.warnings.some((w) => w.includes(`cloud_providers.${id}`) && w.includes(brick.model)));
      assert.equal(result.config.max_cost_usd, 0);
    }

    // The frontier model has its own mark.
    const frontier = enable({ model: "my/free-model", cost_tier: "free", frontier_cost_tier: "free" });
    assert.equal(frontier.entry.frontier_model, brick.frontier_model);
    assert.equal(frontier.saved.frontier_cost_tier, brick.frontier_cost_tier);
    assert.equal(frontier.saved.cost_tier, "free");

    // Another services command saves the whole config, so it must not turn the default into a named free model.
    const saved = applyServiceBrickToggle({ cloud_providers: { [id]: { cost_tier: "free" } } }, ["ollama"]);
    const later = enable(saved.config.cloud_providers[id]);
    assert.equal(later.saved.cost_tier, "low");
    assert.equal(later.saved.frontier_cost_tier, "frontier");
    assert.equal(later.entry.public_only, true);

    // The user's own privacy settings and named models stay as they are.
    assert.equal(enable({ cost_tier: "free", data_retention: "zdr" }).entry.public_only, false);
    assert.equal(enable({ cost_tier: "free", public_only: false }).entry.public_only, false);
    const named = enable({
      model: "my/free-model",
      frontier_model: "my/free-frontier",
      cost_tier: "free",
      frontier_cost_tier: "free",
    });
    assert.equal(named.saved.cost_tier, "free");
    assert.equal(named.saved.frontier_cost_tier, "free");
    assert.ok(!named.result.warnings.some((w) => w.includes("marked free")));
    assert.equal(enable({}).entry.public_only ?? false, false);
  }
});

test("cost-label (b): services list does not show paid OpenRouter, Groq, or NVIDIA entries as the free service", async () => {
  const paidEntries = [
    ["openrouter-free", "openrouter", { enabled: true, model: "vendor/paid-model", cost_tier: "low", public_only: false, data_retention: "zdr", enforce_zdr: true }],
    ["groq-free", "groq", { enabled: true, model: "vendor/paid-groq", cost_tier: "low", public_only: false, data_retention: "no_training" }],
    ["nvidia-nim", "nvidia", { enabled: true, model: "vendor/free-model", cost_tier: "free", frontier_model: "vendor/paid-frontier", frontier_cost_tier: "frontier", public_only: false, data_retention: "no_training" }],
  ];

  for (const [brickId, key, entry] of paidEntries) {
    const cfg = { privacy_mode: "hybrid", cloud_providers: { [key]: entry } };
    const list = resolveEnabledServices(cfg, { endpoints: [], env: {} });
    const svc = list.find((s) => s.id === brickId);
    assert.ok(svc);
    assert.notEqual(svc.cost_tier, "free", `${brickId} with paid entry must not report cost_tier="free"`);
    assert.notEqual(
      svc.billing_isolation,
      "free_logged",
      `${brickId} with paid entry must not report billing_isolation="free_logged"`
    );
    assert.equal(
      /free/i.test(svc.label),
      false,
      `${brickId} label "${svc.label}" must not call a paid entry free`
    );
    assert.equal(svc.public_only, false, `${brickId} must reflect entry public_only=false`);
  }

  // CLI text and JSON output using temp config dir
  const tmpDir = makeTempDir("fusion-bridge-cost-b-");
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          privacy_mode: "hybrid",
          cloud_providers: {
            openrouter: {
              enabled: true,
              base_url: "https://openrouter.ai/api/v1",
              api_key_env: "OPENROUTER_API_KEY",
              model: "vendor/paid-model",
              cost_tier: "low",
              public_only: false,
              data_retention: "zdr",
              enforce_zdr: true,
            },
          },
        },
        null,
        2
      )}\n`
    );
    const textOut = createCaptureStream();
    const code = await runCli(["services", "list", "--offline", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir, FUSION_OFFLINE: "1" },
      stdout: textOut.stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(code, 0);
    const line = textOut.getText().split("\n").find((l) => l.includes("openrouter-free"));
    assert.ok(line, "Expected openrouter-free line in services list output");
    assert.equal(line.includes("free_logged"), false, `Unexpected free_logged in line: ${line}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cost-label (c): toggling a service preserves spend allowed via paid frontier tier, env var, or paid adapter", async () => {
  // 1. Paid frontier tier on a free base provider
  const frontierCfg = {
    schema_version: 1,
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 0.75,
    cloud_providers: {
      openrouter: {
        enabled: true,
        base_url: "https://openrouter.ai/api/v1",
        api_key_env: "OPENROUTER_API_KEY",
        model: "openrouter/free",
        cost_tier: "free",
        frontier_model: "vendor/paid-frontier",
        frontier_cost_tier: "frontier",
        data_retention: "zdr",
        enforce_zdr: true,
      },
    },
  };
  const afterFrontier = applyServiceBrickToggle(frontierCfg, ["ollama"], { enable: false });
  assert.equal(afterFrontier.ok, true);
  assert.equal(afterFrontier.config.cloud_spend_opt_in, true);
  assert.equal(afterFrontier.config.max_cost_usd, 0.75);
  assert.equal(afterFrontier.config.cloud_providers.openrouter.data_retention, "zdr");
  assert.equal(afterFrontier.config.cloud_providers.openrouter.enforce_zdr, true);

  // 2. Paid provider enabled via env var (FUSION_OPENAI_ENABLED=1)
  const tmpDir = makeTempDir("fusion-bridge-cost-c-");
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          privacy_mode: "hybrid",
          cloud_spend_opt_in: true,
          max_cost_usd: 1.25,
          cloud_providers: {
            openai: {
              enabled: false,
              data_retention: "zdr",
            },
            openrouter: {
              enabled: true,
              base_url: "https://openrouter.ai/api/v1",
              api_key_env: "OPENROUTER_API_KEY",
              model: "openrouter/free",
              cost_tier: "free",
              data_retention: "zdr",
              enforce_zdr: true,
            },
          },
        },
        null,
        2
      )}\n`
    );
    const out = createCaptureStream();
    const code = await runCli(["services", "disable", "openrouter-free", "--json", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir, FUSION_OPENAI_ENABLED: "1" },
      stdout: out.stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(code, 0);
    const payload = JSON.parse(out.getText());
    assert.equal(payload.config.cloud_spend_opt_in, true);
    assert.equal(payload.config.max_cost_usd, 1.25);
    assert.equal(payload.config.cloud_providers.openai.data_retention, "zdr");
    assert.equal(payload.config.cloud_providers.openrouter.data_retention, "zdr");
    assert.equal(payload.config.cloud_providers.openrouter.enforce_zdr, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Enabled paid compute adapter
  const adapterCfg = {
    schema_version: 1,
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 2.5,
    allow_adapters: true,
    adapters: [
      {
        id: "paid-gpu",
        type: "http",
        url: "https://compute.example.com/run",
        enabled: true,
        capabilities: { cost_tier: "low", locality: "adapter" },
      },
    ],
    cloud_providers: {
      gemini: {
        enabled: false,
        data_retention: "trains_or_logs",
      },
    },
  };
  const afterAdapter = applyServiceBrickToggle(adapterCfg, ["ollama"], { enable: false });
  assert.equal(afterAdapter.ok, true);
  assert.equal(afterAdapter.config.cloud_spend_opt_in, true);
  assert.equal(afterAdapter.config.max_cost_usd, 2.5);
  assert.equal(afterAdapter.config.cloud_providers.gemini.data_retention, "trains_or_logs");
});

test("cost-label (d): services enable openai does not warn that spend is off when the preset allows it", async () => {
  const tmpDir = makeTempDir("fusion-bridge-cost-d-");
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          active_preset: "budget-hybrid",
          cloud_providers: {
            openai: {
              enabled: false,
              data_retention: "no_training",
            },
          },
        },
        null,
        2
      )}\n`
    );
    const out = createCaptureStream();
    const code = await runCli(["services", "enable", "openai", "--json", "--config", cfgPath], {
      env: { FUSION_CONFIG_DIR: tmpDir },
      stdout: out.stream,
      stderr: createCaptureStream().stream,
    });
    assert.equal(code, 0);
    const payload = JSON.parse(out.getText());
    assert.equal(payload.config.cloud_spend_opt_in, true);
    assert.equal(payload.config.max_cost_usd, 0.5);
    assert.equal(payload.config.privacy_mode, "hybrid");
    assert.equal(payload.config.cloud_providers.openai.data_retention, "no_training");
    assert.deepEqual(
      payload.warnings,
      [],
      `Expected no warnings for budget-hybrid preset, got: ${JSON.stringify(payload.warnings)}`
    );

    // If preset allows opt-in but max_cost_usd is explicitly 0, warn accurately about $0.00 cap
    const capped = applyServiceBrickToggle(
      { active_preset: "budget-hybrid", max_cost_usd: 0 },
      ["openai"],
      { enable: true }
    );
    assert.equal(capped.ok, true);
    assert.equal(capped.warnings.length, 1);
    assert.match(capped.warnings[0], /max_cost_usd remains \$0\.00/);
    assert.equal(/cloud_spend_opt_in remains false/.test(capped.warnings[0]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
