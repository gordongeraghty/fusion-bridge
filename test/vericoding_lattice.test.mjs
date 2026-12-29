import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createMcpServer } from "../src/mcp/server.mjs";
import { validateConfig } from "../src/contracts/config_schema.mjs";
import { createLedger } from "../src/observability/ledger.mjs";
import { createProofReceipt, verifyProofReceipt } from "../src/observability/proof_receipt.mjs";
import {
  CONFIDENTIALITY,
  DATA_CLASSES,
  INTEGRITY,
  ROUTE_TIERS,
  createInFlightLedger,
  evaluateDispatchLattice,
  hashToolsManifest,
} from "../src/safety/policy_lattice.mjs";

test("exhaustive finite-domain FIDES x billing-tier x GPU lattice (108 combinations)", () => {
  const started = performance.now();
  let count = 0;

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

  const elapsedMs = performance.now() - started;
  assert.equal(count, 108);
  assert.ok(elapsedMs < 200, `Lattice sweep took ${elapsedMs.toFixed(2)}ms (expected < 200ms)`);
});

test("commercial repos, research_projects no-Qwen lock, malformed labels, and single-GPU queue", () => {
  for (const repoName of ["Bulkwright/web", "Empire-Amplify/core", "private-repo-mg", "book-store"]) {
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
    repoName: "C:\\GitHub\\research_projects\\study-1",
    modelId: "Qwen4-35B-A3B",
  });
  assert.equal(qwenLock.allowed, false);
  assert.equal(qwenLock.reason, "DENY_REPO_MODEL_POLICY_LOCK");

  const gemmaOk = evaluateDispatchLattice({
    dataClass: "PERSONAL",
    confidentiality: "PRIVATE",
    integrity: "TRUSTED",
    routeTier: "LOCAL_AIRGAP",
    repoName: "C:\\GitHub\\research_projects\\study-1",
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
