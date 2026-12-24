# Configuration reference

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`, which resolves to `%USERPROFILE%\.config\fusion-bridge\config.json` on Windows) unless you override it.

## Starter presets

| Preset | `privacy_mode` | `max_cost_usd` | Behavior |
| :--- | :--- | :--- | :--- |
| `local-only` (default) | `"local-only"` | `0.0` | Loopback inference only. Blocks all cloud egress. |
| `budget-hybrid` | `"hybrid"` | `0.5` | Local-first routing with up to 2 escalation hops to cloud APIs. |
| `cloud-multi-model` | `"cloud"` | `2.0` | Routes across configured cloud API keys for GPU-less machines. |
| `research-multicloud` | `"hybrid"` | `5.0` | Enables CLI and HTTP compute adapters (`fusion_dispatch`). |

## Default cloud models

Cloud providers are off until you enable them. When you do, these models are used unless you set `model` or `frontier_model` for the provider. Prices are USD per million input / output tokens on the vendors' standard tier, checked on 2026-12-24.

| Provider | `model` | `frontier_model` |
| :--- | :--- | :--- |
| `openai` | `gpt-6-luna` ($0.10 / $0.50) | `gpt-6.2-sol` ($2 / $10) |
| `anthropic` | `claude-haiku-5-5` ($0.10 / $0.50) | `claude-sonnet-5-6` ($2 / $10) |
| `gemini` | `gemini-3.5-flash-lite` ($0.30 / $2.50) | `gemini-3.8-flash` ($0.75 / $3.75, then $1.50 / $7.50 from 2027-01-01) |

OpenAI charges more for prompts over 272,000 tokens. `claude-haiku-5-5` costs more above 100,000 tokens, so routing skips it for larger prompts. A saved config that still names `claude-3-5-haiku-latest`, `claude-sonnet-4-20250514`, `gemini-2.5-flash` or `gemini-2.5-pro` is routed to the replacement in this table. A saved `gpt-4.1` or `gpt-4.1-mini` is routed to `gpt-6-luna`.

## Core fields

```json
{
  "schema_version": 1,
  "active_preset": "local-only",
  "privacy_mode": "local-only",
  "cloud_spend_opt_in": false,
  "max_cost_usd": 0.0,
  "allow_adapters": false,
  "max_escalations": 2,
  "min_free_vram_mib": 4096
}
```

- `schema_version`: must be `1`.
- `active_preset`: `local-only`, `budget-hybrid`, `cloud-multi-model`, `research-multicloud`, or a custom preset under `custom_presets`.
- `privacy_mode`: `"local-only"`, `"hybrid"`, or `"cloud"`.
- `cloud_spend_opt_in`: `boolean` (`false` in `local-only`, `true` in hybrid/cloud presets).
- `max_cost_usd`: hard spend limit (`0.0` blocks all paid providers).
- `allow_adapters`: `boolean` (`true` enables `fusion_dispatch` when adapters are configured).
- `max_escalations`: hard cap on cheap-first escalation hops (maximum `2`).
- `min_free_vram_mib`: minimum free GPU memory required before starting local inference.

## Safety and transport controls

- `allow_cloud_images` (`false` by default): blocks sending images to non-public cloud backends unless you enable it or set `confidentiality: "public"`.
- Cloud backend `cost_tier` (`"free" | "low" | "frontier"`) and `public_only` (`boolean`): free cloud routes with `estimated_cost_usd === 0` work without paid spend opt-in unless `public_only` requires `confidentiality: "public"`.
- Cloud backend `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`) and `enforce_zdr` (`boolean`): free providers default fail-closed to `public_only: true` until you declare `"no_training"` or `"zdr"`. `data_retention: "trains_or_logs"` cannot set `public_only: false`. On OpenRouter (`openrouter.ai`), `data_retention: "zdr"` auto-enables `enforce_zdr: true` and sends `provider: { zdr: true, data_collection: "deny" }` on the wire; `data_retention: "no_training"` sends `provider: { data_collection: "deny" }`. `confidential`, `local_only`, detected secrets, and uninspected images stay blocked on all cloud backends.
- Automatic `HTTP 429` and `Retry-After` cooldowns: applies a 1-hit `(backend_id, model)` cooldown with safe same-locality, non-increasing `cost_tier` failover even when `escalate` is `false`.
- Cache-aware routing policy (`config/routing_policy.v1.json`): defines model deprecation redirects (`gemini-4-argon` to `gemini-4-neon`, `gpt-4o`/`gpt-4.1` families to `gpt-6-luna`, `claude-opus-4-5` to `claude-opus-5-5`) and disqualifies `claude-haiku-5-5` above `100,000` input tokens.
- `llama-server` slot controls: `buildLlamaServerSpawnArgs` accepts `slot_prompt_similarity` (`0` to `1`) for large-diff prefix reuse and `no_kv_unified` to emit `--no-kv-unified` alongside symmetric `q8_0` KV cache flags.
- Secret redaction removes private keys, DB URIs, JWTs, `sk-*`, `ghp_*`, `AKIA*`, `nvapi-*`, and `gsk_*`.

## Laptop and VRAM guards

- `on_battery_policy` (`"allow" | "fast_only" | "prefer_cloud" | "block_local"`): controls local GPU work when running on battery power.
- `max_gpu_temp_c` and `battery_idle_stop_ms`: GPU temperature threshold and shorter idle auto-stop timeout on battery.
- `min_free_ram_mib` and local `vram_mib`: checks both free RAM and free VRAM on discrete-GPU computers and filters models by VRAM size.

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override the directory containing `config.json` and the local JSONL ledger |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` file for fallback discovery |
| `FUSION_OFFLINE` | Set to `1` to disable all non-loopback network calls and daily update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML file path served for `ui://fusion-bridge/dashboard.html` |

Never store real API keys inside `config.json`. Keep API keys in your shell environment.
