import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/contracts/config_schema.mjs";
import {
  clearEndpointCache,
  detectCloudEnvKeys,
  probeLocalEndpoints,
} from "../src/discovery/endpoints.mjs";
import { checkHardwareHeadroom, probeHardware } from "../src/discovery/hardware.mjs";

const GIB = 1024 * 1024 * 1024;

function createMockOs({ platform, arch = "x64", cpuModel = "Mock CPU", cores = 8, totalGib = 32, freeGib = 16 }) {
  return {
    platform: () => platform,
    arch: () => arch,
    cpus: () => Array.from({ length: cores }, () => ({ model: cpuModel })),
    totalmem: () => totalGib * GIB,
    freemem: () => freeGib * GIB,
  };
}

test("hardware.mjs: probes Windows/Linux NVIDIA GPUs via mocked nvidia-smi", async () => {
  const hw = await probeHardware({
    platform: "win32",
    osMod: createMockOs({
      platform: "win32",
      arch: "x64",
      cpuModel: "AMD Ryzen 9",
      cores: 16,
      totalGib: 64,
      freeGib: 40,
    }),
    execImpl: async (cmd) => {
      if (cmd === "nvidia-smi") {
        return {
          stdout: "NVIDIA GeForce RTX 4090, 24564, 20100, 14\n",
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  assert.equal(hw.platform, "win32");
  assert.equal(hw.accelerator, "nvidia");
  assert.equal(hw.gpu_vendor, "nvidia");
  assert.equal(hw.gpu_count, 1);
  assert.equal(hw.unified_memory, false);
  assert.equal(hw.total_vram_mib, 24564);
  assert.equal(hw.free_vram_mib, 20100);
  assert.equal(hw.gpu_utilization_pct, 14);
  assert.equal(hw.cpu_cores, 16);
  assert.equal(hw.total_ram_mib, 65536);
});

test("hardware.mjs: probes macOS Apple Silicon unified memory via mocked sysctl", async () => {
  const hw = await probeHardware({
    platform: "darwin",
    osMod: createMockOs({
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M3 Max",
      cores: 14,
      totalGib: 64,
      freeGib: 20,
    }),
    execImpl: async (cmd, args) => {
      if (cmd === "sysctl" && args.includes("machdep.cpu.brand_string")) {
        return { stdout: "Apple M3 Max\n" };
      }
      if (cmd === "sysctl" && args.includes("hw.memsize")) {
        return { stdout: `${64 * GIB}\n` };
      }
      if (cmd === "vm_stat") {
        return {
          stdout: [
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
            "Pages free:                             1048576.",
            "Pages inactive:                         1048576.",
            "Pages speculative:                            0.",
          ].join("\n"),
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  assert.equal(hw.platform, "darwin");
  assert.equal(hw.accelerator, "apple-silicon");
  assert.equal(hw.gpu_vendor, "apple");
  assert.equal(hw.unified_memory, true);
  assert.equal(hw.gpu_count, 1);
  assert.equal(hw.total_vram_mib, 65536);
  assert.equal(hw.free_vram_mib, 32768);
});

test("hardware.mjs: probes Linux AMD ROCm GPUs when nvidia-smi is absent", async () => {
  const hw = await probeHardware({
    platform: "linux",
    osMod: createMockOs({
      platform: "linux",
      arch: "x64",
      cpuModel: "AMD EPYC",
      cores: 32,
      totalGib: 128,
      freeGib: 96,
    }),
    execImpl: async (cmd) => {
      if (cmd === "nvidia-smi") {
        const err = new Error("spawn nvidia-smi ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      if (cmd === "rocm-smi") {
        return {
          stdout: JSON.stringify({
            card0: {
              "Card series": "AMD Radeon RX 7900 XTX",
              "VRAM Total Memory (B)": String(24 * GIB),
              "VRAM Total Used Memory (B)": String(4 * GIB),
              "GPU use (%)": "22",
            },
          }),
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  assert.equal(hw.platform, "linux");
  assert.equal(hw.accelerator, "amd");
  assert.equal(hw.gpu_vendor, "amd");
  assert.equal(hw.gpu_count, 1);
  assert.equal(hw.total_vram_mib, 24576);
  assert.equal(hw.free_vram_mib, 20480);
  assert.equal(hw.gpu_utilization_pct, 22);
});

test("hardware.mjs: degrades gracefully to cpu-only across OSes when all GPU tools fail and checks headroom (G6)", async () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const hw = await probeHardware({
      platform,
      osMod: createMockOs({
        platform,
        arch: "x64",
        cpuModel: "Intel(R) Core(TM) i7",
        cores: 8,
        totalGib: 16,
        freeGib: 8,
      }),
      execImpl: async () => {
        throw new Error("GPU tool missing");
      },
    });

    assert.equal(hw.platform, platform);
    assert.equal(hw.accelerator, "cpu-only");
    assert.equal(hw.gpu_vendor, "none");
    assert.equal(hw.gpu_count, 0);
    assert.deepEqual(hw.gpus, []);
    assert.equal(hw.total_vram_mib, 0);
    assert.equal(hw.free_vram_mib, 0);

    // Sufficient system RAM on cpu-only passes unless requireGpu: true
    assert.equal(checkHardwareHeadroom(hw, DEFAULT_CONFIG).ok, true);
    assert.equal(checkHardwareHeadroom(hw, DEFAULT_CONFIG, { requireGpu: true }).ok, false);
  }

  // GPU VRAM & utilization headroom checks
  const healthyGpu = {
    accelerator: "nvidia",
    gpu_count: 1,
    free_vram_mib: 12000,
    gpu_utilization_pct: 30,
  };
  assert.equal(checkHardwareHeadroom(healthyGpu, DEFAULT_CONFIG).ok, true);

  const lowVramGpu = {
    accelerator: "nvidia",
    gpu_count: 1,
    free_vram_mib: 2048,
    gpu_utilization_pct: 20,
  };
  assert.equal(checkHardwareHeadroom(lowVramGpu, DEFAULT_CONFIG).ok, false);
  assert.equal(
    checkHardwareHeadroom(lowVramGpu, DEFAULT_CONFIG, { serverAlreadyHot: true }).ok,
    true
  );

  const busyGpu = {
    accelerator: "nvidia",
    gpu_count: 1,
    free_vram_mib: 16000,
    gpu_utilization_pct: 95,
  };
  assert.equal(
    checkHardwareHeadroom(busyGpu, DEFAULT_CONFIG, { serverAlreadyHot: true }).ok,
    false
  );
});

test("endpoints.mjs: discovers llama-server :8080, ollama :11434 (/api/tags + /api/show), lm-studio :1234, and vllm :8000", async () => {
  clearEndpointCache();

  const seenRedirects = [];
  const mockFetch = async (url, opts) => {
    seenRedirects.push(opts?.redirect);

    if (url === "http://127.0.0.1:8080/v1/models") {
      return new Response(
        JSON.stringify({
          data: [
            { id: "gemma4-26b", meta: { n_ctx_train: 65536 } },
            { id: "nomic-embed-text" },
          ],
        }),
        { status: 200 }
      );
    }

    if (url === "http://127.0.0.1:11434/api/tags") {
      return new Response(
        JSON.stringify({
          models: [
            { name: "qwen2.5-vl:7b" },
            { name: "qwen2.5-coder:14b" },
            { name: "mxbai-embed-large" },
          ],
        }),
        { status: 200 }
      );
    }

    if (url === "http://127.0.0.1:11434/api/show") {
      const body = JSON.parse(opts.body);
      if (body.model === "qwen2.5-vl:7b") {
        return new Response(
          JSON.stringify({
            capabilities: ["completion", "vision"],
            model_info: { "qwen2vl.context_length": 32768 },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          capabilities: ["completion", "tools"],
          model_info: { "qwen2.context_length": 131072 },
        }),
        { status: 200 }
      );
    }

    if (url === "http://127.0.0.1:1234/v1/models") {
      return new Response(
        JSON.stringify({
          data: [{ id: "deepseek-r1-distill-qwen-7b", context_length: 32768 }],
        }),
        { status: 200 }
      );
    }

    if (url === "http://127.0.0.1:8000/v1/models") {
      return new Response(
        JSON.stringify({
          data: [{ id: "Qwen/Qwen2.5-32B-Instruct", max_model_len: 65536 }],
        }),
        { status: 200 }
      );
    }

    throw new Error(`Unmocked URL: ${url}`);
  };

  const results = await probeLocalEndpoints(DEFAULT_CONFIG, {
    fetchImpl: mockFetch,
    useNegativeCache: false,
  });

  assert.equal(results.length, 4);
  assert.ok(seenRedirects.every((r) => r === "error"));

  const byId = Object.fromEntries(results.map((r) => [r.id, r]));

  assert.equal(byId["llama-server"].reachable, true);
  assert.deepEqual(byId["llama-server"].model_ids, ["gemma4-26b"]);

  assert.equal(byId.ollama.reachable, true);
  assert.deepEqual(byId.ollama.model_ids, ["qwen2.5-vl:7b", "qwen2.5-coder:14b"]);
  const vlModel = byId.ollama.models.find((m) => m.id === "qwen2.5-vl:7b");
  const coderModel = byId.ollama.models.find((m) => m.id === "qwen2.5-coder:14b");
  assert.equal(vlModel.vision, true);
  assert.deepEqual(vlModel.modalities, ["text", "image"]);
  assert.equal(coderModel.tools, true);
  assert.equal(coderModel.context_window, 131072);

  assert.equal(byId["lm-studio"].reachable, true);
  assert.deepEqual(byId["lm-studio"].model_ids, ["deepseek-r1-distill-qwen-7b"]);

  assert.equal(byId.vllm.reachable, true);
  assert.equal(byId.vllm.models[0].context_window, 65536);
});

test("endpoints.mjs: caches genuine connection failures but NEVER caches negative results on AbortError or aborted parentSignal (G9)", async () => {
  clearEndpointCache();

  const singleServerConfig = {
    local_backends: [
      {
        id: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        num_ctx: 65536,
      },
    ],
  };

  // 1. AbortError thrown by fetchImpl MUST NOT poison negative cache
  let abortFetchCalls = 0;
  const abortingFetch = async () => {
    abortFetchCalls += 1;
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    throw err;
  };

  const abortedProbe = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: abortingFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(abortFetchCalls, 1);
  assert.equal(abortedProbe[0].reachable, false);
  assert.equal(abortedProbe[0].aborted, true);

  let healthyCalls = 0;
  const healthyFetch = async () => {
    healthyCalls += 1;
    return new Response(JSON.stringify({ data: [{ id: "gemma4-26b" }] }), { status: 200 });
  };

  const afterAbortError = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: healthyFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(healthyCalls, 1, "Probe after AbortError must not be blocked by negative cache");
  assert.equal(afterAbortError[0].reachable, true);
  assert.deepEqual(afterAbortError[0].model_ids, ["gemma4-26b"]);

  // 2. Aborted parentSignal MUST NOT poison negative cache
  const parentCtrl = new AbortController();
  parentCtrl.abort();

  const preAbortedRes = await probeLocalEndpoints(singleServerConfig, {
    parentSignal: parentCtrl.signal,
    fetchImpl: healthyFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(preAbortedRes[0].reachable, false);
  assert.equal(preAbortedRes[0].aborted, true);

  const afterParentAbort = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: healthyFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(afterParentAbort[0].reachable, true);

  // 3. Genuine ECONNREFUSED DOES cache negative result until clearEndpointCache()
  let refusedCalls = 0;
  const refusedFetch = async () => {
    refusedCalls += 1;
    const err = new Error("connect ECONNREFUSED 127.0.0.1:8080");
    err.code = "ECONNREFUSED";
    throw err;
  };

  const firstRefused = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: refusedFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(firstRefused[0].reachable, false);
  assert.equal(firstRefused[0].cached, false);
  assert.equal(refusedCalls, 1);

  const secondRefused = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: healthyFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(secondRefused[0].reachable, false);
  assert.equal(secondRefused[0].cached, true);

  clearEndpointCache();
  const recovered = await probeLocalEndpoints(singleServerConfig, {
    fetchImpl: healthyFetch,
    useNegativeCache: true,
    includeStandardDefaults: false,
  });
  assert.equal(recovered[0].reachable, true);
});

test("endpoints.mjs: detectCloudEnvKeys returns boolean flags only without leaking values", () => {
  const secretValue = ["super", "secret", "value", "12345"].join("_");
  const env = {
    OPENAI_API_KEY: secretValue,
    ANTHROPIC_API_KEY: "   ",
    GEMINI_API_KEY: "",
    OPENROUTER_API_KEY: secretValue,
  };

  const detected = detectCloudEnvKeys(env);
  assert.deepEqual(detected, {
    OPENAI_API_KEY: true,
    ANTHROPIC_API_KEY: false,
    GEMINI_API_KEY: false,
    OPENROUTER_API_KEY: true,
    GROQ_API_KEY: false,
    NVIDIA_API_KEY: false,
    OPENCODE_API_KEY: false,
  });

  assert.ok(Object.values(detected).every((v) => typeof v === "boolean"));
  assert.ok(!JSON.stringify(detected).includes(secretValue));
});

test("Phase 2: probes cross-OS battery state, GPU temp, and enforces resident-aware VRAM + discrete RAM floor", async () => {
  // 1. Windows battery + 5-column nvidia-smi with temperature
  const winBatt = await probeHardware({
    platform: "win32",
    osMod: createMockOs({ platform: "win32", totalGib: 32, freeGib: 16 }),
    execImpl: async (cmd) => {
      if (cmd === "powershell.exe") {
        return { stdout: JSON.stringify({ BatteryStatus: 1, EstimatedChargeRemaining: 48 }) };
      }
      if (cmd === "nvidia-smi") {
        return { stdout: "NVIDIA RTX 4070 Laptop, 8192, 6000, 12, 88\n" };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(winBatt.power_source, "battery");
  assert.equal(winBatt.battery_percent, 48);
  assert.equal(winBatt.gpu_temp_c, 88);
  // Thermal throttle check
  assert.equal(checkHardwareHeadroom(winBatt, { ...DEFAULT_CONFIG, max_gpu_temp_c: 85 }).ok, false);
  assert.equal(checkHardwareHeadroom(winBatt, { ...DEFAULT_CONFIG, max_gpu_temp_c: 90 }).ok, true);

  // 2. macOS Apple Silicon battery + unified memory exempt from discrete free_ram_mib floor
  const macBatt = await probeHardware({
    platform: "darwin",
    osMod: createMockOs({ platform: "darwin", arch: "arm64", cpuModel: "Apple M3 Max", totalGib: 64, freeGib: 0.5 }),
    execImpl: async (cmd, args) => {
      if (cmd === "pmset") {
        return { stdout: "Now drawing from 'Battery Power'\n -InternalBattery-0\t72%; discharging;\n" };
      }
      if (cmd === "sysctl" && args.includes("machdep.cpu.brand_string")) return { stdout: "Apple M3 Max\n" };
      if (cmd === "sysctl" && args.includes("hw.memsize")) return { stdout: `${64 * GIB}\n` };
      if (cmd === "vm_stat") {
        return {
          stdout: "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1048576.\nPages inactive: 1048576.\nPages speculative: 0.\n",
        };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });
  assert.equal(macBatt.power_source, "battery");
  assert.equal(macBatt.battery_percent, 72);
  assert.equal(
    checkHardwareHeadroom(macBatt, { ...DEFAULT_CONFIG, min_free_ram_mib: 4096 }).ok,
    true
  );

  // 3. Discrete GPU low system RAM floor blocks, while resident-aware VRAM skips free check iff modelResident=true
  const discreteLowRam = {
    accelerator: "nvidia",
    gpu_count: 1,
    unified_memory: false,
    total_vram_mib: 8192,
    free_vram_mib: 2048,
    free_ram_mib: 1024,
    gpu_utilization_pct: 10,
  };
  assert.equal(
    checkHardwareHeadroom(discreteLowRam, { ...DEFAULT_CONFIG, min_free_ram_mib: 2048 }).ok,
    false
  );
  // Model larger than total_vram_mib always rejected even if serverAlreadyHot
  assert.equal(
    checkHardwareHeadroom(
      { ...discreteLowRam, free_ram_mib: 8192 },
      DEFAULT_CONFIG,
      { requiredVramMib: 16384, serverAlreadyHot: true }
    ).ok,
    false
  );
  // Model fits total VRAM and is already resident in VRAM -> passes despite low free_vram_mib
  assert.equal(
    checkHardwareHeadroom(
      { ...discreteLowRam, free_ram_mib: 8192 },
      DEFAULT_CONFIG,
      { requiredVramMib: 6000, modelResident: true, serverAlreadyHot: true }
    ).ok,
    true
  );
});

test("T01: resident/cpu-offload MoE model passes headroom on 12 GB GPU and llama-server meta.size maps to file_size_mib", async () => {
  const rtx5070Hot = {
    accelerator: "nvidia",
    gpu_count: 1,
    unified_memory: false,
    total_vram_mib: 12231,
    free_vram_mib: 1925,
    free_ram_mib: 16384,
    gpu_utilization_pct: 12,
  };

  assert.equal(
    checkHardwareHeadroom(rtx5070Hot, DEFAULT_CONFIG, {
      requiredVramMib: 16283,
      modelResident: true,
      serverAlreadyHot: true,
    }).ok,
    true
  );
  assert.equal(
    checkHardwareHeadroom(rtx5070Hot, DEFAULT_CONFIG, {
      requiredVramMib: 16283,
      cpuOffload: true,
      serverAlreadyHot: true,
    }).ok,
    true
  );

  // llama-server /v1/models meta.size must NOT become required vram_mib
  clearEndpointCache();
  const cfg = {
    local_backends: [
      {
        id: "llama-server",
        backend: "llama-server",
        base_url: "http://127.0.0.1:8080/v1",
        enabled: true,
        num_ctx: 65536,
      },
    ],
  };
  const eps = await probeLocalEndpoints(cfg, {
    includeStandardDefaults: false,
    useNegativeCache: false,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "gemma4-26b",
              status: { value: "loaded" },
              meta: { n_ctx_train: 65536, size: 16283 * 1024 * 1024 },
            },
          ],
        }),
        { status: 200 }
      ),
  });
  const model = eps[0].models[0];
  assert.equal(model.vram_mib, undefined);
  assert.equal(model.file_size_mib, 16283);
  assert.equal(model.resident_in_vram, true);
});

test("T02: llama-server vision capability requires real mmproj in llama_models_preset (no regex false positive)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-t02-"));
  try {
    const iniNoMmproj = path.join(dir, "no-mmproj.ini");
    fs.writeFileSync(
      iniNoMmproj,
      [
        "[*]",
        "flash-attn = on",
        "[gemma4-26b]",
        "model = C:/models/gemma4-26b.gguf",
        "cpu-moe = true",
      ].join("\n"),
      "utf8"
    );

    const mmprojPath = path.join(dir, "mmproj.gguf");
    fs.writeFileSync(mmprojPath, Buffer.from("gguf-stub"));
    const iniWithMmproj = path.join(dir, "with-mmproj.ini");
    fs.writeFileSync(
      iniWithMmproj,
      [
        "[gemma4-26b]",
        "model = C:/models/gemma4-26b.gguf",
        `mmproj = ${mmprojPath.replace(/\\/g, "/")}`,
        "cpu-moe = true",
      ].join("\n"),
      "utf8"
    );

    const mockFetch = async () =>
      new Response(
        JSON.stringify({ data: [{ id: "gemma4-26b", meta: { n_ctx_train: 65536 } }] }),
        { status: 200 }
      );

    clearEndpointCache();
    const withoutProj = await probeLocalEndpoints(
      {
        local_backends: [
          {
            id: "llama-server",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            enabled: true,
            num_ctx: 65536,
            llama_models_preset: iniNoMmproj,
          },
        ],
      },
      { includeStandardDefaults: false, useNegativeCache: false, fetchImpl: mockFetch }
    );
    assert.equal(withoutProj[0].models[0].vision, false);
    assert.equal(withoutProj[0].models[0].supports_vision, false);
    assert.deepEqual(withoutProj[0].models[0].modalities, ["text"]);
    assert.match(withoutProj[0].models[0].vision_note || "", /mmproj/i);
    assert.equal(withoutProj[0].models[0].cpu_offload, true);

    clearEndpointCache();
    const withProj = await probeLocalEndpoints(
      {
        local_backends: [
          {
            id: "llama-server",
            backend: "llama-server",
            base_url: "http://127.0.0.1:8080/v1",
            enabled: true,
            num_ctx: 65536,
            llama_models_preset: iniWithMmproj,
          },
        ],
      },
      { includeStandardDefaults: false, useNegativeCache: false, fetchImpl: mockFetch }
    );
    assert.equal(withProj[0].models[0].vision, true);
    assert.equal(withProj[0].models[0].supports_vision, true);
    assert.deepEqual(withProj[0].models[0].modalities, ["text", "image"]);
    assert.equal(withProj[0].models[0].vision_note, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
