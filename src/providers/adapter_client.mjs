import { execFileSync, spawn } from "node:child_process";
import {
  buildAdapterRequest,
  validateAdapterDefinition,
  validateAdapterRequest,
  validateAdapterResponse,
} from "../contracts/adapter_contract.mjs";
import { evaluateAirlock } from "../safety/airlock.mjs";
import { sanitizeErrorBody, sanitizeModelOutput } from "../safety/fence.mjs";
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

    let stdout = "";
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
        if (stdout.length < MAX_ADAPTER_OUTPUT_BYTES) {
          stdout += chunk.toString("utf8");
        }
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
      const errBody = await res.text().catch(() => "");
      const clean = normalizeSanitizedText(sanitizeErrFn(errBody, 300));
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
    signal = null,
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

  const serializedPayload = JSON.stringify(payload ?? {});
  const redaction = redactImpl(serializedPayload);
  const locality = normalizedAdapter.capabilities?.locality || "adapter";
  const costTier = normalizedAdapter.capabilities?.cost_tier || "free";

  const airlock = airlockImpl({
    targetUrl: normalizedAdapter.type === "http" ? normalizedAdapter.url : undefined,
    locality,
    costTier,
    estimatedCostUsd: 0,
    confidentialityTier,
    secretDetected: Boolean(redaction.secretDetected),
    config,
  });

  if (!airlock?.allowed) {
    const err = new Error(airlock?.reason || `Airlock blocked adapter "${normalizedAdapter.id}".`);
    err.code = airlock?.code || "AIRLOCK_BLOCKED";
    err.secretDetected = Boolean(redaction.secretDetected);
    throw err;
  }

  let effectivePayload = payload ?? {};
  if ((config.redact_always || locality !== "local") && redaction.redactionsApplied > 0) {
    try {
      effectivePayload = JSON.parse(redaction.text);
    } catch {
      effectivePayload = { redacted_payload: redaction.text };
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
  if (typeof normalized.result === "string") {
    normalized.result = normalizeSanitizedText(sanitizeOutputImpl(normalized.result));
  }
  if (typeof normalized.error === "string") {
    normalized.error = normalizeSanitizedText(sanitizeOutputImpl(normalized.error));
  }

  return {
    adapterId: normalizedAdapter.id,
    adapterType: normalizedAdapter.type,
    operation,
    requestId: requestEnvelope.request_id,
    locality,
    costTier,
    redactionsApplied: redaction.redactionsApplied || 0,
    secretDetected: Boolean(redaction.secretDetected),
    latencyMs: Date.now() - startedAt,
    ...normalized,
  };
}
