import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { lintLlamaModelsPreset } from "../src/cli/doctor.mjs";
import { parseLlamaModelsPreset } from "../src/discovery/endpoints.mjs";
import { callLlm } from "../src/providers/llm_client.mjs";
import { buildLocalInferenceGuardParams } from "../src/providers/local_manager.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE_INI_PATH = path.join(REPO_ROOT, "examples", "llama-server", "llama-models.ini.example");

function makePresetFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-doctor-dec25-"));
  const filePath = path.join(dir, "llama-models.ini");
  fs.writeFileSync(filePath, content, "utf8");
  return { dir, filePath };
}

test("parseLlamaModelsPreset parses all Dec 25-26 INI keys and preserves chat_template_kwargs case", () => {
  const { dir, filePath } = makePresetFile(
    [
      "[*]",
      "flash-attn = on",
      "parallel = 1",
      "",
      "[custom-qwen4]",
      "model = Qwen4-35B-A3B-UD-IQ4_XS.gguf",
      "fit = off",
      "n-cpu-moe = 25",
      "override-tensor = per_layer_token_embd=CPU",
      "override-tensor = token_embd=CPU",
      "override-kv = tokenizer.ggml.add_bos_token=bool:false",
      "override-kv = general.architecture=str:qwen4",
      "no-repack = true",
      "load-mode = mmap",
      "lazy-mode = on",
      "cache-ram = 0",
      "ubatch-size = 512",
      "reasoning = on",
      "reasoning-budget = 2048",
      "reasoning-preserve = on",
      'chat-template-kwargs = {"PreserveCase": true, "Mode": "Fast"}',
      "",
    ].join("\n")
  );
  try {
    const parsed = parseLlamaModelsPreset(filePath);
    assert.ok(parsed);
    assert.deepEqual(parsed.global_raw_keys, ["flash-attn", "parallel"]);

    const sec = parsed.sections["custom-qwen4"];
    assert.ok(sec);
    assert.equal(sec.parallel, 1);
    assert.equal(sec.fit, "off");
    assert.equal(sec.n_cpu_moe, 25);
    assert.equal(sec.override_tensor, "per_layer_token_embd=CPU\ntoken_embd=CPU");
    assert.equal(
      sec.override_kv,
      "tokenizer.ggml.add_bos_token=bool:false\ngeneral.architecture=str:qwen4"
    );
    assert.equal(sec.no_repack, true);
    assert.equal(sec.load_mode, "mmap");
    assert.equal(sec.lazy_mode, "on");
    assert.equal(sec.cache_ram, 0);
    assert.equal(sec.ubatch_size, 512);
    assert.equal(sec.reasoning, "on");
    assert.equal(sec.reasoning_budget, 2048);
    assert.equal(sec.reasoning_preserve, "on");
    assert.equal(sec.chat_template_kwargs, '{"PreserveCase": true, "Mode": "Fast"}');
    assert.ok(sec.raw_keys.includes("override-tensor"));
    assert.ok(sec.raw_keys.includes("flash-attn"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lintLlamaModelsPreset covers all 11 Dec 25-26 rules (positive + clean negative cases)", () => {
  // 1. ERR_REMOVED_LLAMA_INI_KEY (all 5 keys, global-only [*], and deduplication)
  for (const key of ["mmap", "no-mmap", "mlock", "direct-io", "tensor-read-lazy"]) {
    const res = lintLlamaModelsPreset({
      global_raw_keys: [],
      sections: { m: { model: "x.gguf", raw_keys: [key] } },
    });
    assert.ok(
      res.errors.some((e) => e.code === "ERR_REMOVED_LLAMA_INI_KEY" && e.message.includes(`"${key}"`)),
      `Expected ERR_REMOVED_LLAMA_INI_KEY for ${key}`
    );
  }
  const globalOnlyRemoved = lintLlamaModelsPreset({
    global_raw_keys: ["mmap"],
    sections: {},
  });
  assert.equal(
    globalOnlyRemoved.errors.filter((e) => e.code === "ERR_REMOVED_LLAMA_INI_KEY").length,
    1
  );
  assert.equal(globalOnlyRemoved.errors[0].section, "*");

  const dedupRemoved = lintLlamaModelsPreset({
    global_raw_keys: ["mlock"],
    sections: {
      a: { model: "a.gguf", raw_keys: ["mlock"] },
      b: { model: "b.gguf", raw_keys: ["mlock"] },
    },
  });
  assert.equal(
    dedupRemoved.errors.filter((e) => e.code === "ERR_REMOVED_LLAMA_INI_KEY").length,
    1,
    "Removed key in [*] must be reported once, not duplicated per section"
  );

  // 2. WARN_DEPRECATED_TEMPLATE_KWARGS
  for (const kw of ['{"enable_thinking": false}', '{"preserve_reasoning": true}']) {
    const res = lintLlamaModelsPreset({
      sections: { m: { model: "x.gguf", chat_template_kwargs: kw } },
    });
    assert.ok(res.warnings.some((w) => w.code === "WARN_DEPRECATED_TEMPLATE_KWARGS"));
  }
  assert.equal(
    lintLlamaModelsPreset({
      sections: { m: { model: "x.gguf", reasoning: "off" } },
    }).warnings.filter((w) => w.code === "WARN_DEPRECATED_TEMPLATE_KWARGS").length,
    0
  );

  // 3. ERR_QWEN4_PARALLEL_SLOTS
  assert.ok(
    lintLlamaModelsPreset({
      sections: { "qwen4-35b-a3b": { model: "qwen4.gguf", parallel: 2 } },
    }).errors.some((e) => e.code === "ERR_QWEN4_PARALLEL_SLOTS")
  );
  assert.equal(
    lintLlamaModelsPreset({
      sections: { "qwen4-35b-a3b": { model: "qwen4.gguf", parallel: 1 } },
    }).errors.filter((e) => e.code === "ERR_QWEN4_PARALLEL_SLOTS").length,
    0
  );

  // 4. WARN_QWEN4_MMPROJ_MTP (qwen4 and qwen3.8)
  for (const secName of ["qwen4-35b-a3b", "qwen3.8-27b"]) {
    assert.ok(
      lintLlamaModelsPreset({
        sections: {
          [secName]: { model: `${secName}.gguf`, mmproj: "mmproj.gguf", spec_type: "draft-mtp" },
        },
      }).warnings.some((w) => w.code === "WARN_QWEN4_MMPROJ_MTP")
    );
    assert.equal(
      lintLlamaModelsPreset({
        sections: {
          [secName]: { model: `${secName}.gguf`, spec_type: "draft-mtp" },
        },
      }).warnings.filter((w) => w.code === "WARN_QWEN4_MMPROJ_MTP").length,
      0
    );
  }

  // 5. WARN_QWEN4_FIT_OVERRIDES_OT
  assert.ok(
    lintLlamaModelsPreset({
      sections: { m: { model: "qwen4.gguf", n_cpu_moe: 25 } },
    }).warnings.some((w) => w.code === "WARN_QWEN4_FIT_OVERRIDES_OT")
  );
  assert.ok(
    lintLlamaModelsPreset({
      sections: { m: { model: "qwen4.gguf", override_tensor: "token_embd=CPU" } },
    }).warnings.some((w) => w.code === "WARN_QWEN4_FIT_OVERRIDES_OT")
  );
  assert.equal(
    lintLlamaModelsPreset({
      sections: { m: { model: "qwen4.gguf", n_cpu_moe: 25, fit: "off" } },
    }).warnings.filter((w) => w.code === "WARN_QWEN4_FIT_OVERRIDES_OT").length,
    0
  );

  // 6. WARN_QWEN4_Q4KXL_32GB_PLE
  assert.ok(
    lintLlamaModelsPreset(
      { sections: { qwen4: { model: "Qwen4-35B-A3B-UD-Q4_K_XL.gguf" } } },
      { totalRamMib: 32768 }
    ).warnings.some((w) => w.code === "WARN_QWEN4_Q4KXL_32GB_PLE")
  );
  assert.equal(
    lintLlamaModelsPreset(
      { sections: { qwen4: { model: "Qwen4-35B-A3B-UD-Q4_K_XL.gguf" } } },
      { totalRamMib: 65536 }
    ).warnings.filter((w) => w.code === "WARN_QWEN4_Q4KXL_32GB_PLE").length,
    0
  );

  // 7. WARN_PLE_CACHE_RAM_STARVATION (missing / 8192 / -1 on qwen4 & nemochonk @ 32768; 0 clean)
  for (const name of ["qwen4-35b-a3b", "nemochonk-12b"]) {
    for (const cacheRam of [undefined, 8192, -1]) {
      assert.ok(
        lintLlamaModelsPreset(
          {
            sections: {
              [name]: {
                model: `${name}.gguf`,
                ...(cacheRam !== undefined ? { cache_ram: cacheRam } : {}),
              },
            },
          },
          { totalRamMib: 32768 }
        ).warnings.some((w) => w.code === "WARN_PLE_CACHE_RAM_STARVATION"),
        `Expected WARN_PLE_CACHE_RAM_STARVATION for ${name} cache_ram=${cacheRam}`
      );
    }
    assert.equal(
      lintLlamaModelsPreset(
        { sections: { [name]: { model: `${name}.gguf`, cache_ram: 0 } } },
        { totalRamMib: 32768 }
      ).warnings.filter((w) => w.code === "WARN_PLE_CACHE_RAM_STARVATION").length,
      0
    );
  }

  // 8. WARN_GLIMMER_4BIT_12GB_SPILL
  for (const quant of ["Q4_K_M", "IQ4_XS"]) {
    assert.ok(
      lintLlamaModelsPreset(
        { sections: { g: { model: `Muse-Glimmer-1.5-30B-${quant}.gguf` } } },
        { totalVramMib: 12288 }
      ).warnings.some((w) => w.code === "WARN_GLIMMER_4BIT_12GB_SPILL")
    );
    assert.equal(
      lintLlamaModelsPreset(
        { sections: { g: { model: `Muse-Glimmer-1.5-30B-${quant}.gguf` } } },
        { totalVramMib: 24576 }
      ).warnings.filter((w) => w.code === "WARN_GLIMMER_4BIT_12GB_SPILL").length,
      0
    );
  }
  for (const quant of ["IQ2_S", "IQ3_XXS"]) {
    assert.equal(
      lintLlamaModelsPreset(
        { sections: { g: { model: `Muse-Glimmer-1.5-30B-${quant}.gguf` } } },
        { totalVramMib: 12288 }
      ).warnings.filter((w) => w.code === "WARN_GLIMMER_4BIT_12GB_SPILL").length,
      0
    );
  }

  // 9. WARN_GLIMMER_IQ3XXS_WDDM_64K
  assert.ok(
    lintLlamaModelsPreset(
      { sections: { g: { model: "Muse-Glimmer-1.5-30B-IQ3_XXS.gguf", ctx_size: 65536, ubatch_size: 256 } } },
      { platform: "win32", totalVramMib: 12288 }
    ).warnings.some((w) => w.code === "WARN_GLIMMER_IQ3XXS_WDDM_64K")
  );
  assert.ok(
    lintLlamaModelsPreset(
      { sections: { g: { model: "Muse-Glimmer-1.5-30B-IQ3_XXS.gguf", ctx_size: 32768, ubatch_size: 512 } } },
      { platform: "win32", totalVramMib: 12288 }
    ).warnings.some((w) => w.code === "WARN_GLIMMER_IQ3XXS_WDDM_64K")
  );
  assert.equal(
    lintLlamaModelsPreset(
      { sections: { g: { model: "Muse-Glimmer-1.5-30B-IQ3_XXS.gguf", ctx_size: 32768, ubatch_size: 256 } } },
      { platform: "win32", totalVramMib: 12288 }
    ).warnings.filter((w) => w.code === "WARN_GLIMMER_IQ3XXS_WDDM_64K").length,
    0
  );
  assert.equal(
    lintLlamaModelsPreset(
      { sections: { g: { model: "Muse-Glimmer-1.5-30B-IQ2_S.gguf", ctx_size: 65536, ubatch_size: 512 } } },
      { platform: "win32", totalVramMib: 12288 }
    ).warnings.filter((w) => w.code === "WARN_GLIMMER_IQ3XXS_WDDM_64K").length,
    0
  );
  assert.equal(
    lintLlamaModelsPreset(
      { sections: { g: { model: "Muse-Glimmer-1.5-30B-IQ3_XXS.gguf", ctx_size: 65536, ubatch_size: 512 } } },
      { platform: "linux", totalVramMib: 12288 }
    ).warnings.filter((w) => w.code === "WARN_GLIMMER_IQ3XXS_WDDM_64K").length,
    0
  );

  // 10. ERR_CASCADE3_MISSING_BOS_OVERRIDE
  assert.ok(
    lintLlamaModelsPreset({
      sections: { c: { model: "cascade-3-IQ4_NL.gguf" } },
    }).errors.some((e) => e.code === "ERR_CASCADE3_MISSING_BOS_OVERRIDE")
  );
  assert.equal(
    lintLlamaModelsPreset({
      sections: {
        c: {
          model: "cascade-3-IQ4_NL.gguf",
          override_kv: "tokenizer.ggml.add_bos_token=bool:false",
        },
      },
    }).errors.filter((e) => e.code === "ERR_CASCADE3_MISSING_BOS_OVERRIDE").length,
    0
  );

  // 11. WARN_CASCADE3_REPACK_OR_KQUANT
  assert.ok(
    lintLlamaModelsPreset(
      { sections: { c: { model: "cascade-3-IQ4_NL.gguf" } } },
      { totalRamMib: 32768 }
    ).warnings.some((w) => w.code === "WARN_CASCADE3_REPACK_OR_KQUANT")
  );
  assert.ok(
    lintLlamaModelsPreset(
      { sections: { c: { model: "cascade-3-Q4_K_M.gguf", no_repack: true } } },
      { totalRamMib: 65536 }
    ).warnings.some((w) => w.code === "WARN_CASCADE3_REPACK_OR_KQUANT")
  );
  assert.equal(
    lintLlamaModelsPreset(
      {
        sections: {
          c: {
            model: "cascade-3-IQ4_NL.gguf",
            no_repack: true,
            override_kv: "tokenizer.ggml.add_bos_token=bool:false",
          },
        },
      },
      { totalRamMib: 32768 }
    ).warnings.filter((w) => w.code === "WARN_CASCADE3_REPACK_OR_KQUANT").length,
    0
  );
});

test("examples/llama-server/llama-models.ini.example passes win32 lint cleanly with zero personal paths", () => {
  const raw = fs.readFileSync(EXAMPLE_INI_PATH, "utf8");
  assert.ok(!/[A-Za-z]:\\Users\\/i.test(raw), "Example INI must not contain personal Windows user paths");
  assert.ok(!/My Drive/i.test(raw), "Example INI must not contain Google Drive paths");

  const parsed = parseLlamaModelsPreset(EXAMPLE_INI_PATH);
  assert.ok(parsed);
  const lint = lintLlamaModelsPreset(parsed, {
    platform: "win32",
    totalRamMib: 32768,
    totalVramMib: 12288,
  });
  assert.equal(lint.errors.length, 0, `Unexpected lint errors: ${JSON.stringify(lint.errors)}`);
  assert.equal(lint.warnings.length, 0, `Unexpected lint warnings: ${JSON.stringify(lint.warnings)}`);
});

test("buildLocalInferenceGuardParams emits family-specific guards for llama-server and strata", () => {
  for (const model of ["nemochonk-12b", "mistral-5-nano"]) {
    assert.deepEqual(
      buildLocalInferenceGuardParams({ backend: "llama-server", model, tier: "deep" }),
      { chat_template_kwargs: { preserve_thinking: true } }
    );
  }

  for (const model of ["cascade-3-IQ4_NL", "nemotron-h-8b"]) {
    assert.deepEqual(
      buildLocalInferenceGuardParams({ backend: "llama-server", model, tier: "deep" }),
      { chat_template_kwargs: { enable_thinking: true, truncate_history_thinking: true } }
    );
    assert.deepEqual(
      buildLocalInferenceGuardParams({
        backend: "llama-server",
        model,
        tier: "deep",
        disableThinking: true,
      }),
      { chat_template_kwargs: { enable_thinking: false, truncate_history_thinking: true } }
    );
  }

  const gemmaFast = buildLocalInferenceGuardParams({
    backend: "llama-server",
    model: "gemma4-26b",
    tier: "fast",
  });
  assert.equal(gemmaFast.enable_thinking, false);
  assert.equal(gemmaFast.chat_template_kwargs.enable_thinking, false);

  for (const model of ["qwen4-35b-a3b", "thinkingcap-qwen4-35b-a3b", "muse-glimmer-30b"]) {
    assert.equal(
      buildLocalInferenceGuardParams({ backend: "llama-server", model, tier: "deep" }).reasoning_effort,
      "low"
    );
    assert.equal(
      buildLocalInferenceGuardParams({
        backend: "llama-server",
        model,
        tier: "deep",
        reasoningEffort: "medium",
      }).reasoning_effort,
      "medium"
    );
    assert.equal(
      buildLocalInferenceGuardParams({
        backend: "llama-server",
        model,
        tier: "deep",
        reasoningEffort: "high",
      }).reasoning_effort,
      "high"
    );
  }

  const strataGuard = buildLocalInferenceGuardParams({
    backend: "strata",
    model: "qwen4-35b-a3b",
    tier: "deep",
    reasoningEffort: "high",
  });
  assert.equal(strataGuard.reasoning_effort, "high");
  assert.equal(strataGuard.chat_template_kwargs.enable_thinking, false);
});

test("wire-level callLlm caps cascade-3 and inkling-2 max_tokens at 16384 while gemma4-26b stays uncapped", async () => {
  const capturedPayloads = {};
  const mockSafeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedPayloads[body.model] = body;
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        model: body.model,
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      }),
    };
  };

  for (const model of ["cascade-3-IQ4_NL", "inkling-2-8b", "gemma4-26b"]) {
    await callLlm(
      {
        provider: "llama-server",
        backend: "llama-server",
        baseUrl: "http://127.0.0.1:8080/v1",
        model,
        locality: "local",
        costTier: "free",
        tier: "fast",
        systemPrompt: "sys",
        userPrompt: "usr",
      },
      { safeFetch: mockSafeFetch }
    );
  }

  assert.equal(capturedPayloads["cascade-3-IQ4_NL"].max_tokens, 16384);
  assert.equal(capturedPayloads["inkling-2-8b"].max_tokens, 16384);
  assert.equal(capturedPayloads["gemma4-26b"].max_tokens, undefined);
});
