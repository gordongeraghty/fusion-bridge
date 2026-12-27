---
title: Guía rápida (5 minutos)
description: Instala y verifica Fusion Bridge en Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex y OpenCode.
---

## 1. Verificación sin conexión

```bash
npx -y fusion-bridge@latest doctor --offline
```

Busca `ok=true | PASS` al inicio de la salida.

## 2. Configura tu cliente MCP

- **Antigravity (`mcp_config.json`), Cursor (Grok Build) (`~/.cursor/mcp.json`, `.mcp.json` o `~/.grok/config.toml`) y Windsurf (`~/.codeium/windsurf/mcp_config.json`):**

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

- **Claude Code:** `claude mcp add fusion-bridge -- npx -y fusion-bridge@latest`
- **Codex (`~/.codex/config.toml`):** `[mcp_servers.fusion-bridge]` con `command = "npx"` y `args = ["-y", "fusion-bridge@latest"]`.
- **OpenCode (`~/.config/opencode/opencode.jsonc`):** `npx -y fusion-bridge@latest init --host opencode`. Añade `--dry-run` para ver el cambio sin guardarlo.
