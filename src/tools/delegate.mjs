import { buildProvenanceEnvelope } from "../contracts/tool_schemas.mjs";
import { routeAndExecute } from "../router/capability_router.mjs";
import { loadGuardedFilePaths } from "../safety/path_guard.mjs";
import { imageFilePaths, loadedFilePaths } from "../safety/project_scope.mjs";

const UNCERTAIN_REFUSAL_MARKER = "[UNCERTAIN_REFUSAL]";

function buildDelegateSystemPrompt({ accept, constraints, refuseIfUncertain }) {
  const lines = [
    "You are a bounded subtask worker inside a multi-model engineering bridge.",
    "Execute the requested task accurately, concisely, and strictly within the provided inputs.",
    "Do not invent files, symbols, APIs, or facts that are not supported by the provided content.",
  ];

  if (accept) {
    lines.push(`\nAcceptance Criteria (must be satisfied):\n${accept}`);
  }

  if (Array.isArray(constraints) && constraints.length > 0) {
    lines.push("\nHard Constraints:");
    constraints.forEach((c, idx) => {
      lines.push(`${idx + 1}. ${c}`);
    });
  }

  if (refuseIfUncertain) {
    lines.push(
      `\nUncertainty Policy: If required evidence is missing, ambiguous, or you cannot verify the answer with high confidence, DO NOT guess. Start your response with ${UNCERTAIN_REFUSAL_MARKER} followed by a concise list of what is missing or uncertain.`
    );
  }

  return lines.join("\n");
}

function detectRefusal(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return { refused: true, reason: "Model returned an empty response." };
  }
  if (trimmed.includes(UNCERTAIN_REFUSAL_MARKER)) {
    const after = trimmed.split(UNCERTAIN_REFUSAL_MARKER).slice(1).join(" ").trim();
    return {
      refused: true,
      reason: after || "Model declined due to insufficient evidence or uncertainty.",
    };
  }
  return { refused: false, reason: null };
}

export async function runDelegateTool(args = {}, runtime = {}) {
  const explicitConfidentiality = Object.hasOwn(args, "confidentiality") && args.confidentiality !== undefined;
  const {
    task,
    content = "",
    context = "",
    file_paths = [],
    continuation_id = null,
    images = [],
    modality,
    tier = "auto",
    confidentiality = "internal",
    accept = "",
    constraints = [],
    refuse_if_uncertain = false,
    escalate = false,
    max_escalations,
    max_cost_usd,
    backend_id = null,
    model = null,
  } = args;

  const continuationStore = runtime.continuationStore || null;
  const contTurn = continuationStore
    ? continuationStore.resolveTurn({
        continuationId: continuation_id,
        requestedConfidentiality: confidentiality,
        explicitConfidentiality,
      })
    : null;

  const effectiveConfidentiality = contTurn ? contTurn.effectiveConfidentiality : confidentiality;
  const effectiveContext = [contTurn?.priorContext, context].filter(Boolean).join("\n\n");

  const offloaded = loadGuardedFilePaths(file_paths, runtime.pathGuardOptions);
  const effectiveContent = [content, offloaded.mergedText].filter(Boolean).join("\n\n");
  const projectFiles = [
    ...(contTurn?.inheritedProjectFiles ?? []),
    ...loadedFilePaths(offloaded.loadedFiles, runtime.pathGuardOptions),
    ...imageFilePaths(images, runtime.pathGuardOptions),
  ];

  const systemPrompt = buildDelegateSystemPrompt({
    accept,
    constraints,
    refuseIfUncertain: Boolean(refuse_if_uncertain),
  });

  const resolvedModality = modality || (Array.isArray(images) && images.length > 0 ? "image" : "text");
  const taskLabel =
    offloaded.loadedFiles.length > 0
      ? `delegate (${offloaded.loadedFiles.length} file(s), ${resolvedModality})`
      : `delegate (${resolvedModality})`;

  const routed = await routeAndExecute(
    {
      toolName: "fusion_delegate",
      systemPrompt,
      task,
      content: effectiveContent,
      context: effectiveContext,
      images,
      modality: resolvedModality,
      tier,
      confidentiality: effectiveConfidentiality,
      escalate: Boolean(escalate),
      maxEscalations: max_escalations,
      maxCostUsd: max_cost_usd,
      backendId: backend_id,
      modelOverride: model,
      filePathsCount: offloaded.loadedFiles.length,
      filePaths: file_paths,
      projectFiles,
      offloadedFileBytes: offloaded.totalBytes,
      taskLabel,
      accept,
      constraints,
      hasJsonTools: Boolean(
        args.has_json_tools ||
          runtime.hasJsonTools ||
          (Array.isArray(args.tools) && args.tools.length > 0)
      ),
      forceSecretDetected: Boolean(contTurn?.inheritedSecretDetected),
      signal: runtime.signal,
      onProgress: runtime.onProgress,
      shouldEscalate: (res) => {
        if (res.finishReason === "length") {
          return { escalate: true, reason: "Model response was truncated (finish_reason=length)." };
        }
        const refusal = detectRefusal(res.text);
        if (refusal.refused) {
          return { escalate: true, reason: refusal.reason };
        }
        return { escalate: false };
      },
    },
    runtime
  );

  const finalRefusal = detectRefusal(routed.text);

  const activeContinuationId = continuationStore && contTurn
    ? continuationStore.commitTurn({
        continuationId: contTurn.continuationId,
        tool: "fusion_delegate",
        task,
        responseText: routed.text,
        effectiveConfidentiality,
        secretDetected: Boolean(routed.secret_detected || contTurn.inheritedSecretDetected),
        projectFiles,
      })
    : undefined;

  const provenance = buildProvenanceEnvelope({
    backend_used: routed.backend_used,
    model_used: routed.model_used,
    locality: routed.locality,
    tier: routed.tier,
    escalated: routed.escalated,
    escalation_chain: routed.escalation_chain,
    redactions_applied: routed.redactions_applied,
    secret_detected: routed.secret_detected,
    estimated_cost_usd: routed.estimated_cost_usd,
    latency_ms: routed.latency_ms,
    routing_reason: routed.routing_reason,
    continuation_id: activeContinuationId,
  });

  const constraintsCount = Array.isArray(constraints) ? constraints.length : 0;
  const hasAccept = typeof accept === "string" && accept.length > 0;
  const hasContractMeta = hasAccept || constraintsCount > 0 || Boolean(refuse_if_uncertain);

  return {
    ok: true,
    output: routed.text,
    refused: finalRefusal.refused,
    ...(routed.truncated ? { truncated: true } : {}),
    ...(finalRefusal.reason ? { refusal_reason: finalRefusal.reason } : {}),
    ...(hasContractMeta
      ? {
          contract: {
            has_accept: hasAccept,
            constraints_count: constraintsCount,
            refuse_if_uncertain: Boolean(refuse_if_uncertain),
          },
        }
      : {}),
    context_floor_bumped: routed.context_floor_bumped,
    ...(routed.context_floor_reason ? { context_floor_reason: routed.context_floor_reason } : {}),
    ...(routed.routing_reason ? { routing_reason: routed.routing_reason } : {}),
    ...(Array.isArray(routed.warnings) && routed.warnings.length > 0 ? { warnings: routed.warnings } : {}),
    ...(activeContinuationId ? { continuation_id: activeContinuationId } : {}),
    packed: routed.packed,
    dropped_files: routed.dropped_files,
    provenance,
  };
}
