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

# Print version or help
fusion-bridge --version
fusion-bridge --help
```

## MCP tools

### `fusion_status`

Discovers live GPU/CPU headroom, local inference servers, cloud key presence (`true`/`false` only), active preset, circuit breakers, and the local Savings and Health Scorecard.

- Key parameter: `refresh` (boolean, bypasses endpoint negative cache).

### `fusion_delegate`

Offloads bounded `text` or `image` subtasks with explicit acceptance contracts.

- Required: `task` (string).
- Common parameters: `content`, `context`, `images` (guarded paths or base64), `modality`, `tier` (`"fast" | "deep" | "frontier"`), `confidentiality` (`"local_only" | "internal" | "public"`), `accept`, `constraints`, `refuse_if_uncertain`, `escalate` (boolean), `max_escalations` (max `2`), `max_cost_usd`, `backend_id`, `model`.

### `fusion_critique`

Runs cross-family adversarial reviews with structured JSON arbitration (`VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`).

- Required: `content` (string).
- Common parameters: `context`, `lenses` (`["correctness", "security", "hallucination", "scope_drift"]`), `target` (`"auto" | "local" | "cloud" | "both"`), `tier`, `confidentiality`, `escalate`.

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

Because `verification_needed` is always `true`, host agents must treat delegated outputs as claims and verify file paths and tests locally.
