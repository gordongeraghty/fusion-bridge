---
title: 快速开始 (5 分钟)
description: 在 Antigravity、Claude Code、Cursor (Grok Build)、Windsurf、Codex 和 OpenCode 中配置并验证 Fusion Bridge。
---

## 1. 离线安全自检

```bash
npx -y fusion-bridge@latest doctor --offline
```

确认输出顶部显示 `ok=true | PASS`。

## 2. 在 MCP 客户端中注册

- **Antigravity (`mcp_config.json`)、Cursor (Grok Build) (`~/.cursor/mcp.json`、`.mcp.json` 或 `~/.grok/config.toml`) 与 Windsurf (`~/.codeium/windsurf/mcp_config.json`)：**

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

- **Claude Code：** `claude mcp add fusion-bridge -- npx -y fusion-bridge@latest`
- **Codex (`~/.codex/config.toml`)：** 添加 `[mcp_servers.fusion-bridge]`，`command = "npx"`，`args = ["-y", "fusion-bridge@latest"]`。
- **OpenCode (`~/.config/opencode/opencode.jsonc`)：** 运行 `npx -y fusion-bridge@latest init --host opencode`。加上 `--dry-run` 可以先查看改动而不保存。
