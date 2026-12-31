# Configuration reference

User configuration lives outside the npm package at `~/.config/fusion-bridge/config.json` (`schema_version: 1`, which resolves to `%USERPROFILE%\.config\fusion-bridge\config.json` on Windows) unless you override it.

## Starter presets

| Preset | `privacy_mode` | `max_cost_usd` | Behavior |
| :--- | :--- | :--- | :--- |
| `local-only` (default) | `"local-only"` | `0.0` | Loopback inference only. Blocks all cloud egress. |
| `budget-hybrid` | `"hybrid"` | `0.5` | Local-first routing with up to 2 escalation hops to cloud APIs. |
| `cloud-multi-model` | `"cloud"` | `2.0` | Routes across configured cloud API keys for GPU-less machines. |
| `research-multicloud` | `"hybrid"` | `5.0` | Enables CLI and HTTP compute adapters (`fusion_dispatch`). |

A preset sets the privacy mode and spend limit. It does not switch on a cloud provider by itself. The first time you run `fusion-bridge init` with a preset that allows spending, it switches on OpenAI, Anthropic, and Gemini if their API keys are in your environment. If your `config.json` already lists a provider as `enabled: false`, `init` leaves it off. In that case, or for OpenRouter, Groq, or NVIDIA, or if you write `config.json` by hand, run `fusion-bridge services enable <id>` or set `enabled: true` under `cloud_providers`.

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
- `max_escalations`: hard cap on cheap-first escalation hops. Default `2`. Allowed values are whole numbers from `0` to `10`. A single request can lower this cap but not raise it.
- `min_free_vram_mib`: minimum free GPU memory required before starting local inference.
- `timeout_ms`: request timeout in milliseconds (default `150000`). Calls to `gpt-6.2-sol`, and deep `gpt-6-luna` calls other than `fusion_critique`, raise the default timeout to `300000` ms unless you set a different value; setting `timeout_ms` to `150000` matches the default and is also raised to `300000`.
- `max_gpu_util_pct`: skips local work when the GPU is busier than this percentage. Default `85`. Must be above `0` and no more than `100`. The check is skipped while a server that Fusion Bridge started is running.
- `custom_presets`: an object of named presets. Each one can set `privacy_mode`, `cloud_spend_opt_in`, `max_cost_usd`, `allow_adapters`, `escalation_enabled`, and `description`. Any setting you leave out uses the `local-only` value.
- `escalation_enabled`: saved with a preset, but routing does not use it. To escalate, a request must set `escalate: true`. To stop all escalation, set `max_escalations` to `0`. That also stops the switch to another model after a rate limit, timeout, or connection failure. If a server answers `HTTP 400` or `404`, Fusion Bridge still tries the other model set for the same backend once, if it does not cost more.

### `local_backends[]` keys

| Key | Default | Purpose |
| :--- | :--- | :--- |
| `id`, `backend`, `base_url` | required | Name, server type, and address. |
| `enabled` | `true` | Switches the entry on or off. |
| `auto_manage` | `false` | Starts and stops `llama-server` or Ollama for you. |
| `idle_stop_ms` | `900000` | How long a managed server stays idle before it stops. |
| `num_ctx` | `32768` (`65536` in the built-in `llama-server` entry) | Context size used for routing and for Ollama. |
| `fast_model`, `deep_model` | empty (`gemma4-26b` and `qwen3.8-27b` in the built-in `llama-server` entry) | Model for each tier. If empty, the first models the server lists are used. |
| `vram_mib`, `fast_vram_mib`, `deep_vram_mib` | not set | GPU memory the model needs. The `fast_` and `deep_` keys override `vram_mib` for that tier. |
| `llama_server_exe` | `llama-server` | Path to the program. |
| `llama_models_preset` | empty | Full path to your `llama-models.ini`. Needed for `auto_manage` with `llama-server`. |
| `llama_models_max` | `1` | How many models `llama-server` keeps loaded. |
| `magnitude_exe` | `magnitude` | Path to the Magnitude program. |
| `lease_guard` | on | Set to `false` to switch off the shared GPU lock for Magnitude. |

### `cloud_providers` keys

| Key | Default | Purpose |
| :--- | :--- | :--- |
| `enabled` | `false` | Switches the provider on. |
| `base_url` | set for OpenAI, Anthropic, and Gemini | Remote addresses must use `https://`. Required for any other provider. |
| `model`, `frontier_model` | see the table above | Models for the deep and frontier tiers. |
| `api_key_env` | `<NAME>_API_KEY` | Name of the environment variable that holds the key. An `api_key` value in this file is refused. |
| `cost_tier`, `frontier_cost_tier` | `low`, `frontier` | `free`, `low`, or `frontier`. If `cost_tier` is `free`, `frontier_cost_tier` is `free` too unless you set it. |
| `context_window`, `frontier_context_window` | `128000`, `200000` | Context size used for routing. If you set only `context_window`, it applies to both. |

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

## Safety and transport controls

- `allow_cloud_images` (`false` by default): blocks sending images to non-public cloud backends unless you enable it or set `confidentiality: "public"`.
- Cloud backend `cost_tier` (`"free" | "low" | "frontier"`) and `public_only` (`boolean`): free cloud routes with `estimated_cost_usd === 0` work without paid spend opt-in unless `public_only` requires `confidentiality: "public"`. A `"free"` mark covers only the `model` and `frontier_model` that the entry names. If an entry marked `"free"` would resolve to a default model, an environment-overridden model, or a retired-model redirect, Fusion Bridge skips that slot with a warning and never dispatches it as paid, even when paid use is switched on.
- Cloud backend `data_retention` (`"zdr" | "no_training" | "trains_or_logs"`) and `enforce_zdr` (`boolean`): free providers default fail-closed to `public_only: true` until you declare `"no_training"` or `"zdr"`. `data_retention: "trains_or_logs"` cannot set `public_only: false`. On OpenRouter (`openrouter.ai`), `data_retention: "zdr"` auto-enables `enforce_zdr: true` and sends `provider: { zdr: true, data_collection: "deny" }` on the wire; `data_retention: "no_training"` sends `provider: { data_collection: "deny" }`. `confidential`, `local_only`, detected secrets, and uninspected images stay blocked on all cloud backends.
- Automatic `HTTP 429` and `Retry-After` cooldowns: applies a 1-hit `(backend_id, model)` cooldown with safe same-locality, non-increasing `cost_tier` failover even when `escalate` is `false`.
- Cache-aware routing policy: redirects retired model names set under `cloud_providers` and skips `claude-haiku-5-5` above an estimated `100,000` input tokens. The redirects include `gemini-4-argon` to `gemini-4-neon`; `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, and `gpt-4.1-mini` to `gpt-6-luna`; and `claude-opus-4-5` and `claude-opus-4-5-20251101` to `claude-opus-5-5`. A name must match in full, ignoring case, so other variants such as `gpt-4.1-nano` or `gpt-4o-2024-08-06` are not redirected. The policy is built into the package and is not a `config.json` setting. `config/routing_policy.v1.json` is a readable copy of it, so editing that file changes nothing.
- Output limits (v2.5.0 and later): Fusion Bridge sets no output token limit on `free` cloud or `local` requests. There are two exceptions. Anthropic calls always send `4096`, because that API requires a limit. Local models whose name contains `cascade-3`, `nemotron-labs-cascade-3`, or `inkling-2` get `16384`, to stop runaway output. Paid cloud requests use `4096`. On the `openai` provider the limit is `16000` for `gpt-6.2-sol`, and for `gpt-6-luna` on deep tier work other than `fusion_critique`. If `16000` would pass your spend cap, the request uses `4096`. There is no `config.json` key or tool parameter for this limit. `timeout_ms` applies everywhere.
- `v2.5.0` cascade routing and repo policy:
  - `scoreZoneTUEscalation` applies trust-zone log-odds scoring with `untrusted_zone_u_clamp: [0.0, 0.45]` and `typescript_monorepo_bias: 0.35` inside `gradeRequestDifficulty` for `tier: "auto"`.
  - `no_qwen`: optional top-level boolean supported and validated in `config.json` to exclude Qwen models.
- Secret redaction removes private keys, database URIs, JWTs, Bearer tokens, values assigned to names such as `API_KEY` or `PASSWORD`, and keys for OpenAI, Anthropic, GitHub, AWS, Google, Stripe, Slack, Hugging Face, NVIDIA, Groq, and OpenCode.
- `redact_always` (`false` by default): secrets are always removed from requests that leave your computer. Set this to `true` to remove them from local model calls too.
- `max_inline_reply_bytes` (not set by default): the longest reply that an app gets in one piece. When it is not set, Antigravity gets at most 8,000 bytes, because it moves longer replies to a file, and every other app gets the whole answer. `0` means no limit for any app. A number from `1024` to `9500` sets a limit for every app. An answer over the limit is saved in the `spillover` folder beside `config.json`, with known kinds of secret hidden, and the app gets a preview, the path (`spillover_path`) and the `continuation_id`. If the file cannot be written, or the limit is too small for the path, the app gets the whole answer. Files older than 7 days are deleted when the server starts and when it saves another answer.
- `block_cloud_on_secret` (`true` by default): blocks a cloud call when a secret is found. If you set it to `false`, the redacted text can be sent, and the block on cloud images is also switched off.

## How programs are found

Fusion Bridge starts every program by its full path. When a program is named without a folder (`git`, `nvidia-smi`, `llama-server`, `ollama`, an adapter's `command`, and so on), it is looked up on `PATH`. These `PATH` entries are skipped: empty or relative ones, any inside the folder the server runs in, and the `node_modules/.bin` of that folder or of a folder above it. So a program that a project brings with it is not run. On Windows, `powershell`, `taskkill` and `tasklist` are taken from the Windows folder, and a `.cmd` or `.bat` file is not picked for a name without that ending.

Your home folder, the root of a drive and the Windows folder do not count as a project, because desktop apps often start the server there. A full path is used as it is, and a relative path with a slash keeps its usual meaning.

## `llama-server` slot and KV cache options

These optional keys go on a `local_backends[]` entry and need v2.5.0 or later. Earlier versions ignore them. They only affect a `llama-server` process that Fusion Bridge starts itself, so the entry needs `auto_manage: true`, a `llama_models_preset` file that exists, and a `fast_model` or `deep_model`. If a server is already running at `base_url`, Fusion Bridge uses it as it is. When no key is set, the launch arguments do not change.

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

- `on_battery_policy` (default `"allow"`): what happens to local work on battery power. `"allow"` changes nothing. `"fast_only"` allows only the fast tier. `"prefer_cloud"` picks an allowed cloud model over a local one for deep work, but fast work still runs on a local fast model if you have one. `"block_local"` stops local work.
- `max_gpu_temp_c` (default `85`, from `0` to `120`): skips local work when the GPU is hotter than this. `0` switches the check off.
- `battery_idle_stop_ms` (default `120000`): how long a managed server can stay idle on battery before it stops. If the backend's `idle_stop_ms` is shorter, that is used.
- `min_free_ram_mib` (default `2048`): free system memory needed before local work on a computer with a separate GPU. It is not checked when the local server is already running.
- `vram_mib`, `fast_vram_mib`, and `deep_vram_mib` on a `local_backends[]` entry: GPU memory the model needs. When set, this is used in place of `min_free_vram_mib`, and a model that is too big for your GPU is skipped.

## Service bricks and optional role bindings (`schema_version: 1`)

Toggle modular local, free-tier (`public_only: true`), and commercial cloud bricks without editing JSON manually:

```bash
fusion-bridge services list --offline
fusion-bridge services enable ollama
fusion-bridge services enable openrouter-free --allow-cloud --dry-run
fusion-bridge services enable openai --allow-cloud --opt-in-spend --max-cost-usd 0.5
fusion-bridge services disable openrouter-free
```

- Service ids: `llama-server`, `ollama`, `lm-studio`, `vllm`, `magnitude`, `openrouter-free`, `groq-free`, `nvidia-nim`, `openai`, `anthropic`, `gemini`.
- Billing labels in `services list`: `airgapped` (local only), `free_logged` (free cloud, locked to `public_only: true` so private work is not sent), `commercial_zdr` (paid cloud, needs `--opt-in-spend` unless your config already allows spending), and `paid_configured` (a free service whose entry in your config names a paid model). `commercial_zdr` is only a label. It does not switch on zero data retention with the provider. Set `data_retention` to match your contract.
- Enabling a `free_logged` brick over an existing entry with a paid model (any `cost_tier` or `frontier_cost_tier` other than `"free"`; a missing `cost_tier` counts as `"low"`) is refused. Disabling a brick changes only `enabled` in its entry; the $0.00 spend lock still applies when no paid provider is left.
- When only local or `free_logged` bricks are enabled (without `--opt-in-spend`), `cloud_spend_opt_in` is locked to `false` and `max_cost_usd` is locked to `0.0`.
- Optional `roles` bindings (`fast`, `deep`, `critique`, `fallback`) promote matching eligible candidates **after** Layer-1 airlock, budget, secret, and VRAM headroom gates pass (explicit caller `backend_id` or `model` pins always take precedence):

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
| `FUSION_CONFIG_DIR` | Override the directory containing `config.json`, the local JSONL ledger, and the lock files |
| `FUSION_CONFIG_PATH` | Override the path to `config.json` only |
| `FUSION_DISABLE_UPDATE_CHECK` | Set to `1` to turn off the daily npm version check and the dashboard's update banner. The check is already off in `local-only` mode |
| `FUSION_ACTIVE_PRESET` (or `FUSION_PRESET`), `FUSION_PRIVACY_MODE`, `FUSION_CLOUD_SPEND_OPT_IN`, `FUSION_MAX_COST_USD`, `FUSION_MAX_ESCALATIONS`, `FUSION_ALLOW_ADAPTERS` | Override the matching policy key in `config.json` |
| `FUSION_REDACT_ALWAYS`, `FUSION_BLOCK_CLOUD_ON_SECRET`, `FUSION_ALLOW_CLOUD_IMAGES` | Override the matching safety key in `config.json` |
| `FUSION_TIMEOUT_MS`, `FUSION_MIN_FREE_VRAM_MIB`, `FUSION_MIN_FREE_RAM_MIB`, `FUSION_MAX_GPU_UTIL_PCT`, `FUSION_MAX_GPU_TEMP_C`, `FUSION_ON_BATTERY_POLICY`, `FUSION_BATTERY_IDLE_STOP_MS` | Override the matching timeout, hardware, or battery key in `config.json` |
| `FUSION_LOCAL_BACKEND`, `FUSION_LOCAL_BASE_URL`, `FUSION_LOCAL_ENABLED`, `FUSION_LOCAL_FAST_MODEL`, `FUSION_LOCAL_DEEP_MODEL`, `FUSION_LOCAL_NUM_CTX`, `FUSION_LOCAL_AUTO_MANAGE`, `FUSION_LOCAL_IDLE_STOP_MS` | Override one local backend. This is `llama-server`, unless you choose `ollama` or the address uses port `11434` |
| `FUSION_LLAMA_*` and `FUSION_OLLAMA_*` (`BASE_URL`, `ENABLED`, `FAST_MODEL`, `DEEP_MODEL`, `NUM_CTX`, `AUTO_MANAGE`, `IDLE_STOP_MS`) | Override one named backend |
| `FUSION_LLAMA_SERVER_EXE`, `FUSION_LLAMA_MODELS_PRESET`, `FUSION_LLAMA_MODELS_MAX`, `FUSION_OLLAMA_EXE` | Paths and model limit for servers that Fusion Bridge starts |
| `FUSION_OPENAI_*`, `FUSION_ANTHROPIC_*`, `FUSION_GEMINI_*` (`ENABLED`, `BASE_URL`, `MODEL`, `FRONTIER_MODEL`) | Override one cloud provider |
| `OPENAI_BASE_URL` | Overrides the OpenAI address when `FUSION_OPENAI_BASE_URL` is not set. Check this if another tool sets it on your computer |
| `FUSION_LEGACY_ENV_PATH` | Path to a legacy `.env` settings file (default `~/.gemini/config/fusion-bridge.env`). It is read only when `config.json` does not exist. API keys in it are ignored |
| `FUSION_OFFLINE` | Set to `1` to disable all non-loopback network calls and daily update checks |
| `FUSION_DASHBOARD_HTML` | Override the HTML file path served for `ui://fusion-bridge/dashboard.html` |

Never store real API keys inside `config.json`. Keep API keys in your shell environment.
