import { randomUUID } from "node:crypto";

export const ADAPTER_SCHEMA_VERSION = 1;
export const ADAPTER_OPERATIONS = Object.freeze(["probe", "route", "dispatch"]);
export const CONFIDENTIALITY_TIERS = Object.freeze([
  "public",
  "internal",
  "confidential",
  "local_only",
]);

const ADAPTER_TYPES = new Set(["cli", "http"]);
const ADAPTER_LOCALITIES = new Set(["adapter", "local"]);
const ADAPTER_COST_TIERS = new Set(["free", "low", "frontier"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes a CLI or HTTP compute adapter definition.
 * @param {unknown} def
 * @returns {{ ok: boolean, errors: string[], adapter?: object }}
 */
export function validateAdapterDefinition(def) {
  const errors = [];

  if (!isPlainObject(def)) {
    return { ok: false, errors: ["Adapter definition must be a plain object."] };
  }

  if (typeof def.id !== "string" || def.id.trim().length === 0) {
    errors.push('Adapter "id" must be a non-empty string.');
  } else if (/[\r\n\0]/.test(def.id)) {
    errors.push('Adapter "id" must not contain control characters.');
  }

  if (typeof def.type !== "string" || !ADAPTER_TYPES.has(def.type)) {
    errors.push('Adapter "type" must be "cli" or "http".');
  }

  if (def.type === "cli") {
    if (typeof def.command !== "string" || def.command.trim().length === 0) {
      errors.push('CLI adapter requires a non-empty string "command".');
    }
    if (
      def.args !== undefined &&
      (!Array.isArray(def.args) || !def.args.every((item) => typeof item === "string"))
    ) {
      errors.push('CLI adapter "args" must be an array of strings.');
    }
    if (def.cwd !== undefined && (typeof def.cwd !== "string" || def.cwd.trim().length === 0)) {
      errors.push('CLI adapter "cwd" must be a non-empty string when provided.');
    }
    if (def.env !== undefined) {
      if (
        !isPlainObject(def.env) ||
        !Object.values(def.env).every((val) => typeof val === "string")
      ) {
        errors.push('CLI adapter "env" must be an object of string values when provided.');
      }
    }
  } else if (def.type === "http") {
    if (!isValidHttpUrl(def.url)) {
      errors.push('HTTP adapter requires a valid http:// or https:// "url".');
    }
    if (def.headers !== undefined) {
      if (
        !isPlainObject(def.headers) ||
        !Object.values(def.headers).every((val) => typeof val === "string")
      ) {
        errors.push('HTTP adapter "headers" must be an object of string values when provided.');
      }
    }
  }

  let enabled = true;
  if (def.enabled !== undefined) {
    if (typeof def.enabled !== "boolean") {
      errors.push('Adapter "enabled" must be a boolean.');
    } else {
      enabled = def.enabled;
    }
  }

  let timeoutMs = 30000;
  if (def.timeout_ms !== undefined) {
    if (
      typeof def.timeout_ms !== "number" ||
      !Number.isFinite(def.timeout_ms) ||
      def.timeout_ms <= 0
    ) {
      errors.push('Adapter "timeout_ms" must be a finite positive number.');
    } else {
      timeoutMs = def.timeout_ms;
    }
  }

  let modalities = ["compute"];
  let locality = "adapter";
  let costTier = "free";
  let tier = "compute";
  let contextWindow;
  let vramMib;

  if (def.capabilities !== undefined) {
    if (!isPlainObject(def.capabilities)) {
      errors.push('Adapter "capabilities" must be a plain object.');
    } else {
      const cap = def.capabilities;
      if (cap.modalities !== undefined) {
        if (
          !Array.isArray(cap.modalities) ||
          cap.modalities.length === 0 ||
          !cap.modalities.every((m) => typeof m === "string" && m.trim().length > 0)
        ) {
          errors.push('Adapter "capabilities.modalities" must be a non-empty array of strings.');
        } else {
          modalities = cap.modalities.map((m) => m.trim());
        }
      }

      if (cap.locality !== undefined) {
        if (typeof cap.locality !== "string" || !ADAPTER_LOCALITIES.has(cap.locality)) {
          errors.push('Adapter "capabilities.locality" must be "adapter" or "local".');
        } else {
          locality = cap.locality;
        }
      }

      if (cap.cost_tier !== undefined) {
        if (typeof cap.cost_tier !== "string" || !ADAPTER_COST_TIERS.has(cap.cost_tier)) {
          errors.push('Adapter "capabilities.cost_tier" must be "free", "low", or "frontier".');
        } else {
          costTier = cap.cost_tier;
        }
      }

      if (cap.tier !== undefined) {
        if (cap.tier !== "compute") {
          errors.push('Adapter "capabilities.tier" must be "compute".');
        } else {
          tier = cap.tier;
        }
      }

      if (cap.context_window !== undefined) {
        if (
          typeof cap.context_window !== "number" ||
          !Number.isInteger(cap.context_window) ||
          cap.context_window <= 0
        ) {
          errors.push('Adapter "capabilities.context_window" must be a positive integer.');
        } else {
          contextWindow = cap.context_window;
        }
      }

      if (cap.vram_mib !== undefined) {
        if (
          typeof cap.vram_mib !== "number" ||
          !Number.isFinite(cap.vram_mib) ||
          cap.vram_mib < 0
        ) {
          errors.push('Adapter "capabilities.vram_mib" must be a non-negative number.');
        } else {
          vramMib = cap.vram_mib;
        }
      }
    }
  }

  if (def.description !== undefined && typeof def.description !== "string") {
    errors.push('Adapter "description" must be a string when provided.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const capabilities = {
    modalities,
    locality,
    cost_tier: costTier,
    tier,
  };
  if (contextWindow !== undefined) {
    capabilities.context_window = contextWindow;
  }
  if (vramMib !== undefined) {
    capabilities.vram_mib = vramMib;
  }

  const normalized = {
    id: def.id.trim(),
    type: def.type,
    enabled,
    timeout_ms: timeoutMs,
    capabilities,
  };

  if (def.type === "cli") {
    normalized.command = def.command.trim();
    normalized.args = Array.isArray(def.args) ? [...def.args] : [];
    if (def.cwd !== undefined) {
      normalized.cwd = def.cwd.trim();
    }
    if (def.env !== undefined) {
      normalized.env = { ...def.env };
    }
  } else {
    normalized.url = def.url.trim();
    if (def.headers !== undefined) {
      normalized.headers = { ...def.headers };
    }
  }

  if (def.description !== undefined) {
    normalized.description = def.description;
  }

  return { ok: true, errors: [], adapter: normalized };
}

/**
 * Builds a language-agnostic CLI/HTTP adapter request payload.
 * @param {object} params
 * @returns {object}
 */
export function buildAdapterRequest({
  operation,
  payload = {},
  confidentialityTier = "internal",
  timeoutMs = 30000,
  requestId,
} = {}) {
  const resolvedRequestId =
    typeof requestId === "string" && requestId.trim().length > 0
      ? requestId.trim()
      : randomUUID();

  return {
    schema_version: ADAPTER_SCHEMA_VERSION,
    request_id: resolvedRequestId,
    operation,
    confidentiality_tier: confidentialityTier,
    timeout_ms: timeoutMs,
    payload,
  };
}

/**
 * Validates an outbound adapter request envelope.
 * @param {unknown} req
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAdapterRequest(req) {
  const errors = [];

  if (!isPlainObject(req)) {
    return { ok: false, errors: ["Adapter request must be a plain object."] };
  }

  if (req.schema_version !== ADAPTER_SCHEMA_VERSION) {
    errors.push(`Adapter request "schema_version" must be ${ADAPTER_SCHEMA_VERSION}.`);
  }

  if (typeof req.request_id !== "string" || req.request_id.trim().length === 0) {
    errors.push('Adapter request "request_id" must be a non-empty string.');
  }

  if (typeof req.operation !== "string" || !ADAPTER_OPERATIONS.includes(req.operation)) {
    errors.push(
      `Adapter request "operation" must be one of: ${ADAPTER_OPERATIONS.join(", ")}.`
    );
  }

  if (
    typeof req.confidentiality_tier !== "string" ||
    !CONFIDENTIALITY_TIERS.includes(req.confidentiality_tier)
  ) {
    errors.push(
      `Adapter request "confidentiality_tier" must be one of: ${CONFIDENTIALITY_TIERS.join(", ")}.`
    );
  }

  if (
    typeof req.timeout_ms !== "number" ||
    !Number.isFinite(req.timeout_ms) ||
    req.timeout_ms <= 0
  ) {
    errors.push('Adapter request "timeout_ms" must be a finite positive number.');
  }

  if (!isPlainObject(req.payload)) {
    errors.push('Adapter request "payload" must be a plain object.');
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Validates and normalizes an inbound adapter response envelope.
 * @param {unknown} res
 * @returns {{
 *   ok: boolean,
 *   errors: string[],
 *   normalized: { ok: boolean, status: string, result: any, error: string | null, metadata: object }
 * }}
 */
export function validateAdapterResponse(res) {
  const errors = [];

  if (!isPlainObject(res)) {
    const message = "Adapter response must be a plain object.";
    return {
      ok: false,
      errors: [message],
      normalized: {
        ok: false,
        status: "error",
        result: null,
        error: message,
        metadata: {},
      },
    };
  }

  if (res.schema_version !== undefined && res.schema_version !== ADAPTER_SCHEMA_VERSION) {
    errors.push(`Adapter response "schema_version" must be ${ADAPTER_SCHEMA_VERSION}.`);
  }

  if (typeof res.ok !== "boolean") {
    errors.push('Adapter response "ok" must be a boolean.');
  }

  if (
    res.status !== undefined &&
    (typeof res.status !== "string" || res.status.trim().length === 0)
  ) {
    errors.push('Adapter response "status" must be a non-empty string when provided.');
  }

  if (res.error !== undefined && res.error !== null && typeof res.error !== "string") {
    errors.push('Adapter response "error" must be a string or null.');
  }

  if (res.metadata !== undefined && !isPlainObject(res.metadata)) {
    errors.push('Adapter response "metadata" must be a plain object when provided.');
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      normalized: {
        ok: false,
        status: "error",
        result: null,
        error: errors.join(" "),
        metadata: {},
      },
    };
  }

  const normalizedStatus =
    typeof res.status === "string" && res.status.trim().length > 0
      ? res.status.trim()
      : res.ok
        ? "ok"
        : "error";

  return {
    ok: true,
    errors: [],
    normalized: {
      ok: res.ok,
      status: normalizedStatus,
      result: res.result === undefined ? null : res.result,
      error: res.error === undefined || res.error === null ? null : res.error,
      metadata: res.metadata === undefined ? {} : { ...res.metadata },
    },
  };
}
