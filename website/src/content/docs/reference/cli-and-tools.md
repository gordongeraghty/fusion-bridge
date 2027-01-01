---
title: CLI & MCP Tools Reference
description: Main CLI commands, the 5 MCP tools, annotations, and provenance envelope fields.
---

## CLI commands

```bash
fusion-bridge                  # Start the stdio MCP server (default)
fusion-bridge serve            # Explicit stdio MCP server mode
fusion-bridge init             # Interactive onboarding wizard
fusion-bridge init --host claude-code        # Print the setup line (also codex, antigravity, gemini-cli)
fusion-bridge init --host cursor             # Write ~/.cursor/mcp.json
fusion-bridge init --host opencode --dry-run # Preview OpenCode MCP config merge
fusion-bridge init --host opencode           # Write ~/.config/opencode/opencode.jsonc
fusion-bridge init --host opencode --project # Write opencode.jsonc in current working directory
fusion-bridge init --host opencode --project --offline --dry-run # Preview offline FUSION_OFFLINE=1 entry
fusion-bridge doctor           # Layer-1 safety + live endpoint probe
fusion-bridge doctor --offline # Air-gapped Layer-1 safety self-test
fusion-bridge status --json    # Policy, hardware, endpoints, and cloud key presence (use stats for savings)
fusion-bridge services list --offline # List composable service bricks and billing isolation
fusion-bridge services enable ollama   # Enable a local or cloud brick (--allow-cloud/--opt-in-spend)
fusion-bridge services disable ollama  # Disable a brick (locks $0.00 when no paid cloud remains)
fusion-bridge stats --session  # Latest session savings and model breakdown
fusion-bridge stats --days 7   # 7-day savings window
fusion-bridge stats --all      # All-time summary (latest 5,000 records)
fusion-bridge --version        # Print package version
```

Run `fusion-bridge --help` for every option. The [full CLI and MCP reference](https://github.com/gordongeraghty/fusion-bridge/blob/main/docs/cli-reference.md) lists the main parameters of each tool.

## MCP tools

| Tool | Annotations | Purpose |
| :--- | :--- | :--- |
| `fusion_status` | `readOnlyHint: true`, `idempotentHint: true` | Hardware headroom, local servers, telemetry, and `ui://fusion-bridge/dashboard.html`. Circuit breakers and up to 25 recent runs need `verbose: true`. |
| `fusion_delegate` | `readOnlyHint: true`, `openWorldHint: true` | Bounded `text` or `image` offload with guarded `file_paths`, `continuation_id`, `accept`, `constraints`, and `escalate`. |
| `fusion_critique` | `readOnlyHint: true`, `openWorldHint: true` | Adversarial review across `correctness`, `security`, `hallucination`, and `scope_drift` returning `VERIFIED`, `VERIFIED_WITH_CAVEATS`, or `REFUTED`. With `mode: "claimcheck"` it checks a formal rule (`content` or `spec_path`) against the plain `requirement_text`. |
| `fusion_fanout` | `readOnlyHint: true`, `openWorldHint: true` | Batch delegate or multi-lens critique. Items run in parallel when `privacy_mode` is `"cloud"` or the host has several GPUs. Otherwise they run one by one (`effective_concurrency: 1`). Each item accepts only `id`, `task`, `content`, `lens`, `tier`, and `images`, not `file_paths`. Items accept `images` in `delegate` mode, up to 16 per item, and calls with images run at the local concurrency limit. |
| `fusion_dispatch` | `readOnlyHint: false`, Adapter-activated | Registered in `tools/list` only when an enabled CLI or HTTP compute adapter exists in `config.json`. |

`fusion_delegate`, `fusion_critique`, `fusion_fanout` and `fusion_dispatch` also take a `client_request_id`: the same call with the same id within 15 minutes gives the first answer again. Failed, empty and unreadable answers are not kept, and a changed file makes the call run again.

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
