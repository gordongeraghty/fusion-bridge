---
title: Démarrage rapide (5 minutes)
description: Installer et vérifier Fusion Bridge sur Antigravity, Claude Code, Cursor (Grok Build), Windsurf, Codex et OpenCode.
---

## 1. Vérification hors ligne

```bash
npx -y fusion-bridge@latest doctor --offline
```

Vérifiez la présence de `ok=true | PASS` en haut de la sortie.

## 2. Ajouter Fusion Bridge à votre hôte MCP

- **Antigravity (`mcp_config.json`), Cursor (Grok Build) (`~/.cursor/mcp.json`, `.mcp.json` ou `~/.grok/config.toml`) et Windsurf (`~/.codeium/windsurf/mcp_config.json`) :**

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

- **Claude Code :** `claude mcp add fusion-bridge -- npx -y fusion-bridge@latest`
- **Codex (`~/.codex/config.toml`) :** `[mcp_servers.fusion-bridge]` avec `command = "npx"` et `args = ["-y", "fusion-bridge@latest"]`.
- **OpenCode (`~/.config/opencode/opencode.jsonc`) :** `npx -y fusion-bridge@latest init --host opencode`. Ajoutez `--dry-run` pour voir le changement sans l'enregistrer.
