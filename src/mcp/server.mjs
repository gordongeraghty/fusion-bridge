import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../contracts/config_schema.mjs";
import {
  buildProvenanceEnvelope,
  DASHBOARD_RESOURCE_URI,
  getRegisteredTools,
  MCP_APP_MIME_TYPE,
  validateToolArguments,
} from "../contracts/tool_schemas.mjs";
import { readPackageVersion } from "../contracts/version.mjs";
import { createLedger } from "../observability/ledger.mjs";
import { defaultLocalManager } from "../providers/local_manager.mjs";
import { createContinuationStore } from "../router/continuation.mjs";
import { createRequestQueue } from "../router/queue.mjs";
import { runCritiqueTool } from "../tools/critique.mjs";
import { runDelegateTool } from "../tools/delegate.mjs";
import { runDispatchTool } from "../tools/dispatch.mjs";
import { runFanoutTool } from "../tools/fanout.mjs";
import { runStatusTool } from "../tools/status.mjs";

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

  function getTools() {
    return getRegisteredTools(resolveConfig());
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

  async function dispatchTool(toolName, toolArgs, { signal, onProgress, clientInfo: callClientInfo = null }) {
    const config = resolveConfig();
    const runtime = {
      config,
      ledger,
      localManager,
      continuationStore,
      sessionId,
      clientInfo: callClientInfo ?? clientInfo,
      env,
      signal,
      onProgress,
      deps,
      ...(candidates ? { candidates } : {}),
      ...(hardware ? { hardware } : {}),
      ...(discoveredEndpoints ? { discoveredEndpoints } : {}),
      ...(cloudEnvKeys ? { cloudEnvKeys } : {}),
    };

    switch (toolName) {
      case "fusion_status":
        return runStatusTool(toolArgs, runtime);
      case "fusion_delegate":
        return runDelegateTool(toolArgs, runtime);
      case "fusion_critique":
        return runCritiqueTool(toolArgs, runtime);
      case "fusion_fanout":
        return runFanoutTool(toolArgs, runtime);
      case "fusion_dispatch":
        return runDispatchTool(toolArgs, runtime);
      default: {
        const err = new Error(`Unknown tool: ${toolName}`);
        err.jsonRpcCode = -32601;
        throw err;
      }
    }
  }

  function formatToolResponse(payload, isError = false) {
    const withProvenance =
      payload && typeof payload === "object" && payload.provenance
        ? payload
        : {
            ...(payload && typeof payload === "object" ? payload : { value: payload }),
            provenance: buildProvenanceEnvelope({}),
          };

    const errorFlag = Boolean(isError);
    const response = {
      isError: errorFlag,
      content: [{ type: "text", text: JSON.stringify(withProvenance) }],
    };
    if (!errorFlag) {
      response.structuredContent = withProvenance;
    }
    return response;
  }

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
        return reply({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: getTools() },
        });
      }

      if (req.method === "tools/call") {
        const toolName = req.params?.name;
        const toolArgs = req.params?.arguments ?? {};
        const registered = getTools();

        if (!registered.some((t) => t.name === toolName)) {
          return reply({
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32601,
              message: `Tool "${String(toolName)}" is not registered or not enabled.`,
            },
          });
        }

        const validation = validateToolArguments(toolName, toolArgs);
        if (!validation.ok) {
          return reply({
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32602,
              message: `Invalid arguments for ${toolName}: ${validation.errors.join(" ")}`,
              data: { errors: validation.errors },
            },
          });
        }

        const progressToken = req.params?._meta?.progressToken;
        const metaClientInfo = sanitizeClientInfo(req.params?._meta?.["modelcontextprotocol/clientInfo"]);
        const callClientInfo = metaClientInfo ?? clientInfo;
        const onProgress = buildProgressEmitter(progressToken, reqController.signal);
        const startedAt = Date.now();

        try {
          const toolOutput = await requestQueue.enqueue(
            () =>
              dispatchTool(toolName, toolArgs, {
                signal: reqController.signal,
                onProgress,
                clientInfo: callClientInfo,
              }),
            { signal: reqController.signal }
          );

          if (reqController.signal.aborted) {
            return null;
          }

          return reply({
            jsonrpc: "2.0",
            id: req.id,
            result: formatToolResponse(toolOutput, toolOutput?.ok === false),
          });
        } catch (err) {
          if (reqController.signal.aborted) {
            return null;
          }
          if (typeof err?.jsonRpcCode === "number") {
            return reply({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: err.jsonRpcCode, message: err.message },
            });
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

          return reply({
            jsonrpc: "2.0",
            id: req.id,
            result: formatToolResponse(errorPayload, true),
          });
        }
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
      activeControllers.delete(req.id);
    }
  }

  function shutdown() {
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
      localManager,
      requestQueue,
      activeControllers,
      getClientInfo: () => clientInfo,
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

  const server = createMcpServer({
    ...options,
    send:
      options.send ||
      ((msg) => {
        output.write(`${JSON.stringify(msg)}\n`);
      }),
  });

  const rl = readline.createInterface({ input, terminal: false });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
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
