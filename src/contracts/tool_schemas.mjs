import { ADAPTER_OPERATIONS, CONFIDENTIALITY_TIERS } from "./adapter_contract.mjs";

export const CORE_TOOL_NAMES = Object.freeze([
  "fusion_status",
  "fusion_delegate",
  "fusion_critique",
  "fusion_fanout",
]);

export const DISPATCH_TOOL_NAME = "fusion_dispatch";
export const DASHBOARD_RESOURCE_URI = "ui://fusion-bridge/dashboard.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export const REFUTATION_LENSES = Object.freeze([
  "correctness",
  "security",
  "hallucination",
  "scope_drift",
]);

export const CRITIQUE_VERDICTS = Object.freeze([
  "VERIFIED",
  "VERIFIED_WITH_CAVEATS",
  "REFUTED",
]);

const ROUTING_TIERS = Object.freeze(["auto", "fast", "deep", "frontier"]);
const CRITIQUE_TARGETS = Object.freeze(["auto", "local", "cloud", "both"]);
const DELEGATE_MODALITIES = Object.freeze(["text", "image"]);
const FANOUT_MODES = Object.freeze(["critique", "delegate"]);

function deepFreeze(obj) {
  if (obj === null || typeof obj !== "object" || Object.isFrozen(obj)) {
    return obj;
  }
  Object.freeze(obj);
  for (const value of Object.values(obj)) {
    deepFreeze(value);
  }
  return obj;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const TOOL_SCHEMAS = deepFreeze({
  fusion_status: {
    name: "fusion_status",
    description:
      "Report discovered hardware, local and cloud backends, active policy preset, headroom, and local savings/health scorecard.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        refresh: {
          type: "boolean",
          description: "Force a fresh hardware, local backend, and adapter discovery probe.",
        },
        include_hints: {
          type: "boolean",
          description: "Include read-only routing and health tuning hints from the local ledger.",
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Fusion Bridge" },
          { type: "global", title: "Fusion Bridge" },
        ],
      },
    },
  },
  fusion_delegate: {
    name: "fusion_delegate",
    description:
      "Offload a bounded text or image subtask to an eligible local or cloud model tier under Layer-1 safety and budget gates.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task"],
      properties: {
        task: {
          type: "string",
          minLength: 1,
          maxLength: 500000,
          description: "Bounded subtask instruction to execute.",
        },
        content: {
          type: "string",
          maxLength: 2000000,
          description: "Primary code, diff, or text payload for the subtask.",
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Supporting repository or specification context.",
        },
        file_paths: {
          type: "array",
          minItems: 0,
          maxItems: 32,
          description: "Optional guarded workspace text file paths to read, redact, and pack inside fusion-bridge.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
          },
        },
        continuation_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional ephemeral in-memory session continuation handle returned by a prior turn.",
        },
        images: {
          type: "array",
          minItems: 0,
          maxItems: 16,
          description: "Optional image inputs provided via guarded local path or base64 data.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              path: {
                type: "string",
                minLength: 1,
                maxLength: 4096,
              },
              data: {
                type: "string",
                minLength: 1,
                maxLength: 25000000,
              },
              mime_type: {
                type: "string",
                minLength: 3,
                maxLength: 256,
              },
            },
          },
        },
        modality: {
          type: "string",
          enum: [...DELEGATE_MODALITIES],
          description: "Workload modality.",
        },
        tier: {
          type: "string",
          enum: [...ROUTING_TIERS],
          description: "Requested capability tier.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description: "Confidentiality classification enforced by the Layer-1 airlock.",
        },
        accept: {
          type: "string",
          maxLength: 100000,
          description: "Explicit acceptance criteria for response verification.",
        },
        constraints: {
          type: "array",
          minItems: 0,
          maxItems: 64,
          description: "Hard constraints the delegated output must satisfy.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 10000,
          },
        },
        refuse_if_uncertain: {
          type: "boolean",
          description: "Require explicit refusal instead of guessing when evidence is missing.",
        },
        escalate: {
          type: "boolean",
          description: "Enable cheap-first escalation ladder on refusal or quality failure.",
        },
        max_escalations: {
          type: "number",
          minimum: 0,
          maximum: 10,
          description: "Maximum escalation hops allowed for this request.",
        },
        max_cost_usd: {
          type: "number",
          minimum: 0,
          maximum: 1000,
          description: "Hard maximum USD budget permitted for this request.",
        },
        backend_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Optional explicit backend identifier within Layer-1 eligible candidates.",
        },
        model: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Optional explicit model identifier on the selected backend.",
        },
      },
    },
  },
  fusion_critique: {
    name: "fusion_critique",
    description:
      "Run adversarial cross-model critique using structured refutation lenses and evidence-backed verdicts.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        content: {
          type: "string",
          minLength: 1,
          maxLength: 2000000,
          description: "Artifact, diff, plan, or code to critique.",
        },
        file_paths: {
          type: "array",
          minItems: 0,
          maxItems: 32,
          description: "Optional guarded workspace text file paths to critique directly.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
          },
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Supporting specification or repository context.",
        },
        continuation_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional ephemeral in-memory session continuation handle returned by a prior turn.",
        },
        lenses: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description: "Adversarial refutation lenses to evaluate.",
          items: {
            type: "string",
            enum: [...REFUTATION_LENSES],
          },
        },
        target: {
          type: "string",
          enum: [...CRITIQUE_TARGETS],
          description: "Target locality pool for critique execution.",
        },
        tier: {
          type: "string",
          enum: [...ROUTING_TIERS],
          description: "Requested capability tier.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description: "Confidentiality classification enforced by the Layer-1 airlock.",
        },
        escalate: {
          type: "boolean",
          description: "Enable escalation when lower tier cannot produce valid structured critique.",
        },
      },
    },
  },
  fusion_fanout: {
    name: "fusion_fanout",
    description:
      "Execute parallel multi-lens critiques or batched delegated subtasks with hardware-safe concurrency.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        mode: {
          type: "string",
          enum: [...FANOUT_MODES],
          description: "Batch execution mode (critique or delegate).",
        },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description: "Batch items to dispatch.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: {
                type: "string",
                minLength: 1,
                maxLength: 256,
              },
              task: {
                type: "string",
                maxLength: 500000,
              },
              content: {
                type: "string",
                maxLength: 2000000,
              },
              lens: {
                type: "string",
                enum: [...REFUTATION_LENSES],
              },
              tier: {
                type: "string",
                enum: [...ROUTING_TIERS],
              },
            },
          },
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Shared context across fanout items.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description: "Confidentiality classification enforced across all fanout items.",
        },
        max_concurrency: {
          type: "number",
          minimum: 1,
          maximum: 32,
          description: "Upper bound on concurrent executions.",
        },
      },
    },
  },
  fusion_dispatch: {
    name: "fusion_dispatch",
    description:
      "Dispatch probe, route, or compute jobs through a configured CLI or HTTP compute adapter.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["operation"],
      properties: {
        adapter_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Optional target adapter id (defaults to primary enabled adapter).",
        },
        operation: {
          type: "string",
          enum: [...ADAPTER_OPERATIONS],
          description: "Adapter protocol operation to invoke.",
        },
        payload: {
          type: "object",
          description: "Operation-specific JSON payload passed to the adapter.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description: "Confidentiality classification enforced before adapter egress.",
        },
        timeout_ms: {
          type: "number",
          minimum: 1,
          maximum: 86400000,
          description: "Execution timeout in milliseconds.",
        },
      },
    },
  },
});

/**
 * Returns the MCP tools active for the provided configuration.
 * Registers fusion_dispatch iff at least one configured adapter is enabled.
 * @param {object} [config]
 * @returns {Array<{ name: string, description: string, inputSchema: object }>}
 */
export function getRegisteredTools(config) {
  const tools = CORE_TOOL_NAMES.map((name) => TOOL_SCHEMAS[name]);
  if (
    Array.isArray(config?.adapters) &&
    config.adapters.some((a) => a && a.enabled !== false)
  ) {
    tools.push(TOOL_SCHEMAS[DISPATCH_TOOL_NAME]);
  }
  return tools;
}

function validateSchemaNode(schema, value, path, errors) {
  if (schema.type === "object") {
    if (!isPlainObject(value)) {
      errors.push(`${path}: expected object.`);
      return;
    }

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}.${reqKey}: required property is missing.`);
        }
      }
    }

    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          errors.push(`${path}.${key}: additional property is not allowed.`);
        }
      }
    }

    for (const [propKey, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, propKey) && value[propKey] !== undefined) {
        validateSchemaNode(propSchema, value[propKey], `${path}.${propKey}`, errors);
      }
    }
    return;
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array.`);
      return;
    }
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array must contain at least ${schema.minItems} item(s).`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: array must contain at most ${schema.maxItems} item(s).`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateSchemaNode(schema.items, value[i], `${path}[${i}]`, errors);
      }
    }
    return;
  }

  if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}: expected string.`);
      return;
    }
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: string length must be >= ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: string length must be <= ${schema.maxLength}.`);
    }
  } else if (schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`${path}: expected finite number.`);
      return;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: number must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: number must be <= ${schema.maximum}.`);
    }
  } else if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${path}: expected integer.`);
      return;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: integer must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: integer must be <= ${schema.maximum}.`);
    }
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`${path}: expected boolean.`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of [${schema.enum.join(", ")}].`);
  }
}

/**
 * Strictly validates MCP tool invocation arguments against the frozen inputSchema.
 * @param {string} toolName
 * @param {unknown} args
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateToolArguments(toolName, args = {}) {
  if (typeof toolName !== "string" || !Object.hasOwn(TOOL_SCHEMAS, toolName)) {
    return {
      ok: false,
      errors: [`Unknown tool "${String(toolName)}".`],
    };
  }

  const schema = TOOL_SCHEMAS[toolName].inputSchema;
  const errors = [];
  validateSchemaNode(schema, args, "$", errors);
  if (toolName === "fusion_critique" && isPlainObject(args)) {
    const hasContent = typeof args.content === "string" && args.content.length > 0;
    const hasFiles = Array.isArray(args.file_paths) && args.file_paths.length > 0;
    if (!hasContent && !hasFiles) {
      errors.push("$.content: either non-empty content or non-empty file_paths is required.");
    }
  }
  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Builds the standardized provenance envelope attached to every tool response.
 * Always enforces verification_needed: true.
 * @param {object} [meta]
 * @returns {object}
 */
export function buildProvenanceEnvelope(meta = {}) {
  const safeMeta = isPlainObject(meta) ? meta : {};
  const chain = safeMeta.escalationChain ?? safeMeta.escalation_chain;

  const routingReason = safeMeta.routingReason ?? safeMeta.routing_reason;
  const continuationId = safeMeta.continuationId ?? safeMeta.continuation_id;

  return {
    schema_version: 1,
    backend_used: safeMeta.backend_used ?? safeMeta.backendUsed ?? "unknown",
    model_used: safeMeta.model_used ?? safeMeta.modelUsed ?? "unknown",
    locality: safeMeta.locality ?? "local",
    tier: safeMeta.tier ?? "fast",
    escalated: Boolean(safeMeta.escalated),
    escalation_chain: Array.isArray(chain) ? [...chain] : [],
    redactions_applied: Number(safeMeta.redactionsApplied ?? safeMeta.redactions_applied ?? 0),
    secret_detected: Boolean(safeMeta.secretDetected ?? safeMeta.secret_detected),
    estimated_cost_usd: Number(safeMeta.estimatedCostUsd ?? safeMeta.estimated_cost_usd ?? 0),
    latency_ms: Number(safeMeta.latencyMs ?? safeMeta.latency_ms ?? 0),
    ...(typeof routingReason === "string" && routingReason.length > 0
      ? { routing_reason: routingReason }
      : {}),
    ...(typeof continuationId === "string" && continuationId.length > 0
      ? { continuation_id: continuationId }
      : {}),
    verification_needed: true,
  };
}
