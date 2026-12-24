import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG, validateConfig } from "../src/contracts/config_schema.mjs";
import { callLlm } from "../src/providers/llm_client.mjs";
import { buildCandidateDescriptors } from "../src/router/capability_router.mjs";
import { applyModelPolicyRedirects, loadRoutingPolicy } from "../src/router/routing_policy.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Shut down, or with a shutdown date announced, on the vendor deprecation pages as of 2026-12-24:
// platform.claude.com/docs/en/about-claude/model-deprecations
// developers.openai.com/api/docs/deprecations
// aistudio.google.com/docs/deprecations
const RETIRED_OR_SCHEDULED = [
  "claude-3-haiku-20240307",
  "claude-3-5-haiku-20241022",
  "claude-3-5-haiku-latest",
  "claude-3-7-sonnet-20250219",
  "claude-sonnet-4-20250514",
  "claude-sonnet-4-5",
  "claude-sonnet-4-5-20250929",
  "claude-opus-4-20250514",
  "claude-opus-4-1-20250805",
  "claude-opus-4-5",
  "claude-opus-4-5-20251101",
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-5.1",
  "gpt-5.4-nano",
  "gemini-2.0-flash",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-3.1-flash-lite",
  "gemini-4-argon",
];

const POLICIES = {
  builtin: loadRoutingPolicy(null),
  packaged: loadRoutingPolicy(path.join(REPO_ROOT, "config", "routing_policy.v1.json")),
};

const ALL_KEYS = { OPENAI_API_KEY: "test", ANTHROPIC_API_KEY: "test", GEMINI_API_KEY: "test" };

function enabledCloudCandidates(overrides = {}) {
  const cloud_providers = {};
  for (const name of Object.keys(DEFAULT_CONFIG.cloud_providers)) {
    cloud_providers[name] = { enabled: true, ...overrides[name] };
  }
  const { ok, config, errors } = validateConfig({ schema_version: 1, cloud_providers });
  assert.ok(ok, JSON.stringify(errors));
  return buildCandidateDescriptors({ config, env: ALL_KEYS }).filter((c) => c.locality === "cloud");
}

async function capturePayload(request) {
  let payload = null;
  await callLlm(
    { locality: "cloud", costTier: "low", systemPrompt: "sys", userPrompt: "hi", ...request },
    {
      safeFetch: async (_url, opts) => {
        payload = JSON.parse(opts.body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            content: [{ type: "text", text: "ok" }],
            candidates: [{ content: { parts: [{ text: "ok" }] } }],
          }),
          { status: 200 }
        );
      },
    }
  );
  return payload;
}

const anthropic = (model) => ({ provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model });
const openai = (model) => ({ provider: "openai", baseUrl: "https://api.openai.com/v1", model });

test("no built-in cloud default or example model is retired, scheduled for shutdown, or redirected", () => {
  const names = Object.values(DEFAULT_CONFIG.cloud_providers).flatMap((p) => [p.model, p.frontier_model]);
  const envExample = fs.readFileSync(path.join(REPO_ROOT, "examples", "fusion-bridge.env.example"), "utf8");
  for (const key of ["FUSION_OPENAI_MODEL", "FUSION_OPENAI_FALLBACK_MODEL"]) {
    const value = envExample.match(new RegExp(`^${key}=(.+)$`, "m"))?.[1].trim();
    assert.ok(value, `${key} is set in the example`);
    names.push(value);
  }
  for (const name of names) {
    assert.equal(RETIRED_OR_SCHEDULED.includes(name), false, `${name} is retired or scheduled for shutdown`);
    for (const policy of Object.values(POLICIES)) {
      assert.equal(applyModelPolicyRedirects(name, policy).redirectedFrom, null, `${name} is redirected`);
    }
  }
});

test("saved configs with the previous Anthropic and Gemini defaults route to live models", () => {
  const expected = {
    "claude-3-5-haiku-latest": "claude-haiku-5-5",
    "claude-3-5-haiku-20241022": "claude-haiku-5-5",
    "claude-sonnet-4-20250514": "claude-sonnet-5-6",
    "gemini-2.5-flash": "gemini-3.5-flash-lite",
    "gemini-2.5-pro": "gemini-3.8-flash",
  };
  for (const [label, policy] of Object.entries(POLICIES)) {
    for (const [from, to] of Object.entries(expected)) {
      assert.equal(applyModelPolicyRedirects(from, policy).model, to, `${label}: ${from}`);
    }
  }
  assert.deepEqual(
    POLICIES.packaged.deprecated_model_redirects,
    POLICIES.builtin.deprecated_model_redirects,
    "config/routing_policy.v1.json and the built-in policy list the same redirects"
  );

  const candidates = enabledCloudCandidates({
    anthropic: { model: "claude-3-5-haiku-latest", frontier_model: "claude-sonnet-4-20250514" },
    gemini: { model: "gemini-2.5-flash", frontier_model: "gemini-2.5-pro" },
  });
  const modelOf = (id) => candidates.find((c) => c.candidate_id === id)?.model;
  assert.equal(modelOf("anthropic:deep"), "claude-haiku-5-5");
  assert.equal(modelOf("anthropic:frontier"), "claude-sonnet-5-6");
  assert.equal(modelOf("gemini:deep"), "gemini-3.5-flash-lite");
  assert.equal(modelOf("gemini:frontier"), "gemini-3.8-flash");
});

test("every default cloud model keeps image support and a separate frontier model", () => {
  const candidates = enabledCloudCandidates();
  assert.equal(candidates.length, 6);
  assert.equal(new Set(candidates.map((c) => c.model)).size, 6);
  for (const c of candidates) {
    assert.deepEqual(c.modalities, ["text", "image"], c.model);
  }
});

test("temperature is omitted for Claude and OpenAI models that reject it", async () => {
  for (const model of [
    "claude-haiku-5-5",
    "claude-sonnet-5",
    "claude-sonnet-5-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5-5",
    "claude-fable-5-2",
  ]) {
    assert.equal("temperature" in (await capturePayload(anthropic(model))), false, model);
  }
  for (const model of ["gpt-6-luna", "gpt-6.2-sol", "gpt-5.6-terra", "o3-mini"]) {
    assert.equal("temperature" in (await capturePayload(openai(model))), false, model);
  }
});

test("temperature is still sent to models that accept it", async () => {
  for (const model of ["claude-haiku-4-5-20251001", "claude-sonnet-4-6", "claude-opus-4-6"]) {
    assert.equal((await capturePayload(anthropic(model))).temperature, 0.1, model);
  }
  for (const model of ["gpt-4.1", "my-proxy-model"]) {
    assert.equal((await capturePayload(openai(model))).temperature, 0.1, model);
  }
  const local = await capturePayload({
    provider: "llama-server",
    baseUrl: "http://127.0.0.1:8080/v1",
    model: "gpt-6-lookalike-local",
    locality: "local",
    costTier: "free",
  });
  assert.equal(local.temperature, 0.1);
});
