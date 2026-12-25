# CLI and MCP reference

## CLI commands

```bash
# Start the stdio MCP server (default when no subcommand is given)
fusion-bridge
fusion-bridge serve

# Interactive onboarding wizard (writes ~/.config/fusion-bridge/config.json)
fusion-bridge init
fusion-bridge init --non-interactive --preset local-only
fusion-bridge init --host opencode --dry-run  # Preview OpenCode MCP config merge
fusion-bridge init --host opencode            # Write ~/.config/opencode/opencode.jsonc
fusion-bridge init --host opencode --project  # Write opencode.jsonc in current working directory
fusion-bridge init --host opencode --project --offline --dry-run  # Preview offline FUSION_OFFLINE=1 entry

# Run Layer-1 safety, redaction, airlock, SSRF, and backend probes
fusion-bridge doctor
fusion-bridge doctor --offline

# Print discovered hardware, local endpoints, and active preset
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

## MCP tools

### `fusion_status`

Checks live GPU and CPU headroom, battery and thermal status, local model servers, cloud key presence (`true`/`false` only), active preset, circuit breakers, and session, 7-day, and all-time telemetry (`session_id`, `telemetry`, `telemetry_7d`, `telemetry_all`, `scorecard`, and with `verbose: true` also `telemetry_daily`, the last 14 local days). It also binds the self-contained MCP App resource `ui://fusion-bridge/dashboard.html` (`text/html;profile=mcp-app`).

- Parameters: `refresh` (boolean, bypasses endpoint and hardware caches), `cached_hardware` (boolean, reuses the last hardware reading at any age, for dashboard polling; after a failed GPU check it probes again, at most once a minute), `include_hints` (boolean, defaults to `false` in compact mode and `true` when `verbose` is `true`), `verbose` (boolean, defaults to `false` for `<= 4 KB` compact summary).
- Annotations: `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`.

### `fusion_delegate`

Sends bounded `text` or `image` subtasks with explicit acceptance rules.

- Required: `task` (string).
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `content`, `context`, `file_paths` (up to 32 guarded workspace text paths), `continuation_id` (ephemeral RAM-only session handle), `images` (guarded paths or base64 with magic-byte checks), `modality`, `tier` (`"auto" | "fast" | "deep" | "frontier"`), `confidentiality` (`"local_only" | "internal" | "public"`), `accept`, `constraints`, `refuse_if_uncertain`, `escalate` (boolean), `max_escalations` (max `2`), `max_cost_usd`, `backend_id`, `model`.

### `fusion_critique`

Runs cross-family code or spec reviews with JSON arbitration (`VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`).

- Required: non-empty `content` or `file_paths`.
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `content`, `file_paths`, `continuation_id`, `context`, `lenses` (`["correctness", "security", "hallucination", "scope_drift"]`), `target` (`"auto" | "local" | "cloud" | "both"`), `tier`, `confidentiality`, `escalate`.

### `fusion_fanout`

Runs multiple bounded subtasks or multi-lens critiques in one MCP call. It runs in parallel on cloud or multi-GPU hosts, and one by one (`effective_concurrency: 1`) on single-GPU hosts to prevent out-of-memory errors. Items accept `images` in `delegate` mode, up to 16 per item, and calls with images run at the local concurrency limit.

- Required: `items` (array of `{ id, task }` or critique items).
- Annotations: `readOnlyHint: true`, `openWorldHint: true`.
- Common parameters: `mode` (`"delegate" | "critique"`), `context`, `confidentiality`, `max_concurrency`.

### `fusion_dispatch` *(adapter-activated)*

Appears in `tools/list` only when you enable at least one CLI or HTTP compute adapter in `config.json`.

- Required: `operation` (`"probe" | "route" | "dispatch"`).
- Annotations: `readOnlyHint: false`, `openWorldHint: true`.

## Provenance envelope

Every tool response includes provenance fields:

```json
{
  "backend_used": "llama-server",
  "model_used": "gemma4-26b",
  "locality": "local",
  "tier": "fast",
  "escalated": false,
  "redactions_applied": 0,
  "verification_needed": true
}
```

Because `verification_needed` is always `true`, host agents must treat tool outputs as claims and check file paths and tests locally. Responses can also include `routing_reason` and `continuation_id` when structural auto-grading or multi-turn continuity runs.
