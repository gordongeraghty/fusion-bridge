import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, validateConfig } from "../src/contracts/config_schema.mjs";
import { checkHardwareHeadroom } from "../src/discovery/hardware.mjs";
import { createMcpServer } from "../src/mcp/server.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { executeAdapter } from "../src/providers/adapter_client.mjs";
import { callLlm, estimateRequestCostUsd } from "../src/providers/llm_client.mjs";
import {
  buildCandidateDescriptors,
  filterEligibleCandidates,
  routeAndExecute,
} from "../src/router/capability_router.mjs";
import {
  arbitrateCritiques,
  runCritiqueTool,
  verifyFindingAnchors,
} from "../src/tools/critique.mjs";
import { runDelegateTool } from "../src/tools/delegate.mjs";

const tok = (...parts) => parts.join("");

function makeTempDir(prefix = "fusion-p1-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const CALIBRATION_LINE =
  "Default to VERIFIED when no concrete defect is proven. Report a finding ONLY when you can cite a concrete symbol, file:line, or verbatim code span from the artifact that causes a real bug, security flaw, hallucination, or scope violation; never invent hypothetical caller bugs or missing external context.";

function makeLocalCandidate(overrides = {}) {
  return {
    candidate_id: "llama-server:deep",
    backend_id: "llama-server",
    backend: "llama-server",
    provider: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    model: "qwen3.8-27b",
    modalities: ["text"],
    locality: "local",
    cost_tier: "free",
    tier: "deep",
    context_window: 65536,
    reachable: true,
    probed_reachable: true,
    ...overrides,
  };
}

describe("Wave-3 Critique Calibration & Diff-Anchor Filter", () => {
  it("verifyFindingAnchors anchors concrete spans/paths/symbols and flags unanchored hallucinations", () => {
    const diffContent = [
      "diff --git a/src/auth/verify.mjs b/src/auth/verify.mjs",
      "--- a/src/auth/verify.mjs",
      "+++ b/src/auth/verify.mjs",
      "@@ -10,4 +10,5 @@",
      "+export async function verifySession(userUrl) {",
      "+  return fetch(userUrl);",
      "+}",
    ].join("\n");

    const results = verifyFindingAnchors(
      [
        {
          severity: "P0",
          lens: "security",
          location: "unspecified",
          claim: "Direct evidence substring match",
          evidence: "fetch(userUrl)",
        },
        {
          severity: "P0",
          lens: "security",
          location: "unknown",
          claim: "Backtick span match",
          evidence: "Uses unguarded `verifySession` call",
        },
        {
          severity: "P1",
          lens: "correctness",
          location: "src/auth/verify.mjs:12:4",
          claim: "File path location match",
          evidence: "missing check",
        },
        {
          severity: "P1",
          lens: "correctness",
          location: "verify.mjs#L11-L13",
          claim: "Basename with extension location match",
          evidence: "none",
        },
        {
          severity: "P1",
          lens: "correctness",
          location: "verifySession",
          claim: "Symbol identifier location match",
          evidence: "line error",
        },
        {
          severity: "P0",
          lens: "correctness",
          location: "ghost_handler.mjs:99",
          claim: "Hypothetical caller passes invalid object",
          evidence: "The caller missing input value check for function return error",
        },
        {
          severity: "P0",
          lens: "hallucination",
          location: "critic-output",
          claim: "Fabricated symbol citation",
          evidence: "Calls nonexistentHelper() without try catch",
        },
      ],
      diffContent
    );

    assert.equal(results[0].anchored, true);
    assert.equal(results[1].anchored, true);
    assert.equal(results[2].anchored, true);
    assert.equal(results[3].anchored, true);
    assert.equal(results[4].anchored, true);
    assert.equal(results[5].anchored, false);
    assert.equal(results[6].anchored, false);

    // Empty content preserves explicit anchored boolean or defaults to true
    const emptyContentRes = verifyFindingAnchors(
      [
        { severity: "P0", location: "x", evidence: "y" },
        { severity: "P0", location: "x", evidence: "y", anchored: false },
      ],
      "   "
    );
    assert.equal(emptyContentRes[0].anchored, true);
    assert.equal(emptyContentRes[1].anchored, false);
  });

  it("keeps anchored P0 as REFUTED, downgrades unanchored hallucinated P0 to P1/VERIFIED_WITH_CAVEATS, and returns VERIFIED on clean control", async () => {
    const config = validateConfig({ active_preset: "local-only" }).config;
    const artifact = "export function addNumbers(leftVal, rightVal) { return leftVal + rightVal; }";
    const seenRequests = [];

    // 1. Anchored P0 -> REFUTED (anchored: true)
    const anchoredRes = await runCritiqueTool(
      {
        content: "export async function loadRemote(targetUrl) { return fetch(targetUrl); }",
        lenses: ["security"],
        target: "local",
        tier: "deep",
      },
      {
        config,
        candidates: [makeLocalCandidate()],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          callLlm: async (req) => {
            seenRequests.push(req);
            return {
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "REFUTED",
                summary: "Unvalidated SSRF in loadRemote",
                findings: [
                  {
                    severity: "P0",
                    lens: "security",
                    location: "loadRemote",
                    claim: "Unvalidated URL passed directly to fetch",
                    evidence: "return fetch(targetUrl);",
                    patch_guidance: "Validate targetUrl with safeFetch before calling.",
                  },
                ],
              }),
              usage: { promptTokens: 50, completionTokens: 40 },
              estimatedCostUsd: 0,
              latencyMs: 10,
            };
          },
        },
      }
    );

    assert.equal(seenRequests[0].responseFormat, "json");
    assert.ok(seenRequests[0].systemPrompt.includes(CALIBRATION_LINE));
    assert.equal(anchoredRes.verdict, "REFUTED");
    assert.equal(anchoredRes.findings.length, 1);
    assert.equal(anchoredRes.findings[0].severity, "P0");
    assert.equal(anchoredRes.findings[0].anchored, true);
    assert.equal(anchoredRes.per_critic[0].verdict, "REFUTED");

    // 2. Unanchored hallucinated P0 -> downgraded to P1 & VERIFIED_WITH_CAVEATS (anchored: false)
    const hallucinatedRes = await runCritiqueTool(
      {
        content: artifact,
        lenses: ["correctness", "security"],
        target: "local",
        tier: "deep",
      },
      {
        config,
        candidates: [makeLocalCandidate()],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: JSON.stringify({
              verdict: "REFUTED",
              summary: "Hypothetical SQL injection in external caller",
              findings: [
                {
                  severity: "P0",
                  lens: "security",
                  location: "unspecified",
                  claim: "Hypothetical caller passes unescaped SQL query",
                  evidence: "The caller missing input type check for value error",
                  patch_guidance: "Validate caller inputs externally",
                },
              ],
            }),
            usage: { promptTokens: 50, completionTokens: 40 },
            estimatedCostUsd: 0,
            latencyMs: 10,
          }),
        },
      }
    );

    assert.equal(hallucinatedRes.verdict, "VERIFIED_WITH_CAVEATS");
    assert.equal(hallucinatedRes.findings.length, 1);
    assert.equal(hallucinatedRes.findings[0].severity, "P1");
    assert.equal(hallucinatedRes.findings[0].anchored, false);
    assert.equal(hallucinatedRes.per_critic[0].verdict, "VERIFIED_WITH_CAVEATS");

    // 3. Clean 0-finding control -> VERIFIED
    const cleanRes = await runCritiqueTool(
      {
        content: artifact,
        lenses: ["correctness"],
        target: "local",
        tier: "deep",
      },
      {
        config,
        candidates: [makeLocalCandidate()],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: JSON.stringify({
              verdict: "VERIFIED",
              summary: "No defects found.",
              findings: [],
            }),
            usage: { promptTokens: 40, completionTokens: 15 },
            estimatedCostUsd: 0,
            latencyMs: 10,
          }),
        },
      }
    );

    assert.equal(cleanRes.verdict, "VERIFIED");
    assert.deepEqual(cleanRes.findings, []);
    assert.equal(cleanRes.per_critic[0].verdict, "VERIFIED");

    // 4. Direct arbitrateCritiques with { content } downgrades unanchored P0 across critics
    const arb = arbitrateCritiques(
      [
        {
          ok: true,
          backend_used: "local",
          parsed: { verdict: "VERIFIED", summary: "Clean", findings: [] },
        },
        {
          ok: true,
          backend_used: "cloud",
          parsed: {
            verdict: "REFUTED",
            summary: "Invented defect",
            findings: [
              {
                severity: "P0",
                lens: "correctness",
                location: "nonexistent.mjs:42",
                claim: "Caller may pass bad type",
                evidence: "Missing check on caller input value",
                patch_guidance: "Add guard",
              },
            ],
          },
        },
      ],
      { content: artifact }
    );
    assert.equal(arb.verdict, "VERIFIED_WITH_CAVEATS");
    assert.equal(arb.agreement, "split");
    assert.equal(arb.findings[0].severity, "P1");
    assert.equal(arb.findings[0].anchored, false);
  });
});

describe("JSON Grammar Mode & cache_prompt: false", () => {
  it("sends response_format json_object and cache_prompt: false on llama-server, and format: json on Ollama", async () => {
    const llamaBodies = [];
    const llamaRes = await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3.8-27b",
        systemPrompt: "Return JSON",
        userPrompt: "Critique code",
        locality: "local",
        costTier: "free",
        tier: "deep",
        responseFormat: "json",
      },
      {
        safeFetch: async (_url, opts) => {
          llamaBodies.push(JSON.parse(opts.body));
          return {
            ok: true,
            json: async () => ({
              model: "qwen3.8-27b",
              choices: [{ message: { content: '{"verdict":"VERIFIED","findings":[]}' }, finish_reason: "stop" }],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
          };
        },
      }
    );

    assert.equal(llamaRes.ok, true);
    assert.equal(llamaBodies.length, 1);
    assert.deepEqual(llamaBodies[0].response_format, { type: "json_object" });
    assert.equal(llamaBodies[0].cache_prompt, false);

    const ollamaBodies = [];
    const ollamaRes = await callLlm(
      {
        provider: "ollama",
        backend: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5-coder:14b",
        systemPrompt: "Return JSON",
        userPrompt: "Critique code",
        locality: "local",
        costTier: "free",
        tier: "deep",
        responseFormat: "json",
      },
      {
        safeFetch: async (url, opts) => {
          assert.equal(url, "http://127.0.0.1:11434/api/chat");
          ollamaBodies.push(JSON.parse(opts.body));
          return {
            ok: true,
            json: async () => ({
              model: "qwen2.5-coder:14b",
              message: { content: '{"verdict":"VERIFIED","findings":[]}' },
              prompt_eval_count: 20,
              eval_count: 10,
            }),
          };
        },
      }
    );

    assert.equal(ollamaRes.ok, true);
    assert.equal(ollamaBodies.length, 1);
    assert.equal(ollamaBodies[0].format, "json");
  });

  it("retries once without response_format on HTTP 400 (with legacy max_tokens if matched) and preserves fallbackModel", async () => {
    // 1. HTTP 400 on response_format + max_completion_tokens -> retry omits response_format & uses max_tokens
    const retryPayloads = [];
    const retryRes = await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "gpt-4.1",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
        responseFormat: "json",
      },
      {
        safeFetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          retryPayloads.push(body);
          if (retryPayloads.length === 1) {
            return {
              ok: false,
              status: 400,
              text: async () => "Unsupported parameter: max_completion_tokens and response_format",
            };
          }
          return {
            ok: true,
            json: async () => ({
              model: "gpt-4.1",
              choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          };
        },
      }
    );

    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.fallbackUsed, false);
    assert.equal(retryPayloads.length, 2);
    assert.deepEqual(retryPayloads[0].response_format, { type: "json_object" });
    assert.ok("max_completion_tokens" in retryPayloads[0]);
    assert.equal("response_format" in retryPayloads[1], false);
    assert.ok("max_tokens" in retryPayloads[1]);
    assert.equal("max_completion_tokens" in retryPayloads[1], false);

    // 2. Retry still returns HTTP 400/404 -> falls back to fallbackModel
    const fallbackPayloads = [];
    const fbRes = await callLlm(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "test-key",
        model: "bad-primary-model",
        fallbackModel: "gpt-4.1-mini",
        fallbackCostTier: "low",
        systemPrompt: "sys",
        userPrompt: "usr",
        locality: "cloud",
        costTier: "low",
        responseFormat: "json",
      },
      {
        safeFetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          fallbackPayloads.push(body);
          if (body.model === "bad-primary-model") {
            return {
              ok: false,
              status: 400,
              text: async () => "invalid model or response_format",
            };
          }
          return {
            ok: true,
            json: async () => ({
              model: "gpt-4.1-mini",
              choices: [{ message: { content: '{"fallback":true}' }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          };
        },
      }
    );

    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.fallbackUsed, true);
    assert.equal(fbRes.model, "gpt-4.1-mini");
    assert.equal(fallbackPayloads.length, 3);
    assert.equal(fallbackPayloads[0].model, "bad-primary-model");
    assert.deepEqual(fallbackPayloads[0].response_format, { type: "json_object" });
    assert.equal(fallbackPayloads[1].model, "bad-primary-model");
    assert.equal("response_format" in fallbackPayloads[1], false);
    assert.equal(fallbackPayloads[2].model, "gpt-4.1-mini");
  });
});

describe("Hot-Server GPU Utilization Self-Contention Fix", () => {
  it("allows managedServerActive at 90% GPU util while blocking cold starts at 80% external load", () => {
    const strictConfig = {
      ...DEFAULT_CONFIG,
      min_free_vram_mib: 4096,
      max_gpu_util_pct: 50,
    };

    const hotBusyGpu = {
      accelerator: "nvidia",
      gpu_count: 1,
      free_vram_mib: 1200,
      gpu_utilization_pct: 90,
    };

    // Managed hot server passes both VRAM and GPU util checks
    assert.equal(
      checkHardwareHeadroom(hotBusyGpu, strictConfig, { managedServerActive: true }).ok,
      true
    );

    // Preserves existing contract: serverAlreadyHot alone still enforces max_gpu_util_pct
    assert.equal(
      checkHardwareHeadroom(hotBusyGpu, strictConfig, { serverAlreadyHot: true }).ok,
      false
    );

    // Cold start (managedServerActive: false) at 80% external GPU load is blocked
    const externalLoadGpu = {
      accelerator: "nvidia",
      gpu_count: 1,
      free_vram_mib: 16000,
      gpu_utilization_pct: 80,
    };
    const coldCheck = checkHardwareHeadroom(externalLoadGpu, strictConfig, {
      managedServerActive: false,
    });
    assert.equal(coldCheck.ok, false);
    assert.match(coldCheck.reason || "", /GPU busy/i);
  });

  it("filterEligibleCandidates & routeAndExecute allow running managed server despite negative-cached reachable: false, and block cold starts", async () => {
    const cfg = validateConfig({
      active_preset: "local-only",
      min_free_vram_mib: 4096,
      max_gpu_util_pct: 50,
      local_backends: [
        {
          id: "llama-server",
          backend: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          enabled: true,
          fast_model: "gemma4-26b",
          deep_model: "qwen3.8-27b",
          auto_manage: false,
        },
      ],
    }).config;

    // 1. Negative-cached probe (reachable: false) -> probed_reachable: false
    const negativeCachedCandidates = buildCandidateDescriptors({
      config: cfg,
      discoveredEndpoints: [
        {
          id: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          reachable: false,
          models: [],
        },
      ],
    });
    assert.equal(negativeCachedCandidates[0].reachable, false);
    assert.equal(negativeCachedCandidates[0].probed_reachable, false);

    const busyGpu90 = {
      accelerator: "nvidia",
      gpu_count: 1,
      free_vram_mib: 1500,
      gpu_utilization_pct: 90,
    };

    const mockRunningManager = {
      getManagedState: () => ({
        "llama-server": {
          backendId: "llama-server",
          baseUrl: "http://127.0.0.1:8080/v1",
          running: true,
          activeCalls: 0,
        },
      }),
    };

    // Running managed server bypasses VRAM & GPU util self-contention and marks candidate reachable: true
    const hotFiltered = filterEligibleCandidates({
      candidates: negativeCachedCandidates,
      config: cfg,
      hardware: busyGpu90,
      localManager: mockRunningManager,
    });
    assert.equal(hotFiltered.eligible.length, 2);
    assert.equal(hotFiltered.eligible[0].reachable, true);

    // End-to-end routeAndExecute succeeds on sequential call with running localManager at 90% GPU util
    let seenResponseFormat = null;
    const routed = await routeAndExecute(
      {
        task: "Run sequential local critique",
        tier: "deep",
        responseFormat: "json",
      },
      {
        config: cfg,
        hardware: busyGpu90,
        localManager: mockRunningManager,
        discoveredEndpoints: [
          {
            id: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            reachable: false,
            models: [],
          },
        ],
        deps: {
          callLlm: async (req) => {
            seenResponseFormat = req.responseFormat;
            return {
              ok: true,
              model: req.model,
              text: '{"verdict":"VERIFIED","findings":[]}',
              usage: { promptTokens: 20, completionTokens: 10 },
              estimatedCostUsd: 0,
              latencyMs: 5,
            };
          },
        },
      }
    );
    assert.equal(routed.ok, true);
    assert.equal(seenResponseFormat, "json");

    // 2. Cold start (not managed-running, not probed_reachable) blocked at 80% external GPU load
    const externalLoadGpu80 = {
      accelerator: "nvidia",
      gpu_count: 1,
      free_vram_mib: 16000,
      gpu_utilization_pct: 80,
    };
    const mockIdleManager = {
      getManagedState: () => ({}),
    };
    const coldFiltered = filterEligibleCandidates({
      candidates: negativeCachedCandidates,
      config: cfg,
      hardware: externalLoadGpu80,
      localManager: mockIdleManager,
    });
    assert.equal(coldFiltered.eligible.length, 0);
    assert.equal(coldFiltered.rejected.length, 2);
    assert.equal(coldFiltered.rejected[0].code, "HARDWARE_HEADROOM");

    // 3. Unmanaged externally reachable server at 90% GPU util MUST be rejected with HARDWARE_HEADROOM
    const probedHotCandidates = buildCandidateDescriptors({
      config: cfg,
      discoveredEndpoints: [
        {
          id: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          reachable: true,
          models: [{ id: "qwen3.8-27b", context_window: 65536 }],
        },
      ],
    });
    assert.equal(probedHotCandidates[0].probed_reachable, true);
    const probedBusyFiltered = filterEligibleCandidates({
      candidates: probedHotCandidates,
      config: cfg,
      hardware: busyGpu90,
      localManager: mockIdleManager,
    });
    assert.equal(probedBusyFiltered.eligible.length, 0);
    assert.equal(probedBusyFiltered.rejected.length, 2);
    assert.equal(probedBusyFiltered.rejected[0].code, "HARDWARE_HEADROOM");

    // Unmanaged reachable server at low GPU util still passes via serverAlreadyHot (even with low free VRAM)
    const hotIdleGpu20 = {
      accelerator: "nvidia",
      gpu_count: 1,
      free_vram_mib: 1500,
      gpu_utilization_pct: 20,
    };
    const probedIdleFiltered = filterEligibleCandidates({
      candidates: probedHotCandidates,
      config: cfg,
      hardware: hotIdleGpu20,
      localManager: mockIdleManager,
    });
    assert.equal(probedIdleFiltered.eligible.length, 2);

    // Running localManager server (managedServerActive: true) IS allowed at 90% GPU util
    const managedBusyFiltered = filterEligibleCandidates({
      candidates: probedHotCandidates,
      config: cfg,
      hardware: busyGpu90,
      localManager: mockRunningManager,
    });
    assert.equal(managedBusyFiltered.eligible.length, 2);
  });
});

describe("P1 Security, Timeout, Headroom & Budget Hard-Cap Regression Tests", () => {
  it("P1-1: scans systemPrompt (accept/constraints) for secrets, blocks cloud egress by default, and redacts when opted out", async () => {
    const skSecret = tok("sk-", "proj-SysPromptLeakTest998877665544");
    const ghSecret = tok("ghp_", "SysPromptGitHubToken112233445566778899");
    const pgSecret = tok("postgres://", "svc:SysPromptPgPass7766@db.internal:5432/prod");

    const cloudCandidate = {
      candidate_id: "openai:deep",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "test-key",
      model: "gpt-4.1-mini",
      modalities: ["text"],
      locality: "cloud",
      cost_tier: "low",
      tier: "deep",
      context_window: 128000,
      reachable: true,
    };

    // 1. Default block_cloud_on_secret: true -> blocks cloud egress with 0 calls
    let cloudCalls = 0;
    const strictCloudCfg = validateConfig({
      active_preset: "budget-hybrid",
      block_cloud_on_secret: true,
      max_cost_usd: 0.5,
    }).config;

    await assert.rejects(
      () =>
        runDelegateTool(
          {
            task: "Summarize release notes",
            accept: `Verify token ${skSecret} is rotated`,
            constraints: [`Never expose ${ghSecret}`, `DB ${pgSecret} stays private`],
            tier: "deep",
          },
          {
            config: strictCloudCfg,
            candidates: [cloudCandidate],
            hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
            deps: {
              callLlm: async () => {
                cloudCalls += 1;
                return { ok: true, model: "gpt-4.1-mini", text: "should not run", usage: {} };
              },
            },
          }
        ),
      (err) => err?.code === "AIRLOCK_SECRET_DETECTED" && err?.secretDetected === true
    );
    assert.equal(cloudCalls, 0);

    // 2. Opted-out block_cloud_on_secret: false -> redacts systemPrompt before cloud egress
    const redactCloudCfg = validateConfig({
      active_preset: "budget-hybrid",
      block_cloud_on_secret: false,
      max_cost_usd: 0.5,
    }).config;

    let capturedSystemPrompt = "";
    const redactedRes = await runDelegateTool(
      {
        task: "Summarize release notes",
        accept: `Verify token ${skSecret} is rotated`,
        constraints: [`Never expose ${ghSecret}`, `DB ${pgSecret} stays private`],
        tier: "deep",
      },
      {
        config: redactCloudCfg,
        candidates: [cloudCandidate],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          callLlm: async (req) => {
            capturedSystemPrompt = req.systemPrompt;
            return {
              ok: true,
              model: req.model,
              text: "Redacted summary",
              usage: { promptTokens: 40, completionTokens: 10 },
              estimatedCostUsd: 0.001,
              latencyMs: 5,
            };
          },
        },
      }
    );

    assert.equal(redactedRes.ok, true);
    assert.equal(redactedRes.provenance.secret_detected, true);
    assert.ok(redactedRes.provenance.redactions_applied >= 3);
    assert.equal(capturedSystemPrompt.includes(skSecret), false);
    assert.equal(capturedSystemPrompt.includes(ghSecret), false);
    assert.equal(capturedSystemPrompt.includes("SysPromptPgPass7766"), false);
  });

  it("P1-2: distinguishes internal LLM/adapter timeouts from client cancellation across router, ledger, and MCP server", async () => {
    const hangingFetch = (_url, opts) =>
      new Promise((_resolve, reject) => {
        const onAbort = () => {
          const e = new Error("The operation was aborted");
          e.name = "AbortError";
          reject(e);
        };
        if (opts?.signal?.aborted) return onAbort();
        opts?.signal?.addEventListener("abort", onAbort, { once: true });
      });

    // 1. All 4 LLM providers return LLM_TIMEOUT (aborted: false) on internal timeout
    const providerRequests = [
      { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", locality: "cloud", costTier: "low" },
      { provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-3-5-haiku-latest", locality: "cloud", costTier: "low" },
      { provider: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash", locality: "cloud", costTier: "low" },
      { provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5-coder:7b", locality: "local", costTier: "free" },
    ];
    for (const req of providerRequests) {
      await assert.rejects(
        () =>
          callLlm(
            { ...req, systemPrompt: "sys", userPrompt: "hi", timeoutMs: 25 },
            { safeFetch: hangingFetch }
          ),
        (err) => err?.code === "LLM_TIMEOUT" && err?.aborted === false && err?.name !== "AbortError"
      );
    }

    // Parent signal abort still marks err.aborted === true
    const parentAc = new AbortController();
    setTimeout(() => parentAc.abort(new Error("user cancelled")), 15);
    await assert.rejects(
      () =>
        callLlm(
          {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1-mini",
            systemPrompt: "sys",
            userPrompt: "hi",
            timeoutMs: 5000,
            signal: parentAc.signal,
          },
          { safeFetch: hangingFetch }
        ),
      (err) => err?.aborted === true
    );

    // 2. HTTP adapter timeout returns ADAPTER_TIMEOUT (aborted: false), while parent abort returns aborted: true
    const httpAdapter = {
      id: "slow-http",
      type: "http",
      url: "https://compute.example.com/run",
      enabled: true,
      timeout_ms: 25,
      capabilities: { modalities: ["compute"], locality: "adapter", cost_tier: "free", tier: "compute" },
    };
    await assert.rejects(
      () =>
        executeAdapter(
          {
            adapter: httpAdapter,
            operation: "dispatch",
            payload: {},
            config: { privacy_mode: "hybrid", allow_adapters: true },
          },
          { safeFetch: hangingFetch }
        ),
      (err) => err?.code === "ADAPTER_TIMEOUT" && err?.aborted === false && err?.name !== "AbortError"
    );

    const adapterAc = new AbortController();
    setTimeout(() => adapterAc.abort(new Error("cancel adapter")), 15);
    await assert.rejects(
      () =>
        executeAdapter(
          {
            adapter: { ...httpAdapter, timeout_ms: 5000 },
            operation: "dispatch",
            payload: {},
            config: { privacy_mode: "hybrid", allow_adapters: true },
            signal: adapterAc.signal,
          },
          { safeFetch: hangingFetch }
        ),
      (err) => err?.aborted === true
    );

    // 3. Router escalates past LLM_TIMEOUT, ledger trips circuit breaker after 3 timeouts, and MCP server replies with isError: true
    const dir = makeTempDir("fusion-timeout-");
    try {
      const ledger = createLedger({ configDir: dir, failureThreshold: 3, cooldownMs: 60_000 });
      const cfg = validateConfig({ active_preset: "local-only", timeout_ms: 25, max_escalations: 1 }).config;

      const slowPrimary = makeLocalCandidate({
        candidate_id: "slow:fast",
        backend_id: "slow",
        provider: "ollama",
        backend: "ollama",
        base_url: "http://127.0.0.1:11434/v1",
        model: "slow-model",
        tier: "fast",
      });
      const healthyFallback = makeLocalCandidate({
        candidate_id: "backup:deep",
        backend_id: "backup",
        provider: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        model: "backup-model",
        tier: "deep",
      });

      const seenUrls = [];
      const escalatedRes = await routeAndExecute(
        { task: "Recover from primary timeout", tier: "fast", escalate: true },
        {
          config: cfg,
          ledger,
          candidates: [slowPrimary, healthyFallback],
          hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
          deps: {
            safeFetch: (url, opts) => {
              seenUrls.push(url);
              if (url.includes("11434")) return hangingFetch(url, opts);
              return Promise.resolve({
                ok: true,
                json: async () => ({
                  model: "backup-model",
                  choices: [{ message: { content: "Fallback succeeded after timeout" }, finish_reason: "stop" }],
                  usage: { prompt_tokens: 10, completion_tokens: 8 },
                }),
              });
            },
          },
        }
      );

      assert.equal(escalatedRes.ok, true);
      assert.equal(escalatedRes.escalated, true);
      assert.equal(escalatedRes.backend_used, "backup");
      assert.equal(seenUrls.length, 2);
      assert.equal(escalatedRes.escalation_chain[0].status, "failed");

      // 2 more timeouts on "slow" (total 3 consecutive) -> opens circuit breaker
      for (let i = 0; i < 2; i += 1) {
        await assert.rejects(
          () =>
            routeAndExecute(
              { task: `Timeout ${i + 2}`, tier: "fast", escalate: false },
              {
                config: cfg,
                ledger,
                candidates: [slowPrimary],
                hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
                deps: { safeFetch: hangingFetch },
              }
            ),
          (err) => err?.code === "LLM_TIMEOUT"
        );
      }
      assert.equal(ledger.isCircuitOpen("slow").open, true);

      // MCP server MUST reply (not return null / hang) on LLM_TIMEOUT when client did NOT cancel
      const emitted = [];
      const mcpLedger = createLedger({ configDir: dir, failureThreshold: 5 });
      const server = createMcpServer({
        config: cfg,
        ledger: mcpLedger,
        candidates: [slowPrimary],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        send: (msg) => emitted.push(msg),
        deps: { safeFetch: hangingFetch },
      });

      const timeoutReply = await server.handleMessage({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "fusion_delegate", arguments: { task: "Trigger timeout" } },
      });

      assert.ok(timeoutReply, "MCP server must send a reply on LLM_TIMEOUT instead of returning null");
      assert.equal(timeoutReply.id, 77);
      assert.equal(timeoutReply.result.isError, true);
      assert.equal(timeoutReply.result.structuredContent, undefined);
      assert.equal(JSON.parse(timeoutReply.result.content[0].text).code, "LLM_TIMEOUT");
      assert.equal(emitted.length, 1);

      // MCP server MUST also reply on ADAPTER_TIMEOUT via fusion_dispatch
      const adapterCfg = validateConfig({
        active_preset: "research-multicloud",
        adapters: [httpAdapter],
      }).config;
      const adapterEmitted = [];
      const adapterServer = createMcpServer({
        config: adapterCfg,
        ledger: mcpLedger,
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        send: (msg) => adapterEmitted.push(msg),
        deps: { safeFetch: hangingFetch },
      });
      const adapterTimeoutReply = await adapterServer.handleMessage({
        jsonrpc: "2.0",
        id: 78,
        method: "tools/call",
        params: {
          name: "fusion_dispatch",
          arguments: { adapter_id: "slow-http", operation: "dispatch", payload: {} },
        },
      });
      assert.ok(adapterTimeoutReply, "MCP server must send a reply on ADAPTER_TIMEOUT");
      assert.equal(adapterTimeoutReply.result.isError, true);
      assert.equal(adapterTimeoutReply.result.structuredContent, undefined);
      assert.equal(JSON.parse(adapterTimeoutReply.result.content[0].text).code, "ADAPTER_TIMEOUT");
      assert.equal(adapterEmitted.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1-4: enforces max_cost_usd hard cap using worst-case maxTokens across retries and escalation hops", async () => {
    // 1. Pre-flight estimateRequestCostUsd uses 4096 default completion tokens for cloud (not 1024)
    const defaultCloudEst = estimateRequestCostUsd({
      locality: "cloud",
      costTier: "frontier",
      inputChars: 4000, // 1000 input tokens ($0.003) + 4096 output tokens ($0.06144) = $0.06444
    });
    assert.ok(defaultCloudEst >= 0.064, `Expected worst-case >= $0.064, got ${defaultCloudEst}`);

    const explicitMaxEst = estimateRequestCostUsd({
      locality: "cloud",
      costTier: "frontier",
      inputChars: 4000,
      maxTokens: 8192,
    });
    assert.ok(explicitMaxEst >= 0.125, `Expected 8192-token worst-case >= $0.125, got ${explicitMaxEst}`);

    // 2. Cumulative escalation hop cap in routeAndExecute: each frontier hop is ~$0.062, cap is $0.08
    const capCfg = validateConfig({
      active_preset: "budget-hybrid",
      max_cost_usd: 0.08,
      max_escalations: 2,
    }).config;

    const frontierA = {
      candidate_id: "openai:frontier",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "test-key",
      model: "gpt-5",
      modalities: ["text"],
      locality: "cloud",
      cost_tier: "frontier",
      tier: "frontier",
      context_window: 200000,
      reachable: true,
    };
    const frontierB = {
      ...frontierA,
      candidate_id: "anthropic:frontier",
      backend_id: "anthropic",
      backend: "anthropic",
      provider: "anthropic",
      base_url: "https://api.anthropic.com/v1",
      model: "claude-sonnet-4",
    };

    const hopsDispatched = [];
    await assert.rejects(
      () =>
        routeAndExecute(
          {
            task: "Escalate across frontier backends",
            tier: "frontier",
            escalate: true,
            shouldEscalate: () => ({ escalate: true, reason: "Refusal" }),
          },
          {
            config: capCfg,
            candidates: [frontierA, frontierB],
            hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
            deps: {
              callLlm: async (req) => {
                hopsDispatched.push(req.model);
                return {
                  ok: true,
                  model: req.model,
                  text: "[UNCERTAIN_REFUSAL] need higher confidence",
                  usage: { promptTokens: 1000, completionTokens: 2000 },
                  estimatedCostUsd: 0.033,
                  latencyMs: 10,
                };
              },
            },
          }
        ),
      (err) => err?.code === "BUDGET_CAP_EXCEEDED"
    );
    assert.deepEqual(hopsDispatched, ["gpt-5"], "Second paid hop must be blocked before dispatch");

    // 3. callLlm blocks reasoning-token 8192 retry when cumulative worst-case exceeds maxCostUsd
    let reasoningFetches = 0;
    await assert.rejects(
      () =>
        callLlm(
          {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "test-key",
            model: "o3-mini",
            systemPrompt: "sys",
            userPrompt: "solve",
            locality: "cloud",
            costTier: "frontier",
            maxTokens: 4096,
            maxCostUsd: 0.08, // covers 1x 4096 (~$0.062) but NOT +8192 retry (~$0.123)
          },
          {
            safeFetch: async () => {
              reasoningFetches += 1;
              return {
                ok: true,
                json: async () => ({
                  model: "o3-mini",
                  choices: [{ message: { content: "" }, finish_reason: "length" }],
                  usage: { prompt_tokens: 100, completion_tokens: 4096 },
                }),
              };
            },
          }
        ),
      (err) => err?.code === "BUDGET_CAP_EXCEEDED"
    );
    assert.equal(reasoningFetches, 1, "Reasoning retry must not dispatch past maxCostUsd");

    // 4. callLlm blocks fallbackModel retry when cumulative worst-case exceeds maxCostUsd
    let fallbackFetches = 0;
    await assert.rejects(
      () =>
        callLlm(
          {
            provider: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "test-key",
            model: "missing-frontier",
            fallbackModel: "gpt-5",
            systemPrompt: "sys",
            userPrompt: "solve",
            locality: "cloud",
            costTier: "frontier",
            maxTokens: 4096,
            maxCostUsd: 0.08, // covers 1x 4096 (~$0.062) but NOT 2x 4096 (~$0.123)
          },
          {
            safeFetch: async () => {
              fallbackFetches += 1;
              return {
                ok: false,
                status: 404,
                text: async () => "model not found",
              };
            },
          }
        ),
      (err) => err?.code === "BUDGET_CAP_EXCEEDED"
    );
    assert.equal(fallbackFetches, 1, "fallbackModel retry must not dispatch past maxCostUsd");
  });
});

describe("T04 Prose / Research Shortlist Critique Calibration", () => {
  it("adds prose caveat checklist while preserving CALIBRATION_LINE and anchors item IDs", async () => {
    const config = validateConfig({ active_preset: "local-only" }).config;
    const shortlist = [
      "# Research Shortlist",
      "- c059: Local 19.4 GB video model baseline proposed for a 12 GB RTX 5070 laptop GPU.",
      "- c061: Multi-repo tool suite claiming permissive reuse without per-repo license verification.",
    ].join("\n");

    let seenReq = null;
    const res = await runCritiqueTool(
      {
        content: shortlist,
        lenses: ["correctness", "hallucination", "scope_drift"],
        target: "local",
        tier: "deep",
      },
      {
        config,
        candidates: [makeLocalCandidate()],
        hardware: { accelerator: "cpu-only", gpu_count: 0, gpus: [] },
        deps: {
          callLlm: async (req) => {
            seenReq = req;
            return {
              ok: true,
              model: req.model,
              text: JSON.stringify({
                verdict: "VERIFIED_WITH_CAVEATS",
                summary: "Shortlist contains VRAM and license verification caveats.",
                findings: [
                  {
                    severity: "P1",
                    lens: "correctness",
                    location: "c059",
                    claim: "19.4 GB baseline exceeds 12 GB RTX 5070 VRAM without quantization.",
                    evidence: "19.4 GB video model baseline proposed for a 12 GB RTX 5070",
                    patch_guidance: "Specify quantized footprint or offload plan.",
                  },
                  {
                    severity: "P2",
                    lens: "hallucination",
                    location: "c061",
                    claim: "Per-repo license check is missing.",
                    evidence: "without per-repo license verification",
                    patch_guidance: "Verify LICENSE file in each repo.",
                  },
                ],
              }),
              usage: { promptTokens: 80, completionTokens: 60 },
              estimatedCostUsd: 0,
              latencyMs: 10,
            };
          },
        },
      }
    );

    assert.ok(seenReq.systemPrompt.includes(CALIBRATION_LINE));
    assert.match(seenReq.systemPrompt, /Prose \/ Proposal \/ Research Shortlist Caveat Checklist/i);
    assert.equal(seenReq.reasoningEffort, "medium");
    assert.equal(res.verdict, "VERIFIED_WITH_CAVEATS");
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].anchored, true);
    assert.equal(res.findings[1].anchored, true);
  });
});
