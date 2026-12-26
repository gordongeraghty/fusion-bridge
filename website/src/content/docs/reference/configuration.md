---
title: Configuration Schema
description: Full config.json schema_version 1 reference, starter presets, battery/VRAM guards, and environment overrides.
---

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`).

## Starter presets

| Preset | `privacy_mode` | `cloud_spend_opt_in` | `max_cost_usd` | `allow_adapters` |
| :--- | :--- | :--- | :--- | :--- |
| `local-only` (default) | `"local-only"` | `false` | `0.0` | `false` |
| `budget-hybrid` | `"hybrid"` | `true` | `0.5` | `false` |
| `cloud-multi-model` | `"cloud"` | `true` | `2.0` | `false` |
| `research-multicloud` | `"hybrid"` | `true` | `5.0` | `true` |

## Default cloud models

Cloud providers are off until you enable them. When you do, these models are used unless you set `model` or `frontier_model` for the provider. Prices are USD per million input / output tokens on the vendors' standard tier, checked on 2026-12-24.

| Provider | `model` | `frontier_model` |
| :--- | :--- | :--- |
| `openai` | `gpt-6-luna` ($0.10 / $0.50) | `gpt-6.2-sol` ($2 / $10) |
| `anthropic` | `claude-haiku-5-5` ($0.10 / $0.50) | `claude-sonnet-5-6` ($2 / $10) |
| `gemini` | `gemini-3.5-flash-lite` ($0.30 / $2.50) | `gemini-3.8-flash` ($0.75 / $3.75, then $1.50 / $7.50 from 2027-01-01) |

OpenAI charges more for prompts over 272,000 tokens. `claude-haiku-5-5` costs more above 100,000 tokens, so routing skips it for larger prompts. A saved config that still names `claude-3-5-haiku-latest`, `claude-sonnet-4-20250514`, `gemini-2.5-flash` or `gemini-2.5-pro` is routed to the replacement in this table. A saved `gpt-4.1` or `gpt-4.1-mini` is routed to `gpt-6-luna`.

## Example `config.json`

```json
{
  "schema_version": 1,
  "active_preset": "local-only",
  "privacy_mode": "local-only",
  "cloud_spend_opt_in": false,
  "max_cost_usd": 0.0,
  "allow_adapters": false,
  "max_escalations": 2,
  "min_free_vram_mib": 4096,
  "max_gpu_util_pct": 85
}
```

See `examples/fusion-bridge.env.example` for legacy environment-file mapping and `examples/mcp_config.example.json` for host `npx` setup.

## Routing policy

The cache-aware routing policy redirects retired model names set under `cloud_providers` and skips `claude-haiku-5-5` above an estimated `100,000` input tokens. The redirects include `gemini-4-argon` to `gemini-4-neon`; `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, and `gpt-4.1-mini` to `gpt-6-luna`; and `claude-opus-4-5` and `claude-opus-4-5-20251101` to `claude-opus-5-5`. A name must match in full, ignoring case, so other variants such as `gpt-4.1-nano` or `gpt-4o-2024-08-06` are not redirected. The policy is built into the package and is not a `config.json` setting. `config/routing_policy.v1.json` is a readable copy of it, so editing that file changes nothing.

- **Uncapped default `free` / `local` output policy (`PR #50`):** When `max_tokens` is omitted by the caller, Fusion Bridge sends no default `max_tokens`, `max_completion_tokens`, `maxOutputTokens`, or `num_predict` limit to `free` cloud or `local` endpoints, except for Anthropic API calls (which always require `max_tokens` and receive `4096` when omitted) and models matching `local_runaway_token_ceilings` (`16384` tokens for `cascade-3`, `nemotron-labs-cascade-3`, and `inkling-2`). Paid cloud routes keep `4096` (`16000` for deep/frontier `gpt-6-luna` and `gpt-6.2-sol`), and `timeout_ms` applies everywhere.
- **`v2.5.0` cascade routing and repo policy:**
  - `scoreZoneTUEscalation` applies trust-zone log-odds scoring (`untrusted_zone_u_clamp: [0.0, 0.45]`, `typescript_monorepo_bias: 0.35`) inside `gradeRequestDifficulty` for `tier: "auto"`.
  - `no_qwen`: optional top-level boolean supported and validated in `config.json` to exclude Qwen models.

## `llama-server` slot and KV cache options

These optional keys go on a `local_backends[]` entry and need a release newer than v2.4.1. Earlier versions ignore them. They only affect a `llama-server` process that Fusion Bridge starts itself, so the entry needs `auto_manage: true`, a `llama_models_preset` file that exists, and a `fast_model` or `deep_model`. If a server is already running at `base_url`, Fusion Bridge uses it as it is. When no key is set, the launch arguments do not change.

```json
{
  "schema_version": 1,
  "local_backends": [
    {
      "id": "llama-server",
      "backend": "llama-server",
      "base_url": "http://127.0.0.1:8080/v1",
      "auto_manage": true,
      "llama_models_preset": "/path/to/llama-models.ini",
      "fast_model": "gemma4-26b",
      "deep_model": "qwen3.8-27b",
      "slot_prompt_similarity": 0.005,
      "no_kv_unified": true
    }
  ]
}
```

`fast_model` and `deep_model` must match section names in the preset file; these two match `examples/llama-server/llama-models.ini.example`. A `local_backends` array replaces the default list, so keep your `ollama` entry in it if you use Ollama.

| Key | Type | Effect |
| :--- | :--- | :--- |
| `slot_prompt_similarity` | number, `0` to `1` | Sets `--slot-prompt-similarity`. A low value above `0` lets large diffs reuse a cached prefix. `0` turns slot matching off. |
| `no_kv_unified` | boolean | `true` adds `--no-kv-unified` and overrides `kv_unified`. Use it for Gemma 4 with several slots, where a shared KV buffer has been linked to end-of-sequence loops. |
| `kv_unified` | boolean | `true` adds `--kv-unified`. `false` stops `parallel` from adding it, but only `no_kv_unified: true` forces separate buffers. |
| `cache_ram_mib` | number, `0` or more, or `-1` | Sets `--cache-ram` in MiB, but only when `parallel` is `2` or more. `-1` means no limit. `0` adds no flag, so the `llama-server` default cache still applies. |
| `parallel` | positive integer, or `-1` | Sets `--parallel`, but only when it is `2` or more and `cache_ram_mib` is set and not `0`. The pair also adds `--cache-idle-slots` and, unless `kv_unified` is `false` or `no_kv_unified` is `true`, `--kv-unified`. `-1` and `1` add no flag, so `llama-server` or your preset file picks the slot count. |
| `hybrid_checkpoints` | boolean | `true` turns on the checkpoint and KV cache flags with their defaults. |
| `ctx_checkpoints` | integer, `0` or more | Sets `--ctx-checkpoints` (default `16`). `0` turns checkpoints off. |
| `checkpoint_min_step` | integer, `0` or more | Sets `--checkpoint-min-step` (default `1024`). `0` means no minimum spacing. |
| `kv_quant_k`, `kv_quant_v` | string | Set `-ctk` and `-ctv` (default `q8_0`). The two must match unless `cpu_only` is `true`. |
| `cpu_only` | boolean | `true` runs with `-ngl 0` instead of `-fa on`. |
| `spec_type` | string | Sets `--spec-type` when not `"none"`. Allowed values: `none`, `draft-mtp`, `ngram-mod`, `draft-dflash`, `draft-dflash2`. |
| `model_draft` | string | Non-empty draft model path passed as `--model-draft`. |
| `spec_draft_n_max` | integer, `1` to `16` | Sets `--spec-draft-n-max`. |
| `spec_draft_p_min` | number, `0` to `1` | Sets `--spec-draft-p-min`. |
| `moe_cache_fit` | boolean | `true` passes `--moe-cache-fit` to `llama-server`. |

Setting any slot or KV cache key other than `parallel` or `cpu_only` also adds the KV cache and checkpoint flags at their defaults (`spec_type`, `model_draft`, `spec_draft_n_max`, `spec_draft_p_min`, and `moe_cache_fit` append their own flags directly without forcing KV-cache flags). `parallel` and `cpu_only` do nothing on their own, and neither does `false` for `hybrid_checkpoints` or `no_kv_unified`. On an enabled entry with `auto_manage: true` that Fusion Bridge starts as `llama-server`, an invalid value or a `kv_quant_k` and `kv_quant_v` mismatch is a configuration error that stops Fusion Bridge from starting. That covers `backend` set to `llama-server` or `llamacpp`, and any other `backend` except `ollama` when `base_url` is a loopback address on port `8080` or `9931`. On other entries, invalid values are ignored.

When the opt-in `magnitude` backend is enabled (with `lease_guard` not set to `false`), Fusion Bridge coordinates managed `llama-server` starts and Magnitude runs with a `gpu0.lease.lock` file in the config folder. Without Magnitude enabled, `llama-server` starts do not take this lock. The lock coordinates only processes managed by Fusion Bridge and cannot stop a server started by another program.

## Laptop and VRAM guards

- `on_battery_policy`: `"allow" | "fast_only" | "prefer_cloud" | "block_local"`.
- `max_gpu_temp_c` and `battery_idle_stop_ms`: thermal cap and shorter idle auto-stop on battery.
- `min_free_ram_mib` and `vram_mib`: discrete-GPU system RAM floor and per-model VRAM fit.

## BYOK data-retention and ZDR controls

- Cloud backend `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`) and `enforce_zdr` (`boolean`): free providers default fail-closed to `public_only: true` until you declare `"no_training"` or `"zdr"`. `data_retention: "trains_or_logs"` cannot set `public_only: false`. On OpenRouter (`openrouter.ai`), `data_retention: "zdr"` auto-enables `enforce_zdr: true` and sends `provider: { zdr: true, data_collection: "deny" }` on the wire; `data_retention: "no_training"` sends `provider: { data_collection: "deny" }`. `confidential`, `local_only`, detected secrets, and uninspected images stay blocked on all cloud backends.

## Service bricks and optional `roles` (`schema_version: 1`)

- Manage bricks via `fusion-bridge services list|enable|disable` with billing isolation (`airgapped`, `free_logged`, `commercial_zdr`).
- Free cloud bricks (`openrouter-free`, `groq-free`, `nvidia-nim`) are locked to `public_only: true` and keep `max_cost_usd: 0.0` when no paid provider is active.
- Enabling a free cloud brick over an existing entry whose model is not marked free is refused. Disabling a brick changes only `enabled` in its entry; the $0.00 spend lock still applies when no paid provider is left.
- Optional `roles` (`fast`, `deep`, `critique`, `fallback`) promote eligible candidates only after Layer-1 airlock, budget, secret, and VRAM gates pass.

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override directory containing `config.json` and `ledger.jsonl` |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` file for fallback discovery |
| `FUSION_OFFLINE` | Set to `1` to disable non-loopback network calls and update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML path served for `ui://fusion-bridge/dashboard.html` |
