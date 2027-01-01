import { ADAPTER_OPERATIONS, CONFIDENTIALITY_TIERS } from "./adapter_contract.mjs";

export const CORE_TOOL_NAMES = Object.freeze([
  "fusion_status",
  "fusion_delegate",
  "fusion_critique",
  "fusion_fanout",
]);

export const DISPATCH_TOOL_NAME = "fusion_dispatch";
export const ALL_TOOL_NAMES = Object.freeze([...CORE_TOOL_NAMES, DISPATCH_TOOL_NAME]);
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

export const CRITIQUE_MODES = Object.freeze(["standard", "claimcheck"]);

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

const PROVENANCE_OUTPUT_SCHEMA = {
  type: "object",
  description: "Routing provenance. verification_needed is always true: treat the result as a claim.",
  required: ["backend_used", "tier", "verification_needed"],
  properties: {
    schema_version: { type: "integer", description: "Provenance envelope schema version." },
    backend_used: { type: "string", description: "Backend that produced the result." },
    model_used: { type: "string", description: "Model that produced the result." },
    locality: { type: "string", description: "local, cloud, or hybrid." },
    tier: { type: "string", description: "Tier that produced the result." },
    escalated: { type: "boolean", description: "True if a stronger tier was needed." },
    escalation_chain: {
      type: "array",
      description: "Ordered list of escalation attempts made during routing.",
      items: { type: "object", description: "Single escalation attempt record." },
    },
    redactions_applied: { type: "number", description: "Count of secrets that Layer 1 removed before egress." },
    secret_detected: { type: "boolean", description: "True if Layer 1 found a secret in the input." },
    estimated_cost_usd: { type: "number", description: "Estimated cost in USD." },
    latency_ms: { type: "number", description: "Wall-clock time in milliseconds." },
    routing_reason: { type: "string", description: "Reason code explaining why the router selected this tier or backend." },
    continuation_id: { type: "string", description: "Handle to continue this session." },
    verification_needed: { type: "boolean", description: "Always true." },
  },
};

// Loose on purpose: error payloads ({ ok: false, error, code, provenance }) must also conform.
function toolOutputSchema(properties) {
  return {
    type: "object",
    required: ["ok", "provenance"],
    properties: {
      ok: { type: "boolean", description: "False if the call failed. Then error and code give the cause." },
      error: { type: "string", description: "Error message when ok is false." },
      code: { type: "string", description: "Machine-readable error code when ok is false." },
      error_code: { type: "string", description: "Machine-readable error code when an error occurs." },
      idempotent_replay: {
        type: "string",
        description: "Present when served via request idempotency (cached_settled or coalesced_in_flight).",
      },
      truncated_for_inline_cap: {
        type: "boolean",
        description: "True when the inline tool output exceeded max_inline_utf8_bytes and spilled to disk.",
      },
      max_inline_utf8_bytes: {
        type: "integer",
        description: "Maximum UTF-8 byte budget allowed for inline MCP content text.",
      },
      original_utf8_bytes: {
        type: "integer",
        description: "Full UTF-8 byte size of the redacted serialized output before inline truncation.",
      },
      full_output_sha256: {
        type: "string",
        description: "SHA-256 hex digest of the full redacted serialized output.",
      },
      spillover_file_path: {
        type: "string",
        description: "Local filesystem path to the redacted full output file when written.",
      },
      spillover_path: {
        type: "string",
        description: "Alias of spillover_file_path pointing to the redacted full output file when written.",
      },
      spillover_write_error: {
        type: "string",
        description: "Error message if writing the redacted spillover file failed.",
      },
      preview_text: {
        type: "string",
        description: "UTF-8 safe prefix preview of the full redacted serialized output.",
      },
      ...properties,
      provenance: PROVENANCE_OUTPUT_SCHEMA,
    },
  };
}

const IMAGES_SCHEMA = {
  type: "array",
  minItems: 0,
  maxItems: 16,
  description:
    "Image inputs. Give each image as a local path inside the workspace, or as base64 data with mime_type. When images are present and modality is not set, modality becomes image.",
  items: {
    type: "object",
    additionalProperties: false,
    description: "Single image attachment specified by workspace path or base64 data.",
    properties: {
      path: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        description: "Local image file path inside the approved workspace roots.",
      },
      data: {
        type: "string",
        minLength: 1,
        maxLength: 25000000,
        description: "Base64 image data. Use it in place of path.",
      },
      mime_type: {
        type: "string",
        minLength: 3,
        maxLength: 256,
        description: "Image MIME type, for example image/png. It must match the image data.",
      },
    },
  },
};

export const TOOLS = deepFreeze([
  {
    name: "fusion_status",
    title: "Fusion Bridge Status",
    outputSchema: toolOutputSchema({
      compact: { type: "boolean", description: "True when compact mode is active (default); false when verbose=true." },
      server_version: { type: "string", description: "fusion-bridge version." },
      active_preset: { type: "string", description: "Active policy preset." },
      privacy_mode: { type: "string", description: "Active privacy mode." },
      cloud_spend_opt_in: { type: "boolean", description: "True if paid cloud calls are allowed." },
      max_cost_usd: { type: "number", description: "Configured budget cap in USD." },
      allow_adapters: { type: "boolean", description: "True if compute adapters are enabled." },
      hardware: { type: "object", description: "Detected OS, CPU, GPU, and VRAM data." },
      headroom: { type: "object", description: "Hardware headroom check for local inference." },
      local_endpoints: {
        type: "array",
        description: "Local model endpoints found by discovery.",
        items: { type: "object", description: "Discovered local endpoint summary." },
      },
      cloud_keys_present: { type: "object", description: "Cloud providers with an API key in the environment." },
      capabilities: {
        type: "array",
        description: "Routable backend and model candidates, with tier, locality, and reachability. public_only backends accept only public requests.",
        items: { type: "object", description: "Routable backend and model candidate." },
      },
      adapters: {
        type: "array",
        description: "Configured compute adapters and probe results.",
        items: { type: "object", description: "Configured compute adapter summary." },
      },
      managed_local_servers: { type: "object", description: "State of auto-managed local inference servers." },
      session_id: { type: "string", description: "Active MCP server session identifier." },
      scorecard: { type: "object", description: "Savings and health scorecard from the local ledger." },
      telemetry: { type: "object", description: "Current session telemetry rollup." },
      telemetry_7d: { type: "object", description: "Last 7 days telemetry rollup." },
      telemetry_all: { type: "object", description: "All-time telemetry rollup." },
      telemetry_daily: {
        type: "array",
        description: "Calls, context avoided, and estimated savings for each of the last 14 local days, when verbose is true.",
        items: { type: "object", description: "Totals for one local calendar day." },
      },
      tuning_hints: {
        type: "array",
        description: "Read-only routing hints, when include_hints is true.",
        items: { type: "string", description: "Single read-only routing or health hint." },
      },
      update_check: { type: "object", description: "Cached npm version check result." },
    }),
    description:
      "Shows the fusion-bridge state on this machine. It includes hardware and VRAM headroom, reachable local backends, cloud API keys found, the policy preset, the budget cap, adapters, and savings telemetry. Use this tool first in a session, and before large fusion_delegate or fusion_fanout jobs, to find which tiers can run. It does not run a model and does not spend money. It uses cached discovery data. Set refresh=true to probe local endpoints and adapters again. This can take some seconds. Outside local-only mode, it also does a cached daily npm version check. Returns a JSON status object with a provenance envelope.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [],
      properties: {
        refresh: {
          type: "boolean",
          description:
            "If true, probe the hardware, local backends, and enabled adapters again and ignore cached results. Default false. Use it after you start or stop a local model server.",
        },
        cached_hardware: {
          type: "boolean",
          description:
            "If true, reuse the last hardware reading at any age. A failed GPU check is tried again after a minute. For dashboard polling. Default false. Ignored when refresh is true.",
        },
        include_hints: {
          type: "boolean",
          description:
            "If true, include read-only routing and health tuning hints from the local telemetry ledger. Defaults to false in compact mode and true when verbose is true.",
        },
        verbose: {
          type: "boolean",
          description:
            "If true, return full unclipped model and task history plus detailed hardware and endpoint metadata. Default false (compact <= 4 KB summary).",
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
  {
    name: "fusion_delegate",
    title: "Delegate Subtask",
    outputSchema: toolOutputSchema({
      output: { type: "string", description: "The model output. Verify it before you use it." },
      refused: { type: "boolean", description: "True if the model refused or returned an empty response." },
      truncated: { type: "boolean", description: "True if the model stopped at the output token limit (finish_reason=length)." },
      refusal_reason: { type: "string", description: "Why the model refused, when refused is true." },
      contract: { type: "object", description: "Compact contract metadata (has_accept, constraints_count, refuse_if_uncertain)." },
      context_floor_bumped: { type: "boolean", description: "True if the router bumped tier to fit the payload." },
      context_floor_reason: { type: "string", description: "Reason the context floor bumped the tier." },
      routing_reason: { type: "string", description: "Reason code for the selected route." },
      continuation_id: { type: "string", description: "Handle to continue this session." },
      packed: { type: "boolean", description: "True if Smart Pack trimmed low-priority files or hunks." },
      dropped_files: {
        type: "array",
        description: "Files that did not fit the model context window.",
        items: { type: "string", description: "Workspace file path omitted by Smart Pack." },
      },
    }),
    description:
      "Sends one bounded text or image subtask to a lower-cost local or cloud model. Use it for drafts, structured extraction, summaries, log triage, or screenshot reading. To review an artifact, use fusion_critique. For many independent subtasks in one call, use fusion_fanout. Before a request leaves the machine, Layer 1 removes secrets and applies the confidentiality tier and the max_cost_usd budget cap. It does not change workspace files. It can start a configured local model server, which stops when idle. Returns the model output, a refused flag, an optional continuation_id, and a provenance envelope (backend_used, tier, escalated, redactions_applied, estimated_cost_usd). The output is a claim. Verify it before you use it.",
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
          description:
            "The subtask instruction. Make it self-contained. The model does not see your conversation, only task, content, context, files, and images.",
        },
        content: {
          type: "string",
          maxLength: 2000000,
          description: "The main payload for the subtask: code, a diff, or text.",
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Supporting repository or specification context for the subtask.",
        },
        file_paths: {
          type: "array",
          minItems: 0,
          maxItems: 32,
          description:
            "Workspace text files that fusion-bridge reads, redacts, and adds to content. Use this in place of pasting large files. The path guard rejects paths outside the approved workspace roots.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Workspace relative or absolute text file path.",
          },
        },
        continuation_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "The continuation_id from an earlier call. It adds that session's prior turns as context. The session keeps the strictest confidentiality tier used so far. Handles stay in memory for 30 minutes and are lost when the server stops.",
        },
        images: IMAGES_SCHEMA,
        modality: {
          type: "string",
          enum: [...DELEGATE_MODALITIES],
          description: "text or image. Default: image if images are present, otherwise text.",
        },
        tier: {
          type: "string",
          enum: [...ROUTING_TIERS],
          description:
            "Capability tier. fast: small, quick model. deep: larger model. frontier: strongest eligible model. auto (default): the router selects the tier.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description:
            "Data classification for the Layer-1 airlock. public and internal (default) can go to cloud backends if the policy and budget allow it. confidential and local_only never leave this machine.",
        },
        accept: {
          type: "string",
          maxLength: 100000,
          description:
            "Acceptance criteria. fusion-bridge sends them to the model as rules the response must satisfy.",
        },
        constraints: {
          type: "array",
          minItems: 0,
          maxItems: 64,
          description: "Hard rules the output must obey. fusion-bridge sends them to the model as a numbered list.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 10000,
            description: "Single hard output constraint.",
          },
        },
        refuse_if_uncertain: {
          type: "boolean",
          description:
            "If true, the model must refuse and list what is missing, and not guess, when evidence is missing. The result then has refused=true. Default false.",
        },
        escalate: {
          type: "boolean",
          description:
            "If true, a refusal or an empty response causes a retry on a stronger tier. Default false.",
        },
        max_escalations: {
          type: "number",
          minimum: 0,
          maximum: 10,
          description:
            "Maximum escalation steps for this request. It cannot exceed the configured max_escalations (default 2).",
        },
        max_cost_usd: {
          type: "number",
          minimum: 0,
          maximum: 1000,
          description:
            "Budget cap in USD for this request. It can only lower the configured max_cost_usd. The default configured cap is 0, which allows only free backends.",
        },
        backend_id: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description:
            "Pin a backend_id from the fusion_status capabilities list. The backend must still pass the Layer-1 checks.",
        },
        model: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Pin a model id on the selected backend.",
        },
        has_json_tools: {
          type: "boolean",
          description:
            "If true, route away from ngram-mod-only presets (llama.cpp#33299) and honor single-tool-per-turn hints.",
        },
        client_request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Optional idempotency key matching ^[A-Za-z0-9._:-]{1,128}$ for retry deduplication and fast cancellation.",
        },
      },
    },
  },
  {
    name: "fusion_critique",
    title: "Adversarial Critique",
    outputSchema: toolOutputSchema({
      verdict: {
        type: "string",
        enum: [...CRITIQUE_VERDICTS],
        description: "Overall verdict. A P0 finding always gives REFUTED.",
      },
      agreement: { type: "string", description: "Critic agreement level (single, unanimous, split, or none)." },
      summary: { type: "string", description: "Short summary of the review." },
      lenses: {
        type: "array",
        description: "Lenses that were applied.",
        items: { type: "string", description: "Refutation lens name." },
      },
      findings: {
        type: "array",
        description: "Findings sorted by severity. Each has severity (P0, P1, P2), location, claim, evidence, and patch_guidance.",
        items: { type: "object", description: "Structured critique finding." },
      },
      truncated: { type: "boolean", description: "True if a critic model stopped at the output token limit (finish_reason=length)." },
      mode: { type: "string", enum: [...CRITIQUE_MODES], description: "Critique mode executed (standard or claimcheck)." },
      parse_failed: { type: "boolean", description: "True if a model gave an empty or unreadable answer, so nothing was checked by it. Run the review again." },
      claimcheck: { type: "object", description: "Two-call blind ClaimCheck back-translation and semantic judge result." },
      proof_receipt: { type: "object", description: "Tamper-evident vericoding-receipt.v1 proof receipt." },
      per_critic: {
        type: "array",
        description: "Result from each reviewer pool.",
        items: { type: "object", description: "Single critic pool verdict summary." },
      },
      routing_reason: { type: "string", description: "Reason code for the selected critique route." },
      continuation_id: { type: "string", description: "Handle to continue this session." },
    }),
    description:
      "Gets an adversarial review of a diff, patch, plan, or spec from a second model. Use it before you accept risky or security-sensitive changes. To run many lenses or artifacts in parallel, use fusion_fanout. To generate content, use fusion_delegate. Give content, file_paths, or both. Layer 1 removes secrets and applies the confidentiality tier and budget cap before egress. It does not change files. Returns a verdict (VERIFIED, VERIFIED_WITH_CAVEATS, or REFUTED), a summary, and findings sorted by severity (P0, P1, P2). Each finding has location, claim, evidence, and patch_guidance. A P0 finding always gives REFUTED. Check each finding against the real code.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    // Claude Code caps MCP text at 50,000 chars unless the tool raises it (hard max 500,000).
    _meta: {
      "anthropic/maxResultSizeChars": 200000,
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
          description: "The artifact to review: a diff, plan, spec, or code. Give content, file_paths, or both.",
        },
        file_paths: {
          type: "array",
          minItems: 0,
          maxItems: 32,
          description:
            "Workspace text files to review. fusion-bridge reads and redacts them and adds them to content. The path guard rejects paths outside the approved workspace roots.",
          items: {
            type: "string",
            minLength: 1,
            maxLength: 4096,
            description: "Workspace relative or absolute file path to review.",
          },
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Supporting specification or repository context. The reviewer uses it as reference, not as the review target.",
        },
        continuation_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "The continuation_id from an earlier call. It adds that session's prior turns as context. Handles stay in memory for 30 minutes and are lost when the server stops.",
        },
        lenses: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description:
            "Review lenses. correctness: logic and behavior defects. security: vulnerabilities and unsafe patterns. hallucination: claims, APIs, or symbols with no support. scope_drift: changes outside the stated goal. Default: correctness and security.",
          items: {
            type: "string",
            enum: [...REFUTATION_LENSES],
            description: "Refutation lens name.",
          },
        },
        target: {
          type: "string",
          enum: [...CRITIQUE_TARGETS],
          description:
            "Where the reviewer runs. local: models on this machine. cloud: cloud backends, if the policy and budget allow it. both: one reviewer from each pool, with an arbitrated verdict. auto (default): the router selects.",
        },
        tier: {
          type: "string",
          enum: [...ROUTING_TIERS],
          description:
            "Reviewer capability tier. fast: small, quick model. deep (default): larger model. frontier: strongest eligible model. auto: the router selects.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description:
            "Data classification for the Layer-1 airlock. public and internal (default) can go to cloud backends if the policy and budget allow it. confidential and local_only never leave this machine.",
        },
        escalate: {
          type: "boolean",
          description:
            "If true, a malformed or unparseable review causes a retry on a stronger tier. Default false.",
        },
        mode: {
          type: "string",
          enum: [...CRITIQUE_MODES],
          description:
            "Review mode. standard (default): adversarial multi-lens critique. claimcheck: two-call blind specification back-translation and semantic judge.",
        },
        spec_path: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          description:
            "Optional repository-relative path to a frozen specification file verified against git HEAD before critique.",
        },
        requirement_text: {
          type: "string",
          minLength: 1,
          maxLength: 500000,
          description:
            "Original human requirement text for claimcheck mode. Withheld from Call 1 informalizer and passed only to Call 2 semantic judge.",
        },
        client_request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Optional idempotency key matching ^[A-Za-z0-9._:-]{1,128}$ for retry deduplication and fast cancellation.",
        },
      },
    },
  },
  {
    name: "fusion_fanout",
    title: "Parallel Fanout",
    outputSchema: toolOutputSchema({
      warning: { type: "string", description: "Present when the combined reply exceeds ~8,000 characters; suggests requesting fewer items." },
      mode: { type: "string", enum: [...FANOUT_MODES], description: "Mode that was used." },
      effective_concurrency: { type: "number", description: "Concurrency after hardware limits." },
      total: { type: "number", description: "Count of items." },
      succeeded: { type: "number", description: "Count of items with ok=true." },
      failed: { type: "number", description: "Count of items with ok=false." },
      items: {
        type: "array",
        description: "Per-item results in input order. Each has ok, id, and the tool result or error.",
        items: { type: "object", description: "Single fanout item result." },
      },
      arbitrated: { type: "object", description: "Critique mode only: the arbitrated verdict across items." },
    }),
    description:
      "Runs many critique lenses or independent delegate subtasks in one call. Use it in place of many fusion_critique or fusion_delegate calls when the items do not depend on each other. Cloud items run in parallel, up to 8 at a time. Local items run one at a time on hosts with one GPU or no GPU, to prevent out-of-memory errors. Each item is isolated: if one item fails, the other items continue. Layer-1 safety and budget gates apply to each item. Returns per-item results (ok, id, and the tool result or error), total, succeeded, and failed counts, and a provenance envelope with the total cost. In critique mode, it also returns an arbitrated verdict.",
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
          description:
            "critique: review each item with fusion_critique. delegate: run each item with fusion_delegate. Default: critique if every item has a lens and no task, otherwise delegate.",
        },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description: "The batch items. Each item runs as one independent critique or delegate call.",
          items: {
            type: "object",
            additionalProperties: false,
            description: "Single independent fanout item.",
            properties: {
              id: {
                type: "string",
                minLength: 1,
                maxLength: 256,
                description: "Your label for this item. It is returned with the result. Default: item-1, item-2, and so on.",
              },
              task: {
                type: "string",
                maxLength: 500000,
                description:
                  "Delegate mode: the subtask instruction. Critique mode: used as the artifact if content is empty.",
              },
              content: {
                type: "string",
                maxLength: 2000000,
                description: "The payload for this item. Critique mode: the artifact to review.",
              },
              lens: {
                type: "string",
                enum: [...REFUTATION_LENSES],
                description: "Critique mode only: the review lens for this item. Default correctness.",
              },
              tier: {
                type: "string",
                enum: [...ROUTING_TIERS],
                description: "Capability tier for this item. Default: deep in critique mode, auto in delegate mode.",
              },
              images: {
                ...IMAGES_SCHEMA,
                description:
                  "Delegate mode only: image inputs for this item. Give each image as a local path inside the workspace, or as base64 data with mime_type. Use paths for large batches, because base64 images stay in memory for the whole call.",
              },
            },
          },
        },
        context: {
          type: "string",
          maxLength: 2000000,
          description: "Context that fusion-bridge sends with every item.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description:
            "Data classification for all items. public and internal (default) can go to cloud backends if the policy and budget allow it. confidential and local_only never leave this machine.",
        },
        max_concurrency: {
          type: "number",
          minimum: 1,
          maximum: 32,
          description:
            "Maximum items that run at the same time. Default 4. fusion-bridge lowers it to protect hardware: 8 for cloud, 1 for local on hosts with one GPU or no GPU, and the GPU count on multi-GPU hosts. Calls with images use the local limit.",
        },
        client_request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Optional idempotency key matching ^[A-Za-z0-9._:-]{1,128}$ for retry deduplication and fast cancellation.",
        },
      },
    },
  },
  {
    name: "fusion_dispatch",
    title: "Compute Adapter Dispatch",
    outputSchema: toolOutputSchema({
      adapter_id: { type: "string", description: "Adapter that ran the operation." },
      adapter_type: { type: "string", description: "Adapter transport type (cli or http)." },
      operation: { type: "string", enum: [...ADAPTER_OPERATIONS], description: "Adapter operation executed." },
      request_id: { type: "string", description: "Unique adapter request identifier." },
      status: { type: "string", description: "Adapter status value." },
      result: { type: "object", description: "Adapter result payload." },
      metadata: { type: "object", description: "Additional adapter response metadata." },
    }),
    description:
      "Sends a probe, route, or dispatch operation to a configured CLI or HTTP compute adapter, for example a Colab, Modal, RunPod, or Slurm job. Use it for heavy or long-running compute that a model call cannot do; use fusion_delegate for model subtasks. This tool exists only when an adapter is enabled in config. It can start remote jobs that cost money, so check the payload first. Layer 1 applies the confidentiality tier before egress. Returns ok, adapter_id, status, the adapter result, and a provenance envelope.",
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
          description: "The adapter id from config. Default: the first enabled adapter.",
        },
        operation: {
          type: "string",
          enum: [...ADAPTER_OPERATIONS],
          description:
            "probe: check that the adapter is reachable. route: get an eligibility, cost, and latency estimate without running the job. dispatch: start the job.",
        },
        payload: {
          type: "object",
          description: "Operation-specific JSON payload that fusion-bridge sends to the adapter unchanged.",
        },
        confidentiality: {
          type: "string",
          enum: [...CONFIDENTIALITY_TIERS],
          description:
            "Data classification for the Layer-1 airlock. confidential and local_only block egress to remote adapters. Default internal.",
        },
        timeout_ms: {
          type: "number",
          minimum: 1,
          maximum: 86400000,
          description: "Timeout in milliseconds. Default: the adapter timeout_ms, or 30000.",
        },
        client_request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Optional idempotency key matching ^[A-Za-z0-9._:-]{1,128}$ for retry deduplication and fast cancellation.",
        },
      },
    },
  },
]);

export const TOOL_SCHEMAS = deepFreeze(
  Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]))
);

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
    const hasContent = typeof args.content === "string" && args.content.trim().length > 0;
    const hasFiles = Array.isArray(args.file_paths) && args.file_paths.length > 0;
    if (!hasContent && !hasFiles) {
      errors.push("$.content: either non-empty content or non-empty file_paths is required.");
    }
    if (typeof args.spec_path === "string" && args.spec_path.trim().length === 0) {
      errors.push("$.spec_path: spec_path must not be whitespace-only.");
    }
    if (args.mode === "claimcheck") {
      const hasReq =
        typeof args.requirement_text === "string" && args.requirement_text.trim().length > 0;
      if (!hasReq) {
        errors.push("$.requirement_text: non-empty requirement_text is required when mode is claimcheck.");
      }
    }
  }
  return {
    ok: errors.length === 0,
    errors,
  };
}

/**
 * Validates a tool's structuredContent payload against its declared outputSchema.
 * @param {string} toolName
 * @param {unknown} payload
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateToolOutput(toolName, payload) {
  const schema = TOOL_SCHEMAS[toolName]?.outputSchema;
  if (!schema) {
    return { ok: false, errors: [`No outputSchema for tool "${String(toolName)}".`] };
  }
  const errors = [];
  validateSchemaNode(schema, payload, "$", errors);
  return { ok: errors.length === 0, errors };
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
