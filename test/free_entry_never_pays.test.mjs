import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { loadConfig, validateConfig } from "../src/contracts/config_schema.mjs";
import { buildCandidateDescriptors, routeAndExecute } from "../src/router/capability_router.mjs";
import { DEFAULT_ROUTING_POLICY } from "../src/router/routing_policy.mjs";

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

function createCaptureStream() {
  let text = "";
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString("utf8");
      cb();
    },
  });
  return { stream, getText: () => text };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Point 3 (default fill): free-marked entry with omitted model is skipped with warning and never pays even when paid use is on", async () => {
  for (const [provider, keyEnv] of [
    ["openai", "OPENAI_API_KEY"],
    ["anthropic", "ANTHROPIC_API_KEY"],
    ["gemini", "GEMINI_API_KEY"],
  ]) {
    const validated = validateConfig({
      privacy_mode: "hybrid",
      cloud_spend_opt_in: true,
      max_cost_usd: 5.0,
      local_backends: [],
      cloud_providers: {
        [provider]: {
          enabled: true,
          cost_tier: "free",
        },
      },
    });
    assert.equal(validated.ok, true, `${provider}: config must remain loadable`);
    assert.deepEqual(validated.errors, []);
    assert.equal(validated.config.cloud_providers[provider].model, "", `${provider}: paid default model must not be filled in`);
    assert.equal(validated.config.cloud_providers[provider].frontier_model, "", `${provider}: paid default frontier_model must not be filled in`);
    assert.equal(validated.config.cloud_providers[provider].cost_tier, "free");
    assert.equal(validated.config.cloud_providers[provider].frontier_cost_tier, "free");
    assert.equal(validated.config.cloud_providers[provider].public_only, true);
    assert.ok(
      Array.isArray(validated.warnings) &&
        validated.warnings.some((w) => w.includes(`cloud_providers.${provider}`) && /skip/i.test(w)),
      `${provider}: validateConfig must emit a skip warning`
    );

    const env = { [keyEnv]: "test-key" };
    const candidates = buildCandidateDescriptors({ config: validated.config, env });
    assert.equal(candidates.length, 0, `${provider}: no paid candidate may be emitted`);

    let calls = 0;
    const errOut = createCaptureStream();
    await assert.rejects(
      () =>
        routeAndExecute(
          {
            task: "summarize",
            content: "public text",
            tier: "deep",
            confidentiality: "public",
          },
          {
            config: validated.config,
            hardware: HW,
            discoveredEndpoints: [],
            env,
            deps: {
              stderr: errOut.stream,
              callLlm: async () => {
                calls += 1;
                return {
                  ok: true,
                  model: "should-never-run",
                  text: "paid",
                  usage: { promptTokens: 5, completionTokens: 5 },
                  estimatedCostUsd: 0.05,
                  latencyMs: 1,
                };
              },
            },
          }
        ),
      (err) => {
        assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
        assert.ok(
          err.rejected.some((r) => r.code === "FREE_ENTRY_SKIPPED_PAID_MODEL"),
          `${provider}: rejected must explain FREE_ENTRY_SKIPPED_PAID_MODEL, got ${JSON.stringify(err.rejected)}`
        );
        return true;
      }
    );
    assert.equal(calls, 0, `${provider}: free-marked entry must NEVER dispatch as paid`);
    assert.match(errOut.getText(), /Warning:.*skip/i, `${provider}: stderr must include skip warning`);
  }

  // Named free model keeps working while omitted frontier_model (paid default) is skipped with warning
  const partialValidated = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 5.0,
    local_backends: [],
    cloud_providers: {
      openai: {
        enabled: true,
        cost_tier: "free",
        model: "my/free-deep",
      },
    },
  });
  assert.equal(partialValidated.ok, true);
  assert.equal(partialValidated.config.cloud_providers.openai.model, "my/free-deep");
  assert.equal(partialValidated.config.cloud_providers.openai.frontier_model, "");
  assert.equal(partialValidated.config.cloud_providers.openai.public_only, true);
  assert.ok(
    partialValidated.warnings.some((w) => w.includes("cloud_providers.openai.frontier_model") && /skip/i.test(w))
  );

  const dispatched = [];
  const errOut = createCaptureStream();
  const res = await routeAndExecute(
    {
      task: "summarize",
      content: "public text",
      tier: "frontier",
      confidentiality: "public",
      escalate: true,
    },
    {
      config: partialValidated.config,
      hardware: HW,
      discoveredEndpoints: [],
      env: { OPENAI_API_KEY: "test-key" },
      deps: {
        stderr: errOut.stream,
        callLlm: async (req) => {
          dispatched.push(req.model);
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
  assert.equal(res.ok, true);
  assert.deepEqual(dispatched, ["my/free-deep"]);
  assert.equal(res.estimated_cost_usd, 0);
  assert.ok(Array.isArray(res.warnings) && res.warnings.some((w) => /frontier_model/i.test(w)));
  assert.match(errOut.getText(), /Warning:.*frontier_model/i);

  // Paid deep + frontier_cost_tier: "free" with omitted frontier_model skips frontier slot even when paid use is on
  const frontierOnlyFree = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 5.0,
    local_backends: [],
    cloud_providers: {
      openai: {
        enabled: true,
        cost_tier: "low",
        model: "gpt-6-luna",
        frontier_cost_tier: "free",
      },
    },
  });
  assert.equal(frontierOnlyFree.ok, true);
  assert.equal(frontierOnlyFree.config.cloud_providers.openai.model, "gpt-6-luna");
  assert.equal(frontierOnlyFree.config.cloud_providers.openai.frontier_model, "");
  assert.equal(frontierOnlyFree.config.cloud_providers.openai.frontier_cost_tier, "free");
  assert.ok(
    frontierOnlyFree.warnings.some((w) => w.includes("cloud_providers.openai.frontier_model") && /skip/i.test(w))
  );
});

test("Point 3 (env override): env override changing a free-marked entry is skipped with warning and never pays even when paid use is on", async () => {
  const loadWithTempConfig = (cloudProviders, env, stderr) => {
    const tmpDir = makeTempDir("fusion-bridge-p3-env-");
    const cfgPath = path.join(tmpDir, "config.json");
    try {
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          schema_version: 1,
          privacy_mode: "hybrid",
          cloud_spend_opt_in: true,
          max_cost_usd: 5.0,
          local_backends: [],
          cloud_providers: cloudProviders,
        }),
        "utf8"
      );
      return loadConfig({ configPath: cfgPath, env, stderr });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  for (const [provider, keyEnv] of [
    ["openai", "OPENAI_API_KEY"],
    ["anthropic", "ANTHROPIC_API_KEY"],
    ["gemini", "GEMINI_API_KEY"],
  ]) {
    const upper = provider.toUpperCase();
    const modelEnv = `FUSION_${upper}_MODEL`;
    const frontierEnv = `FUSION_${upper}_FRONTIER_MODEL`;

    // 1. Overriding model on a free-only entry skips it with warning and NEVER dispatches as paid
    const loadErr = createCaptureStream();
    const cfgOnlyDeep = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free", model: `${provider}-free`, frontier_model: "" } },
      { [modelEnv]: "gpt-6-luna", [keyEnv]: "test-key" },
      loadErr.stream
    );
    assert.equal(cfgOnlyDeep.cloud_providers[provider].model, "");
    assert.equal(cfgOnlyDeep.cloud_providers[provider].cost_tier, "free");
    assert.equal(cfgOnlyDeep.cloud_providers[provider].public_only, true);
    assert.match(loadErr.getText(), /Warning:.*skip/i);

    let calls = 0;
    const routeErr = createCaptureStream();
    await assert.rejects(
      () =>
        routeAndExecute(
          { task: "summarize", content: "public text", tier: "deep", confidentiality: "public" },
          {
            config: cfgOnlyDeep,
            hardware: HW,
            discoveredEndpoints: [],
            env: { [keyEnv]: "test-key" },
            deps: {
              stderr: routeErr.stream,
              callLlm: async () => {
                calls += 1;
                return { ok: true, model: "gpt-6-luna", text: "paid", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0.05, latencyMs: 1 };
              },
            },
          }
        ),
      (err) => {
        assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
        assert.ok(err.rejected.some((r) => r.code === "FREE_ENTRY_SKIPPED_PAID_MODEL"));
        return true;
      }
    );
    assert.equal(calls, 0, `${provider}: env-overridden free model must NEVER dispatch as paid`);
    assert.match(routeErr.getText(), /Warning:.*skip/i);

    // 2. Overriding frontier_model skips frontier slot while keeping unchanged free model working
    const frontierErr = createCaptureStream();
    const cfgFrontierOverride = loadWithTempConfig(
      { [provider]: { enabled: true, cost_tier: "free", model: `${provider}-free`, frontier_model: `${provider}-free-big` } },
      { [frontierEnv]: "gpt-6.2-sol", [keyEnv]: "test-key" },
      frontierErr.stream
    );
    assert.equal(cfgFrontierOverride.cloud_providers[provider].model, `${provider}-free`);
    assert.equal(cfgFrontierOverride.cloud_providers[provider].frontier_model, "");
    assert.equal(cfgFrontierOverride.cloud_providers[provider].cost_tier, "free");
    assert.equal(cfgFrontierOverride.cloud_providers[provider].frontier_cost_tier, "free");
    assert.match(frontierErr.getText(), /Warning:.*skip/i);

    const dispatched = [];
    const routeRes = await routeAndExecute(
      { task: "summarize", content: "public text", tier: "frontier", confidentiality: "public", escalate: true },
      {
        config: cfgFrontierOverride,
        hardware: HW,
        discoveredEndpoints: [],
        env: { [keyEnv]: "test-key" },
        deps: {
          stderr: createCaptureStream().stream,
          callLlm: async (req) => {
            dispatched.push(req.model);
            return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
          },
        },
      }
    );
    assert.equal(routeRes.ok, true);
    assert.deepEqual(dispatched, [`${provider}-free`]);
    assert.equal(routeRes.estimated_cost_usd, 0);
  }
});

test("Point 3 (retired-model redirect): redirected free-marked entry is skipped with warning and never pays even when paid use is on", async () => {
  const env = { TEST_CLOUD_KEY: "test-key" };
  const makePaidOnConfig = (providerEntry, localBackends = []) => {
    const res = validateConfig({
      privacy_mode: "hybrid",
      cloud_spend_opt_in: true,
      max_cost_usd: 5.0,
      local_backends: localBackends,
      cloud_providers: {
        custom: {
          enabled: true,
          base_url: "https://api.example.com/v1",
          api_key_env: "TEST_CLOUD_KEY",
          cost_tier: "free",
          ...providerEntry,
        },
      },
    });
    assert.deepEqual(res.errors, []);
    return res.config;
  };

  for (const [from] of Object.entries(DEFAULT_ROUTING_POLICY.deprecated_model_redirects)) {
    // 1. Deep slot redirected -> skipped with warning, NEVER dispatched as paid
    {
      const config = makePaidOnConfig({ model: from, frontier_model: "" });
      const skipped = [];
      const candidates = buildCandidateDescriptors({ config, env, skipped });
      assert.equal(candidates.length, 0, `${from}: redirected free deep slot must be skipped`);
      assert.ok(
        skipped.some((s) => s.candidate_id === "custom:deep" && s.code === "FREE_ENTRY_SKIPPED_PAID_MODEL"),
        `${from}: skipped must record FREE_ENTRY_SKIPPED_PAID_MODEL`
      );

      let calls = 0;
      const errOut = createCaptureStream();
      await assert.rejects(
        () =>
          routeAndExecute(
            { task: "summarize", content: "public text", tier: "deep", confidentiality: "public" },
            {
              config,
              hardware: HW,
              discoveredEndpoints: [],
              env,
              deps: {
                stderr: errOut.stream,
                callLlm: async () => {
                  calls += 1;
                  return { ok: true, model: "paid", text: "paid", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0.05, latencyMs: 1 };
                },
              },
            }
          ),
        (err) => {
          assert.equal(err.code, "NO_ELIGIBLE_CANDIDATE");
          assert.ok(err.rejected.some((r) => r.code === "FREE_ENTRY_SKIPPED_PAID_MODEL"));
          return true;
        }
      );
      assert.equal(calls, 0, `${from}: redirected free deep slot must NEVER pay`);
      assert.match(errOut.getText(), /Warning:.*skip/i);
    }

    // 2. Frontier slot redirected -> skipped with warning while genuinely free deep slot still runs
    {
      const config = makePaidOnConfig({
        model: "my/free-deep",
        frontier_model: from,
        frontier_cost_tier: "free",
      });
      const dispatched = [];
      const errOut = createCaptureStream();
      const res = await routeAndExecute(
        {
          task: "summarize",
          content: "public text",
          tier: "frontier",
          confidentiality: "public",
          escalate: true,
        },
        {
          config,
          hardware: HW,
          discoveredEndpoints: [],
          env,
          deps: {
            stderr: errOut.stream,
            callLlm: async (req) => {
              dispatched.push(req.model);
              return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
            },
          },
        }
      );
      assert.equal(res.ok, true);
      assert.deepEqual(dispatched, ["my/free-deep"]);
      assert.equal(res.estimated_cost_usd, 0);
      assert.ok(Array.isArray(res.warnings) && res.warnings.some((w) => /frontier_model/i.test(w)));
      assert.match(errOut.getText(), /Warning:.*skip/i);
    }
  }

  // 3. Local backend still works normally when redirected free cloud entry is skipped
  const localAndRedirected = makePaidOnConfig(
    { model: "gpt-4o", frontier_model: "" },
    [
      {
        id: "ollama",
        backend: "ollama",
        base_url: "http://127.0.0.1:11434",
        enabled: true,
        fast_model: "qwen2.5:7b",
        deep_model: "qwen2.5:7b",
      },
    ]
  );
  const dispatchedLocal = [];
  const localErrOut = createCaptureStream();
  const localRes = await routeAndExecute(
    { task: "summarize", content: "public text", tier: "deep", confidentiality: "public" },
    {
      config: localAndRedirected,
      hardware: HW,
      discoveredEndpoints: [{ id: "ollama", reachable: true, models: ["qwen2.5:7b"] }],
      env,
      deps: {
        stderr: localErrOut.stream,
        callLlm: async (req) => {
          dispatchedLocal.push(`${req.backend}:${req.model}`);
          return { ok: true, model: req.model, text: "local ok", usage: { promptTokens: 5, completionTokens: 5 }, estimatedCostUsd: 0, latencyMs: 1 };
        },
      },
    }
  );
  assert.equal(localRes.ok, true);
  assert.deepEqual(dispatchedLocal, ["ollama:qwen2.5:7b"]);
  assert.equal(localRes.estimated_cost_usd, 0);
  assert.ok(Array.isArray(localRes.warnings) && localRes.warnings.length > 0);
  assert.match(localErrOut.getText(), /Warning:.*skip/i);
});
