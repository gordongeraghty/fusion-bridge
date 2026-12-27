# Quick start

Follow these steps to connect Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex, or OpenCode to a local MCP bridge in under five minutes.

## Prerequisites

- Node.js 18 or newer (`node --version`)
- Optional for `$0.00` local inference: [Ollama](https://ollama.com), [`llama.cpp` (`llama-server`)](https://github.com/ggml-org/llama.cpp), LM Studio, or vLLM running on `localhost`.

### Hardware reality check

Most laptops with 8 GB RAM and integrated graphics cannot run local 12B+ coding models fast enough to be useful. For `$0.00` local offload, aim for Apple Silicon with `16 GB+` unified memory (`32 GB+` for 26B to 27B critique models) or a discrete NVIDIA/AMD GPU with `8 to 12 GB+` VRAM. If your machine has no local GPU, skip slow CPU-only inference and run `npx -y fusion-bridge@latest init --preset cloud-multi-model` (`max_cost_usd: 2.0`) to keep Layer-1 secret redaction and second-opinion reviews under a hard spend cap.

## Step 1: Run onboarding (optional)

Fusion Bridge works with zero config in `$0.00` `local-only` mode. Running `init` checks your GPU, local model ports, and API key environment variables, then writes `~/.config/fusion-bridge/config.json`:

```bash
npx -y fusion-bridge@latest init
```

To skip prompts and write the `$0.00` default right away:

```bash
npx -y fusion-bridge@latest init --non-interactive --preset local-only
```

## Step 2: Check Layer-1 safety and connectivity

Run the built-in self-test:

```bash
# Full check (config, redaction, airlock, SSRF, JSON parser, llama-models.ini, OpenCode config, and local endpoints)
npx -y fusion-bridge@latest doctor

# Air-gapped check (zero network calls)
npx -y fusion-bridge@latest doctor --offline
```

Look for `ok=true | PASS` at the top of the output. The full check fails if no local model server is running and no cloud provider is ready. In that case, start a server, or use the offline check to confirm the safety gates.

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

### OpenCode (`~/.config/opencode/opencode.jsonc`)

Preview or write the OpenCode v2 `"mcp"` block non-destructively:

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

## Step 4: Verify in your agent

Restart your MCP host and ask your agent:

> Check `fusion_status` and confirm my local GPU, active preset, and available models.

You are done when `fusion_status` returns `privacy_mode: "local-only"` (or the mode of the preset you chose) and your discovered hardware. The short reply leaves out `max_cost_usd` when it is `0`. Ask for `verbose: true` if you want to see it. After you run a few tasks, run `npx -y fusion-bridge@latest stats --all` to check your estimated savings.

## Step 5: Copy-paste starter prompts

Copy one of these into your agent:

**Check your setup:**

```text
Check fusion_status and explain my GPU headroom, active preset, local models, and which cloud providers allow internal vs public repos.
```

**Keep large files out of the conversation:**

```text
Use fusion_delegate with file_paths to summarize src/ and list risks without pasting raw file contents into my main prompt cache.
```

**Get a second opinion on a diff:**

```text
Run fusion_critique on my staged diff across correctness and security lenses, then verify every cited file and line number directly.
```

**Add free cloud keys safely:**

```text
Run fusion-bridge services list and show me how to enable Groq ZDR and OpenRouter ZDR in config.json while keeping max_cost_usd at 0.0.
```

Antigravity and other hosts that support MCP Apps can show the dashboard (`ui://fusion-bridge/dashboard.html`). It has four pages: **Today** (savings and latest runs), **Models & GPU**, **Runs & Critiques**, and **Safety & Policy**. It refreshes every **10 seconds** from the last hardware reading, so a refresh normally starts no GPU probe or other process while you work. To change this, open **Safety & Policy** and use **Refresh by itself** (`Off`, `Every 5s`, `Every 10s`, `Every 30s`). Select **Refresh** to take a new reading. The **Preset**, **Quick offload**, and **Critique** controls write a chat request that you review, and nothing is sent until you select **Send to chat**. See [Dashboard](dashboard.md).

## Next steps

- Add local or cloud models in [Provider cookbook](providers.md).
- Tune presets and spend limits in [Configuration](configuration.md).
- Review [Community recipes](../recipes/README.md) for `/fusion-offload`, `/cross-critique`, and `/fusion-stats`.
