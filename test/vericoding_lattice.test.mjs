import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMcpServer } from "../src/mcp/server.mjs";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { createProofReceipt, verifyProofReceipt } from "../src/observability/proof_receipt.mjs";
import { routeAndExecute } from "../src/router/capability_router.mjs";
import { deriveDispatchLatticeInput, evaluateAirlock } from "../src/safety/airlock.mjs";
import {
  CONFIDENTIALITY,
  DATA_CLASSES,
  INTEGRITY,
  ROUTE_TIERS,
  createInFlightLedger,
  evaluateDispatchLattice,
  hashToolsManifest,
} from "../src/safety/policy_lattice.mjs";
import { fastestOfFive } from "./helpers/steady_time.mjs";

// Made-up project names, set the way a user would set them in their own config.
const RULES = {
  local_only: ["acme-secret"],
  no_free_cloud: ["acme-shop", "acme-mg", "acme-books"],
  no_qwen: ["lab-notes"],
};

test("exhaustive finite-domain FIDES x billing-tier x GPU lattice (108 combinations)", () => {
  let count = 0;
  const sweep = () => {
    count = 0;
    for (const dataClass of DATA_CLASSES) {
      for (const confidentiality of CONFIDENTIALITY) {
        for (const integrity of INTEGRITY) {
          for (const routeTier of ROUTE_TIERS) {
            for (const gpuCount of [0, 1, 2]) {
              count += 1;
              const res = evaluateDispatchLattice({
                dataClass,
                confidentiality,
                integrity,
                routeTier,
                gpuCount,
                requestedConcurrency: 4,
                inFlightRequests: 0,
                maxBudgetUsd: 10,
                reservedInFlightUsd: 0,
                estimatedCallUsd: 0.25,
              });

              if (dataClass === "COMMERCIAL" && routeTier === "FREE_TRAINING_LOGGED") {
                assert.equal(res.allowed, false);
                assert.equal(res.reason, "DENY_BILLING_TIER_CONTAMINATION");
              } else if (
                confidentiality === "PRIVATE" &&
                integrity === "UNTRUSTED" &&
                routeTier !== "LOCAL_AIRGAP"
              ) {
                assert.equal(res.allowed, false);
                assert.equal(res.reason, "DENY_LETHAL_TRIFECTA_EGRESS");
              } else {
                assert.equal(res.allowed, true);
                assert.equal(res.queued, false);
                assert.equal(res.reason, "ALLOW");
                assert.equal(
                  res.effectiveConcurrency,
                  routeTier === "LOCAL_AIRGAP" && gpuCount <= 1 ? 1 : 4
                );
              }
            }
          }
        }
      }
    }

  };
  // A few milliseconds. Only a pause of the machine takes longer, and not five times in a row.
  const elapsedMs = fastestOfFive(sweep);
  assert.equal(count, 108);
  assert.ok(elapsedMs < 200, `Lattice sweep took ${elapsedMs.toFixed(2)}ms (expected < 200ms)`);
});

test("commercial repos, no_qwen lock, malformed labels, and single-GPU queue", () => {
  for (const repoName of ["Acme-Secret/web", "Acme-Shop/core", "acme-mg", "acme-books"]) {
    const res = evaluateDispatchLattice({
      dataClass: "COMMERCIAL",
      confidentiality: "PRIVATE",
      integrity: "TRUSTED",
      routeTier: "FREE_TRAINING_LOGGED",
      repoName,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.reason, "DENY_BILLING_TIER_CONTAMINATION");
  }

  const qwenLock = evaluateDispatchLattice({
    dataClass: "PERSONAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "LOCAL_AIRGAP",
    repoName: "C:\\GitHub\\lab-notes\\study-1",
    noQwen: deriveDispatchLatticeInput({ config: { project_rules: RULES }, repoName: "C:\\GitHub\\lab-notes\\study-1" }).noQwen,
    modelId: "Qwen4-35B-A3B",
  });
  assert.equal(qwenLock.allowed, false);
  assert.equal(qwenLock.reason, "DENY_REPO_MODEL_POLICY_LOCK");

  const gemmaOk = evaluateDispatchLattice({
    dataClass: "PERSONAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "LOCAL_AIRGAP",
    repoName: "C:\\GitHub\\lab-notes\\study-1",
    noQwen: deriveDispatchLatticeInput({ config: { project_rules: RULES }, repoName: "C:\\GitHub\\lab-notes\\study-1" }).noQwen,
    modelId: "Gemma-4-26B-A4B",
  });
  assert.equal(gemmaOk.allowed, true);

  for (const bad of [
    { dataClass: "UNKNOWN" },
    { dataClass: null },
    { confidentiality: "SECRET" },
    { integrity: "MAYBE" },
    { routeTier: "FREE_PLUS" },
    { maxBudgetUsd: Number.NaN },
    { reservedInFlightUsd: -1 },
    { estimatedCallUsd: Number.POSITIVE_INFINITY },
    { gpuCount: Number.NaN },
    { gpuCount: -1 },
    { requestedConcurrency: Number.NaN },
    { requestedConcurrency: 0 },
    { inFlightRequests: Number.NaN },
  ]) {
    const res = evaluateDispatchLattice(bad);
    assert.equal(res.allowed, false);
    assert.equal(res.reason, "DENY_MALFORMED_POLICY_LABEL");
  }

  // Omitted defaults fail closed on external routes
  assert.equal(evaluateDispatchLattice({ routeTier: "FREE_TRAINING_LOGGED" }).allowed, false);
  assert.equal(evaluateDispatchLattice({ routeTier: "PAID_ZERO_RETENTION", maxBudgetUsd: 0 }).allowed, false);
  assert.equal(
    evaluateDispatchLattice({
      dataClass: "COMMERCIAL",
      confidentiality: "PUBLIC",
      integrity: "TRUSTED",
      routeTier: "PAID_ZERO_RETENTION",
      maxBudgetUsd: 0,
      estimatedCallUsd: 0,
    }).reason,
    "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED"
  );

  const queued = evaluateDispatchLattice({
    dataClass: "PERSONAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "LOCAL_AIRGAP",
    gpuCount: 1,
    inFlightRequests: 1,
    requestedConcurrency: 8,
  });
  assert.equal(queued.allowed, true);
  assert.equal(queued.queued, true);
  assert.equal(queued.effectiveConcurrency, 1);
  assert.equal(queued.reason, "SERIALIZE_SINGLE_GPU_QUEUE");

  const clamped = evaluateDispatchLattice({
    dataClass: "PUBLIC",
    confidentiality: "PUBLIC",
    integrity: "TRUSTED",
    routeTier: "PAID_ZERO_RETENTION",
    maxBudgetUsd: 5,
    requestedConcurrency: 32,
  });
  assert.equal(clamped.allowed, true);
  assert.equal(clamped.effectiveConcurrency, 8);
});

test("createInFlightLedger enforces ::request-time budget and single-GPU accounting", () => {
  const inflight = createInFlightLedger();
  const r1 = inflight.reserve("req-1", {
    dataClass: "COMMERCIAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "PAID_ZERO_RETENTION",
    maxBudgetUsd: 1.0,
    estimatedCallUsd: 0.6,
  });
  assert.equal(r1.allowed, true);
  assert.equal(inflight.snapshot().reservedUsd, 0.6);

  // Second concurrent $0.60 call denied BEFORE first resolves
  const r2 = inflight.reserve("req-2", {
    dataClass: "COMMERCIAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "PAID_ZERO_RETENTION",
    maxBudgetUsd: 1.0,
    estimatedCallUsd: 0.6,
  });
  assert.equal(r2.allowed, false);
  assert.equal(r2.reason, "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED");

  // Duplicate id rejected
  const dup = inflight.reserve("req-1", { routeTier: "LOCAL_AIRGAP" });
  assert.equal(dup.allowed, false);
  assert.equal(dup.reason, "DENY_DUPLICATE_OR_MISSING_REQUEST_ID");

  // Local single-GPU serialization
  const l1 = inflight.reserve("loc-1", { routeTier: "LOCAL_AIRGAP", gpuCount: 1 });
  const l2 = inflight.reserve("loc-2", { routeTier: "LOCAL_AIRGAP", gpuCount: 1 });
  assert.equal(l1.queued, false);
  assert.equal(l2.queued, true);
  assert.equal(inflight.snapshot().inFlightLocal, 2);

  assert.equal(inflight.release("loc-1"), true);
  assert.equal(inflight.release("loc-1"), false);
  assert.equal(inflight.release("req-1"), true);
  assert.equal(inflight.snapshot().reservedUsd, 0);
});

test("hashToolsManifest is order-invariant and detects single-character rug-pull edits", () => {
  const toolA = { name: "alpha", description: "Read data", inputSchema: { type: "object" } };
  const toolB = { name: "beta", description: "Write data", inputSchema: { type: "object" } };
  const h1 = hashToolsManifest([toolA, toolB]);
  const h2 = hashToolsManifest([toolB, toolA]);
  const h3 = hashToolsManifest([{ ...toolA, description: "Read datb" }, toolB]);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);

  const server = createMcpServer({
    config: validateConfig({ active_preset: "local-only" }).config,
    send: () => {},
  });
  assert.match(server.context.getToolsManifestHash(), /^[0-9a-f]{64}$/);
});

test("proof_receipt HMAC/SHA-256 verification detects tampering and stays isolated from scorecard", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-receipt-ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const receipt = createProofReceipt({
    gitHead: "efd2e7d",
    specPath: "spec_lock.json",
    specSha256: "a".repeat(64),
    diffSha256: "b".repeat(64),
    surfaceA: "PASS",
    surfaceB: "PASS",
    surfaceC: "PASS_0_SURVIVORS",
    claimCheckVerdict: "CONFIRMED",
    informalizerModelId: "gemma4-26b",
    criticModelId: "muse-glimmer-1.5-30b",
    hmacSecret: "local-hmac-key",
  });

  assert.equal(receipt.integrity_mode, "hmac-sha256");
  assert.equal(verifyProofReceipt(receipt, { hmacSecret: "local-hmac-key" }).ok, true);
  assert.equal(verifyProofReceipt(receipt).reason, "HMAC_SECRET_REQUIRED");
  assert.equal(verifyProofReceipt(receipt, { hmacSecret: "wrong-key" }).reason, "DIGEST_MISMATCH");

  const tampered = { ...receipt, git_head: "deadbeef" };
  assert.equal(verifyProofReceipt(tampered, { hmacSecret: "local-hmac-key" }).reason, "DIGEST_MISMATCH");

  const shaReceipt = createProofReceipt({
    gitHead: "efd2e7d",
    specPath: "spec_lock.json",
    specSha256: "c".repeat(64),
    diffSha256: "d".repeat(64),
  });
  assert.equal(shaReceipt.integrity_mode, "sha256");
  assert.equal(verifyProofReceipt(shaReceipt).ok, true);
  // HMAC downgrade blocked when caller supplies hmacSecret
  assert.equal(verifyProofReceipt(shaReceipt, { hmacSecret: "local-hmac-key" }).reason, "HMAC_MODE_REQUIRED");
  assert.equal(verifyProofReceipt({ ...receipt, schema_version: "bad" }).reason, "INVALID_SCHEMA_VERSION");
  assert.equal(verifyProofReceipt({ ...receipt, git_head: "" }).reason, "MISSING_GIT_HEAD");
  assert.equal(verifyProofReceipt({ ...receipt, spec_path: "" }).reason, "MISSING_SPEC_PATH");
  assert.equal(verifyProofReceipt({ ...receipt, spec_sha256: "short" }).reason, "INVALID_SPEC_SHA256");
  assert.equal(verifyProofReceipt({ ...receipt, diff_sha256: "short" }).reason, "INVALID_DIFF_SHA256");
  assert.equal(verifyProofReceipt({ ...receipt, integrity_digest: "xyz" }).reason, "INVALID_DIGEST_FORMAT");
  assert.equal(verifyProofReceipt({ ...receipt, integrity_mode: "md5" }).reason, "UNSUPPORTED_INTEGRITY_MODE");
  assert.equal(verifyProofReceipt(null).reason, "RECEIPT_NOT_OBJECT");

  const ledger = createLedger({ configDir: dir });
  ledger.recordProofReceipt(receipt);
  assert.equal(ledger.recordProofReceipt([]), null);
  for (let i = 0; i < 6; i += 1) {
    ledger.recordEvent({
      tool: "fusion_critique",
      backend_id: "llama-server",
      model: "qwen3.8-27b",
      locality: "local",
      tier: "deep",
      ok: true,
      prompt_tokens: 100,
      completion_tokens: 50,
    });
  }

  assert.equal(ledger.getScorecard().total_calls, 6);
  assert.equal(ledger.getSessionStats().total_calls, 6);
  // readProofReceipts scans past newer call events
  assert.equal(ledger.readProofReceipts({ limit: 2 }).length, 1);
  assert.equal(ledger.readProofReceipts({ limit: 2 })[0].integrity_digest, receipt.integrity_digest);
});

test("live routeAndExecute enforces lattice denials pre-dispatch and releases reservations on throw/abort", async () => {
  const hw = { gpuVendor: "nvidia", gpuCount: 1, gpus: [{ index: 0 }] };
  const paidCfg = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    local_backends: [],
    cloud_providers: {
      gemini: {
        enabled: true,
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-3.5-flash-lite",
        frontier_model: "",
        api_key_env: "GEMINI_API_KEY_FREE",
        cost_tier: "free",
        data_retention: "trains_or_logs",
      },
    },
    project_rules: RULES,
  }).config;

  let calls = 0;
  const callLlm = async (req) => {
    calls += 1;
    return {
      ok: true,
      model: req.model,
      text: "ok",
      usage: { promptTokens: 10, completionTokens: 2 },
      estimatedCostUsd: 0.01,
      latencyMs: 5,
    };
  };

  // 1. COMMERCIAL repo blocked from FREE_TRAINING_LOGGED (GEMINI_API_KEY_FREE) before callLlm
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "check",
          confidentiality: "public",
          targetLocality: "cloud",
          repoName: "C:\\GitHub\\Acme-Shop\\core",
          dataClass: "COMMERCIAL",
        },
        {
          config: paidCfg,
          env: { GEMINI_API_KEY_FREE: "g-free" },
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm },
        }
      ),
    (err) => err.code === "DENY_BILLING_TIER_CONTAMINATION"
  );
  assert.equal(calls, 0);

  // 2. local_only workspace blocked from cloud (even paid zero-retention)
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "check",
          confidentiality: "internal",
          targetLocality: "cloud",
          repoName: "C:\\GitHub\\Acme-Secret\\app",
        },
        {
          config: { ...paidCfg, cloud_providers: {}, project_rules: RULES },
          candidates: [
            {
              candidate_id: "paid:cloud",
              backend_id: "openai",
              backend: "openai",
              provider: "openai",
              base_url: "https://api.openai.com/v1",
              api_key: "sk-test",
              api_key_env: "OPENAI_API_KEY",
              model: "gpt-6-luna",
              modalities: ["text"],
              locality: "cloud",
              cost_tier: "low",
              tier: "deep",
              context_window: 128000,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm },
        }
      ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );
  assert.equal(calls, 0);

  // 3. lab-notes blocks Qwen* model lock before callLlm
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "check",
          targetLocality: "local",
          repoName: "C:\\GitHub\\lab-notes\\study-1",
        },
        {
          config: validateConfig({ active_preset: "local-only", project_rules: RULES }).config,
          candidates: [
            {
              candidate_id: "local:qwen",
              backend_id: "llama-server",
              backend: "llama-server",
              provider: "llama-server",
              base_url: "http://127.0.0.1:8080/v1",
              model: "Qwen4-35B-A3B",
              modalities: ["text"],
              locality: "local",
              cost_tier: "free",
              tier: "fast",
              context_window: 65536,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm },
        }
      ),
    (err) => err.code === "DENY_REPO_MODEL_POLICY_LOCK"
  );
  assert.equal(calls, 0);

  // 4. PRIVATE + UNTRUSTED blocks external cloud egress
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "check",
          confidentiality: "internal",
          integrity: "UNTRUSTED",
          targetLocality: "cloud",
        },
        {
          config: paidCfg,
          candidates: [
            {
              candidate_id: "paid:cloud",
              backend_id: "openai",
              backend: "openai",
              provider: "openai",
              base_url: "https://api.openai.com/v1",
              api_key: "sk-test",
              api_key_env: "OPENAI_API_KEY",
              model: "gpt-6-luna",
              modalities: ["text"],
              locality: "cloud",
              cost_tier: "low",
              tier: "deep",
              context_window: 128000,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm },
        }
      ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );
  assert.equal(calls, 0);

  // 5. Parallel paid requests exceeding max_cost_usd deny second request pre-dispatch
  const sharedInflight = createInFlightLedger();
  const tightCfg = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 0.02,
    local_backends: [],
  }).config;
  const paidCandidates = [
    {
      candidate_id: "paid:deep",
      backend_id: "openai",
      backend: "openai",
      provider: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-test",
      api_key_env: "OPENAI_API_KEY",
      model: "gpt-6-luna",
      modalities: ["text"],
      locality: "cloud",
      cost_tier: "low",
      tier: "deep",
      context_window: 128000,
      reachable: true,
    },
  ];
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const firstDone = new Promise((resolve) => {
    finishFirst = resolve;
  });
  let parallelCalls = 0;
  const p1 = routeAndExecute(
    { task: "first", confidentiality: "internal", targetLocality: "cloud", maxTokens: 10000 },
    {
      config: tightCfg,
      candidates: paidCandidates,
      hardware: hw,
      inFlightLedger: sharedInflight,
      deps: {
        callLlm: async (req) => {
          parallelCalls += 1;
          releaseFirst();
          await firstDone;
          return {
            ok: true,
            model: req.model,
            text: "first ok",
            usage: { promptTokens: 10, completionTokens: 2 },
            estimatedCostUsd: 0.01,
            latencyMs: 5,
          };
        },
      },
    }
  );
  await firstEntered;
  assert.ok(sharedInflight.snapshot().reservedUsd > 0);
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "second", confidentiality: "internal", targetLocality: "cloud", maxTokens: 10000 },
        {
          config: tightCfg,
          candidates: paidCandidates,
          hardware: hw,
          inFlightLedger: sharedInflight,
          deps: {
            callLlm: async () => {
              parallelCalls += 1;
              return { ok: true, model: "gpt-6-luna", text: "should not run" };
            },
          },
        }
      ),
    (err) => err.code === "DENY_INFLIGHT_BUDGET_CAP_EXCEEDED"
  );
  assert.equal(parallelCalls, 1);
  finishFirst();
  await p1;
  assert.deepEqual(sharedInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });

  // 6. Reservations release on throw and abort
  const throwInflight = createInFlightLedger();
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "boom", targetLocality: "local" },
        {
          config: validateConfig({ active_preset: "local-only" }).config,
          candidates: [
            {
              candidate_id: "local:gemma",
              backend_id: "llama-server",
              backend: "llama-server",
              provider: "llama-server",
              base_url: "http://127.0.0.1:8080/v1",
              model: "gemma4-26b",
              modalities: ["text"],
              locality: "local",
              cost_tier: "free",
              tier: "fast",
              context_window: 65536,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: throwInflight,
          deps: {
            callLlm: async () => {
              assert.equal(throwInflight.snapshot().inFlightLocal, 1);
              throw new Error("provider failure");
            },
          },
        }
      ),
    /provider failure/
  );
  assert.deepEqual(throwInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });

  const abortController = new AbortController();
  const abortInflight = createInFlightLedger();
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "cancel", targetLocality: "local", signal: abortController.signal },
        {
          config: validateConfig({ active_preset: "local-only" }).config,
          candidates: [
            {
              candidate_id: "local:gemma",
              backend_id: "llama-server",
              backend: "llama-server",
              provider: "llama-server",
              base_url: "http://127.0.0.1:8080/v1",
              model: "gemma4-26b",
              modalities: ["text"],
              locality: "local",
              cost_tier: "free",
              tier: "fast",
              context_window: 65536,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: abortInflight,
          deps: {
            callLlm: async () => {
              assert.equal(abortInflight.snapshot().inFlightLocal, 1);
              abortController.abort(new Error("cancelled"));
              const e = new Error("Request cancelled");
              e.name = "AbortError";
              e.aborted = true;
              throw e;
            },
          },
        }
      ),
    (err) => err.aborted === true || err.name === "AbortError"
  );
  assert.deepEqual(abortInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });
});

test("Goldfish fixes: override hardening, fallback stripping, repoRoot anchor, modelOverride without ledger, global cap, and single-GPU mutex", async () => {
  const hw = { gpuVendor: "nvidia", gpu_count: 1 };
  const paidCandidate = {
    candidate_id: "paid:deep",
    backend_id: "openai",
    backend: "openai",
    provider: "openai",
    base_url: "https://api.openai.com/v1",
    api_key: "sk-test",
    api_key_env: "OPENAI_API_KEY",
    model: "gpt-6-luna",
    fallback_model: "gpt-free-fallback",
    fallback_cost_tier: "free",
    modalities: ["text"],
    locality: "cloud",
    cost_tier: "low",
    tier: "deep",
    context_window: 128000,
    reachable: true,
  };
  const cfg = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    local_backends: [],
    project_rules: RULES,
  }).config;

  // 1. Caller routeTier="LOCAL_AIRGAP" and dataClass="PUBLIC" / integrity="TRUSTED" cannot bypass local_only or COMMERCIAL
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "bypass",
          confidentiality: "public",
          targetLocality: "cloud",
          repoName: "",
          routeTier: "LOCAL_AIRGAP",
          dataClass: "PUBLIC",
          integrity: "TRUSTED",
        },
        {
          config: cfg,
          repoRoot: "C:\\GitHub\\Acme-Secret\\app",
          candidates: [paidCandidate],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm: async () => ({ ok: true, model: "gpt-6-luna", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );

  // 2. Caller routeTier="PAID_ZERO_RETENTION" cannot mask GEMINI_API_KEY_FREE / trains_or_logs
  await assert.rejects(
    () =>
      routeAndExecute(
        {
          task: "mask-free",
          confidentiality: "public",
          targetLocality: "cloud",
          routeTier: "PAID_ZERO_RETENTION",
          dataClass: "COMMERCIAL",
        },
        {
          config: cfg,
          candidates: [
            {
              ...paidCandidate,
              candidate_id: "gemini:free",
              backend_id: "gemini",
              provider: "gemini",
              api_key_env: "GEMINI_API_KEY_FREE",
              cost_tier: "free",
              data_retention: "trains_or_logs",
              public_only: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm: async () => ({ ok: true, model: "gemini", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_BILLING_TIER_CONTAMINATION"
  );

  // 3. COMMERCIAL paid candidate strips free-tier fallback_model before callLlm
  let capturedFallback = "UNSET";
  await routeAndExecute(
    {
      task: "commercial-call",
      confidentiality: "internal",
      targetLocality: "cloud",
      repoName: "C:\\GitHub\\Acme-Shop\\core",
      maxTokens: 1000,
    },
    {
      config: cfg,
      candidates: [paidCandidate],
      hardware: hw,
      inFlightLedger: createInFlightLedger(),
      deps: {
        callLlm: async (req) => {
          capturedFallback = req.fallbackModel;
          return {
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 10, completionTokens: 2 },
            estimatedCostUsd: 0.01,
            latencyMs: 5,
          };
        },
      },
    }
  );
  assert.equal(capturedFallback, "");

  // 4. lab-notes strips Qwen fallback_model AND blocks modelOverride even when inFlightLedger is omitted
  let localFallback = "UNSET";
  await routeAndExecute(
    { task: "research-safe", targetLocality: "local" },
    {
      config: validateConfig({ active_preset: "local-only", project_rules: RULES }).config,
      repoRoot: "C:\\GitHub\\lab-notes\\study-1",
      candidates: [
        {
          candidate_id: "local:gemma",
          backend_id: "llama-server",
          backend: "llama-server",
          provider: "llama-server",
          base_url: "http://127.0.0.1:8080/v1",
          model: "gemma4-26b",
          fallback_model: "Qwen4-35B-A3B",
          fallback_cost_tier: "free",
          modalities: ["text"],
          locality: "local",
          cost_tier: "free",
          tier: "deep",
          context_window: 65536,
          reachable: true,
        },
      ],
      hardware: hw,
      deps: {
        callLlm: async (req) => {
          localFallback = req.fallbackModel;
          return { ok: true, model: req.model, text: "ok", usage: { promptTokens: 5, completionTokens: 2 } };
        },
      },
    }
  );
  assert.equal(localFallback, "");

  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "research-override", targetLocality: "local", modelOverride: "Qwen4-35B-A3B", repoName: "" },
        {
          config: validateConfig({ active_preset: "local-only", project_rules: RULES }).config,
          repoRoot: "C:\\GitHub\\lab-notes\\study-1",
          candidates: [
            {
              candidate_id: "local:gemma",
              backend_id: "llama-server",
              backend: "llama-server",
              provider: "llama-server",
              base_url: "http://127.0.0.1:8080/v1",
              model: "gemma4-26b",
              modalities: ["text"],
              locality: "local",
              cost_tier: "free",
              tier: "deep",
              context_window: 65536,
              reachable: true,
            },
          ],
          hardware: hw,
          deps: { callLlm: async () => ({ ok: true, model: "Qwen4-35B-A3B", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_REPO_MODEL_POLICY_LOCK"
  );

  // 5. Lowered per-request max_cost_usd still allows when global cap accommodates other in-flight reservations
  const globalInflight = createInFlightLedger();
  const rHold = globalInflight.reserve("hold-1", {
    dataClass: "PERSONAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "PAID_ZERO_RETENTION",
    maxBudgetUsd: 1.0,
    estimatedCallUsd: 0.2,
  });
  assert.equal(rHold.allowed, true);
  try {
    const okRes = await routeAndExecute(
      { task: "small-req", confidentiality: "internal", targetLocality: "cloud", maxCostUsd: 0.1, maxTokens: 1000 },
      {
        config: cfg,
        candidates: [{ ...paidCandidate, fallback_model: "" }],
        hardware: hw,
        inFlightLedger: globalInflight,
        deps: {
          callLlm: async (req) => ({
            ok: true,
            model: req.model,
            text: "ok",
            usage: { promptTokens: 5, completionTokens: 2 },
            estimatedCostUsd: 0.002,
          }),
        },
      }
    );
    assert.equal(okRes.ok, true);
  } finally {
    globalInflight.release("hold-1");
  }

  // 6. Single-GPU LOCAL_AIRGAP serializes concurrent calls on shared inFlightLedger
  const gpuInflight = createInFlightLedger();
  let active = 0;
  let maxActive = 0;
  const localCand = {
    candidate_id: "local:gemma",
    backend_id: "llama-server",
    backend: "llama-server",
    provider: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    model: "gemma4-26b",
    modalities: ["text"],
    locality: "local",
    cost_tier: "free",
    tier: "fast",
    context_window: 65536,
    reachable: true,
  };
  const runOne = (label) =>
    routeAndExecute(
      { task: label, targetLocality: "local" },
      {
        config: validateConfig({ active_preset: "local-only" }).config,
        candidates: [localCand],
        hardware: hw,
        inFlightLedger: gpuInflight,
        deps: {
          callLlm: async (req) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 30));
            active -= 1;
            return { ok: true, model: req.model, text: label, usage: { promptTokens: 5, completionTokens: 2 } };
          },
        },
      }
    );
  await Promise.all([runOne("a"), runOne("b")]);
  assert.equal(maxActive, 1);
  assert.deepEqual(gpuInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });

  // 7. Queued waiter R2 aborting while R1 holds GPU must NOT break mutex for R3
  const r2Abort = new AbortController();
  let r1Entered;
  const r1Ready = new Promise((res) => { r1Entered = res; });
  let r1Release;
  const r1Gate = new Promise((res) => { r1Release = res; });
  let mutexActive = 0;
  let mutexMaxActive = 0;
  const pR1 = routeAndExecute(
    { task: "r1", targetLocality: "local" },
    {
      config: validateConfig({ active_preset: "local-only" }).config,
      candidates: [localCand],
      hardware: hw,
      inFlightLedger: gpuInflight,
      deps: {
        callLlm: async (req) => {
          mutexActive += 1;
          mutexMaxActive = Math.max(mutexMaxActive, mutexActive);
          r1Entered();
          await r1Gate;
          mutexActive -= 1;
          return { ok: true, model: req.model, text: "r1", usage: { promptTokens: 5, completionTokens: 2 } };
        },
      },
    }
  );
  await r1Ready;
  const pR2 = routeAndExecute(
    { task: "r2", targetLocality: "local", signal: r2Abort.signal },
    {
      config: validateConfig({ active_preset: "local-only" }).config,
      candidates: [localCand],
      hardware: hw,
      inFlightLedger: gpuInflight,
      deps: { callLlm: async () => ({ ok: true, model: "gemma4-26b", text: "r2" }) },
    }
  );
  await new Promise((r) => setTimeout(r, 15));
  r2Abort.abort(new Error("r2-cancelled"));
  await assert.rejects(() => pR2, (err) => err.aborted === true || err.name === "AbortError");
  const pR3 = routeAndExecute(
    { task: "r3", targetLocality: "local" },
    {
      config: validateConfig({ active_preset: "local-only" }).config,
      candidates: [localCand],
      hardware: hw,
      inFlightLedger: gpuInflight,
      deps: {
        callLlm: async (req) => {
          mutexActive += 1;
          mutexMaxActive = Math.max(mutexMaxActive, mutexActive);
          await new Promise((r) => setTimeout(r, 10));
          mutexActive -= 1;
          return { ok: true, model: req.model, text: "r3", usage: { promptTokens: 5, completionTokens: 2 } };
        },
      },
    }
  );
  await new Promise((r) => setTimeout(r, 20));
  r1Release();
  await Promise.all([pR1, pR3]);
  assert.equal(mutexMaxActive, 1);
  assert.deepEqual(gpuInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });

  // 8. Non-restricted serverRoot does NOT shadow restricted config.repo_name or config floors
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "shadow", targetLocality: "cloud", repoName: "public-demo", confidentiality: "public" },
        {
          config: { ...cfg, repo_name: "C:\\GitHub\\Acme-Secret\\core", data_class: "PUBLIC", confidentiality: "PUBLIC", integrity: "TRUSTED" },
          repoRoot: "C:\\GitHub",
          candidates: [paidCandidate],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm: async () => ({ ok: true, model: "gpt-6-luna", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );
});

test("Round-3 Nit guards: malformed label precedence, strictest repo anchor with no-Qwen, config confidentiality clamp, and local GPU turn fallback", async () => {
  const hw = { gpuVendor: "nvidia", gpu_count: 1 };
  const cfg = validateConfig({
    privacy_mode: "hybrid",
    cloud_spend_opt_in: true,
    max_cost_usd: 1.0,
    local_backends: [],
    project_rules: RULES,
  }).config;

  // 1. Malformed policy label fails with DENY_MALFORMED_POLICY_LABEL even on local_only external egress
  const badLabel = evaluateAirlock({
    targetUrl: "https://api.openai.com/v1",
    locality: "cloud",
    costTier: "low",
    estimatedCostUsd: 0.01,
    repoName: "C:\\GitHub\\Acme-Secret\\app",
    routeTier: "BOGUS",
    config: cfg,
  });
  assert.equal(badLabel.allowed, false);
  assert.equal(badLabel.code, "DENY_MALFORMED_POLICY_LABEL");

  // 2. config.confidentiality="PUBLIC" cannot downgrade internal to PUBLIC
  const derived = deriveDispatchLatticeInput({
    config: { ...cfg, confidentiality: "PUBLIC" },
    confidentialityTier: "internal",
    locality: "cloud",
    targetUrl: "https://api.openai.com/v1",
    costTier: "low",
  });
  assert.equal(derived.confidentiality, "PRIVATE");

  // 3. local_only + no_qwen preserves BOTH LOCAL_AIRGAP and the no-Qwen lock
  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "both-cloud", targetLocality: "cloud", confidentiality: "public" },
        {
          config: { ...cfg, repo_name: "C:\\GitHub\\Acme-Secret\\app" },
          repoRoot: "C:\\GitHub\\lab-notes\\study-1",
          candidates: [
            {
              candidate_id: "paid:cloud",
              backend_id: "openai",
              backend: "openai",
              provider: "openai",
              base_url: "https://api.openai.com/v1",
              api_key: "sk-test",
              api_key_env: "OPENAI_API_KEY",
              model: "gpt-6-luna",
              modalities: ["text"],
              locality: "cloud",
              cost_tier: "low",
              tier: "deep",
              context_window: 128000,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm: async () => ({ ok: true, model: "gpt-6-luna", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_LETHAL_TRIFECTA_EGRESS"
  );

  await assert.rejects(
    () =>
      routeAndExecute(
        { task: "both-qwen", targetLocality: "local" },
        {
          config: { ...cfg, repo_name: "C:\\GitHub\\Acme-Secret\\app" },
          repoRoot: "C:\\GitHub\\lab-notes\\study-1",
          candidates: [
            {
              candidate_id: "local:qwen",
              backend_id: "llama-server",
              backend: "llama-server",
              provider: "llama-server",
              base_url: "http://127.0.0.1:8080/v1",
              model: "Qwen4-35B-A3B",
              modalities: ["text"],
              locality: "local",
              cost_tier: "free",
              tier: "fast",
              context_window: 65536,
              reachable: true,
            },
          ],
          hardware: hw,
          inFlightLedger: createInFlightLedger(),
          deps: { callLlm: async () => ({ ok: true, model: "Qwen4-35B-A3B", text: "bad" }) },
        }
      ),
    (err) => err.code === "DENY_REPO_MODEL_POLICY_LOCK"
  );

  // 4. Loopback local with explicit PAID_ZERO_RETENTION still clamps to LOCAL_AIRGAP and serializes single GPU
  const gpuInflight = createInFlightLedger();
  let active = 0;
  let maxActive = 0;
  const localCand = {
    candidate_id: "local:gemma",
    backend_id: "llama-server",
    backend: "llama-server",
    provider: "llama-server",
    base_url: "http://127.0.0.1:8080/v1",
    model: "gemma4-26b",
    modalities: ["text"],
    locality: "local",
    cost_tier: "free",
    tier: "fast",
    context_window: 65536,
    reachable: true,
  };
  const runLocal = (label) =>
    routeAndExecute(
      { task: label, targetLocality: "local", routeTier: "PAID_ZERO_RETENTION" },
      {
        config: { ...cfg, privacy_mode: "local-only" },
        candidates: [localCand],
        hardware: hw,
        inFlightLedger: gpuInflight,
        deps: {
          callLlm: async (req) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 25));
            active -= 1;
            return { ok: true, model: req.model, text: label, usage: { promptTokens: 5, completionTokens: 2 } };
          },
        },
      }
    );
  await Promise.all([runLocal("x"), runLocal("y")]);
  assert.equal(maxActive, 1);
  assert.deepEqual(gpuInflight.snapshot(), { inFlightTotal: 0, inFlightLocal: 0, reservedUsd: 0 });
});
