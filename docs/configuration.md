# Configuration reference

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`). On Windows, this resolves under `%APPDATA%\fusion-bridge\config.json` unless overridden.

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
- `preset`: one of `local-only`, `budget-hybrid`, `cloud-multi-model`, `research-multicloud`, or a custom name.
- `privacy_mode`: `"local-only"`, `"hybrid-capped"`, or `"cloud-capped"`.
- `max_cost_usd`: hard per-session or per-call spend cap (`0.0` blocks all paid providers).
- `max_escalations`: hard cap on cheap-first escalation hops (maximum `2`).
- `min_free_vram_mib`: minimum free GPU memory required before dispatching local inference.

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override the directory containing `config.json` and the local JSONL ledger |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` file for fallback discovery |
| `FUSION_OFFLINE` | Set to `1` to disable all non-loopback network calls and daily update checks |

Never store real API keys inside `config.json`; keep API keys in your shell environment.
