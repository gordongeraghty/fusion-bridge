---
title: Configuration Schema
description: Full config.json schema_version 1 reference, starter presets, battery/VRAM guards, and environment overrides.
---

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`). On Windows this is `%USERPROFILE%\.config\fusion-bridge\config.json`.

## Starter presets

| Preset | `privacy_mode` | `cloud_spend_opt_in` | `max_cost_usd` | `allow_adapters` |
| :--- | :--- | :--- | :--- | :--- |
| `local-only` (default) | `"local-only"` | `false` | `0.0` | `false` |
| `budget-hybrid` | `"hybrid"` | `true` | `0.5` | `false` |
| `cloud-multi-model` | `"cloud"` | `true` | `2.0` | `false` |
| `research-multicloud` | `"hybrid"` | `true` | `5.0` | `true` |

A preset sets the privacy mode and spend limit. It does not switch on a cloud provider by itself. The first time you run `fusion-bridge init` with a preset that allows spending, it switches on OpenAI, Anthropic, and Gemini if their API keys are in your environment. If your `config.json` already lists a provider as `enabled: false`, `init` leaves it off. In that case, or for OpenRouter, Groq, or NVIDIA, or if you write `config.json` by hand, run `fusion-bridge services enable <id>` or set `enabled: true` under `cloud_providers`.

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

- `schema_version`: must be `1`.
- `active_preset`: a starter preset name, or a name you define under `custom_presets`.
- `privacy_mode`: `"local-only"`, `"hybrid"`, or `"cloud"`.
- `cloud_spend_opt_in`: must be `true` before any paid call.
- `max_cost_usd`: hard spend limit for each task. `0.0` blocks all paid providers.
- `allow_adapters`: `true` allows `fusion_dispatch` when you have added an adapter.
- `max_escalations`: cap on escalation hops. Default `2`, allowed `0` to `10`.
- `min_free_vram_mib`: free GPU memory needed before local work starts. Default `4096`.
- `max_gpu_util_pct`: skips local work when the GPU is busier than this percentage. Default `85`.
- `timeout_ms`: request timeout. Default `150000`. Calls to `gpt-6.2-sol`, and deep `gpt-6-luna` calls other than `fusion_critique`, use `300000` unless you set a different value.
- `redact_always`: `false` by default. Set to `true` to remove secrets from local model calls too.
- `max_inline_reply_bytes`: not set by default. The longest reply that an app gets in one piece. When it is not set, Antigravity gets at most 8,000 bytes and every other app gets the whole answer. `0` means no limit. A number from `1024` to `9500` sets a limit for every app. A longer answer is saved in the `spillover` folder beside `config.json`, with known kinds of secret hidden. If it cannot be saved, or the limit is too small for the path, the app gets the whole answer. Files older than 7 days are deleted when the server starts and when it saves another answer.
- `block_cloud_on_secret`: `true` by default. Blocks a cloud call when a secret is found.
- `allow_cloud_images`: `false` by default. Blocks images to cloud providers unless the request is marked `public`.

Never store API keys in `config.json`. Keep them in your shell environment.

See `examples/fusion-bridge.env.example` for legacy environment-file mapping and `examples/mcp_config.example.json` for host `npx` setup.

## Project rules

`project_rules` is an optional setting in your own `config.json`. It holds back chosen projects from cloud models. It is not set by default, so no project is treated differently until you add it.

```json
{
  "schema_version": 1,
  "project_rules": {
    "local_only": ["acme-secret"],
    "no_free_cloud": ["acme-*"],
    "no_qwen": ["lab-notes"]
  }
}
```

| List | Effect on a matching project |
| :--- | :--- |
| `local_only` | Nothing leaves your computer. The project also counts as commercial, private and untrusted. |
| `no_free_cloud` | The project counts as commercial, so free cloud models that keep or train on your data are refused. |
| `no_qwen` | No model with `qwen` in its name is used. The separate top-level `no_qwen: true` does this for every project. |

The rules are checked against the folder the server runs in and against the folder of every file that a request loads (`file_paths`, images given as a path, and `spec_path`), both as written and after links are followed. The strictest match applies to the whole request, and to later turns that continue it. A request cannot weaken a rule. Text that your app pastes into a request has no file path, so no rule can apply to it.

A compute adapter is another program that can send data anywhere, so a `local_only` project runs no adapter, whether it is a command or a URL and whatever `locality` it states. Probes are included. In a `no_free_cloud` project, an adapter with `cost_tier: "free"` that is not marked `locality: "local"` counts as free cloud and is refused.

- A plain word matches every folder name that contains it, ignoring case. `acme` matches `acme-public` and `_acme_private_x`. Short words match many folders, including folders higher up the path.
- An entry with `*` must match a whole folder name. `acme-*` matches `acme-shop`, but not `my-acme-shop`.
- Every other character means only itself.

Each list takes at most 100 entries of at most 200 characters. An entry cannot contain `/`, `\`, `|` or a line break. A wrong shape is an error, and Fusion Bridge will not run until you fix it. Check the spelling of `project_rules` itself: a misspelled setting name is ignored.

`fusion-bridge init` and `services` keep your rules. `init --overwrite` removes them with your other custom settings, warns you, and keeps the old file as `config.json.bak`.

## Routing policy

The cache-aware routing policy redirects retired model names set under `cloud_providers` and skips `claude-haiku-5-5` above an estimated `100,000` input tokens. The redirects include `gemini-4-argon` to `gemini-4-neon`; `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, and `gpt-4.1-mini` to `gpt-6-luna`; and `claude-opus-4-5` and `claude-opus-4-5-20251101` to `claude-opus-5-5`. A name must match in full, ignoring case, so other variants such as `gpt-4.1-nano` or `gpt-4o-2024-08-06` are not redirected. The policy is built into the package and is not a `config.json` setting. `config/routing_policy.v1.json` is a readable copy of it, so editing that file changes nothing.

- **Output limits (v2.5.0 and later):** Fusion Bridge sets no output token limit on `free` cloud or `local` requests. There are two exceptions. Anthropic calls always send `4096`, because that API requires a limit. Local models whose name contains `cascade-3`, `nemotron-labs-cascade-3`, or `inkling-2` get `16384`, to stop runaway output. Paid cloud requests use `4096`. On the `openai` provider the limit is `16000` for `gpt-6.2-sol`, and for `gpt-6-luna` on deep tier work other than `fusion_critique`. If `16000` would pass your spend cap, the request uses `4096`. There is no `config.json` key or tool parameter for this limit. `timeout_ms` applies everywhere.
- **`v2.5.0` cascade routing and repo policy:**
  - `scoreZoneTUEscalation` applies trust-zone log-odds scoring (`untrusted_zone_u_clamp: [0.0, 0.45]`, `typescript_monorepo_bias: 0.35`) inside `gradeRequestDifficulty` for `tier: "auto"`.
  - `no_qwen`: optional top-level boolean supported and validated in `config.json` to exclude Qwen models.

## How programs are found

Fusion Bridge starts every program by its full path. When a program is named without a folder (`git`, `nvidia-smi`, `llama-server`, `ollama`, an adapter's `command`, and so on), it is looked up on `PATH`. These `PATH` entries are skipped: empty or relative ones, any inside the folder the server runs in, and the `node_modules/.bin` of that folder or of a folder above it. So a program that a project brings with it is not run. On Windows, `powershell`, `taskkill` and `tasklist` are taken from the Windows folder, and a `.cmd` or `.bat` file is not picked for a name without that ending.

Your home folder, the root of a drive and the Windows folder do not count as a project, because desktop apps often start the server there. A full path is used as it is, and a relative path with a slash keeps its usual meaning.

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
| `kv_unified` | boolean | `true` adds `--kv-unified`, except when `cache_ram_mib` is set (not `0`) and `parallel` is `1` or not set. `false` stops `parallel` from adding it, but only `no_kv_unified: true` forces separate buffers. |
| `cache_ram_mib` | number, `0` or more, or `-1` | Sets `--cache-ram` in MiB. If `parallel` is `1` or not set, it also adds `--parallel 1`. If `parallel` is `-1`, it adds neither flag. `-1` means no limit. `0` adds no `--cache-ram` flag, so the `llama-server` default cache still applies. |
| `parallel` | positive integer, or `-1` | Sets `--parallel`, but only when `cache_ram_mib` is set and not `0`. With `2` or more, it also adds `--cache-idle-slots` and, unless `kv_unified` is `false` or `no_kv_unified` is `true`, `--kv-unified`. `-1` adds no flag, so `llama-server` or your preset file picks the slot count. |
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

- `on_battery_policy` (default `"allow"`): `"fast_only"` allows only the fast tier on battery. `"prefer_cloud"` picks an allowed cloud model over a local one for deep work, but fast work still runs on a local fast model if you have one. `"block_local"` stops local work.
- `max_gpu_temp_c` (default `85`): skips local work when the GPU is hotter than this. `0` switches the check off.
- `battery_idle_stop_ms` (default `120000`): how long a managed server can stay idle on battery before it stops.
- `min_free_ram_mib` (default `2048`): free system memory needed on a computer with a separate GPU. It is not checked when the local server is already running.
- `vram_mib` on a `local_backends[]` entry: GPU memory the model needs. When set, it is used in place of `min_free_vram_mib`.

## BYOK data-retention and ZDR controls

- Cloud backend `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`) and `enforce_zdr` (`boolean`): free providers default fail-closed to `public_only: true` until you declare `"no_training"` or `"zdr"`. `data_retention: "trains_or_logs"` cannot set `public_only: false`. On OpenRouter (`openrouter.ai`), `data_retention: "zdr"` auto-enables `enforce_zdr: true` and sends `provider: { zdr: true, data_collection: "deny" }` on the wire; `data_retention: "no_training"` sends `provider: { data_collection: "deny" }`. `confidential`, `local_only`, detected secrets, and uninspected images stay blocked on all cloud backends.
- Cloud backend `cost_tier` (`"free" | "low" | "frontier"`): a `"free"` entry works without paid spend opt-in. It takes only `public` requests unless you set `data_retention` to `"no_training"` or `"zdr"`, or set `public_only: false`. The mark covers only the `model` and `frontier_model` that the entry names. If you leave a model out, or name a retired one, Fusion Bridge skips it with a warning and never sends the request as paid.
- After an `HTTP 429` reply, Fusion Bridge rests that model for the time the provider asks, from 15 seconds to 5 minutes. If the provider gives no time, it rests the model for 1 minute. It then tries another model of the same or lower cost in the same place (local or cloud), even when `escalate` is `false`. Setting `max_escalations` to `0` turns this switch off.

## Service bricks and optional `roles` (`schema_version: 1`)

- Manage services with `fusion-bridge services list`, `services enable <id>`, and `services disable <id>`. Add `--dry-run` to preview. For cloud services add `--allow-cloud`, and for paid ones also add `--opt-in-spend --max-cost-usd 0.5`.
- Service ids: `llama-server`, `ollama`, `lm-studio`, `vllm`, `magnitude`, `openrouter-free`, `groq-free`, `nvidia-nim`, `openai`, `anthropic`, `gemini`.
- Billing labels: `airgapped` (local only), `free_logged` (free cloud, public work only), `commercial_zdr` (paid cloud), and `paid_configured` (a free service whose entry names a paid model). `commercial_zdr` is only a label. It does not switch on zero data retention with the provider.
- Free cloud bricks (`openrouter-free`, `groq-free`, `nvidia-nim`) are locked to `public_only: true` and keep `max_cost_usd: 0.0` when no paid provider is active.
- Enabling a free cloud brick over an existing entry whose model is not marked free is refused. Disabling a brick changes only `enabled` in its entry; the $0.00 spend lock still applies when no paid provider is left.
- Optional `roles` (`fast`, `deep`, `critique`, `fallback`) promote eligible candidates only after Layer-1 airlock, budget, secret, and VRAM gates pass. Each role takes `backend_id`, `model`, or both. A request that names a backend or model ignores roles.

```json
{
  "schema_version": 1,
  "roles": {
    "fast": { "backend_id": "llama-server", "model": "gemma4-26b" },
    "critique": { "backend_id": "llama-server", "model": "qwen3.8-27b" },
    "fallback": { "backend_id": "ollama" }
  }
}
```

## Environment overrides

| Variable | Purpose |
| :--- | :--- |
| `FUSION_CONFIG_DIR` | Override the directory containing `config.json`, `ledger.jsonl`, and the lock files |
| `FUSION_CONFIG_PATH` | Override the path to `config.json` only |
| `FUSION_DISABLE_UPDATE_CHECK` | Set to `1` to turn off the daily npm version check and the dashboard's update banner. The check is already off in `local-only` mode |
| `FUSION_ACTIVE_PRESET`, `FUSION_PRIVACY_MODE`, `FUSION_CLOUD_SPEND_OPT_IN`, `FUSION_MAX_COST_USD`, `FUSION_TIMEOUT_MS`, `FUSION_MIN_FREE_VRAM_MIB` | Override the matching `config.json` key. Most other top-level keys have a `FUSION_` variable too |
| `FUSION_LLAMA_BASE_URL`, `FUSION_OLLAMA_BASE_URL` | Override the address of a local server |
| `OPENAI_BASE_URL` | Overrides the OpenAI address when `FUSION_OPENAI_BASE_URL` is not set |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` settings file (default `~/.gemini/config/fusion-bridge.env`). It is read only when `config.json` does not exist. API keys in it are ignored |
| `FUSION_OFFLINE` | Set to `1` to disable non-loopback network calls and update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML path served for `ui://fusion-bridge/dashboard.html` |
