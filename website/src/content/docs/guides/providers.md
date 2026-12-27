---
title: Provider Cookbook
description: Connect llama-server Router Mode, Ollama, LM Studio, vLLM, opt-in cloud keys, and external compute adapters.
---

Fusion Bridge auto-discovers standard loopback inference servers and optional cloud API keys without vendor lock-in.

## Hardware sizing for local models

Most thin-and-light laptops lack the memory bandwidth or VRAM to run 12B+ coding models locally. Use this sizing guide before pulling large weights:

| Local hardware | Practical model size | Recommended preset |
| :--- | :--- | :--- |
| Apple Silicon `16 GB+` unified memory or `8 to 12 GB+` discrete VRAM | `7B to 14B` fast offload (`gemma4:12b`); `26B to 27B` with `12 GB+` VRAM / `32 GB+` RAM | `local-only` (`max_cost_usd: 0.0`) |
| `8 GB` VRAM or `16 GB` system RAM | `4B to 8B` quantized models for log summaries and boilerplate | `local-only` or `budget-hybrid` (`max_cost_usd: 0.5`) |
| No local GPU / `8 GB` RAM laptop | Skip CPU-only local models | `cloud-multi-model` (`max_cost_usd: 2.0`) |

## Local inference servers ($0.00)

| Backend | Default URL | Notes |
| :--- | :--- | :--- |
| `llama-server` | `http://127.0.0.1:8080/v1` | Supports single-model and Router Mode (`--models-preset`) |
| Ollama | `http://127.0.0.1:11434` | Queries `/api/tags`, `/api/show`, and `/api/ps` |
| LM Studio | `http://127.0.0.1:1234/v1` | OpenAI-compatible local server |
| vLLM | `http://127.0.0.1:8000/v1` | OpenAI-compatible local GPU server |
| `magnitude` *(opt-in)* | `http://127.0.0.1:10100/inference/v1` | `@magnitudedev/cli@0.3.53` (`enabled: false` by default, `30,000`-token cap, `gpu0.lease.lock`) |

`llama-server` and Ollama are used as soon as they are running. LM Studio and vLLM show up in `fusion_status`, but no work goes to them until you add them. Start the server and run `fusion-bridge init`, or run `fusion-bridge services enable lm-studio` or `fusion-bridge services enable vllm`.

**Community-reported server:** [colibri](https://github.com/JustVugg/colibri) (Apache-2.0) is community-reported and not tested by this project. Its documented OpenAI-compatible address is `http://127.0.0.1:8000/v1`. Because Fusion Bridge already probes that address for vLLM, `colibri` will probably show up as `vllm`. Keep it bound to `127.0.0.1`, never `0.0.0.0`. Each model keeps its own licence.

### Opt-in local MoE servers (`magnitude` and `Strata`)

- **`magnitude` (`@magnitudedev/cli@0.3.53`, PR #46):** Opt-in local backend (`enabled: false` by default) listening on `http://127.0.0.1:10100/inference/v1` (health check `http://127.0.0.1:10100/health`). Fusion Bridge enforces a `30,000`-token input cap (`max_input_tokens: 30000`) and coordinates GPU 0 access with `gpu0.lease.lock` (`lease_guard` enabled by default). Before releasing GPU 0 back to `llama-server`, `drainMagnitudeVram` runs `magnitude models stop` and polls free VRAM to mitigate VRAM retention (`#578`). Targets `qwen4-35b-a3b` `EQ1-EQ4` (upstream Magnitude fixes `#704`, `#828`, `#811`). Enable explicitly with `fusion-bridge services enable magnitude`. You must start the Magnitude server yourself. Fusion Bridge does not start it, even though the entry says `auto_manage: true`. After each call it runs `magnitude models stop` to free GPU memory, unless you set `lease_guard: false`. If `magnitude` is not on your `PATH`, set `magnitude_exe`.
- **`Niko1221/Strata v0.2.40` (MIT, zero vendoring):** Opt-in external OpenAI-compatible MoE server exposed on standard loopback `http://127.0.0.1:8080/v1` (replaces `llama-server` on `:8080` when you launch it yourself; Fusion Bridge bundles zero Strata binaries). Measured at `136-147 tok/s` decode and `4,608-4,850 tok/s` prefill on `Qwen4-35B-A3B UD-IQ4_XS`. Requires `>= 16.25 GiB` free host RAM at launch, mandatory `STRATA_NO_AUTO_UPDATE=1` and `STRATA_UPDATE_CHECK=0` (`Strata#544`), and Hyper-V/VBS IOMMU awareness on Windows (`microsoft/WSL#40732`).

### Verified hardware-tier local model guide

Require `ggml-org/llama.cpp` `b13580+` (`PR #35153` Muse Glimmer 1.5 vision, `PR #35854` `load-mode` / `lazy-mode`). In `llama-models.ini`, use native `reasoning`, `reasoning-budget`, and `reasoning-preserve` instead of deprecated INI `chat-template-kwargs`, and never use removed keys (`mmap`, `no-mmap`, `mlock`, `direct-io`, `tensor-read-lazy`).

- **12 GB RTX 5070 Laptop (`sm_120`, 128-bit bus `384-512 GB/s`, `~10.2 GiB` WDDM usable VRAM) + 32 GB DDR5:**
  - **Tier X (`Gemma 4 26B-A4B`):** `gemma4-26b` + `mmproj` for fast vision/OCR (`47/47`) and `no_qwen` repos. Never add `spec-type = draft-mtp` while `mmproj` is set, and never set `swa-full = true`.
  - **Tier Y (`Qwen4-35B-A3B` / `ThinkingCap-Qwen4-35B-A3B` / `GSQ-RCO IQ3_XXS`):** Set `cache-ram = 0` (mandatory on 32 GB RAM so the OS page cache keeps the `11.52 GB` lazy-mmap PLE shard hot), `parallel = 1`, `fit = off`, and omit `mmproj`. Never use `24.7 GB` `UD-Q4_K_XL`; disqualified in `no_qwen` repos.
  - **Tier Z (`Muse Glimmer 1.5 30B`):** Use `GSQ-RCO IQ2_S` (`8.49 GiB` GPU) for `64K-128K` context with 0% WDDM spill, or `GSQ-RCO IQ3_XXS` (`9.26 GiB` GPU) capped at `ctx-size = 32768` + `ubatch-size = 256`. Never load 4-bit `14.6 GiB`, skip `DFlash-2` (`#35393`), and use `ngram-mod` on Markdown `fusion_critique` runs only (`#33299`).
- **16 GB Surface Pro Windows 11 ARM64 Snapdragon:**
  - Use the `llama.cpp` prebuilt Adreno **OpenCL** backend (`adreno-opencl-kernels.dll`, `-ngl 99 -fa on`) with `Gemma 4 E4B` (`2.2-2.5 GB`) or `Ornith-1.5-9B` (`Q4_0`, MIT).
  - Do **not** run `magnitude --device vulkan` on Snapdragon Adreno until `magnitudedev/magnitude#688` is resolved.

### `llama-server` Router Mode

To run a fast daily model and a deep coding or critique model behind one `llama-server` process, copy `examples/llama-server/llama-models.ini.example` to `~/.config/fusion-bridge/llama-models.ini` and set your GGUF paths. To let Fusion Bridge start and stop `llama-server` for you, edit the `llama-server` entry under `local_backends` in `config.json`. Set `auto_manage: true` and set `llama_models_preset` to the full path of the file. The path is empty by default and `~` is not expanded.

From v2.4.0, sessions that share a config folder also share a startup lock (`llama-server-<port>.lock` in that folder), so sessions that start together use one `llama-server` per port. If one session is already starting the server, the others wait for it and then use it. A lock left by a crashed session is recovered automatically.

### Ollama

1. Start Ollama locally (`ollama serve`).
2. Pull a fast model and a deeper critique model (for example `ollama pull gemma4:12b`).
3. Run `npx -y fusion-bridge@latest status --json` to confirm models appear under `local_endpoints`.

## Cloud providers (opt-in only)

Fusion Bridge checks environment variable presence (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `NVIDIA_API_KEY`, `OPENCODE_API_KEY`) without ever copying key values into `config.json`. Cloud calls stay blocked in `local-only` mode (`max_cost_usd: 0.0`). To allow cloud calls, run `npx -y fusion-bridge@latest init` and choose `budget-hybrid` or `cloud-multi-model`. The first run switches on OpenAI, Anthropic, and Gemini when their keys are set. If your `config.json` already lists a provider as `enabled: false`, `init` leaves it off, so also run `npx -y fusion-bridge@latest services enable openai` (or `anthropic` or `gemini`). For the others, run `npx -y fusion-bridge@latest services enable openrouter-free --allow-cloud`, or use `groq-free` or `nvidia-nim`. `OPENCODE_API_KEY` is only reported as present or missing. No built-in service uses it.

### BYOK data-retention and ZDR policies

BYOK means "bring your own key". ZDR means "zero data retention": the provider does not store your prompts.

- **Private work** (`internal`, the default) can use providers marked `no_training` or `zdr`. A paid provider with no mark is treated as `no_training`, so mark each one.
- **Public work** (`public`) can also use free tiers that train on or log prompts.
- **Detected secrets, `confidential`, and `local_only` work** never goes to any cloud provider.

Classify each BYOK provider in `~/.config/fusion-bridge/config.json` so non-training or ZDR providers can handle `internal` workspace requests while training/logging free tiers stay locked to `public` requests:

| Provider tier | `data_retention` | Wire / access rule |
| :--- | :--- | :--- |
| Groq Cloud | `"no_training"`, or `"zdr"` after you switch on ZDR in the Groq Console | `public_only: false`; no training; Fusion Bridge cannot check the Console setting |
| OpenRouter | `"no_training"` or `"zdr"` | `public_only: false`; sends `data_collection: "deny"` (+ `zdr: true`) |
| Gemini free tier | `"trains_or_logs"` | `public_only: true` |
| NVIDIA NIM trial | `"trains_or_logs"` | `public_only: true` |
| Paid commercial APIs | `"no_training"` or `"zdr"` | `public_only: false` |

`fusion-bridge services enable` always limits free providers to public work (`public_only: true`). To use one for private work, set `data_retention` and `public_only: false` in `config.json`, after you check the provider's terms. For example:

```json
{
  "privacy_mode": "hybrid",
  "cloud_spend_opt_in": false,
  "max_cost_usd": 0.0,
  "cloud_providers": {
    "groq": {
      "enabled": true,
      "base_url": "https://api.groq.com/openai/v1",
      "model": "openai/gpt-oss-20b",
      "api_key_env": "GROQ_API_KEY",
      "cost_tier": "free",
      "data_retention": "no_training",
      "public_only": false
    }
  }
}
```

Even with `data_retention: "zdr"`, Layer-1 gates keep `confidential`, `local_only`, detected secrets, and uninspected images off all cloud providers.

## External compute adapters (`fusion_dispatch`)

For Colab, Kaggle, Modal, RunPod, Slurm, or your own scripts, add a CLI or HTTP adapter under `adapters` in `config.json` and set `allow_adapters: true`. See the [Compute Adapters guide](/fusion-bridge/guides/compute-adapters/).
