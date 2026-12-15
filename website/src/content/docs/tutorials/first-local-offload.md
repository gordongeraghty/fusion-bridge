---
title: First Local GPU Offload
description: Run your first guarded file_paths offload, cross-family critique, and session stats check on a local GPU.
---

This tutorial walks through a complete local-only workflow without leaking secrets or bloating your frontier agent context window.

:::note[Why pass file_paths instead of pasting code?]
When your host agent passes `file_paths`, Fusion Bridge reads, redacts, and packs those files locally inside the worker. Raw file contents stay out of your main agent prompt.
:::

## 1. Check local hardware and endpoints

```bash
npx -y fusion-bridge@latest status --json
```

Confirm your GPU (`nvidia`, `apple-silicon`, `amd`, or `cpu-only`) and at least one local endpoint (`llama-server` on `:8080`, Ollama on `:11434`, LM Studio on `:1234`, or vLLM on `:8000`) appear.

## 2. Delegate a bounded file summary

Ask your MCP host to invoke `fusion_delegate`:

```json
{
  "task": "Summarize exported functions and error paths in 3 bullets",
  "file_paths": ["src/safety/redact.mjs", "src/safety/airlock.mjs"],
  "tier": "fast",
  "confidentiality": "local_only"
}
```

## 3. Run a cross-family diff critique

Ask your MCP host to invoke `fusion_critique`:

```json
{
  "file_paths": ["src/observability/ledger.mjs"],
  "lenses": ["correctness", "security"],
  "tier": "deep",
  "target": "local",
  "confidentiality": "local_only"
}
```

Every response returns `verification_needed: true`. Your host agent must check cited file paths and run local tests before accepting changes.

## 4. Inspect session savings

```bash
npx -y fusion-bridge@latest stats --session
```

UI-capable hosts (Antigravity, Claude Desktop, Cursor (Grok Build), Windsurf) also render the interactive `ui://fusion-bridge/dashboard.html` MCP App.
