# Configuration reference

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`). On Windows, this resolves under `%APPDATA%\fusion-bridge\config.json` unless you override it.

## Starter presets

| Preset | `privacy_mode` | `max_cost_usd` | Behavior |
| :--- | :--- | :--- | :--- |
| `local-only` (default) | `"local-only"` | `0.0` | Loopback inference only. Blocks all cloud egress. |
| `budget-hybrid` | `"hybrid-capped"` | `2.0` | Local-first routing with up to 2 escalation hops to cloud APIs. |
| `cloud-multi-model` | `"cloud-capped"` | `5.0` | Routes across configured cloud API keys for GPU-less machines. |
| `research-multicloud` | `"hybrid-capped"` | `5.0` | Enables CLI and HTTP compute adapters (`fusion_dispatch`). |

## Core fields

```json
{
  "schema_version": 1,
  "preset": "local-only",
  "privacy_mode": "local-only",
  "max_cost_usd": 0.0,
  "max_escalations": 2,
  "min_free_vram_mib": 1024
}
```

- `schema_version`: must be `1`.
- `preset`: `local-only`, `budget-hybrid`, `cloud-multi-model`, `research-multicloud`, or a custom name.
- `privacy_mode`: `"local-only"`, `"hybrid-capped"`, or `"cloud-capped"`.
- `max_cost_usd`: hard spend limit (`0.0` blocks all paid providers).
- `max_escalations`: hard cap on cheap-first escalation hops (maximum `2`).
- `min_free_vram_mib`: minimum free GPU memory required before starting local inference.

## Safety and transport controls

- `allow_cloud_images` (`false` by default): blocks sending images to non-public cloud backends unless you enable it or set `confidentiality: "public"`.
- Cloud backend `cost_tier` (`"free" | "low" | "frontier"`) and `public_only` (`boolean`): free cloud routes with `estimated_cost_usd === 0` work without paid spend opt-in unless `public_only` requires `confidentiality: "public"`.
- Automatic `HTTP 429` and `Retry-After` cooldowns: applies a 1-hit `(backend_id, model)` cooldown with safe same-locality, non-increasing `cost_tier` failover even when `escalate` is `false`.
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
