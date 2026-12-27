---
title: クイックスタート (5 分)
description: Antigravity、Claude Code、Cursor (Grok Build)、Windsurf、Codex、OpenCode で Fusion Bridge を設定して検証します。
---

## 1. オフライン自己診断

```bash
npx -y fusion-bridge@latest doctor --offline
```

出力の先頭に `ok=true | PASS` が表示されることを確認してください。

## 2. MCP ホストへの登録

- **Antigravity (`mcp_config.json`), Cursor (Grok Build) (`~/.cursor/mcp.json`, `.mcp.json`, `~/.grok/config.toml`), Windsurf (`~/.codeium/windsurf/mcp_config.json`):**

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
- **Codex (`~/.codex/config.toml`):** `[mcp_servers.fusion-bridge]` に `command = "npx"` と `args = ["-y", "fusion-bridge@latest"]` を追加します。
- **OpenCode (`~/.config/opencode/opencode.jsonc`):** `npx -y fusion-bridge@latest init --host opencode` を実行します。`--dry-run` を付けると、保存せずに変更内容を確認できます。
