import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { executeAdapter } from "../providers/adapter_client.mjs";
import { resolveProjectName } from "../safety/project_scope.mjs";

export async function runDispatchTool(args = {}, runtime = {}) {
  const {
    adapter_id = null,
    operation,
    payload = {},
    confidentiality = "internal",
    timeout_ms,
  } = args;

  const {
    config = {},
    ledger = null,
    env = process.env,
    signal = null,
    deps = {},
  } = runtime;

  const executeAdapterImpl = deps.executeAdapter || executeAdapter;

  if (!config.allow_adapters) {
    const err = new Error(
      'Compute adapters are disabled by active policy (allow_adapters=false). Switch to "research-multicloud" or enable allow_adapters.'
    );
    err.code = "ADAPTERS_POLICY_DISABLED";
    throw err;
  }

  const adapters = Array.isArray(config.adapters)
    ? config.adapters.filter((a) => a && a.enabled !== false)
    : [];

  if (adapters.length === 0) {
    const err = new Error("No enabled compute adapters are configured.");
    err.code = "NO_ADAPTERS_CONFIGURED";
    throw err;
  }

  const targetAdapter = adapter_id
    ? adapters.find((a) => a.id === adapter_id)
    : adapters[0];

  if (!targetAdapter) {
    const err = new Error(`Enabled compute adapter "${adapter_id}" was not found.`);
    err.code = "ADAPTER_NOT_FOUND";
    throw err;
  }

  const startedAt = Date.now();
  try {
    const res = await executeAdapterImpl(
      {
        adapter: targetAdapter,
        operation,
        payload,
        confidentialityTier: confidentiality,
        timeoutMs: timeout_ms,
        repoName: resolveProjectName({ config, runtime }),
        config,
        env,
        signal,
      },
      deps
    );

    const rawReported = res.result?.usage?.estimated_cost_usd;
    const reportedCost =
      rawReported !== undefined && rawReported !== null && rawReported !== "" && typeof rawReported !== "boolean"
        ? Number(rawReported)
        : Number.NaN;
    const effectiveCostUsd =
      Number.isFinite(reportedCost) && reportedCost >= 0
        ? Math.max(reportedCost, res.estimatedCostUsd ?? 0)
        : (res.estimatedCostUsd ?? 0);

    if (ledger) {
      ledger.recordEvent({
        tool: "fusion_dispatch",
        backend_id: targetAdapter.id,
        model: `adapter:${targetAdapter.type}`,
        locality: res.locality || "adapter",
        tier: "compute",
        ok: Boolean(res.ok),
        error_code: res.ok ? null : "ADAPTER_ERROR",
        latency_ms: res.latencyMs ?? Date.now() - startedAt,
        redactions_applied: res.redactionsApplied ?? 0,
        secret_detected: Boolean(res.secretDetected),
        estimated_cost_usd: effectiveCostUsd,
      });
    }

    const provenance = buildProvenanceEnvelope({
      backend_used: targetAdapter.id,
      model_used: `adapter:${targetAdapter.type}`,
      locality: res.locality || "adapter",
      tier: "compute",
      escalated: false,
      escalation_chain: [],
      redactions_applied: res.redactionsApplied ?? 0,
      secret_detected: Boolean(res.secretDetected),
      estimated_cost_usd: effectiveCostUsd,
      latency_ms: res.latencyMs ?? Date.now() - startedAt,
    });

    return {
      ok: Boolean(res.ok),
      adapter_id: targetAdapter.id,
      adapter_type: targetAdapter.type,
      operation,
      ...(res.requestId ? { request_id: res.requestId } : {}),
      status: res.status,
      ...(res.result !== null && res.result !== undefined
        ? {
            result:
              typeof res.result === "object" && !Array.isArray(res.result)
                ? res.result
                : { value: res.result },
          }
        : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(res.metadata && typeof res.metadata === "object" ? { metadata: res.metadata } : {}),
      provenance,
    };
  } catch (err) {
    const aborted = Boolean(err?.aborted || err?.name === "AbortError" || signal?.aborted);
    if (ledger) {
      ledger.recordEvent({
        tool: "fusion_dispatch",
        backend_id: targetAdapter.id,
        model: `adapter:${targetAdapter.type}`,
        locality: targetAdapter.capabilities?.locality || "adapter",
        tier: "compute",
        ok: false,
        aborted,
        error_code: err?.code || "ADAPTER_EXECUTION_ERROR",
        latency_ms: Date.now() - startedAt,
        secret_detected: Boolean(err?.secretDetected),
        secret_blocked:
          err?.code === "SECRET_EGRESS_BLOCKED" || err?.code === "AIRLOCK_SECRET_DETECTED",
      });
    }
    throw err;
  }
}
