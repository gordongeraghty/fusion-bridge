import { imageFilePaths } from "../safety/project_scope.mjs";
import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { probeHardware } from "../discovery/hardware.mjs";
import { normalizeImageAttachments } from "../providers/llm_client.mjs";
import { computeSafeFanoutConcurrency, runBoundedFanout } from "../router/queue.mjs";
import { arbitrateCritiques, runCritiqueTool } from "./critique.mjs";
import { runDelegateTool } from "./delegate.mjs";

const FANOUT_REPLY_WARNING_CHARS = 8000;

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
  // Images are blocked from cloud by default, so they can all land on one local GPU.
  const hasImageItems = mode === "delegate" && items.some((it) => it?.images?.length > 0);
  const effectiveConcurrency = computeSafeFanoutConcurrency({
    requestedConcurrency: max_concurrency,
    locality: hasImageItems ? "local" : effectiveLocality,
    hardware,
  });

  // One request: a file named by any item counts for all of them, as they share the context.
  const projectFiles = imageFilePaths(
    items.flatMap((item) => item?.images ?? []),
    runtime.pathGuardOptions
  );
  const itemRuntime = {
    ...runtime,
    projectFiles,
    continuationStore: null,
    hardware,
    onProgress: null,
  };

  const runSingleItem = async (item, index, extraOpts = {}) => {
    const itemId = item.id || `item-${index + 1}`;
    const hasImages = item.images?.length > 0;
    if (mode === "critique") {
      if (hasImages) {
        throw new Error("images need delegate mode");
      }
      const res = await runCritiqueTool(
        {
          content: item.content || item.task || "",
          context,
          lenses: item.lens ? [item.lens] : ["correctness"],
          tier: item.tier || "deep",
          confidentiality,
          ...extraOpts,
        },
        itemRuntime
      );
      return { id: itemId, ...res };
    }

    if (hasImages) {
      // Checked here because a rejection inside callLlm counts against the backend's circuit breaker.
      const { deps = {}, pathGuardOptions } = itemRuntime;
      normalizeImageAttachments(
        item.images,
        pathGuardOptions && !deps.pathGuardOptions ? { ...deps, pathGuardOptions } : deps
      );
    }

    const res = await runDelegateTool(
      {
        task: item.task || "Process the provided content.",
        content: item.content || "",
        context,
        tier: item.tier || "auto",
        confidentiality,
        ...(hasImages ? { images: item.images } : {}),
      },
      itemRuntime
    );
    return { id: itemId, ...res };
  };

  let results;
  if (mode === "critique" && effectiveLocality === "cloud" && items.length > 1) {
    let firstEntry;
    try {
      const value = await runSingleItem(items[0], 0);
      firstEntry = { ok: true, value };
    } catch (err) {
      firstEntry = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (typeof onProgress === "function") {
      onProgress({
        progress: 1,
        total: items.length,
        message: `Completed 1/${items.length} fanout critique item(s) (cache warmed on Lens 1)`,
      });
    }
    const restResults = await runBoundedFanout(
      items.slice(1),
      (item, idx) => runSingleItem(item, idx + 1, { geminiCacheControlMode: "OFF" }),
      {
        concurrency: effectiveConcurrency,
        maxQueueSize: Math.max(64, items.length),
        signal,
        onItemProgress: (completed, total) => {
          if (typeof onProgress === "function") {
            onProgress({
              progress: completed + 1,
              total: total + 1,
              message: `Completed ${completed + 1}/${total + 1} fanout ${mode} item(s) (concurrency=${effectiveConcurrency})`,
            });
          }
        },
      }
    );
    results = [firstEntry, ...restResults];
  } else {
    results = await runBoundedFanout(
      items,
      (item, index) => runSingleItem(item, index),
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
  }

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

  const result = {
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

  const replyChars = JSON.stringify(result).length;
  if (replyChars > FANOUT_REPLY_WARNING_CHARS) {
    return {
      ok: result.ok,
      warning: `Combined reply is ${replyChars} characters (over ${FANOUT_REPLY_WARNING_CHARS}); request fewer items per call to avoid truncation or file offloading.`,
      ...result,
    };
  }

  return result;
}
