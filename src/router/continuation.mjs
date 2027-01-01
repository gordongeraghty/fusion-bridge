import crypto from "node:crypto";
import { redactSensitiveContent } from "../safety/redact.mjs";

const CONFIDENTIALITY_RANK = Object.freeze({
  public: 0,
  internal: 1,
  confidential: 2,
  local_only: 3,
});

function normalizeConfidentiality(value) {
  if (typeof value !== "string") return "internal";
  const norm = value.trim().toLowerCase().replace(/-/g, "_");
  return Object.hasOwn(CONFIDENTIALITY_RANK, norm) ? norm : "internal";
}

function trimToMaxChars(text, maxChars) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 3))}...`;
}

/**
 * Ephemeral in-memory LRU/TTL continuation store scoped to an MCP server session.
 * Never persists to disk; enforces monotonic confidentiality ratcheting and secret-history isolation.
 */
export function createContinuationStore({
  maxHandles = 64,
  ttlMs = 30 * 60_000,
  maxTurns = 8,
  maxTotalChars = 32_000,
  nowFn = () => Date.now(),
} = {}) {
  const handles = new Map();

  function pruneExpired(now) {
    for (const [id, entry] of handles.entries()) {
      if (now - entry.updatedAt > ttlMs) {
        handles.delete(id);
      }
    }
    while (handles.size > maxHandles) {
      const oldestKey = handles.keys().next().value;
      if (oldestKey === undefined) break;
      handles.delete(oldestKey);
    }
  }

  function resolveTurn({
    continuationId = null,
    requestedConfidentiality,
    explicitConfidentiality = false,
  } = {}) {
    const now = nowFn();
    pruneExpired(now);

    if (continuationId) {
      const existing = handles.get(continuationId);
      if (!existing) {
        const err = new Error(
          `Unknown or expired continuation_id "${continuationId}". Start a fresh turn without continuation_id.`
        );
        err.code = "CONTINUATION_NOT_FOUND";
        throw err;
      }

      // Refresh LRU order
      handles.delete(continuationId);
      existing.updatedAt = now;
      handles.set(continuationId, existing);

      let effectiveConf = existing.confidentiality;
      if (explicitConfidentiality && requestedConfidentiality !== undefined) {
        const reqNorm = normalizeConfidentiality(requestedConfidentiality);
        if (CONFIDENTIALITY_RANK[reqNorm] < CONFIDENTIALITY_RANK[existing.confidentiality]) {
          const err = new Error(
            `Cannot downgrade continuation_id "${continuationId}" confidentiality from "${existing.confidentiality}" to "${reqNorm}".`
          );
          err.code = "CONTINUATION_CONFIDENTIALITY_DOWNGRADE";
          throw err;
        }
        effectiveConf = reqNorm;
      }

      const priorContext = existing.turns
        .map(
          (t, idx) =>
            `[Turn ${idx + 1} | ${t.tool}]\nTask: ${t.task}\nResponse: ${t.response}`
        )
        .join("\n\n");

      return {
        continuationId,
        isNew: false,
        effectiveConfidentiality: effectiveConf,
        inheritedSecretDetected: existing.secretDetected,
        inheritedProjectFiles: existing.projectFiles,
        priorContext,
      };
    }

    const newId = `cont_${crypto.randomBytes(8).toString("hex")}`;
    const initialConf = normalizeConfidentiality(requestedConfidentiality || "internal");
    return {
      continuationId: newId,
      isNew: true,
      effectiveConfidentiality: initialConf,
      inheritedSecretDetected: false,
      inheritedProjectFiles: [],
      priorContext: "",
    };
  }

  function commitTurn({
    continuationId,
    tool = "fusion_delegate",
    task = "",
    responseText = "",
    effectiveConfidentiality = "internal",
    secretDetected = false,
    projectFiles = [],
  } = {}) {
    if (!continuationId) return null;
    const now = nowFn();
    pruneExpired(now);

    const existing = handles.get(continuationId);
    const prevConf = existing ? existing.confidentiality : "public";
    const nextConfNorm = normalizeConfidentiality(effectiveConfidentiality);
    const ratchetedConf =
      CONFIDENTIALITY_RANK[nextConfNorm] >= CONFIDENTIALITY_RANK[prevConf]
        ? nextConfNorm
        : prevConf;

    // Secret-history isolation: always redact buffered turns and permanently ratchet secretDetected
    const taskScan = redactSensitiveContent(String(task || ""));
    const respScan = redactSensitiveContent(String(responseText || ""));
    const anySecret = Boolean(
      existing?.secretDetected ||
        secretDetected ||
        taskScan.secretDetected ||
        respScan.secretDetected
    );

    const turns = existing ? [...existing.turns] : [];
    turns.push({
      tool,
      task: trimToMaxChars(taskScan.text, 2000),
      response: trimToMaxChars(respScan.text, 6000),
    });

    while (turns.length > maxTurns) {
      turns.shift();
    }

    const totalLen = () =>
      turns.reduce((sum, t) => sum + t.task.length + t.response.length, 0);
    while (turns.length > 1 && totalLen() > maxTotalChars) {
      turns.shift();
    }

    if (existing) {
      handles.delete(continuationId);
    }
    handles.set(continuationId, {
      id: continuationId,
      confidentiality: ratchetedConf,
      secretDetected: anySecret,
      // Later turns quote earlier ones, so the files behind them still count for project_rules.
      projectFiles: [...new Set([...(existing?.projectFiles ?? []), ...projectFiles])],
      turns,
      updatedAt: now,
    });
    pruneExpired(now);
    return continuationId;
  }

  return {
    resolveTurn,
    commitTurn,
    size: () => handles.size,
  };
}
