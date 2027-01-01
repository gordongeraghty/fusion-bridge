import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { getConfigDir, loadConfig } from "../contracts/config_schema.mjs";
import {
  buildProvenanceEnvelope,
  DASHBOARD_RESOURCE_URI,
  DISPATCH_TOOL_NAME,
  MCP_APP_MIME_TYPE,
  TOOL_SCHEMAS,
  validateToolArguments,
} from "../contracts/tool_schemas.mjs";
import { readPackageVersion } from "../contracts/version.mjs";
import { createLedger } from "../observability/ledger.mjs";
import { defaultLocalManager } from "../providers/local_manager.mjs";
import { createContinuationStore } from "../router/continuation.mjs";
import { createRequestQueue } from "../router/queue.mjs";
import {
  CLIENT_REQUEST_ID_RE,
  createRequestIdempotencyStore,
} from "../router/request_idempotency.mjs";
import { runGit } from "../safety/find_program.mjs";
import { createInFlightLedger, hashToolsManifest } from "../safety/policy_lattice.mjs";
import { loadGuardedFilePaths, validateLocalFilePath } from "../safety/path_guard.mjs";
import { redactSensitiveContent, scanJsonValue } from "../safety/redact.mjs";
import { runCritiqueTool } from "../tools/critique.mjs";
import { runDelegateTool } from "../tools/delegate.mjs";
import { runDispatchTool } from "../tools/dispatch.mjs";
import { runFanoutTool } from "../tools/fanout.mjs";
import { runStatusTool } from "../tools/status.mjs";
import { enforceInlinePayloadBudget, deleteOldSpillFiles, inlineReplyLimit } from "./payload_budget.mjs";

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
export const MCP_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
export const MCP_SERVER_INFO = Object.freeze({
  name: "fusion-bridge",
  version: readPackageVersion(),
});

const ListToolsRequestSchema = "tools/list";
const CallToolRequestSchema = "tools/call";

function hasEnabledAdapter(config) {
  return (
    Array.isArray(config?.adapters) &&
    config.adapters.some((adapter) => adapter && adapter.enabled !== false)
  );
}

function createZeroDepRegistry() {
  const registeredTools = new Map();
  const requestHandlers = new Map();
  return {
    registerTool(name, definition, handler) {
      registeredTools.set(name, { definition, handler });
    },
    setRequestHandler(method, handler) {
      requestHandlers.set(method, handler);
    },
    getRegisteredMap() {
      return registeredTools;
    },
    getHandler(method) {
      return requestHandlers.get(method);
    },
  };
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return MCP_PROTOCOL_VERSION;
}

function sanitizeClientInfo(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 128) : "";
  const version = typeof raw.version === "string" ? raw.version.trim().slice(0, 128) : "";
  if (!name && !version) {
    return null;
  }
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
  };
}

// What the files named in a request hold now. A repeated request gets the earlier answer only if they are
// still the same. A file that may not be read counts by its refusal.
function hashNamedFiles(args, pathGuardOptions) {
  const texts = [...(Array.isArray(args.file_paths) ? args.file_paths : []), args.spec_path];
  const images = [args, ...(Array.isArray(args.items) ? args.items : [])].flatMap((part) =>
    Array.isArray(part?.images) ? part.images.map((image) => image?.path) : []
  );
  const isPath = (value) => typeof value === "string" && value.trim() !== "";
  const states = [];
  for (const file of texts.filter(isPath)) {
    try {
      states.push(loadGuardedFilePaths([file], pathGuardOptions).mergedText);
    } catch (err) {
      states.push(`refused ${err?.code ?? ""}`);
    }
  }
  for (const file of images.filter(isPath)) {
    const baseDir = pathGuardOptions?.baseDir ?? process.cwd();
    const check = validateLocalFilePath(file, {
      allowedRoots: pathGuardOptions?.allowedRoots ?? [baseDir],
      baseDir,
      allowImagesOnly: true,
      mustExist: true,
    });
    const stat = check.ok && check.resolvedPath ? fs.statSync(check.resolvedPath, { throwIfNoEntry: false }) : null;
    states.push(stat ? `${stat.size} ${stat.mtimeMs}` : "refused");
  }
  return states.length === 0 ? "" : crypto.createHash("sha256").update(JSON.stringify(states)).digest("hex");
}

// Hides secrets in each field of an answer before it becomes one JSON text. There a line break is written
// as "\n", and rules that need the start of a line miss a password in a YAML file, for example. A proof
// receipt stays as it is, or its checksum would no longer match.
function redactFields(payload) {
  const { proof_receipt: receipt, ...fields } = JSON.parse(JSON.stringify(payload));
  const { value } = scanJsonValue(fields, redactSensitiveContent);
  return receipt === undefined ? value : { ...value, proof_receipt: receipt };
}

function redactObjectStrings(value, redactFn, seen = new WeakSet()) {
  if (typeof value === "string") {
    return String(redactFn(value));
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    try {
      return value.map((item) => redactObjectStrings(item, redactFn, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return null;
    seen.add(value);
    try {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        out[k] = redactObjectStrings(v, redactFn, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

const GIT_HEAD_RE = /^[0-9a-f]{40}$/i;

function resolveImmutableGitHead(repoRoot) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    return "UNRESOLVED";
  }
  try {
    const res = runGit(["rev-parse", "--verify", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 2000,
    });
    const sha = res.status === 0 ? String(res.stdout || "").trim() : "";
    return GIT_HEAD_RE.test(sha) ? sha : "UNRESOLVED";
  } catch {
    return "UNRESOLVED";
  }
}

/**
 * Creates a testable MCP JSON-RPC protocol handler with strict schema validation,
 * cancellation propagation, progress notifications, bounded concurrency, and provenance envelopes.
 */
export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  const configPath = options.configPath;
  const staticConfig = options.config || null;
  const getConfigFn =
    typeof options.getConfig === "function"
      ? options.getConfig
      : () => (staticConfig ? staticConfig : loadConfig({ env, configPath }));

  const ledger = options.ledger || createLedger({ env, configDir: options.configDir });
  const inFlightLedger = options.inFlightLedger || createInFlightLedger();
  const pathGuardOptions = options.pathGuardOptions || null;
  const repoRoot = options.repoRoot || pathGuardOptions?.baseDir || process.cwd();
  const gitHead =
    typeof options.gitHead === "string" && GIT_HEAD_RE.test(options.gitHead.trim())
      ? options.gitHead.trim()
      : resolveImmutableGitHead(repoRoot);
  const receiptHmacSecret =
    (typeof options.receiptHmacSecret === "string" && options.receiptHmacSecret.trim()) ||
    (typeof env?.FUSION_RECEIPT_HMAC_SECRET === "string" && env.FUSION_RECEIPT_HMAC_SECRET.trim()) ||
    crypto.randomBytes(32).toString("hex");
  const localManager = options.localManager || defaultLocalManager;
  const continuationStore = options.continuationStore || createContinuationStore();
  const sessionId = options.sessionId || `sess_${crypto.randomBytes(6).toString("hex")}`;
  const deps = options.deps || {};
  const candidates = options.candidates || null;
  const hardware = options.hardware || null;
  const discoveredEndpoints = options.discoveredEndpoints || null;
  const cloudEnvKeys = options.cloudEnvKeys || null;

  const requestQueue = createRequestQueue({
    maxConcurrency: options.maxConcurrency ?? 4,
    maxQueueSize: options.maxQueueSize ?? 32,
  });
  const idempotencyStore =
    options.idempotencyStore ||
    createRequestIdempotencyStore({
      maxEntries: options.maxIdempotencyEntries,
      ttlMs: options.idempotencyTtlMs,
    });
  const idempotentTools = new Set([
    "fusion_delegate",
    "fusion_critique",
    "fusion_fanout",
    "fusion_dispatch",
  ]);

  const activeControllers = new Map();
  let clientInfo = null;
  const sendMessage =
    typeof options.send === "function"
      ? options.send
      : (msg) => {
          process.stdout.write(`${JSON.stringify(msg)}\n`);
        };

  function resolveConfig() {
    return getConfigFn();
  }

  function buildToolRuntime({ signal, onProgress, clientInfo: callClientInfo = null }) {
    const config = resolveConfig();
    return {
      config,
      ledger,
      inFlightLedger,
      repoRoot,
      gitHead,
      receiptHmacSecret,
      localManager,
      continuationStore,
      sessionId,
      clientInfo: callClientInfo ?? clientInfo,
      env,
      signal,
      onProgress,
      deps,
      ...(pathGuardOptions ? { pathGuardOptions } : {}),
      ...(candidates ? { candidates } : {}),
      ...(hardware ? { hardware } : {}),
      ...(discoveredEndpoints ? { discoveredEndpoints } : {}),
      ...(cloudEnvKeys ? { cloudEnvKeys } : {}),
    };
  }

  const server = createZeroDepRegistry();

  server.registerTool("fusion_status", TOOL_SCHEMAS.fusion_status, (toolArgs, runtime) =>
    runStatusTool(toolArgs, runtime)
  );
  server.registerTool("fusion_delegate", TOOL_SCHEMAS.fusion_delegate, (toolArgs, runtime) =>
    runDelegateTool(toolArgs, runtime)
  );
  server.registerTool("fusion_critique", TOOL_SCHEMAS.fusion_critique, (toolArgs, runtime) =>
    runCritiqueTool(toolArgs, runtime)
  );
  server.registerTool("fusion_fanout", TOOL_SCHEMAS.fusion_fanout, (toolArgs, runtime) =>
    runFanoutTool(toolArgs, runtime)
  );
  server.registerTool("fusion_dispatch", TOOL_SCHEMAS.fusion_dispatch, (toolArgs, runtime) =>
    runDispatchTool(toolArgs, runtime)
  );

  function getTools() {
    const includeDispatch = hasEnabledAdapter(resolveConfig());
    const tools = [];
    for (const [name, entry] of server.getRegisteredMap().entries()) {
      if (name === DISPATCH_TOOL_NAME && !includeDispatch) continue;
      tools.push(entry.definition);
    }
    return tools;
  }

  function buildProgressEmitter(progressToken, signal) {
    if (progressToken === undefined || progressToken === null) {
      return null;
    }
    return ({ progress, total, message }) => {
      if (signal?.aborted) return;
      sendMessage({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken,
          progress: Number(progress ?? 0),
          ...(total !== undefined ? { total: Number(total) } : {}),
          ...(message ? { message: String(message) } : {}),
        },
      });
    };
  }

  function formatToolResponse(payload, isError = false, toolName = "tool", callClientInfo = null) {
    const withProvenance = redactFields(
      payload && typeof payload === "object" && payload.provenance
        ? payload
        : {
            ...(payload && typeof payload === "object" ? payload : { value: payload }),
            provenance: buildProvenanceEnvelope({}),
          }
    );
    const maxBytes = options.maxInlineBytes ?? inlineReplyLimit(resolveConfig(), callClientInfo ?? clientInfo);

    const errorFlag = Boolean(isError);
    const redactText = (s) => redactSensitiveContent(s).text;
    const budgeted = enforceInlinePayloadBudget(withProvenance, {
      maxBytes: maxBytes || Infinity,
      spillDir: options.spillDir || path.join(getConfigDir(env), "spillover"),
      toolName,
      redactFn: redactText,
      ...(options.writeSpillFileFn ? { writeSpillFileFn: options.writeSpillFileFn } : {}),
    });

    const originalProofReceipt =
      withProvenance?.proof_receipt &&
      typeof withProvenance.proof_receipt === "object" &&
      !Array.isArray(withProvenance.proof_receipt)
        ? withProvenance.proof_receipt
        : null;

    let inlineText = budgeted.text;
    let parsedInline = null;
    try {
      parsedInline = JSON.parse(budgeted.text);
    } catch {
      parsedInline = null;
    }

    // Ensure proof_receipt is never altered by redaction on the fast path either.
    if (
      originalProofReceipt &&
      parsedInline &&
      typeof parsedInline === "object" &&
      "proof_receipt" in parsedInline &&
      JSON.stringify(parsedInline.proof_receipt) !== JSON.stringify(originalProofReceipt)
    ) {
      const clonedReceipt = JSON.parse(JSON.stringify(originalProofReceipt));
      const repaired = JSON.stringify({ ...parsedInline, proof_receipt: clonedReceipt });
      if (!maxBytes || Buffer.byteLength(repaired, "utf8") <= maxBytes) {
        parsedInline.proof_receipt = clonedReceipt;
        inlineText = repaired;
      }
    }

    const response = {
      isError: errorFlag,
      content: [{ type: "text", text: inlineText }],
    };
    if (!errorFlag) {
      if (!budgeted.truncated) {
        response.structuredContent =
          parsedInline && typeof parsedInline === "object"
            ? parsedInline
            : redactObjectStrings(withProvenance, redactText);
      } else if (toolName === "fusion_status") {
        response.structuredContent = redactObjectStrings(withProvenance, redactText);
      } else {
        const compact =
          parsedInline && typeof parsedInline === "object"
            ? { ...parsedInline }
            : JSON.parse(inlineText);
        if (compact.spillover_path === null) {
          delete compact.spillover_path;
        }
        if (compact.spillover_file_path === null) {
          delete compact.spillover_file_path;
        }
        response.structuredContent = compact;
      }
    }
    return response;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getTools(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (params, callCtx) => {
    const toolName = params?.name;
    const toolArgs = params?.arguments ?? {};
    const entry = server.getRegisteredMap().get(toolName);
    const dispatchAllowed = toolName !== DISPATCH_TOOL_NAME || hasEnabledAdapter(resolveConfig());
    if (!entry || !dispatchAllowed) {
      return {
        error: {
          code: -32601,
          message: `Tool "${String(toolName)}" is not registered or not enabled.`,
        },
      };
    }

    const validation = validateToolArguments(toolName, toolArgs);
    if (!validation.ok) {
      return {
        error: {
          code: -32602,
          message: `Invalid arguments for ${toolName}: ${validation.errors.join(" ")}`,
          data: { errors: validation.errors },
        },
      };
    }

    const progressToken = params?._meta?.progressToken;
    const metaClientInfo = sanitizeClientInfo(params?._meta?.["modelcontextprotocol/clientInfo"]);
    const callClientInfo = metaClientInfo ?? clientInfo;
    const onProgress = buildProgressEmitter(progressToken, callCtx.signal);
    const startedAt = Date.now();

    try {
      let toolOutput;
      const clientRequestId = toolArgs.client_request_id;
      if (idempotentTools.has(toolName) && clientRequestId !== undefined) {
        if (typeof clientRequestId !== "string" || !CLIENT_REQUEST_ID_RE.test(clientRequestId)) {
          return {
            error: {
              code: -32602,
              message: `Invalid client_request_id for ${toolName}: expected ^[A-Za-z0-9._:-]{1,128}$.`,
            },
          };
        }
        const idemOutcome = await idempotencyStore.run({
          clientRequestId,
          toolName,
          args: toolArgs,
          contentHash: hashNamedFiles(toolArgs, pathGuardOptions ?? undefined),
          callerSignal: callCtx.signal,
          executeFn: (signal) =>
            requestQueue.enqueue(
              () =>
                entry.handler(
                  toolArgs,
                  buildToolRuntime({
                    signal,
                    onProgress,
                    clientInfo: callClientInfo,
                  })
                ),
              { signal }
            ),
        });
        if (idemOutcome.status === "mismatch") {
          return {
            result: formatToolResponse(
              {
                ok: false,
                error: "Idempotency key reused with a different request payload.",
                error_code: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
                code: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
                provenance: buildProvenanceEnvelope({}),
              },
              true,
              toolName,
              callClientInfo
            ),
          };
        }
        toolOutput = idemOutcome.result;
      } else {
        toolOutput = await requestQueue.enqueue(
          () =>
            entry.handler(
              toolArgs,
              buildToolRuntime({
                signal: callCtx.signal,
                onProgress,
                clientInfo: callClientInfo,
              })
            ),
          { signal: callCtx.signal }
        );
      }
      if (callCtx.signal.aborted) {
        return { aborted: true };
      }
      return { result: formatToolResponse(toolOutput, toolOutput?.ok === false, toolName, callClientInfo) };
    } catch (err) {
      if (callCtx.signal.aborted || err?.clientRequestCancelled === true) {
        return { aborted: true };
      }
      if (typeof err?.jsonRpcCode === "number") {
        return { error: { code: err.jsonRpcCode, message: err.message } };
      }
      const errorPayload = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: err?.code || "TOOL_EXECUTION_ERROR",
        provenance: buildProvenanceEnvelope({
          backend_used: "none",
          model_used: "none",
          locality: "local",
          tier: "fast",
          escalated: false,
          escalation_chain: Array.isArray(err?.escalation_chain) ? err.escalation_chain : [],
          redactions_applied: 0,
          secret_detected: Boolean(err?.secretDetected),
          estimated_cost_usd: 0,
          latency_ms: Date.now() - startedAt,
        }),
      };
      return { result: formatToolResponse(errorPayload, true, toolName, callClientInfo) };
    }
  });

  /**
   * Handles a single JSON-RPC 2.0 request or notification object.
   * Returns the response object (for tests) and also emits it via `options.send` when `emit` is true.
   */
  async function handleMessage(req, { emit = true } = {}) {
    if (!req || typeof req !== "object") {
      return null;
    }

    const reply = (msg) => {
      if (emit) sendMessage(msg);
      return msg;
    };

    if (req.method === "notifications/cancelled") {
      const clientReqId = req.params?.clientRequestId ?? req.params?.client_request_id;
      if (typeof clientReqId === "string" && clientReqId.length > 0) {
        idempotencyStore.cancelRequest(clientReqId, req.params?.reason);
      }
      const reqId = req.params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        const controller = activeControllers.get(reqId);
        if (controller) {
          controller.abort(new Error(req.params?.reason || "Cancelled by client"));
          activeControllers.delete(reqId);
        }
      }
      return null;
    }

    if (req.method === "notifications/initialized") {
      return null;
    }

    // Notifications without id do not receive a JSON-RPC response
    if (req.id === undefined || req.id === null) {
      return null;
    }

    // A second request with an in-flight id would replace the first controller and make it uncancellable
    if (activeControllers.has(req.id)) {
      return reply({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32600, message: "Duplicate in-flight request id" },
      });
    }

    const reqController = new AbortController();
    activeControllers.set(req.id, reqController);

    try {
      if (req.method === "initialize") {
        const reqClientInfo = sanitizeClientInfo(req.params?.clientInfo);
        if (reqClientInfo) {
          clientInfo = reqClientInfo;
        }
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: negotiateProtocolVersion(req.params?.protocolVersion),
            capabilities: { tools: {}, resources: {} },
            serverInfo: MCP_SERVER_INFO,
          },
        });
      }

      if (req.method === "ping") {
        return reply({ jsonrpc: "2.0", id: req.id, result: {} });
      }

      if (req.method === "resources/list") {
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            resources: [
              {
                uri: DASHBOARD_RESOURCE_URI,
                name: "Fusion Bridge Telemetry Dashboard",
                description:
                  "Interactive session & all-time cost savings, context avoidance, model attribution, and hardware guard.",
                mimeType: MCP_APP_MIME_TYPE,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        });
      }

      if (req.method === "resources/read") {
        const uri = req.params?.uri;
        if (uri !== DASHBOARD_RESOURCE_URI) {
          return reply({
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32602,
              message: `Unknown resource URI "${String(uri)}".`,
            },
          });
        }
        const overridePath = env?.FUSION_DASHBOARD_HTML;
        const htmlPath =
          typeof overridePath === "string" && overridePath.trim() && fs.existsSync(overridePath.trim())
            ? overridePath.trim()
            : fileURLToPath(new URL("../../assets/dashboard.html", import.meta.url));
        const html = fs.readFileSync(htmlPath, "utf8");
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            contents: [
              {
                uri: DASHBOARD_RESOURCE_URI,
                mimeType: MCP_APP_MIME_TYPE,
                text: html,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        });
      }

      if (req.method === "tools/list") {
        const result = await server.getHandler(ListToolsRequestSchema)();
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result,
        });
      }

      if (req.method === "tools/call") {
        const outcome = await server.getHandler(CallToolRequestSchema)(req.params, {
          signal: reqController.signal,
        });
        if (outcome.aborted) {
          return null;
        }
        if (outcome.error) {
          return reply({
            jsonrpc: "2.0",
            id: req.id,
            error: outcome.error,
          });
        }
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result: outcome.result,
        });
      }

      return reply({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not supported: ${req.method}` },
      });
    } catch (err) {
      if (!reqController.signal.aborted) {
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return null;
    } finally {
      // A cancelled id may already be reused, so remove only this request's own controller
      if (activeControllers.get(req.id) === reqController) {
        activeControllers.delete(req.id);
      }
    }
  }

  function shutdown() {
    idempotencyStore.cancelAll("Server shutting down");
    for (const controller of activeControllers.values()) {
      controller.abort(new Error("Server shutting down"));
    }
    activeControllers.clear();
    if (localManager && typeof localManager.stopAllSync === "function") {
      localManager.stopAllSync();
    }
  }

  return {
    handleMessage,
    getTools,
    shutdown,
    context: {
      sessionId,
      ledger,
      inFlightLedger,
      repoRoot,
      gitHead,
      localManager,
      requestQueue,
      idempotencyStore,
      activeControllers,
      getClientInfo: () => clientInfo,
      getToolsManifestHash: () => hashToolsManifest(getTools()),
    },
  };
}

/**
 * Starts the Fusion Bridge stdio MCP server and wires clean shutdown hooks.
 */
export function startMcpServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const registerSignals = options.registerSignals !== false;

  const send =
    typeof options.send === "function"
      ? options.send
      : (msg) => {
          if (output.destroyed || output.writableEnded || output.writable === false) return;
          try {
            output.write(`${JSON.stringify(msg)}\n`);
          } catch {
            /* ignore closed-stream write errors at EOF */
          }
        };

  const server = createMcpServer({
    ...options,
    send,
  });

  deleteOldSpillFiles(
    options.spillDir || path.join(options.configDir || getConfigDir(options.env || process.env), "spillover")
  );

  const rl = readline.createInterface({ input, terminal: false });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      try {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      } catch {
        /* ignore closed-stream write errors at EOF */
      }
      return;
    }
    void server.handleMessage(parsed, { emit: true });
  });

  rl.on("close", () => {
    server.shutdown();
  });

  if (registerSignals) {
    const onTerminate = () => {
      server.shutdown();
      process.exit(0);
    };
    process.once("SIGINT", onTerminate);
    process.once("SIGTERM", onTerminate);
    process.once("exit", () => {
      server.shutdown();
    });
  }

  return {
    server,
    rl,
    close() {
      rl.close();
      server.shutdown();
    },
  };
}
