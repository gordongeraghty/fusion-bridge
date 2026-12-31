import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const defaultExecFileAsync = promisify(execFile);

const MIB = 1024 * 1024;
const HARDWARE_CACHE_TTL_MS = 7500;
// How long a poll (`anyAge`) accepts a reading taken while a GPU tool failed.
const FAILED_PROBE_RETRY_MS = 60_000;
let hardwareCache = { timestamp: 0, value: null };

export function clearHardwareCache() {
  hardwareCache = { timestamp: 0, value: null };
}

async function runExecCommand(execFn, cmd, args, timeoutMs = 2000) {
  const result = await execFn(cmd, args, {
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (typeof result === "string") {
    return result;
  }
  return typeof result?.stdout === "string" ? result.stdout : "";
}

function parseNvidiaSmiCsv(stdout) {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return [];
  }
  const gpus = [];
  const lines = stdout.trim().split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(",").map((part) => part.trim());

    let name = "NVIDIA GPU";
    let totalMib = 0;
    let freeMib = 0;
    let utilPct = 0;
    let tempC = null;

    if (cols.length >= 5) {
      name = cols[0] || "NVIDIA GPU";
      totalMib = Number(cols[1]);
      freeMib = Number(cols[2]);
      const parsedUtil = Number(cols[3]);
      utilPct = Number.isFinite(parsedUtil) ? parsedUtil : 0;
      const parsedTemp = Number(cols[4]);
      tempC = Number.isFinite(parsedTemp) ? Math.round(parsedTemp) : null;
    } else if (cols.length === 4) {
      name = cols[0] || "NVIDIA GPU";
      totalMib = Number(cols[1]);
      freeMib = Number(cols[2]);
      const parsedUtil = Number(cols[3]);
      utilPct = Number.isFinite(parsedUtil) ? parsedUtil : 0;
    } else if (cols.length === 3) {
      totalMib = Number(cols[0]);
      freeMib = Number(cols[1]);
      const parsedUtil = Number(cols[2]);
      utilPct = Number.isFinite(parsedUtil) ? parsedUtil : 0;
    } else if (cols.length === 2) {
      freeMib = Number(cols[0]);
      totalMib = freeMib;
      const parsedUtil = Number(cols[1]);
      utilPct = Number.isFinite(parsedUtil) ? parsedUtil : 0;
    } else {
      continue;
    }

    if (!Number.isFinite(totalMib) || !Number.isFinite(freeMib) || totalMib <= 0) {
      continue;
    }

    gpus.push({
      index: gpus.length,
      vendor: "nvidia",
      name,
      total_vram_mib: Math.round(totalMib),
      free_vram_mib: Math.max(0, Math.round(freeMib)),
      utilization_pct: Math.max(0, Math.min(100, Math.round(utilPct))),
      temperature_c: tempC,
      unified_memory: false,
    });
  }

  return gpus;
}

function parseRocmSmiOutput(stdout) {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return [];
  }

  const trimmed = stdout.trim();
  const gpus = [];

  // 1. Try JSON format (`rocm-smi --showmeminfo vram --showuse --showproductname --json`)
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      for (const [key, card] of Object.entries(parsed)) {
        if (!key.toLowerCase().startsWith("card") || !card || typeof card !== "object") {
          continue;
        }
        const totalBytes = Number(
          card["VRAM Total Memory (B)"] ?? card.vram_total_bytes ?? Number.NaN
        );
        const usedBytes = Number(
          card["VRAM Total Used Memory (B)"] ?? card.vram_used_bytes ?? 0
        );
        const totalMibDirect = Number(
          card["VRAM Total Memory (MiB)"] ?? card.total_vram_mib ?? Number.NaN
        );
        const freeMibDirect = Number(
          card["VRAM Free Memory (MiB)"] ?? card.free_vram_mib ?? Number.NaN
        );

        let totalMib = Number.isFinite(totalMibDirect)
          ? Math.round(totalMibDirect)
          : Number.isFinite(totalBytes)
            ? Math.round(totalBytes / MIB)
            : 0;
        let freeMib = Number.isFinite(freeMibDirect)
          ? Math.round(freeMibDirect)
          : Number.isFinite(totalBytes) && Number.isFinite(usedBytes)
            ? Math.max(0, Math.round((totalBytes - usedBytes) / MIB))
            : totalMib;

        if (totalMib <= 0) {
          continue;
        }

        const rawUtil = Number(
          String(card["GPU use (%)"] ?? card.gpu_use_pct ?? "0").replace("%", "").trim()
        );
        const utilPct = Number.isFinite(rawUtil)
          ? Math.max(0, Math.min(100, Math.round(rawUtil)))
          : 0;
        const name = String(
          card["Card series"] ?? card["Card model"] ?? card["Card SKU"] ?? "AMD ROCm GPU"
        ).trim();

        gpus.push({
          index: gpus.length,
          vendor: "amd",
          name: name || "AMD ROCm GPU",
          total_vram_mib: totalMib,
          free_vram_mib: freeMib,
          utilization_pct: utilPct,
          unified_memory: false,
        });
      }
      if (gpus.length > 0) {
        return gpus;
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Fallback plain-text rocm-smi parser
  const totalBytesMatch = trimmed.match(/VRAM Total Memory\s*\(B\)\s*[:=]\s*(\d+)/i);
  const usedBytesMatch = trimmed.match(/VRAM Total Used Memory\s*\(B\)\s*[:=]\s*(\d+)/i);
  const totalMibMatch = trimmed.match(/VRAM Total(?: Memory)?\s*\(MiB\)\s*[:=]\s*(\d+)/i);
  const freeMibMatch = trimmed.match(/VRAM Free(?: Memory)?\s*\(MiB\)\s*[:=]\s*(\d+)/i);

  let totalMib = 0;
  let freeMib = 0;
  if (totalBytesMatch) {
    const totalB = Number(totalBytesMatch[1]);
    const usedB = usedBytesMatch ? Number(usedBytesMatch[1]) : 0;
    totalMib = Math.round(totalB / MIB);
    freeMib = Math.max(0, Math.round((totalB - usedB) / MIB));
  } else if (totalMibMatch) {
    totalMib = Number(totalMibMatch[1]);
    freeMib = freeMibMatch ? Number(freeMibMatch[1]) : totalMib;
  }

  if (totalMib > 0) {
    const utilMatch = trimmed.match(/GPU use\s*\(%\)\s*[:=]\s*(\d+(?:\.\d+)?)/i);
    const nameMatch = trimmed.match(/Card (?:series|model)\s*[:=]\s*([^\r\n]+)/i);
    const utilPct = utilMatch
      ? Math.max(0, Math.min(100, Math.round(Number(utilMatch[1]))))
      : 0;

    gpus.push({
      index: 0,
      vendor: "amd",
      name: nameMatch ? nameMatch[1].trim() : "AMD ROCm GPU",
      total_vram_mib: totalMib,
      free_vram_mib: freeMib,
      utilization_pct: utilPct,
      unified_memory: false,
    });
  }

  return gpus;
}

function parseVmStatAvailableMib(stdout) {
  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return null;
  }
  const pageSizeMatch = stdout.match(/page size of\s+(\d+)\s+bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) {
    return null;
  }

  const readPages = (label) => {
    const re = new RegExp(`Pages\\s+${label}\\s*:\\s*(\\d+)`, "i");
    const m = stdout.match(re);
    return m ? Number(m[1]) : 0;
  };

  const freePages = readPages("free");
  const inactivePages = readPages("inactive");
  const speculativePages = readPages("speculative");
  const totalPages = freePages + inactivePages + speculativePages;
  if (totalPages <= 0) {
    return null;
  }
  return Math.round((totalPages * pageSize) / MIB);
}

async function probeDarwinUnifiedMemory(execFn, cpuModel, arch, totalRamMib, freeRamMib, timeoutMs) {
  let brand = "";
  let memsizeOut = "";
  let arm64Out = "";

  try {
    brand = (
      await runExecCommand(execFn, "sysctl", ["-n", "machdep.cpu.brand_string"], timeoutMs)
    ).trim();
  } catch {
    // ignore missing sysctl key
  }

  try {
    memsizeOut = (
      await runExecCommand(execFn, "sysctl", ["-n", "hw.memsize"], timeoutMs)
    ).trim();
  } catch {
    // ignore missing sysctl key
  }

  if (!brand) {
    try {
      arm64Out = (
        await runExecCommand(execFn, "sysctl", ["-n", "hw.optional.arm64"], timeoutMs)
      ).trim();
    } catch {
      // ignore missing sysctl key
    }
  }

  const combinedBrand = brand || cpuModel || "";
  const explicitlyIntel = /\bintel\b/i.test(brand) || arm64Out === "0";
  const isAppleSilicon =
    !explicitlyIntel &&
    (/apple\s+m\d|apple\s+silicon|\bapple\b/i.test(combinedBrand) ||
      /(?:^|:\s*)1$/.test(arm64Out) ||
      arch === "arm64");

  if (!isAppleSilicon) {
    return null;
  }

  const memMatch = memsizeOut.match(/(\d{7,})/);
  const memBytes = memMatch ? Number(memMatch[1]) : 0;
  const unifiedTotalMib =
    Number.isFinite(memBytes) && memBytes > 0 ? Math.round(memBytes / MIB) : totalRamMib;

  if (unifiedTotalMib <= 0) {
    return null;
  }

  let vmAvailableMib = null;
  try {
    const vmOut = await runExecCommand(execFn, "vm_stat", [], timeoutMs);
    vmAvailableMib = parseVmStatAvailableMib(vmOut);
  } catch {
    // vm_stat optional
  }

  const rawFreeMib =
    vmAvailableMib !== null
      ? Math.max(vmAvailableMib, freeRamMib)
      : freeRamMib > 0
        ? freeRamMib
        : Math.round(unifiedTotalMib * 0.7);
  const unifiedFreeMib = Math.min(unifiedTotalMib, Math.max(0, rawFreeMib));
  const gpuName =
    brand && !/^unknown$/i.test(brand)
      ? brand.replace(/^machdep\.cpu\.brand_string\s*:\s*/i, "").trim()
      : "Apple Silicon Unified GPU";

  return {
    accelerator: "apple-silicon",
    gpu_vendor: "apple",
    unified_memory: true,
    gpus: [
      {
        index: 0,
        vendor: "apple",
        name: gpuName,
        total_vram_mib: unifiedTotalMib,
        free_vram_mib: unifiedFreeMib,
        utilization_pct: 0,
        unified_memory: true,
      },
    ],
  };
}

/**
 * Cross-OS hardware discovery (win32, darwin, linux) for CPU, system RAM, and GPU headroom
 * across NVIDIA (nvidia-smi), Apple Silicon unified memory (sysctl), AMD (rocm-smi),
 * or graceful cpu-only fallback. Never throws when GPU tools are absent (G6).
 *
 * Readings are cached for HARDWARE_CACHE_TTL_MS. `anyAge` accepts an older cached reading, so a caller
 * that polls does not start nvidia-smi or PowerShell. It still probes when nothing is cached yet, and
 * FAILED_PROBE_RETRY_MS after a GPU tool failed.
 *
 * @param {{ execImpl?: Function, platform?: string, arch?: string, osMod?: typeof os, timeoutMs?: number, refresh?: boolean, anyAge?: boolean }} options
 * @returns {Promise<{
 *   probed_at: string,
 *   platform: string,
 *   arch: string,
 *   cpu_model: string,
 *   cpu_cores: number,
 *   total_ram_mib: number,
 *   free_ram_mib: number,
 *   accelerator: "nvidia" | "apple-silicon" | "amd" | "cpu-only",
 *   gpu_vendor: "nvidia" | "apple" | "amd" | "none",
 *   gpu_count: number,
 *   gpus: Array<object>,
 *   unified_memory: boolean,
 *   total_vram_mib: number,
 *   free_vram_mib: number,
 *   gpu_utilization_pct: number
 * }>}
 */
async function probePowerState({ platform, execFn, fsImpl = fs, timeoutMs = 1500 }) {
  try {
    if (platform === "win32") {
      const out = await runExecCommand(
        execFn,
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 BatteryStatus,EstimatedChargeRemaining | ConvertTo-Json -Compress",
        ],
        timeoutMs
      );
      const trimmed = String(out || "").trim();
      if (!trimmed) {
        return { power_source: "ac", battery_percent: null };
      }
      const parsed = JSON.parse(trimmed);
      const status = Number(parsed?.BatteryStatus);
      const pct = Number(parsed?.EstimatedChargeRemaining);
      const batteryPercent = Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null;
      // Win32_Battery.BatteryStatus: 1 = Discharging, 2 = AC power (plugged in)
      if (status === 1) {
        return { power_source: "battery", battery_percent: batteryPercent };
      }
      if (Number.isFinite(status) && status >= 2) {
        return { power_source: "ac", battery_percent: batteryPercent };
      }
      return { power_source: "unknown", battery_percent: batteryPercent };
    }

    if (platform === "darwin") {
      const out = await runExecCommand(execFn, "pmset", ["-g", "batt"], timeoutMs);
      const pctMatch = String(out || "").match(/(\d{1,3})%/);
      const batteryPercent = pctMatch ? Math.max(0, Math.min(100, Number(pctMatch[1]))) : null;
      if (/Battery Power/i.test(out)) {
        return { power_source: "battery", battery_percent: batteryPercent };
      }
      if (/AC Power/i.test(out)) {
        return { power_source: "ac", battery_percent: batteryPercent };
      }
      return { power_source: "unknown", battery_percent: batteryPercent };
    }

    if (platform === "linux") {
      const base = "/sys/class/power_supply";
      if (!fsImpl.existsSync(base)) {
        return { power_source: "unknown", battery_percent: null };
      }
      const entries = fsImpl.readdirSync(base);
      for (const name of entries) {
        if (!/^BAT/i.test(name)) continue;
        const statusPath = path.posix.join(base, name, "status");
        const capPath = path.posix.join(base, name, "capacity");
        const status = fsImpl.existsSync(statusPath)
          ? String(fsImpl.readFileSync(statusPath, "utf8")).trim().toLowerCase()
          : "";
        const capRaw = fsImpl.existsSync(capPath)
          ? Number(String(fsImpl.readFileSync(capPath, "utf8")).trim())
          : Number.NaN;
        const batteryPercent = Number.isFinite(capRaw)
          ? Math.max(0, Math.min(100, Math.round(capRaw)))
          : null;
        if (status === "discharging") {
          return { power_source: "battery", battery_percent: batteryPercent };
        }
        if (status === "charging" || status === "full" || status === "not charging") {
          return { power_source: "ac", battery_percent: batteryPercent };
        }
      }
      return { power_source: "unknown", battery_percent: null };
    }
  } catch {
    // Power state probe must never fail hardware discovery
  }
  return { power_source: "unknown", battery_percent: null };
}

export async function probeHardware(options = {}) {
  const osMod = options.osMod ?? os;
  const execFn = options.execImpl ?? defaultExecFileAsync;
  const fsImpl = options.fsImpl ?? fs;
  const timeoutMs = options.timeoutMs ?? 4500;
  const hasCustomMock = Boolean(
    options.execImpl || options.osMod || options.platform || options.arch || options.fsImpl
  );

  const pollMaxAgeMs = hardwareCache.gpuToolFailed ? FAILED_PROBE_RETRY_MS : Infinity;
  const cacheUsable =
    Math.abs(Date.now() - hardwareCache.timestamp) < (options.anyAge ? pollMaxAgeMs : HARDWARE_CACHE_TTL_MS);
  if (!options.refresh && !hasCustomMock && hardwareCache.value && cacheUsable) {
    return hardwareCache.value;
  }

  const platform =
    options.platform ?? (typeof osMod.platform === "function" ? osMod.platform() : process.platform);

  // Only inherit host process.arch when platform was not mocked to a foreign OS without osMod.arch
  let arch = options.arch;
  if (!arch) {
    if (options.osMod && typeof options.osMod.arch === "function") {
      arch = options.osMod.arch();
    } else if (!options.platform || options.platform === process.platform) {
      arch = typeof osMod.arch === "function" ? osMod.arch() : process.arch;
    } else {
      arch = "unknown";
    }
  }

  let cpus = [];
  try {
    cpus = typeof osMod.cpus === "function" ? osMod.cpus() || [] : [];
  } catch {
    cpus = [];
  }

  const cpuCores = Array.isArray(cpus) && cpus.length > 0 ? cpus.length : 1;
  const cpuModel =
    Array.isArray(cpus) && cpus[0]?.model ? String(cpus[0].model).trim() : "unknown";

  let totalRamMib = 0;
  let freeRamMib = 0;
  try {
    const totalBytes = typeof osMod.totalmem === "function" ? Number(osMod.totalmem()) : 0;
    const freeBytes = typeof osMod.freemem === "function" ? Number(osMod.freemem()) : 0;
    totalRamMib = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.round(totalBytes / MIB) : 0;
    freeRamMib = Number.isFinite(freeBytes) && freeBytes > 0 ? Math.round(freeBytes / MIB) : 0;
  } catch {
    totalRamMib = 0;
    freeRamMib = 0;
  }

  const powerState = await probePowerState({ platform, execFn, fsImpl, timeoutMs: Math.min(timeoutMs, 2000) });

  // True when nvidia-smi or rocm-smi is installed but gave no GPU, so the reading may miss one.
  let gpuToolFailed = false;
  const buildResult = ({ accelerator, gpu_vendor, unified_memory, gpus }) => {
    const totalVramMib = gpus.reduce((sum, g) => sum + (g.total_vram_mib || 0), 0);
    const freeVramMib = gpus.reduce((sum, g) => sum + (g.free_vram_mib || 0), 0);
    const maxUtilPct =
      gpus.length > 0 ? Math.max(...gpus.map((g) => g.utilization_pct || 0)) : 0;
    const temps = gpus.map((g) => g.temperature_c).filter((t) => typeof t === "number" && Number.isFinite(t));
    const maxTempC = temps.length > 0 ? Math.max(...temps) : null;

    const result = {
      probed_at: new Date().toISOString(),
      platform,
      arch,
      cpu_model: cpuModel,
      cpu_cores: cpuCores,
      total_ram_mib: totalRamMib,
      free_ram_mib: freeRamMib,
      power_source: powerState.power_source,
      battery_percent: powerState.battery_percent,
      accelerator,
      gpu_vendor,
      gpu_count: gpus.length,
      gpus,
      unified_memory,
      total_vram_mib: totalVramMib,
      free_vram_mib: freeVramMib,
      gpu_utilization_pct: maxUtilPct,
      gpu_temp_c: maxTempC,
    };
    if (!hasCustomMock) {
      hardwareCache = { timestamp: Date.now(), value: result, gpuToolFailed };
    }
    return result;
  };

  if (platform === "darwin") {
    const apple = await probeDarwinUnifiedMemory(
      execFn,
      options.osMod ? cpuModel : "",
      arch,
      totalRamMib,
      freeRamMib,
      timeoutMs
    );
    if (apple) {
      const appleBrand = apple.gpus[0]?.name;
      const result = buildResult(apple);
      if (appleBrand && (!options.osMod || result.cpu_model === "unknown")) {
        result.cpu_model = appleBrand;
      }
      return result;
    }
  }

  // Probe NVIDIA via nvidia-smi (win32 / linux / external GPU)
  try {
    const nvidiaOut = await runExecCommand(
      execFn,
      "nvidia-smi",
      [
        "--query-gpu=name,memory.total,memory.free,utilization.gpu,temperature.gpu",
        "--format=csv,noheader,nounits",
      ],
      timeoutMs
    );
    const nvidiaGpus = parseNvidiaSmiCsv(nvidiaOut);
    if (nvidiaGpus.length > 0) {
      return buildResult({
        accelerator: "nvidia",
        gpu_vendor: "nvidia",
        unified_memory: false,
        gpus: nvidiaGpus,
      });
    }
    gpuToolFailed = true;
  } catch (err) {
    if (err?.code !== "ENOENT") gpuToolFailed = true;
  }

  // Probe AMD ROCm via rocm-smi (linux / win32)
  try {
    const rocmOut = await runExecCommand(
      execFn,
      "rocm-smi",
      ["--showmeminfo", "vram", "--showuse", "--showproductname", "--json"],
      timeoutMs
    );
    const amdGpus = parseRocmSmiOutput(rocmOut);
    if (amdGpus.length > 0) {
      return buildResult({
        accelerator: "amd",
        gpu_vendor: "amd",
        unified_memory: false,
        gpus: amdGpus,
      });
    }
    gpuToolFailed = true;
  } catch (err) {
    if (err?.code !== "ENOENT") gpuToolFailed = true;
  }

  return buildResult({
    accelerator: "cpu-only",
    gpu_vendor: "none",
    unified_memory: false,
    gpus: [],
  });
}

/**
 * Checks live hardware memory and GPU utilization headroom against Layer-1 thresholds (G6).
 *
 * @param {object} hardware
 * @param {object} config
 * @param {{ requiredVramMib?: number, maxGpuUtilPct?: number, serverAlreadyHot?: boolean, managedServerActive?: boolean, requireGpu?: boolean }} options
 * @returns {{ ok: boolean, reason?: string }}
 */
export function checkHardwareHeadroom(hardware, config = {}, options = {}) {
  const hasExplicitRequiredVram =
    typeof options.requiredVramMib === "number" &&
    Number.isFinite(options.requiredVramMib) &&
    options.requiredVramMib > 0;
  const minFreeMib = hasExplicitRequiredVram
    ? options.requiredVramMib
    : typeof config?.min_free_vram_mib === "number" && Number.isFinite(config.min_free_vram_mib)
      ? config.min_free_vram_mib
      : 4096;

  const maxGpuUtilPct =
    typeof options.maxGpuUtilPct === "number" && Number.isFinite(options.maxGpuUtilPct)
      ? options.maxGpuUtilPct
      : typeof config?.max_gpu_util_pct === "number" && Number.isFinite(config.max_gpu_util_pct)
        ? config.max_gpu_util_pct
        : 85;

  const maxGpuTempC =
    typeof options.maxGpuTempC === "number" && Number.isFinite(options.maxGpuTempC)
      ? options.maxGpuTempC
      : typeof config?.max_gpu_temp_c === "number" && Number.isFinite(config.max_gpu_temp_c)
        ? config.max_gpu_temp_c
        : 85;

  const minFreeRamMib =
    typeof config?.min_free_ram_mib === "number" && Number.isFinite(config.min_free_ram_mib)
      ? config.min_free_ram_mib
      : 2048;

  const managedServerActive = Boolean(options.managedServerActive);
  const serverAlreadyHot = Boolean(options.serverAlreadyHot || managedServerActive);
  const modelResident = Boolean(options.modelResident);
  const cpuOffload = Boolean(options.cpuOffload);
  const singleModelSwap = Boolean(options.singleModelSwap);

  if (!hardware || typeof hardware !== "object") {
    if (options.requireGpu) {
      return { ok: false, reason: "Hardware state unavailable while GPU is required." };
    }
    return { ok: true };
  }

  const gpuArray = Array.isArray(hardware.gpus) ? hardware.gpus : [];
  const rawGpuCount =
    hardware.gpu_count ??
    hardware.gpuCount ??
    hardware.gpu?.count ??
    (gpuArray.length > 0
      ? gpuArray.length
      : hardware.gpu?.vendor && hardware.gpu.vendor !== "none" && hardware.gpu.vendor !== "cpu-only"
        ? 1
        : 0);
  const accel = hardware.accelerator ?? hardware.gpu_vendor ?? hardware.gpu?.vendor ?? "cpu-only";

  const hasGpuOrUnified =
    (typeof rawGpuCount === "number" && rawGpuCount > 0) ||
    (typeof accel === "string" && accel !== "cpu-only" && accel !== "none");

  if (!hasGpuOrUnified) {
    if (options.requireGpu) {
      return {
        ok: false,
        reason: "No supported GPU or unified-memory accelerator detected (cpu-only host).",
      };
    }
    const freeRamMib = Number(hardware.free_ram_mib ?? hardware.freeRamMib ?? 0);
    if (
      !serverAlreadyHot &&
      minFreeMib > 0 &&
      Number.isFinite(freeRamMib) &&
      freeRamMib > 0 &&
      freeRamMib < minFreeMib
    ) {
      return {
        ok: false,
        reason: `Insufficient free system RAM on cpu-only host (${freeRamMib} MiB free, need >= ${minFreeMib} MiB).`,
      };
    }
    return { ok: true };
  }

  const summedGpuFree =
    gpuArray.length > 0
      ? gpuArray.reduce((sum, g) => sum + Number(g?.free_vram_mib ?? g?.freeVramMib ?? 0), 0)
      : 0;
  const maxGpuArrayUtil =
    gpuArray.length > 0
      ? Math.max(...gpuArray.map((g) => Number(g?.utilization_pct ?? g?.utilizationPct ?? 0)))
      : 0;

  const totalVramMib = Number(
    hardware.total_vram_mib ??
      hardware.totalVramMib ??
      hardware.gpu?.total_vram_mib ??
      (gpuArray.length > 0
        ? gpuArray.reduce((sum, g) => sum + Number(g?.total_vram_mib ?? g?.totalVramMib ?? 0), 0)
        : 0)
  );
  const freeVramMib = Number(
    hardware.free_vram_mib ??
      hardware.freeVramMib ??
      hardware.gpu?.free_vram_mib ??
      hardware.gpu?.freeVramMib ??
      summedGpuFree
  );
  const utilPct = Number(
    hardware.gpu_utilization_pct ??
      hardware.gpuUtilizationPct ??
      hardware.utilization_pct ??
      hardware.gpu?.utilization_pct ??
      hardware.gpu?.utilizationPct ??
      maxGpuArrayUtil
  );
  const gpuTempC = hardware.gpu_temp_c ?? hardware.gpuTempC ?? null;
  const freeRamMib = Number(hardware.free_ram_mib ?? hardware.freeRamMib ?? 0);
  const isUnifiedMemory = Boolean(hardware.unified_memory);

  if (maxGpuTempC > 0 && typeof gpuTempC === "number" && Number.isFinite(gpuTempC) && gpuTempC > maxGpuTempC) {
    return {
      ok: false,
      reason: `GPU temperature (${gpuTempC}°C) exceeds max_gpu_temp_c (${maxGpuTempC}°C).`,
    };
  }

  // Static per-model VRAM fit: skip models larger than total physical VRAM unless already resident or CPU-offloaded
  if (
    hasExplicitRequiredVram &&
    !modelResident &&
    !cpuOffload &&
    Number.isFinite(totalVramMib) &&
    totalVramMib > 0 &&
    minFreeMib > totalVramMib
  ) {
    return {
      ok: false,
      reason: `Model footprint (${minFreeMib} MiB) exceeds total GPU/unified memory (${totalVramMib} MiB).`,
    };
  }

  // Live VRAM headroom: allow swap when a managed single-model llama-server evicts the prior model.
  const skipVramFreeCheck = hasExplicitRequiredVram
    ? modelResident || (cpuOffload && serverAlreadyHot) || (singleModelSwap && managedServerActive)
    : serverAlreadyHot;
  if (!skipVramFreeCheck && minFreeMib > 0 && Number.isFinite(freeVramMib) && freeVramMib < minFreeMib) {
    return {
      ok: false,
      reason: `Insufficient free GPU/unified memory (${freeVramMib} MiB free, need >= ${minFreeMib} MiB).`,
    };
  }

  // Discrete-GPU system RAM floor prevents GGUF mmap swap freezes (skip on Apple Silicon unified_memory)
  if (!isUnifiedMemory && !serverAlreadyHot && minFreeRamMib > 0 && Number.isFinite(freeRamMib) && freeRamMib > 0 && freeRamMib < minFreeRamMib) {
    return {
      ok: false,
      reason: `Insufficient free system RAM on GPU host (${freeRamMib} MiB free, need >= ${minFreeRamMib} MiB).`,
    };
  }

  if (!managedServerActive && maxGpuUtilPct > 0 && Number.isFinite(utilPct) && utilPct > maxGpuUtilPct) {
    return {
      ok: false,
      reason: `GPU busy (${utilPct}% utilization exceeds max threshold ${maxGpuUtilPct}%).`,
    };
  }

  return { ok: true };
}
