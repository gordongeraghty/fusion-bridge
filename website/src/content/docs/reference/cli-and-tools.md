---
title: CLI & MCP Tools Reference
description: Complete CLI flags, 5 MCP tool schemas, annotations, and provenance envelope fields.
---

## CLI commands

```bash
fusion-bridge                  # Start the stdio MCP server (default)
fusion-bridge serve            # Explicit stdio MCP server mode
fusion-bridge init             # Interactive onboarding wizard
fusion-bridge init --host opencode --dry-run # Preview OpenCode MCP config merge
fusion-bridge init --host opencode           # Write ~/.config/opencode/opencode.jsonc
fusion-bridge init --host opencode --project # Write opencode.jsonc in current working directory
fusion-bridge init --host opencode --project --offline --dry-run # Preview offline FUSION_OFFLINE=1 entry
fusion-bridge doctor           # Layer-1 safety + live endpoint probe
fusion-bridge doctor --offline # Air-gapped Layer-1 safety self-test
fusion-bridge status --json    # Hardware, endpoints, and telemetry JSON
fusion-bridge services list --offline # List composable service bricks and billing isolation
fusion-bridge services enable ollama   # Enable a local or cloud brick (--allow-cloud/--opt-in-spend)
fusion-bridge services disable ollama  # Disable a brick (locks $0.00 when no paid cloud remains)
fusion-bridge stats --session  # Latest session savings and model breakdown
fusion-bridge stats --days 7   # 7-day savings window
fusion-bridge stats --all      # All-time ledger summary
fusion-bridge --version        # Print package version
```

## MCP tools

| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `fusion_status` | `readOnlyHint: true`, `idempotentHint: true` | Hardware headroom, local servers, circuit breakers, telemetry, and `ui://fusion-bridge/dashboard.html`. |
| `fusion_delegate` | `readOnlyHint: true`, `openWorldHint: true` | Bounded `text` or `image` offload with guarded `file_paths`, `continuation_id`, `accept`, `constraints`, and `escalate`. |
| `fusion_critique` | `readOnlyHint: true`, `openWorldHint: true` | Adversarial review across `correctness`, `security`, `hallucination`, and `scope_drift` returning `VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`. |
| `fusion_fanout` | `readOnlyHint: true`, `openWorldHint: true` | Batch delegate or multi-lens critique; parallel on cloud/multi-GPU, serialized (`effective_concurrency: 1`) on single-GPU hosts. Items accept `images` in `delegate` mode, up to 16 per item, and calls with images run at the local concurrency limit. |
| `fusion_dispatch` | `readOnlyHint: false`, Adapter-activated | Registered in `tools/list` only when an enabled CLI or HTTP compute adapter exists in `config.json`. |

## Provenance envelope

Every tool response includes:

```json
{
  "schema_version": 1,
  "backend_used": "llama-server",
  "model_used": "gemma4-26b",
  "locality": "local",
  "tier": "fast",
  "escalated": false,
  "redactions_applied": 1,
  "estimated_cost_usd": 0,
  "verification_needed": true
}
```
