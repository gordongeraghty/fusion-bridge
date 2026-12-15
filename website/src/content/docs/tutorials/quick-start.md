---
title: Quick Start (5 Minutes)
description: Install and verify Fusion Bridge across Antigravity, Claude Code, Cursor (Grok Build), Windsurf, and Codex.
---

Follow these steps to connect **Antigravity, Claude Code, Cursor (Grok Build), Windsurf, or Codex** to a local MCP bridge in under five minutes.

## Prerequisites

- Node.js 18 or newer (`node --version`).
- Optional for `$0.00` local inference: Ollama, `llama.cpp` (`llama-server`), LM Studio, or vLLM running on `localhost`.

## Step 1: Run onboarding (optional)

Fusion Bridge works with zero config in `$0.00` `local-only` mode. Running `init` checks your GPU, local model ports, and API key environment variables, then writes `~/.config/fusion-bridge/config.json`:

```bash
npx -y fusion-bridge@latest init
```

To skip prompts and write the `$0.00` default right away:

```bash
npx -y fusion-bridge@latest init --non-interactive --preset local-only
```

## Step 2: Check Layer-1 safety offline

```bash
npx -y fusion-bridge@latest doctor --offline
```

Look for `ok=true | PASS` at the top of the output.

## Step 3: Add Fusion Bridge to your MCP host

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@latest"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add fusion-bridge -- npx -y fusion-bridge@latest
```

### Cursor (Grok Build) (`~/.cursor/mcp.json`) and Windsurf (`~/.codeium/windsurf/mcp_config.json`)

For Cursor (Grok Build), paste into `~/.cursor/mcp.json` (project `.mcp.json` and `~/.grok/config.toml` via `grok mcp add` are also supported):

```json
{
  "mcpServers": {
    "fusion-bridge": {
      "command": "npx",
      "args": ["-y", "fusion-bridge@latest"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.fusion-bridge]
command = "npx"
args = ["-y", "fusion-bridge@latest"]
```

## Step 4: Verify in your agent

Restart your MCP host and ask your agent:

> Check `fusion_status` and confirm my local GPU, active preset, and available models.

After running a few tasks, run `npx -y fusion-bridge@latest stats --all` to inspect your estimated savings.
