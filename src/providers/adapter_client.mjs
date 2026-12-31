import { execFileSync, spawn } from "node:child_process";
import {
  buildAdapterRequest,
  validateAdapterDefinition,
  validateAdapterRequest,
  validateAdapterResponse,
} from "../contracts/adapter_contract.mjs";
import { evaluateAirlock } from "../safety/airlock.mjs";
import { formatUpstreamServerError, sanitizeErrorBody, sanitizeModelOutput } from "../safety/fence.mjs";
import { redactSensitiveContent } from "../safety/redact.mjs";
import { safeFetch, validateBaseUrl } from "../safety/ssrf.mjs";

const MAX_ADAPTER_OUTPUT_BYTES = 10 * 1024 * 1024;

function normalizeSanitizedText(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object" && typeof res.text === "string") return res.text;
  return String(res ?? "");
}

function assertValidUrl(rawUrl, validateFn) {
  const res = validateFn(rawUrl);
  if (res && typeof res === "object" && "ok" in res && !res.ok) {
    throw new Error(res.reason || `Invalid adapter URL: ${rawUrl}`);
  }
}

function killChildTree(proc, platform, execFileSyncImpl) {
  if (!proc) return;
  try {
    if (platform === "win32" && proc.pid) {
      execFileSyncImpl("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (typeof proc.kill === "function") {
      proc.kill("SIGTERM");
    }
  } catch {
    // Already exited
  }
}

async function runCliAdapter(adapter, requestEnvelope, timeoutMs, signal, deps) {
  const spawnImpl = deps.spawn || spawn;
  const execFileSyncImpl = deps.execFileSync || execFileSync;
  const platform = deps.platform || process.platform;
  const sanitizeErrFn = deps.sanitizeErrorBody || sanitizeErrorBody;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("Adapter request cancelled before execution.");
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      reject(abortErr);
      return;
    }

    const childEnv = adapter.env ? { ...process.env, ...adapter.env } : process.env;
    const proc = spawnImpl(adapter.command, adapter.args || [], {
      cwd: adapter.cwd || undefined,
      env: childEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(data);
    };

    const onAbort = () => {
      killChildTree(proc, platform, execFileSyncImpl);
      const abortErr = new Error("Adapter request cancelled.");
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      finish(abortErr);
    };

    const timer = setTimeout(() => {
      killChildTree(proc, platform, execFileSyncImpl);
      const timeoutErr = new Error(
        `CLI adapter "${adapter.id}" timed out after ${timeoutMs}ms.`
      );
      timeoutErr.name = "TimeoutError";
      timeoutErr.code = "ADAPTER_TIMEOUT";
      timeoutErr.aborted = false;
      finish(timeoutErr);
    }, timeoutMs);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    proc.once("error", (err) => {
      finish(new Error(`Failed to execute CLI adapter "${adapter.id}": ${err.message}`));
    });

    if (proc.stdout) {
      proc.stdout.on("data", (chunk) => {
        const remaining = MAX_ADAPTER_OUTPUT_BYTES - stdoutBytes;
        if (remaining <= 0) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      });
    }

    if (proc.stderr) {
      proc.stderr.on("data", (chunk) => {
        if (stderr.length < 16384) {
          stderr += chunk.toString("utf8");
        }
      });
    }

    proc.once("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const trimmed = stdout.trim();
      if (!trimmed) {
        const cleanErr = normalizeSanitizedText(sanitizeErrFn(stderr, 300));
        finish(
          new Error(
            `CLI adapter "${adapter.id}" exited with code ${code} and empty stdout${cleanErr ? `: ${cleanErr}` : "."}`
          )
        );
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        finish(null, parsed);
      } catch (parseErr) {
        const cleanOut = normalizeSanitizedText(sanitizeErrFn(trimmed, 200));
        finish(
          new Error(
            `CLI adapter "${adapter.id}" returned invalid JSON (exit ${code}): ${parseErr.message} (${cleanOut})`
          )
        );
      }
    });

    if (proc.stdin) {
      proc.stdin.on("error", () => {
        // Ignore EPIPE if process exits early
      });
      proc.stdin.end(`${JSON.stringify(requestEnvelope)}\n`);
    }
  });
}

async function runHttpAdapter(adapter, requestEnvelope, timeoutMs, signal, deps) {
  const safeFetchImpl = deps.safeFetch || safeFetch;
  const validateBaseUrlImpl = deps.validateBaseUrl || validateBaseUrl;
  const sanitizeErrFn = deps.sanitizeErrorBody || sanitizeErrorBody;

  assertValidUrl(adapter.url, validateBaseUrlImpl);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new Error(`HTTP adapter "${adapter.id}" timed out after ${timeoutMs}ms`);
    timeoutErr.name = "TimeoutError";
    timeoutErr.code = "ADAPTER_TIMEOUT";
    timeoutErr.aborted = false;
    controller.abort(timeoutErr);
  }, timeoutMs);
  const onAbort = () => controller.abort(signal.reason || new Error("Cancelled"));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      const abortErr = new Error("Adapter request cancelled.");
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      throw abortErr;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const headers = {
      "Content-Type": "application/json",
      ...(adapter.headers || {}),
    };
    const res = await safeFetchImpl(adapter.url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify(requestEnvelope),
    });

    if (!res.ok) {
      const errBody = res.status >= 500 ? "" : await res.text().catch(() => "");
      if (res.status >= 500) {
        await res.body?.cancel?.().catch(() => {});
      }
      const clean =
        res.status >= 500
          ? formatUpstreamServerError(res.status)
          : normalizeSanitizedText(sanitizeErrFn(errBody, 300));
      const err = new Error(`HTTP adapter "${adapter.id}" failed with status ${res.status}: ${clean}`);
      err.status = res.status;
      throw err;
    }

    return await res.json();
  } catch (err) {
    if (signal?.aborted) {
      const abortErr =
        err instanceof Error ? err : new Error(String(err || "Adapter request cancelled."));
      abortErr.name = "AbortError";
      abortErr.aborted = true;
      throw abortErr;
    }
    if (timedOut || (controller.signal.aborted && !signal?.aborted)) {
      const timeoutErr = new Error(
        err instanceof Error && /timed out/i.test(err.message)
          ? err.message
          : `HTTP adapter "${adapter.id}" timed out after ${timeoutMs}ms`
      );
      timeoutErr.name = "TimeoutError";
      timeoutErr.code = "ADAPTER_TIMEOUT";
      timeoutErr.aborted = false;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COST_PAYLOAD_KEYS = ["max_cost_usd", "estimated_cost_usd", "budget_usd"];

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseStrictCostNumber(raw, key) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      const err = new Error(
        `Invalid payload.${key}: "${raw}". Expected a finite non-negative number.`
      );
      err.code = "INVALID_COST_ESTIMATE";
      throw err;
    }
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      const err = new Error(
        `Invalid payload.${key}: "${raw}". Expected a finite non-negative number.`
      );
      err.code = "INVALID_COST_ESTIMATE";
      throw err;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      const err = new Error(
        `Invalid payload.${key}: "${raw}". Expected a finite non-negative number.`
      );
      err.code = "INVALID_COST_ESTIMATE";
      throw err;
    }
    return parsed;
  }
  const err = new Error(`Invalid payload.${key}: expected a finite non-negative number.`);
  err.code = "INVALID_COST_ESTIMATE";
  throw err;
}

/**
 * Extracts and validates caller-supplied cost/budget hints from an adapter payload so the
 * Layer-1 airlock evaluates the real requested spend rather than assuming 0.
 *
 * @param {unknown} payload
 * @returns {number}
 */
export function extractPayloadRequestedCost(payload) {
  if (!isPlainObject(payload)) {
    return 0;
  }
  const values = [];
  for (const key of COST_PAYLOAD_KEYS) {
    if (!(key in payload)) continue;
    const raw = payload[key];
    if (raw === undefined || raw === null) continue;
    values.push(parseStrictCostNumber(raw, key));
  }
  return values.length > 0 ? Math.max(...values) : 0;
}

/**
 * Scans raw, unescaped string values across a structured adapter payload before JSON
 * serialization so multiline patterns (e.g. `diff --git a/.env b/.env` or PEM blocks)
 * are detected and redacted reliably, while preserving key:value secret detection.
 *
 * @param {unknown} payload
 * @param {(text: string) => { text: string, redactionsApplied?: number, secretDetected?: boolean }} redactImpl
 * @returns {{ originalPayload: unknown, redactedPayload: unknown, redactionsApplied: number, secretDetected: boolean }}
 */
export function scanAndRedactAdapterPayload(payload, redactImpl = redactSensitiveContent) {
  const jsonText = JSON.stringify(payload ?? {});
  const originalPayload = jsonText === undefined ? {} : JSON.parse(jsonText);

  let redactionsApplied = 0;
  let secretDetected = false;

  const walk = (node) => {
    if (typeof node === "string") {
      const scan = redactImpl(node) || { text: node, redactionsApplied: 0, secretDetected: false };
      if (scan.redactionsApplied) {
        redactionsApplied += scan.redactionsApplied;
      }
      if (scan.secretDetected) {
        secretDetected = true;
      }
      return typeof scan.text === "string" ? scan.text : node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (node && typeof node === "object") {
      const out = {};
      for (const [key, val] of Object.entries(node)) {
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        const keyScan = redactImpl(key) || { text: key, redactionsApplied: 0, secretDetected: false };
        if (keyScan.redactionsApplied) {
          redactionsApplied += keyScan.redactionsApplied;
        }
        if (keyScan.secretDetected) {
          secretDetected = true;
        }
        const safeKey = typeof keyScan.text === "string" && keyScan.text.length > 0 ? keyScan.text : key;
        if (UNSAFE_OBJECT_KEYS.has(safeKey)) continue;

        let redactedVal = walk(val);
        if (typeof val === "string") {
          const kvScan =
            redactImpl(`${JSON.stringify(key)}:${JSON.stringify(redactedVal)}`) || {
              redactionsApplied: 0,
              secretDetected: false,
            };
          if (kvScan.secretDetected || (kvScan.redactionsApplied || 0) > 0) {
            secretDetected = true;
            redactionsApplied += kvScan.redactionsApplied || 1;
            redactedVal = "[REDACTED_SECRET]";
          }
        }
        out[safeKey] = redactedVal;
      }
      return out;
    }
    return node;
  };

  const redactedPayload = walk(originalPayload);
  return { originalPayload, redactedPayload, redactionsApplied, secretDetected };
}

/**
 * Recursively sanitizes adapter output values (strings, arrays, nested objects, and object keys)
 * to strip ANSI/control sequences and prompt/tool-call spoofing markers before returning to the host.
 *
 * @param {unknown} value
 * @param {(text: string) => string} sanitizeOutputImpl
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
export function sanitizeAdapterValue(value, sanitizeOutputImpl = sanitizeModelOutput, seen = new WeakSet()) {
  if (typeof value === "string") {
    return normalizeSanitizedText(sanitizeOutputImpl(value));
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    try {
      return value.map((item) => sanitizeAdapterValue(item, sanitizeOutputImpl, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) {
      return null;
    }
    seen.add(value);
    try {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        const cleanKey = normalizeSanitizedText(sanitizeOutputImpl(String(k)));
        if (UNSAFE_OBJECT_KEYS.has(cleanKey)) continue;
        out[cleanKey] = sanitizeAdapterValue(v, sanitizeOutputImpl, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function clampNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0;
}

/**
 * Normalizes reported token usage across delta and cumulative accounting modes.
 * Guarantees non-negative integers and total_tokens === prompt_tokens + completion_tokens.
 * @param {{ prompt_tokens?: number, completion_tokens?: number, input_tokens?: number, output_tokens?: number } | null | undefined} previousRawTotals
 * @param {{ prompt_tokens?: number, completion_tokens?: number, input_tokens?: number, output_tokens?: number } | null | undefined} reportedUsage
 * @param {"delta" | "cumulative"} [accountingMode]
 */
export function normalizeTurnUsage(previousRawTotals, reportedUsage, accountingMode = "delta") {
  const prompt = clampNonNegInt(reportedUsage?.prompt_tokens ?? reportedUsage?.input_tokens ?? 0);
  const completion = clampNonNegInt(
    reportedUsage?.completion_tokens ?? reportedUsage?.output_tokens ?? 0
  );

  let deltaPrompt = prompt;
  let deltaCompletion = completion;

  if (accountingMode === "cumulative" && previousRawTotals && typeof previousRawTotals === "object") {
    const prevPrompt = clampNonNegInt(
      previousRawTotals.prompt_tokens ?? previousRawTotals.input_tokens ?? 0
    );
    const prevCompletion = clampNonNegInt(
      previousRawTotals.completion_tokens ?? previousRawTotals.output_tokens ?? 0
    );
    if (prompt < prevPrompt) {
      deltaPrompt = prompt;
      deltaCompletion = completion;
    } else {
      deltaPrompt = prompt - prevPrompt;
      deltaCompletion = Math.max(0, completion - prevCompletion);
    }
  }

  return {
    prompt_tokens: deltaPrompt,
    completion_tokens: deltaCompletion,
    total_tokens: deltaPrompt + deltaCompletion,
    baseline: {
      prompt_tokens: prompt,
      completion_tokens: completion,
    },
  };
}

/**
 * Executes a configured CLI or HTTP compute adapter under Layer-1 airlock and contract validation.
 */
export async function executeAdapter(
  {
    adapter,
    operation,
    payload = {},
    confidentialityTier = "internal",
    timeoutMs,
    requestId,
    config = {},
    env = process.env,
    signal = null,
    previousUsageTotals = null,
  },
  deps = {}
) {
  const redactImpl = deps.redactSensitiveContent || redactSensitiveContent;
  const airlockImpl = deps.evaluateAirlock || evaluateAirlock;
  const sanitizeOutputImpl = deps.sanitizeModelOutput || sanitizeModelOutput;

  const defCheck = validateAdapterDefinition(adapter);
  if (!defCheck.ok) {
    throw new Error(`Invalid adapter definition: ${defCheck.errors.join(" ")}`);
  }
  const normalizedAdapter = defCheck.adapter;

  if (!normalizedAdapter.enabled) {
    const err = new Error(`Adapter "${normalizedAdapter.id}" is disabled.`);
    err.code = "ADAPTER_DISABLED";
    throw err;
  }

  const requestedCostUsd = extractPayloadRequestedCost(payload);
  const scanResult = scanAndRedactAdapterPayload(payload, redactImpl);
  const locality = normalizedAdapter.capabilities?.locality || "adapter";
  const costTier = normalizedAdapter.capabilities?.cost_tier || "free";

  const airlock = airlockImpl({
    targetUrl: normalizedAdapter.type === "http" ? normalizedAdapter.url : undefined,
    locality,
    costTier,
    estimatedCostUsd: requestedCostUsd,
    confidentialityTier,
    secretDetected: Boolean(scanResult.secretDetected),
    config,
    env,
  });

  if (!airlock?.allowed) {
    const err = new Error(airlock?.reason || `Airlock blocked adapter "${normalizedAdapter.id}".`);
    err.code = airlock?.code || "AIRLOCK_BLOCKED";
    err.secretDetected = Boolean(scanResult.secretDetected);
    throw err;
  }

  const useRedactedPayload =
    (config.redact_always || locality !== "local") && scanResult.redactionsApplied > 0;
  const basePayload = useRedactedPayload ? scanResult.redactedPayload : scanResult.originalPayload;
  const effectivePayload = isPlainObject(basePayload) ? { ...basePayload } : basePayload;

  const configMaxCostUsd =
    typeof config?.max_cost_usd === "number" &&
    Number.isFinite(config.max_cost_usd) &&
    config.max_cost_usd > 0
      ? config.max_cost_usd
      : 0;
  const effectiveBudgetCap = config?.cloud_spend_opt_in ? configMaxCostUsd : 0;

  if (isPlainObject(effectivePayload)) {
    for (const key of COST_PAYLOAD_KEYS) {
      if (effectivePayload[key] !== undefined && effectivePayload[key] !== null) {
        const numericVal = parseStrictCostNumber(effectivePayload[key], key);
        effectivePayload[key] = Math.min(numericVal, effectiveBudgetCap);
      }
    }
    if (operation !== "probe") {
      const currentMax =
        effectivePayload.max_cost_usd !== undefined && effectivePayload.max_cost_usd !== null
          ? parseStrictCostNumber(effectivePayload.max_cost_usd, "max_cost_usd")
          : effectiveBudgetCap;
      effectivePayload.max_cost_usd = Math.min(currentMax, effectiveBudgetCap);
    }
  }

  const effectiveTimeoutMs = Number(timeoutMs) || normalizedAdapter.timeout_ms || 30000;
  const requestEnvelope = buildAdapterRequest({
    operation,
    payload: effectivePayload,
    confidentialityTier,
    timeoutMs: effectiveTimeoutMs,
    requestId,
  });

  const reqCheck = validateAdapterRequest(requestEnvelope);
  if (!reqCheck.ok) {
    throw new Error(`Invalid adapter request envelope: ${reqCheck.errors.join(" ")}`);
  }

  const startedAt = Date.now();
  const rawResponse =
    normalizedAdapter.type === "cli"
      ? await runCliAdapter(normalizedAdapter, requestEnvelope, effectiveTimeoutMs, signal, deps)
      : await runHttpAdapter(normalizedAdapter, requestEnvelope, effectiveTimeoutMs, signal, deps);

  const resCheck = validateAdapterResponse(rawResponse);
  if (!resCheck.ok) {
    throw new Error(
      `Invalid response from adapter "${normalizedAdapter.id}": ${resCheck.errors.join(" ")}`
    );
  }

  const normalized = resCheck.normalized;
  normalized.result = sanitizeAdapterValue(normalized.result, sanitizeOutputImpl);
  normalized.error = sanitizeAdapterValue(normalized.error, sanitizeOutputImpl);
  normalized.metadata = sanitizeAdapterValue(normalized.metadata, sanitizeOutputImpl);
  normalized.status = sanitizeAdapterValue(normalized.status, sanitizeOutputImpl);

  let usageBaseline = null;
  if (isPlainObject(normalized.result?.usage)) {
    const rawAccountingMode =
      normalizedAdapter.capabilities?.usage_accounting_mode ??
      adapter?.capabilities?.usage_accounting_mode;
    const accountingMode = rawAccountingMode === "cumulative" ? "cumulative" : "delta";
    const normalizedUsage = normalizeTurnUsage(
      previousUsageTotals,
      normalized.result.usage,
      accountingMode
    );
    const nextUsage = {
      ...normalized.result.usage,
      prompt_tokens: normalizedUsage.prompt_tokens,
      completion_tokens: normalizedUsage.completion_tokens,
      total_tokens: normalizedUsage.total_tokens,
    };
    if (accountingMode === "cumulative") {
      if ("input_tokens" in normalized.result.usage) {
        nextUsage.input_tokens = normalizedUsage.prompt_tokens;
      }
      if ("output_tokens" in normalized.result.usage) {
        nextUsage.output_tokens = normalizedUsage.completion_tokens;
      }
    }
    normalized.result = {
      ...normalized.result,
      usage: nextUsage,
    };
    usageBaseline = normalizedUsage.baseline;
  }

  return {
    adapterId: normalizedAdapter.id,
    adapterType: normalizedAdapter.type,
    operation,
    requestId: requestEnvelope.request_id,
    locality,
    costTier,
    estimatedCostUsd: requestedCostUsd,
    redactionsApplied: scanResult.redactionsApplied || 0,
    secretDetected: Boolean(scanResult.secretDetected),
    latencyMs: Date.now() - startedAt,
    ...(usageBaseline ? { usageBaseline } : {}),
    ...normalized,
  };
}
