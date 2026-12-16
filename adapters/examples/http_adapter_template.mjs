#!/usr/bin/env node
/**
 * Fusion Bridge — HTTP JSON Compute Adapter Template (Node.js 18+ ESM, zero deps).
 *
 * Exposes:
 *   GET  /health
 *   POST /         (or any configured path; reads body.operation || body.action)
 *   POST /probe    (path shorthand)
 *   POST /route    (path shorthand)
 *   POST /dispatch (path shorthand)
 *
 * Security defaults:
 *   - Binds strictly to 127.0.0.1 by default (override via HOST / PORT env vars).
 *   - Optional bearer token auth via FUSION_ADAPTER_TOKEN env var.
 *   - Enforces a 1 MiB request body limit.
 *
 * Copy this file, replace the TODO sections with your compute scheduler or
 * specialized pipeline logic, and register it under `adapters` in
 * `~/.config/fusion-bridge/config.json`.
 */

import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";

const ADAPTER_NAME = process.env.FUSION_ADAPTER_NAME || "example-http-adapter";
const HOST = process.env.HOST || "127.0.0.1";
const BASE_HOST = HOST.includes(":") && !HOST.startsWith("[") ? `[${HOST}]` : HOST;
const PORT =
  process.env.PORT !== undefined && process.env.PORT !== ""
    ? Number(process.env.PORT)
    : 8787;
const AUTH_TOKEN = process.env.FUSION_ADAPTER_TOKEN || "";
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_COST_TIER = "free"; // "free" | "low" | "frontier"
const SUPPORTED_MODALITIES = ["compute"];
const VALID_OPERATIONS = new Set(["probe", "route", "dispatch"]);

function sendJson(res, statusCode, body) {
  const encoded = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(encoded),
    "Cache-Control": "no-store",
  });
  res.end(encoded);
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice(7));
  const expected = Buffer.from(AUTH_TOKEN);
  if (presented.length !== expected.length) return false;
  return crypto.timingSafeEqual(presented, expected);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Request body exceeds 1 MiB limit");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("JSON body must be an object");
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function handleProbe(_payload) {
  // TODO: Check downstream cluster/GPU readiness without launching paid jobs.
  return {
    adapter: ADAPTER_NAME,
    available: true,
    locality: "adapter",
    tier: "compute",
    cost_tier: DEFAULT_COST_TIER,
    modalities: SUPPORTED_MODALITIES,
    capabilities: {
      async_jobs: true,
      dry_run: true,
    },
    host: {
      os: os.platform(),
      arch: os.arch(),
    },
    health: "ok",
  };
}

function handleRoute(payload) {
  const maxCostUsd = Number(payload.max_cost_usd ?? 0);
  const modality = String(payload.modality || "compute");

  if (!SUPPORTED_MODALITIES.includes(modality)) {
    return {
      eligible: false,
      score: 0.0,
      estimated_cost_usd: 0.0,
      estimated_latency_s: 0,
      target: null,
      reason: `Unsupported modality: ${modality}`,
    };
  }

  // TODO: Estimate cost and queue wait time for your backend.
  const estimatedCostUsd = 0.0;
  if (estimatedCostUsd > maxCostUsd) {
    return {
      eligible: false,
      score: 0.0,
      estimated_cost_usd: estimatedCostUsd,
      estimated_latency_s: 0,
      target: null,
      reason: `Estimated cost $${estimatedCostUsd.toFixed(4)} exceeds max_cost_usd $${maxCostUsd.toFixed(4)}`,
    };
  }

  return {
    eligible: true,
    score: 0.85,
    estimated_cost_usd: estimatedCostUsd,
    estimated_latency_s: 10,
    target: `${ADAPTER_NAME}:default`,
    reason: "Template HTTP adapter ready within budget cap",
  };
}

async function handleDispatch(payload) {
  const started = Date.now();
  const task = String(payload.task || "").trim();
  const dryRun = Boolean(payload.dry_run);
  const maxCostUsd = Number(payload.max_cost_usd ?? 0);

  if (!task) {
    return {
      status: "rejected",
      job_id: null,
      dry_run: dryRun,
      output: null,
      error: "Missing required payload.task",
      usage: { estimated_cost_usd: 0.0, duration_ms: 0 },
      provenance: { adapter: ADAPTER_NAME, verification_needed: true },
    };
  }

  // TODO: Compute estimated cost before dispatching to paid infrastructure.
  const estimatedCostUsd = 0.0;
  if (estimatedCostUsd > maxCostUsd) {
    return {
      status: "rejected",
      job_id: null,
      dry_run: dryRun,
      output: null,
      error: `Estimated cost $${estimatedCostUsd.toFixed(4)} exceeds max_cost_usd $${maxCostUsd.toFixed(4)}`,
      usage: { estimated_cost_usd: estimatedCostUsd, duration_ms: 0 },
      provenance: { adapter: ADAPTER_NAME, verification_needed: true },
    };
  }

  const jobId = `job-${crypto.randomBytes(6).toString("hex")}`;

  if (dryRun) {
    return {
      status: "completed",
      job_id: jobId,
      dry_run: true,
      output: `[dry-run] Validated task for ${ADAPTER_NAME}: ${task.slice(0, 160)}`,
      usage: { estimated_cost_usd: 0.0, duration_ms: Date.now() - started },
      provenance: { adapter: ADAPTER_NAME, verification_needed: true },
    };
  }

  // TODO: Submit or execute your real compute job here.
  return {
    status: "completed",
    job_id: jobId,
    dry_run: false,
    output: `[template] Replace handleDispatch() in http_adapter_template.mjs to execute: ${task.slice(0, 160)}`,
    usage: { estimated_cost_usd: estimatedCostUsd, duration_ms: Date.now() - started },
    provenance: { adapter: ADAPTER_NAME, verification_needed: true },
  };
}

const server = http.createServer(async (req, res) => {
  let operation = null;
  let requestId = null;

  try {
    let url;
    try {
      url = new URL(req.url || "/", `http://${BASE_HOST}:${PORT}`);
    } catch {
      return sendJson(res, 400, {
        schema_version: 1,
        ok: false,
        status: "error",
        result: null,
        error: "Malformed request URL",
        metadata: { adapter: ADAPTER_NAME },
      });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, adapter: ADAPTER_NAME, health: "ok" });
    }

    if (!isAuthorized(req)) {
      return sendJson(res, 401, {
        schema_version: 1,
        ok: false,
        status: "error",
        result: null,
        error: "Unauthorized",
        metadata: { adapter: ADAPTER_NAME },
      });
    }

    if (req.method !== "POST") {
      return sendJson(res, 405, {
        schema_version: 1,
        ok: false,
        status: "error",
        result: null,
        error: "Method not allowed; use POST",
        metadata: { adapter: ADAPTER_NAME },
      });
    }

    const body = await readJsonBody(req);
    requestId = body.request_id ?? null;

    const pathSegment = url.pathname.replace(/^\/+|\/+$/g, "");
    const rawOperation =
      body.operation ??
      body.action ??
      (VALID_OPERATIONS.has(pathSegment) ? pathSegment : null);
    operation = typeof rawOperation === "string" ? rawOperation.trim() : null;

    if (!operation || !VALID_OPERATIONS.has(operation)) {
      return sendJson(res, 400, {
        schema_version: 1,
        ok: false,
        status: "error",
        result: null,
        error: `Unknown operation ${JSON.stringify(rawOperation)} on ${url.pathname}. Expected operation "probe", "route", or "dispatch" in JSON body (or POST /probe, /route, /dispatch).`,
        metadata: {
          adapter: ADAPTER_NAME,
          ...(requestId !== null ? { request_id: requestId } : {}),
        },
      });
    }

    const payload =
      body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
        ? body.payload
        : body;

    let result;
    if (operation === "probe") {
      result = handleProbe(payload);
    } else if (operation === "route") {
      result = handleRoute(payload);
    } else {
      result = await handleDispatch(payload);
    }

    return sendJson(res, 200, {
      schema_version: 1,
      ok: true,
      status: "ok",
      result,
      error: null,
      metadata: {
        adapter: ADAPTER_NAME,
        operation,
        ...(requestId !== null ? { request_id: requestId } : {}),
      },
    });
  } catch (err) {
    if (res.writableEnded) {
      return;
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    const statusCode = err instanceof SyntaxError ? 400 : err?.statusCode || 500;
    return sendJson(res, statusCode, {
      schema_version: 1,
      ok: false,
      status: "error",
      result: null,
      error: err?.message || "Internal adapter error",
      metadata: {
        adapter: ADAPTER_NAME,
        ...(operation !== null ? { operation } : {}),
        ...(requestId !== null ? { request_id: requestId } : {}),
      },
    });
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const boundPort = addr && typeof addr === "object" ? addr.port : PORT;
  process.stderr.write(`[${ADAPTER_NAME}] Listening on http://${HOST}:${boundPort}\n`);
});
