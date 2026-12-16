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

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override directory containing `config.json` and `ledger.jsonl` |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` file for fallback discovery |
| `FUSION_OFFLINE` | Set to `1` to disable non-loopback network calls and update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML path served for `ui://fusion-bridge/dashboard.html` |
