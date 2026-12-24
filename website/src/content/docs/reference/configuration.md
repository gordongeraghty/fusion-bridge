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

## Laptop and VRAM guards

- `on_battery_policy`: `"allow" | "fast_only" | "prefer_cloud" | "block_local"`.
- `max_gpu_temp_c` and `battery_idle_stop_ms`: thermal cap and shorter idle auto-stop on battery.
- `min_free_ram_mib` and `vram_mib`: discrete-GPU system RAM floor and per-model VRAM fit.

## BYOK data-retention and ZDR controls

- Cloud backend `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`) and `enforce_zdr` (`boolean`): free providers default fail-closed to `public_only: true` until you declare `"no_training"` or `"zdr"`. `data_retention: "trains_or_logs"` cannot set `public_only: false`. On OpenRouter (`openrouter.ai`), `data_retention: "zdr"` auto-enables `enforce_zdr: true` and sends `provider: { zdr: true, data_collection: "deny" }` on the wire; `data_retention: "no_training"` sends `provider: { data_collection: "deny" }`. `confidential`, `local_only`, detected secrets, and uninspected images stay blocked on all cloud backends.

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override directory containing `config.json` and `ledger.jsonl` |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` file for fallback discovery |
| `FUSION_OFFLINE` | Set to `1` to disable non-loopback network calls and update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML path served for `ui://fusion-bridge/dashboard.html` |
