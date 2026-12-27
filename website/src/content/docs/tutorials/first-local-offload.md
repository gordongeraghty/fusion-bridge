---
title: First Local GPU Offload
description: Run your first guarded file_paths offload, cross-family critique, and session stats check on a local GPU.
---

This tutorial walks through a complete local-only workflow without leaking secrets or bloating your frontier agent context window.

:::note[Why pass file_paths instead of pasting code?]
When your host agent passes `file_paths`, Fusion Bridge reads and packs those files itself. Raw file contents stay out of your main agent prompt. It refuses secret files such as `.env`. A model on your own machine gets the file text as it is. Set `redact_always: true` in `config.json` if you want secrets removed for local models too.
:::

## 1. Check local hardware and endpoints

```bash
npx -y fusion-bridge@latest status --json
```

Find your GPU (`nvidia`, `apple-silicon`, `amd`, or `cpu-only`). Then check that at least one local endpoint shows `"reachable": true`: `llama-server` on `:8080`, Ollama on `:11434`, LM Studio on `:1234`, or vLLM on `:8000`. An endpoint that is not running can still be listed, with `"reachable": false`.

## 2. Delegate a bounded file summary

Ask your MCP host to invoke `fusion_delegate`. The file paths here and in step 3 come from the Fusion Bridge repository, so change them to files in your own project:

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

Antigravity and other hosts that support MCP Apps can also show the `ui://fusion-bridge/dashboard.html` dashboard. Whether it appears depends on your host and its version. It has four pages: **Today**, **Models & GPU**, **Runs & Critiques**, and **Safety & Policy**. See [Dashboard](/fusion-bridge/guides/dashboard/).
