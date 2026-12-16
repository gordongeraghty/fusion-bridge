import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { probeHardware } from "../discovery/hardware.mjs";
import { computeSafeFanoutConcurrency, runBoundedFanout } from "../router/queue.mjs";
import { arbitrateCritiques, runCritiqueTool } from "./critique.mjs";
import { runDelegateTool } from "./delegate.mjs";

function inferFanoutLocality(config, runtime) {
  if (config?.privacy_mode === "cloud") return "cloud";
  if (Array.isArray(runtime?.candidates) && runtime.candidates.length > 0) {
    const hasLocal = runtime.candidates.some((c) => c.locality === "local");
    if (!hasLocal) return "cloud";
  }
  return "local";
}

export async function runFanoutTool(args = {}, runtime = {}) {
  const startedAt = Date.now();
  const {
    mode: explicitMode,
    items = [],
    context = "",
    confidentiality = "internal",
    max_concurrency = 4,
  } = args;

  const {
    config = {},
    hardware: providedHardware = null,
    signal = null,
    onProgress = null,
    deps = {},
  } = runtime;

  const mode =
    explicitMode ||
    (items.every((it) => it && it.lens && !it.task) ? "critique" : "delegate");

  const probeHwImpl = deps.probeHardware || probeHardware;
  const hardware = providedHardware ?? (await probeHwImpl({ signal }));
  const effectiveLocality = inferFanoutLocality(config, runtime);
  const effectiveConcurrency = computeSafeFanoutConcurrency({
    requestedConcurrency: max_concurrency,
    locality: effectiveLocality,
    hardware,
  });

  const itemRuntime = {
    ...runtime,
    continuationStore: null,
    hardware,
    onProgress: null,
  };

  const results = await runBoundedFanout(
    items,
    async (item, index) => {
      const itemId = item.id || `item-${index + 1}`;
      if (mode === "critique") {
        const res = await runCritiqueTool(
          {
            content: item.content || item.task || "",
            context,
            lenses: item.lens ? [item.lens] : ["correctness"],
            tier: item.tier || "deep",
            confidentiality,
          },
          itemRuntime
        );
        return { id: itemId, ...res };
      }

      const res = await runDelegateTool(
        {
          task: item.task || "Process the provided content.",
          content: item.content || "",
          context,
          tier: item.tier || "auto",
          confidentiality,
        },
        itemRuntime
      );
      return { id: itemId, ...res };
    },
    {
      concurrency: effectiveConcurrency,
      maxQueueSize: Math.max(64, items.length),
      signal,
      onItemProgress: (completed, total) => {
        if (typeof onProgress === "function") {
          onProgress({
            progress: completed,
            total,
            message: `Completed ${completed}/${total} fanout ${mode} item(s) (concurrency=${effectiveConcurrency})`,
          });
        }
      },
    }
  );

  const normalizedItems = results.map((entry, idx) => {
    const id = items[idx]?.id || `item-${idx + 1}`;
    if (entry.ok) {
      return { ok: true, id, ...entry.value };
    }
    return {
      ok: false,
      id,
      aborted: Boolean(entry.aborted),
      error: entry.error,
    };
  });

  const succeededCount = normalizedItems.filter((r) => r.ok).length;
  const failedCount = normalizedItems.length - succeededCount;

  let arbitrated = undefined;
  if (mode === "critique") {
    const criticInputs = normalizedItems
      .filter((r) => r.ok && r.verdict)
      .map((r) => ({
        ok: true,
        backend_used: r.provenance?.backend_used || r.id,
        model_used: r.provenance?.model_used || "unknown",
        parsed: {
          verdict: r.verdict,
          summary: r.summary,
          findings: r.findings || [],
        },
      }));
    arbitrated = arbitrateCritiques(criticInputs);
  }

  const backendsUsed = [
    ...new Set(
      normalizedItems
        .map((r) => r.provenance?.backend_used)
        .filter(Boolean)
    ),
  ];
  const modelsUsed = [
    ...new Set(
      normalizedItems
        .map((r) => r.provenance?.model_used)
        .filter(Boolean)
    ),
  ];
  const totalCost = normalizedItems.reduce(
    (acc, r) => acc + (r.provenance?.estimated_cost_usd ?? 0),
    0
  );
  const totalRedactions = normalizedItems.reduce(
    (acc, r) => acc + (r.provenance?.redactions_applied ?? 0),
    0
  );
  const anySecret = normalizedItems.some((r) => Boolean(r.provenance?.secret_detected));
  const anyEscalated = normalizedItems.some((r) => Boolean(r.provenance?.escalated));

  const provenance = buildProvenanceEnvelope({
    backend_used: backendsUsed.join("+") || "none",
    model_used: modelsUsed.join("+") || "none",
    locality: effectiveLocality,
    tier: mode === "critique" ? "deep" : "fast",
    escalated: anyEscalated,
    escalation_chain: [],
    redactions_applied: totalRedactions,
    secret_detected: anySecret,
    estimated_cost_usd: Number(totalCost.toFixed(6)),
    latency_ms: Date.now() - startedAt,
  });

  return {
    ok: succeededCount > 0,
    mode,
    effective_concurrency: effectiveConcurrency,
    total: normalizedItems.length,
    succeeded: succeededCount,
    failed: failedCount,
    items: normalizedItems,
    ...(arbitrated ? { arbitrated } : {}),
    provenance,
  };
}
