# CLI and MCP reference

## CLI commands

```bash
# Start the stdio MCP server (default when no subcommand is given)
fusion-bridge
fusion-bridge serve

# Interactive onboarding wizard (writes ~/.config/fusion-bridge/config.json)
fusion-bridge init
fusion-bridge init --non-interactive --preset local-only
fusion-bridge init --host claude-code         # Print the setup line for Claude Code
fusion-bridge init --host cursor              # Write ~/.cursor/mcp.json
fusion-bridge init --host opencode --dry-run  # Preview OpenCode MCP config merge
fusion-bridge init --host opencode            # Write ~/.config/opencode/opencode.jsonc
fusion-bridge init --host opencode --project  # Write opencode.jsonc in current working directory
fusion-bridge init --host opencode --project --offline --dry-run  # Preview offline FUSION_OFFLINE=1 entry

# Run Layer-1 safety, redaction, airlock, SSRF, and backend probes
fusion-bridge doctor
fusion-bridge doctor --offline

# Print the active preset, spend settings, and hardware (--json adds local endpoints, cloud key presence, and adapters)
fusion-bridge status
fusion-bridge status --json

# Manage composable service bricks and billing-tier isolation
fusion-bridge services list --offline
fusion-bridge services enable ollama
fusion-bridge services enable openrouter-free --allow-cloud --dry-run
fusion-bridge services disable openrouter-free

# Print cost savings, context avoided, and per-model usage from ledger.jsonl
fusion-bridge stats --session
fusion-bridge stats --days 7
fusion-bridge stats --all
fusion-bridge stats --all --json

# Print version or help
fusion-bridge --version
fusion-bridge --help
```

The `stats` command and the dashboard read only the latest 5,000 records in `ledger.jsonl`. If the file holds more, the totals leave out the older records.

### Options

| Option | Used with | What it does |
| :--- | :--- | :--- |
| `--config <path>` | all commands except `init --host` | Use another `config.json`. |
| `--offline` | `serve`, `doctor`, `status`, `init`, `services` | Skip network checks. With `serve`, block all calls that leave this computer. With `init --host`, write `FUSION_OFFLINE=1` in the host config. |
| `--json` | `status`, `doctor`, `init`, `services`, `stats` | Print JSON. |
| `--preset <name>` | `init` | Choose a preset. |
| `--non-interactive`, `--yes`, `-y` | `init` | Ask no questions. |
| `--overwrite` | `init` | Replace custom fields in an existing config. |
| `--dry-run` | `init`, `services` | Show the result and write no files. |
| `--host <name>` | `init` | Connect one app: `claude-code`, `cursor`, `codex`, `antigravity`, `gemini-cli`, or `opencode`. See [App setup](#app-setup). |
| `--project` | `init --host` | Set up only the current folder. |
| `--llama-url <url>` | `init --host` | Set the address of your `llama-server`, as `FUSION_LLAMA_BASE_URL`. For OpenCode it sets `FUSION_LLAMA_URL`, which the server does not read. |
| `--allow-cloud` | `services enable` | Change `privacy_mode` from `local-only` to `hybrid` when you enable a cloud service. |
| `--opt-in-spend` | `services enable` | Allow paid cloud calls when you enable a paid service. |
| `--max-cost-usd <n>` | `services enable` | Set the spend cap. Needs `--opt-in-spend`. |
| `--refresh` | `status` | Check hardware, local servers, and adapters again. |
| `--session`, `--days <n>`, `--all` | `stats` | Choose the time range. The default is all time. |

Service names: `llama-server`, `ollama`, `lm-studio`, `vllm`, `magnitude`, `openrouter-free`, `groq-free`, `nvidia-nim`, `openai`, `anthropic`, `gemini`.

### App setup

`fusion-bridge init --host <name>` connects one app.

| Name | What it does | File, or file with `--project` |
| :--- | :--- | :--- |
| `claude-code` | Prints the `claude mcp add` line | `~/.claude.json`, `.mcp.json` |
| `codex` | Prints the `codex mcp add` line | `~/.codex/config.toml`, `.codex/config.toml` |
| `antigravity` | Prints the `agy mcp add` line | `~/.gemini/config/mcp_config.json`, `.agents/mcp_config.json` |
| `gemini-cli` | Prints the `gemini mcp add` line | `~/.gemini/settings.json`, `.gemini/settings.json` |
| `cursor` | Writes the file | `~/.cursor/mcp.json`, `.cursor/mcp.json` |
| `opencode` | Writes the file | `~/.config/opencode/opencode.jsonc`, `opencode.jsonc` |

- Where an app has its own command, setup prints that command and changes nothing. It also prints how to check it, how to undo it, and what to paste if the command is not found.
- With `--project`, Codex and Antigravity have no command, so setup prints only the text to paste.
- For Cursor, setup keeps your other servers, comments, and spacing. It saves the old file as `mcp.json.bak`. If that name is taken, it leaves that file alone and uses `mcp.json.bak2`. It refuses a file that is read-only or that it cannot read. A second run changes nothing.
- Setup adds no key. It refuses a `--llama-url` that holds a password, a query, or a known kind of key. OpenCode is the exception: its address is written as you typed it, so leave secrets out.
- The printed commands put quotes around `"--"`, because PowerShell drops it without them.
- VS Code has no setup command yet, because its config format is changing. Use the install button in the README.

## MCP tools

### `fusion_status`

Checks live GPU and CPU headroom, battery and thermal status, local model servers, cloud key presence (`true`/`false` only), active preset, and session, 7-day, and all-time telemetry (`session_id`, `telemetry`, `telemetry_7d`, `telemetry_all`). With `verbose: true` it also returns `scorecard` (with circuit breaker state), `managed_local_servers`, and `telemetry_daily` (the last 14 local days). The default compact reply leaves out `cloud_spend_opt_in`, `max_cost_usd`, and `allow_adapters` when they are off or `0`. It also binds the self-contained MCP App resource `ui://fusion-bridge/dashboard.html` (`text/html;profile=mcp-app`).

- Parameters: `refresh` (boolean, bypasses endpoint and hardware caches), `cached_hardware` (boolean, reuses the last hardware reading at any age, for dashboard polling; after a failed GPU check it probes again, at most once a minute), `include_hints` (boolean, defaults to `false` in compact mode and `true` when `verbose` is `true`), `verbose` (boolean, defaults to `false` for `<= 4 KB` compact summary).
- Annotations: `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`.

### `fusion_delegate`

Sends bounded `text` or `image` subtasks with explicit acceptance rules.

- Required: `task` (string).
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `content`, `context`, `file_paths` (up to 32 guarded workspace text paths), `continuation_id` (ephemeral RAM-only session handle), `images` (guarded paths or base64 with magic-byte checks), `modality`, `tier` (`"auto" | "fast" | "deep" | "frontier"`), `confidentiality` (`"public" | "internal" | "confidential" | "local_only"`, default `"internal"`; the last two never leave this machine), `accept`, `constraints`, `refuse_if_uncertain`, `escalate` (boolean), `max_escalations` (cannot go above `max_escalations` in `config.json`, which is `2` by default), `max_cost_usd` (can only lower the configured cap), `backend_id`, `model`, `has_json_tools` (boolean, avoids presets that work badly with JSON tool calls).
- `client_request_id` (also in `fusion_critique`, `fusion_fanout` and `fusion_dispatch`): your own name for a call, up to 128 letters, digits, `.`, `_`, `:` or `-`. If you send the same call with the same id again within 15 minutes, you get the first answer, marked with `idempotent_replay`. A failed, empty or unreadable answer is not kept, and the call runs again if a file that it names has changed. If the file changes while the first call is still running, the second call gets the error below. The same id with other arguments gives the error `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`. Answers are kept in memory only.
- File limits: `file_paths` takes text files, not folders. Each file can be up to 512 KiB, and one call can hold up to 32 files and 2 MiB in total. `images` takes up to 16 PNG, JPEG, WebP, or GIF images. An image given as a path can be up to 20 MiB. Base64 `data` can be up to 25,000,000 characters (about 17 MiB of image). Every path must be inside the folder where your host started Fusion Bridge. Other paths in `file_paths` fail with `PATH_GUARD_BLOCKED`. Other paths in `images` fail with `Image path rejected` in the error text. The same `file_paths` limits apply to `fusion_critique`.

### `fusion_critique`

Runs cross-family code or spec reviews with JSON arbitration (`VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`).

- Required: non-empty `content` or `file_paths`.
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `content`, `file_paths`, `continuation_id`, `context`, `lenses` (any of `"correctness"`, `"security"`, `"hallucination"`, `"scope_drift"`; default `correctness` and `security`), `target` (`"auto" | "local" | "cloud" | "both"`), `tier` (default `"deep"`), `confidentiality`, `escalate`.
- Each finding has a `severity` of `P0`, `P1`, or `P2`, plus `location`, `claim`, `evidence`, and `patch_guidance`. A `P0` finding always gives `REFUTED`.
- `parse_failed: true` means that a model gave an empty or unreadable answer. Run the review again.
- `mode`: `"standard"` (default) or `"claimcheck"`. ClaimCheck compares a formal rule with the requirement behind it. A first model call turns the rule back into plain words, without seeing the requirement. The rule is the file in `spec_path` if you name one, otherwise `content`. `content` or `file_paths` is needed in both cases. A second call compares those words with `requirement_text`. The result is in `claimcheck`, with a receipt in `proof_receipt`.
- `requirement_text`: the original requirement in plain words, for ClaimCheck. A secret in it is found only before the second call.
- `spec_path`: a rule file in the project, for ClaimCheck. It follows the same rules as `file_paths`, and must be committed in git without later changes.

### `fusion_fanout`

Runs multiple bounded subtasks or multi-lens critiques in one MCP call. It runs items in parallel when `privacy_mode` is `"cloud"` (up to `max_concurrency`, default 4, limit 8) or when the host has several GPUs (up to one per GPU). In all other cases it runs them one by one (`effective_concurrency: 1`) to prevent out-of-memory errors. This includes `hybrid` mode on a host with one GPU or no GPU, even for items that go to the cloud. Items accept `images` in `delegate` mode, up to 16 per item, and calls with images run at the local concurrency limit.

- Required: `items` (1 to 64). Each item accepts only `id`, `task`, `content`, `lens` (critique mode), `tier`, and `images` (delegate mode). Items do not accept `file_paths`, `accept`, `constraints`, or `escalate`. Use `fusion_delegate` or `fusion_critique` for those.
- When the combined reply is over 8,000 characters, it includes a `warning` field near the top. Send fewer items per call.
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `mode` (`"delegate" | "critique"`), `context`, `confidentiality`, `max_concurrency`.

### `fusion_dispatch` *(adapter-activated)*

Appears in `tools/list` only when you enable at least one CLI or HTTP compute adapter in `config.json`.

- Required: `operation` (`"probe" | "route" | "dispatch"`).
- Common parameters: `adapter_id` (default: the first enabled adapter), `payload` (object sent to the adapter; put `dry_run` and `max_cost_usd` here), `confidentiality` (default `"internal"`), `timeout_ms`.
- Calls also need `allow_adapters: true` and a `privacy_mode` other than `"local-only"`. The `research-multicloud` preset sets both. An adapter with `locality: "local"` can also run in `local-only` mode.
- Annotations: `readOnlyHint: false`, `openWorldHint: true`.

## Provenance envelope

Every tool response includes provenance fields:

```json
{
  "schema_version": 1,
  "backend_used": "llama-server",
  "model_used": "gemma4-26b",
  "locality": "local",
  "tier": "fast",
  "escalated": false,
  "escalation_chain": [],
  "redactions_applied": 0,
  "secret_detected": false,
  "estimated_cost_usd": 0,
  "latency_ms": 1840,
  "verification_needed": true
}
```

When several backends run, `backend_used` and `model_used` join their names with `+`. A failed call returns `ok: false` with `error` and `code`. A call with invalid arguments returns an MCP protocol error instead. See [Troubleshooting](troubleshooting.md).

Because `verification_needed` is always `true`, host agents must treat tool outputs as claims and check file paths and tests locally. Responses can also include `routing_reason` and `continuation_id` when structural auto-grading or multi-turn continuity runs.
