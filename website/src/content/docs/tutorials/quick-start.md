---
title: Quick Start (5 Minutes)
description: Install and verify Fusion Bridge across Claude Code, Codex, Antigravity, Gemini CLI, Cursor (Grok Build), OpenCode, and Windsurf.
---

Follow these steps to add Fusion Bridge to **Claude Code, Codex, Antigravity, Gemini CLI, Cursor (Grok Build), OpenCode, or Windsurf**.

## Prerequisites

- Node.js 18 or newer (`node --version`).
- Optional for `$0.00` local inference: Ollama, `llama.cpp` (`llama-server`), LM Studio, or vLLM running on `localhost`.

### Hardware reality check

Most standard laptops (8 GB RAM, integrated graphics) cannot run local 12B+ coding models fast enough to be pleasant. For `$0.00` local offload, aim for Apple Silicon with `16 GB+` unified memory (`32 GB+` for 26B to 27B critique models) or a discrete NVIDIA/AMD GPU with `8 to 12 GB+` VRAM. On a GPU-less laptop, skip slow CPU-only inference and choose the opt-in `cloud-multi-model` preset (`max_cost_usd: 2.0`) during `init` to keep Layer-1 secret redaction and cross-family diff reviews under a hard spend cap.

## Step 1: Connect your app

Run one command with the name of your app:

```bash
npx -y fusion-bridge@latest init --host claude-code
```

| Your app | Name | What happens |
| :--- | :--- | :--- |
| Claude Code | `claude-code` | Prints a line that starts with `claude`. Copy that line and run it. |
| Codex | `codex` | Prints a line that starts with `codex`. Copy that line and run it. |
| Antigravity | `antigravity` | Prints a line that starts with `agy`. Copy that line and run it. |
| Gemini CLI | `gemini-cli` | Prints a line that starts with `gemini`. Copy that line and run it. |
| Cursor (Grok Build) | `cursor` | Writes `~/.cursor/mcp.json`. |
| OpenCode | `opencode` | Writes `~/.config/opencode/opencode.jsonc`. |

`~` is your user folder, such as `C:\Users\you` on Windows. Setup uses no cloud model and no keys. When it changes a file that you already have, it keeps your other servers and saves the old file as `.bak`. Add `--dry-run` to see the result without writing, or `--project` to set up only the current folder. For Windsurf or another app, see [Set up by hand](#set-up-by-hand).

Then restart your app.

## Step 2: Check that it works

```bash
npx -y fusion-bridge@latest doctor --offline
```

Look for `ok=true | PASS` at the top of the output.

## Step 3: Verify in your agent

Ask your agent:

> Check `fusion_status` and confirm my local GPU, active preset, and available models.

After running a few tasks, run `npx -y fusion-bridge@latest stats --all` to inspect your estimated savings.

## Step 4: Scan your computer (optional)

Fusion Bridge works with zero config in `$0.00` `local-only` mode. Running `init` checks your GPU, local model ports, and API key environment variables, then writes `~/.config/fusion-bridge/config.json`:

```bash
npx -y fusion-bridge@latest init
```

To skip prompts and write the `$0.00` default right away:

```bash
npx -y fusion-bridge@latest init --non-interactive --preset local-only
```

## Step 5: Friendly starter prompts

Copy one of these into your agent:

**Check your setup:**

```text wrap
Check fusion_status and explain my GPU headroom, active preset, local models, and which cloud providers allow internal vs public repos.
```

**Keep large files out of the conversation:**

```text wrap
Use fusion_delegate with file_paths to summarize src/ and list risks without pasting raw file contents into my main prompt cache.
```

**Get a second opinion on a diff:**

```text wrap
Run fusion_critique on my staged diff across correctness and security lenses, then verify every cited file and line number directly.
```

**Add free cloud keys safely:**

```text wrap
Run npx -y fusion-bridge@latest services list and show me how to enable Groq ZDR and OpenRouter ZDR in config.json while keeping max_cost_usd at 0.0.
```

## Set up by hand

Use these only if you do not want the setup command, or your app is not in the list. If your file already has other servers, add only the `fusion-bridge` part next to them.

### Antigravity (`~/.gemini/config/mcp_config.json`)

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
claude mcp add --transport stdio --scope user fusion-bridge "--" npx -y fusion-bridge@latest
```

### Cursor (Grok Build) (`~/.cursor/mcp.json`) and Windsurf (`~/.codeium/windsurf/mcp_config.json`)

For Cursor or Windsurf, paste this into the file named above. Cursor also reads `.cursor/mcp.json` in a project. If the file already has `mcpServers`, add only the `"fusion-bridge"` part inside it:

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

### Gemini CLI (`~/.gemini/settings.json`)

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

### OpenCode (`~/.config/opencode/opencode.jsonc`)

See the change first, then write it. Your other settings stay:

```bash
# Preview without writing files
npx -y fusion-bridge@latest init --host opencode --dry-run

# Write global ~/.config/opencode/opencode.jsonc (or add --project for ./opencode.jsonc)
npx -y fusion-bridge@latest init --host opencode
npx -y fusion-bridge@latest init --host opencode --project
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "fusion-bridge": {
        "type": "local",
        "command": ["npx", "-y", "fusion-bridge"],
        "disabled": false,
        "environment": {
          "FUSION_LLAMA_URL": "http://127.0.0.1:8080/v1"
        }
      }
    }
  }
}
```

`init` writes `FUSION_LLAMA_URL`, but the server does not read it. If your `llama-server` uses another address, add `"FUSION_LLAMA_BASE_URL"` with that address to the same `environment` block, or set `base_url` in `config.json`.

:::tip[Dashboard]
Antigravity and other hosts that support MCP Apps can show the dashboard. It has four pages: **Today** (savings and latest runs), **Models & GPU**, **Runs & Critiques**, and **Safety & Policy**. It refreshes every **10 seconds** from the last hardware reading, so a refresh normally starts no GPU probe or other process. It pauses when hidden. To change this, open **Safety & Policy** and use **Refresh by itself** (`Off`, `Every 5s`, `Every 10s`, `Every 30s`). Select **Refresh** to take a new reading. The **Preset**, **Quick offload**, and **Critique** controls write a chat request that you review, and nothing is sent until you select **Send to chat**. See [Dashboard](/fusion-bridge/guides/dashboard/).
:::
