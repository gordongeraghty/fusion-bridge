---
name: fusion-stats
description: >-
  Show Fusion Bridge cost savings, frontier context tokens avoided, and local vs.
  cloud model attribution for the current session or across all-time history.
  Use when the user asks "/fusion-stats", "how much did fusion-bridge save", or
  wants to see which local models handled tasks.
---
# Fusion Bridge Stats (`/fusion-stats`)

Display a clear, verifiable breakdown of dollar savings, frontier context avoided, and which local or cloud models handled recent work.

## 1. Gather Live Telemetry

- If you can call MCP tools: call `fusion_status` with `{ "include_hints": true, "verbose": true }`.
  - Read `telemetry` (current session), `telemetry_7d` (last 7 days), and `telemetry_all` (all-time ledger).
  - Hosts that support MCP Apps can also show the dashboard (`ui://fusion-bridge/dashboard.html`). Still give the summary below, because the user may not see it.
- If the MCP tool is not available: run `npx -y fusion-bridge@latest stats --session --json` (or `--all --json` / `--days 7 --json`).

## 2. Present an Outcome-First Summary

Report only observed numbers from the tool or CLI output:
- **Estimated Dollar Savings (`total_estimated_savings_usd`):** Show net USD saved vs. the `$3/$15` per 1M frontier baseline and actual spend (`total_estimated_cost_usd`).
- **Context Avoided (`context_avoided_pct` & `context_tokens_avoided`):** Highlight tokens kept out of the primary frontier prompt via local workers and `file_paths` offload.
- **Models Used (`by_model`):** List each `backend_id · model`, tier/locality, call count, and savings.
- **Layer-1 Safety:** Note `redactions_applied_total`, `secrets_blocked_total`, and `rate_limit_hits_total` if non-zero.
