import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "../contracts/config_schema.mjs";
import { probeHardware } from "../discovery/hardware.mjs";
import { safeExecFileAsync, safeExecFileSync, safeSpawn } from "../safety/find_program.mjs";
import { isLoopbackUrl, safeFetch, validateBaseUrl } from "../safety/ssrf.mjs";
import { createDaemonLedger, isLoopbackHost, isPidAlive } from "./daemon_ledger.mjs";
import { acquireStartLock } from "./start_lock.mjs";

const ALLOWED_ACTIVE_SPEC_TYPES = new Set([
  "draft-mtp",
  "ngram-mod",
  "draft-dflash",
  "draft-dflash2",
]);

const EXCLUDED_LOCAL_MODEL_RE = /embed|mmproj|rerank|whisper|tts/i;
const NEGATIVE_CACHE_TTL_MS = 30_000;

export function getRootUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  return `${parsed.protocol}//${parsed.host}`;
}

export function isLlamaServerBackend(backendCfg = {}) {
  const kind = String(backendCfg.backend || backendCfg.id || "").toLowerCase();
  if (kind === "llama-server" || kind === "llamacpp") return true;
  if (kind === "ollama") return false;
  try {
    const parsed = new URL(backendCfg.base_url || "");
    return isLoopbackUrl(backendCfg.base_url) && (parsed.port === "8080" || parsed.port === "9931");
  } catch {
    return false;
  }
}

export function isOllamaBackend(backendCfg = {}) {
  const kind = String(backendCfg.backend || backendCfg.id || "").toLowerCase();
  if (kind === "ollama") return true;
  if (kind === "llama-server" || kind === "llamacpp") return false;
  try {
    const parsed = new URL(backendCfg.base_url || "");
    return isLoopbackUrl(backendCfg.base_url) && parsed.port === "11434";
  } catch {
    return false;
  }
}

export function isMagnitudeBackend(backendCfg = {}) {
  const kind = String(backendCfg?.backend || backendCfg?.id || "").toLowerCase();
  if (kind === "magnitude") return true;
  try {
    const parsed = new URL(backendCfg?.base_url || "");
    return isLoopbackUrl(backendCfg?.base_url) && parsed.port === "10100";
  } catch {
    return false;
  }
}

/**
 * Returns deterministic reasoning/thinking token guard parameters for local backends (G10).
 * Prevents Qwen3.8/Qwen4/Muse-Glimmer preserved CoT bloat, Nemochonk/Cascade-3 misconfiguration,
 * and Gemma/fast-tier thinking exhaustion.
 */
export function buildLocalInferenceGuardParams({
  backend = "",
  model = "",
  tier = "fast",
  isLlamaRouter = false,
  disableThinking = false,
  reasoningEffort = null,
} = {}) {
  const backendLower = String(backend).toLowerCase();
  const useLlama =
    isLlamaRouter ||
    backendLower === "llama-server" ||
    backendLower === "llamacpp" ||
    backendLower === "strata";

  if (!useLlama) {
    return {};
  }

  if (/nemochonk|mistral[-_ ]?5[-_ ]?nano/i.test(model)) {
    return {
      chat_template_kwargs: {
        preserve_thinking: true,
      },
    };
  }

  if (/cascade[-_ ]?3|nemotron[-_ ]?h/i.test(model)) {
    return {
      chat_template_kwargs: {
        enable_thinking: !disableThinking,
        truncate_history_thinking: true,
      },
    };
  }

  if (/qwen3\.8|qwen4|thinkingcap|muse[-_ ]?glimmer/i.test(model)) {
    const normalizedEffort =
      typeof reasoningEffort === "string" &&
      ["low", "medium", "high"].includes(reasoningEffort.trim().toLowerCase())
        ? reasoningEffort.trim().toLowerCase()
        : "low";
    return {
      reasoning_effort: normalizedEffort,
      chat_template_kwargs: {
        enable_thinking: false,
        preserve_thinking: false,
      },
    };
  }

  if (disableThinking || /gemma/i.test(model) || tier === "fast") {
    return {
      enable_thinking: false,
      chat_template_kwargs: {
        enable_thinking: false,
        preserve_thinking: false,
      },
    };
  }

  return {
    chat_template_kwargs: {
      preserve_thinking: false,
    },
  };
}

/**
 * Resolves llama-server slot routing params avoiding empty-slot cache-ram bypass (FB-03).
 */
export function resolveLlamaSlotParams({ parallel = 1, cacheRamMib = 0 } = {}) {
  return {
    cache_prompt: true,
    id_slot: parallel === 1 && cacheRamMib === 0 ? 0 : -1,
  };
}

/**
 * Builds llama-server spawn args with symmetric q8_0 KV quant and hybrid checkpoint guards (FB-03).
 */
export function buildLlamaServerSpawnArgs(backendCfg = {}, { port = "8080", sleepSec = 900 } = {}) {
  const args = [
    "--models-preset",
    backendCfg.llama_models_preset || "",
    "--models-max",
    String(backendCfg.llama_models_max || 1),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--sleep-idle-seconds",
    String(sleepSec),
  ];

  const hasHybridOpts = Boolean(
    backendCfg.hybrid_checkpoints === true ||
      backendCfg.ctx_checkpoints !== undefined ||
      backendCfg.checkpoint_min_step !== undefined ||
      backendCfg.kv_unified !== undefined ||
      backendCfg.cache_ram_mib !== undefined ||
      backendCfg.slot_prompt_similarity !== undefined ||
      backendCfg.no_kv_unified === true ||
      backendCfg.kv_quant_k !== undefined ||
      backendCfg.kv_quant_v !== undefined
  );
  if (hasHybridOpts) {
    const kvK = String(backendCfg.kv_quant_k || "q8_0");
    const kvV = String(backendCfg.kv_quant_v || "q8_0");
    if (kvK !== kvV && backendCfg.cpu_only !== true) {
      throw new Error(
        `Asymmetric llama-server KV quantization (-ctk ${kvK} -ctv ${kvV}) is disallowed on GPU profiles; use symmetric q8_0/q8_0 or set cpu_only: true.`
      );
    }
    if (backendCfg.cpu_only === true) {
      args.push("-ngl", "0", "-ctk", kvK, "-ctv", kvV);
    } else {
      args.push("-ctk", kvK, "-ctv", kvV, "-fa", "on");
    }

    const ctxCheckpoints = Number.isInteger(backendCfg.ctx_checkpoints) ? backendCfg.ctx_checkpoints : 16;
    const minStep = Number.isInteger(backendCfg.checkpoint_min_step) ? backendCfg.checkpoint_min_step : 1024;
    args.push("--ctx-checkpoints", String(ctxCheckpoints), "--checkpoint-min-step", String(minStep));

    const parallel = Number.isInteger(backendCfg.parallel) ? backendCfg.parallel : 1;
    const cacheRamMib = Number(backendCfg.cache_ram_mib) || 0;
    // cache_ram_mib -1 means no limit in llama.cpp, so only 0 (or unset) skips the slot flags.
    if (parallel >= 2 && cacheRamMib !== 0) {
      args.push("--parallel", String(parallel), "--cache-ram", String(cacheRamMib));
      if (backendCfg.kv_unified !== false) args.push("--kv-unified");
      args.push("--cache-idle-slots");
    } else if (parallel === 1 && cacheRamMib !== 0) {
      args.push("--parallel", "1", "--cache-ram", String(cacheRamMib));
    } else if (backendCfg.kv_unified === true && backendCfg.no_kv_unified !== true) {
      args.push("--kv-unified");
    }
    // Gemma 4 evals: Ollama #18442 causes ~50% EOS loops under -np 4 with a unified KV buffer, so no_kv_unified
    // forces separate per-slot KV buffers (-np 1 --no-kv-unified). It wins over any kv_unified hint.
    if (backendCfg.no_kv_unified === true) {
      for (let i = args.length - 1; i >= 0; i -= 1) {
        if (args[i] === "--kv-unified") args.splice(i, 1);
      }
      args.push("--no-kv-unified");
    }
    // llama.cpp default --slot-prompt-similarity 0.10 misses 38K-token diffs (f_sim ~ 0.009); allow a lower override.
    if (backendCfg.slot_prompt_similarity !== undefined && backendCfg.slot_prompt_similarity !== null) {
      const sim = Number(backendCfg.slot_prompt_similarity);
      if (!Number.isFinite(sim) || sim < 0 || sim > 1) {
        throw new Error("slot_prompt_similarity must be a number between 0 and 1.");
      }
      args.push("--slot-prompt-similarity", String(sim));
    }
  }

  if (backendCfg.spec_type !== undefined && backendCfg.spec_type !== null) {
    const specType = String(backendCfg.spec_type).trim().toLowerCase();
    if (specType && specType !== "none") {
      if (!ALLOWED_ACTIVE_SPEC_TYPES.has(specType)) {
        throw new Error(`Invalid spec_type "${backendCfg.spec_type}".`);
      }
      args.push("--spec-type", specType);
    }
  }
  if (typeof backendCfg.model_draft === "string" && backendCfg.model_draft.trim().length > 0) {
    args.push("--model-draft", backendCfg.model_draft.trim());
  }
  if (backendCfg.spec_draft_n_max !== undefined && backendCfg.spec_draft_n_max !== null) {
    const nMax = Number(backendCfg.spec_draft_n_max);
    if (!Number.isInteger(nMax) || nMax < 1 || nMax > 16) {
      throw new Error("spec_draft_n_max must be an integer between 1 and 16.");
    }
    args.push("--spec-draft-n-max", String(nMax));
  }
  if (backendCfg.spec_draft_p_min !== undefined && backendCfg.spec_draft_p_min !== null) {
    const pMin = Number(backendCfg.spec_draft_p_min);
    if (!Number.isFinite(pMin) || pMin < 0 || pMin > 1) {
      throw new Error("spec_draft_p_min must be a number between 0 and 1.");
    }
    args.push("--spec-draft-p-min", String(pMin));
  }
  if (backendCfg.moe_cache_fit === true) {
    args.push("--moe-cache-fit");
  }
  return args;
}

function assertValidUrl(rawUrl, validateFn) {
  const res = validateFn(rawUrl);
  if (res && typeof res === "object" && "ok" in res && !res.ok) {
    throw new Error(res.reason || `Invalid URL: ${rawUrl}`);
  }
}

function resolveOllamaExecutable(env = process.env, fsImpl = fs, platform = process.platform) {
  if (env.FUSION_OLLAMA_EXE) return env.FUSION_OLLAMA_EXE;
  if (platform === "win32") {
    const candidate = path.join(env.LOCALAPPDATA || "", "Programs", "Ollama", "ollama.exe");
    // Without LOCALAPPDATA this would be a path inside the current folder.
    if (path.isAbsolute(candidate) && fsImpl.existsSync(candidate)) return candidate;
  }
  return "ollama";
}

function buildSanitizedOllamaEnv(exe, backendCfg, env = process.env) {
  const numCtx = Number(backendCfg.num_ctx) || 32768;
  const childEnv = {
    ...env,
    OLLAMA_CONTEXT_LENGTH: String(numCtx),
    OLLAMA_FLASH_ATTENTION: "1",
    OLLAMA_KV_CACHE_TYPE: "q8_0",
    OLLAMA_NUM_PARALLEL: "1",
  };
  for (const key of Object.keys(childEnv)) {
    if (key.toLowerCase() === "path" && typeof childEnv[key] === "string") {
      const parts = childEnv[key]
        .split(path.delimiter)
        .filter((entry) => entry && !entry.toLowerCase().includes("llama.cpp"));
      if (path.isAbsolute(exe)) {
        const exeDir = path.dirname(exe);
        if (!parts.some((p) => p.toLowerCase() === exeDir.toLowerCase())) {
          parts.unshift(exeDir);
        }
      }
      childEnv[key] = parts.join(path.delimiter);
    }
  }
  return childEnv;
}

function isAbortLikeError(err, signal) {
  return Boolean(
    signal?.aborted ||
      err?.aborted ||
      err?.name === "AbortError" ||
      err?.code === "ABORT_ERR"
  );
}

function startupCancelledError() {
  const err = new Error("Cancelled during local server startup");
  err.name = "AbortError";
  err.aborted = true;
  return err;
}

function parseTasklistPids(stdout) {
  const pids = [];
  if (typeof stdout !== "string" || !stdout.trim()) return pids;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^"?([^",]+)"?\s*,\s*"?(\d+)"?/.exec(line);
    if (!match) continue;
    if (match[1].trim().toLowerCase() !== "llama-server.exe") continue;
    const parsed = Number.parseInt(match[2], 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      pids.push(parsed);
    }
  }
  return pids;
}

// taskkill names each process it ended (stdout) or could not end (stderr). Only the numbers are read
// because the words are translated.
function addTaskkillPids(pids, output) {
  for (const text of [output?.stdout, output?.stderr]) {
    for (const match of String(text || "").match(/\d+/g) || []) pids.add(Number(match));
  }
}

const MAGNITUDE_STOP_TIMEOUT_MS = 10_000;
const MAGNITUDE_IDLE_STOP_GRACE_MS = 20_000;
const GPU_LEASE_GRACE_MS = 30_000;
const positiveMs = (v, fallback) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

/**
 * Factory for local inference server lifecycle management (llama-server Router Mode + Ollama).
 * Supports dependency injection for deterministic unit testing with zero real processes.
 */
export function createLocalManager(deps = {}) {
  const spawnImpl = deps.spawn || safeSpawn;
  const execFileSyncImpl = deps.execFileSync || safeExecFileSync;
  const execFileAsyncImpl = deps.execFileAsync || safeExecFileAsync;
  const fsImpl = deps.fs || fs;
  const safeFetchImpl = deps.safeFetch || safeFetch;
  const validateBaseUrlImpl = deps.validateBaseUrl || validateBaseUrl;
  const isLoopbackImpl = deps.isLoopbackUrl || isLoopbackUrl;
  const probeHardwareImpl = deps.probeHardware || probeHardware;
  const stderrImpl = deps.stderr === undefined ? process.stderr : deps.stderr;
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const pollIntervalMs = deps.pollIntervalMs ?? 350;
  const vramDrainPollMs = deps.vramDrainPollMs ?? 400;
  const vramDrainTimeoutMs = positiveMs(deps.vramDrainTimeoutMs, 15000);
  const reapTimeoutMs = deps.reapTimeoutMs ?? (deps.execFileSync ? 0 : 4000);
  const ledgerPath = deps.ledgerPath || path.join(getConfigDir(env), "daemon-ledger.json");
  const pidAliveFn = typeof deps.pidAliveFn === "function" ? deps.pidAliveFn : isPidAlive;
  const daemonLedger = createDaemonLedger({
    ledgerPath,
    fsImpl,
    fetchFn: safeFetchImpl,
    pidAliveFn,
  });

  function computeMagnitudeLeaseTtlMs(startupTimeoutMs, requestTimeoutMs) {
    return (
      Math.max(positiveMs(startupTimeoutMs, 45_000), positiveMs(requestTimeoutMs, 150_000)) +
      MAGNITUDE_IDLE_STOP_GRACE_MS +
      MAGNITUDE_STOP_TIMEOUT_MS +
      vramDrainTimeoutMs +
      GPU_LEASE_GRACE_MS
    );
  }
  const sleepSync =
    deps.sleepSync ||
    ((ms) => {
      if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    });
  const registerProcessHooks = deps.registerProcessHooks !== false;

  const managed = new Map();
  const negativeCache = new Map();
  let hooksInstalled = false;

  function getOrCreateEntry(key, backendCfg) {
    let entry = managed.get(key);
    if (!entry) {
      entry = {
        key,
        backendId: backendCfg.id || key,
        baseUrl: (backendCfg.base_url || "").replace(/\/+$/, ""),
        proc: null,
        readyPromise: null,
        idleTimer: null,
        activeCalls: 0,
        lastStderr: "",
        isLlamaRouter: false,
        port: null,
        host: "127.0.0.1",
        ledgerRecorded: false,
      };
      managed.set(key, entry);
    }
    return entry;
  }

  function listLlamaServerPidsSync() {
    if (platform !== "win32") return [];
    try {
      const out = execFileSyncImpl(
        "tasklist",
        ["/FI", "IMAGENAME eq llama-server.exe", "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true }
      );
      return parseTasklistPids(typeof out === "string" ? out : out?.toString?.("utf8") || "");
    } catch {
      return [];
    }
  }

  async function listLlamaServerPidsAsync() {
    if (platform !== "win32") return [];
    try {
      const res = await execFileAsyncImpl(
        "tasklist",
        ["/FI", "IMAGENAME eq llama-server.exe", "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true, timeout: 5000 }
      );
      const stdout = typeof res === "string" ? res : res?.stdout;
      return parseTasklistPids(
        typeof stdout === "string" ? stdout : stdout?.toString?.("utf8") || ""
      );
    } catch {
      return [];
    }
  }

  async function isHttpOk(url, timeoutMs = 800, parentSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Health probe timeout")), timeoutMs);
    const onAbort = () => controller.abort(parentSignal?.reason || new Error("Cancelled"));
    if (parentSignal) {
      if (parentSignal.aborted) {
        clearTimeout(timer);
        return false;
      }
      parentSignal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const res = await safeFetchImpl(url, { method: "GET", signal: controller.signal });
      return Boolean(res?.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onAbort);
    }
  }

  function clearIdleTimer(entry) {
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function killTreeSync(pid, ownPids) {
    try {
      const stdout = execFileSyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      addTaskkillPids(ownPids, { stdout });
    } catch (err) {
      addTaskkillPids(ownPids, err); // Already exited, or part of the tree could not be ended.
    }
  }

  async function killTreeAsync(pid, ownPids) {
    try {
      const output = await execFileAsyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5000,
      });
      addTaskkillPids(ownPids, output);
    } catch (err) {
      addTaskkillPids(ownPids, err);
    }
  }

  function safeRemoveLedgerPort(entry) {
    if (!entry?.port || !entry.ledgerRecorded) return;
    entry.ledgerRecorded = false;
    try {
      daemonLedger.remove(entry.port);
    } catch {
      // Best-effort cleanup so mocked fs or read-only dirs never mask shutdown.
    }
  }

  function stopEntrySync(entry) {
    if (!entry) return;
    clearIdleTimer(entry);
    const proc = entry.proc;
    if (!proc) {
      safeRemoveLedgerPort(entry);
      return;
    }
    entry.proc = null;
    safeRemoveLedgerPort(entry);
    const pid = proc.pid;
    // Only our own tree: any other llama-server.exe can belong to Ollama or to another session.
    const ownPids = new Set([pid]);
    if (platform === "win32" && pid) {
      killTreeSync(pid, ownPids);
    } else if (typeof proc.kill === "function") {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited
      }
    }
    if (platform === "win32" && pid && reapTimeoutMs > 0) {
      const reapDeadline = Date.now() + reapTimeoutMs;
      while (Date.now() < reapDeadline) {
        const remaining = listLlamaServerPidsSync().filter(
          (p) => p === pid || (entry.isLlamaRouter && ownPids.has(p))
        );
        if (remaining.length === 0) break;
        for (const p of remaining) killTreeSync(p, ownPids);
        sleepSync(100);
      }
    }
  }

  async function stopEntryAsync(entry) {
    if (!entry) return;
    clearIdleTimer(entry);
    const proc = entry.proc;
    if (!proc) {
      safeRemoveLedgerPort(entry);
      return;
    }
    entry.proc = null;
    safeRemoveLedgerPort(entry);
    const pid = proc.pid;
    const ownPids = new Set([pid]);
    if (platform === "win32" && pid) {
      await killTreeAsync(pid, ownPids);
    } else if (typeof proc.kill === "function") {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited
      }
    }
    if (platform === "win32" && pid && reapTimeoutMs > 0) {
      const reapDeadline = Date.now() + reapTimeoutMs;
      while (Date.now() < reapDeadline) {
        const remaining = (await listLlamaServerPidsAsync()).filter(
          (p) => p === pid || (entry.isLlamaRouter && ownPids.has(p))
        );
        if (remaining.length === 0) break;
        for (const p of remaining) await killTreeAsync(p, ownPids);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  function stopAllSync() {
    for (const entry of managed.values()) {
      stopEntrySync(entry);
    }
  }

  async function stopAllAsync() {
    await Promise.all([...managed.values()].map((entry) => stopEntryAsync(entry)));
  }

  function installProcessCleanupHandlers() {
    if (!registerProcessHooks || hooksInstalled) return;
    hooksInstalled = true;
    const onSignal = () => {
      stopAllSync();
      process.exit(0);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    process.once("exit", () => {
      stopAllSync();
    });
  }

  // Returns the parsed body, or null when there is no usable answer.
  async function fetchProbeJson(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Slots probe timeout")), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const res = await safeFetchImpl(url, { method: "GET", signal: controller.signal });
      return res?.ok ? await res.json() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function isServerExternallyBusy(entry, timeoutMs = 1000) {
    if (!entry?.isLlamaRouter || !entry?.baseUrl) return false;
    const rootUrl = getRootUrl(entry.baseUrl);
    const list = await fetchProbeJson(`${rootUrl}/models`, timeoutMs);
    if (!Array.isArray(list?.data)) return false;
    if (list.data.some((model) => model?.status?.value === "loading")) return true;
    for (const model of list.data) {
      if (model?.status?.value !== "loaded") continue;
      // Router mode needs the model name on /slots; autoload=false stops the probe from loading it.
      const slots = await fetchProbeJson(
        `${rootUrl}/slots?model=${encodeURIComponent(model.id)}&autoload=false`,
        timeoutMs
      );
      // No answer counts as busy: a loaded model that stays silent is most likely working.
      if (!Array.isArray(slots)) return true;
      const processing = slots.some(
        (slot) =>
          slot?.is_processing === true ||
          (typeof slot?.state === "number" && slot.state > 0)
      );
      if (processing) return true;
    }
    return false;
  }

  function scheduleIdleStop(entry, idleStopMs) {
    clearIdleTimer(entry);
    if (!entry || entry.activeCalls > 0 || !entry.proc) return;
    const delay = Number(idleStopMs);
    if (!Number.isFinite(delay) || delay <= 0) {
      void stopEntryAsync(entry);
      return;
    }
    entry.idleTimer = setTimeout(async () => {
      entry.idleTimer = null;
      if (entry.activeCalls === 0 && entry.proc) {
        if (await isServerExternallyBusy(entry)) {
          scheduleIdleStop(entry, delay);
          return;
        }
        // A call may have started while the probe was waiting; it schedules its own idle stop.
        if (entry.activeCalls > 0 || entry.idleTimer) return;
        await stopEntryAsync(entry);
      }
    }, delay);
    if (typeof entry.idleTimer.unref === "function") {
      entry.idleTimer.unref();
    }
  }

  async function stopOrphanedLedgerServer(port, { host = "127.0.0.1", timeoutMs = 1500 } = {}) {
    let entry = null;
    try {
      entry = daemonLedger.read().entries[String(port)] ?? null;
    } catch {
      return { stopped: false, pruned: false, reason: "no_entry" };
    }
    if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) {
      return { stopped: false, pruned: false, reason: "no_entry" };
    }
    if (!pidAliveFn(entry.pid)) {
      try {
        daemonLedger.remove(port);
      } catch {
        // Best-effort cleanup.
      }
      return { stopped: false, pruned: true, reason: "dead_pid" };
    }
    const safeToTerminate = await daemonLedger.canSafelyTerminate({
      host: entry.host || host,
      port,
      timeoutMs,
    });
    if (!safeToTerminate) {
      return { stopped: false, pruned: false, reason: "pid_reuse_guard_blocked" };
    }
    if (typeof deps.killPid === "function") {
      await deps.killPid(entry.pid);
    } else if (platform === "win32") {
      await killTreeAsync(entry.pid, new Set([entry.pid]));
    } else {
      try {
        process.kill(entry.pid, "SIGTERM");
      } catch (err) {
        if (err?.code !== "ESRCH") {
          throw err;
        }
      }
    }
    try {
      daemonLedger.remove(port);
    } catch {
      // Best-effort cleanup.
    }
    return { stopped: true, pruned: true, pid: entry.pid };
  }

  async function stopIdleLlamaServersAsync() {
    for (const entry of managed.values()) {
      if (!entry?.isLlamaRouter) continue;
      if (!entry.proc && !entry.readyPromise) {
        if (entry.port) {
          if (await isServerExternallyBusy(entry)) {
            const err = new Error(
              `Cannot hand GPU 0 to magnitude: llama-server (${entry.backendId}) is currently busy.`
            );
            err.code = "GPU_LEASE_BUSY";
            throw err;
          }
          await stopOrphanedLedgerServer(entry.port);
        }
        continue;
      }
      const busy =
        entry.activeCalls > 0 ||
        Boolean(entry.readyPromise) ||
        (await isServerExternallyBusy(entry));
      if (!entry.proc && !entry.readyPromise) continue;
      // Re-check activeCalls/readyPromise after the async /slots probe so a concurrent call is never killed.
      if (busy || entry.activeCalls > 0 || Boolean(entry.readyPromise)) {
        const err = new Error(
          `Cannot hand GPU 0 to magnitude: llama-server (${entry.backendId}) is currently busy.`
        );
        err.code = "GPU_LEASE_BUSY";
        throw err;
      }
      await stopEntryAsync(entry);
    }
  }

  async function drainMagnitudeVram({
    magnitudeExe = "magnitude",
    minFreeVramMib = 4096,
    signal = null,
  } = {}) {
    try {
      await execFileAsyncImpl(magnitudeExe, ["models", "stop"], {
        windowsHide: true,
        timeout: MAGNITUDE_STOP_TIMEOUT_MS,
      });
    } catch {
      // Best-effort stop; still verify free VRAM below before releasing the lease.
    }

    const deadline = Date.now() + vramDrainTimeoutMs;
    let attempts = 0;
    let freeVramMib = 0;
    let drained = false;
    do {
      attempts += 1;
      try {
        const hw = await probeHardwareImpl({ refresh: true, signal });
        if (!hw || hw.accelerator === "cpu-only") {
          drained = true;
          break;
        }
        freeVramMib = Number(hw.free_vram_mib ?? 0);
        if (freeVramMib >= minFreeVramMib) {
          drained = true;
          break;
        }
      } catch {
        // Retry until deadline.
      }
      if (signal?.aborted || Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, vramDrainPollMs));
    } while (Date.now() < deadline);

    return { drained, free_vram_mib: freeVramMib, attempts };
  }

  async function withMagnitudeLease(
    backendCfg,
    fn,
    { signal = null, startupTimeoutMs = 45000, requestTimeoutMs = 150000, minFreeVramMib = 4096 } = {}
  ) {
    const leasePath = path.join(getConfigDir(env), "gpu0.lease.lock");
    const leaseTtlMs = computeMagnitudeLeaseTtlMs(startupTimeoutMs, requestTimeoutMs);
    const leaseLock = await acquireStartLock(leasePath, {
      timeoutMs: leaseTtlMs,
      leaseTtlMs,
      pollIntervalMs,
      signal,
      fsImpl,
    });
    if (signal?.aborted) {
      await leaseLock.release();
      throw startupCancelledError();
    }
    if (leaseLock.status === "timeout") {
      const err = new Error(
        `Timed out waiting for GPU 0 lease (${leasePath}) before starting magnitude.`
      );
      err.code = "GPU_LEASE_TIMEOUT";
      throw err;
    }

    let ranFn = false;
    let fnResult;
    let fnErr = null;
    let fnThrew = false;
    try {
      await stopIdleLlamaServersAsync();
      ranFn = true;
      fnResult = await fn();
    } catch (err) {
      fnThrew = true;
      fnErr = err;
    } finally {
      if (ranFn) {
        // Do not forward caller signal so VRAM drain completes before releasing the GPU 0 lease.
        const drainResult = await drainMagnitudeVram({
          magnitudeExe: backendCfg?.magnitude_exe || "magnitude",
          minFreeVramMib,
        });
        if (drainResult && drainResult.drained === false) {
          const warning = {
            code: "VRAM_DRAIN_FAILED",
            message: `GPU 0 VRAM drain incomplete after stopping magnitude (free ${drainResult.free_vram_mib} MiB < required ${minFreeVramMib} MiB after ${drainResult.attempts} attempt(s)).`,
            drained: false,
            free_vram_mib: drainResult.free_vram_mib,
            min_free_vram_mib: minFreeVramMib,
            attempts: drainResult.attempts,
          };
          try {
            if (stderrImpl && typeof stderrImpl.write === "function") {
              stderrImpl.write(
                `[fusion-bridge] Warning: ${warning.message} (code=${warning.code})\n`
              );
            }
          } catch {
            // Do not mask fn result or error if stderr is closed.
          }
          const target = fnThrew ? fnErr : fnResult;
          if (
            target &&
            typeof target === "object" &&
            !Object.isFrozen(target) &&
            Object.isExtensible(target)
          ) {
            try {
              target.vram_drain_warning = warning;
            } catch {
              // Ignore non-writable property or throwing setter so the lease lock always releases.
            }
          }
        }
      }
      await leaseLock.release();
    }
    if (fnThrew) throw fnErr;
    return fnResult;
  }

  async function ensureRunning(
    backendCfg,
    { signal = null, startupTimeoutMs = 45000, requestTimeoutMs = 150000, useGpuLease = false } = {}
  ) {
    startupTimeoutMs = positiveMs(startupTimeoutMs, 45_000);
    const baseUrl = String(backendCfg?.base_url || "").replace(/\/+$/, "");
    assertValidUrl(baseUrl, validateBaseUrlImpl);

    if (!isLoopbackImpl(baseUrl)) {
      throw new Error(`Refusing to auto-manage non-loopback endpoint: ${baseUrl}`);
    }

    const useLlama = isLlamaServerBackend(backendCfg);
    const useOllama = !useLlama && isOllamaBackend(backendCfg);
    if (!useLlama && !useOllama) {
      return { startedByUs: false };
    }

    const key = backendCfg.id || baseUrl;
    const entry = getOrCreateEntry(key, backendCfg);
    clearIdleTimer(entry);

    if (await isHttpOk(`${baseUrl}/models`, 800, signal)) {
      negativeCache.delete(baseUrl);
      return { startedByUs: false };
    }

    if (!backendCfg.auto_manage) {
      return { startedByUs: false };
    }

    if (entry.readyPromise) {
      return { startedByUs: await entry.readyPromise };
    }

    installProcessCleanupHandlers();
    entry.lastStderr = "";
    let startLock = null;
    let gpuLeaseLock = null;

    // Resolves to true when this manager started the server, or false when another session did.
    entry.readyPromise = (async () => {
      let exe;
      let spawnArgs;
      let spawnEnv = env;

      if (useLlama) {
        const presetPath = backendCfg.llama_models_preset || "";
        if (!presetPath || !fsImpl.existsSync(presetPath)) {
          throw new Error(
            `llama-server preset INI not found at "${presetPath}". Configure llama_models_preset.`
          );
        }
        const parsedUrl = new URL(baseUrl);
        const port = parsedUrl.port || "8080";
        const ledgerHost = isLoopbackHost(parsedUrl.hostname)
          ? parsedUrl.hostname === "[::1]"
            ? "::1"
            : parsedUrl.hostname
          : "127.0.0.1";
        entry.port = port;
        entry.host = ledgerHost;
        entry.isLlamaRouter = true;
        try {
          const reconciled = await daemonLedger.reconcile(port, 1500);
          if (reconciled?.alive) {
            negativeCache.delete(baseUrl);
            return false;
          }
        } catch {
          // Ignore ledger errors so mocked fs or read-only dirs never block startup.
        }
        const idleMs = Number(backendCfg.idle_stop_ms) || 900000;
        const sleepSec = Math.max(60, Math.ceil(idleMs / 1000));
        exe = backendCfg.llama_server_exe || "llama-server";
        spawnArgs = buildLlamaServerSpawnArgs(backendCfg, { port, sleepSec });

        // Coordinate GPU 0 ownership with withMagnitudeLease only when Magnitude is switched on.
        if (useGpuLease) {
          const gpuLeasePath = path.join(getConfigDir(env), "gpu0.lease.lock");
          const gpuLeaseWaitMs = computeMagnitudeLeaseTtlMs(startupTimeoutMs, requestTimeoutMs);
          gpuLeaseLock = await acquireStartLock(gpuLeasePath, {
            timeoutMs: gpuLeaseWaitMs,
            leaseTtlMs: startupTimeoutMs * 2 + GPU_LEASE_GRACE_MS,
            pollIntervalMs,
            signal,
            fsImpl,
          });
          if (signal?.aborted) throw startupCancelledError();
          if (gpuLeaseLock.status === "timeout") {
            const err = new Error(
              `Timed out waiting for GPU 0 lease (${gpuLeasePath}) before starting llama-server.`
            );
            err.code = "GPU_LEASE_TIMEOUT";
            throw err;
          }
        }

        // Sessions that use the same config folder share this lock. It is held from before the spawn until /models answers.
        const lockPath = path.join(getConfigDir(env), `llama-server-${port}.lock`);
        startLock = await acquireStartLock(lockPath, {
          timeoutMs: startupTimeoutMs,
          pollIntervalMs,
          signal,
          fsImpl,
        });
        if (signal?.aborted) throw startupCancelledError();
        if (startLock.status !== "unavailable" && (await isHttpOk(`${baseUrl}/models`, 800, signal))) {
          negativeCache.delete(baseUrl);
          return false;
        }
        if (startLock.status !== "unavailable") {
          try {
            const recheck = await daemonLedger.reconcile(port, 1500);
            if (recheck?.alive) {
              negativeCache.delete(baseUrl);
              return false;
            }
          } catch {
            // Ignore ledger errors so mocked fs or read-only dirs never block startup.
          }
        }
        if (startLock.status === "timeout") {
          throw new Error(
            `Timed out waiting for another session to start the local server at ${baseUrl} (lock file: ${lockPath})`
          );
        }
      } else {
        exe = resolveOllamaExecutable(env, fsImpl, platform);
        spawnArgs = ["serve"];
        spawnEnv = buildSanitizedOllamaEnv(exe, backendCfg, env);
      }

      entry.isLlamaRouter = useLlama;

      const proc = spawnImpl(exe, spawnArgs, {
        env: spawnEnv,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      entry.proc = proc;

      let spawnError = null;
      if (typeof proc.once === "function") {
        proc.once("error", (err) => {
          spawnError = err;
          if (entry.proc === proc) entry.proc = null;
        });
        proc.once("exit", () => {
          if (entry.proc === proc) {
            entry.proc = null;
            safeRemoveLedgerPort(entry);
          }
        });
      }
      if (proc.stderr && typeof proc.stderr.on === "function") {
        proc.stderr.on("data", (chunk) => {
          entry.lastStderr = (entry.lastStderr + chunk.toString("utf8")).slice(-1024);
        });
      }

      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          await stopEntryAsync(entry);
          throw startupCancelledError();
        }
        if (spawnError) {
          throw new Error(`Failed to launch local server (${exe}): ${spawnError.message}`);
        }
        if (!entry.proc) {
          const tail = entry.lastStderr.trim() ? ` (${entry.lastStderr.trim()})` : "";
          throw new Error(`Local server (${exe}) exited unexpectedly during startup${tail}`);
        }
        if (await isHttpOk(`${baseUrl}/models`, 700, signal)) {
          negativeCache.delete(baseUrl);
          if (useLlama && Number.isInteger(proc?.pid) && proc.pid > 0) {
            try {
              daemonLedger.record({
                pid: proc.pid,
                host: entry.host || "127.0.0.1",
                port: Number(entry.port || 8080),
                started_at_ms: Date.now(),
                model_alias:
                  backendCfg.fast_model || backendCfg.deep_model || backendCfg.id || "llama-server",
              });
              entry.ledgerRecorded = true;
            } catch {
              // Ignore ledger persistence errors for mocked fs or read-only dirs.
            }
          }
          return true;
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }

      await stopEntryAsync(entry);
      throw new Error(`Timed out waiting for local server at ${baseUrl}`);
    })();

    try {
      return { startedByUs: await entry.readyPromise };
    } finally {
      entry.readyPromise = null;
      await startLock?.release();
      await gpuLeaseLock?.release();
    }
  }

  async function withManagedBackend(
    backendCfg,
    fn,
    {
      signal = null,
      startupTimeoutMs = 45000,
      requestTimeoutMs = 150000,
      idleStopMs,
      useGpuLease = false,
    } = {}
  ) {
    const key = backendCfg?.id || backendCfg?.base_url || "local";
    const entry = getOrCreateEntry(key, backendCfg);
    clearIdleTimer(entry);
    entry.activeCalls += 1;
    try {
      if (backendCfg?.auto_manage) {
        await ensureRunning(backendCfg, { signal, startupTimeoutMs, requestTimeoutMs, useGpuLease });
      }
      return await fn();
    } finally {
      entry.activeCalls = Math.max(0, entry.activeCalls - 1);
      if (entry.activeCalls === 0 && backendCfg?.auto_manage) {
        const effectiveIdleMs =
          typeof idleStopMs === "number" && Number.isFinite(idleStopMs) && idleStopMs >= 0
            ? idleStopMs
            : (backendCfg.idle_stop_ms ?? 900000);
        scheduleIdleStop(entry, effectiveIdleMs);
      }
    }
  }

  /**
   * Probes reachable models on a local OpenAI-compatible or Ollama endpoint.
   * G9: Never poisons the negative cache when a request is aborted by parentSignal or AbortError.
   */
  async function probeReachableModels(
    baseUrl,
    { timeoutMs = 1500, useNegativeCache = true, signal = null } = {}
  ) {
    const normalized = String(baseUrl || "").replace(/\/+$/, "");
    assertValidUrl(normalized, validateBaseUrlImpl);

    const now = Date.now();
    if (useNegativeCache) {
      const cachedUntil = negativeCache.get(normalized);
      if (cachedUntil && now < cachedUntil) {
        return [];
      }
    }

    if (signal?.aborted) {
      return [];
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("Local model probe timed out"));
    }, timeoutMs);

    const onParentAbort = () => controller.abort(signal.reason || new Error("Cancelled"));
    if (signal) {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      const res = await safeFetchImpl(`${normalized}/models`, {
        method: "GET",
        signal: controller.signal,
      });
      if (!res.ok) {
        negativeCache.set(normalized, now + NEGATIVE_CACHE_TTL_MS);
        return [];
      }
      const data = await res.json();
      negativeCache.delete(normalized);
      const list = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];
      const ids = list.map((m) => m?.id || m?.name).filter(Boolean);
      return ids.filter((id) => !EXCLUDED_LOCAL_MODEL_RE.test(id));
    } catch (err) {
      // G9 fix: Only set negative cache for genuine endpoint failures, NEVER on caller cancellation/AbortError.
      if (!signal?.aborted && (timedOut || !isAbortLikeError(err, signal))) {
        negativeCache.set(normalized, now + NEGATIVE_CACHE_TTL_MS);
      }
      return [];
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
    }
  }

  function isNegativeCached(baseUrl, now = Date.now()) {
    const normalized = String(baseUrl || "").replace(/\/+$/, "");
    const until = negativeCache.get(normalized);
    return Boolean(until && now < until);
  }

  function clearNegativeCache(baseUrl) {
    if (baseUrl) {
      negativeCache.delete(String(baseUrl).replace(/\/+$/, ""));
    } else {
      negativeCache.clear();
    }
  }

  function getManagedState() {
    const state = {};
    for (const [key, entry] of managed.entries()) {
      state[key] = {
        backendId: entry.backendId,
        baseUrl: entry.baseUrl,
        running: Boolean(entry.proc),
        activeCalls: entry.activeCalls,
        hasIdleTimer: Boolean(entry.idleTimer),
        lastStderr: entry.lastStderr.trim() || undefined,
      };
    }
    return state;
  }

  return {
    ensureRunning,
    withManagedBackend,
    withMagnitudeLease,
    drainMagnitudeVram,
    probeReachableModels,
    isNegativeCached,
    clearNegativeCache,
    stopAllSync,
    stopAllAsync,
    stopOrphanedLedgerServer,
    getManagedState,
  };
}

export const defaultLocalManager = createLocalManager();
