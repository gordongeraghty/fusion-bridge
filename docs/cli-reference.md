# CLI and MCP reference

## CLI commands

```bash
# Start the stdio MCP server (default when no subcommand is given)
fusion-bridge
fusion-bridge serve

# Interactive onboarding wizard (writes ~/.config/fusion-bridge/config.json)
fusion-bridge init
fusion-bridge init --non-interactive --preset local-only

# Run Layer-1 safety, redaction, airlock, SSRF, and backend probes
fusion-bridge doctor
fusion-bridge doctor --offline

# Print discovered hardware, local endpoints, and active preset
fusion-bridge status
fusion-bridge status --json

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

Discovers live GPU/CPU headroom, battery/thermal status, local inference servers, cloud key presence (`true`/`false` only), active preset, circuit breakers, and session/7-day/all-time telemetry (`session_id`, `telemetry`, `telemetry_7d`, `telemetry_all`, `scorecard`). Also binds the self-contained MCP App resource `ui://fusion-bridge/dashboard.html` (`text/html;profile=mcp-app`).

- Parameters: `refresh` (boolean, bypasses endpoint/hardware caches), `include_hints` (boolean, defaults to `true`).

### `fusion_delegate`

Offloads bounded `text` or `image` subtasks with explicit acceptance contracts.

- Required: `task` (string).
- Common parameters: `content`, `context`, `file_paths` (up to 32 guarded workspace text paths), `continuation_id` (ephemeral RAM-only session handle), `images` (guarded paths or base64 with magic-byte verification), `modality`, `tier` (`"auto" | "fast" | "deep" | "frontier"`), `confidentiality` (`"local_only" | "internal" | "public"`), `accept`, `constraints`, `refuse_if_uncertain`, `escalate` (boolean), `max_escalations` (max `2`), `max_cost_usd`, `backend_id`, `model`.

### `fusion_critique`

Runs cross-family adversarial reviews with structured JSON arbitration (`VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`).

- Required: non-empty `content` or `file_paths`.
- Common parameters: `content`, `file_paths`, `continuation_id`, `context`, `lenses` (`["correctness", "security", "hallucination", "scope_drift"]`), `target` (`"auto" | "local" | "cloud" | "both"`), `tier`, `confidentiality`, `escalate`.

### `fusion_fanout`

Runs multiple bounded subtasks or multi-lens critiques in one MCP call. Executes concurrently on cloud or multi-GPU hosts and serializes (`effective_concurrency: 1`) on single-GPU hosts to prevent OOM.

- Required: `items` (array of `{ id, task }` or critique items).
- Common parameters: `mode` (`"delegate" | "critique"`), `context`, `confidentiality`, `max_concurrency`.

### `fusion_dispatch` *(adapter-activated)*

Registered in `tools/list` only when at least one CLI or HTTP compute adapter is enabled in `config.json`.

- Required: `operation` (`"probe" | "route" | "dispatch"`).

## Provenance envelope

Every tool response attaches provenance metadata:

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

Because `verification_needed` is always `true`, host agents must treat delegated outputs as claims and verify file paths and tests locally. Responses may also include `routing_reason` and `continuation_id` when structural auto-grading or multi-turn continuity is used.
