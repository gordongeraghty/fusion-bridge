---
title: Design Decisions & Benchmark
description: Why Fusion Bridge keeps dependencies empty, avoids localhost HTTP proxies, and how it performs on an RTX 5070 Laptop GPU.
---

## Core design decisions

- **Zero runtime dependencies (`dependencies: {}`):** An MCP router reads workspace files and sits in front of API keys. Using only built-in Node.js 18+ modules eliminates transitive supply-chain risk.
- **Stdio MCP instead of a localhost HTTP proxy:** No open local port to bind, no DNS-rebinding surface, and clean child-process lifecycle per MCP host.
- **Verification over blind trust (`verification_needed: true`):** Small local models still invent symbols on complex changes, so every tool response instructs the host agent to verify cited paths and run tests.

## Reproducible RTX 5070 Laptop GPU benchmark

Measured locally on `Windows 11` (`NVIDIA GeForce RTX 5070 Laptop GPU`, `12,231 MiB` VRAM, `58°C`, `Intel Core Ultra 9 290HX Plus`) in `$0.00` `local-only` mode across `26` audit events (`22` local GPU calls packing `1.42 MiB` of workspace `file_paths` plus `4` cloud-egress attempts blocked by Layer 1):

| Backend & model | Tier / context | Calls | Effective prompt / completion tokens | Offloaded file bytes | Avg latency | Frontier saved (`$3/$15`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `ollama · gemma4:12b` | `fast · local` (`32K` ctx) | `12` | `192,988` / `5,174` (`198.2K`) | `733,098 bytes` | `29,176 ms` | `+$0.66` |
| `llama-server · gemma4-26b` | `fast · local` (`65K` ctx) | `6` | `136,367` / `182` (`136.5K`) | `511,633 bytes` | `34,724 ms` | `+$0.41` |
| `llama-server · qwen3.8-27b` | `deep · local` (`65K` ctx) | `4` | `54,509` / `159` (`54.7K`) | `218,028 bytes` | `25,602 ms` | `+$0.17` |
| `layer1-airlock` (cloud blocked) | `AIRLOCK_SECRET_DETECTED` | `4` | `0` (blocked pre-dispatch) | `22,632 bytes` | `0 ms` | `$0.00` (leak prevented) |

Session totals: `478.6K` tokens kept out of the host prompt (`98.8%` context avoided), `$0.00` spent vs `$1.23` Standard Frontier baseline (`$3 / $15` per 1M tokens; `$2.06` on Flagship `$5 / $25`; `$6.17` on Deep Reasoning `$15 / $75`), `29` Layer-1 redactions, and `4` airlock blocks.

### Single-pass vs. multi-turn agent session savings

| Workload scope | Local GPU spend | Standard (`$3/$15`) | Flagship (`$5/$25`) | Deep Reasoning (`$15/$75`) |
| :--- | :--- | :--- | :--- | :--- |
| Measured 11-minute audit (`1` pass) | `$0.00` | `$1.23` | `$2.06` | `$6.17` |
| `15`-turn coding session (`50%` cache replay, `8x` input) | `$0.00` | `$9.30` | `$15.49` | `$46.48` |
| `20`-day active month (`2` sessions/day = `40` sessions) | `$0.00` | `$371.82` | `$619.70` | `$1,859.09` |

## v2.5.0 routing and local model highlights

- **Zone T/U escalation scoring and `file_paths` ordering:** `gradeRequestDifficulty` runs `scoreZoneTUEscalation` (`untrusted_zone_u_clamp: [0.0, 0.45]`, `typescript_monorepo_bias: 0.35`) and `detectStaticTypingFromPaths` for `tier: "auto"`. `loadGuardedFilePaths` sorts `file_paths`-generated blocks by `displayPath` while preserving caller-supplied `content` order verbatim.
- **Uncapped default `free` / `local` output and runaway ceilings:** Calling `free` cloud or `local` models omits default `max_tokens` / `max_completion_tokens` / `maxOutputTokens` / `num_predict` caps (except Anthropic API calls, which always receive `max_tokens: 4096` when omitted) while enforcing `local_runaway_token_ceilings` (`16384` for `cascade-3`, `nemotron-labs-cascade-3`, `inkling-2`) and optional `config.json` `no_qwen`.
- **Verified X/Y/Z local model specialization & GPU 0 lease:** Supports `Gemma 4 26B-A4B` (`gemma4-26b` + `mmproj`), `Qwen4-35B-A3B` (`cache-ram = 0` mandatory on 32 GB RAM), and `Muse Glimmer 1.5 30B` (`IQ2_S` for 64K-128K or `IQ3_XXS` at 32K + `ubatch-size = 256` inside `~10.2 GiB` WDDM VRAM), alongside opt-in `magnitude` (`gpu0.lease.lock` + `drainMagnitudeVram`) and external `Niko1221/Strata v0.2.40`.
